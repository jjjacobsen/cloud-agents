import { defineTool } from '@earendil-works/pi-durable';
import { openProcess } from '@earendil-works/pi-env';
import { isSkillAction, type SkillRequest, type SkillResult } from '../../packages/protocol/skills.ts';
import { makeGuestTools } from './tools.ts';

const maxBytes = 4 * 1024 * 1024;
const maxFiles = 200;
const root = '/home/agent/.cloud-agents-skills';

// Only this process, running as agent, accesses guest sources and the store.
// Sources and uploaded bytes go over stdin, not in shell or Node arguments.
const guestSkills = String.raw`
  import { randomUUID } from 'node:crypto';
  import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync,
    readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
  import { basename, dirname } from 'node:path';

  const [, root, workspace] = process.argv;
  const home = dirname(workspace);
  const repositoriesDirectory = home + '/repositories';
  const sourceFile = '.cloud-agents-skill.json';
  const dirFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const fileFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fdPath = fd => '/proc/self/fd/' + fd;
  const validName = name => typeof name === 'string' && name.length <= 64
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
  const validPath = path => typeof path === 'string' && Buffer.byteLength(path) <= 4095 && !/[\\\p{Cc}]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255);
  const validRepo = name => typeof name === 'string' && name.length <= 255 && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name);
  const unavailable = error => ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code);

  function openDirectory(path, anchor) {
    let fd = openSync(anchor === undefined ? '/' : fdPath(anchor) + '/.', dirFlags);
    try {
      for (const part of path.split('/').filter(Boolean)) {
        const next = openSync(fdPath(fd) + '/' + part, dirFlags);
        closeSync(fd);
        fd = next;
      }
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  function uploadError(files) {
    if (!Array.isArray(files) || files.length < 1 || files.length > ${maxFiles}) return 'Upload 1 to 200 skill files';
    const paths = new Set();
    let size = 0;
    for (const file of files) {
      const path = file?.path;
      const data = file?.data;
      if (!validPath(path)) return 'Use file paths relative to the skill folder';
      if (path.split('/')[0] === sourceFile) return 'The skill folder contains a reserved file name';
      if (paths.has(path)) return 'Skill file paths must be unique';
      paths.add(path);
      if (typeof data !== 'string') return 'Skill files must use base64 data';
      if (data.length > Math.ceil((${maxBytes} - size) / 3) * 4) return 'Skill files exceed 4 MiB';
      const bytes = Buffer.from(data, 'base64');
      if (bytes.toString('base64') !== data) return 'Skill files must use base64 data';
      size += bytes.length;
      if (size > ${maxBytes}) return 'Skill files exceed 4 MiB';
    }
    if (!paths.has('SKILL.md')) return 'Include SKILL.md at the root of the skill folder';
    for (const path of paths) {
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        if (paths.has(path.slice(0, i))) return 'A skill path cannot be both a file and a folder';
      }
    }
  }

  class SourceError extends Error {}

  function pathFiles(source, cwd) {
    const path = source.startsWith('/') ? source : source.startsWith('~/')
      ? home + '/' + source.slice(2) : cwd + '/' + source;
    const files = [];
    let size = 0;
    function collect(file, relative) {
      if (relative && !validPath(relative)) throw new SourceError('Invalid path in the skill folder');
      const info = lstatSync(file);
      if (info.isSymbolicLink()) throw new SourceError('Skills cannot contain symbolic links');
      if (info.isDirectory()) {
        const fd = openSync(file, dirFlags);
        try {
          const folder = fdPath(fd);
          if (!relative && !lstatSync(folder + '/SKILL.md', { throwIfNoEntry: false })) {
            throw new SourceError('No SKILL.md in that folder');
          }
          const entries = opendirSync(folder);
          try {
            for (let entry; (entry = entries.readSync());) {
              collect(folder + '/' + entry.name, relative ? relative + '/' + entry.name : entry.name);
            }
          } finally { entries.closeSync(); }
        } finally { closeSync(fd); }
      } else {
        if (!relative) throw new SourceError('Select SKILL.md or a folder with SKILL.md at its root');
        if (!info.isFile()) throw new SourceError('Skills can contain only regular files and folders');
        if (files.length === ${maxFiles}) throw new SourceError('Use up to 200 skill files');
        const fd = openSync(file, fileFlags);
        try {
          const info = fstatSync(fd);
          if (!info.isFile()) throw new SourceError('Skills can contain only regular files and folders');
          if (size + info.size > ${maxBytes}) throw new SourceError('Skill files exceed 4 MiB');
          const bytes = Buffer.alloc(info.size + 1);
          let read = 0;
          while (read < bytes.length) {
            const count = readSync(fd, bytes, read, bytes.length - read);
            if (!count) break;
            read += count;
          }
          if (read !== info.size) throw new SourceError('Skill file size changed while reading');
          size += read;
          files.push({ path: relative, data: bytes.subarray(0, read).toString('base64') });
        } finally { closeSync(fd); }
      }
    }

    // Open each path component without following links, including parents of the source.
    const fd = openDirectory(dirname(path));
    try {
      const name = basename(path) || '.';
      const target = fdPath(fd) + '/' + name;
      collect(target, name === 'SKILL.md' && !lstatSync(target).isDirectory() ? name : '');
    } finally { closeSync(fd); }
    return files;
  }

  async function githubFiles(url) {
    const match = typeof url === 'string' && url.length <= 4095 && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/(tree|blob)\/([\w.-]+)(?:\/([^?#]*))?)?\/?$/.exec(url);
    if (!match) throw new Error('Use a public GitHub repository, folder or SKILL.md link');
    const [, repo, kind, ref = 'HEAD', location = ''] = match;
    const path = decodeURIComponent(location).replace(/\/$/, '');
    if (repo.split('/').some(part => /^\.{1,2}$/.test(part)) || /^\.{1,2}$/.test(ref) || path && !validPath(path)) throw new Error('Invalid GitHub URL');
    if (kind === 'blob' && !/(^|\/)SKILL\.md$/.test(path)) throw new Error('Select SKILL.md');
    const prefix = kind === 'blob' ? path.slice(0, -8) : path ? path + '/' : '';
    const signal = AbortSignal.timeout(40_000);
    async function get(resource) {
      const response = await fetch('https://api.github.com/repos/' + repo + '/git/' + resource, { signal, redirect: 'error' });
      if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status + '. Check the public URL or upload a folder');
      return response.json();
    }
    const { tree, truncated } = await get('trees/' + ref + '?recursive=1');
    const entries = tree.filter(item => item.type !== 'tree' && item.path.startsWith(prefix));
    if (!entries.some(item => item.path === prefix + 'SKILL.md')) throw new Error('No SKILL.md in that folder');
    if (truncated || entries.length > ${maxFiles} || entries.reduce((n, item) => n + item.size, 0) > ${maxBytes}) {
      throw new Error('Choose a smaller skill folder or upload it directly');
    }
    const files = [];
    for (const item of entries) {
      if (item.mode === '120000') throw new Error('Skills cannot contain symbolic links');
      if (item.type !== 'blob') throw new Error('Skills cannot contain Git submodules');
      const { content } = await get('blobs/' + item.sha);
      files.push({ path: item.path.slice(prefix.length), data: content.replace(/\n/g, '') });
    }
    return files;
  }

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

  function readText(path) {
    const fd = openSync(path, fileFlags);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > ${maxBytes}) return;
      const bytes = Buffer.alloc(info.size + 1);
      const size = readSync(fd, bytes);
      if (size === info.size) return bytes.toString('utf8', 0, size);
    } finally { closeSync(fd); }
  }

  function readSkill(folder) {
    try { return metadata(readText(folder + '/SKILL.md') ?? ''); }
    catch (error) { if (!unavailable(error)) throw error; }
  }

  function validLocation(location) {
    return location && (location.repository === null || validRepo(location.repository))
      && (location.path === '' || validPath(location.path) && !location.path.split('/').includes('.git'));
  }

  function repoPath(repository) {
    return repository === null ? workspace : repositoriesDirectory + '/' + repository;
  }

  function openRepo(path) {
    const fd = openDirectory(path);
    try {
      const git = lstatSync(fdPath(fd) + '/.git', { throwIfNoEntry: false });
      if (!git?.isDirectory() && !git?.isFile()) throw new SourceError('Not an existing Git repository');
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  function repositoryChoices() {
    function existing(path) {
      try { closeSync(openRepo(path)); return true; }
      catch (error) {
        if (unavailable(error) || error instanceof SourceError) return false;
        throw error;
      }
    }
    let names = [];
    let fd;
    try {
      fd = openDirectory(repositoriesDirectory);
      names = readdirSync(fdPath(fd));
    } catch (error) { if (!unavailable(error)) throw error; }
    finally { if (fd !== undefined) closeSync(fd); }
    return { primary: existing(workspace), additional: names.filter(validRepo).sort().filter(name => existing(repoPath(name))) };
  }

  function linkFromSource(source, cwd) {
    const absolute = source.startsWith('/') ? source : source.startsWith('~/') ? home + source.slice(1) : cwd + '/' + source;
    const parts = absolute.slice(1).replace(/\/$/, '').split('/').filter(part => part !== '.');
    if (parts.at(-1) === 'SKILL.md') parts.pop();
    const relative = parts.join('/');
    if (!validPath(relative)) throw new SourceError('Use a path inside an existing workspace repository without parent traversal');
    const path = '/' + relative;
    if (path === workspace || path.startsWith(workspace + '/')) {
      return { repository: null, path: path.slice(workspace.length + 1) };
    }
    if (path.startsWith(repositoriesDirectory + '/')) {
      const [repository, ...folder] = path.slice(repositoriesDirectory.length + 1).split('/');
      return { repository, path: folder.join('/') };
    }
    throw new SourceError('Use a folder in the primary workspace or an additional repository');
  }

  function linkedSkill(location, expectedIdentity) {
    const base = repoPath(location.repository);
    let repo, folder;
    try {
      repo = openRepo(base);
      const { dev, ino } = fstatSync(repo, { bigint: true });
      const identity = String(dev) + ':' + String(ino);
      if (expectedIdentity !== undefined && identity !== expectedIdentity) return;
      folder = location.path ? openDirectory(location.path, repo) : repo;
      const skill = readSkill(fdPath(folder));
      if (skill) return { ...skill, identity };
    } catch (error) {
      if (!unavailable(error) && !(error instanceof SourceError)) throw error;
    } finally {
      if (folder !== undefined && folder !== repo) closeSync(folder);
      if (repo !== undefined) closeSync(repo);
    }
  }

  function readSource(folder) {
    try {
      const text = readText(folder + '/' + sourceFile);
      const source = text && JSON.parse(text);
      if (source?.type === 'snapshot' && typeof source.url === 'string' && source.url.startsWith('https://github.com/')
        && /^snapshot-[a-f0-9-]{36}$/.test(source.copy)) return source;
      if (source?.type === 'linked' && validLocation(source.location) && /^\d+:\d+$/.test(source.identity)
        && validName(source.name) && (source.copy === undefined || source.copy === '' || /^snapshot-[a-f0-9-]{36}$/.test(source.copy))) return source;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (!unavailable(error) && !(error instanceof SyntaxError)) throw error;
    }
    throw new SourceError('Skill registration is invalid');
  }

  function copyPath(folder, copy) { return copy ? folder + '/' + copy : folder; }

  function listSkills(store) {
    const skills = readdirSync(store).sort().filter(validName).flatMap(id => {
      const path = root + '/' + id;
      let fd;
      try {
        fd = openSync(store + '/' + id, dirFlags);
        const folder = fdPath(fd);
        const source = readSource(folder);
        if (source?.type === 'linked') {
          const { location, identity, name } = source;
          const skill = linkedSkill(location, identity);
          const base = repoPath(location.repository);
          return [{ id, name: skill?.name ?? name, description: skill?.description ?? '', type: 'linked', location,
            path: copyPath(base, location.path) + '/SKILL.md',
            problem: skill ? undefined : 'Linked repository or valid SKILL.md is unavailable' }];
        }
        let content;
        let skill;
        try {
          if (source) content = openSync(copyPath(folder, source.copy), dirFlags);
          skill = readSkill(content === undefined ? folder : fdPath(content));
        } catch (error) { if (!unavailable(error)) throw error; }
        finally { if (content !== undefined) closeSync(content); }
        return [{ id, name: skill?.name ?? id, description: skill?.description ?? '', path: copyPath(path, source?.copy) + '/SKILL.md',
          ...(source ? { type: 'snapshot', url: source.url } : { type: 'local' }),
          problem: skill ? undefined : 'No valid SKILL.md in the skill folder' }];
      } catch (error) {
        if (fd === undefined && unavailable(error)) return [];
        if (!unavailable(error) && !(error instanceof SourceError)) throw error;
        return [{ id, name: id, description: '', path: path + '/SKILL.md', type: 'local', problem: error instanceof SourceError
          ? error.message : 'Skill files are unavailable' }];
      } finally { if (fd !== undefined) closeSync(fd); }
    });
    const active = skills.filter(skill => !skill.problem);
    for (const skill of active) {
      if (skill.id !== skill.name && active.some(other => other !== skill && other.name === skill.name)) skill.problem = 'Another skill uses this name';
    }
    return skills;
  }

  function fileMetadata(files) {
    const error = uploadError(files);
    if (error) throw new SourceError(error);
    const skill = metadata(Buffer.from(files.find(file => file.path === 'SKILL.md').data, 'base64').toString('utf8'));
    if (!skill) throw new SourceError('SKILL.md needs a valid name and description in its frontmatter');
    return skill;
  }

  function writeFiles(folder, files) {
    for (const { path, data } of files) {
      const file = folder + '/' + path;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
    }
  }

  function saveSource(folder, source) {
    const stage = folder + '/.source-' + randomUUID();
    try {
      writeFileSync(stage, JSON.stringify(source), { flag: 'wx', mode: 0o600 });
      renameSync(stage, folder + '/' + sourceFile);
    } finally { rmSync(stage, { force: true }); }
  }

  function checkCopyRemoval(folder) {
    accessSync(folder, constants.W_OK | constants.X_OK);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fd = openSync(folder + '/' + entry.name, dirFlags);
      try { checkCopyRemoval(fdPath(fd)); }
      finally { closeSync(fd); }
    }
  }

  function convertToLinked(store, target, folder, prior, registration) {
    if (prior?.type === 'linked') throw new SourceError('Unlink the existing repository skill first');
    if (prior && readdirSync(folder).some(entry => entry !== sourceFile && entry !== prior.copy)) {
      throw new SourceError('Move extra files out of the snapshot registration folder before converting: ' + root + '/' + basename(target));
    }
    let content;
    try {
      if (prior) content = openSync(copyPath(folder, prior.copy), dirFlags);
      const installed = readSkill(prior ? fdPath(content) : folder);
      if (!installed) throw new SourceError('The installed copy has no valid SKILL.md');
      if (installed.name !== registration.name) throw new SourceError('Select a repository skill with the same name as the installed copy');
      checkCopyRemoval(folder);
    } catch (error) {
      if (unavailable(error)) throw new SourceError('The installed copy is unavailable or cannot be removed');
      throw error;
    } finally { if (content !== undefined) closeSync(content); }

    const stage = mkdtempSync(store + '/.link-');
    const next = stage + '/linked';
    const previous = stage + '/previous';
    const recoveryPath = root + '/' + basename(stage) + '/previous';
    try {
      mkdirSync(next, { mode: 0o700 });
      saveSource(next, registration);
      renameSync(target, previous);
      try { renameSync(next, target); }
      catch (error) {
        try { renameSync(previous, target); }
        catch { throw new SourceError('Could not restore the installed copy. It is at ' + recoveryPath); }
        throw error;
      }
      // Keep the linked registration usable if cleanup fails after publication.
      try { rmSync(previous, { recursive: true }); }
      catch { throw new SourceError('Skill linked, but could not fully remove the old copy at ' + recoveryPath); }
    } finally {
      rmSync(next, { recursive: true, force: true });
      if (!lstatSync(previous, { throwIfNoEntry: false })) rmdirSync(stage);
    }
  }

  async function fetchSnapshot(url) {
    try { return await githubFiles(url); }
    catch (error) { throw new SourceError(error.message); }
  }

  async function manage({ action, files, name, source, cwd, url, location }, store) {
    if (action === 'list') return;
    const adding = action === 'install' || action === 'github' || action === 'path';
    const linking = action === 'link' || action === 'convert' || action === 'link-path';
    if (action === 'link' && name !== undefined) throw new SourceError('Refresh the page before converting a skill');
    if (action === 'convert' && !validName(name)) throw new SourceError('Select an installed skill to convert');
    let details;
    if (adding) {
      if (action === 'github') files = await fetchSnapshot(url);
      if (action === 'path') {
        try { files = pathFiles(source, cwd); }
        catch (error) {
          if (['ELOOP', 'ENOTDIR'].includes(error.code)) throw new SourceError('Use a guest path without symbolic links');
          if (unavailable(error)) throw new SourceError('Skill source is unavailable in the VM');
          throw error;
        }
      }
      details = fileMetadata(files);
      name = details.name;
    } else if (linking) {
      if (action === 'link-path') location = linkFromSource(source, cwd);
      if (!validLocation(location)) throw new SourceError('Use a folder path relative to the selected repository');
      details = linkedSkill(location);
      if (!details) throw new SourceError('Select an existing repository folder with a valid SKILL.md and no symbolic links in its path');
    }
    const linkNew = linking && name === undefined;
    if (linkNew) name = details.name;
    if (!validName(name)) throw new SourceError('Enter a valid skill name');
    const target = store + '/' + name;
    const registration = linking && { type: 'linked', location, name: details.name, identity: details.identity };
    if (details && listSkills(store).some(skill => skill.id !== name && !skill.problem && skill.name === details.name)) {
      throw new SourceError('Another installed skill uses this name');
    }

    if (adding || linkNew) {
      if (lstatSync(target, { throwIfNoEntry: false })) throw new SourceError('A skill with this name already exists');
      const stage = mkdtempSync(store + '/.install-');
      try {
        if (linkNew) saveSource(stage, registration);
        else if (action === 'github') {
          const copy = 'snapshot-' + randomUUID();
          writeFiles(copyPath(stage, copy), files);
          saveSource(stage, { type: 'snapshot', url, copy });
        } else writeFiles(stage, files);
        renameSync(stage, target);
      } finally { rmSync(stage, { recursive: true, force: true }); }
    } else {
      let fd;
      try { fd = openSync(target, dirFlags); }
      catch (error) {
        if (unavailable(error)) throw new SourceError('Installed skill not found');
        throw error;
      }
      try {
        const folder = fdPath(fd);
        const prior = readSource(folder);
        if (linking) {
          convertToLinked(store, target, folder, prior, registration);
        } else if (action === 'update') {
          if (prior?.type !== 'snapshot') throw new SourceError('Only GitHub snapshots can be updated');
          files = await fetchSnapshot(prior.url);
          if (fileMetadata(files).name !== name) throw new SourceError('The GitHub skill name changed. Select a source with the original name');
          const copy = 'snapshot-' + randomUUID();
          try {
            writeFiles(copyPath(folder, copy), files);
            // Publish the new snapshot only after all its files pass validation and have been written.
            saveSource(folder, { ...prior, copy });
          } catch (error) {
            rmSync(copyPath(folder, copy), { recursive: true, force: true });
            throw error;
          }
          try { rmSync(copyPath(folder, prior.copy), { recursive: true, force: true }); }
          catch { return { changed: name, preservedPath: copyPath(root + '/' + name, prior.copy) }; }
        } else if (action === 'remove') {
          if (prior?.type === 'linked') throw new SourceError('Use Unlink for a repository skill');
          rmSync(target, { recursive: true });
        } else if (action === 'unlink') {
          if (prior?.type !== 'linked') throw new SourceError('Only repository skills can be unlinked');
          if (readdirSync(folder).some(entry => entry !== sourceFile)) {
            throw new SourceError('Move the old copy and any extra files out of the registration folder before unlinking: ' + root + '/' + name);
          }
          rmSync(folder + '/' + sourceFile);
          rmdirSync(target);
        } else throw new SourceError('Unknown skill action');
      } finally { closeSync(fd); }
    }
    return { changed: name };
  }

  async function run(request) {
    const repositories = repositoryChoices();
    if (['install', 'github', 'path', 'link', 'link-path'].includes(request.action)) mkdirSync(root, { recursive: true, mode: 0o700 });
    let fd;
    try { fd = openDirectory(root); }
    catch (error) {
      if (error.code === 'ENOENT') return request.action === 'list' ? { skills: [], repositories } : { error: 'Installed skill not found' };
      throw error;
    }
    try {
      const store = fdPath(fd);
      const outcome = await manage(request, store);
      return { skills: listSkills(store), repositories, ...outcome };
    } catch (error) {
      if (error instanceof SourceError) return { error: error.message };
      throw error;
    } finally { closeSync(fd); }
  }

  process.stdout.write(JSON.stringify(await run(JSON.parse(readFileSync(0, 'utf8')))));
`;

