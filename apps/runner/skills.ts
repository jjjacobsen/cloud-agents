import { openProcess } from '@earendil-works/pi-env';
import type { SkillRequest, SkillResult } from '../../packages/protocol/skills.ts';
import { makeGuestTools } from './tools.ts';

const maxBytes = 4 * 1024 * 1024;
const root = '/home/agent/.cloud-agents-skills';

function uploadError(files: Extract<SkillRequest, { action: 'install' }>['files']) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 200) return 'Upload 1 to 200 skill files';
  const paths = new Set<string>();
  let size = 0;
  for (const file of files) {
    const path = file?.path;
    const data = file?.data;
    if (typeof path !== 'string' || Buffer.byteLength(path) > 4095 || /[\\\p{Cc}]/u.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255)) {
      return 'Use file paths relative to the skill folder';
    }
    if (paths.has(path)) return 'Skill file paths must be unique';
    paths.add(path);
    if (typeof data !== 'string') return 'Skill files must use base64 data';
    if (data.length > Math.ceil((maxBytes - size) / 3) * 4) return 'Skill files exceed 4 MiB';
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) return 'Skill files must use base64 data';
    size += bytes.length;
    if (size > maxBytes) return 'Skill files exceed 4 MiB';
  }
  if (!paths.has('SKILL.md')) return 'Include SKILL.md at the root of the skill folder';
  for (const path of paths) {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      if (paths.has(path.slice(0, i))) return 'A skill path cannot be both a file and a folder';
    }
  }
}

// Only this process, running as agent, accesses the skill store. Uploaded bytes
// go over stdin and are written as data, not used as shell or Node arguments.
const guestSkills = String.raw`
  import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
    readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
  import { dirname } from 'node:path';

  const root = process.argv[1];
  const dirFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const validName = name => typeof name === 'string' && name.length <= 64
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

  function metadata(text) {
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
    if (!header) return;
    const lines = header.split(/\r?\n/);
    const fields = new Map();
    for (let i = 0; i < lines.length; i++) {
      const match = /^(name|description):[ \t]*(.*)$/.exec(lines[i]);
      if (!match) continue;
      const [, key, raw] = match;
      if (fields.has(key)) return;
      let value = raw.trim();
      if (/^[>|][+-]?(?:[ \t]+#.*)?$/.test(value)) {
        const block = [];
        while (i + 1 < lines.length && /^(?:[ \t]|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
        value = block.join(value[0] === '>' ? ' ' : '\n').trim();
      } else if (/^["']/.test(value)) {
        const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/.exec(value)?.[1];
        if (!quoted) return;
        try { value = quoted[0] === '"' ? JSON.parse(quoted) : quoted.slice(1, -1).replace(/''/g, "'"); }
        catch { return; }
      } else {
        value = value.replace(/(?:^|[ \t]+)#.*$/, '').trimEnd();
      }
      fields.set(key, value);
    }
    const name = fields.get('name');
    const description = fields.get('description');
    if (validName(name) && description?.trim() && description.length <= 1024) return { name, description };
  }

  function readSkill(store, name) {
    let dir, file;
    try {
      dir = openSync(store + '/' + name, dirFlags);
      file = openSync('/proc/self/fd/' + dir + '/SKILL.md', constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(file);
      if (!info.isFile() || info.size > ${maxBytes}) return;
      const bytes = Buffer.alloc(info.size);
      return metadata(bytes.toString('utf8', 0, readSync(file, bytes)));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
    } finally {
      if (file !== undefined) closeSync(file);
      if (dir !== undefined) closeSync(dir);
    }
  }

  function manage({ action, files, name }) {
    if (action === 'install') {
      const skill = metadata(Buffer.from(files.find(file => file.path === 'SKILL.md').data, 'base64').toString('utf8'));
      if (!skill) return { error: 'SKILL.md needs a valid name and description in its frontmatter' };
      ({ name } = skill);
      if (name === 'commit') return { error: 'The /commit command is reserved' };
      mkdirSync(root, { recursive: true, mode: 0o700 });
    } else if (action === 'remove') {
      if (!validName(name)) return { error: 'Enter a valid skill name' };
    } else if (action !== 'list') {
      return { error: 'Unknown skill action' };
    }

    let dir;
    try { dir = openSync(root, dirFlags); }
    catch (error) {
      if (action !== 'install' && error.code === 'ENOENT') return { skills: [] };
      throw error;
    }
    const store = '/proc/self/fd/' + dir;
    try {
      const target = store + '/' + name;
      if (action === 'install') {
        if (lstatSync(target, { throwIfNoEntry: false })) return { error: 'Remove the existing skill before installing it again' };
        const stage = mkdtempSync(store + '/.install-');
        try {
          for (const { path, data } of files) {
            const file = stage + '/' + path;
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
          }
          renameSync(stage, target);
        } finally {
          rmSync(stage, { recursive: true, force: true });
        }
      } else if (action === 'remove') {
        rmSync(target, { recursive: true, force: true });
      }
      return { skills: readdirSync(store).sort().filter(validName).flatMap(name => {
        const skill = readSkill(store, name);
        return skill?.name === name ? [{ ...skill, path: root + '/' + name + '/SKILL.md' }] : [];
      }) };
    } finally {
      closeSync(dir);
    }
  }

  process.stdout.write(JSON.stringify(manage(JSON.parse(readFileSync(0, 'utf8')))));
`;

