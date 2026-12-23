// Run from the Linux operator checkout with Node 24 and an authenticated gh.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

if (process.platform !== 'linux') throw new Error('Run node ops/upgrade-tools.ts from the Linux operator checkout');

const runtime = 'images/base/upgrade.sh';
const tools = 'images/base/install-tools.sh';
const gh = 'images/base/install-gh.sh';
const browser = 'images/base/install-browser.sh';
const originals = new Map([runtime, tools, gh, browser, 'mise.toml'].map(path => [path, readFileSync(path, 'utf8')]));
const files = new Map(originals);
const changes: string[] = [];
const version = /^\d+\.\d+\.\d+$/;
const sha256 = /^[a-f0-9]{64}$/;
const run = promisify(execFile);

async function json(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function github(path: string) {
  const { stdout } = await run('gh', ['api', path], { timeout: 30_000 });
  return JSON.parse(stdout);
}

function compare(a: string, b: string) {
  const [am, an, ap] = a.split('.').map(Number);
  const [bm, bn, bp] = b.split('.').map(Number);
  return am - bm || an - bn || ap - bp;
}

function field(path: string, pattern: RegExp, value?: string) {
  const text = files.get(path)!;
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(`${path}: expected one match for ${pattern}, got ${matches.length}`);
  if (value !== undefined) files.set(path, text.replace(pattern, (_, prefix) => prefix + value));
  return matches[0][2];
}

function pin(name: string, path: string, pattern: RegExp, latest: string) {
  const current = field(path, pattern);
  if (!version.test(latest)) throw new Error(`${name}: expected an exact stable version, got ${latest}`);
  const order = compare(latest, current);
  if (order > 0) {
    field(path, pattern, latest);
    changes.push(`${name}: ${current} -> ${latest}`);
  } else if (order < 0) {
    changes.push(`${name}: keeping ${current} (upstream reports ${latest})`);
  }
  return order > 0 ? latest : current;
}

function toolPin(spec: string) {
  return new RegExp(`^(install_tool ['"]?${RegExp.escape(spec)}@)(\\d+\\.\\d+\\.\\d+)(?=['"]? )`, 'gm');
}

function checksum(path: string, pattern: RegExp, digest: string | undefined) {
  if (!digest || !sha256.test(digest)) throw new Error(`${path}: expected a SHA-256 checksum for ${pattern}`);
  field(path, pattern, digest);
}

async function release(repo: string, armAsset: (v: string) => string) {
  const { tag_name, assets, prerelease, draft } = await github(`repos/${repo}/releases/latest`);
  const v = tag_name.replace(/^v/, '');
  if (draft || prerelease || !version.test(v)) throw new Error(`${repo}: expected a stable release, got ${tag_name}`);
  const name = armAsset(v);
  const asset = assets.find((asset: { name: string }) => asset.name === name);
  if (!asset) throw new Error(`${repo} ${tag_name}: missing ${name}`);
  return { v, digest: asset.digest?.match(/^sha256:([a-f0-9]{64})$/)?.[1] };
}

async function updateNode() {
  const releases: { version: string; files: string[] }[] = await json('https://nodejs.org/dist/index.json');
  const versions = releases.filter(r => /^v24\.\d+\.\d+$/.test(r.version) &&
    ['linux-arm64', 'linux-x64', 'osx-arm64-tar'].every(platform => r.files.includes(platform)))
    .map(r => r.version.slice(1)).sort((a, b) => compare(b, a));
  const guest = pin('Node (guest)', runtime, /(\bnode_version=)(24\.\d+\.\d+)(?= )/g, versions[0]);
  const host = pin('Node (mise.toml)', 'mise.toml', /^(node = ")(24\.\d+\.\d+)(?=")/gm, versions[0]);
  if (guest !== host) throw new Error(`Node pins differ: ${guest} in ${runtime}, ${host} in mise.toml`);
}

async function updateMise() {
  const { v, digest } = await release('jdx/mise', v => `mise-v${v}-linux-arm64.tar.gz`);
  const pattern = /(\bmise_version=)(\d+\.\d+\.\d+)(?= )/g;
  const current = field(runtime, pattern);
  if (pin('mise', runtime, pattern, v) !== current) {
    checksum(runtime, /^( +echo ')([a-f0-9]{64})(?=  mise\.tar\.gz')/gm, digest);
  }
}

async function updateNpm(name: string, spec: string, native?: string) {
  const pkg = await json(`https://registry.npmjs.org/${name}/latest`);
  for (const [values, target] of [[pkg.os, 'linux'], [pkg.cpu, 'arm64'], [pkg.libc, 'glibc']]) {
    const allowed = values?.filter((v: string) => !v.startsWith('!'));
    if (values?.includes(`!${target}`) || (allowed?.length && !allowed.includes(target))) {
      throw new Error(`${name} ${pkg.version}: not available for Linux ARM64 with glibc`);
    }
  }
  if (native && !pkg.optionalDependencies?.[native]) throw new Error(`${name} ${pkg.version}: missing ${native}`);
  pin(name, tools, toolPin(spec), pkg.version);
}

async function updateGcloud() {
  const { version: v } = await json('https://dl.google.com/dl/cloudsdk/channels/rapid/components-2.json');
  const url = /^(gcloud_url=https:\/\/dl\.google\.com\/dl\/cloudsdk\/channels\/rapid\/downloads\/google-cloud-cli-)(\d+\.\d+\.\d+)(?=-linux-arm\.tar\.gz$)/gm;
  const tool = toolPin('http:gcloud[url=$gcloud_url,checksum=sha256:$gcloud_sha,bin_path=google-cloud-sdk/bin]');
  const current = field(tools, url);
  if (current !== field(tools, tool)) throw new Error('gcloud URL and tool pins differ');
  const next = pin('gcloud', tools, tool, v);
  if (next === current) return;

  // Google's published SHA-256 is for the unversioned archive, which has different gzip bytes.
  const { content } = await github('repos/Homebrew/homebrew-cask/contents/Casks/g/gcloud-cli.rb');
  const cask = Buffer.from(content, 'base64').toString('utf8');
  if (cask.match(/^  version "([^"]+)"/m)?.[1] !== v) throw new Error(`gcloud ${v}: versioned ARM64 checksum not yet available in Homebrew`);
  const digest = cask.match(/^\s+arm64_linux: +"([a-f0-9]{64})"/m)?.[1];
  checksum(tools, /^(gcloud_sha=)([a-f0-9]{64})$/gm, digest);
  field(tools, url, next);
}

async function updateFfmpeg() {
  // mise ls-remote for Conda uses the operator's native platform, not the guest's.
  const { files }: { files: { version: string; attrs: { subdir: string }; labels: string[] }[] } =
    await json('https://api.anaconda.org/package/conda-forge/ffmpeg');
  const versions = files.filter(f => f.attrs.subdir === 'linux-aarch64' && f.labels.includes('main') && version.test(f.version))
    .map(f => f.version).sort((a, b) => compare(b, a));
  pin('ffmpeg', tools, toolPin('conda:ffmpeg'), versions[0]);
}

await Promise.all([
  updateNode(), updateMise(), updateGcloud(), updateFfmpeg(),
  updateNpm('cf', 'npm:cf'),
  updateNpm('vercel', 'npm:vercel', '@vercel/vc-native-linux-arm64'),
  updateNpm('clerk', 'npm:clerk', '@clerk/cli-linux-arm64'),
  updateNpm('obsidian-headless', 'npm:obsidian-headless[allow_builds=better-sqlite3]'),
  release('cli/cli', v => `gh_${v}_linux_arm64.tar.gz`)
    .then(({ v }) => pin('gh', gh, /^(tool=gh@)(\d+\.\d+\.\d+)$/gm, v)),
  release('vercel-labs/agent-browser', () => 'agent-browser-linux-arm64')
    .then(({ v }) => pin('agent-browser', browser, /^(tool=aqua:vercel-labs\/agent-browser@)(\d+\.\d+\.\d+)$/gm, v)),
  release('supabase/cli', () => 'supabase_linux_arm64.tar.gz')
    .then(({ v }) => pin('supabase', tools, toolPin('supabase'), v)),
  release('googleworkspace/cli', () => 'google-workspace-cli-aarch64-unknown-linux-gnu.tar.gz')
    .then(({ v }) => pin('gws', tools, toolPin('github:googleworkspace/cli[asset_pattern=google-workspace-cli-aarch64-unknown-linux-gnu.tar.gz]'), v)),
  release('resend/resend-cli', () => 'resend-linux-arm64.tar.gz')
    .then(({ v }) => pin('resend', tools, toolPin('github:resend/resend-cli[asset_pattern=resend-linux-arm64.tar.gz]'), v)),
  release('tursodatabase/turso-cli', () => 'turso-cli_Linux_arm64.tar.gz')
    .then(({ v }) => pin('turso', tools, toolPin('turso'), v)),
  release('yt-dlp/yt-dlp', () => 'yt-dlp_linux_aarch64')
    .then(({ v }) => pin('yt-dlp', tools, toolPin('github:yt-dlp/yt-dlp[asset_pattern=yt-dlp_linux_aarch64,bin=yt-dlp]'), v)),
]);

for (const [path, text] of files) {
  if (originals.get(path) !== text) writeFileSync(path, text);
}
console.log(changes.length ? changes.sort().join('\n') : 'Guest tool pins and Node in mise.toml are current');
