# Architecture

Proposed design. Start with one web client, one agent server per VM, and no central service shared across installations

```text
Phone or desktop ── HTTPS/WSS ──► Web client ◄── scoped runner link ── Agent VM A
                                     ▲       ◄── scoped runner link ── Agent VM B
                                     │
                              More browsers
```

The **web client** is a self-hosted web server and browser UI. It pairs devices and agents, routes live messages, and transcribes speech. The **agent server** runs Pi Durable, owns the conversation, and executes tools. If the web client restarts, agents keep working. If an agent goes offline, show its status and disable submission rather than accept work it cannot confirm

## What runs inside a VM

```text
VM host
└── Linux KVM, Lima or Proxmox VE
    └── Linux VM
        ├── cloud-runner.service (cloud-runner user)
        │   └── Node.js runner
        │       ├── Pi Durable and SQLite conversation
        │       ├── Inference through the credential broker
        │       └── WebSocket connection to the web client
        └── Pi execution daemon (agent user)
            └── Workspace, shell, Git and file tools
```

Code Mode runs JavaScript in QuickJS under the tool account. Main agents and temporary subagents share the tool account's permissions. Managed VMs grant passwordless sudo by default. Every agent user and subagent can access the entire VM, including runner credentials. Restarting the runner restarts the application and its tool daemon, not the VM. The runner reopens the conversation and loads the current model configuration. The runner uses Linux services on all supported VM hosts

## First milestone

Connect two browser windows to one local runner with a harmless sample tool. Bind to loopback only. No real credentials, VM automation, or changes to an existing Pi installation required for the first pass. Use a simulated model for the initial transport check

1. Submit from either window. Both show who sent the prompt, the queue, tool progress, and the same reply
2. Disconnect one window during a turn. Reconnect and recover the current view without duplicate messages
3. Restart the web server, then the runner. Confirm that the conversation survives, queued work resumes, and a retried prompt runs once
4. Force compaction during a long task. Confirm that work continues without another prompt and older messages remain available

Repeat with a real model and an interrupted tool before adding privileged tools. These checks establish what the runtime can recover before we build updates around it

## Monorepo

Create directories as needed. Start with TypeScript and Node.js for the two services. Use mise to pin tools and define tasks

```text
apps/client/        Browser UI, web server, access checks, voice input
apps/runner/        Agent server and Pi Durable integration
packages/protocol/  Versioned messages shared by both services
images/base/        Linux VM build for arm64, then amd64
ops/                Host provisioning and maintenance
```

Keep Pi types and storage formats inside the runner. The protocol needs agent status, subscriptions, snapshots, incremental updates, history pages, prompt submission, and acknowledgments. The web host schedules prompts. The VM owns execution, turn controls and usage

## One agent, one main conversation

- One runner owns one writable SQLite store on a persistent volume. All authorized devices share the main conversation and its manual and automation threads. Manual threads start on the first accepted prompt. No reset or private session controls. For a different audience or task history, create another agent
- The runner orders submissions and acknowledges them after durable acceptance. Reuse the same request ID on retry. Queue prompts received during a turn as follow-ups. Keep the sender’s display name with each prompt
- Use [Pi Durable](https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/README.md) on the server only. Subscribe with `watch()`, send an initial view, then changes. On reconnect, refresh the view and fetch missing transcript pages. Do not assume every transient progress event can be replayed
- Use automatic background compaction. It summarizes older context without deleting history. Keep durable instructions and domain knowledge outside summaries. Show compaction failures rather than leaving a stalled agent marked as running
- Reopen the store and call `resume()` after restart. Only mark tools safe to replay if repeating them is safe. If an external action such as sending mail was interrupted, check its outcome before trying again. A durable prompt does not guarantee exactly one external action
- Recurring, one-time and webhook prompts use the main conversation by default. For fresh context, the runner creates an ownerless Durable conversation per job ID and stores its mapping with the queue entry. The main timeline card has no model content. Follow-ups use the same thread. All conversations share one execution queue. The web host keeps pending work until the runner acknowledges durable acceptance. The runner admits one queued prompt at a time so cancellation does not withdraw later prompts. Pi Durable stores the active target and usage baseline, including subagent usage, independently of chat compaction
- Future option: let a device mute individual automations without changing the shared notification rule or other devices
- A future terminal client can use the same runner API through an authenticated connection. Never open a second writer. Anyone with agent access can open the VM terminal. Removing access closes their active terminals for that agent. Each terminal uses a separate WebSocket and a temporary Pi Env shell as `agent`. Its input and output never enter the shared chat. Closing the socket ends the shell. A separate shell in the same VM is not a privacy boundary

