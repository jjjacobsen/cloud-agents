<p align="center">
  <img src="apps/client/public/icon.png" alt="Cloud Agents icon" width="120" />
</p>

# Cloud Agents

A self-hosted web app for working with Pi agents from a phone or computer. Each agent runs in its own virtual machine and keeps one main conversation. People with access can join at any time, send prompts, and follow tool calls and replies together

**Prototype:** Select an agent in the sidebar to open its shared conversation. Each agent has its own Pi model and history. The standalone runner has a sample counter. The [ARM64 development VM](docs/arm64.md) adds shell and file tools. Pair each browser profile and grant access to specific agents

[Architecture and build plan](docs/architecture.md) · [Optional best practices](docs/best-practices.md)

## Set up the web host

Use Linux with systemd and logind, mise, and a non-root login account with a systemd user session. The host needs access to Node and npm downloads. FFmpeg for voice and `qrencode` for pairing QR codes are optional

Tailscale is not required on the web host or VM hosts

Stop any manually started web client. On the web host, review the checkout, then run these commands from its root as the account that will own the service:

```sh
mise trust
mise run setup
```

Setup installs dependencies with the pinned Node version and enables both `cloud-agents-client.service` and `cloud-agents-broker.service`. It enables lingering so both services start at boot without a login. If the host requires an administrator to enable lingering, follow the command that setup prints, then rerun setup. Reruns keep the service's stored data and device grants. Check status with `systemctl --user status cloud-agents-client cloud-agents-broker`

## Register a VM host

Use [Linux KVM](docs/linux-kvm.md) on Debian or Ubuntu ARM64 or x86-64. [Lima on Apple silicon](docs/arm64.md) and [Proxmox VE](docs/proxmox.md) are also supported. New member grants require a running Linux KVM VM with verified network isolation. Existing agents and grants do not migrate automatically

### Set up the remote host tunnel

Lima, remote Linux KVM and Proxmox require this tunnel. For KVM on the web host, use `local` at registration and skip SSH. Run the commands from a trusted checkout. On the VM host, run as the non-root Lima owner on Mac or as root on Linux. Replace `WEB_HOST` with the web host's literal DNS name or IPv4 address, not an SSH alias, username or URL. The VM host must reach the web host over private SSH on port 22

1. On the VM host, run `bash ops/web-tunnel.sh key`. This generates a dedicated Ed25519 private key at `~/.ssh/cloud-agents-tunnel` and prints only its public key. Keep the private key on the VM host. Give the public key to a trusted administrator as `host-ed25519.pub`
2. On the Linux web host, the administrator runs `sudo bash ops/authorize-tunnel.sh < host-ed25519.pub`. This authorizes forwarding through the dedicated `cloud-agents-tunnel` account, not shell access
3. Get the web host's `/etc/ssh/ssh_host_ed25519_key.pub` through a trusted administrator channel. Save it as `web-host-ed25519.pub`. On the VM host, run `bash ops/web-tunnel.sh pin WEB_HOST < web-host-ed25519.pub`, then `bash ops/web-tunnel.sh check WEB_HOST`

The administrator script requires an active OpenSSH service with PAM. It adds a final `Match User` block to `/etc/ssh/sshd_config`, checks the policy and reloads SSH. It stores public keys in `/etc/ssh/cloud-agents-tunnel.keys`. The client checks that SSH denies sessions and allows the management forward. During recovery the web service can be offline. Keep the pin file `~/.ssh/cloud-agents-tunnel.known_hosts` until you independently verify a host key change

Before updating an existing remote worker, complete the steps above. Keep its host ID. On Mac, register again only if the saved destination is not the literal web host. On remote KVM, put the literal web host on one line in root-owned `/var/lib/cloud-agents-kvm/web-host`. On Proxmox, set `web` in `/var/lib/cloud-agents-proxmox/config.json` to that host. Run the update and verify reconnection before revoking the old key

