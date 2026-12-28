# Proxmox VE worker

Run one Cloud Agents worker and register one unique host ID per Proxmox VE node. The worker runs on the node under local administrator privileges and uses `qm` and `pvesh`. It does not install a public listener or use an API token. Keep Proxmox SSH, its web UI, and its API on the private management network. Do not give the Cloud Agents web service Proxmox credentials or access to the node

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

Use the private subnet that DHCP assigns to `net0`. Port `4311` must be free on the node. Verify the host in **Settings → System** before creating an agent. The worker keeps source, VM ownership records, and unique guest SSH identities in `/var/lib/cloud-agents-proxmox`. It pins each guest host key through the guest agent and forwards only that guest's `/runner/<id>` WebSocket. Guest SSH does not grant access to the worker's keys or the Proxmox management listener

## Maintain and back up

In `~/.config/cloud-agents/deploy.json` on the operator workstation, map each Proxmox host ID to an existing private SSH destination with node administrator access. Keep Lima entries in `hosts`. Use `proxmoxHosts` for Proxmox:

```json
{ "web": "web-server", "hosts": { "build-mac": "mac-worker" }, "proxmoxHosts": { "compute-1": "pve-worker" } }
```

Run `mise run update` or `mise run upgrade` from the Linux operator checkout. The commands stage committed code on the node and maintain running idle guests. A managed start updates an older stopped guest before opening its runner link. Use Proxmox tools for node OS and Node updates. Stop the VM before resize or delete. Disks can grow but cannot shrink

Android, duplicate, and Cloud Agents tar backup and restore are unavailable on Proxmox. Cloud Agents full backups are unavailable when the installation manages any Proxmox VM. Use Proxmox Backup Server or `vzdump` for these VMs. Keep a separate protected backup of the worker's registration and SSH state and of the web service's state. Native restore back to the same registration requires the original node, VMID, name, ownership description, and guest SSH identity. Do not boot both copies of a restored VM with the same Cloud Agents identity. Restore the matching worker record with the guest. If the disk is older than the worker record, set the record’s `revision` to `"unknown"` with the worker and VM stopped. Start the worker, then use Cloud Agents to start and update the guest. Reassignment and migration between nodes are not supported

If creation fails, check `journalctl -u cloud-agents-proxmox.service` and the node task log. A partial clone is not destroyed automatically. Compare its VMID, exact name and ownership description with its `vms/<id>/vm.json` record before removing it through Proxmox. Do not reuse the reserved Cloud Agents ID. If the guest SSH host key changes, the worker does not trust the new key automatically. Restore the original guest identity or replace the agent
