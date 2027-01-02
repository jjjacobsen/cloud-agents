# Agent apps

Build read-only dashboards and galleries for **+ → Apps**. Each app opens in a new tab for anyone with agent access. The app fills the viewport. Its registered name appears in the browser tab, not in a Cloud Agents header. Do not put secrets in pages, URLs or responses. Never request credentials in an app

1. Run an HTTP server bound to `127.0.0.1` in the VM. No public listener or hostname is needed
2. As `agent`, register the app name and port in `/home/agent/.cloud-agents-apps.json`. Preserve existing entries. For example, `{"metrics":8787}`. Names start with a lowercase letter followed by up to 47 lowercase letters, digits or hyphens. Use an integer port from 1024 through 65535
3. Serve HTML at `/`. Keep every GET read-only. Use inline JavaScript and inline or app-local CSS. For JSON, use `await window.agentData('/api/metrics')` instead of `fetch`. Serve uncompressed UTF-8 `text/html`, `text/css` and `application/json` up to 2 MiB each. No external sites, redirects, cookies, writes or WebSockets. Do not rely on browser storage

## Linked pages and MP4

Keep ordinary links, including root-relative paths, relative paths and query strings. The shell opens each page in the same app with its own URL and browser history. For example, link to `/cases/example` from the index. The case page can use:

```html
<link rel="stylesheet" href="/gallery.css">
<a href="/">All cases</a>
<a href="?version=2">Version 2</a>
<video controls playsinline preload="metadata" src="/media/example.mp4"></video>
```

- Serve uncompressed `video/mp4` with HTTP byte ranges. A GET with `Range: bytes=0-1` must return `206`, `Content-Range: bytes 0-1/TOTAL` and the first two bytes. The 2 MiB text limit does not apply. No JSON or base64 conversion is needed in the app
- Include up to eight videos in the initial HTML. Use normal page layout with explicit width and aspect ratio where possible. The shell positions native players over the video boxes. Avoid overlapping elements, nested scroll areas and scripted playback. Use a new page link to change the video
- Verify pages, styles, JSON and ranges on VM loopback. Then check links, Back, playback and seeking in **+ → Apps**. Tell the user which app to open