Agent access includes viewing and control of the browser and attached Android emulator. Both start in watch mode. Removing access closes the viewer. The runner bridges the default headless browser's local stream and limited input events. The host verifies the assigned Android emulator before each frame, tap or swipe. Manual gestures require Take control. The web server routes frames only to the initiating socket and waits for acknowledgment before requesting more. A new viewer replaces the old one

## Access without accounts

Networking determines which devices can reach the host. HTTPS authenticates the host and encrypts traffic. Pairing authorizes a browser profile, not the whole physical device. The [web client](../README.md#pair-a-browser) stores credential hashes and grants in its own SQLite database. The private HTTPS proxy uses browser port 4312, not the privileged management and runner port 4310. Both listen on web host loopback

[Proxmox VE](proxmox.md) uses a separate privileged worker per node, a local AMD64 template and a per-VM SSH identity. The worker verifies ownership before VM operations. It uses the same scoped runner link as Lima. Proxmox backups stay outside the client

[Linux KVM](linux-kvm.md) uses a privileged worker and native QEMU guests on ARM64 or x86-64. QEMU runs under a dedicated unprivileged account. User-mode NAT and host egress filtering limit guest routes without a shared bridge. The worker checks the installed policy and QEMU process, and uses a pinned per-VM SSH identity before opening the runner link. This is not a guarantee of total isolation. The default Lima configuration does not block all LAN or VPN destinations

The VM host forwards only scoped runner and broker WebSocket upgrades through each guest's socket. KVM on the web host uses port 4310 directly. Lima, remote KVM and Proxmox use a [required forwarding-only SSH tunnel](../README.md#set-up-the-remote-host-tunnel) from host loopback port 4311 to web loopback port 4310. The dedicated tunnel key gives access to that privileged endpoint, not a shell. Keep operator deployment SSH separate. Never give agent guests SSH access to either host

The host controller and its staged template stay outside the guest VMs. Only an administrator can request creation, and the worker accepts a generated VM ID and resource sizes, not shell commands, paths or an image URL. An administrator can delete only a stopped VM after confirming its name. The web host retires the ID after success. The web process does not need VM host SSH keys. Ownership is tied to host ID and type. There is no automatic migration or failover

Each installation has its own trust records. No central login, organization directory, or private network required. Before internet access:

1. Bootstrap the owner from the web server console with a short-lived, single-use code. Managed runners connect through their own scoped links. No public VM port is required
2. Pair a browser by QR code or link. Exchange the invitation for a revocable device credential. Grant access to specific agents, not the whole installation. New member grants require fresh inventory showing a running Linux KVM VM with verified isolation. The client checks at invitation, pairing and access additions. Existing member grants and administrator access do not change. Revocation closes active subscriptions too
3. Check grants on every history request, subscription, and command. Keep model provider and Exa credentials on the web host. Members can change model choices for granted agents. Do not return stored secrets through the settings API. Shell environment variables and other tool credentials stay in the VM, where VM root can read them. Treat prompts, replies, tool output, and audio as sensitive. Keep them out of application logs

For GitHub CLI, the admin browser returns a one-time app registration code through the web client. The runner exchanges it with GitHub and keeps the app key private. GitHub CLI and HTTPS Git use a short-lived installation token for the repositories selected on GitHub. Use a separate private app per agent, even without a primary repository. SSH clones use the default agent key or a dedicated deploy key. VM administrators can also read the app key. The VM does not need an inbound webhook or a public callback address

**Sharing an agent shares its history and the authority of its tools.** A VM separates agents, not people using the same agent. Give a shared agent only the permissions every participant should have

The web server can see content and, if compromised, could impersonate a device under this design. Use a separate installation for sensitive agents until the runner can independently verify device authorization. Do not give the public web process host administration keys. Keep VM management on a separate operator path

Agent apps run in an opaque sandbox. The authenticated shell loads HTML, CSS and JSON as data, not executable content on the Cloud Agents origin. It resolves app links within the selected registration. Only the shell plays MP4 video because the sandbox cannot use the site's pairing cookie. The web host checks device and agent access around each 512 KiB read and stops on disconnect. The runner sends only GET requests to registered VM loopback ports, without browser credentials or redirects

### Optional public access

[Cloudflare Access](cloudflare.md) adds a separate loopback browser listener on port 4313. It checks the configured hostname and verifies the signed application token before serving HTTP or upgrading WebSockets. Public invitations and device credentials require the same verified email. Private credentials have no email and cannot cross to the public listener. An administrator can explicitly invite a browser under the same user. The invitation binds the issuing device, user, and target sign-in scope. Each browser keeps a separate credential. Both paths support administrators and members. Public sockets disconnect at token expiry

Private proxies and webhooks continue to work. The public hostname requires Access on all paths, including webhooks. Do not bypass Access for automated senders

## Interaction and tools

- Show agents and their states in a sidebar: offline, idle, running, waiting for input, or finished. Open directly into the conversation. Render recent messages first and load older history on demand. Measure streaming and scrolling on mobile before considering WebAssembly
- Make voice input part of the first usable release. Transcribe clips on the web server during recording. Stop inserts the final draft. Send during recording also submits it. Do not post partial transcripts or retain recordings. Measure transcription latency on low-power ARM hardware before selecting the model
- Start with one minimal ARM64 Linux image on Apple silicon. Build AMD64 from the same recipe. Use mise for Pi, runtimes, and supported CLI tools. Install OS dependencies in the image. Provision credentials, MCP connections, and tool access separately per VM
- Keep local Pi independent. Do not import a personal configuration repo as a submodule. Port the subagent behavior through a small runner tool: delegate independent work in parallel by default, start with fresh context, return a concise result, and propagate cancellation. Subagents share the VM, not the parent context. Extract shared code only after both integrations need it
- Run the browser inside the VM. An administrator can attach a dedicated [Android emulator](android.md) on the Mac to one VM through a restricted proxy. Keep iOS Simulator separate. The web host binds a handoff to a manual turn, recipient and paired device. Check both agent grants at submission, enqueue and delivery. Allow up to five request and reply pairs. Each turn can send only once to its assigned peer. The fifth reply ends the exchange. Retry pending messages with a stable request ID until the receiving runner acknowledges them

## Configuration and updates

Keep the replaceable OS and tools separate from the persistent workspace, conversation store, identity, credentials, and agent configuration. The web client combines the installed system instructions with global and agent instructions from its private settings database. Each runner caches its own configuration. Active work keeps the instructions and tools it started with. The runner adds turn and VM context. The system prompt indexes [built-in help](agent/overview.md) installed under `/opt/cloud-agents/docs/agent/` with the runner. Agents read individual guides on demand. Keep installation-specific procedures in skills or private instructions. Change model selection between turns without rebuilding the VM

The web host runs a separate credential broker on a private Unix socket. Each worker signs broker WebSocket upgrades for its own VM path. The web client verifies the registered host key and forwards the stream. The broker checks the owner’s current agent access and connection grants before inference. Pi Durable retains conversation state, tools, subagents and compaction in the VM. The broker uses native Pi provider adapters and keeps encrypted credentials in SQLite. The web service and broker share an OS account and trust boundary

A lost stream can resume from its last acknowledged event for up to 60 seconds, subject to a 64 MiB replay buffer per agent. The runner does not resend an uncertain inference request. A broker restart loses in-flight streams. Check for active work before maintenance

The [operator commands](../README.md#maintain-an-installation) deploy committed source from a trusted checkout. Each worker retains its own VM administration keys. The web service exposes maintenance only through its private local socket. It uses each host connection to update or upgrade up to three different VMs at a time. Other VM operations remain exclusive per host. Only upgrade reboots a guest when required and checks for a new boot ID. The same busy checks protect manual and automated work

The web app and hosts report their Git revision. The host records each guest revision after provisioning or refresh. A stopped guest with an older or unknown revision receives the installed runner before its tunnel starts. No release service or coordinated rollback is required. Optional [installation backups](installation-backups.md) combine web snapshots and managed Lima and KVM disks for recovery without production traffic

## Build order

1. Prove the shared conversation and recovery checks locally
2. Run one ARM64 VM with persistent data. Add device grants and agent pairing before remote access
3. Add mobile voice input, subagents, shared instructions, and model selection. Verify isolation with a second VM
4. Exercise maintenance across both VMs. Add AMD64 builds and specialized workers as needed
