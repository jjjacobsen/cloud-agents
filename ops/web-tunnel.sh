#!/bin/bash
# Run as the VM host worker owner, never in a guest.
set -euo pipefail
export LC_ALL=C
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() { fail 'Usage: web-tunnel.sh key | {pin|check|run} WEB_HOST'; }
key=~/.ssh/cloud-agents-tunnel
pin=$key.known_hosts
if [[ ${1:-} == key && $# == 1 ]]; then
  mkdir -p "${key%/*}"
  if [[ ! -e $key && ! -e $key.pub ]]; then
    /usr/bin/ssh-keygen -q -t ed25519 -N '' -C cloud-agents-tunnel -f "$key"
  fi
  [[ -f $key ]] || fail 'Missing tunnel private key.'
  /usr/bin/ssh-keygen -y -P '' -f "$key"
  exit
fi
[[ $# == 2 && $2 =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || usage
web=$2
if [[ $1 == pin ]]; then
  read -r kind public _
  [[ $kind == ssh-ed25519 && $public =~ ^[A-Za-z0-9+/]{68}$ ]] || fail 'Expected the web host Ed25519 public key.'
  printf '%s %s\n' "$kind" "$public" | /usr/bin/ssh-keygen -lf - >/dev/null
  (set -C; printf '%s %s %s\n' "$web" "$kind" "$public" > "$pin")
  exit
fi
[[ -f $key && -f $pin ]] || fail 'Set up the forwarding-only web tunnel first. See README.md.'
ssh=(/usr/bin/ssh -F /dev/null -S none -T -a -x -l cloud-agents-tunnel
  -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  -o IdentitiesOnly=yes -o IdentityAgent=none -o "IdentityFile=$key" -o PreferredAuthentications=publickey
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$pin" -o GlobalKnownHostsFile=/dev/null
  -o HostKeyAlgorithms=ssh-ed25519 -o UpdateHostKeys=no -o ExitOnForwardFailure=yes)
case $1 in
  check)
    # MaxSessions 0 rejects the session channel after successful authentication.
    if message=$("${ssh[@]}" "$web" true 2>&1) || [[ $message != *'channel 0: open failed:'* ]]; then
      fail 'Expected a pinned tunnel login with SSH sessions disabled. Check the key, host pin and web host policy.'
    fi
    # Recovery stages workers before the web service starts. A refused connection
    # is different from sshd rejecting the forward.
    if ! message=$(printf 'GET /health HTTP/1.1\r\nHost: 127.0.0.1:4310\r\nConnection: close\r\n\r\n' |
        "${ssh[@]}" -W 127.0.0.1:4310 "$web" 2>&1); then
      [[ $message == *'connect failed: Connection refused'* ]] || fail 'SSH could not forward to the web service.'
    elif [[ $message != 'HTTP/1.1 200 '* ]]; then
      fail 'The web service did not answer its health check.'
    fi
    ;;
  run) exec "${ssh[@]}" -N -L 127.0.0.1:4311:127.0.0.1:4310 "$web" ;;
  *) usage ;;
esac
