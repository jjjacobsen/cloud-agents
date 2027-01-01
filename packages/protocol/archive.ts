import { validKvmId, validVmArch, type VmArch } from './provisioning.ts';

export type ArchiveFormat = 'lima' | 'kvm';
export const archiveFiles: Record<ArchiveFormat, { required: string[]; optional: string[] }> = {
  lima: { required: ['disk', 'lima.yaml', 'lima-version', 'vz-efi', 'vz-identifier'], optional: ['ssh.known_hosts', 'protected'] },
  kvm: { required: ['kvm.json', 'disk'], optional: [] },
};
export const metadataName = 'agent.json';
export const blockSize = 512;
export const metadataLimit = 1024 * 1024;
export const kvmConfigLimit = 1024;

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

type KvmMetadata = { arch: VmArch; cpus: number; memory: number; disk: number };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function archiveMetadata(bytes: Buffer) {
  const data = JSON.parse(utf8.decode(bytes));
  if (data?.version !== 1) throw new Error('Invalid archive metadata');
  if (data.kind === undefined && data.arch === undefined) return;
  if (data.kind !== 'kvm' || !validKvmId(data.id) || !validVmArch(data.arch) ||
      !Number.isInteger(data.cpus) || data.cpus < 1 || data.cpus > 64 ||
      !Number.isInteger(data.memory) || data.memory < 1 || data.memory > 512 ||
      !Number.isInteger(data.disk) || data.disk < 8 || data.disk > 4096) throw new Error('Invalid KVM archive metadata');
  return data as KvmMetadata;
}

function checkKvmConfig(bytes: Buffer, metadata: KvmMetadata) {
  const data = JSON.parse(utf8.decode(bytes));
  if (!data || Object.keys(data).length !== 5 || data.arch !== metadata.arch || data.cpus !== metadata.cpus ||
      data.memory !== metadata.memory || data.disk !== metadata.disk || typeof data.revision !== 'string' ||
      !/^(?:unknown|[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.revision)) throw new Error('KVM configuration does not match the archive metadata');
}

function checkKvmDisk(header: Buffer, diskGiB: number) {
  const version = header.readUInt32BE(4);
  if (header.readUInt32BE(0) !== 0x514649fb || (version !== 2 && version !== 3) ||
      header.readBigUInt64BE(8) !== 0n || header.readUInt32BE(16) !== 0 || header.readUInt32BE(32) !== 0 ||
      (version === 3 && (header.readBigUInt64BE(72) & 4n)) || header.readBigUInt64BE(24) !== BigInt(diskGiB) * (1n << 30n)) {
    throw new Error('Expected a standalone qcow2 disk with the archived size');
  }
}

// Check each header before tar sees it. Reject extensions and links, so paths
// and sizes cannot be overridden by a later header or extended attributes.
export async function* checkedTar(source: AsyncIterable<Buffer>, { format }: { format?: ArchiveFormat; signal?: AbortSignal } = {}) {
  let files: (typeof archiveFiles)[ArchiveFormat] | undefined;
  let kvm: KvmMetadata | undefined;
  let prefix: Buffer | undefined, prefixBytes = 0;
  let entry = '';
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
        const payload = chunk.subarray(offset, offset + bytes);
        if (prefix) {
          prefixBytes += payload.copy(prefix, prefixBytes);
          if (prefixBytes === prefix.length) {
            if (entry === metadataName) {
              kvm = archiveMetadata(prefix);
              const actual = kvm ? 'kvm' : 'lima';
              if (format && format !== actual) throw new Error('Archive metadata does not match the VM format');
              files = archiveFiles[actual];
            } else if (entry === 'kvm.json') checkKvmConfig(prefix, kvm!);
            else checkKvmDisk(prefix, kvm!.disk);
            prefix = undefined;
          }
        }
        yield payload;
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
            (first ? name !== metadataName || !ustar : !files!.required.includes(name) && !files!.optional.includes(name)) ||
            (!ustar && magic !== 'ustar  \0') ||
            !header.subarray(157, 257).every(byte => byte === 0) ||
            !header.subarray(345).every(byte => byte === 0) ||
            octal(header.toString('latin1', 148, 156)) !== checksum(header)) throw new Error('Invalid tar entry');
        const size = entrySize(header);
        const limit = first ? metadataLimit : name === 'kvm.json' ? kvmConfigLimit : name === 'disk' ? 4096 * 2 ** 30 : 32 * 2 ** 20;
        const prefixSize = first || name === 'kvm.json' ? size : kvm && name === 'disk' ? 104 : 0;
        if (size > limit || size < prefixSize || (size === 0 && (first || !files!.optional.includes(name)))) throw new Error('Invalid tar size');
        if (prefixSize) {
          prefix = Buffer.alloc(prefixSize);
          prefixBytes = 0;
          entry = name;
        }
        seen.add(name);
        remaining = Math.ceil(size / blockSize) * blockSize;
        yield header;
      }
      header = Buffer.alloc(blockSize);
      used = 0;
    }
  }
  if (used || remaining || endBlocks < 2 || !files || files.required.some(name => !seen.has(name))) {
    throw new Error('Incomplete tar archive');
  }
}