The tunnel forwards only VM host `127.0.0.1:4311` to web host `127.0.0.1:4310`. Keep port 4311 free on the VM host. Port 4310 is a privileged management and runner endpoint. Keep it on loopback and never expose it to browsers or guests. Never give an agent guest SSH access to a VM host or the web host. Use separate operator SSH accounts and keys for deployment

### Trust the worker relay

The web host must trust the worker relay before its agents can use shared providers. Verify the `cloud-agents-relay-key HOST_ID PUBLIC_KEY` line from the worker installer. As the web service user, run this from the trusted checkout with the reported host ID and public key:

```sh
mise exec -- node ~/.local/share/cloud-agents-client/current/ops/relay-key.ts trust HOST_ID PUBLIC_KEY
```

## Maintain an installation

Run from a trusted Linux checkout. For development, deploy the current commit:

```sh
mise run update
```

Save deployment destinations in `~/.config/cloud-agents/deploy.json` on the operator machine, outside the checkout. Omit `web` for a local web service. Use `hosts` for Lima, `kvmHosts` for Linux KVM, and `proxmoxHosts` for Proxmox VE. Host IDs must be unique across all three lists. SSH must work without prompts. For a KVM worker on the operator machine, use `local` as its destination

```json
{ "web": "web-server", "hosts": { "build-mac": "mac-worker" }, "kvmHosts": { "compute-1": "compute-ssh" } }
```

**Update** deploys committed HEAD, not working tree edits. It refreshes the web service, configured host templates and idle runners without rebooting VMs. Rerun for busy agents. Stopped VMs take the new code at the next managed start. See **Settings → System** for revisions

