# Share through Cloudflare Access

Optional. First [bootstrap and pair an administrator](../README.md#pair-a-browser) at the private URL over SSH or private HTTPS. The bootstrap code does not work at the public URL. Keep this private browser paired for setup and recovery. A public browser needs both an allowed Cloudflare identity and a Cloud Agents invitation. One-time PIN authenticates an email address, not a second factor

## Set up

1. In Cloudflare Zero Trust, enable [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/). Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) for one unused hostname, such as `agents.example.com`, with no path restriction. Select only One-time PIN. Add one Allow policy for exact email addresses, starting with your own. No bypass rules
2. Set the minimum TLS version for the public hostname to 1.2 or later. Choose the application session duration. For infrequent sign-in, use one month. Review the [global session duration](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) separately. It affects other applications too
3. As the client service user, create `~/.config/cloud-agents/cloudflare.json` outside the checkout. Use the Zero Trust team domain and the application AUD tag, not the application ID. No API key or tunnel token belongs in this file

   ```json
   {
     "hostname": "agents.example.com",
     "teamDomain": "example-team.cloudflareaccess.com",
     "audience": "application-aud-tag"
   }
   ```

4. While idle, restart `systemctl --user restart cloud-agents-client`. Request `http://127.0.0.1:4313/health` without an Access token and set the `Host` header to the configured public hostname. Expect 403. Repeat with the loopback hostname and expect 403 again
5. Run a dedicated [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) on the client server. Route only the application hostname to `http://127.0.0.1:4313`, preserve the original Host, enable **Protect with Access** with the matching team and AUD, and return 404 for other hosts. Keep the connector token private. Never route to 4310 or 4312. Do not open firewall ports
6. In a separate browser profile, verify that the public URL requires sign-in and that your approved email gets only to the pairing screen. To pair your own public admin browser, open **Settings → Users → Invite a new device** in the private browser. Choose **Public**, enter that email and select **Invite my own device**. Pair at the public URL and check chat and terminal connections. The private URL stays unchanged

## Optional sign-in branding

