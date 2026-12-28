export const required = ['disk', 'lima.yaml', 'lima-version', 'vz-efi', 'vz-identifier'];
export const optional = ['ssh.known_hosts', 'protected'];
export const metadataName = 'agent.json';
export const blockSize = 512;
export const metadataLimit = 1024 * 1024;

function octal(value: string) {
  const digits = value.replace(/^[ ]+|[\0 ]+$/g, '');
  if (!/^[0-7]+$/.test(digits)) throw new Error('Invalid tar number');
  return Number.parseInt(digits, 8);
}

export function checksum(header: Buffer) {
  let sum = 0;
  for (let i = 0; i < header.length; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum;
}

function entrySize(header: Buffer) {
  const field = header.subarray(124, 136);
  if (field[0] !== 0x80) return octal(field.toString('latin1'));
  // GNU base-256 positive file size. Reject values above JS's integer range.
  let size = 0;
  for (const byte of field.subarray(1)) size = size * 256 + byte;
  if (!Number.isSafeInteger(size)) throw new Error('Invalid tar size');
  return size;
}

// Check each header before tar sees it. Reject extensions and links, so paths
// and sizes cannot be overridden by a later header or extended attributes.
export async function* checkedTar(source: AsyncIterable<Buffer>) {
  const seen = new Set<string>();
  let header = Buffer.alloc(blockSize);
  let used = 0;
  let remaining = 0;
  let endBlocks = 0;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining) {
        const bytes = Math.min(remaining, chunk.length - offset);
        yield chunk.subarray(offset, offset + bytes);
        offset += bytes;
        remaining -= bytes;
        continue;
      }
      const bytes = Math.min(blockSize - used, chunk.length - offset);
      chunk.copy(header, used, offset, offset + bytes);
      offset += bytes;
      used += bytes;
      if (used !== blockSize) continue;
      if (header.every(byte => byte === 0)) {
        if (++endBlocks > 20) throw new Error('Invalid tar ending');
        if (endBlocks <= 2) yield header;
      } else {
        const first = seen.size === 0;
        const name = header.toString('latin1', 0, 100).replace(/\0+$/, '');
        const magic = header.toString('latin1', 257, 265);
        const ustar = magic === 'ustar\0' + '00';
        if (endBlocks || header[156] !== 48 || seen.has(name) ||
            (first ? name !== metadataName || !ustar : ![...required, ...optional].includes(name)) ||
            (!ustar && magic !== 'ustar  \0') ||
            !header.subarray(157, 257).every(byte => byte === 0) ||
            !header.subarray(345).every(byte => byte === 0) ||
            octal(header.toString('latin1', 148, 156)) !== checksum(header)) throw new Error('Invalid tar entry');
        const size = entrySize(header);
        const limit = first ? metadataLimit : name === 'disk' ? 4096 * 2 ** 30 : 32 * 2 ** 20;
        if (size > limit || (size === 0 && (first || required.includes(name)))) throw new Error('Invalid tar size');
        seen.add(name);
        remaining = Math.ceil(size / blockSize) * blockSize;
        yield header;
      }
      header = Buffer.alloc(blockSize);
      used = 0;
    }
  }
  if (used || remaining || endBlocks < 2 || required.some(name => !seen.has(name))) throw new Error('Incomplete tar archive');
}
