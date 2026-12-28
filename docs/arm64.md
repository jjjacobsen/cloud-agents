# ARM64 development VM

Use Lima 2.3 or later on Apple silicon. [Set up the Linux web host](../README.md#set-up-the-web-host) first. Keep its runner port on loopback. Anyone who can submit prompts can execute commands as `agent` in the VM, including commands with network access

## Register a Mac host

Sign in to macOS as the non-root Lima owner. Use Lima's default `~/.lima` directory and install `limactl` where the login service can find it, such as `/opt/homebrew/bin`. Make Node 24 available on `PATH` or through mise in the Git checkout. Setup saves the Node executable path so the login service does not need shell startup files. The Mac and guest need network access to download the VM image and guest dependencies

From the Mac, configure SSH to the web host with a trusted host key and an identity that works without prompts after login. Stop any manual Cloud Agents forwards on the Mac. From the root of a trusted Git checkout, run `bash ops/enable-mac.sh WEB_HOST --host HOST_ID`:

- `WEB_HOST` is the Mac's SSH destination on Linux: an SSH alias or `user@host`, not a browser URL
- `HOST_ID` is the Mac's label in Cloud Agents, not an SSH destination. Use a unique ID of up to 32 characters: lowercase letters, digits, and single hyphens between them

Example: `ops@web.example.test` is the web SSH destination and `build-mac` is the Mac's label:

```sh
ssh -S none -o BatchMode=yes ops@web.example.test true
bash ops/enable-mac.sh ops@web.example.test --host build-mac
```

The Mac opens SSH to the web host and forwards Mac loopback port 4311 to web loopback port 4310. The Mac also opens SSH to each Lima guest to connect the guest's private socket to a local relay. The relay only upgrades WebSockets for that VM's runner ID. It does not forward host registration or web requests. The web host does not SSH to the Mac or guests. For browser access, use a [separate SSH tunnel or private HTTPS proxy](../README.md#pair-a-browser)

The script stages the runner and VM template on the Mac and starts the provisioning worker. Use [the operator commands](../README.md#maintain-an-installation) to refresh the template and maintain guests. Rerun registration to change the saved Node path. Append existing VM names if they also need supervised tunnels

From an admin browser, open **Settings → Agents → New agent**, enter a name, and select the online host (`build-mac` in the example). Each request creates a new VM with its own persistent disk. Configure the model and optional Git workspace after it connects. Failed instances remain on the Mac for inspection with `limactl list`

## Guest tools

Each VM includes mise, Node, Git, SSH, GitHub CLI, Cloudflare `cf`, Vercel, Supabase, Google Workspace `gws`, Google Cloud, Clerk, Resend, Turso, yt-dlp, FFmpeg, Obsidian Headless (`ob`) and headless Chromium with `agent-browser`. Provisioning installs the tools without personal credentials. See [CLI versions](../images/base/install-tools.sh) and [browser setup](../images/base/install-browser.sh)

Obsidian is not connected by default. To use [Obsidian Sync](https://obsidian.md/help/sync/headless), configure `ob` as the VM's `agent` user. Only connect vaults that all users of this agent may access

The browser profile persists in the VM. All users and workers with access to the agent can use its signed-in sessions. Backups include those sessions. Use one browser worker at a time

Provisioning and [upgrade](../README.md#maintain-an-installation) install fallback fonts for Chromium. A normal update does not install them. On an existing idle VM, save your browser work and run `agent-browser --session default close` as `agent` if the browser is open. Run the upgrade, then open the browser again to load the fonts. Closing the browser keeps its profile

## Manage a VM

Managed VMs grant `agent` passwordless sudo at creation and on each managed start, including after restore. **Everyone who can prompt the agent can access its credentials and modify its services.** For a running VM from an earlier installation, run `bash ~/.local/share/cloud-agents/host/current/ops/allow-sudo.sh VM` as the Mac owner while the agent is idle to refresh the tunnel and enable sudo without rebooting

In **Settings → Agents → New agent → Advanced**, set CPUs, memory and disk. The defaults are 2 CPUs, 3 GiB of memory and 24 GiB of disk. The host reports logical CPUs, estimated available memory and free storage on the Lima volume. These are live estimates, not reservations

Under **Virtual machine**, stop an idle VM before selecting **Resize**. You can increase or decrease CPUs and RAM. Disk size can only increase. Start the VM to apply the changes. Stopping disables automatic startup until you start it again. If the runner is offline it can still be working. Check the VM before interrupting it

To copy an agent on the same host, stop it, select **Duplicate** and enter a new name. The original stays stopped. The copy starts with a new chat and no member grants. Its disk still contains the source's inactive conversation files, workspace, browser sessions, skills and credentials. Use it only within the same trust boundary. Some providers rotate sign-in tokens and can require a new sign-in on either VM

To delete a stopped VM, type the agent name. This removes the VM disk, conversation, workspace and local credentials without a backup. Revoke any external credentials separately

## Back up and restore

In **Settings → Agents → Virtual machine**, select **Back up**. A running idle VM stops for the backup and restarts afterward. A stopped VM stays stopped. Keep the host and web service online until the operation finishes

To schedule full backups, open **Settings → Agents**, select an agent and open **Backups**. Choose a weekday or an interval of 1 to 365 days, a time and a time zone. The web host waits for the VM and host to be free. Close minimized terminals and viewers so backups can start. Missed backups run once when possible. A failed backup retries once after an hour

By default the web host replaces only the previous rolling backup after it validates the new archive and the host reports success. Allow space for both files. **Keep all scheduled backups** saves each copy separately. Manual backups are always separate. Manage files in **Settings → Backups**

Each archive contains the VM disk and its credentials, Lima configuration and identity, agent name, instructions and model settings. The default destination is `~/.local/share/cloud-agents-client/backups`. Use **Settings → Backups** to set [other destinations or encryption](backup-storage.md). For web state and all managed guests, use an [installation backup](installation-backups.md)

To restore, put the trusted plaintext `.tar.gz` archive in a configured private backup directory on the web host. Decrypt an `.enc` archive offline first. Open **Settings → Backups**, select **Restore** and confirm the name. Restore only trusted files. The original Mac, host ID and Lima installation keys are required. Stop the VM first if it still exists. Restore replaces the stopped VM and starts it. It does not roll back global settings or device permissions. Grant members access again after restoring a deleted agent

## Manual creation

From the repository root on the VM host, create a fresh instance:

```sh
limactl start --tty=false --name=atlas images/base/lima.yaml
vm() { ssh -F "$HOME/.lima/atlas/ssh.config" lima-atlas "$@"; }
vm sudo mkdir -p /opt/cloud-agents
tar --exclude=node_modules -cf - apps/runner packages/protocol images/base | vm sudo tar --no-same-owner -xf - -C /opt/cloud-agents
vm sudo bash /opt/cloud-agents/images/base/provision.sh
```

The VM name sets the agent ID. Use lowercase letters, digits and single hyphens, up to 32 characters. To add a second agent, repeat these steps with a new name in place of `atlas`. Use the same web tunnel and a separate socket forward per VM. Do not clone a configured VM or share credentials

Provisioning enables the runner at boot. Select a model before sending messages. [Connect a model](../README.md#connect-a-model) in the browser. For manual setup instead, log in as the runner, not the Lima administrator or the tool user:

```sh
ssh -t -F ~/.lima/atlas/ssh.config lima-atlas 'cd /opt/cloud-agents/apps/runner && sudo -Hu cloud-runner node login.ts openai-codex gpt-6.3-astra'
```

If the runner is already active, run `vm sudo systemctl restart cloud-runner` after login.

For API keys use the [same configuration files](../README.md#connect-a-model) under `/home/cloud-runner`. Keep the runner home private. Tool commands run as `agent` in `/home/agent/workspace`, not as the runner

## Startup and recovery

For existing VMs, use Node 24 and run `bash ops/enable-mac.sh WEB_HOST VM [VM ...]` on the Mac to enable Lima autostart and the tunnels without registering a host. The provisioning worker enables the same autostart and tunnel for each VM it creates

- **Linux web host:** With lingering enabled by web setup, systemd starts the web client at boot without login and restarts it if it exits
- **Mac:** At graphical login, Lima starts registered VMs. LaunchAgents start the provisioning worker and SSH tunnels and restart those processes when they exit. FileVault still requires an unlock after a cold boot
- **Guest:** systemd starts the runner at guest boot and restarts it if it exits. An SSH outage does not restart the guest or runner. The runner reconnects when the tunnels return
- **VM failure:** [Lima autostart](https://lima-vm.io/docs/reference/limactl_autostart_enable/) retries if the Lima host agent exits unexpectedly. Cloud Agents does not check guest health or restart or replace a failed VM. If a VM stays offline, use `limactl list` on the Mac and inspect the instance. For a stopped VM, use `limactl start VM` to start it again

Check the web client with `systemctl --user status cloud-agents-client` on the web host and the runner with `vm systemctl status cloud-runner` from the Mac. On the Mac, use `launchctl print gui/$(id -u)/local.cloud-agents.web` for the web tunnel. Replace `web` with `host` for the worker or `link.atlas` for the `atlas` tunnel
