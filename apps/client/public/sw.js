const endpoint = '/api/notifications';

async function details(query) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`${endpoint}?${query}`, {
      credentials: 'include', cache: 'no-store', redirect: 'error', signal: controller.signal,
    });
    if (response.ok) return await response.json();
  } catch {
    // A push can arrive without a paired cookie or a connection to the host.
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const pending = await details('pending=1');
    const name = pending?.name || 'An agent';
    const tag = pending?.message || pending?.route?.thread ? pending.id : pending?.route?.agent;
    await self.registration.showNotification('Cloud Agents', {
      body: pending?.message ? `${name}: ${pending.message}`
        : pending?.name === null ? 'Test alert' : `${name} finished a turn`,
      icon: '/icon.png',
      tag: tag ? `cloud-agents-${tag}` : 'cloud-agents',
      renotify: true,
      data: { id: pending?.id, route: pending?.route, at: pending?.at },
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const { id, route } = event.notification.data ?? {};
    let pending;
    if (route && route.expires > Date.now()) {
      const query = new URLSearchParams({ agent: route.agent, device: route.device });
      if (route.thread) query.set('thread', route.thread);
      pending = await details(query);
    } else if (id) pending = await details(`id=${encodeURIComponent(id)}`);
    const path = /^\/c\/[\w%-]+(?:\?thread=[\w%.!~*'()-]+)?$/.test(pending?.path) ? pending.path : '/';
    const url = new URL(path, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const matching = windows.find(client => client.url === url);
    if (matching) await matching.focus();
    else if (windows.length) {
      const client = await windows[0].navigate(url);
      if (client) await client.focus();
      else await self.clients.openWindow(url);
    } else await self.clients.openWindow(url);
  })());
});
