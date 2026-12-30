import { attachmentLimit, visionLimit } from '../../../packages/protocol/media.ts';

const maxEdge = 2048;
const photoBytes = Math.floor(visionLimit / attachmentLimit);

export type PreparedAttachment = { file: File; original?: File; originalOnly?: true };

function photoType(file: File) {
  if (/^image\/hei[cf](?:-sequence)?$/.test(file.type)) return file.type;
  const heif = /\.(heic|heif)$/i.exec(file.name);
  if (heif) return `image/${heif[1].toLowerCase()}`;
  if (/^image\/(jpeg|png|webp)$/.test(file.type)) return file.type;
  const extension = /\.(jpe?g|png|webp)$/i.exec(file.name)?.[1].toLowerCase();
  if (!extension || (file.type && file.type !== 'application/octet-stream')) return '';
  return extension === 'jpg' ? 'image/jpeg' : `image/${extension}`;
}

function stem(name: string) {
  return name.replace(/\.[^.]+$/, '');
}

async function decodePhoto(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.style.imageOrientation = 'from-image';
  image.src = url;
  try {
    await image.decode();
    return { image, url };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function hasTransparency(context: CanvasRenderingContext2D) {
  const { width, height } = context.canvas;
  const pixels = context.getImageData(0, 0, width, height).data;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] < 255) return true;
  }
  return false;
}

async function encodePhoto(image: HTMLImageElement, jpeg: boolean, limit: number) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('The browser could not create an image canvas');
  const { naturalWidth: width, naturalHeight: height } = image;
  const longest = Math.max(width, height);
  let edge = Math.min(longest, maxEdge);
  let type = jpeg ? 'image/jpeg' : undefined;
  try {
    for (;;) {
      canvas.width = Math.max(1, Math.round(width * edge / longest));
      canvas.height = Math.max(1, Math.round(height * edge / longest));
      if (jpeg) {
        context.fillStyle = 'white';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      type ??= hasTransparency(context) ? 'image/png' : 'image/jpeg';
      let size = 0;
      for (const quality of type === 'image/jpeg' ? [0.88, 0.74, 0.58] : [undefined]) {
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality));
        if (!blob?.size || blob.type !== type) throw new Error('The browser could not encode this image');
        if (blob.size <= limit) return blob;
        size = blob.size;
      }
      if (edge === 1) throw new Error('The photo does not fit in the remaining vision image space. Remove another photo and try again.');
      edge = Math.max(1, Math.floor(edge * Math.min(0.8, 0.9 * Math.sqrt(limit / size))));
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function preparePhoto(file: File, type: string, limit: number): Promise<PreparedAttachment> {
  const heif = type.startsWith('image/hei');
  const decoded = await decodePhoto(type === file.type ? file : file.slice(0, file.size, type)).catch(() => {
    if (!heif) throw new Error('The browser could not open this image');
  });
  if (!decoded) return { file, originalOnly: true };
  const { image, url } = decoded;
  try {
    if (limit <= 0) throw new Error('Vision images must total 24 MiB or less. Remove another photo and try again.');
    if (!heif && file.size <= limit && Math.max(image.naturalWidth, image.naturalHeight) <= maxEdge) {
      return { file: type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified }) };
    }
    const blob = await encodePhoto(image, heif || type === 'image/jpeg', limit);
    const name = `${stem(file.name)}.${blob.type === 'image/jpeg' ? 'jpg' : 'png'}`;
    return { file: new File([blob], name, { type: blob.type, lastModified: file.lastModified }), original: file };
  } finally {
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

export async function preparePhotos(files: File[], remainingBytes: number, remainingSlots: number): Promise<PreparedAttachment[]> {
  const batch = files.map(file => ({ file, type: photoType(file) }));
  const stills = new Set(batch.filter(({ type }) => type).map(({ file }) => stem(file.name).toLowerCase()));
  const selected = batch.filter(({ file }) => !/\.mov$/i.test(file.name) || !stills.has(stem(file.name).toLowerCase()));
  if (selected.length > remainingSlots) throw new Error(`Use up to ${attachmentLimit} attachments per message`);
  // Reserve space for later additions, including when photos arrive one at a time.
  const count = selected.filter(entry => entry.type).length;
  const limit = Math.min(photoBytes, Math.floor(remainingBytes / Math.max(1, count)));
  const prepared: PreparedAttachment[] = [];
  for (const { file, type } of selected) {
    if (!type) {
      prepared.push({ file });
      continue;
    }
    try {
      prepared.push(await preparePhoto(file, type, limit));
    } catch (error) {
      throw new Error(`Could not prepare ${file.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return prepared;
}
