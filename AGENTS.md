# Repository rules

This repository is public. Use synthetic examples only. Never include private data, credentials, deployment details, personal configuration, recordings, or session history in source, docs, fixtures, issues, or logs

- Keep the UI stable during updates. Preserve scroll position, focus and in-progress edits. Avoid flicker, layout shifts and controls that change size
- Keep each checkbox small and immediately to the left of its label on the same row. Do not apply text input sizing to checkboxes. Check the layout on desktop and mobile
- For expandable sections, use native `details` and `summary` with the small rotating chevron used in Workspace and Thread history. Hide the default triangle. Keep the label in place and preserve keyboard controls and visible focus
- Use the shared `enhanceSelect` dropdown for every client select, including ones created dynamically. Keep its style and keyboard navigation. Omit the search field for small, fixed lists (usually five choices or fewer) so they do not open the on-screen keyboard. Set `data-select-search` for lists that can grow, even when they have few choices. Large lists must always offer search. Call `refreshSelect` after changes to the options or selection in code, including form resets
- Inspect the full diff and untracked files before a commit. Do not rely on ignore rules to protect secrets
- Keep installation settings and agent data outside this checkout. Never put credentials in VM images
- Read [the architecture](docs/architecture.md) before changing session ownership, access, or updates
- Use mise for tools and tasks. Keep the web client and agent server independently deployable
- For a new Linux web host, follow [Set up the web host](README.md#set-up-the-web-host). Run `mise run setup` from the trusted checkout as the intended non-root service user. Do not elevate privileges or create a pairing code on the user's behalf without approval

## Built-in agent help

- Keep `packages/protocol/system.md` small. Keep identity, essential behavior, safety rules and the topic index there. Put procedures in `docs/agent/*.md`. Agents read only relevant guides on demand from `/opt/cloud-agents/docs/agent/`
- Update affected guides in the same change as features, settings, permissions, defaults or workflows. Check UI labels, commands and links. Update the prompt index when topics change. Provisioning and updates ship this directory to every managed VM
- Use **subagent** for delegated AI tasks. A **host worker** is the service that manages VMs

These rules apply to development of Cloud Agents. Do not distribute this file as the instructions for deployed agents
