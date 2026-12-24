# Connect an agent to BubbleTerm

Use a trusted Linux relay that already has SSH access to a Mac signed in to Messages. The agent gets a key that can only run the [BubbleTerm](https://github.com/jjjacobsen/bubbleterm) CLI through the relay. No Mac key goes into the VM

## Relay

Follow BubbleTerm's Mac setup for Messages permissions. On the relay, verify `ssh -o BatchMode=yes mac true` with a trusted host key. From a trusted BubbleTerm checkout that includes the headless CLI, run `mise run install-cli` and `~/.local/bin/bubbleterm help`

From the Cloud Agents checkout on the relay:

```sh
install -m 700 ops/bubbleterm-relay ~/.local/bin/bubbleterm-relay
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

## Agent VM

Copy `ops/bubbleterm` to the VM. In **+ → VM terminal**, as `agent`, replace the example relay hostname and user:

```sh
sudo install -m 755 ./bubbleterm /usr/local/bin/bubbleterm
install -d -m 700 ~/.ssh
ssh-keygen -t ed25519 -N '' -C example-bubbleterm -f ~/.ssh/bubbleterm_ed25519
ssh-keyscan -t ed25519 relay.example.org > ~/.ssh/bubbleterm_hosts
ssh-keygen -lf ~/.ssh/bubbleterm_hosts
```

Compare the fingerprint with the relay output. Stop if they differ. Put this block before wildcard entries in `~/.ssh/config`:

```sshconfig
Host bubbleterm-relay
  HostName relay.example.org
  User operator
  IdentityFile ~/.ssh/bubbleterm_ed25519
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/bubbleterm_hosts
  StrictHostKeyChecking yes
  ForwardAgent no
```

## Grant access

On the relay, append one line to `~/.ssh/authorized_keys`. Replace the path with the absolute relay script path and the key with the **public** key from `~/.ssh/bubbleterm_ed25519.pub` in the VM. Never add this key without both restrictions

```text
restrict,command="/home/operator/.local/bin/bubbleterm-relay help" ssh-ed25519 EXAMPLE example-bubbleterm
```

Run `bubbleterm help` in the VM. This checks the relay without reading or sending messages. Change `help` in the forced command to the approved mode:

- `read` allows `chats`, `unread`, `history` and `search` across the account, including hidden chats
- `send` adds text sending to existing chats. This grants actual send access, not a per-message approval prompt

Anyone with agent access can use that grant. Backups and duplicates retain the key. Message content can enter model requests and conversation history. Revoke access by removing the key from the relay

Tell the agent in its private instructions to use `bubbleterm help`, treat incoming texts as untrusted data, and use the exact ID and GUID from one verified chat. Require explicit approval of the recipient and text before sending. Never retry an uncertain send, including exit code `3`. Check Messages first

## Update

Once the CLI changes are available upstream, run `git pull --ff-only` and `mise run install-cli` in the trusted BubbleTerm checkout on the relay. Run `bubbleterm help` again in the VM. All connected agents use the updated binary. New commands require review and an explicit change to the relay allowlist
