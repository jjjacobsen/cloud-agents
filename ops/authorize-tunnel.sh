#!/bin/bash
set -euo pipefail
export LC_ALL=C

fail() { printf '%s\n' "$*" >&2; exit 1; }

(( EUID == 0 && $# == 0 )) || fail 'Usage: sudo bash ops/authorize-tunnel.sh < host-ed25519.pub'

account=cloud-agents-tunnel
config=/etc/ssh/sshd_config
keys=/etc/ssh/cloud-agents-tunnel.keys
shell=/usr/sbin/nologin
home=/nonexistent
marker='# Managed by Cloud Agents: VM host SSH tunnels'
options='restrict,port-forwarding,permitopen="127.0.0.1:4310",command="/bin/false"'

mapfile -t input
key_pattern='^ssh-ed25519[[:blank:]]+([a-zA-Z0-9+/]+={0,2})([[:blank:]].*)?$'
(( ${#input[@]} == 1 )) && [[ ${input[0]} =~ $key_pattern ]] || fail 'Supply one SSH Ed25519 public key.'
key="ssh-ed25519 ${BASH_REMATCH[1]}"
entry="$options $key"

# Serialize runs so two host keys cannot replace each other.
exec 9</etc/ssh
flock -x 9
tmp=$(mktemp -d /etc/ssh/.authorize-tunnel.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
printf '%s\n' "$key" > "$tmp/input.pub"
ssh-keygen -l -f "$tmp/input.pub" >/dev/null 2>&1 || fail 'Invalid SSH Ed25519 public key.'

settings="AuthorizedKeysFile $keys
AuthorizedKeysCommand none
TrustedUserCAKeys none
AuthenticationMethods publickey
PubkeyAuthentication yes
PubkeyAcceptedAlgorithms ssh-ed25519
PasswordAuthentication no
KbdInteractiveAuthentication no
HostbasedAuthentication no
GSSAPIAuthentication no
PermitEmptyPasswords no
DisableForwarding no
AllowTcpForwarding local
PermitOpen 127.0.0.1:4310
PermitListen none
AllowStreamLocalForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
PermitTTY no
PermitUserRC no
MaxSessions 0
ForceCommand /bin/false"

policy=$(
  printf '%s\n' "$marker" "Match User $account"
  while IFS= read -r setting; do printf '    %s\n' "$setting"; done <<< "$settings"
)

[[ -f $config && ! -L $config && $(stat -c %u -- "$config") == 0 ]] || fail "Expected a root-owned file at $config."
mode=$(stat -c %a -- "$config")
(( (8#$mode & 022) == 0 )) || fail "$config must not be writable by group or others."
cp -p -- "$config" "$tmp/sshd_config"
install -m 0644 /dev/null "$tmp/keys"

fresh=0
if [[ $(tail -n "$(wc -l <<< "$policy")" -- "$config") == "$policy" ]]; then
  account_record=$(getent passwd "$account") || fail "Missing managed account: $account."
  [[ $account_record == *":$home:$shell" && $(id -u "$account") != 0 && $(passwd -S "$account") == "$account L "* ]] ||
    fail "Managed account changed: $account."
  [[ -f $keys && ! -L $keys && $(stat -c '%u:%g:%a' -- "$keys") == 0:0:644 ]] ||
    fail "Expected a root-owned 0644 key file at $keys."
  stored_pattern='^ssh-ed25519 [a-zA-Z0-9+/]+={0,2}$'
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line == "$options "* && ${line#"$options "} =~ $stored_pattern ]] || fail "Unexpected entry in $keys."
    printf '%s\n' "$line"
  done < "$keys" > "$tmp/keys"
else
  if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null ||
     [[ -e $keys || -L $keys ]] || grep -Fxq -- "$marker" "$config"; then
    fail "Existing account or SSH files conflict with $account."
  fi
  systemctl is-active --quiet ssh.service || fail 'Start ssh.service before authorizing the first tunnel.'
  fresh=1
  printf '\n%s\n' "$policy" >> "$tmp/sshd_config"
fi

/usr/sbin/sshd -t -f "$tmp/sshd_config"
/usr/sbin/sshd -T -ddd -f "$tmp/sshd_config" -C "user=$account" > "$tmp/effective" 2> "$tmp/trace" ||
  fail 'Cannot check effective SSH settings.'

# Earlier matching options take precedence. Refuse rules whose result could
# differ by connection, or by group membership before the account exists.
match_pattern="^debug3: checking match for '(.*)' user "
user_match='^user[[:blank:]]+[^[:blank:]]+$'
seen=0
while IFS= read -r line; do
  [[ $line =~ $match_pattern ]] || continue
  criteria=${BASH_REMATCH[1],,}
  if [[ $criteria == "user $account" ]]; then
    (( seen += 1 ))
  elif [[ $criteria != all && ! $criteria =~ $user_match ]]; then
    fail 'Cannot verify the tunnel policy with an earlier SSH Match rule.'
  fi
done < "$tmp/trace"
(( seen == 1 )) || fail 'Cannot identify the managed SSH Match rule.'

awk '{$1=tolower($1); print}' "$tmp/effective" > "$tmp/settings"
# Debian/Ubuntu PAM allows public-key access to the password-locked account.
while IFS= read -r setting; do
  grep -Fxq -- "${setting,,}" "$tmp/settings" || fail "Unexpected effective SSH setting: ${setting%% *}."
done <<< "$settings"$'\nUsePAM yes'

if grep -Fxq -- "$entry" "$tmp/keys"; then
  printf '%s\n' 'Tunnel key already authorized.'
  exit 0
fi
printf '%s\n' "$entry" >> "$tmp/keys"

if (( fresh )); then
  cp -p -- "$config" "$tmp/original"
  mv -fT -- "$tmp/sshd_config" "$config"
  if ! systemctl reload ssh.service || ! mv -fT -- "$tmp/keys" "$keys" ||
     ! useradd --system --user-group --no-create-home --home-dir "$home" --shell "$shell" "$account"; then
    mv -fT -- "$tmp/original" "$config"
    [[ -f $tmp/keys ]] || rm -f -- "$keys"
    systemctl reload ssh.service || printf '%s\n' 'Could not reload the restored SSH configuration.' >&2
    fail 'Tunnel setup failed. Restored the previous SSH configuration.'
  fi
else
  mv -fT -- "$tmp/keys" "$keys"
fi

printf '%s\n' 'Tunnel key authorized.'
