import { isIP } from 'node:net';
import type { Credential } from '@earendil-works/pi-ai';
import type { BrokerCall } from '../../packages/protocol/broker.ts';

function domains(values: unknown) {
  if (values === undefined) return;
  if (!Array.isArray(values) || values.length > 100 || values.some(value => typeof value !== 'string' || value.length > 2048)) throw new Error('Invalid domains');
  return values;
}

export async function brokerExa(credential: Credential, call: Exclude<BrokerCall, { op: 'catalog' }>, emit: (data: unknown) => void, signal: AbortSignal) {
  if (credential.type !== 'api_key' || !credential.key || call.model !== call.op) throw new Error('Invalid Exa request');
  let body;
  if (call.op === 'search') {
    const { query, numResults, startPublishedDate, includeDomains, excludeDomains, contents } = call.input as {
      query: string; numResults: number; startPublishedDate?: string; includeDomains?: string[]; excludeDomains?: string[];
      contents: { highlights: { maxCharacters: number } };
    };
    if (typeof query !== 'string' || query.length > 16000 || !Number.isInteger(numResults) || numResults < 1 || numResults > 10 ||
        (startPublishedDate !== undefined && typeof startPublishedDate !== 'string')) throw new Error('Invalid Exa search');
    body = { query, type: 'auto', numResults, startPublishedDate, includeDomains: domains(includeDomains), excludeDomains: domains(excludeDomains),
      contents: { highlights: { maxCharacters: contents.highlights.maxCharacters === 250 ? 250 : 900 } } };
  } else if (call.op === 'contents') {
    const { urls, text } = call.input as { urls: string[]; text: { maxCharacters: number } };
    const url = Array.isArray(urls) && urls.length === 1 && typeof urls[0] === 'string' && URL.parse(urls[0]);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048 ||
        isIP(url.hostname) || !url.hostname.includes('.') || !Number.isInteger(text.maxCharacters) || text.maxCharacters < 1 || text.maxCharacters > 12000) {
      throw new Error('Invalid Exa contents');
    }
    body = { urls: [url.href], text: { maxCharacters: text.maxCharacters } };
  } else throw new Error('Invalid Exa operation');
  signal.throwIfAborted();
  let cost = NaN;
  try {
    const response = await fetch(`https://api.exa.ai/${call.op}`, {
      method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-api-key': credential.key }, body: JSON.stringify(body),
    });
    if (response.ok) {
      const data = await response.json();
      if (Array.isArray(data.results)) {
        cost = data.costDollars?.total ?? NaN;
        emit({ results: data.results });
      }
    } else await response.body?.cancel();
  } catch {
    // An interrupted request can still be billed. No result and unknown cost prevent automatic retries.
  }
  return { tokens: 0, cost };
}
