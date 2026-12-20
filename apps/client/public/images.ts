import type { ImageRef, Picture } from '../../../packages/protocol/media.ts';

export type DraftImage = { id: string; size: number };

const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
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
      else reject(new Error('Pasted image not found'));
    };
    request.onerror = () => reject(request.error);
  })));
}

export function clipboardImages(clipboard: DataTransfer) {
  const files = Array.from(clipboard.files).filter(file => file.type.startsWith('image/'));
  if (files.length) return files;
  return Array.from(clipboard.items).flatMap(item => {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

export function imageLimit(images: { size: number }[]) {
  if (images.length > 6) return 'Use up to 6 images per message';
  if (images.reduce((total, image) => total + image.size, 0) > 12 * 1024 * 1024) return 'Images must total 12 MiB or less';
  return '';
}

export async function saveImages(files: File[]) {
  if (files.some(file => !imageTypes.includes(file.type) || !file.size)) throw new Error('Paste PNG, JPEG, or WebP images');
  const images = files.map(file => ({ id: crypto.randomUUID(), size: file.size }));
  await changeImages(store => { files.forEach((file, i) => store.add(file, images[i].id)); });
  return images;
}

export function deleteImages(images: DraftImage[]) {
  if (images.length) return changeImages(store => { for (const image of images) store.delete(image.id); });
}

export async function encodeImages(images: DraftImage[]): Promise<Picture[]> {
  const blobs = await readImages(images);
  return Promise.all(blobs.map(blob => new Promise<Picture>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve({ mimeType: blob.type as Picture['mimeType'], data: url.slice(url.indexOf(',') + 1) });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  })));
}

export function setupDraftImages(list: HTMLElement, remove: (id: string) => void) {
  let urls: string[] = [];
  let frame = 0;
  return (images: DraftImage[]) => {
    const current = ++frame;
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
    list.hidden = !images.length;
    const thumbnails = images.map(({ id }, index) => {
      const item = document.createElement('li');
      const image = document.createElement('img');
      image.alt = `Pasted image ${index + 1}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '×';
      button.setAttribute('aria-label', `Remove pasted image ${index + 1}`);
      button.addEventListener('pointerdown', event => {
        if (document.activeElement?.matches('#prompt')) event.preventDefault();
      });
      button.addEventListener('click', () => remove(id));
      item.append(image, button);
      return item;
    });
    list.replaceChildren(...thumbnails);
    images.forEach((image, index) => {
      const thumbnail = thumbnails[index].querySelector('img')!;
      void readImages([image]).then(([blob]) => {
        if (current !== frame) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        thumbnail.src = url;
      }).catch(() => { thumbnail.alt = `Pasted image ${index + 1} unavailable`; });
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

export function renderMessageImages(content: Element, agentId: string, images: ImageRef[] = []) {
  content.querySelector('.message-images')?.remove();
  if (!images.length) return;
  const list = document.createElement('ul');
  list.className = 'message-images';
  for (const ref of images) {
    const url = `/api/images/${encodeURIComponent(agentId)}/${encodeURIComponent(ref.id)}`;
    const item = document.createElement('li');
    const thumbnail = document.createElement('button');
    thumbnail.type = 'button';
    thumbnail.setAttribute('aria-label', `Preview ${ref.name}`);
    const image = document.createElement('img');
    image.src = url;
    image.loading = 'lazy';
    image.alt = ref.name;
    thumbnail.append(image);
    thumbnail.addEventListener('click', () => {
      previewImage.src = previewDownload.href = url;
      previewImage.alt = previewDownload.download = ref.name;
      preview.showModal();
    });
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
