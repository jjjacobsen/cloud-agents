type Preferences = { device: string; alerts: boolean; sound: boolean; publicKey: string; since: number };

const endpoint = '/api/notifications';
const alertsSupported = isSecureContext && 'Notification' in window;
const pushSupported = alertsSupported && 'serviceWorker' in navigator && 'PushManager' in window;
const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;
const tabs = new BroadcastChannel('cloud-agents-notifications');

let preferences: Preferences | undefined;
let registration: ServiceWorkerRegistration | undefined;
let workerError = false;
let subscribed = false;
let audio: AudioContext | undefined;
let since = 0;
let polling = false;
let paired = false;
let render: (() => void) | undefined;

async function request<T>(body?: object): Promise<T> {
  const response = await fetch(endpoint, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status === 401) {
    paired = false;
    preferences = undefined;
    render?.();
    throw new Error('Pair this device first');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function refresh() {
  const current = await request<Preferences>();
  if (current.device !== preferences?.device) since = current.since;
  preferences = current;
  subscribed = Boolean(registration && await registration.pushManager.getSubscription());
  render?.();
}

async function unlockAudio() {
  if (!audio) {
    audio = new AudioContext();
    audio.onstatechange = () => render?.();
  }
  if (audio.state !== 'running') await audio.resume();
}

function ping(context: AudioContext) {
  const tone = context.createOscillator();
  const level = context.createGain();
  const now = context.currentTime;
  tone.frequency.setValueAtTime(660, now);
  tone.frequency.setValueAtTime(880, now + 0.1);
  level.gain.setValueAtTime(0, now);
  level.gain.linearRampToValueAtTime(0.15, now + 0.02);
  level.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
  tone.connect(level).connect(context.destination);
  tone.start(now);
  tone.stop(now + 0.24);
}

function pageAlertKey() { return 'cloud-agents-page-alerts:' + preferences!.device; }
function pageAlerts() {
  return preferences && !preferences.alerts && alertsSupported && Notification.permission === 'granted' &&
    localStorage.getItem(pageAlertKey()) === 'on';
}

export async function completionAlert(name: string, message?: string, thread?: string, slug?: string) {
  if (paired && pageAlerts()) {
    const custom = message?.trim();
    const notice = new Notification('Cloud Agents', {
      body: custom ? `${name}: ${custom}` : `${name} finished a turn`,
      tag: custom || thread ? undefined : 'cloud-agents',
    });
    if (slug) {
      const path = `/c/${encodeURIComponent(slug)}` + (thread ? `?thread=${encodeURIComponent(thread)}` : '');
      const device = preferences!.device;
      notice.onclick = () => {
        notice.close();
        window.focus();
        if (paired && preferences?.device === device && location.pathname + location.search !== path) location.assign(path);
      };
    }
  }
  if (polling || !paired || !preferences?.sound || audio?.state !== 'running') return;
  polling = true;
  const context = audio;
  try {
    const result = await request<{ ping: boolean }>({ action: 'ping', since });
    if (result.ping && preferences?.sound && context.state === 'running') ping(context);
  } catch {
    console.warn('Could not check completion sound');
  } finally {
    polling = false;
  }
}

export function initNotifications() {
  paired = true;
  preferences = undefined;
  void refresh().catch(() => render?.());
  if (pushSupported && (!appleMobile || standalone) && !registration) {
    void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
      .then(() => navigator.serviceWorker.ready)
      .then(async worker => {
        registration = worker;
        subscribed = Boolean(await worker.pushManager.getSubscription());
        workerError = false;
        render?.();
      })
      .catch(() => {
        workerError = true;
        render?.();
      });
  }
}

function handleGesture(event: Event) {
  if (event.isTrusted && paired && preferences?.sound && audio?.state !== 'running') void unlockAudio().catch(() => {});
}

document.addEventListener('click', handleGesture, true);
document.addEventListener('keydown', handleGesture, true);
tabs.addEventListener('message', () => {
  if (paired) void refresh().catch(() => render?.());
});
document.addEventListener('visibilitychange', () => {
  if (paired && registration && document.visibilityState === 'visible') {
    void registration.update().catch(() => console.warn('Could not check for notification updates'));
  }
});
window.addEventListener('focus', () => {
  if (paired) void refresh().catch(() => render?.());
});

export function setupNotifications() {
  if (render) {
    render();
    return;
  }
  const panel = document.querySelector<HTMLElement>('#notifications')!;
  panel.innerHTML = `
    <h2 id="notifications-title">Notifications</h2>
    <div class="save-actions">
      <button type="button" data-enable>Enable browser alerts</button>
      <button type="button" class="secondary" data-disable hidden>Disable browser alerts</button>
      <button type="button" class="secondary" data-sound>Enable completion sound</button>
      <button type="button" class="secondary" data-test hidden>Send test alert</button>
    </div>
    <p class="save-status" data-availability></p>
    <p class="save-status" role="status"></p>
    <section class="settings-card">
      <h3>Set up notifications on iPhone</h3>
      <ol>
        <li>Open Cloud Agents in Safari on iOS 16.4 or later</li>
        <li>Tap <strong>Share</strong>, then <strong>Add to Home Screen</strong></li>
        <li>Leave <strong>Open as Web App</strong> on if shown, then tap <strong>Add</strong></li>
        <li>Open Cloud Agents from the Home Screen and pair the device if prompted</li>
        <li>Go to <strong>Settings → Notifications</strong></li>
        <li>Tap <strong>Enable browser alerts</strong>, then <strong>Allow</strong></li>
        <li>Tap <strong>Send test alert</strong> to check delivery</li>
      </ol>
    </section>`;
  const enable = panel.querySelector<HTMLButtonElement>('[data-enable]')!;
  const disable = panel.querySelector<HTMLButtonElement>('[data-disable]')!;
  const sound = panel.querySelector<HTMLButtonElement>('[data-sound]')!;
  const test = panel.querySelector<HTMLButtonElement>('[data-test]')!;
  const availability = panel.querySelector<HTMLElement>('[data-availability]')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  let busy = false;

  render = () => {
    const denied = alertsSupported && Notification.permission === 'denied';
    const canPush = Boolean(preferences?.alerts && subscribed && registration && !denied);
    const local = Boolean(pageAlerts());
    enable.hidden = !alertsSupported || Boolean(appleMobile && !standalone) || canPush || local;
    enable.disabled = busy || !preferences || (pushSupported && !registration && !workerError) || denied;
    disable.hidden = !(preferences?.alerts || local);
    disable.disabled = busy || !preferences;
    sound.disabled = busy || !preferences || !window.AudioContext;
    sound.textContent = preferences?.sound ? 'Disable completion sound' : 'Enable completion sound';
    test.hidden = !canPush && !local && !preferences?.sound;
    test.disabled = busy;
    test.textContent = canPush || local ? 'Send test alert' : 'Test sound';
    availability.textContent = appleMobile && !standalone
      ? 'Open Cloud Agents from the Home Screen to enable browser alerts'
      : local ? 'Push is unavailable. Alerts work while Cloud Agents is open'
      : !alertsSupported ? 'Browser alerts are not available in this browser'
      : workerError ? 'Could not start browser alerts. Reload this page and try again'
      : denied ? 'Allow notifications for Cloud Agents in your browser or system settings' : '';
    if (preferences?.sound && audio?.state !== 'running' && !availability.textContent) {
      availability.textContent = 'Click or tap this page to let the browser play completion sounds';
    }
  };

  function action(button: HTMLButtonElement, run: () => Promise<string>) {
    button.addEventListener('click', async () => {
      busy = true;
      status.textContent = '';
      render!();
      try {
        status.textContent = await run();
      } catch (error) {
        status.textContent = (error as Error).message;
      } finally {
        busy = false;
        render!();
      }
    });
  }

  async function changed() {
    tabs.postMessage('changed');
    await refresh();
  }

  action(enable, async () => {
    const base64 = preferences!.publicKey.replace(/-/g, '+').replace(/_/g, '/');
    const applicationServerKey = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    let subscription;
    if (registration) {
      try {
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
      } catch (error) {
        if (appleMobile || Notification.permission !== 'granted') throw error;
      }
      if (subscription) {
        const result = await request<{ unsupported?: boolean }>({ action: 'enable', endpoint: subscription.endpoint });
        if (result.unsupported) subscription = undefined;
      }
    }
    if (!subscription) {
      if (appleMobile || await Notification.requestPermission() !== 'granted') throw new Error('Browser alerts are unavailable');
      localStorage.setItem(pageAlertKey(), 'on');
      await request({ action: 'disable' });
      await changed();
      return 'Page alerts enabled';
    }
    localStorage.removeItem(pageAlertKey());
    subscribed = true;
    await changed();
    return 'Browser alerts enabled';
  });
  action(disable, async () => {
    localStorage.removeItem(pageAlertKey());
    await request({ action: 'disable' });
    try {
      const subscription = await registration?.pushManager.getSubscription();
      await subscription?.unsubscribe();
    } finally {
      await changed();
    }
    return 'Browser alerts disabled';
  });
  action(sound, async () => {
    const enabled = !preferences!.sound;
    if (enabled) await unlockAudio();
    await request({ action: 'sound', enabled });
    await changed();
    return enabled ? 'Completion sound enabled while this page is open' : 'Completion sound disabled';
  });
  action(test, async () => {
    if (preferences?.sound) {
      await unlockAudio();
      ping(audio!);
    }
    if (pageAlerts()) {
      new Notification('Cloud Agents', { body: 'Test alert', tag: 'cloud-agents' });
      return 'Test alert sent';
    }
    if (!preferences?.alerts || !subscribed || Notification.permission === 'denied') return 'Test sound played';
    try {
      await request({ action: 'test' });
      return 'Test alert sent';
    } catch (error) {
      await changed();
      throw error;
    }
  });
  render();
}
