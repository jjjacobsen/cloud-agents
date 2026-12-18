(() => {
  const key = 'cloud-agents-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  let theme = 'system';
  let select;

  try {
    const saved = localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark') theme = saved;
  } catch {
    // The picker still works if this browser blocks storage.
  }

  function applyTheme() {
    const systemTheme = system.matches ? 'dark' : 'light';
    const effective = theme === 'system' ? systemTheme : theme;
    document.documentElement.dataset.theme = effective;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', effective === 'dark' ? '#171b19' : '#edf0ed');
    if (select) {
      select.options[0].text = `System (${systemTheme})`;
      select.title = `Color theme: ${select.selectedOptions[0].text}`;
    }
  }

  applyTheme();
  system.addEventListener('change', applyTheme);

  document.addEventListener('DOMContentLoaded', () => {
    const picker = document.getElementById('theme-picker');
    picker.innerHTML = `
      <svg class="theme-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4"/>
        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/>
      </svg>
      <svg class="theme-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 13.4A9.1 9.1 0 0 1 10.6 3 9.1 9.1 0 1 0 21 13.4Z"/>
      </svg>
      <svg class="theme-caret" viewBox="0 0 12 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m2 2 4 4 4-4"/>
      </svg>
      <select aria-label="Color theme">
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>`;
    select = picker.querySelector('select');
    select.value = theme;
    applyTheme();
    select.addEventListener('change', () => {
      theme = select.value;
      applyTheme();
      try {
        localStorage.setItem(key, theme);
      } catch {
        // Keep the current choice even if it cannot be saved.
      }
    });
  });
})();
