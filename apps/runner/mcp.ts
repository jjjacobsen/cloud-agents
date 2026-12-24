import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineExtension, defineTool, type Registry, type ToolRegistration } from '@earendil-works/pi-durable';
import {
  createMcpToolName, isMcpInputSchemaDeclarable, McpClient, McpHttpError, McpTimeoutError,
  mcpNamespace, normalizeMcpInputSchema, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport, toLlmContent,
} from '@earendil-works/pi-mcp';
import type { McpRequest, McpResult } from '../../packages/protocol/mcp.ts';

const stateDir = join(homedir(), '.local/state/cloud-agents');
const path = join(stateDir, 'mcp.json');
const stateLimit = 64 * 1024;
type Server = { name: string; url: string; token?: string };

function readServers(): Server[] {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Could not read MCP settings');
  }
}

function saveServers(text: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function withClient<T>(server: Server, signal: AbortSignal, run: (client: McpClient) => Promise<T>) {
  const client = new McpClient({ name: 'Cloud Agents', version: '1.0.0', connectTimeoutMs: 10_000 });
  try {
    signal.throwIfAborted();
    await client.connect(new StreamableHttpTransport({
      url: server.url,
      headers: server.token ? { Authorization: `Bearer ${server.token}` } : undefined,
      openGetStream: false,
      fetch(input, init) {
        if (new URL(input).protocol !== 'https:') throw new Error('MCP requires HTTPS');
        return fetch(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      },
    }));
    return await run(client);
  } finally {
    await client.close();
  }
}

function errorMessage(error: unknown, signal: AbortSignal, fallback: string) {
  // Remote HTTP bodies and protocol errors can contain credentials.
  if (signal.aborted || error instanceof McpTimeoutError) return 'MCP request timed out';
  if (error instanceof McpHttpError && (error.status === 401 || error.status === 403)) return 'MCP server denied access';
  return fallback;
}

export function makeMcp(registry: Registry) {
  const extension = defineExtension({ name: 'cloud-mcp' });
  let servers = new Map(readServers().map(server => [server.name, server]));
  const discoveries = new WeakMap<Server, AbortSignal>();
  const toolSets = new Map<string, ToolRegistration[]>();

  function publish() {
    registry.install(defineExtension({ ...extension, tools: [...toolSets.values()].flat() }));
  }

  async function discover(server: Server): Promise<McpResult> {
    const signal = AbortSignal.timeout(12_000);
    discoveries.set(server, signal);
    try {
      const tools = await withClient(server, signal, client => client.serverCapabilities?.tools
        ? client.listTools({ signal }) : Promise.resolve([]));
      if (servers.get(server.name) !== server || discoveries.get(server) !== signal) return { error: 'MCP server changed during the test' };
      const remoteNames = new Set<string>();
      const used = new Set<string>();
      const namespace = { name: mcpNamespace(server.name), description: `MCP tools from ${server.name}` };
      const registrations: ToolRegistration[] = [];
      for (const tool of tools) {
        if (remoteNames.has(tool.name) || (server.token && JSON.stringify(tool).includes(server.token))) continue;
        const name = createMcpToolName(server.name, tool.name, candidate => /[^A-Za-z0-9_]/.test(tool.name) || used.has(candidate));
        if (used.has(name)) continue;
        remoteNames.add(tool.name);
        used.add(name);
        const parameters = normalizeMcpInputSchema(tool.inputSchema);
        registrations.push(defineTool({
          name, namespace, parameters,
          description: typeof tool.description === 'string' ? tool.description : tool.name,
          callers: isMcpInputSchemaDeclarable(parameters) ? ['model', 'tools'] : ['tools'],
          replay: 'unsafe',
          async execute(args, _api, { abortSignal }) {
            if (servers.get(server.name) !== server) {
              return { isError: true, output: [{ type: 'text', text: 'MCP server settings changed' }] };
            }
            const timeout = AbortSignal.timeout(60_000);
            const signal = abortSignal ? AbortSignal.any([timeout, abortSignal]) : timeout;
            try {
              const result = await withClient(server, signal, async client => {
                if (client.protocolVersion === STATELESS_PROTOCOL_VERSION) {
                  const available = await client.listTools({ signal });
                  if (!available.some(item => item.name === tool.name)) throw new Error('MCP tool unavailable');
                }
                return client.callTool(tool.name, args as Record<string, unknown>, { signal, timeoutMs: 60_000 });
              });
              const output = toLlmContent(result).map(block => block.type === 'text' && server.token
                ? { ...block, text: block.text.replaceAll(server.token, '[redacted]') } : block);
              return { output, isError: result.isError === true };
            } catch (error) {
              return { isError: true, output: [{ type: 'text', text: errorMessage(error, timeout, 'MCP tool call failed') }] };
            }
          },
        }));
      }
      toolSets.set(server.name, registrations);
      publish();
      return { tools: [...remoteNames].sort() };
    } catch (error) {
      return { error: errorMessage(error, signal, 'Could not connect to MCP server or list its tools') };
    }
  }

  function list(): McpResult {
    return { servers: [...servers.values()].sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, url, token }) => ({ name, url, hasToken: Boolean(token) })) };
  }

  return {
    extension,
    async load() { await Promise.all([...servers.values()].map(discover)); },
    async manage(request: McpRequest): Promise<McpResult> {
      if (!request || typeof request !== 'object') return { error: 'Invalid MCP request' };
      if (request.action === 'list') return list();
      const { name } = request;
      if (typeof name !== 'string' || name.length > 40 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        return { error: 'Use a name with lowercase letters, numbers, or hyphens' };
      }
      const previous = servers.get(name);
      if (request.action === 'test') return previous ? discover(previous) : { error: 'MCP server not found' };
      const next = new Map(servers);
      if (request.action === 'set') {
        const url = typeof request.url === 'string' && request.url.length <= 2048 ? URL.parse(request.url) : null;
        if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
          return { error: 'Use an HTTPS URL without credentials or a fragment' };
        }
        if (/^(?:127\.|0\.0\.0\.0$|\[::1?\]$)|(?:^|\.)localhost\.?$/.test(url.hostname)) return { error: 'Use a remote MCP server' };
        const token = request.token;
        if (token !== undefined && token !== null && (typeof token !== 'string' || token.length > 4096 || !/^[a-zA-Z0-9._~+/\-]+=*$/.test(token))) {
          return { error: 'Enter a valid bearer token' };
        }
        if (token === undefined && previous?.token && previous.url !== url.href) {
          return { error: 'Enter or remove the saved token before changing the URL' };
        }
        const savedToken = token === undefined ? previous?.token : token ?? undefined;
        if (savedToken && (url.href.includes(savedToken) || url.href.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).includes(savedToken))) return { error: 'Put credentials in the token field, not the URL' };
        next.set(name, { name, url: url.href, token: savedToken });
      } else if (request.action === 'remove') {
        if (!next.delete(name)) return list();
      } else {
        return { error: 'Unknown MCP action' };
      }
      const text = JSON.stringify([...next.values()]);
      if (Buffer.byteLength(text) > stateLimit) return { error: 'MCP settings exceed 64 KiB' };
      try {
        saveServers(text);
      } catch {
        return { error: 'Could not save MCP settings' };
      }
      servers = next;
      if (toolSets.delete(name)) publish();
      const server = servers.get(name);
      if (server) void discover(server);
      return list();
    },
  };
}
