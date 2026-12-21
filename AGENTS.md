# Repository rules

This repository is public. Use synthetic examples only. Never include private data, credentials, deployment details, personal configuration, recordings, or session history in source, docs, fixtures, issues, or logs

- Keep the UI stable during updates. Preserve scroll position, focus and in-progress edits. Avoid flicker, layout shifts and controls that change size
- Inspect the full diff and untracked files before a commit. Do not rely on ignore rules to protect secrets
- Keep installation settings and agent data outside this checkout. Never put credentials in VM images
- Read [the architecture](docs/architecture.md) before changing session ownership, access, or updates
- Use mise for tools and tasks. Keep the web client and agent server independently deployable
- For a new Linux web host, follow [Set up the web host](README.md#set-up-the-web-host). Run `mise run setup` from the trusted checkout as the intended non-root service user. Do not elevate privileges or create a pairing code on the user's behalf without approval

These rules apply to development of Cloud Agents. Do not distribute this file as the instructions for deployed agents
