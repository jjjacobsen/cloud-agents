import type { View } from '../../../packages/protocol/index.ts';
import type { ImageRef, Picture } from '../../../packages/protocol/media.ts';

export type DraftImage = { id: string; size: number; mimeType?: Picture['mimeType']; fileName?: string };

const imageTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
const fileType = 'application/octet-stream';

function pictureType(blob: Blob): Picture['mimeType'] {
  return (blob.size && imageTypes.find(type => type === blob.type)) || fileType;
}

let database: Promise<IDBDatabase> | undefined;

function imageDatabase() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cloud-agents-draft-images', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('images'); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
  });
}

async function changeImages(change: (store: IDBObjectStore) => void) {
  const db = await imageDatabase();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('images', 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    change(transaction.objectStore('images'));
  });
}

async function readImages(images: DraftImage[]) {
  const db = await imageDatabase();
  const store = db.transaction('images').objectStore('images');
  return Promise.all(images.map(image => new Promise<Blob>((resolve, reject) => {
    const request = store.get(image.id);
    request.onsuccess = () => {
      if (request.result) resolve(request.result);
      else reject(new Error('Attachment not found'));
    };
    request.onerror = () => reject(request.error);
  })));
}

export function clipboardImages(clipboard: DataTransfer) {
  if (clipboard.files.length) return Array.from(clipboard.files);
  return Array.from(clipboard.items).flatMap(item => {
    if (item.kind !== 'file') return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

export function setupAttachments(composer: HTMLFormElement, prompt: HTMLTextAreaElement, attach: (files: File[]) => void) {
  const box = prompt.parentElement!;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'attach-files';
  button.title = 'Attach files';
  button.setAttribute('aria-label', button.title);
  button.innerHTML = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M7.5 11.5 12 7a2.1 2.1 0 0 1 3 3l-6 6a3.5 3.5 0 0 1-5-5l7-7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  button.disabled = prompt.disabled;
  button.append('Attach files');
  box.querySelector('#chat-actions')!.prepend(input, button);
  button.addEventListener('pointerdown', event => {
    if (document.activeElement === prompt) event.preventDefault();
  });
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const files = Array.from(input.files!);
    input.value = '';
    if (!button.disabled && files.length) attach(files);
  });

  let depth = 0;
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files');
  composer.addEventListener('dragenter', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth++;
    box.toggleAttribute('data-file-drag', !button.disabled);
  });
  composer.addEventListener('dragover', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = button.disabled ? 'none' : 'copy';
  });
  composer.addEventListener('dragleave', () => {
    if (depth && !--depth) box.removeAttribute('data-file-drag');
  });
  composer.addEventListener('drop', event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth = 0;
    box.removeAttribute('data-file-drag');
    if (button.disabled) return;
    const files = clipboardImages(event.dataTransfer!);
    if (files.length) attach(files);
  });
  return button;
}

export function imageLimit(images: (DraftImage | File)[]) {
  if (images.length > 6) return 'Use up to 6 attachments per message';
  let total = 0;
  let vision = 0;
  for (const image of images) {
    total += image.size;
    if (('type' in image ? pictureType(image) : image.mimeType) !== fileType) vision += image.size;
  }
  if (total > 48 * 1024 * 1024) return 'Attachments must total 48 MiB or less';
  if (vision > 12 * 1024 * 1024) return 'Vision images must total 12 MiB or less';
  return '';
}

export async function saveImages(files: File[]) {
  const images = files.map(file => ({ id: crypto.randomUUID(), size: file.size, mimeType: pictureType(file), fileName: file.name }));
  await changeImages(store => { files.forEach((file, i) => store.add(file, images[i].id)); });
  return images;
}

export function deleteImages(images: DraftImage[]) {
  if (images.length) return changeImages(store => { for (const image of images) store.delete(image.id); });
}

export async function encodeImages(images: DraftImage[]): Promise<Picture[]> {
  const blobs = await readImages(images);
  return Promise.all(blobs.map((blob, index) => new Promise<Picture>((resolve, reject) => {
    const { mimeType = pictureType(blob), fileName } = images[index];
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve({ mimeType, fileName, data: url.slice(url.indexOf(',') + 1) });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob.slice(0, blob.size, mimeType));
  })));
}

