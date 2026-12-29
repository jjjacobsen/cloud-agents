import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bearerToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(value);
}

async function readConfig() {
  try {
    const config: unknown = JSON.parse(await readFile(process.argv[2], 'utf8'));
    if (!object(config) || Object.keys(config).length !== 5) throw new Error();
    const { account, group, apiToken, token, port } = config;
    if (typeof account !== 'string' || !/^[a-f0-9]{32}$/i.test(account) ||
      typeof group !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(group) ||
      !bearerToken(apiToken) || !bearerToken(token) ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    return { account: account.toLowerCase(), group: group.toLowerCase(), apiToken, token, port };
  } catch {
    throw new Error('Invalid Access group broker configuration');
  }
}

const config = await readConfig();
const groupUrl = `https://api.cloudflare.com/client/v4/accounts/${config.account}/access/groups/${config.group}`;

function hash(value: string) {
  return createHash('sha256').update(value).digest();
}

const bearerHash = hash(`Bearer ${config.token}`);
const atom = "[a-z0-9!#$%&'+/=`^_{|}~-]+";
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const address = new RegExp(`^(?=[^@]{1,64}@)${atom}(?:\\.${atom})*@(?:${label}\\.)+${label}$`, 'i');

function validEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && address.test(value);
}

type EmailRule = { email: { email: string } };

function emailRule(rule: unknown): rule is EmailRule {
  return object(rule) && Object.keys(rule).length === 1 && object(rule.email) &&
    Object.keys(rule.email).length === 1 && validEmail(rule.email.email);
}

function noRules(rules: unknown) {
  return rules === undefined || (Array.isArray(rules) && rules.length === 0);
}

async function cloudflare(method: 'GET' | 'PUT', body?: string) {
  const response = await fetch(groupUrl, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(5_000),
    headers: { Authorization: `Bearer ${config.apiToken}`, 'Content-Type': 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Cloudflare Access group request failed');
  }
  const data: unknown = await response.json();
  if (!object(data) || data.success !== true) throw new Error('Cloudflare Access group request failed');
  return data.result;
}

async function addEmail(email: string, res: ServerResponse) {
  const group = await cloudflare('GET');
  if (!object(group) || group.id !== config.group || typeof group.name !== 'string' || !group.name.trim() ||
    (group.is_default !== undefined && group.is_default !== false) || !noRules(group.exclude) || !noRules(group.require) ||
    !Array.isArray(group.include) || !group.include.every(emailRule)) {
    throw new Error('Expected a dedicated Access group with exact email rules only');
  }
  if (res.destroyed || group.include.some(rule => rule.email.email === email)) return;
  await cloudflare('PUT', JSON.stringify({ name: group.name, include: [...group.include, { email: { email } }] }));
}

async function readEmail(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2_048) return;
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (object(body) && Object.keys(body).length === 1 && validEmail(body.email)) return body.email;
}

function finish(res: ServerResponse, status: number) {
  if (!res.destroyed) res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close' }).end();
}

let updates = Promise.resolve();
const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000, connectionsCheckingInterval: 1_000 }, async (req, res) => {
  if (req.url !== '/invite') return finish(res, 404);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return finish(res, 405);
  }
  const auth = req.headersDistinct.authorization;
  if (auth?.length !== 1 || !timingSafeEqual(bearerHash, hash(auth[0]))) return finish(res, 401);

  const email = await readEmail(req).catch(() => undefined);
  if (!email) return finish(res, 400);

  // Serialize each read-modify-write for this dedicated group.
  const update = updates.then(() => {
    if (!res.destroyed) return addEmail(email, res);
  });
  updates = update.catch(() => {});
  try {
    await update;
    finish(res, 204);
  } catch {
    finish(res, 502);
  }
});
server.on('error', () => { throw new Error('Could not start Access group broker'); });
server.listen(config.port, '127.0.0.1');
