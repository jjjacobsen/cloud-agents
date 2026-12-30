import type { DraftImage } from './images.ts';

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export function mountPhotoChoice(item: HTMLLIElement, onChange: (checked: boolean) => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'draft-photo-choice';
  button.innerHTML = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2"/><path d="m3.5 6 1.7 1.7 3.3-3.4" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>Original';
  button.addEventListener('pointerdown', event => {
    if (document.activeElement?.matches('#prompt')) event.preventDefault();
  });
  button.addEventListener('click', () => onChange(button.getAttribute('aria-pressed') !== 'true'));
  item.append(button);

  function update({ original, size, sendOriginal }: DraftImage) {
    button.hidden = !original;
    if (!original) return;
    button.setAttribute('aria-pressed', String(!!sendOriginal));
    button.setAttribute('aria-label', `Send original ${original.fileName}`);
    button.title = `Original: ${formatSize(original.size)} · Optimized: ${formatSize(size)}`;
  }

  return update;
}
