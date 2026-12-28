import { enhanceSelect, refreshSelect } from './controls.ts';
import type { RunOptions, RunStats } from '../../../packages/protocol/runs.ts';

const number = new Intl.NumberFormat().format;
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format;
const limits = { minutes: 10_080, tokens: 100_000_000 };
const finalPromptLimit = 8_000;
const clockIcon = '<svg width="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="7.25"/><path d="M10 6.5V10l2.5 1.5"/></svg>';

export function runFields(container: HTMLElement, initial?: RunOptions): () => RunOptions | undefined {
  const fields = document.createElement('div');
  fields.className = 'run-fields';
  fields.innerHTML = `
    <label>Target<select>
      <option value="">None</option>
      <option value="minutes">Time</option>
      <option value="tokens">Tokens</option>
    </select></label>
    <label><span></span><input type="number" inputmode="numeric" min="1" step="1" required></label>
    <label>Final prompt (optional)<textarea rows="3" maxlength="${finalPromptLimit}"></textarea></label>`;
  const target = fields.querySelector('select')!;
  const amount = fields.querySelector('input')!;
  const amountLabel = fields.querySelector('span')!;
  const final = fields.querySelector('textarea')!;
  target.value = initial?.minutes !== undefined ? 'minutes' : initial?.tokens !== undefined ? 'tokens' : '';
  amount.value = String(initial?.minutes ?? initial?.tokens ?? '');
  final.value = initial?.finalPrompt ?? '';
  container.append(fields);

  function showFields() {
    const kind = target.value as keyof typeof limits | '';
    const hidden = !kind;
    amount.closest('label')!.hidden = amount.disabled = hidden;
    if (!kind) return;
    amount.max = String(limits[kind]);
    amountLabel.textContent = kind === 'minutes' ? 'Minutes' : 'Tokens';
  }

  showFields();
  target.addEventListener('change', () => {
    amount.value = '';
    showFields();
  });

  return () => {
    const kind = target.value as keyof typeof limits | '';
    const finalPrompt = final.value.trim();
    if (!kind) return finalPrompt ? { finalPrompt } : undefined;
    const value = amount.valueAsNumber;
    const max = limits[kind];
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(`Enter a whole number from 1 to ${number(max)} for ${kind}`);
    }
    if (final.value.length > finalPromptLimit) {
      throw new Error(`Use ${number(finalPromptLimit)} characters or fewer for the final prompt`);
    }
    return finalPrompt ? { [kind]: value, finalPrompt } : { [kind]: value };
  };
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds % 60}s`].filter(Boolean).join(' ');
}

export function renderRun(group: Element, run?: RunStats): void {
  let receipt = group.querySelector(':scope > .run-result');
  if (run?.ended === undefined) {
    receipt?.remove();
    return;
  }
  const elapsed = duration(Math.max(0, run.ended - run.started));
  const tokens = number(run.input + run.output + run.cacheWrite);
  const cached = run.cacheRead ? ` + ${compact(run.cacheRead)} cached` : '';
  const status = run.status[0].toUpperCase() + run.status.slice(1);
  const summary = `${status} · ${elapsed} · ${tokens} tokens${cached}`;
  if (!receipt) {
    receipt = document.createElement('article');
    receipt.className = 'message tool run-result';
    receipt.innerHTML = `<span class="avatar" aria-hidden="true">${clockIcon}</span><p class="message-content"></p>`;
    group.append(receipt);
  }
  receipt.lastElementChild!.textContent = summary;
  receipt.setAttribute('title', `${number(run.input)} input · ${number(run.output)} output · ${number(run.cacheWrite)} cache writes · ${number(run.cacheRead)} cache reads`);
}

export function setupRuns(prompt: HTMLTextAreaElement, changed: (options?: RunOptions, recipient?: string, admin?: boolean) => void, recipients: () => { id: string; name: string }[], canUseAdmin: () => boolean) {
  const box = prompt.parentElement!;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'run-toggle';
  toggle.setAttribute('aria-haspopup', 'dialog');
  toggle.setAttribute('aria-controls', 'run-dialog');
  toggle.innerHTML = clockIcon;
  toggle.append('Target and handoff');
  box.querySelector('#open-terminal')!.before(toggle);

  const badge = document.createElement('span');
  badge.id = 'handoff';
  document.querySelector('.live-status')!.prepend(badge);
  const dialog = document.createElement('dialog');
  dialog.id = 'run-dialog';
  dialog.setAttribute('aria-labelledby', 'run-dialog-title');
  dialog.innerHTML = `
    <h2 id="run-dialog-title">Next message</h2>
    <form novalidate>
      <div class="run-dialog-fields"></div>
      <label class="run-admin" hidden><input type="checkbox"> Allow this turn to change agent instructions and automations</label>
      <p class="error" role="alert"></p>
      <div class="run-actions">
        <button type="button" class="secondary">Cancel</button>
        <button type="submit">Apply</button>
      </div>
    </form>`;
  document.body.append(dialog);
  const fields = dialog.querySelector<HTMLElement>('.run-dialog-fields')!;
  const error = dialog.querySelector('.error')!;
  const adminInput = dialog.querySelector<HTMLInputElement>('.run-admin input')!;
  let read: () => RunOptions | undefined;
  let options: RunOptions | undefined;

  let recipient: string | undefined;
  let picker: HTMLSelectElement | undefined;
  let admin = false;
  function refreshNames() {
    const choices = recipients();
    const target = options?.minutes !== undefined ? `${number(options.minutes)} min` : options?.tokens !== undefined ? `${number(options.tokens)} tokens` : options?.finalPrompt ? 'Final prompt' : '';
    const name = choices.find(agent => agent.id === recipient)?.name;
    badge.textContent = recipient ? 'Hand off to ' + (name ?? 'unavailable agent') : admin ? 'Admin tools allowed' : '';
    const label = [target, badge.textContent].filter(Boolean).join(' · ') || 'Options for next message';
    toggle.toggleAttribute('data-configured', Boolean(target || recipient || admin));
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    if (dialog.open && picker) {
      const value = picker.value;
      picker.replaceChildren(new Option('No handoff', ''), ...choices.map(agent => new Option(agent.name, agent.id)));
      picker.value = choices.some(agent => agent.id === value) ? value : '';
      picker.closest('.run-fields')!.querySelector('p')!.hidden = !picker.value;
      refreshSelect(picker);
    }
  }

  function restore(next?: RunOptions, to?: string, optedIn = false) {
    admin = optedIn && canUseAdmin() && !to;
    recipient = to;
    options = next;
    if (dialog.open) dialog.close();
    refreshNames();
  }

  restore();
  toggle.addEventListener('click', () => {
    if (prompt.disabled) return;
    error.textContent = '';
    fields.replaceChildren();
    read = runFields(fields, options);
    enhanceSelect(fields.querySelector('select')!);
    const choices = recipients();
    picker = undefined;
    adminInput.closest('label')!.hidden = !canUseAdmin();
    adminInput.checked = admin;
    adminInput.disabled = Boolean(recipient);
    if (choices.length || recipient) {
      const section = document.createElement('div');
      section.className = 'run-fields';
      section.innerHTML = '<label>Hand off to agent<select><option value="">No handoff</option></select></label><p class="save-status" hidden>Anyone with access to either chat can see the exchanged messages</p>';
      picker = section.querySelector('select')!;
      for (const agent of choices) picker.add(new Option(agent.name, agent.id));
      picker.value = recipient ?? '';
      const note = section.querySelector('p')!;
      note.hidden = !picker.value;
      picker.addEventListener('change', () => {
        note.hidden = !picker!.value;
        adminInput.disabled = Boolean(picker!.value);
        if (adminInput.disabled) adminInput.checked = false;
      });
      fields.append(section);
      enhanceSelect(picker);
    }
    dialog.showModal();
  });
  dialog.querySelector('button[type="button"]')!.addEventListener('click', () => dialog.close());
  dialog.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault();
    let next: RunOptions | undefined;
    try {
      next = read();
    } catch (invalid) {
      error.textContent = (invalid as Error).message;
      return;
    }
    restore(next, picker?.value || undefined, adminInput.checked);
    changed(next, recipient, admin);
  });

  return { refreshNames, reset: () => restore(), restore };
}
