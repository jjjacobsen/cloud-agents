# Linux KVM worker

Use one worker per Debian or Ubuntu host. It runs native Ubuntu 24.04 guests on ARM64 or x86-64. KVM acceleration is required. There is no CPU emulation fallback, Android support, or automatic migration or failover between hosts or VM types

## Prepare and register

1. [Set up the web client](../README.md#set-up-the-web-host). Use a trusted checkout at the deployed commit. The installer uses committed `HEAD`, not working tree edits
2. Enable hardware virtualization and check that `/dev/kvm` and the `kvm` group exist. Install systemd, nftables, iproute2, `curl`, `git`, OpenSSH client tools, `qemu-utils`, and `genisoimage`. Install `qemu-system-x86` on x86-64 or `qemu-system-arm` and `qemu-efi-aarch64` on ARM64. QEMU needs user-mode networking (libslirp). No libvirt, bridge or host IP forwarding is needed
3. Use a physical interface with an IPv4 default route via a gateway. Guests need public DNS (`1.1.1.1` by default) and HTTPS for Ubuntu and tool downloads. Allow disk space under `/var/lib/cloud-agents-kvm` for independent qcow2 disks and temporary copies during create, duplicate and restore. Admission accounts for running VM memory and sparse disk growth. It leaves 1 GiB RAM and 2 GiB disk for the host. This is not a hard reservation against other workloads
4. For a separate web host, configure SSH for root on the KVM host with a dedicated key and a pinned web SSH host key. Limit that key on the web host to local TCP forwarding to `127.0.0.1:4310`, with no session, agent, X11 or Unix socket forwarding. The worker connects without prompts and binds `127.0.0.1:4311`, which must be free. Keep both ports private. Use `local` instead of the SSH destination if the web service runs on the KVM host

From the KVM checkout, run as a trusted administrator. Use a unique host ID of up to 32 lowercase letters, digits and single hyphens. Pass the actual Node 24 executable, not a shim. Review and trust the mise configuration first if you use mise:

```sh
sudo NODE_BIN="$(mise exec -- node -p 'process.execPath')" \
  /bin/bash ops/enable-kvm.sh web-tunnel@web.example.test --host compute-1
```

The installer downloads and checks the pinned Ubuntu image. To use an offline copy of that exact image, also set `BASE_IMAGE` to its absolute path for initial setup. The installer enables the network, worker and optional tunnel systemd services. Source lives under `/usr/local/lib/cloud-agents-kvm`. The worker keeps VM state and private SSH identities under `/var/lib/cloud-agents-kvm`

[Trust the worker relay](../README.md#trust-the-worker-relay) on the web host. In an admin browser, check **Settings → Hosts** for `compute-1`. Open **Settings → Agents → New agent** and select the Linux KVM host. Defaults: **2 CPUs, 3 GiB RAM, 24 GiB disk**. Change them under **Advanced**. [Connect a model](../README.md#connect-a-model) when the agent is online

## Network policy and sharing

Each QEMU process runs under a separate temporary systemd user in the dedicated `cloud-kvm` group. Its mount namespace exposes only its own VM directory from the worker state. The network service needs nftables support for persistent, owned tables and interactive mode. It refuses to start guests without this policy. The worker runs as root. QEMU uses user-mode NAT, not a shared bridge. The host nftables policy blocks private and reserved ranges and host-local destinations. It permits public IPv4 TCP and UDP only through a matching physical interface and gateway. IPv6 is disabled. The only inbound forward is a per-VM SSH port on host loopback (`127.0.0.2`). The guest gets only its own runner and broker WebSockets through a private Unix socket, not access to the trusted listener

**Isolation: verified** under **Virtual machine** reports the worker's policy and QEMU process checks, not total isolation. The worker also verifies guest identity with pinned SSH before opening the runner link. Before sharing, test a disposable VM as guest root. Check DNS, HTTPS and the runner, then test denial against known reachable host, peer, LAN, VPN and metadata endpoints. Repeat after host network or firewall changes. A closed port is not proof that the policy blocked a route

New member grants on either the private or public site require a running, managed KVM VM with current verification. The client checks again when the member pairs. Existing grants and administrator access are not changed by this rule. Members can use the VM terminal, and `agent` has passwordless sudo inside the guest. Share only with people you trust with the whole VM, including its credentials and history. Do not put sensitive services behind guest-reachable public addresses

## Maintain and recover

- Add `"kvmHosts": { "compute-1": "compute-ssh" }` to the operator's `~/.config/cloud-agents/deploy.json`. Use `local` for the operator's own machine. [Update and upgrade](../README.md#maintain-an-installation) refresh the worker and running idle guests. The KVM deployment account must be root or support `sudo -n` for the installer. This runs staged code as root. Use a trusted operator account, not the web service account. Refresh reuses the installed Node executable and verifies the existing base image. Maintain the host OS and QEMU separately
- Stop an idle VM before resize, duplicate or delete. CPU and RAM can change in either direction. Disks can grow but cannot shrink. Managed start refreshes older runner code and enables boot-time startup. Managed stop disables it
- Duplicate only on the same host. The source stays stopped. The copy starts a new chat with no member grants, but its disk still contains the old workspace, history, credentials and signed-in sessions. Use a fresh VM for a different trust boundary. To move away from Lima or Proxmox, create a new agent and copy only the files you need. This does not move history, queued work or grants
- If a host or VM is offline, check `systemctl status cloud-agents-kvm.service cloud-agents-kvm-network.service` and `journalctl -u cloud-agents-kvm.service`. For a remote web host, check `cloud-agents-kvm-tunnel.service` too. Stop managed guests before changing network policy. After a route or firewall change, reload `cloud-agents-kvm-network.service` and verify again before sharing. Do not flush the nftables rules while guests run. Inspect failed creates before retrying

Use **Settings → Agents → Virtual machine → Back up** for one VM, or the agent's **Backups** section to set a schedule. A running idle VM stops and restarts. A stopped VM stays stopped. KVM archives contain the standalone qcow2 disk, VM configuration and agent metadata. They do not contain the worker's SSH keys, seed, base image or network setup. Guest credentials on the disk are still included

Restore a trusted plaintext `.tar.gz` through **Settings → Backups**. [Decrypt offline](backup-storage.md#encryption) first if needed. The registered host ID, Linux KVM type and CPU architecture must match. Stop the existing VM if present. Restore replaces its disk, generates new managed SSH and machine identities, then starts it. It does not restore web state or grant device access. For host loss or web state recovery, use the [full installation procedure](installation-backups.md#recover-onto-a-clean-installation)
