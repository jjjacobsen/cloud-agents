export type ImageModel = { provider: string; modelId: string };
export const attachmentLimit = 20;
export const visionLimit = 24 * 1024 * 1024;
export const totalLimit = 48 * 1024 * 1024;
const imageTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageMimeType = (typeof imageTypes)[number];
export type Picture = { data: string; fileName?: string } & (
  { mimeType: ImageMimeType; original?: { fileName: string; data: string } }
  | { mimeType: 'application/octet-stream'; original?: never }
);

const maxEncodedLength = Math.ceil(totalLimit / 3) * 4;
const totalError = 'Attachments must total 48 MiB or less';

function decodedSize(data: string) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  if (data.length % 4 || /[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding))) return -1;
  return data.length / 4 * 3 - padding;
}

export function pictureError(pictures: unknown) {
  if (!Array.isArray(pictures) || pictures.length > attachmentLimit) return `Use up to ${attachmentLimit} attachments per message`;
  let total = 0;
  let vision = 0;
  for (const picture of pictures) {
    if (!picture) return 'Invalid attachment';
    const { mimeType, data, fileName, original } = picture;
    const image = imageTypes.includes(mimeType);
    if ((!image && mimeType !== 'application/octet-stream') || typeof data !== 'string'
      || (fileName !== undefined && (typeof fileName !== 'string' || fileName.length > 255))
      || (original !== undefined && (!image || !original || typeof original !== 'object'
        || typeof original.fileName !== 'string' || !original.fileName.length || original.fileName.length > 255
        || typeof original.data !== 'string' || !original.data.length))) {
      return 'Invalid attachment';
    }
    if (data.length > maxEncodedLength || (original && original.data.length > maxEncodedLength)) return totalError;
    const size = decodedSize(data);
    const originalSize = original ? decodedSize(original.data) : 0;
    if (size < 0 || originalSize < 0 || (image && !size)) return 'Invalid attachment data';
    total += size + originalSize;
    if (total > totalLimit) return totalError;
    if (image) vision += size;
    if (vision > visionLimit) return `Vision images must total ${visionLimit / 1024 ** 2} MiB or less`;
  }
}

export type ImageRef = { id: string; name: string };
export type EnvironmentRequest = { action: 'list' } | { action: 'set'; name: string; value: string } | { action: 'remove'; name: string };
export type EnvironmentResult = { names: string[] } | { error: string };
