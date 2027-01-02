# Agent apps

Build read-only dashboards for **+ → Apps**. Each app opens in a new tab for anyone with agent access. Do not put secrets in the page or responses. Do not request credentials in an app.

1. Run an HTTP server bound to `127.0.0.1` in the VM. No public listener or hostname is needed.
2. As `agent`, register the app name and port in `/home/agent/.cloud-agents-apps.json`. Preserve existing entries. For example, `{"metrics":8787}`. Names start with a lowercase letter followed by up to 47 lowercase letters, digits or hyphens. Use an integer port from 1024 through 65535.
3. Serve one self-contained HTML page at `/` with inline scripts and styles. For data, use `await window.agentData('/api/metrics')` instead of `fetch`. Only read-only GET requests under `/api/` are supported.
4. Serve UTF-8 `text/html` at `/` and `application/json` under `/api/`. Return successful, uncompressed responses of at most 2 MiB. No external assets, redirects, cookies, writes or WebSockets.

Verify the page and API on VM loopback. Tell the user which name to open under **+ → Apps**.
