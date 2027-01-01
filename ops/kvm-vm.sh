#!/bin/bash
set -euo pipefail
[[ $2 =~ ^ca-[a-f0-9]{12}$ ]]
cd "/var/lib/cloud-agents-kvm/vms/$2"
node=/usr/local/lib/cloud-agents-kvm/current/node
if [[ $1 == stop ]]; then
  [[ -n ${MAINPID:-} ]] || exit 0
  cd /usr/local/lib/cloud-agents-kvm/current
  "$node" --input-type=module -e '
    import { guestOptions } from "./ops/kvm-machine.ts";
    import { execFileSync } from "node:child_process";
    const id = process.argv[1];
    execFileSync("/usr/bin/ssh", [...await guestOptions(id), "-n", "-o", "ClearAllForwardings=yes",
      "ubuntu@" + id, "sudo -n systemctl poweroff --no-block"], { timeout: 12000, stdio: "ignore" });
  ' "$2"
  timeout 120 tail --pid="$MAINPID" -f /dev/null
  exit
fi
[[ $1 == start ]]
read -r cpus memory arch < <("$node" -e 'const {cpus,memory,arch}=require("./kvm.json"); console.log(cpus,memory,arch)')
port=$(<port)
[[ $cpus =~ ^[1-9][0-9]*$ && $memory =~ ^[1-9][0-9]*$ && $port =~ ^[0-9]{5}$ && $arch == "$(uname -m)" ]]
case $arch in
  aarch64) platform=(-machine virt -bios /usr/share/qemu-efi-aarch64/QEMU_EFI.fd) ;;
  x86_64) platform=(-machine q35) ;;
  *) exit 1 ;;
esac
exec "/usr/bin/qemu-system-$arch" -nodefaults "${platform[@]}" -accel kvm -cpu host -smp "$cpus" -m "${memory}G" \
  -display none -monitor none -serial null \
  -drive file=disk,format=qcow2,if=virtio -drive file=seed.iso,format=raw,readonly=on,if=virtio \
  -netdev "user,id=public,ipv6=off,hostfwd=tcp:127.0.0.2:$port-10.0.2.15:22" \
  -device virtio-net-pci,romfile=,netdev=public,mac=52:54:00:12:34:56 -device virtio-rng-pci
