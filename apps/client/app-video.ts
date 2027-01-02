import { once } from 'node:events';
import type { ServerResponse } from 'node:http';

const chunkSize = 512 * 1024;
const active = new Map<string, number>();

function decode(result: unknown, start: number, end: number, total?: number) {
  if (!result || typeof result !== 'object' || !('kind' in result) || result.kind !== 'mp4' ||
      !('start' in result) || result.start !== start || !('total' in result) || typeof result.total !== 'number' ||
      !Number.isSafeInteger(result.total) || result.total <= start || (total !== undefined && total !== result.total) ||
      !('body' in result) || typeof result.body !== 'string') return;
  const length = Math.min(end, result.total - 1) - start + 1;
  if (result.body.length !== Math.ceil(length / 3) * 4) return;
  const bytes = Buffer.from(result.body, 'base64');
  if (bytes.length === length && bytes.toString('base64') === result.body) return { bytes, total: result.total };
}

export async function streamAppVideo(
  device: string, res: ServerResponse, header: string | undefined, authorized: () => boolean,
  read: (start: number, end: number) => Promise<unknown>,
) {
  if (res.destroyed) return;
  const count = active.get(device) ?? 0;
  if (count >= 12) return void res.writeHead(429).end();
  active.set(device, count + 1);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');

  const controller = new AbortController();
  const closed = () => controller.abort();
  res.once('close', closed);
  function stop(status: number) {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(status).end();
  }
  function canRead() {
    if (res.destroyed) return false;
    if (authorized()) return true;
    stop(403);
    return false;
  }
  async function chunk(start: number, end: number, total?: number) {
    if (!canRead()) return;
    const result = await read(start, end);
    if (!canRead()) return;
    const part = decode(result, start, end, total);
    if (!part) stop(502);
    return part;
  }

  try {
    const range = header === undefined ? null : /^bytes=(\d*)-(\d*)$/i.exec(header);
    // Use a one-byte probe when the client does not start at zero. The runner cannot report size at EOF.
    const firstEnd = header === undefined ? chunkSize - 1
      : range?.[1] && Number(range[1]) === 0 ? Math.min(chunkSize - 1, range[2] ? Number(range[2]) : Infinity) : 0;
    let part = await chunk(0, firstEnd);
    if (!part) return;
    const { total } = part;
    let start = 0;
    let end = total - 1;
    if (range?.[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range?.[2]) {
      start = Math.max(0, total - Number(range[2]));
    } else if (header !== undefined) {
      start = total;
    }
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Length': 0 }).end();
      return;
    }

    while (start <= end) {
      if (start !== 0) {
        part = await chunk(start, start + Math.min(end - start, chunkSize - 1), total);
        if (!part) return;
      }
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', end - start + 1);
        if (header !== undefined) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.writeHead(header === undefined ? 200 : 206);
      }
      start += part.bytes.length;
      if (start > end) {
        res.end(part.bytes);
        return;
      }
      if (!res.write(part.bytes)) await once(res, 'drain', { signal: controller.signal });
    }
  } catch {
    stop(502);
  } finally {
    res.off('close', closed);
    const remaining = active.get(device)! - 1;
    if (remaining) active.set(device, remaining);
    else active.delete(device);
  }
}