export function setupDraftImages(list: HTMLElement, remove: (id: string) => void) {
  list.setAttribute('aria-label', 'Attachments');
  let urls: string[] = [];
  let frame = 0;
  return (images: DraftImage[]) => {
    const current = ++frame;
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
    list.hidden = !images.length;
    const thumbnails = images.map(({ id, fileName, mimeType }, index) => {
      const item = document.createElement('li');
      const name = fileName || `Attachment ${index + 1}`;
      const generic = mimeType === fileType;
      const preview = document.createElement(generic ? 'span' : 'img');
      if (preview instanceof HTMLImageElement) preview.alt = name;
      else {
        preview.className = 'draft-file-name';
        preview.textContent = preview.title = name;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '×';
      button.setAttribute('aria-label', `Remove ${name}`);
      button.addEventListener('pointerdown', event => {
        if (document.activeElement?.matches('#prompt')) event.preventDefault();
      });
      button.addEventListener('click', () => remove(id));
      item.append(preview, button);
      return item;
    });
    list.replaceChildren(...thumbnails);
    images.forEach((image, index) => {
      const thumbnail = thumbnails[index].querySelector('img');
      if (!thumbnail) return;
      void readImages([image]).then(([blob]) => {
        if (current !== frame) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        thumbnail.src = url;
      }).catch(() => { thumbnail.alt = 'Image unavailable'; });
    });
  };
}

const preview = document.querySelector<HTMLDialogElement>('#image-preview')!;
const previewImage = preview.querySelector('img')!;
const previewDownload = preview.querySelector('a')!;
preview.querySelector('button')!.addEventListener('click', () => preview.close());
preview.addEventListener('close', () => { previewImage.removeAttribute('src'); });

export function closeImagePreview() {
  if (preview.open) preview.close();
}

export function sameImages(a: ImageRef[] | undefined, b: ImageRef[] | undefined) {
  return a === b || !!a && !!b && a.length === b.length && a.every((image, i) => image.id === b[i].id && image.name === b[i].name);
}

function imageUrl(agentId: string, ref: ImageRef) {
  return `/api/images/${encodeURIComponent(agentId)}/${encodeURIComponent(ref.id)}`;
}

function imageThumbnail(url: string, name: string, alt = name) {
  const thumbnail = document.createElement('button');
  thumbnail.type = 'button';
  thumbnail.setAttribute('aria-label', `Preview ${alt || name}`);
  const image = document.createElement('img');
  image.loading = 'lazy';
  image.alt = alt;
  image.src = url;
  thumbnail.append(image);
  thumbnail.addEventListener('click', () => {
    previewImage.src = previewDownload.href = url;
    previewImage.alt = alt || name;
    previewDownload.download = name;
    preview.showModal();
  });
  return thumbnail;
}

export function generatedImages(agentId: string) {
  const paths = new Map<string, ImageRef>();
  const basenames = new Map<string, string | null>();
  return {
    get hasImages() { return paths.size > 0; },
    add(message: View['messages'][number]) {
      if (message.role !== 'tool' || !message.images?.length) return;
      const prefix = message.text.startsWith('publish_image:') ? 'publish_image:\nShared image:\n' : 'imagegen:\nSaved images:\n';
      if (!message.text.startsWith(prefix)) return;
      // Only resolve paths explicitly attached to this conversation.
      const files = message.text.slice(prefix.length).split('\n');
      message.images.forEach((ref, index) => {
        const path = files[index];
        if (!path || path.slice(path.lastIndexOf('/') + 1) !== ref.name) return;
        paths.set(path, ref);
        const known = basenames.get(ref.name);
        if (known !== path) basenames.set(ref.name, known === undefined ? path : null);
      });
    },
    render(href: string, alt: string, title?: string) {
      const path = href.replace(/^sandbox:(?=\/)/, '').replace(/^(?:\.\/)+/, '');
      const basenameMatch = basenames.get(path);
      const ref = paths.get(path) ?? (basenameMatch ? paths.get(basenameMatch) : undefined);
      if (!ref) return;
      const thumbnail = imageThumbnail(imageUrl(agentId, ref), ref.name, alt);
      thumbnail.className = 'markdown-image';
      if (title) thumbnail.title = title;
      return thumbnail;
    },
  };
}

export function renderMessageImages(content: Element, agentId: string, images: ImageRef[] = []) {
  content.querySelector('.message-images')?.remove();
  if (!images.length) return;
  const list = document.createElement('ul');
  list.className = 'message-images';
  for (const ref of images) {
    const url = imageUrl(agentId, ref);
    const item = document.createElement('li');
    const thumbnail = imageThumbnail(url, ref.name);
    const download = document.createElement('a');
    download.href = url;
    download.download = ref.name;
    download.textContent = 'Download';
    download.setAttribute('aria-label', `Download ${ref.name}`);
    item.append(thumbnail, download);
    list.append(item);
  }
  content.append(list);
}
