# Proxmox VE worker

Run one Cloud Agents worker and register one unique host ID per Proxmox VE node. The worker runs on the node under local administrator privileges and uses `qm` and `pvesh`. It does not install a public listener or use an API token. Keep Proxmox SSH, its web UI, and its API on the private management network. Do not give the Cloud Agents web service Proxmox credentials or access to the node

## Plan the network and VM layout

Start with one physical node. Run the [web client](../README.md#set-up-the-web-host) in its own Ubuntu VM beside the agent VMs. Use [private HTTPS](../README.md#pair-a-browser) by default. Optional [Cloudflare Tunnel and Access](cloudflare.md) exposes only the browser endpoint. Keep the Proxmox UI, API, SSH and runner listeners off both browser proxies

```text
Proxmox node A
├─ Ubuntu client VM
│  ├─ Private HTTPS proxy ◄── private browser (HTTPS/WSS)
│  ├─ Optional tunnel connector ◄── public browser via Cloudflare Access
│  └─ Loopback runner listener ◄── SSH tunnel from node worker
├─ Agent VM A ── own scoped relay ─┐
├─ Agent VM B ── own scoped relay ─┤
└─ Privileged node worker ◄────────┘
```

**Target default for each agent VM.** Cloud Agents does not install this network policy. Enforce it outside the guest with the [Proxmox VE firewall](https://pve.proxmox.com/pve-docs/chapter-pve-firewall.html), isolated network segments, or both. Guest users have sudo. Block same-bridge peer traffic and address spoofing. Cover IPv4 and IPv6, or block IPv6 outside the guest if unused

| Path | Target default |
| --- | --- |
| Agent → internet | Allow public egress for updates and tools. Use approved DNS resolvers. Allow only the network services needed for addressing and routing |
| Agent → own localhost and relay | Allow guest-local services and its own runner and broker WebSockets on the Unix socket forwarded by the worker. No direct access to the relay's host or client listener |
| Worker → agent | Allow SSH from the node for provisioning and the relay. Deny other unsolicited inbound connections, with no public forwarding |
| Agent → private destinations | Deny direct access to the host, management networks, client VM, peers, LAN, Tailscale and backup systems. Do not join agents to the management tailnet. Limit operator exceptions to the agent, destination and ports that need access |

Before use, test from a disposable guest as root: check DNS, public HTTPS and runner connectivity. Check that IPv4 and IPv6 connections to denied destinations fail, including connections to peers on the same bridge. Repeat on each node and after network policy changes

## Prepare the node and template

- Install Node 24 on the node with mise or on the administrator PATH. Use a trusted Cloud Agents checkout of the same commit as the web service. Setup uses committed `HEAD`
- Create a private DHCP network reachable from the node. Permit SSH from the node to guests on this network. Deny guest-initiated access to the Proxmox and Cloud Agents management networks. Do not forward a public port to a guest. Allow outbound access for Ubuntu and runner package installation
- Use a verified Ubuntu 24.04 **AMD64** cloud image. Install and enable `qemu-guest-agent` in the image before converting it to a template. The worker uses the guest agent before the first SSH connection. Leave OpenSSH with remote Unix socket forwarding, cloud-init, the default `ubuntu` cloud-init account with passwordless sudo, and cloud-init root partition and filesystem growth enabled
- Prepare the image offline if possible. If you boot it to install the guest agent, remove temporary SSH keys, host keys, passwords, and other boot-time state. Run `sudo cloud-init clean --logs --machine-id`, shut it down, and clear any temporary keys from its Proxmox Cloud-Init settings before converting it to a template. Do not put credentials or a Cloud Agents runner in the template

For example, with template ID `9000`, storage `local-lvm` and private bridge `vmbr1`, use the node console:

```sh
qm create 9000 --ostype l26 --scsihw virtio-scsi-pci --net0 virtio,bridge=vmbr1 --agent enabled=1
qm disk import 9000 noble-server-cloudimg-amd64.img local-lvm
qm config 9000
```

Attach the imported `unused0` volume as `scsi0`. Use the exact volume ID from `qm config`. Add a Cloud-Init drive and set the boot order:

```sh
qm set 9000 --scsi0 local-lvm:vm-9000-disk-0 --ide2 local-lvm:cloudinit --boot order=scsi0
qm template 9000
```

The template must be local to the node, use one `scsi0` root disk and a `virtio` `net0`, and use the standard Proxmox NoCloud settings. Do not use custom cloud-init data, passthrough hardware, or extra disks. Each create makes a full clone onto the selected active storage with `images` content. The requested disk size must be at least the template disk size

## Enable the worker

Set up an outbound SSH alias on the node, such as `web-private`. Use a dedicated tunnel key and pin the web host SSH key. For this key, use `restrict,port-forwarding,permitopen="127.0.0.1:4310",command="/bin/false"` in `authorized_keys`. Configure the tunnel account to allow only local TCP forwarding and no Unix socket forwarding. The worker uses SSH with no remote session and binds `127.0.0.1:4311` on the node. The web service's runner listener stays on loopback at port `4310`. Do not put either listener behind a public proxy

On the private Proxmox console, from the trusted checkout, run:

```sh
bash ops/enable-proxmox.sh web-private --host compute-1 --template 9000 --subnet 10.20.30.0/24
systemctl status cloud-agents-proxmox.service
```

Use the private subnet that DHCP assigns to `net0`. Port `4311` must be free on the node. [Trust the worker relay](../README.md#trust-the-worker-relay) on the web host. Verify the host in **Settings → System** before creating an agent. The worker keeps source, VM ownership records, and unique guest SSH identities in `/var/lib/cloud-agents-proxmox`. It pins each guest host key through the guest agent and forwards only that guest's runner and broker WebSockets. Guest SSH does not grant access to the worker's keys or the Proxmox management listener

## Maintain and back up

In `~/.config/cloud-agents/deploy.json` on the operator workstation, map each Proxmox host ID to an existing private SSH destination with node administrator access. Keep Lima entries in `hosts`. Use `proxmoxHosts` for Proxmox:

```json
{ "web": "web-server", "hosts": { "build-mac": "mac-worker" }, "proxmoxHosts": { "compute-1": "pve-worker" } }
```

Run `mise run update` or `mise run upgrade` from the Linux operator checkout. The commands stage committed code on the node and maintain running idle guests. A managed start updates an older stopped guest before opening its runner link. Use Proxmox tools for node OS and Node updates. Stop the VM before resize or delete. Disks can grow but cannot shrink

Android, duplicate, and Cloud Agents tar backup and restore are unavailable on Proxmox. Cloud Agents full backups are unavailable when the installation manages any Proxmox VM. Use Proxmox Backup Server or `vzdump` for these VMs. Keep a separate protected backup of the worker's registration and SSH state and of the web service's state. Native restore back to the same registration requires the original node, VMID, name, ownership description, and guest SSH identity. Do not boot both copies of a restored VM with the same Cloud Agents identity. Restore the matching worker record with the guest. If the disk is older than the worker record, set the record’s `revision` to `"unknown"` with the worker and VM stopped. Start the worker, then use Cloud Agents to start and update the guest. Reassignment and migration between nodes are not supported

If creation fails, check `journalctl -u cloud-agents-proxmox.service` and the node task log. A partial clone is not destroyed automatically. Compare its VMID, exact name and ownership description with its `vms/<id>/vm.json` record before removing it through Proxmox. Do not reuse the reserved Cloud Agents ID. If the guest SSH host key changes, the worker does not trust the new key automatically. Restore the original guest identity or replace the agent

## Plan cluster growth and recovery

[Proxmox clustering](https://pve.proxmox.com/pve-docs/chapter-pvecm.html) gives shared, multi-master management. Any node can manage the cluster. CPU and RAM stay local: each VM runs on one node and must fit there

```text
Private management ──► any node UI/API
                         │
                  Corosync + shared config
                  ┌──────┼──────┐
                Node A  Node B  Node C
                Worker Worker Worker   (unique Cloud Agents host IDs)
```

| Stage | Plan |
| --- | --- |
| One node | Back up the client and agent VMs off-node with [Proxmox Backup Server or `vzdump` archives](https://pve.proxmox.com/pve-docs/chapter-vzdump.html). Back up worker state separately and test a restore |
| Two nodes | Add [scheduled local ZFS replication](https://pve.proxmox.com/pve-docs/chapter-pvesr.html) and a [QDevice](https://pve.proxmox.com/pve-docs/chapter-pvecm.html#_corosync_external_vote_support) with its voter on an independent system. The voter adds a quorum vote, not compute or storage. Replication is not a backup and can lose writes since the last successful sync |
| Three nodes | Use three voting nodes for reliable quorum. For [HA](https://pve.proxmox.com/pve-docs/chapter-ha-manager.html), plan redundant shared storage, matching networks and spare capacity on surviving nodes. Test watchdog fencing and recovery. HA restarts a VM on a surviving node after fencing, not from its live RAM |

**Cloud Agents failover is not automatic.** The client assigns each managed agent to a registered node. VM ownership records, guest SSH identities and the scoped relay belong to that node's worker. A Proxmox restart on another node does not move this state or reconnect the agent. Do not enable cross-node HA for managed agents until ownership and relay handoff are supported

[Pi Durable](https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/README.md#persist-and-resume) can resume from surviving SQLite state when the runner restarts. It cannot recover writes missing from a restored or replicated disk. Only tools marked safe to replay can rerun after interruption. Check external effects before retrying. A durable prompt does not guarantee exactly one external action

## Plan an ARM64 Lima to AMD64 move

Cloud Agents does not support this migration. A Lima disk or backup is not an AMD64 boot image or a Proxmox restore. Today you can create a fresh Proxmox agent and copy selected workspace files. It gets a new ID and does not inherit history, grants or queued work

For a future manual move that keeps the agent identity:

- Build a fresh AMD64 guest at the same runner revision. Reinstall tools and rebuild native dependencies. Do not copy the ARM64 OS, VM or worker configuration, SSH host keys or tunnel state. Keep the new Proxmox management identity separate. Lima mounts and the Mac Android emulator do not move with the agent
- Block new submissions and webhook traffic, let active turns finish, and stop the source VM and its tunnel. Take consistent, private copies of runner and web state with writes stopped. Keep the source offline for rollback. Do not disable automations to pause delivery: that can discard pending jobs
- Keep the stable agent ID. A future cutover must update the web host's VM ownership and the new worker's registration together. Keep web settings, device grants, automation jobs and handoff deliveries. Preserve `/home/cloud-runner/.local/state/cloud-agents/` as a unit: the ID-named SQLite stores hold history, threads and accepted work. Use consistent SQLite backups or include any journal and WAL files with an offline copy. Do not retire the old ID or edit live registrations to force a match
- Preserve required `/home/agent` data, including workspaces, skills and attachments. Review GitHub, MCP, SSH and other tool credentials before transfer. Keep ownership and private modes, and reauthorize credentials that cannot move. Copy credentials only within the same trust boundary, never into a template
- Verify history, queue state and file permissions on an isolated copy with no production access. Check that guests cannot reach management networks or other agents. Do not connect both copies or allow both to run jobs for the same agent. Check side effects before replaying work or rolling back after the destination has accepted work
