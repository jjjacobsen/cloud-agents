const appStatus = document.querySelector<HTMLElement>('[role="status"]')!;
const route = location.pathname.match(/^\/apps\/([a-z0-9-]{1,32})\/([a-z][a-z0-9-]{0,47})$/);
const interval = 10_000;
const timeout = 8_000;
const bridgeType = 'cloud-agents:agent-data';

function srcdoc(body: string) {
  return `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'">
<script>
window.agentData = path => new Promise((resolve, reject) => {
  if (typeof path !== 'string') return reject(new Error('Invalid app data path'));
  const { port1, port2 } = new MessageChannel();
  const timer = setTimeout(() => {
    port1.close();
    reject(new Error('App data request timed out'));
  }, ${interval});
  port1.onmessage = ({ data }) => {
    clearTimeout(timer);
    port1.close();
    if (data.ok) resolve(data.value);
    else reject(new Error(data.error));
  };
  parent.postMessage({ type: ${JSON.stringify(bridgeType)}, path }, ${JSON.stringify(location.origin)}, [port2]);
});
</script>
${body}`;
}

function validDataPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/api/') || /[^\x21-\x7e]|[\\#]/.test(path)) return false;
  try {
    return path.split('?', 1)[0].split('/').every(segment => {
      const decoded = decodeURIComponent(segment);
      return decoded !== '.' && decoded !== '..' && !/[/%\\?#;\p{Cc}]/u.test(decoded);
    });
  } catch {
    return false;
  }
}

async function request(path: string, signal: AbortSignal) {
  const response = await fetch(path, {
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  });
  if ([401, 403].includes(response.status) || response.type === 'opaqueredirect') {
    throw new Error('App access ended', { cause: 401 });
  }
  if (!response.ok) throw new Error('App request failed', { cause: response.status });
  return response.json();
}

function openApp(agentId: string, name: string) {
  const title = document.querySelector('h1')!;
  title.textContent = name;
  title.hidden = false;
  const list = `/api/apps/${agentId}`;
  const endpoint = `${list}/${name}`;
  let frame: { node: HTMLIFrameElement; lifetime: AbortController } | undefined;
  let checking: AbortController | undefined;
  let stopped = false;
  let activeRequests = 0;
  let windowRequests = 0;
  let windowEnd = 0;

  function clearApp(message: string) {
    frame?.node.remove();
    frame?.lifetime.abort();
    frame = undefined;
    if (appStatus.textContent !== message) appStatus.textContent = message;
    appStatus.hidden = false;
  }

  function endAccess() {
    stopped = true;
    window.clearInterval(timer);
    checking?.abort();
    clearApp('App is not available');
  }

  async function refresh() {
    if (stopped || checking) return;
    const pending = checking = new AbortController();
    try {
      const { apps } = await request(list, pending.signal);
      if (pending.signal.aborted) return;
      if (!Array.isArray(apps)) throw new Error();
      if (!apps.includes(name)) return endAccess();
      if (frame) return;
      const { kind, body } = await request(endpoint, pending.signal);
      if (pending.signal.aborted) return;
      if (kind !== 'html' || typeof body !== 'string') throw new Error();
      const node = document.createElement('iframe');
      node.title = name;
      node.setAttribute('sandbox', 'allow-scripts');
      node.referrerPolicy = 'no-referrer';
      node.srcdoc = srcdoc(body);
      frame = { node, lifetime: new AbortController() };
      appStatus.hidden = true;
      appStatus.after(node);
    } catch (error) {
      if (pending.signal.aborted) return;
      if (error instanceof Error && (error.cause === 401 || error.cause === 404)) endAccess();
      else clearApp('Could not load app');
    } finally {
      if (checking === pending) checking = undefined;
    }
  }

  window.addEventListener('message', async event => {
    const current = frame;
    if (!current || event.source !== current.node.contentWindow || event.origin !== 'null' || event.ports.length !== 1) return;
    const [port] = event.ports;
    function fail(error: string) {
      port.postMessage({ ok: false, error });
      port.close();
    }
    const path = event.data?.path;
    if (event.data?.type !== bridgeType || !validDataPath(path)) return fail('Invalid app data path');
    const now = performance.now();
    if (now >= windowEnd) {
      windowEnd = now + interval;
      windowRequests = 0;
    }
    if (activeRequests >= 4 || windowRequests >= 24) return fail('Too many app data requests');
    const { signal } = current.lifetime;
    windowRequests++;
    activeRequests++;
    try {
      const { kind, body } = await request(`${endpoint}?${new URLSearchParams({ path })}`, signal);
      if (signal.aborted) return;
      if (kind !== 'json' || typeof body !== 'string') throw new Error();
      port.postMessage({ ok: true, value: JSON.parse(body) });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && error.cause === 401) endAccess();
      else {
        if (error instanceof Error && error.cause === 404) void refresh();
        fail('Could not load app data');
      }
    } finally {
      activeRequests--;
      port.close();
    }
  });

  const timer = window.setInterval(refresh, interval);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  window.addEventListener('pagehide', () => {
    checking?.abort();
    checking = undefined;
    clearApp(stopped ? 'App is not available' : 'Loading app…');
  });
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
  void refresh();
}

if (route) openApp(route[1], route[2]);
else appStatus.textContent = 'App is not available';