type TreeFile = { path: string; type: string; mode: string; sha: string; size: number };

async function githubSkill(url: string): Promise<SkillRequest> {
  const match = typeof url === 'string' && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/(tree|blob)\/([\w.-]+)(?:\/([^?#]*))?)?\/?$/.exec(url);
  if (!match) throw new Error('Use a public GitHub repository, folder or SKILL.md link');
  const [, repo, kind, ref = 'HEAD', location = ''] = match;
  const path = decodeURIComponent(location).replace(/\/$/, '');
  if (repo.split('/').some(part => /^\.{1,2}$/.test(part)) || /^\.{1,2}$/.test(ref)) throw new Error('Invalid GitHub URL');
  if (kind === 'blob' && !/(^|\/)SKILL\.md$/.test(path)) throw new Error('Select SKILL.md');
  const prefix = kind === 'blob' ? path.slice(0, -8) : path ? path + '/' : '';
  const signal = AbortSignal.timeout(40_000);
  async function get(resource: string) {
    const response = await fetch(`https://api.github.com/repos/${repo}/git/${resource}`, { signal, redirect: 'error' });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}. Check the public URL or upload a folder`);
    return response.json();
  }
  const { tree, truncated } = await get(`trees/${ref}?recursive=1`) as { tree: TreeFile[]; truncated: boolean };
  const entries = tree.filter(item => item.type === 'blob' && item.path.startsWith(prefix));
  if (!entries.some(item => item.path === prefix + 'SKILL.md')) throw new Error('No SKILL.md in that folder');
  if (truncated || entries.length > 200 || entries.reduce((n, item) => n + item.size, 0) > maxBytes) {
    throw new Error('Choose a smaller skill folder or upload it directly');
  }
  const files = [];
  for (const item of entries) {
    if (item.mode === '120000') throw new Error('Skills cannot contain symbolic links');
    const { content } = await get(`blobs/${item.sha}`) as { content: string };
    files.push({ path: item.path.slice(prefix.length), data: content.replace(/\n/g, '') });
  }
  return { action: 'install', files };
}

export async function manageSkills(request: SkillRequest): Promise<SkillResult> {
  if (request.action === 'github') {
    try { request = await githubSkill(request.url); }
    catch (error) { return { error: (error as Error).message }; }
  }
  if (request.action === 'install') {
    const error = uploadError(request.files);
    if (error) return { error };
  }
  const signal = AbortSignal.timeout(30_000);
  try {
    const { connection } = makeGuestTools();
    try {
      const output: Uint8Array[] = [];
      const child = await openProcess(connection, {
        argv: [process.execPath, '--input-type=module', '-e', guestSkills, '--', root],
        cwd: '/', inheritEnv: false,
        onStdout: chunk => output.push(chunk),
      });
      const close = () => child.close();
      signal.addEventListener('abort', close, { once: true });
      try {
        signal.throwIfAborted();
        const input = Buffer.from(JSON.stringify(request));
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < input.length; offset += chunkSize) child.write(input.subarray(offset, offset + chunkSize));
        child.closeStdin();
        const code = await child.exited;
        signal.throwIfAborted();
        if (code !== 0) return { error: 'Could not manage agent skills' };
        return JSON.parse(Buffer.concat(output).toString('utf8'));
      } finally {
        signal.removeEventListener('abort', close);
        child.close();
      }
    } finally {
      await connection.close();
    }
  } catch {
    return { error: signal.aborted ? 'Skill request timed out' : 'Could not manage agent skills' };
  }
}
