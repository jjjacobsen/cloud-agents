import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.platform !== 'linux') throw new Error('Run package maintenance on Linux');

const piScope = '@earendil-works/';
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });
const files = ['package.json', 'package-lock.json'];
const lockOnly = ['--package-lock-only', '--include=prod', '--include=dev', '--include=optional', '--include=peer'];

type Pins = Record<string, string>;
type Finding = {
  name: string;
  severity: string;
  range: string;
  via: (string | { title: string; url: string })[];
  fixAvailable: boolean | { name: string; version: string };
};
type Audit = { auditReportVersion: number; vulnerabilities: Record<string, Finding> };

function npm<T>(cwd: string, ...args: string[]): T {
  const result = spawnSync('npm', ['--json', '--ignore-scripts', '--force=false', '--fetch-retries=1', ...args], {
    cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  });
  const command = `npm ${args.join(' ')} (${cwd})`;
  if (result.error) throw new Error(`${command}: ${result.error.message}`);
  const report = JSON.parse(result.stdout || 'null');
  const audit = args[0] === 'audit' && (args[1] === 'fix' ? report?.audit : report);
  const hasFindings = audit?.auditReportVersion === 2 && Object.keys(audit.vulnerabilities).length > 0;
  if (report?.error || (result.status !== 0 && !(result.status === 1 && hasFindings))) {
    throw new Error(`${command}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`}`);
  }
  return report;
}

function exactPins(dir: string): Pins {
  const { dependencies }: { dependencies: Pins } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  for (const [name, version] of Object.entries(dependencies)) {
    if (!stable.test(version)) throw new Error(`${name} must have an exact stable version, found ${version}`);
  }
  return dependencies;
}

function updatePins(dir: string, pins: Pins) {
  const specs = Object.entries(pins).map(([name, version]) => `${name}@${version}`);
  if (specs.length) npm(dir, 'install', ...lockOnly, '--save=true', '--save-exact', '--no-audit', '--no-fund', '--', ...specs);
}

function audit(dir: string): Finding[] {
  const report = npm<Audit>(dir, 'audit', ...lockOnly, '--audit=true', '--audit-level=info');
  if (report?.auditReportVersion !== 2) throw new Error(`Missing npm audit report for ${dir}`);
  return Object.values(report.vulnerabilities);
}

function fixLock(dir: string, findings: Finding[]) {
  if (!findings.some(({ fixAvailable }) => fixAvailable === true)) return findings;
  npm(dir, 'audit', 'fix', ...lockOnly, '--audit=true', '--audit-level=info', '--no-fund');
  return audit(dir);
}

function fixAudit(dir: string): Finding[] {
  let findings = fixLock(dir, audit(dir));
  const pins = exactPins(dir);
  const fixes: Pins = {};
  for (const { fixAvailable: fix } of findings) {
    if (typeof fix !== 'object') continue;
    const { name, version } = fix;
    const current = pins[name];
    if (!current || name.startsWith(piScope) || !stable.test(version) || compare(version, current) <= 0) continue;
    // npm treats any change to an exact pin as out of range. Check semver ourselves.
    const width = current.startsWith('0.0.') ? 3 : current.startsWith('0.') ? 2 : 1;
    if (current.split('.').slice(0, width).join('.') !== version.split('.').slice(0, width).join('.')) continue;
    if (!fixes[name] || compare(version, fixes[name]) > 0) fixes[name] = version;
  }
  if (Object.keys(fixes).length) {
    updatePins(dir, fixes);
    findings = fixLock(dir, audit(dir));
  }
  return findings;
}

function explain(finding: Finding) {
  const { name, severity, range, via, fixAvailable: fix } = finding;
  console.error(`  ${name} (${severity}, ${range})`);
  for (const item of via) console.error(`    ${typeof item === 'string' ? `via ${item}` : `${item.title}: ${item.url}`}`);
  console.error(`    ${typeof fix === 'object' ? `Review npm's proposed ${fix.name}@${fix.version} manually` :
    fix ? 'npm could not apply its compatible lockfile fix' : 'npm reports no fix'}`);
}

const stage = mkdtempSync(join(tmpdir(), 'cloud-agents-packages-'));
try {
  const apps = ['runner', 'client'].map(name => {
    const dir = join(stage, name);
    const source = join(import.meta.dirname, '..', 'apps', name);
    mkdirSync(dir);
    for (const file of files) copyFileSync(join(source, file), join(dir, file));
    return { name, dir, source, pins: exactPins(dir) };
  });
  const piNames = [...new Set(apps.flatMap(({ pins }) => Object.keys(pins).filter(name => name.startsWith(piScope))))];
  const releases = piNames.map(name => new Set(npm<string[]>(stage, 'view', name, 'versions').filter(version => stable.test(version))));
  const latest = [...releases[0]].filter(version => releases.every(set => set.has(version))).sort(compare).at(-1);
  if (!latest) throw new Error('No common stable release for the pinned Pi packages');

  const results = apps.map(app => {
    const upgrades: Pins = {};
    for (const [name, current] of Object.entries(app.pins)) {
      if (!name.startsWith(piScope) || current === latest) continue;
      if (compare(current, latest) > 0) throw new Error(`Refusing to downgrade ${name} from ${current} to ${latest}`);
      upgrades[name] = latest;
    }
    updatePins(app.dir, upgrades);
    return { ...app, findings: fixAudit(app.dir) };
  });

  console.log(`Pi packages: ${latest}`);
  for (const { name, dir, source, findings } of results) {
    const changed = files.filter(file => !readFileSync(join(dir, file)).equals(readFileSync(join(source, file))));
    for (const file of changed) copyFileSync(join(dir, file), join(source, file));
    console.log(`${name}: ${changed.length ? `updated ${changed.join(', ')}` : 'no changes'}`);
    if (findings.length) {
      console.error(`${name}: unresolved npm audit findings (manual review required)`);
      for (const finding of findings) explain(finding);
      process.exitCode = 1;
    } else {
      console.log(`${name}: npm audit found no known vulnerabilities`);
    }
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
