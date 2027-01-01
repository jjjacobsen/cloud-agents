import { isIP } from 'node:net';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { brokerExa, brokerMessage, brokerResult } from './broker-models.ts';
import { getVariable } from './environment.ts';

const keySettings = 'Settings → Agents → Environment variables';
const recencyDays = { day: 1, week: 7, month: 30, year: 365 };
const maxFetchCharacters = 12_000;

type ExaResult = { url: string; title?: string; publishedDate?: string; highlights?: string[]; text?: string };

function publicUrl(value: string) {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.href.length > 2048) return;
  const host = url.hostname.replace(/\.$/, '');
  // Block IP literals and local names. Exa handles DNS and crawling.
  if (!host.includes('.') || isIP(host) || /(?:\.(?:local|localhost|localdomain|internal|test|invalid|example|onion)|(?:^|\.)home\.arpa)$/.test(host)) return;
  return url.href;
}

function oneLine(text: string, limit: number) {
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

async function exa(endpoint: 'search' | 'contents', body: object, callerSignal: AbortSignal | undefined, format: (results: ExaResult[]) => string) {
  const timeout = AbortSignal.timeout(30_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  // Use a VM-local key only when no shared Exa grant is known. Never retry a broker denial or failure with another key.
  const connection = brokerExa();
  if (connection) {
    let data: { results: ExaResult[] };
    try {
      data = await brokerResult({ op: endpoint, id: connection, model: endpoint, input: body }, signal);
    } catch (error) {
      callerSignal?.throwIfAborted();
      const message = error instanceof Error && brokerMessage(error.message);
      return { isError: true, output: [{ type: 'text' as const, text: timeout.aborted ? 'Exa request timed out' : message || 'Exa request failed' }] };
    }
    if (!Array.isArray(data.results)) throw new Error('Exa API response is missing results');
    return { output: [{ type: 'text' as const, text: format(data.results) }] };
  }
  const key = getVariable('EXA_API_KEY')?.trim();
  if (!key) throw new Error(`Add EXA_API_KEY in ${keySettings}`);
  let response: Response;
  let data: { results: ExaResult[] } | undefined;
  try {
    response = await fetch(`https://api.exa.ai/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (response.ok) data = await response.json();
    else await response.body?.cancel();
  } catch {
    if (callerSignal?.aborted) throw new Error('Exa request cancelled');
    if (timeout.aborted) throw new Error('Exa request timed out');
    throw new Error('Could not read the Exa API response');
  }
  if (response.status === 401 || response.status === 403) throw new Error(`Exa denied access. Check EXA_API_KEY in ${keySettings}`);
  if (!response.ok) throw new Error(`Exa API request failed (HTTP ${response.status})`);
  if (!Array.isArray(data?.results)) throw new Error('Exa API response is missing results');
  const text = format(data.results).replaceAll(encodeURIComponent(key), '[REDACTED]').replaceAll(key, '[REDACTED]');
  return { output: [{ type: 'text' as const, text }] };
}

export const search = defineExtension({
  name: 'search',
  tools: [defineTool({
    name: 'web_search',
    description: 'Search the web for current, niche, or factual information. Returns numbered sources and relevant excerpts, not a synthesized answer. Cite sources as [n].',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Web search query' },
        mode: { type: 'string', enum: ['answer', 'results'], description: 'Use answer (default) for longer excerpts or results for short excerpts' },
        numResults: { type: 'integer', minimum: 1, maximum: 10, description: 'Number of sources to request (default 8)' },
        recencyFilter: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Limit by publication date' },
        domainFilter: { type: 'array', items: { type: 'string' }, description: 'Include domains or domain paths. Prefix with - to exclude. Example: ["example.com/docs", "-other.example.com"]' },
      },
      required: ['query'],
      additionalProperties: false,
    } as const,
    async execute(args, _api, ctx) {
      const { query, mode, numResults = 8, recencyFilter, domainFilter = [] } = args as {
        query: string; mode?: 'answer' | 'results'; numResults?: number; recencyFilter?: keyof typeof recencyDays; domainFilter?: string[];
      };
      const searchQuery = query.trim();
      if (!searchQuery) throw new Error('Enter a search query');
      const domains = domainFilter.map(domain => domain.trim());
      const includeDomains = domains.filter(domain => domain && !domain.startsWith('-'));
      const excludeDomains = domains.filter(domain => domain.startsWith('-')).map(domain => domain.slice(1).trim()).filter(Boolean);
      const startPublishedDate = recencyFilter && new Date(Date.now() - recencyDays[recencyFilter] * 86_400_000).toISOString();
      const maxCharacters = mode === 'results' ? 250 : 900;
      return exa('search', {
        query: searchQuery, type: 'auto', numResults, startPublishedDate,
        includeDomains: includeDomains.length ? includeDomains : undefined,
        excludeDomains: excludeDomains.length ? excludeDomains : undefined,
        contents: { highlights: { maxCharacters } },
      }, ctx.abortSignal, results => {
        const sources = new Map<string, string>();
        for (const result of results) {
          const url = publicUrl(result.url);
          if (!url || sources.has(url)) continue;
          const title = result.title && oneLine(result.title, 200);
          const date = result.publishedDate && oneLine(result.publishedDate, 64);
          const excerpt = result.highlights && oneLine(result.highlights.join(' '), maxCharacters);
          sources.set(url, [`[${sources.size + 1}] ${title ? `${title} (${url})` : url}`, date && `Published: ${date}`, excerpt].filter(Boolean).join('\n'));
          if (sources.size === numResults) break;
        }
        return sources.size ? `Sources:\n${[...sources.values()].join('\n\n')}` : 'No results found';
      });
    },
  }), defineTool({
    name: 'web_fetch',
    description: 'Use Exa to extract page text from one public HTTP or HTTPS URL. Returns the source and page text, not a synthesized answer.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 1, maxLength: 2048, description: 'Public HTTP or HTTPS URL with a hostname and no credentials' },
        maxCharacters: { type: 'integer', minimum: 1, maximum: maxFetchCharacters, description: 'Maximum page text characters (default 8000)' },
      },
      required: ['url'],
      additionalProperties: false,
    } as const,
    async execute(args, _api, ctx) {
      const { url, maxCharacters = 8000 } = args as { url: string; maxCharacters?: number };
      const target = publicUrl(url);
      if (!target) throw new Error('Enter a public HTTP or HTTPS URL with a hostname and no credentials');
      return exa('contents', { urls: [target], text: { maxCharacters } }, ctx.abortSignal, ([page]) => {
        const text = page?.text?.trim();
        if (!text) throw new Error('Exa could not extract text from this URL. Check that the page is public and accessible');
        const source = publicUrl(page.url) ?? target;
        const title = page.title && oneLine(page.title, 200);
        return `${title ? `${title}\n` : ''}Source: ${source}\n\n${text.slice(0, maxCharacters)}`;
      });
    },
  })],
});
