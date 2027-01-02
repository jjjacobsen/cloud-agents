const appStatus = document.querySelector<HTMLElement>('[role="status"]')!;
const route = location.pathname.match(/^\/apps\/([a-z0-9-]{1,32})\/([a-z][a-z0-9-]{0,47})$/);
const interval = 10_000;
const timeout = 8_000;
const bridgeType = 'cloud-agents:agent-data';

// Runs in the opaque frame. Only the shell can make authenticated requests.
function bridge(origin: string, page: string, type: string) {
  const base = new URL(page, origin);
  function local(value: string | null) {
    if (!value) return;
    const url = new URL(value, base);
    if (url.origin === origin) return url.pathname + url.search;
  }
  function load(kind: string, path: string) {
    return new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => {
        port1.close();
        reject(new Error('App request timed out'));
      }, 10_000);
      port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        port1.close();
        if (data.ok) resolve(data.value);
        else reject(new Error(data.error));
      };
      parent.postMessage({ type, kind, path }, origin, [port2]);
    });
  }
  Object.assign(window, { agentData: (path: string) => load('json', path) });

  document.addEventListener('click', event => {
    const link = event.target instanceof Element && event.target.closest('a[href]');
    if (!link || event.defaultPrevented) return;
    const href = link.getAttribute('href');
    if (href?.startsWith('#')) return;
    event.preventDefault();
    const path = local(href);
    if (path) parent.postMessage({ type, kind: 'navigate', path }, origin);
  });

  document.addEventListener('DOMContentLoaded', async () => {
    const styles = document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]');
    if (styles.length) {
      document.documentElement.style.opacity = '0';
      try {
        for (const link of styles) {
          const path = local(link.getAttribute('href'));
          if (!path) continue;
          const style = document.createElement('style');
          style.media = link.media;
          style.textContent = String(await load('css', path));
          link.replaceWith(style);
        }
      } catch {
        document.body.prepend('Could not load app styles');
      } finally {
        document.documentElement.style.removeProperty('opacity');
      }
    }

    // A sandboxed frame cannot use the site's Strict cookies for video requests.
    // Keep the layout box here and let the signed-in shell provide native controls.
    const videos = [...document.querySelectorAll('video')].slice(0, 8);
    if (!videos.length) return;
    function position() {
      const boxes = videos.map(video => {
        const path = local(video.getAttribute('src') || video.querySelector('source')?.getAttribute('src') || null);
        const { x, y, width, height } = video.getBoundingClientRect();
        return { path, x, y, width, height, label: video.getAttribute('aria-label'), preload: video.preload };
      });
      parent.postMessage({ type, kind: 'videos', boxes }, origin);
    }
    const observer = new ResizeObserver(position);
    observer.observe(document.documentElement);
    for (const video of videos) {
      video.style.visibility = 'hidden';
      observer.observe(video);
    }
    document.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    window.addEventListener('message', event => {
      if (event.source !== parent || event.origin !== origin || event.data?.type !== type) return;
      const { index, width, height } = event.data;
      videos[index].style.aspectRatio = width + ' / ' + height;
    });
  });
}

function srcdoc(body: string, page: string) {
  const args = JSON.stringify([location.origin, page, bridgeType]).replaceAll('<', '\\u003c');
  return `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'">
<script>(${bridge})(...${args})</script>
${body}`;
}

function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 8192 && path.startsWith('/') && !path.startsWith('//') && !/[\\#\s]/.test(path);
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
  const page = new URLSearchParams(location.search).get('path') ?? '/';
  if (!validPath(page)) {
    appStatus.textContent = 'Invalid app path';
    return;
  }
  const players = new Map<number, HTMLVideoElement>();
  function removePlayer(player: HTMLVideoElement) {
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.remove();
  }

  function showVideos(node: HTMLIFrameElement, boxes: unknown) {
    if (!Array.isArray(boxes) || boxes.length > 8) return;
    for (const [index, player] of players) {
      if (boxes[index]?.path !== player.dataset.path) {
        removePlayer(player);
        players.delete(index);
      }
    }
    boxes.forEach((box, index) => {
      if (!validPath(box?.path) || ![box.x, box.y, box.width, box.height].every(Number.isFinite)) return;
      let player = players.get(index);
      if (!player) {
        player = document.createElement('video');
        player.controls = player.playsInline = true;
        player.preload = box.preload === 'none' ? 'none' : 'metadata';
        if (typeof box.label === 'string') player.setAttribute('aria-label', box.label);
        player.dataset.path = box.path;
        player.onloadedmetadata = () => {
          node.contentWindow?.postMessage({ type: bridgeType, index, width: player!.videoWidth, height: player!.videoHeight }, '*');
        };
        player.src = `${endpoint}?${new URLSearchParams({ kind: 'mp4', path: box.path })}`;
        players.set(index, player);
        node.after(player);
      }
      Object.assign(player.style, {
        left: box.x + 'px', top: box.y + 'px', width: box.width + 'px', height: box.height + 'px',
      });
    });
  }

  let frame: { node: HTMLIFrameElement; lifetime: AbortController } | undefined;
  let checking: AbortController | undefined;
  let stopped = false;
  let activeRequests = 0;
  let windowRequests = 0;
  let windowEnd = 0;

  function clearApp(message: string) {
    players.forEach(removePlayer);
    players.clear();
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
      const { kind, body } = await request(page === '/' ? endpoint : `${endpoint}?${new URLSearchParams({ kind: 'html', path: page })}`, pending.signal);
      if (pending.signal.aborted) return;
      if (kind !== 'html' || typeof body !== 'string') throw new Error();
      const node = document.createElement('iframe');
      node.title = name;
      node.setAttribute('sandbox', 'allow-scripts');
      node.referrerPolicy = 'no-referrer';
      node.srcdoc = srcdoc(body, page);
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
    if (!current || event.source !== current.node.contentWindow || event.origin !== 'null' || event.data?.type !== bridgeType) return;
    const { path, kind } = event.data;
    if (kind === 'videos') return showVideos(current.node, event.data.boxes);
    if (kind === 'navigate' && validPath(path)) {
      location.assign(location.pathname + (path === '/' ? '' : '?' + new URLSearchParams({ path })));
      return;
    }
    if (event.ports.length !== 1) return;
    const [port] = event.ports;
    function fail(error: string) {
      port.postMessage({ ok: false, error });
      port.close();
    }
    if (!validPath(path) || (kind !== 'css' && !(kind === 'json' && path.startsWith('/api/')))) return fail('Invalid app data path');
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
      const query = new URLSearchParams({ path });
      if (kind === 'css') query.set('kind', 'css');
      const result = await request(`${endpoint}?${query}`, signal);
      if (signal.aborted) return;
      if (result.kind !== kind || typeof result.body !== 'string') throw new Error();
      port.postMessage({ ok: true, value: kind === 'css' ? result.body : JSON.parse(result.body) });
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
