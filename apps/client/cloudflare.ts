import { constants, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Config = { hostname: string; teamDomain: string; audience: string };
type Identity = { email: string; expires: number };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readConfig(): Config | undefined {
  let source;
  try {
    source = readFileSync(join(homedir(), '.config/cloud-agents/cloudflare.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const config: unknown = JSON.parse(source);
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  if (!object(config) || Object.keys(config).length !== 3 ||
    typeof config.hostname !== 'string' || !new RegExp(`^(?=.{1,253}$)(?:${label}\\.)+${label}$`, 'i').test(config.hostname) ||
    typeof config.teamDomain !== 'string' || !new RegExp(`^${label}\\.cloudflareaccess\\.com$`).test(config.teamDomain) ||
    typeof config.audience !== 'string' || !/^\S+$/.test(config.audience)) {
    throw new Error('Invalid ~/.config/cloud-agents/cloudflare.json');
  }
  return { hostname: config.hostname.toLowerCase(), teamDomain: config.teamDomain, audience: config.audience };
}

export const cloudflare = readConfig();
export const publicPort = 4313;
const issuer = cloudflare && `https://${cloudflare.teamDomain}`;
const identities = new WeakMap<IncomingMessage, Identity>();

let keys = new Map<string, KeyObject>();
let keysExpire = 0;
let retryAt = 0;
let refresh: Promise<void> | undefined;

async function refreshKeys(issuer: string) {
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {
    redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('Cloudflare Access keys unavailable');
  const jwks: unknown = await response.json();
  if (!object(jwks) || !Array.isArray(jwks.keys)) throw new Error('Invalid Cloudflare Access keys');
  const next = new Map<string, KeyObject>();
  for (const jwk of jwks.keys) {
    if (!object(jwk) || jwk.kty !== 'RSA' || (jwk.alg !== undefined && jwk.alg !== 'RS256') ||
      (jwk.use !== undefined && jwk.use !== 'sig')) continue;
    const { kid, n, e } = jwk;
    if (typeof kid !== 'string' || !kid || typeof n !== 'string' || typeof e !== 'string' || next.has(kid)) {
      throw new Error('Invalid Cloudflare Access signing key');
    }
    next.set(kid, createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' }));
  }
  keys = next;
  keysExpire = Date.now() + 300_000;
}

async function signingKey(issuer: string, kid: string) {
  const now = Date.now();
  const key = now < keysExpire && keys.get(kid);
  if (key) return key;
  // Unknown key IDs can signal rotation. Limit refreshes from unverified requests.
  if (!refresh && now >= retryAt) {
    retryAt = now + 10_000;
    refresh = refreshKeys(issuer).finally(() => { refresh = undefined; });
  }
  await refresh;
  if (Date.now() < keysExpire) return keys.get(kid);
}

export async function authenticateAccess(req: IncomingMessage): Promise<boolean> {
  identities.delete(req);
  if (!cloudflare || !issuer) return false;
  const { host, 'cf-access-jwt-assertion': assertion } = req.headersDistinct;
  if (host?.length !== 1 || host[0] !== cloudflare.hostname || assertion?.length !== 1) return false;
  const parts = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(assertion[0]);
  if (!parts) return false;
  const [, header, payload, signature] = parts;
  try {
    const jwt: unknown = JSON.parse(Buffer.from(header, 'base64url').toString());
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!object(jwt) || jwt.alg !== 'RS256' || typeof jwt.kid !== 'string' || !jwt.kid || 'crit' in jwt ||
      !object(claims) || claims.iss !== issuer || claims.type !== 'app' || 'common_name' in claims) return false;
    const { aud, email, sub, exp, nbf } = claims;
    if ((aud !== cloudflare.audience && !(Array.isArray(aud) && aud.includes(cloudflare.audience))) ||
      typeof email !== 'string' || !email.trim() || typeof sub !== 'string' || !sub.trim() ||
      typeof exp !== 'number' || !Number.isFinite(exp * 1_000) ||
      (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf)))) return false;
    const expires = exp * 1_000;
    const key = await signingKey(issuer, jwt.kid);
    const now = Date.now();
    if (!key || now >= expires || (nbf !== undefined && now / 1_000 < nbf) ||
      !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), {
        key, padding: constants.RSA_PKCS1_PADDING,
      }, Buffer.from(signature, 'base64url'))) return false;
    identities.set(req, { email: email.trim().toLowerCase(), expires });
    return true;
  } catch {
    return false;
  }
}

export function accessIdentity(req: IncomingMessage): Identity | undefined {
  return identities.get(req);
}
