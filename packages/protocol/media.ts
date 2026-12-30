export type ImageModel = { provider: string; modelId: string };
export const attachmentLimit = 20;
export const visionLimit = 24 * 1024 * 1024;
export const totalLimit = 48 * 1024 * 1024;
const imageTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageMimeType = (typeof imageTypes)[number];
export type Picture = { data: string; fileName?: string } & (
  { mimeType: ImageMimeType } | { mimeType: 'application/octet-stream' }
);

export function pictureError(pictures: unknown) {
  if (!Array.isArray(pictures) || pictures.length > attachmentLimit) return `Use up to ${attachmentLimit} attachments per message`;
  let total = 0;
  let vision = 0;
  for (const picture of pictures) {
    if (!picture) return 'Invalid attachment';
    const { mimeType, data, fileName } = picture;
    const image = imageTypes.includes(mimeType);
    if ((!image && mimeType !== 'application/octet-stream') || typeof data !== 'string'
      || (fileName !== undefined && (typeof fileName !== 'string' || fileName.length > 255))) {
      return 'Invalid attachment';
    }
    if (data.length > Math.ceil(totalLimit / 3) * 4) return 'Attachments must total 48 MiB or less';
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    if (data.length % 4 || (image && !data.length) || /[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding))) {
      return 'Invalid attachment data';
    }
    const size = data.length / 4 * 3 - padding;
    total += size;
    if (total > totalLimit) return 'Attachments must total 48 MiB or less';
    if (image) vision += size;
    if (vision > visionLimit) return `Vision images must total ${visionLimit / 1024 ** 2} MiB or less`;
  }
}

export type ImageRef = { id: string; name: string };
export type EnvironmentRequest = { action: 'list' } | { action: 'set'; name: string; value: string } | { action: 'remove'; name: string };
export type EnvironmentResult = { names: string[] } | { error: string };
