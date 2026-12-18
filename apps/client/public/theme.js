(() => {
  const themeKey = 'cloud-agents-theme';
  const sidebarKey = 'cloud-agents-sidebar-mode';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  let theme = preference(themeKey, ['system', 'light', 'dark']);
  const mode = preference(sidebarKey, ['expanded', 'collapsed', 'hover']);

  function preference(key, choices) {
    try {
      const saved = localStorage.getItem(key);
      if (choices.includes(saved)) return saved;
    } catch {
      // Storage can be blocked by the browser.
    }
    return choices[0];
  }

  function applyTheme() {
    const effective = theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
    root.dataset.theme = effective;
    themeColor.content = effective === 'dark' ? '#171b19' : '#edf0ed';
  }

  applyTheme();
  root.dataset.sidebarMode = mode;
  system.addEventListener('change', applyTheme);

  function setupPicker(id, key, value, change) {
    const picker = document.getElementById(id);
    const trigger = picker.querySelector('.picker-trigger');
    const menu = picker.querySelector('.picker-menu');
    const options = Array.from(menu.querySelectorAll('button'));
    const label = menu.getAttribute('aria-label');

    function select(value) {
      for (const option of options) {
        const checked = option.value === value;
        option.setAttribute('aria-checked', String(checked));
        if (checked) {
          trigger.title = `${label}: ${option.textContent}`;
          trigger.setAttribute('aria-label', trigger.title);
        }
      }
    }

    function setOpen(open) {
      menu.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) menu.querySelector('[aria-checked="true"]').focus();
    }

    select(value);
    trigger.addEventListener('click', () => setOpen(menu.hidden));
    for (const option of options) {
      option.addEventListener('click', () => {
        select(option.value);
        change(option.value);
        trigger.focus();
        setOpen(false);
        try {
          localStorage.setItem(key, option.value);
        } catch {
          // Keep the current choice if it cannot be saved.
        }
      });
    }

    function dismiss(event) {
      if (!menu.hidden && !picker.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);

    picker.addEventListener('keydown', event => {
      const { key } = event;
      if (menu.hidden) {
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault();
          setOpen(true);
        }
        return;
      }
      if (key === 'Escape' || key === 'Tab') {
        if (key === 'Escape') event.preventDefault();
        trigger.focus();
        setOpen(false);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
      event.preventDefault();
      const index = options.indexOf(document.activeElement);
      const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1
        : (index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next].focus();
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    setupPicker('theme-picker', themeKey, theme, value => {
      theme = value;
      applyTheme();
    });
    setupPicker('sidebar-picker', sidebarKey, mode, value => { root.dataset.sidebarMode = value; });
  });
})();