[Customize the Access login page](https://developers.cloudflare.com/cloudflare-one/reusable-components/custom-pages/access-login-page/) only if all applications in the Zero Trust organization should share the branding. Set the display name to Cloud Agents, use a public HTTPS copy of `apps/client/public/icon.png`, set the background to `#141715` and text to `#8dd5b8`, and leave the header and footer empty. Keep the team domain unchanged

## Optional automatic invitations

1. Create a dedicated, non-default Access rule group. Include only exact email addresses, starting with your own. Leave Require and Exclude empty. Replace the direct email rules in the application's Allow policy with this group as its only Include rule. Create a custom API token with only **Account → Access: Groups → Edit** (API permission **Access: Groups Write**) for the one account. This permits both reading and updating groups. Cloudflare cannot scope the token to one group

2. On the Linux client host, use an administrator-controlled checkout at the client's deployed commit and a trusted Node 24 installation. As the host administrator, from that checkout:

   ```sh
   node=$(mise exec -- node -p 'process.execPath')
   sudo install -d -o root -g root -m 0755 /opt/cloud-agents-access
   sudo install -m 0755 "$node" /opt/cloud-agents-access/node
   sudo install -m 0644 ops/access-group.ts /opt/cloud-agents-access/access-group.ts
   sudo install -d -o root -g root -m 0700 /etc/cloud-agents-access
   ```

   The installed Node, script and their parent directories must be root-owned and not writable by other users. Do not run from the client user's checkout or home

3. In a private editor, create `/etc/cloud-agents-access/broker.json` as root (`root:root`, mode `0600`). Replace the example IDs with the account ID and rule group UUID. Set `apiToken` to the Cloudflare token and `token` to a separate secret from `openssl rand -hex 32`. Keep both out of the checkout, command arguments and logs

   ```json
   {
     "account": "0123456789abcdef0123456789abcdef",
     "group": "11111111-1111-4111-8111-111111111111",
     "apiToken": "REPLACE_WITH_CLOUDFLARE_TOKEN",
     "port": 4314,
     "token": "REPLACE_WITH_SHARED_SECRET"
   }
   ```

4. Create `/etc/systemd/system/cloud-agents-access.service` (`root:root`, mode `0644`). systemd passes a private copy of the JSON to the broker's dynamic user. The broker listens only on loopback and needs outbound HTTPS to `api.cloudflare.com`. Never proxy its port

   ```ini
   [Unit]
   Description=Cloud Agents Access invitation broker

   [Service]
   DynamicUser=yes
   ProtectHome=yes
   LoadCredential=broker.json:/etc/cloud-agents-access/broker.json
   ExecStart=/opt/cloud-agents-access/node /opt/cloud-agents-access/access-group.ts ${CREDENTIALS_DIRECTORY}/broker.json
   Restart=on-failure

   [Install]
   WantedBy=multi-user.target
   ```

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now cloud-agents-access.service
   curl --max-time 5 -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4314/invite
   ```

   Expect `401` without the shared secret. Use `sudo journalctl -u cloud-agents-access.service` if startup fails

5. As the client service user, create `~/.config/cloud-agents/access-group.json` (directory mode `0700`, file mode `0600`). Copy only the broker's `token`, not the Cloudflare API token. The client reads this file for each public invitation. No client restart is needed

   ```json
   {"url":"http://127.0.0.1:4314/invite","token":"REPLACE_WITH_SHARED_SECRET"}
   ```

Create a public invitation from the private administrator browser and verify that the exact email appears in the group. Repeating an invitation for an existing address does not add another rule. A broker error stops invitation creation. Use one broker per group and stop it before manual group edits. Invitation expiry and device revocation do not remove the email from Access

Normal web updates do not update the broker. To update it, repeat the Node and script copy from the reviewed revision and run `sudo systemctl restart cloud-agents-access.service`. Restart it after changing its credential file, too. Run `daemon-reload` only if the unit changes. If you rotate the shared secret, change both files before you resume invitations. To return to manual invitations, move the client broker configuration out of the way and disable the broker service

## Invite or remove a browser

- Without automatic invitations, allow the exact email in the Access policy first. For another person, open **Settings → Users → Invite a new device** and choose **Public**. Enter the same email and select the shared agents. This creates a separate user when the recipient pairs. Send the one-time link privately. The recipient has ten minutes to pair. If the link loses its code during sign-in, use the separate pairing code
- New member grants require a running [Linux KVM VM with verified isolation](linux-kvm.md#network-policy-and-sharing). The client checks at invitation, pairing and when adding an agent to a member device. Existing grants are unchanged. **Admin access** gives access to the whole installation, not just the selected agents
- Only administrators can use **Invite my own device**. A private administrator can choose either scope. A public administrator can choose only **Public**, with their own verified sign-in email. Pairing binds the new browser to the original user, so it shares provider management and personal **Usage**. **Link a device to your user** cannot merge separately paired private and public users
- Private and public origins have separate browser credentials. Enable notifications separately at each origin. Keep a private administrator paired for recovery. A public administrator cannot issue private invitations or revoke a user’s last private administrator. If no admin browser is usable, see [installation recovery](installation-backups.md#recover-onto-a-clean-installation)
- To remove access immediately, revoke all paired devices for that email in **Settings → Users** and remove the email from Access. Revoke active Access sessions too. A Cloudflare policy edit alone does not close existing WebSockets. Revoking a device does not invalidate unused invitations for that email. Keep it out of Access until those invitations expire. Closing access does not undo work already submitted
- Check Cloudflare Access logs for sign-ins. `journalctl --user -u cloud-agents-client` records invitation, pairing, grant changes and revocation by device ID, not the code or email

Agent access includes the VM shell and its credentials. Use a fresh VM for a different trust boundary. A duplicate copies credentials, history and signed-in sessions. Cloudflare Access protects browser ingress only. It does not isolate VMs or replace host network policy

To disable external access, stop the connector and remove its public DNS record. Move the configuration file out of the way and restart the idle client. Keep Access in place until the route is gone. After recovery, configure the tunnel and Access separately from the restored client databases
