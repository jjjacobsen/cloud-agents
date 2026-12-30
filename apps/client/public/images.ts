import type { View } from '../../../packages/protocol/index.ts';
import { attachmentLimit, visionLimit, totalLimit, type ImageRef, type Picture } from '../../../packages/protocol/media.ts';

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

async function readImage(id: string) {
  const db = await imageDatabase();
  return new Promise<Blob>((resolve, reject) => {
    const request = db.transaction('images').objectStore('images').get(id);
    request.onsuccess = () => {
      if (request.result) resolve(request.result);
      else reject(new Error('Attachment not found'));
    };
    request.onerror = () => reject(request.error);
  });
}

export function clipboardImages(clipboard: DataTransfer) {
  if (clipboard.files.length) return Array.from(clipboard.files);
  return Array.from(clipboard.items).flatMap(item => {
    if (item.kind !== 'file') return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

export function setupAttachments(composer: HTMLFormElement, prompt: HTMLTextAreaElement, attach: (files: File[], originals?: boolean) => void) {
  const box = prompt.parentElement!;
  const more = box.querySelector<HTMLButtonElement>('#more-actions')!;
  const actions = box.querySelector('#chat-actions')!;
  const status = document.createElement('span');
  status.className = 'attachment-status';
  status.setAttribute('role', 'status');
  box.append(status);

  function picker(label: string, originals: boolean, path: string) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    composer.append(input);
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = prompt.disabled;
    button.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
    button.append(label);
    button.addEventListener('pointerdown', event => {
      if (document.activeElement === prompt) event.preventDefault();
    });
    button.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const files = Array.from(input.files!);
      input.value = '';
      if (!button.disabled && files.length) attach(files, originals);
    });
    return button;
  }

  const button = picker('Attach files', false, 'M7.5 11.5 12 7a2.1 2.1 0 0 1 3 3l-6 6a3.5 3.5 0 0 1-5-5l7-7');
  const originals = picker('Attach originals', true, 'M5 2h7l4 4v12H5zM12 2v4h4');
  actions.prepend(button, originals);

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
  return (disabled: boolean, busy: boolean) => {
    button.disabled = originals.disabled = disabled;
    if (disabled) box.removeAttribute('data-file-drag');
    if (more.hasAttribute('data-attaching') === busy) return;
    more.toggleAttribute('data-attaching', busy);
    const text = busy ? 'Preparing attachments…' : '';
    status.textContent = text;
    more.title = text || 'More actions';
  };
}

export function visionBytes(images: DraftImage[]) {
  return images.reduce((total, image) => total + (image.mimeType === fileType ? 0 : image.size), 0);
}

export function imageLimit(images: DraftImage[]) {
  if (images.length > attachmentLimit) return `Use up to ${attachmentLimit} attachments per message`;
  if (images.reduce((total, image) => total + image.size, 0) > totalLimit) {
    return `Attachments must total ${totalLimit / 1024 ** 2} MiB or less`;
  }
  if (visionBytes(images) > visionLimit) return `Vision images must total ${visionLimit / 1024 ** 2} MiB or less`;
  return '';
}

export async function saveImages(files: File[], existing: DraftImage[], originals: boolean) {
  const images = files.map(file => ({ id: crypto.randomUUID(), size: file.size, mimeType: originals ? fileType : pictureType(file), fileName: file.name }));
  const error = imageLimit([...existing, ...images]);
  if (error) throw new Error(error);
  await changeImages(store => {
    files.forEach((file, i) => store.add(originals ? file.slice(0, file.size, fileType) : file, images[i].id));
  });
  return images;
}

export function deleteImages(images: DraftImage[]) {
  if (images.length) return changeImages(store => { for (const image of images) store.delete(image.id); });
}

export async function encodeImages(images: DraftImage[]): Promise<Picture[]> {
  const pictures: Picture[] = [];
  for (const image of images) {
    const blob = await readImage(image.id);
    const { mimeType = pictureType(blob), fileName } = image;
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const url = reader.result as string;
        resolve(url.slice(url.indexOf(',') + 1));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob.slice(0, blob.size, mimeType));
    });
    pictures.push({ mimeType, fileName, data });
  }
  return pictures;
}

export function setupDraftImages(list: HTMLElement, remove: (id: string) => void) {
  list.setAttribute('aria-label', 'Attachments');
  const items = new Map<string, { element: HTMLLIElement; url?: string }>();
  return (images: DraftImage[]) => {
    const ids = new Set(images.map(({ id }) => id));
    for (const [id, item] of items) {
      if (ids.has(id)) continue;
      if (item.url) URL.revokeObjectURL(item.url);
      item.element.remove();
      items.delete(id);
    }
    list.hidden = !images.length;
    images.forEach(({ id, fileName, mimeType }, index) => {
      let item = items.get(id);
      if (!item) {
        item = { element: document.createElement('li') };
        items.set(id, item);
        const name = fileName || 'Attachment';
        const preview = document.createElement(mimeType === fileType ? 'span' : 'img');
        if (preview instanceof HTMLImageElement) {
          preview.alt = name;
          const entry = item;
          void readImage(id).then(blob => {
            if (items.get(id) !== entry) return;
            preview.src = entry.url = URL.createObjectURL(blob);
          }).catch(() => { preview.alt = 'Image unavailable'; });
        } else {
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
        item.element.append(preview, button);
      }
      const current = list.children[index];
      if (current !== item.element) list.insertBefore(item.element, current ?? null);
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
