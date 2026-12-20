import { enhanceSelect } from './controls.ts';
import type { RunOptions, RunStats } from '../../../packages/protocol/runs.ts';

const number = new Intl.NumberFormat().format;
const limits = { minutes: 10_080, tokens: 100_000_000 };
const finalPromptLimit = 8_000;

export function runFields(container: HTMLElement, initial?: RunOptions): () => RunOptions | undefined {
  const fields = document.createElement('div');
  fields.className = 'run-fields';
  fields.innerHTML = `
    <label>Run target<select>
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

function active(run: RunStats) {
  return run.status === 'running' || run.status === 'finishing';
}

function elapsed(run: RunStats) {
  return Math.max(0, (run.ended ?? Date.now()) - run.started);
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds % 60}s`].filter(Boolean).join(' ');
}

function targetTokens(run: RunStats) {
  return run.input + run.output + run.cacheWrite;
}

function breakdown(run: RunStats) {
  return `${number(run.input)} input · ${number(run.output)} output · ${number(run.cacheRead)} cache read · ${number(run.cacheWrite)} cache write`;
}

export function renderRun(content: HTMLElement, run?: RunStats): void {
  let stats = content.querySelector<HTMLElement>(':scope > .run-result');
  if (!run || active(run)) {
    stats?.remove();
    return;
  }
  if (!stats) {
    stats = document.createElement('details');
    stats.className = 'run-result';
    stats.append(document.createElement('summary'), document.createElement('p'));
    stats.lastElementChild!.className = 'run-breakdown';
    content.append(stats);
  }
  const target = run.options.minutes ? ` / ${number(run.options.minutes)} min` : '';
  stats.firstElementChild!.textContent = `Run ${run.status} · ${duration(elapsed(run))}${target} · ${number(targetTokens(run) + run.cacheRead)} total tokens`;
  stats.lastElementChild!.textContent = breakdown(run) + (run.options.tokens ? ` · Target: ${number(targetTokens(run))} / ${number(run.options.tokens)}` : '');
}

export function setupRuns(prompt: HTMLTextAreaElement, control: (id: string, action: 'finish' | 'stop') => void, changed: (options?: RunOptions, recipient?: string) => void, recipients: () => { id: string; name: string }[]) {
  const box = prompt.parentElement!;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'run-toggle';
  toggle.setAttribute('aria-haspopup', 'dialog');
  toggle.setAttribute('aria-controls', 'run-dialog');
  toggle.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="7.25"/><path d="M10 6.5V10l2.5 1.5"/></svg>';
  box.querySelector('#send')!.before(toggle);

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
      <p class="error" role="alert"></p>
      <div class="run-actions">
        <button type="button" class="secondary">Cancel</button>
        <button type="submit">Apply</button>
      </div>
    </form>`;
  document.body.append(dialog);
  const fields = dialog.querySelector<HTMLElement>('.run-dialog-fields')!;
  const error = dialog.querySelector('.error')!;
  let read: () => RunOptions | undefined;
  let options: RunOptions | undefined;

  let recipient: string | undefined;
  let picker: HTMLSelectElement | undefined;
  function restore(next?: RunOptions, to?: string) {
    recipient = to;
    options = next;
    const target = next?.minutes !== undefined ? `${number(next.minutes)} min` : next?.tokens !== undefined ? `${number(next.tokens)} tokens` : next?.finalPrompt ? 'Final prompt' : '';
    const name = recipients().find(agent => agent.id === to)?.name;
    badge.textContent = to ? 'Handoff to ' + (name ?? 'unavailable agent') : '';
    const label = [target, name && 'Handoff to ' + name].filter(Boolean).join(' · ') || 'Run target and handoff for next message';
    toggle.toggleAttribute('data-configured', Boolean(target || to));
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    if (dialog.open) dialog.close();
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
    if (choices.length || recipient) {
      const section = document.createElement('div');
      section.className = 'run-fields';
      section.innerHTML = '<label>Allow one handoff to<select><option value="">No handoff</option></select></label><p class="save-status" hidden>Anyone with access to either chat can see the request and reply</p>';
      picker = section.querySelector('select')!;
      for (const agent of choices) picker.add(new Option(agent.name, agent.id));
      picker.value = recipient ?? '';
      const note = section.querySelector('p')!;
      note.hidden = !picker.value;
      picker.addEventListener('change', () => { note.hidden = !picker!.value; });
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
    restore(next, picker?.value || undefined);
    changed(next, recipient);
  });

  const panel = document.createElement('section');
  panel.className = 'run-live';
  panel.setAttribute('aria-label', 'Active run');
  panel.hidden = true;
  panel.innerHTML = `
    <div class="run-live-header">
      <p class="run-live-summary"></p>
      <div class="run-actions">
        <button type="button" class="secondary">Finish now</button>
        <button type="button" class="secondary">Stop</button>
      </div>
    </div>
    <progress></progress>
    <p class="run-breakdown"></p>`;
  box.after(panel);
  const summary = panel.querySelector('.run-live-summary')!;
  const progress = panel.querySelector('progress')!;
  const usage = panel.querySelector('.run-breakdown')!;
  const [finish, stop] = panel.querySelectorAll('button');
  let current: RunStats | undefined;
  let timer: number | undefined;

  finish.addEventListener('click', () => { if (current) control(current.id, 'finish'); });
  stop.addEventListener('click', () => { if (current) control(current.id, 'stop'); });

  function tick() {
    const run = current!;
    const ms = elapsed(run);
    const { minutes, tokens } = run.options;
    let text = `${run.status === 'finishing' ? 'Finishing' : 'Running'} · ${duration(ms)}`;
    if (minutes !== undefined) {
      text += ` / ${number(minutes)} min`;
      progress.max = minutes * 60_000;
      progress.value = ms;
    } else if (tokens !== undefined) {
      const used = targetTokens(run);
      text += ` · ${number(used)} / ${number(tokens)} tokens`;
      progress.max = tokens;
      progress.value = used;
    }
    if (summary.textContent !== text) summary.textContent = text;
  }

  function update(run: RunStats | undefined) {
    current = run && active(run) ? run : undefined;
    panel.hidden = !current;
    if (!current) {
      window.clearInterval(timer);
      timer = undefined;
      return;
    }
    finish.disabled = current.status === 'finishing';
    usage.textContent = breakdown(current);
    const { minutes, tokens } = current.options;
    progress.hidden = minutes === undefined && tokens === undefined;
    progress.setAttribute('aria-label', minutes !== undefined ? 'Time target progress' : 'Token target progress');
    tick();
    timer ??= window.setInterval(tick, 1_000);
  }

  return { options: () => options, reset: () => restore(), update, restore };
}
