# Cloud Agents overview

Cloud Agents is a self-hosted web app for Pi agents. Select an agent from the sidebar on a computer or the **Agents** menu on a phone. Each managed agent has its own Linux virtual machine (VM) and a shared [main conversation](conversations.md). Authorized people see the same prompts, tool activity and replies. The agent runs in the VM, so closing the web page does not stop it

## Settings and VM lifecycle

- Open **Settings** from the sidebar, or **+ → Agent settings** in chat for the current agent. Administrators use **Settings → Agents** to select an agent or choose **New agent**. Enter a name, select a host and use **Advanced** if you need a different CPU, RAM or disk size. Select **Create**, then save a [model](providers.md) before sending a prompt
- In **Agent settings → Virtual machine**, administrators can **Start**, **Stop** or **Restart** the VM. These actions keep its disk and chat. Wait for active work to finish and close open or minimized terminals and viewers before maintenance. Stop the VM before **Resize**, **Duplicate** or **Delete**. You cannot reduce the disk size
- On Lima or Linux KVM, **Duplicate** copies the disk on the same host and leaves the original stopped. The copy starts a new chat with no member grants, but still contains stored history, files, credentials and signed-in sessions. Create a new VM instead for a different trust boundary. **Delete** requires the agent name and permanently removes the VM and its data without a backup. Revoke external credentials separately
- Administrators use **Agent settings → General** for the name, instructions and **Effective instructions** preview. A rename can change the chat address but keeps history and access. The instruction order is System, Global, then Agent. Use **Settings → Global instructions** for all agents. Members use **Settings → Agent instructions** and **Settings → Models** for their assigned agents. Saved instructions apply on the next turn
- Administrators use **Settings → Resources** to check CPU, RAM and disk use, and **Settings → System** to check revisions and status. See [Workspace](workspace.md), [Tools](tools.md), [Apps](apps.md) and [Android](android.md) for agent features

## Users, devices and access

Pairing authorizes one browser profile at one site address, not the entire physical device. Administrators have access to every agent. Members have access only to the agents granted to that browser

- Administrators use **Settings → Users → Invite a new device**. Choose **Private**, or **Public** if configured. Select the member's agents, or select **Invite my own device** to keep your administrator profile. Keep the link private and open it in the browser to pair. For a public invite, sign in with the invited email. Each invite works once and expires after 10 minutes. Keep a trusted administrator browser paired for recovery
- In **Settings → Users**, use **Edit name** to change the name shown on new messages, or the pencil to rename a browser. Administrators can **Edit access** or **Revoke** a device. Clearing all agent grants leaves it paired. New member grants require a running Linux KVM VM with verified network isolation. This does not remove existing grants
- To join two paired browsers, use **Settings → Users → Link a device to your user**. Select **Create link code** on the browser whose profile you want to keep. Enter it on the other browser within five minutes and select **Link this device**. Both need the same role and either the same verified sign-in email or private pairing. They share provider management and personal usage, not device grants

Share an agent only with people you trust with the entire VM. Its users share history, files, tools and signed-in sessions. Anyone who can prompt the agent can use its tool permissions, which include passwordless `sudo` in a managed VM. Use managed features such as Android instead of requesting SSH access to a VM host or the web host. Network isolation limits where the VM can connect. It does not separate users of the same VM or remove the need to trust the installation operator

## Key bindings and voice

- In **Settings → Key bindings**, select **Edit** and press a shortcut, or use **Clear** or **Reset defaults**. Defaults: `Ctrl+Space` to record or stop, `Ctrl+Shift+Space` to send, `Alt+J` for the next agent and `Alt+K` for the previous agent. These settings apply only to this browser
- In **Settings → Voice**, an administrator downloads the English Parakeet model. Use **Detect microphones** to choose an input for this browser. Use HTTPS or localhost and allow microphone access. On iPhone, keep the page in the foreground and check the draft after an interruption
- In chat, select the microphone. **Stop recording** inserts the transcript at the cursor. **Send** during recording transcribes and sends the whole draft to the original chat. **Discard recording** does not send. At the limit (one hour or 64 MiB), transcription finishes without sending. Keep the page open until it finishes. The server transcribes in memory and does not save recordings

## Backups and recovery

- For Lima or Linux KVM, use **Agent settings → Virtual machine → Back up** for one copy or **Agent settings → Backups** to set a schedule. A running VM stops for the backup and starts again. A stopped VM stays stopped. VM backups include the disk and guest credentials, not installation-wide access or automation state
- In **Settings → Backups**, administrators manage archives, destinations and encryption. **Back up everything** and **Full backup schedule** include web state and all managed VMs. Full backups are unavailable when the installation manages a Proxmox VM. Ask the administrator for a native Proxmox backup plan
- Keep a protected copy separate from the installation. Keep any required recovery keys offline, separate from the archives. Use only trusted archives. In **Settings → Backups**, restore a VM backup only after its existing VM is stopped. The restored VM starts automatically and restore does not grant device access. An encrypted archive must be decrypted offline before restore
- Have the administrator recover a full backup on a separate installation away from production traffic. Do not run both copies of the same VM. Check history, files, credentials and grants, and review pending handoffs and automation jobs before reconnecting. A backup does not undo work already done in external systems
