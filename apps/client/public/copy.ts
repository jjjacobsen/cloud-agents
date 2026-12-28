export function setupCopy(button: HTMLButtonElement, value: () => string) {
  const label = button.getAttribute('aria-label') ?? button.textContent.trim();
  let timer: number;
  let attempt = 0;
  function reset() {
    attempt++;
    window.clearTimeout(timer);
    delete button.dataset.copy;
    button.setAttribute('aria-label', label);
  }
  button.addEventListener('click', async () => {
    const current = ++attempt;
    window.clearTimeout(timer);
    let copied = false;
    try {
      await navigator.clipboard.writeText(value());
      copied = true;
    } catch {
      // Leave the source text available for manual selection.
    }
    if (current !== attempt) return;
    button.dataset.copy = copied ? '✓' : '✕';
    button.setAttribute('aria-label', copied ? 'Copied' : 'Copy failed');
    timer = window.setTimeout(reset, 1600);
  });
  return reset;
}
