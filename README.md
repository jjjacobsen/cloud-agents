# Cloud Agents

A self-hosted web app for working with Pi agents from a phone or computer. Each agent runs in its own virtual machine and keeps one conversation. People with access can join at any time, send prompts, and follow tool calls and replies together

**Prototype:** Select an agent in the sidebar to open its shared conversation. Each agent has its own Pi model and history. The standalone runner has a sample counter. The [ARM64 development VM](docs/arm64.md) adds shell and file tools. Pair each browser profile and grant access to specific agents

[Architecture and build plan](docs/architecture.md)

## Run on two hosts

Use Node 24.22.1 through mise. Install dependencies in `apps/client` on the web host and `apps/runner` on the agent host with `npm install`. Run these commands from the repository root:

- Web host: `mise run client`
- Agent host: keep `ssh -NT -L 127.0.0.1:4311:127.0.0.1:4310 WEB_HOST` open, then run `mise run runner`
- Browser device: keep `ssh -NT -L 127.0.0.1:4310:127.0.0.1:4310 WEB_HOST` open and visit <http://127.0.0.1:4310>

For [automatic startup and recovery](docs/arm64.md#automatic-startup), use systemd on Linux and Lima with launchd on macOS instead of the manual commands

## Pair a browser

On the web host, run `node apps/client/auth.ts bootstrap`. Enter the one-time code and a device name in the browser within 10 minutes. This first device is an administrator. Use **Settings → Devices** to invite other browsers, select agents, or revoke access. Invitations work once and expire after 10 minutes. QR codes require `qrencode` on the web host

For direct browser access without an SSH tunnel, forward a private HTTPS reverse proxy to **`http://127.0.0.1:4312`**. Preserve the Host header and support WebSocket upgrades. For example, run `tailscale serve --bg http://127.0.0.1:4312` on the web host. Pair at the HTTPS address, not localhost. Browser credentials do not transfer between hosts

Never expose port 4310. It accepts trusted runner connections without authentication. Keep the web host and runner tunnels private

## Voice

Install FFmpeg on the web host. In **Settings → Voice**, an administrator downloads the English Parakeet model once. Use HTTPS or localhost for microphone access. The microphone and optional keyboard shortcut apply only to this browser

Select the microphone beside Send, then Stop. The web host transcribes audio in memory and does not save recordings. Each transcript goes into the draft at the cursor. Review it before sending

## Configure agents

In **Settings → Agents**, choose a display name and profile. Changing the name updates the `/c/` address without changing the internal ID, history or device grants. Preview instructions in order: [System](packages/protocol/system.md) → Global → Profile → Agent. Administrators edit the last three layers. Changes apply on the next turn or after an offline runner reconnects

With a real model, both profiles can delegate work to temporary subagents. Both have shell and file tools in provisioned VMs. **Coding** also shows the workspace and Git status under the composer. **General** does not restrict tool access. Switching profiles does not erase history

## Connect a model

Each runner registers with a unique lowercase ID. The standalone default is `atlas`. Use `node server.ts --agent nova` in `apps/runner` to name a runner on another host. Open `/c/nova` to select it by display name

In **Settings → Agents → Provider connections**, choose a provider and use its OAuth prompts or save an API key. For a remote VM, use a device or copy code when available. If browser login redirects to an unreachable localhost page, paste the full redirect URL into the sign-in prompt. The web server forwards credentials to the selected runner. Use only a trusted HTTPS proxy or local SSH tunnel. Credentials stay in the runner's private `auth.json` file. Saving a key does not verify access to every model

Select the orchestrator and subagent providers, models and Thinking levels, then save. Subagents can inherit the model and Thinking independently. **Provider default** sends no explicit Thinking level. The first model selection replaces the counter demo with a separate real conversation. Subsequent changes apply on the next turn

For manual setup instead, run this in `apps/runner` on the agent host:

```sh
node login.ts openai-codex gpt-6.3-astra
```

Choose device code for a remote host. Login saves credentials and selects the initial model. Restart the runner

For API keys, create a private directory `~/.config/cloud-agents` (mode `0700`). Add one entry per provider to `auth.json` (mode `0600`), preserving existing entries:

```json
{
  "openai": { "type": "api_key", "key": "<api-key>" }
}
```

Set `model.json` in the same directory to `{"provider":"openai","modelId":"gpt-4.1"}` and restart the runner. Do not paste credentials into chat

The runner stores demo and real conversations separately in `~/.local/state/cloud-agents/`. Switching real providers keeps the same history and can send it to the new provider

Copyright © 2026 Jonah Jacobsen. Released under the [MIT License](LICENSE)
