# Full backups

In **Settings → Backups**, select **Back up everything** and confirm. This requests one new archive. Use **Full backup schedule** for a weekday or an interval of 1 to 365 days, a time and an IANA time zone. A recurring backup can replace one rolling archive or keep a separate archive for each run. Plaintext names are `installation-rolling.tar` and `installation-<uuid>.tar`. Manual backups always have a unique name. No other archive is replaced or pruned. The Backups page lists published files, not staging files

Full backups cover managed Lima and Linux KVM VMs. They are unavailable when the installation manages Proxmox VMs. Use [native Proxmox backups](proxmox.md#maintain-and-back-up) instead

Close terminals and viewers. A backup waits for active work, pending managed-agent deliveries, provisioning and maintenance. All known managed VMs must be available on their registered hosts. A running guest must have an idle runner. Up to two hosts can back up guests at the same time, one guest per host. Each running guest stops and restarts. Each stopped guest stays stopped. If a guest backup fails, the web host does not start more guest backups. It waits for guest backups already in progress before it ends the full backup. New web-dispatched work and VM management wait until the installation backup ends. Do not manually change VMs or run host maintenance out of band during a backup. If a host disconnects, check the guest state before retrying. A failed scheduled backup retries once after an hour. A queued manual request does not survive a web restart

## Contents and storage

- `manifest.json`: Format version, web revision, capture start time, and each VM's ID, original host ID, host type (`lima` or `kvm`), architecture, prior power state and archive path. Older manifests omit host type and contain only Lima VMs
- `web/*.sqlite`: Native SQLite snapshots of settings, device access, automations, handoffs, notifications and the broker. `broker.sqlite` contains encrypted credentials. The broker key is never in the archive. A database not yet created is absent. Each database is consistent on its own. The databases and VM disks are not one atomic snapshot. The web snapshots come first, then the VM disks. Web metadata can change independently of the guest backups
- `web/config/`: A copy of the generated web client and broker user service units and `deploy.json`, when these files exist on the web host. Treat them as reference on recovery. An operator's `deploy.json` on another machine is not here
- `vms/*.tar.gz`: Validated VM disk archives with guest credentials, workspaces and history. Lima includes VM configuration and identity. KVM contains `agent.json`, `kvm.json` and a standalone qcow2 `disk`. It excludes the worker's SSH keys, seed, base image and network setup
- Standalone runners, host-wide configuration and SSH keys, Android state, external mounts and disks, other web host configuration, proxy settings, voice models, deployed code, and previous backups are not included

The web service publishes to all selected [backup destinations](backup-storage.md). The default is `~/.local/share/cloud-agents-client/backups`. Keep a separate copy of the archive, any required recovery secret and each Mac's Lima user key pair. Keep the original `~/.config/cloud-agents/broker.key` in secure storage separate from the archive. For KVM, keep a private record of each host ID and architecture so you can register a replacement. The web databases can contain webhook secrets, push credentials and device credential hashes. VM disks can contain API tokens, browser sessions and signing or SSH keys. Do not expose an archive or its contents through a web endpoint or shared directory

The web host needs private free space under `~/.local/state/cloud-agents-client` for the collected VM files and the assembled tar, plus space for publication. Staging files are plaintext. Use encrypted disks when needed. A hard stop can leave an `installation-backup-*` directory in that state directory. Stop the web service and confirm the backup is not running before removing **only** those temporary directories, not the published files

<a id="recover-onto-a-clean-web-host-and-mac"></a>

## Recover onto a clean installation

Use a trusted copy of the archive and the trusted release shown in `manifest.json`, or a compatible newer release. Do not restore an untrusted archive or restore over a running installation. Disconnect the old web host and worker tunnels before connecting the replacement. Never run the old and restored copy of a guest at the same time. A backup does not undo external actions such as prior messages, pushes or scheduled calls

### 1. Extract and inspect

On the replacement Linux host, set `TAR` to the absolute path of the trusted plaintext installation archive. If the copy is encrypted, [decrypt it offline](backup-storage.md#encryption) first. Run these commands as the new web service user. Set `RECOVERY_ROOT` to a private directory on an encrypted volume, writable only by that user. Review the member list before extracting the archive. It contains only `manifest.json`, `web/` and `vms/` as described above. Stop if there are unexpected entries, links, absolute paths or parent paths

```bash
tar -tvf "$TAR"
```

After you verify the list:

```bash
umask 077
recovery=$(mktemp -d "$RECOVERY_ROOT/cloud-agents-recovery.XXXXXXXX")
tar --no-same-owner --no-same-permissions -xf "$TAR" -C "$recovery"
```

Keep the `recovery` path for later steps. Verify the manifest format version is `1`, all listed VM files are present and the replacement hosts have enough CPU, RAM and disk space. Keep these files private. Do not expose them to the restore UI of the source installation

### 2. Prepare and restore the Linux web service offline

Recovery requires network access for setup and the first managed VM update unless you have already cached the required tools and dependencies. Offline here means disconnected from production traffic

[Set up a new service](../README.md#set-up-the-web-host) from the trusted checkout. Do not pair devices or connect guests yet. Stop the services and keep the proxy and webhook ingress disconnected. As the service user, move only the **new, empty installation's** state aside. Stop if this account already has data to keep. Omit the broker unit from the commands if the selected release does not have one. The commands below leave old device credentials and notifications offline. If you want to preserve device access and notifications, add `auth notifications` to the database list before you run the commands

```bash
set -e
umask 077
systemctl --user stop cloud-agents-client.service cloud-agents-broker.service
state="$HOME/.local/state/cloud-agents-client"
previous=$(mktemp -d "$HOME/.local/state/cloud-agents-initial.XXXXXXXX")
mv -- "$state" "$previous/state"
mkdir -m 700 -- "$state"
for db in settings automations handoffs; do
  if [ -f "$recovery/web/$db.sqlite" ]; then
    install -m 600 -- "$recovery/web/$db.sqlite" "$state/$db.sqlite"
  fi
done
```

To restore broker connections, include `auth` in the database list above. Without the matching device identities the old connections have no accessible owner. Restore both the broker snapshot and its separately held original key before you start either service. Set `BROKER_KEY` to the absolute path of the original key in secure storage. Run these commands only if you have the original key and `broker.sqlite` is in the archive:

```bash
mkdir -p -m 700 -- "$HOME/.config/cloud-agents"
install -m 600 -- "$BROKER_KEY" "$HOME/.config/cloud-agents/broker.key"
install -m 600 -- "$recovery/web/broker.sqlite" "$state/broker.sqlite"
```

If the original key is lost, do not restore `broker.sqlite`. Reconnect the providers and set the grants and limits again. After the runners connect, select the new connections before submitting work

For new device pairing, use the [bootstrap command](../README.md#pair-a-browser) after you start the service. If you restore the old access database, browser cookies generally work only at the same origin. Devices or invitations revoked after the snapshot can have access again. Inspect grants and revoke old access before you expose the replacement. If no restored administrator has a usable cookie, stop the service and move the restored `auth.sqlite` and any `auth.sqlite-wal` and `auth.sqlite-shm` files aside before you use new device pairing. Re-enable notifications on devices as needed

Keep automations and backup schedules off until you verify the replacement. Check the restored databases and save the enabled automation and schedule IDs in a private note before you disable them. The commands below change only the new copies, not the archive. Before re-enabling any automation, inspect its pending jobs in `automation_jobs` in the restored `automations.sqlite`. A queued job can repeat work already done on the source after the snapshot. Keep that automation disabled until you reconcile its jobs. Pending handoffs can still resume when their target reconnects. Inspect `routes` for rows with `message IS NOT NULL` in the original `handoffs.sqlite` before you connect guests. If in doubt, leave `handoffs` out of the copy loop and keep the snapshot offline. Existing webhooks can still use their saved secrets. Do not reconnect senders until you have checked delivery history and rotated any compromised secret

```bash
mise exec -- node --input-type=module -e '
  import { existsSync } from "node:fs";
  import { join } from "node:path";
  import { DatabaseSync } from "node:sqlite";
  const state = process.argv[1];
  for (const name of ["settings", "auth", "automations", "handoffs", "notifications", "broker"]) {
    const path = join(state, name + ".sqlite");
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path);
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error(name + " failed integrity check");
    if (name === "automations") db.exec("UPDATE automations SET enabled = 0");
    if (name === "settings") db.prepare("UPDATE backup_schedules SET due = NULL, active = 0, attempts = 0, retry = 0, config = json_set(config, ?, json(?))").run("$.enabled", "false");
    db.close();
  }
' -- "$state"
```

If a replacement Mac uses a different host ID, remap it now. Skip this for KVM. The KVM restore check requires the original host ID in the archive. Keep every VM ID unchanged. For each one-to-one host rename, set `OLD_HOST` and `NEW_HOST` to the IDs from the manifest and the new registration. The destination ID must not be in use. Also update the operator's `deploy.json` and reconfigure the new web service, proxy and tunnels with the actual replacement paths and addresses. Do not install the saved systemd unit verbatim

```bash
mise exec -- node --input-type=module -e '
  import { DatabaseSync } from "node:sqlite";
  const [file, oldId, newId] = process.argv.slice(1);
  const slug = /^(?=.{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
  if (!slug.test(oldId) || !slug.test(newId) || oldId === newId) throw new Error("Invalid host rename");
  const db = new DatabaseSync(file);
  db.exec("BEGIN IMMEDIATE");
  for (const table of ["machines", "provisioning"]) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE host = ?`).get(newId)) throw new Error("Destination host ID is in use");
    db.prepare(`UPDATE ${table} SET host = ? WHERE host = ?`).run(newId, oldId);
  }
  db.exec("COMMIT");
  db.close();
' -- "$state/settings.sqlite" "$OLD_HOST" "$NEW_HOST"
```

### 3. Stage Lima guests, if any

Use Apple silicon with Apple Virtualization Framework, compatible macOS and Lima 2.3 or later, and the same Lima short account name as the source. Use ARM64 Linux `vz` guests from the manifest. Cross-architecture recovery, QEMU and external guest disks are not supported by this procedure. Keep the original Lima user SSH key and public key (`~/.lima/_config/user` and `user.pub`) in a separate secure backup. This key authenticates SSH, not disk decryption. It can grant access to unrelated guests in the same Lima home, so full backups exclude it. Do not overwrite another installation's keys. Set up a [new forwarding-only tunnel](../README.md#set-up-the-remote-host-tunnel) to the replacement web host. Do not copy the old Mac launch agents or SSH trust

On each Mac, use a trusted checkout and [register the host](arm64.md#register-a-mac-host), without adding VM arguments. Use the original host ID or its remapped ID. Keep the web service offline while you stage the guests. Transport each VM file privately to the assigned Mac. From the checkout, set `VM` to the manifest VM ID, `SOURCE_HOST` to its original host ID, and `VM_ARCHIVE` to the absolute path of that VM's `.tar.gz` file. Use the default `~/.lima`. Run one VM at a time. Stop on any conflict. No target directory or tunnel is overwritten

```bash
set -euo pipefail
umask 077
lima="$HOME/.lima"
target="$lima/$VM"
link="$HOME/Library/LaunchAgents/local.cloud-agents.link.$VM.plist"
[[ $VM =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#VM} -le 32 ]]
[[ ! -e $target && ! -L $target && ! -e $link && ! -L $link ]]
mkdir -p "$lima"
stage=$(mktemp -d "$lima/_cloud-agents-recovery-XXXXXXXX")
mise exec -- node --input-type=module -e '
  import { createReadStream } from "node:fs";
  import { pipeline } from "node:stream/promises";
  import { createGunzip } from "node:zlib";
  import { checkedTar } from "./packages/protocol/archive.ts";
  await pipeline(createReadStream(process.argv[1]), createGunzip(), checkedTar, process.stdout);
' -- "$VM_ARCHIVE" | COPYFILE_DISABLE=1 /usr/bin/tar -xSf - --no-same-owner --no-same-permissions -C "$stage"
mise exec -- node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const [file, id, host] = process.argv.slice(1);
  const metadata = JSON.parse(readFileSync(file, "utf8"));
  if (metadata.version !== 1 || metadata.id !== id || metadata.host !== host) throw new Error("Wrong VM archive");
' -- "$stage/agent.json" "$VM" "$SOURCE_HOST"
mv "$stage/agent.json" "$stage.metadata.json"
[[ ! -e $target && ! -L $target && ! -e $link && ! -L $link ]]
mv "$stage" "$target"
bash ops/enable-mac.sh --register-link "$VM"
limactl list "$VM"
```

The VM must be stopped. Keep the staged files for inspection on failure.

**If the Lima key is lost:** Before connecting to the client, test one isolated, disposable copy with the source offline and guest networking restricted. [Lima 2.3 generates cloud-init data](https://github.com/lima-vm/lima/blob/v2.3.0/pkg/cidata/cidata.TEMPLATE.d/user-data) with the replacement public key. If Ubuntu still processes that data, starting the copy can restore login. Verify the guest SSH host key and run `limactl shell "$VM" -- id`. Stop the copy before continuing. This path has not been verified on replacement hardware. If login fails, use a Linux rescue VM to mount a working copy of the disk without formatting it. Recover files read-only or add only the new public key to the original Lima user’s `~/.ssh/authorized_keys` on the copy. A new key does not revoke the old one. Remove the old public key if compromised and verify access before reconnecting

Repeat for the remaining Lima VMs. Do not enable autostart or start them manually

### 4. Restore Linux KVM guests, if any

1. [Register a clean worker](linux-kvm.md#prepare-and-register) for each KVM host. Use its original host ID and CPU architecture. If the worker runs on the replacement web host, register with `local` and skip SSH. Otherwise, set up a [new forwarding-only tunnel](../README.md#set-up-the-remote-host-tunnel) before registration. Do not copy old worker files or edit archive metadata to change ownership
2. On the replacement web host, run `systemctl --user start cloud-agents-broker.service cloud-agents-client.service`. Keep all production ingress disconnected. Use a [private browser tunnel to port 4312](../README.md#pair-a-browser) and pair an administrator if needed. Check the workers in **Settings → Hosts**
3. As the web service user, copy only the `kvm` archives listed in the manifest to a private directory (mode `0700`). Add that directory in **Settings → Backups**. Restore the `.tar.gz` files one at a time. Verify the agent name and confirm each restore. The worker validates and installs the disk, makes new managed SSH and machine identities, and the client starts the VM. Stop each VM that was stopped in the manifest after restore and verification
4. Remove the staging directory from the backup destinations when finished. Keep the trusted archive offline

### 5. Verify and reconnect

[Trust each replacement worker relay](../README.md#trust-the-worker-relay) on the web host. Start the replacement broker and web services if they are not already running. Check the host IDs and guests in **Settings → System** over a [private browser tunnel to port 4312](../README.md#pair-a-browser). From **Settings → Agents → Virtual machine**, start each Lima VM that was running in the manifest. Leave the other Lima VMs stopped. Managed start refreshes the runner and scoped tunnel

Check conversation history, workspaces, grants, guest authentication, and KVM network policy before sharing. In **Settings → Backups**, mount and re-add external destinations to record their new directory identity. Verify the selection and keep the old recovery secrets. Back up the replacement before you enable recurring backups. Rotate secrets if the source or archive was exposed. Only then reconnect proxy access and senders, and enable the schedules and automations you want