type GuestSkillRequest = SkillRequest | { action: 'path' | 'link-path'; source: string; cwd: string; name?: string };
let changing = false;

async function requestSkills(request: GuestSkillRequest, abort?: AbortSignal): Promise<SkillResult> {
  const write = request.action !== 'list';
  if (write && changing) return { error: 'Another skill change is in progress' };
  if (write) changing = true;
  const timeout = AbortSignal.timeout(request.action === 'github' || request.action === 'update' ? 70_000 : 30_000);
  const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;
  try {
    signal.throwIfAborted();
    const { connection, cwd } = makeGuestTools();
    try {
      const output: Uint8Array[] = [];
      const child = await openProcess(connection, {
        argv: [process.execPath, '--input-type=module', '-e', guestSkills, '--', root, cwd],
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
    return { error: abort?.aborted ? 'Skill request cancelled' : timeout.aborted ? 'Skill request timed out' : 'Could not manage agent skills' };
  } finally {
    if (write) changing = false;
  }
}

export async function manageSkills(request: SkillRequest, abort?: AbortSignal): Promise<SkillResult> {
  if (!isSkillAction(request.action)) return { error: 'Unknown skill action' };
  return requestSkills(request, abort);
}

export function makeSkillInstaller(cwd: string) {
  return defineTool({
    name: 'install_skill',
    description: 'Install, link, convert or update a trusted skill only when a person explicitly requests that change. Review SKILL.md and supporting files at the source before calling. Set reviewed to true only after review. Install a public GitHub snapshot or copy a VM folder or SKILL.md. Link a VM folder or SKILL.md in an existing workspace repository without copying or pulling. To convert an installed copy to linked, give its installed name and select the same skill in the repository. Conversion removes the installed copy and keeps only the link registration. To update a snapshot, review the new files at its saved URL and give its installed name. This tool does not run the skill.',
    callers: ['model'],
    replay: 'unsafe',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['install', 'link', 'update'] },
        source: { type: 'string', minLength: 1, maxLength: 4095 },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        reviewed: { type: 'boolean', const: true },
      },
      required: ['action', 'reviewed'],
      additionalProperties: false,
    } as const,
    async execute({ action, source, name, reviewed }, api, ctx) {
      const error = (text: string) => ({ isError: true, output: [{ type: 'text' as const, text }] });
      if (reviewed !== true) return error('Review the source before changing a skill');
      let request: GuestSkillRequest;
      if (action === 'update') {
        if (!name || source !== undefined) return error('Give only the installed snapshot name for an update');
        request = { action, name };
      } else {
        if (!source) return error('Give the skill source');
        if (action === 'install' && name !== undefined) return error('Use link to convert an installed skill');
        const directory = (await api.agent(ctx)).cwd ?? cwd;
        request = action === 'link' ? { action: 'link-path', source, name, cwd: directory }
          : /^\w+:\/\//.test(source) ? { action: 'github', url: source } : { action: 'path', source, cwd: directory };
      }
      const result = await requestSkills(request, ctx.abortSignal);
      if ('error' in result) return error(result.error);
      const skill = result.skills.find(skill => skill.id === result.changed)!;
      const preserved = action === 'update' ? result.preservedPath : undefined;
      const verb = action === 'link' ? 'Linked' : action === 'update' ? 'Updated' : 'Installed';
      return { output: [{ type: 'text', text: verb + ' skill: ' + skill.path + (preserved ? '\nPrevious copy kept at ' + preserved : '') }] };
    },
  });
}
