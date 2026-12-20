export function setupCopy(button: HTMLButtonElement, value: () => string) {
  const label = button.getAttribute('aria-label') ?? button.textContent.trim();
  let timer: number;
  button.addEventListener('click', async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(value());
      copied = true;
    } catch {
      // Leave the source text available for manual selection.
    }
    button.dataset.copy = copied ? '✓' : '✕';
    button.setAttribute('aria-label', copied ? 'Copied' : 'Copy failed');
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      delete button.dataset.copy;
      button.setAttribute('aria-label', label);
    }, 1600);
  });
}
