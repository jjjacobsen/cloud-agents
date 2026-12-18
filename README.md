# Cloud Agents

A self-hosted web app for working with Pi agents from a phone or computer. Each agent runs in its own virtual machine and keeps one conversation. People with access can join at any time, send prompts, and follow tool calls and replies together

**Prototype:** Select an agent in the sidebar to open its shared conversation. Each agent has its own Pi model and history. The standalone runner has a sample counter. The [ARM64 development VM](docs/arm64.md) adds shell and file tools. No browser authentication. Use loopback and SSH forwarding only

[Architecture and build plan](docs/architecture.md)

## Run on two hosts

Use Node 24.22.1 through mise. Install dependencies in `apps/client` on the web host and `apps/runner` on the agent host with `npm install`. Run these commands from the repository root:

- Web host: `mise run client`
- Agent host: keep `ssh -NT -L 127.0.0.1:4311:127.0.0.1:4310 WEB_HOST` open, then run `mise run runner`
- Browser device: keep `ssh -NT -L 127.0.0.1:4310:127.0.0.1:4310 WEB_HOST` open and visit <http://127.0.0.1:4310>

## Connect a model

Each runner registers with a unique lowercase ID. The standalone default is `atlas`. Use `node server.ts --agent nova` in `apps/runner` to name a runner on another host. Open `/#nova` to select it directly

Without a model selection the runner uses a simulated counter. On the agent host, stop active work before changing models. In `apps/runner`, run this example for Codex OAuth:

```sh
node login.ts openai-codex gpt-6.3-astra
```

Choose device code for a remote host. Login saves credentials and selects the model. Restart the runner

For API keys, create a private directory `~/.config/cloud-agents` (mode `0700`). Add one entry per provider to `auth.json` (mode `0600`), preserving existing entries:

```json
{
  "openai": { "type": "api_key", "key": "<api-key>" }
}
```

Set `model.json` in the same directory to `{"provider":"openai","modelId":"gpt-4.1"}` and restart the runner. Do not paste credentials into chat

The runner stores demo and real conversations separately in `~/.local/state/cloud-agents/`. Switching real providers keeps the same history and can send it to the new provider

Copyright © 2026 Jonah Jacobsen. Released under the [MIT License](LICENSE)
