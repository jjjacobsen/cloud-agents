#!/bin/bash
# Only packets from the dedicated QEMU account enter the guest policy.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
state=/run/cloud-agents-kvm-network
gid=$(getent group cloud-kvm | cut -d: -f3)
((gid > 0))

rules() {
  # Replace only our table, atomically. Permit public IPv4 via a physical
  # default gateway, not a directly connected network or a VPN route.
  printf 'table inet cloud_kvm { flags owner, persist; }\ndelete table inet cloud_kvm\n'
  cat <<EOF
table inet cloud_kvm {
  flags owner, persist;
  comment "$1"
  chain output {
    type filter hook output priority 10; policy accept;
    meta skgid $gid jump guest
  }
  chain guest {
    ip daddr 127.0.0.2 oifname "lo" tcp sport 22000-32767 ct direction reply ct state established accept
    meta nfproto != ipv4 drop
    fib daddr type != unicast drop
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 } drop
EOF
  local found=false gateway dev
  while read -r gateway dev; do
    [[ $gateway =~ ^[0-9.]+$ && $dev =~ ^[a-zA-Z0-9_.-]+$ && -e /sys/class/net/$dev/device ]] || continue
    printf '    ip daddr %s drop\n' "$gateway"
    printf '    oifname "%s" rt ip nexthop %s meta l4proto { tcp, udp } accept\n' "$dev" "$gateway"
    found=true
  done < <(ip -4 route show default | awk '$2=="via" && $4=="dev" {print $3,$5}')
  $found || { echo 'No physical IPv4 default gateway' >&2; return 1; }
  printf '    drop\n  }\n}\n'
}

snapshot() { nft -n -s list table inet cloud_kvm | sha256sum; }
case $1 in
  own)
    # An open netlink socket protects this table from system firewall
    # flushes. The persist flag keeps the policy during owner restarts.
    export TERM=dumb
    rm -f "$state/control"
    mkfifo -m 600 "$state/control"
    exec nft -i <>"$state/control" >/dev/null
    ;;
  setup)
    token=$(cat /proc/sys/kernel/random/uuid)
    rules "$token" > "$state/policy.tmp"
    for _ in {1..50}; do
      [[ ! -p $state/control ]] || break
      sleep 0.1
    done
    [[ -p $state/control ]]
    printf 'include "%s/policy.tmp"\n' "$state" | timeout 3 tee "$state/control" >/dev/null
    for _ in {1..50}; do
      if nft -n -s list table inet cloud_kvm 2>/dev/null | grep -F "$token" >/dev/null; then
        mv "$state/policy.tmp" "$state/policy"
        printf '%s\n' "$token" > "$state/token"
        snapshot > "$state/installed"
        exit 0
      fi
      sleep 0.1
    done
    echo 'Failed to load the owned KVM network policy' >&2
    exit 1
    ;;
  check|verify)
    rules "$(<"$state/token")" | cmp -s - "$state/policy"
    snapshot | cmp -s - "$state/installed"
    if [[ $1 == verify ]]; then
      [[ $2 =~ ^ca-[a-f0-9]{12}$ ]]
      pid=$(systemctl show -p MainPID --value "cloud-agents-kvm@$2.service")
      [[ $pid -gt 1 && $(stat -c %g "/proc/$pid") == "$gid" && $(stat -c %u "/proc/$pid") != 0 ]]
      [[ $(readlink "/proc/$pid/exe") == /usr/bin/qemu-system-* ]]
    fi
    ;;
  *) exit 2 ;;
esac