**Upgrade** with `mise run upgrade` for routine maintenance. Use a clean checkout with a trusted tracking branch, Git author identity and authenticated GitHub CLI (`gh`). The Mac host also needs mise. The command pulls only fast-forward changes, keeps local commits and stops on divergence. It checks Pi releases, Node 24, guest mise and shared tools, then audits both npm lockfiles and applies compatible fixes. Unresolved advisories or failed checks stop deployment. It commits validated pin changes locally and never pushes. If installed, it also upgrades the [BubbleTerm relay and agent wrappers](docs/bubbleterm.md#update)

Upgrade includes deployment. It also patches Ubuntu, enables unattended security updates and refreshes Chromium and shared tools in running idle VMs. Rerun upgrade for skipped guests after work finishes or after starting them. Upgrade automatically reboots a VM when Ubuntu requires it. Update never reboots a VM. Both commands process up to three VMs per host in parallel and check runner connections. Neither command upgrades host operating systems or makes backups

Deployment pauses scheduled backups. If a forced shutdown leaves a `deploying` directory, first confirm that no deployment is running. Then run `rmdir ~/.local/state/cloud-agents-client/deploying` on the web host as the service user

**Settings → Resources** shows administrators CPU, RAM and disk use for the client server, hosts and agent VMs. Readings refresh every 10 seconds. After at least a week of samples, expand **Recommended size** on a VM card for a suggestion based on up to 14 days of peak five-minute CPU averages and peak RAM and disk use. It does not resize the VM. Disk shows the Linux root filesystem or the Mac volume that stores Lima VMs, not separate backup drives or Proxmox storage pools

In **Settings → Backups**, make or schedule a [full backup](docs/installation-backups.md) of the client and all managed Lima and Linux KVM VMs. Full backups are unavailable if the installation manages Proxmox VMs. Use [native backups](docs/proxmox.md#maintain-and-back-up) for them. Use this page to configure [destinations and encryption](docs/backup-storage.md). To schedule a whole-VM backup for Lima or KVM, select the agent in **Settings → Agents**, then open **Backups**. Backups wait for idle time. A running VM stops during its backup and restarts afterward

## Connect a runner

Use the [ARM64 VM guide](docs/arm64.md) for an agent with shell and file tools. For a standalone demo, [set up the remote host tunnel](#set-up-the-remote-host-tunnel) on the trusted host that will run the demo, then run `bash ops/web-tunnel.sh run WEB_HOST` there. In a separate shell on that host, run these commands from the repository root:

```sh
mise exec -- npm ci --prefix apps/runner
mise run runner
```

The standalone demo uses a simulated model and needs no provider connection. Its default runner ID is `atlas`. To use a different ID, run `mise exec -- node apps/runner/server.ts --agent nova` and open `/c/nova`

## Pair a browser

For direct browser access, run a private HTTPS reverse proxy on the web host. Restrict access to your private network and use a certificate that your browsers trust. Set the minimum TLS version to 1.2 or later. Forward to **`http://127.0.0.1:4312`**, preserve the original `Host` header and support WebSocket upgrades. Never expose port 4310 through a reverse proxy or public route. It accepts trusted runner connections without authentication

Alternatively, on the browser device, keep `ssh -NT -L 127.0.0.1:4312:127.0.0.1:4312 BROWSER_SSH_DEST` open. Use a web host SSH login authorized for browser forwarding, not `cloud-agents-tunnel`. Run a loopback HTTPS reverse proxy on the browser device with `http://127.0.0.1:4312` as its upstream. Pair at the proxy's HTTPS URL. Each origin needs its own browser credentials

If no admin device is paired, run `mise exec -- node ~/.local/share/cloud-agents-client/current/apps/client/auth.ts bootstrap` from the checkout on the web host as the service user. Keep the code private. Enter it with a device name in the browser within 10 minutes. This first device is an administrator. Keep a private admin browser paired for recovery. If no admin browser is usable, see [installation recovery](docs/installation-backups.md#recover-onto-a-clean-installation)

**Grant access only to people you trust with the entire VM.** Managed agents have passwordless sudo and can read all credentials in their VM

In **Settings → Users → Invite a new device**, choose **Private** or, if [Cloudflare Access](docs/cloudflare.md) is configured, **Public**. Select **Invite my own device** to pair another browser under your existing administrator profile. From a public admin browser, this option issues only a public invitation for your own verified sign-in email. Keep the invitation private and open it in your new browser at the target URL. Leave **Invite my own device** unchecked to create a separate user instead

Use the pencil button in **Settings → Users** to rename your browser. Administrators can rename any browser, select agents, or revoke access. A new member grant requires a running [Linux KVM VM](docs/linux-kvm.md#network-policy-and-sharing) with verified isolation. This check applies at invitation, pairing and when you add an agent with **Edit access**. Existing grants are not revoked by this rule. Clearing every agent keeps the device paired. Administrators always have access to all agents. Invitations work once and expire after 10 minutes. QR codes require `qrencode` on the web host

For optional email sign-in on a public subdomain, see [Share through Cloudflare Access](docs/cloudflare.md). Private installations need no Cloudflare account or configuration

## Voice

Install FFmpeg on the web host. In **Settings → Voice**, an administrator downloads the English Parakeet model once. Use HTTPS or localhost for microphone access. Choose shortcuts in **Settings → Key bindings**. The microphone and key bindings apply only to this browser

On iPhone, open the site in Safari and select **Page Menu → More → Website Settings → Microphone → Allow**. A Home Screen web app may ask again after a restart. Keep it in the foreground for uninterrupted recording. If iOS interrupts the microphone, check the recovered draft for missing words. Closing or reloading the page loses unsaved audio

Select the microphone to record for up to an hour (64 MiB maximum). The browser sends audio to the web host for in-memory transcription while you record. Multiple devices can record at once. Their clips take turns on the same model. If background processing is unavailable it sends the recording after you stop. Keep the page open. At the hour limit, recording stops and transcription finishes in the original draft without sending. **Stop recording** inserts the complete transcript at the cursor. **Send** during recording transcribes and sends the whole draft to the original agent. **Discard** cancels both actions. The web host does not save recordings

## Notifications

In **Settings → Notifications**, enable alerts separately on each paired browser and origin. The optional sound needs an open page. On iOS 16.4 or later, use Safari → Share → Add to Home Screen, open the installed app and pair it if prompted. Use **Send test alert**. The push service receives no chat content. Alerts can show the agent name on the lock screen when the browser can reach the web host. It does not need public inbound access

Automation alerts default to **Off**, including for existing automations. Choose **When the agent decides** and describe the condition in the prompt, or **Every run** for a custom message or the usual completion alert. For example, ask in main chat: “Check for new themes nightly at 9 PM Eastern. Notify me only if there are new ones and include the count.” The message can appear on the lock screen of every subscribed device with access to that agent

## Turn controls and automations

Expand **Queue** above the prompt to read pending messages. Use **Cancel** to remove one before it starts. To ask another agent for work, use **+ → Target and handoff → Hand off to agent** and describe the request in your prompt. The sending device needs access to both agents. The same pair can exchange up to five requests and five replies. Follow-ups stop when the task is complete. Both chats can see the exchanged text, not the other chat's history. The web host keeps undelivered messages while the destination is offline. Revoking access blocks further deliveries, not work already accepted by a runner

Use **+ → Target and handoff** to set a time or token target for the next message. A final prompt can specify the deliverable. Targets guide work, not spending limits. The agent can finish early with an explanation. With an empty draft, Send becomes **Stop** during a turn. Stop cancels the current turn, not queued messages or completed tool actions. Type a follow-up to queue it instead

Each turn ends with a short chat message showing elapsed time and token usage across the agent, subagents and compaction. The token count matches the target: input, output and cache writes. Repeated cache reads appear separately. Elapsed time starts when execution begins and includes interruptions

Use **+ → New automation** in a chat or **Settings → Automations** to choose an agent. Members can manage all automations for their assigned agents, including webhook secret rotation. Enter a prompt and select **Schedule**, **Once** or **Webhook**. **Once** uses your browser’s local date and time. **Run once now** replaces the scheduled occurrence. Schedules use local time in the selected time zone. Missed occurrences coalesce into one pending turn. Offline agents wait until they reconnect. Disabling an automation discards undelivered jobs but does not cancel a turn already accepted by the VM

Use **+ → New thread** for fresh context. The first prompt creates and names the thread. Find manual threads in **Agent settings → Threads**

Automations run in the main chat by default. Select **Create thread with fresh context** to give each occurrence its own thread. Open its card in the main chat to read the result or follow up. The main model does not see the thread transcript. All threads share one queue, VM, instructions, files and credentials. Use a separate agent for a different trust boundary

For webhooks, copy the URL and one-time secret. Send a JSON POST (up to 128 KiB) with `Authorization: Bearer SECRET` and a unique `Idempotency-Key` per event. GitHub can use its standard webhook secret and delivery ID. The sender must be able to reach the web host. Keep the UI and runner ports private. Only connect trusted senders. Event data goes to the model and shared conversation. The web host stores automation prompts, webhook secrets and pending deliveries outside VM backups

## Remote MCP servers

Under **Settings → Agents → MCP**, enter a name, an HTTPS Streamable HTTP endpoint and an optional bearer token. Save, then select **Test** to refresh the tools. Use only trusted servers. URLs are visible in Settings, so keep secrets in the token field. The VM stores tokens and includes them in backups and duplicates. Agents and their subagents can call the tools. Local processes and OAuth sign-in are not supported

## Configure agents

Use **Edit** in the sidebar to organize agents. Administrators save groups, order and short names for the installation. For example, two groups can each have a **Dev** agent. The full name, such as **Atlas - Dev**, must have a unique chat URL. Moving or renaming an agent can change its URL. Collapsed groups stay local to each browser

Use **+ → Agent settings** to open the current agent’s settings. To request a change in chat, send the request from a paired device with access to the agent in the main chat. The agent can list, create, change or delete its own automations and append or replace its own instructions during that turn, with or without a time or token target. Use only trusted input in main chats. Handoffs in either direction, thread turns, automations and subagents do not get this permission. The permission ends with the turn, when the runner disconnects or after 24 hours

Connect and grant a provider with classifier support to show **Classifier** under **Models**. Select a model and save to let the agent and its subagents use structured judgments through Code Mode. Classifier calls use the selected connection

In **Settings → Agents**, create an agent or select one to open its settings. New VMs default to 2 CPUs, 3 GiB RAM and 24 GiB disk. Choose a display name under **General**. Changing the name updates the `/c/` address without changing the internal ID, history or device grants. Preview instructions in order: [System](packages/protocol/system.md) → Global → Agent. Members can edit their assigned agents’ instructions in **Settings → Agent instructions**. Only administrators can edit global instructions. Changes apply on the next turn or after an offline runner reconnects

Each managed VM gets [built-in guides](docs/agent/overview.md) with its runner during setup, updates and upgrades. The system prompt lists the guides. Agents read only the relevant files on demand. No skill installation is required

With a real model, agents can delegate work to temporary subagents. Agents have shell and file tools in provisioned VMs. The app detects Git repositories automatically and shows Git status below the composer

In **Settings → Agents → Skills** or through an explicit request to the agent, install a reviewed skill. Anyone who can prompt the agent can request installation. Installation does not run scripts

- **Local**: Upload files or install from a VM path. Edit the copy in `~/.cloud-agents-skills`. Existing copies without saved sources stay local
- **Snapshot**: Install from a public GitHub URL. **Update** replaces the copy from that URL, including local edits, after validation
- **Linked**: Select a trusted checkout with `SKILL.md` at its root. For a skill in a subfolder, ask the agent to link its path. The next turn uses local changes without a pull. Conversion deletes the installed copy, including local edits. Move any changes you want to keep into the repository first. **Unlink** never removes repository files

In **Settings → Agents → Skills**, upload a trusted folder or a single `SKILL.md`, or paste a public GitHub repository, folder or `SKILL.md` link. The skill folder must contain a `SKILL.md` with `name` and `description` in its YAML header. Use lowercase letters, numbers and single hyphens for the name. Limit: 200 files, 4 MiB total. Review scripts and instructions before installing. Agents and subagents can use them with the agent's permissions

In **Settings → Agents → Environment**, save variables for shell commands and CLI tools. No Git repository is required. Each new shell command receives the saved variables. Settings shows only names, but anyone who can prompt the agent can read the values. VM backups include them

Use **+ → Attach files**, drop files on the composer or paste them. Attach up to 20 files (48 MiB total). Vision images require a vision model and can total 24 MiB after preparation. Provider limits can be lower. The browser resizes large JPEG, PNG and WebP images to at most 2,048 pixels on the longest side and compresses large photos before upload. Browsers that can decode HEIC or HEIF convert them to JPEG. For Live Photos, select the still. A matching same-name MOV in the same batch is skipped

The agent gets a file path for every attachment under `/home/agent/.cloud-agents-attachments` in its VM. Select **Original** on a resized or converted photo to save the file as supplied by the picker instead. The model still sees the optimized preview. Both versions count toward the transfer limit but use one attachment slot. Unchanged photos need no toggle. If the browser cannot decode HEIC, the file is marked **Original** and sent without a vision preview. Canceling a prompt does not remove uploaded files. To generate images, connect a provider with image models and save a separate selection under **Image generation**. Generated files go into the workspace. Open or download the chat copies from the conversation

Android is only available on Lima. For mobile projects, see [Optional Android testing on a Mac worker](docs/android.md)

Open **Settings → Agents → Workspace** and save the Git name and email under **Git identity**. Agents make local commits for completed work unless your instructions or repository rules say otherwise. Pushes require an explicit request

The optional primary repository stays in `/home/agent/workspace`. **Add repository** clones a sibling into `/home/agent/repositories/<name>`. **Change repository** clones first, then archives the previous workspace, including uncommitted files. **Archive** moves an additional repository aside. Both keep the files under `/home/agent/repository-archives`. Changing the workspace does not reset the conversation or remove credentials

- HTTPS: Choose a repository granted to the GitHub App or enter a URL without credentials. The App supports both primary and additional repositories
- SSH: For Bitbucket or other Git hosts, expand **SSH keys**. Register the public key with the host. Use separate deploy keys for repository-specific access

## View an agent's browser or Android screen

Anyone with access to the agent can select **+ → Browser** to watch the VM's default browser session. Watching is read-only. Ask the agent to pause before you select **Take control** to scroll, click or type. This does not lock out the agent. On a phone, tap a field and select **Keyboard**. Closing the viewer does not close the browser or sign you out

**+ → Android** shows the attached emulator when connected. It starts read-only. Select **Take control** to tap or swipe with a mouse or touchscreen. Opening either viewer replaces the previous viewer for that agent. Frames and input do not enter chat. Trust anyone with agent access with the signed-in browser session

## Agent apps

Ask the agent to build a dashboard for **+ → Apps**. Each app opens in a new tab for anyone with agent access. The VM needs no inbound port or public hostname

Run the server on VM loopback. As `agent`, register one or more names in `/home/agent/.cloud-agents-apps.json`, for example `{"metrics":8787,"reports":9000}`. Use a lowercase letter followed by up to 47 lowercase letters, digits or hyphens. Ports must be 1024–65535

Serve HTML at `/`. Use ordinary links for detail pages, local stylesheets, inline scripts and native MP4 controls. For seeking, serve `video/mp4` with byte range support. Use `await window.agentData('/api/metrics')` to read JSON. Keep all GET handlers read-only. Do not enter credentials into an agent app. See [Agent apps](docs/agent/apps.md) for examples and sandbox limits

## Interactive feedback

Anyone with access to the agent can open **+ → Interactive feedback** in main chat with the agent idle. Losing agent access or closing the live view cancels pending directions. This does not undo actions. Use an existing test environment and synthetic accounts. This uses the actual VM browser or assigned Android emulator, not an isolated copy. Navigation can change application state. Use **Take control** for manual browser input. In Terminal, ask for a command or enter `command: git status`. Review the proposal and select **Run command** at an empty shell prompt. The agent does not read terminal output

Select **Type request** or **Start mic**. Pause for about 1.2 seconds between requests. You can switch views while recording. The microphone stops after one hour. Start it again to continue. Collapse the sidebar with the arrow to keep recording while using the full viewer. Related speech can extend the last unedited note. The orchestrator can split longer feedback into topics without rewriting your words. Check **History** for model badges. Expand an entry to see the transcript and result. Start with a full test URL or open the correct page first. Try “Click Dashboard”, then “The totals should align on the right”. Simple requests such as “Hit Next” can use the current controls directly. The classifier or chat model separates observations from directions. More complex requests use the chat model with recent main chat, environment references from instructions and recent directions. Navigation can use current control labels for up to six steps. **Save as note** skips model calls

Expand a note to edit or delete it. Select **Exit** to finish. **Exit without saving** discards the session. **Exit to draft** appends notes to the composer without sending or repeating the feedback heading. **End and send notes** sends a single implementation request without sending an existing chat draft. Each exit clears history and unfinished requests. Review the notes before you exit

## Sign in to a CLI

Anyone with agent access can select **+ → VM terminal** in chat on a running VM. Administrators can also open **Settings → Agents → Virtual machine → Terminal**. The shell runs as `agent` in the workspace with passwordless sudo. For Google Cloud, run `gcloud auth login --no-launch-browser`, open the link in a new tab, then paste the verification code into the terminal and press Enter

Select **Minimize** in chat to copy another command, then **Restore terminal** to continue in the same shell. A minimized shell blocks VM maintenance. Use Up and Down to recall commands from this shell. Select **Close** to end the shell and clear its in-memory history. Terminal output does not enter the conversation. CLI credentials stay in the VM and are available to anyone who can prompt the agent

For Apple Messages, [connect an agent to BubbleTerm](docs/bubbleterm.md) through a restricted SSH command instead of giving the VM a Mac login

## Connect GitHub CLI

Open **Settings → Agents → Workspace → GitHub App**. Create one private App per agent. No primary repository or personal CLI login is required. Choose **Git only** for contents read/write or **Development** for issues, pull requests, Actions, workflows, checks, secrets and environments. Development uses all approved permissions. Leave optional administration off unless the agent needs it, as it can allow repository deletion

Follow **Install on GitHub**, choose **Only select repositories** and grant only the repositories this VM should access. Use one installation. Select **Refresh** after changing access. For an existing single-repository App, Refresh adopts the full GitHub selection. Archiving a checkout does not revoke access

The runner renews credentials for HTTPS Git and `gh`. VM administrators can access the App key. For existing SSH checkouts, switch the remote to HTTPS and verify access before retiring the deploy key. Remove personal CLI credentials separately

**Disconnect** removes local app credentials and attempts to revoke the token. Uninstall the app on GitHub only if no other agent needs it. A duplicate VM inherits the same app, SSH keys, CLI sessions and environment variables. For older guests, run `sudo bash images/base/install-gh.sh` from the installed application inside the VM

## Connect a model

For VM agents, use **Settings → Providers** on a trusted HTTPS connection. Add a named connection, select agents, set optional limits and save. In the agent's **Models** tab, select the shared connection and save your model choices. Exa uses the search key for native search and fetch. Add a separate **Billing: Read** key to the Exa connection for the team balance and USD limits. The broker does not set shell environment variables

Devices under the same user share provider management and personal **Usage**, not device grants. Set your display name under **Settings → Users → Edit name**. New chat messages show the user’s display name. Use **Usage → Edit** to reorder your cards across linked devices. To join devices that are already paired as separate users, use **Settings → Users → Link a device to your user**. Create the code on the device with your connections. Enter it on the second device within five minutes. Both must have the same role and either use the same sign-in email or both use private pairing. Keep a paired device with access to all agents on the connection. Losing the last device can require new connections

Anyone with VM access can use granted connections. The VM does not receive the upstream keys. The web service, broker and host operators are trusted. Use subscriptions only as their terms permit. See [backup recovery](docs/installation-backups.md) for the separate broker key

Usage shows activity since midnight in the browser’s time zone. Daily limits default to unlimited and reset at 00:00 UTC, independent of the browser. OpenRouter, Vercel AI Gateway and Exa use reported or estimated USD per connection and optionally per agent. Requests run in parallel. When recorded spend reaches the daily limit, the broker blocks new requests and cancels other active requests in that scope. Providers can still charge for work already dispatched, so concurrent calls can exceed the limit. Unknown costs block subsequent limited requests for that period. Codex and OpenCode Go use sampled percentage-point increases in one account-wide window, including outside activity. Sampling can miss usage across resets and can lag. Keep provider-side caps. After a limit stops work, raise it or wait for reset, then send a follow-up to continue

Members can use **Settings → Models** for their assigned agents. Select the orchestrator and subagent models and Thinking levels, then save. Subagents can inherit the model and Thinking independently. **Provider default** sends no explicit Thinking level. VM agents need a saved model before you can send a message. Changes apply on the next turn. Changing the model keeps the conversation and can send its history to the new provider

If an existing agent has no available model, grant it a shared connection and save new model choices before you send a message. Updates do not remove old credentials from VM disks or backups. Revoke old credentials with the provider if you no longer use them

Copyright © 2026 Jonah Jacobsen. Released under the [MIT License](LICENSE)
