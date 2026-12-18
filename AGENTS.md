# Repository rules

This repository is public. Use synthetic examples only. Never include private data, credentials, deployment details, personal configuration, recordings, or session history in source, docs, fixtures, issues, or logs

- Inspect the full diff and untracked files before a commit. Do not rely on ignore rules to protect secrets
- Keep installation settings and agent data outside this checkout. Never put credentials in VM images
- Read [the architecture](docs/architecture.md) before changing session ownership, access, or updates
- Use mise for tools and tasks. Keep the web client and agent server independently deployable

These rules apply to development of Cloud Agents. Do not distribute this file as the instructions for deployed agents
