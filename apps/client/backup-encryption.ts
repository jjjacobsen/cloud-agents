import { constants, createCipheriv, createDecipheriv, privateDecrypt, publicEncrypt, randomBytes, type KeyObject } from 'node:crypto';

const magic = Buffer.from('CA-BACKUP\x01');
const wrappedSize = 384; // RSA-3072
const blockSize = 1024 * 1024;
const tagSize = 16;
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

async function* blocks(source: AsyncIterable<Buffer>, size: number) {
  let block = Buffer.allocUnsafe(size);
  let offset = 0;
  for await (const chunk of source) {
    for (let start = 0; start < chunk.length;) {
      const copied = chunk.copy(block, offset, start);
      start += copied;
      offset += copied;
      if (offset === size) {
        yield block;
        block = Buffer.allocUnsafe(size);
        offset = 0;
      }
    }
  }
  yield block.subarray(0, offset);
}

function nonce(index: bigint) {
  const value = Buffer.alloc(12);
  value.writeBigUInt64BE(index, 4);
  return value;
}

function aad(header: Buffer, final: boolean) {
  return Buffer.concat([header, Buffer.from([Number(final)])]);
}

// Each archive gets a new key. The short final record is mandatory, even when empty.
export async function* encryptBackup(source: AsyncIterable<Buffer>, publicKey: KeyObject) {
  const key = randomBytes(32);
  try {
    const header = Buffer.concat([magic, publicEncrypt({ key: publicKey, ...oaep }, key)]);
    yield header;
    let index = 0n;
    for await (const block of blocks(source, blockSize)) {
      const cipher = createCipheriv('aes-256-gcm', key, nonce(index++));
      cipher.setAAD(aad(header, block.length < blockSize));
      yield cipher.update(block);
      yield cipher.final();
      yield cipher.getAuthTag();
    }
  } finally {
    key.fill(0);
  }
}

export async function* decryptBackup(source: AsyncIterable<Buffer>, privateKey: KeyObject) {
  const header = Buffer.alloc(magic.length + wrappedSize);
  let offset = 0;
  async function* payload() {
    for await (const chunk of source) {
      const copied = chunk.copy(header, offset);
      offset += copied;
      if (copied !== chunk.length) yield chunk.subarray(copied);
    }
  }
  let index = 0n;
  let key: Buffer | undefined;
  try {
    for await (const block of blocks(payload(), blockSize + tagSize)) {
      if (!key) {
        if (offset !== header.length || !header.subarray(0, magic.length).equals(magic)) throw new Error('Unsupported encrypted backup format');
        key = privateDecrypt({ key: privateKey, ...oaep }, header.subarray(magic.length));
        if (key.length !== 32) throw new Error('Invalid archive key');
      }
      if (block.length < tagSize) throw new Error('Encrypted backup is incomplete');
      const decipher = createDecipheriv('aes-256-gcm', key, nonce(index++), { authTagLength: tagSize });
      decipher.setAAD(aad(header, block.length < blockSize + tagSize));
      decipher.setAuthTag(block.subarray(-tagSize));
      const plaintext = decipher.update(block.subarray(0, -tagSize));
      decipher.final();
      yield plaintext;
    }
  } finally {
    key?.fill(0);
  }
}
