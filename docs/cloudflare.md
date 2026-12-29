# Share through Cloudflare Access

Optional. Keep a paired private administrator browser for setup and recovery. A public browser needs both an allowed Cloudflare identity and a Cloud Agents invitation. One-time PIN authenticates an email address, not a second factor

## Set up

1. In Cloudflare Zero Trust, enable [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/). Create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) for one unused hostname, such as `agents.example.com`, with no path restriction. Select only One-time PIN. Add one Allow policy for exact email addresses, starting with your own. No bypass rules
2. Choose the application session duration. For infrequent sign-in, use one month. Review the [global session duration](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) separately. It affects other applications too
3. As the client service user, create `~/.config/cloud-agents/cloudflare.json` outside the checkout. Use the Zero Trust team domain and the application AUD tag, not the application ID. No API key or tunnel token belongs in this file

   ```json
   {
     "hostname": "agents.example.com",
     "teamDomain": "example-team.cloudflareaccess.com",
     "audience": "application-aud-tag"
   }
   ```

4. While idle, restart `systemctl --user restart cloud-agents-client`. A direct request to `http://127.0.0.1:4313/health` without a valid Access token must return 403
5. Run a dedicated [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) on the client server. Route only the application hostname to `http://127.0.0.1:4313`, preserve the original Host, enable **Protect with Access** with the matching team and AUD, and return 404 for other hosts. Keep the connector token private. Never route to 4310 or 4312. Do not open firewall ports
6. Verify that a signed-out browser must authenticate and an approved email alone reaches only the pairing screen. Check both chat and terminal connections after pairing. The private URL stays unchanged

## Invite or remove a browser

- Allow the exact email in the Access policy first. In the private browser, open **Settings → Devices → Invite a device → Public**. Enter the same email. Select the shared agents or explicitly grant **Admin access**. Send the one-time link privately. The recipient has ten minutes to pair. If the link loses its code during sign-in, use the separate pairing code
- Public administrators can issue public invitations. Only private administrators can issue private invitations. Cloud Agents does not modify the Cloudflare allowlist
- To remove access immediately, revoke all paired devices for that email in **Settings → Devices** and remove the email from Access. Revoke active Access sessions too. A Cloudflare policy edit alone does not close existing WebSockets. Closing access does not undo work already submitted
- Check Cloudflare Access logs for sign-ins. `journalctl --user -u cloud-agents-client` records invitation, pairing, grant changes and revocation by device ID, not the code or email

Agent access includes the VM shell and its credentials. Use a fresh VM to avoid copying credentials. Separate VMs do not guarantee private network isolation

To disable external access, stop the connector and remove its public DNS record. Move the configuration file out of the way and restart the idle client. Keep Access in place until the route is gone. After recovery, configure the tunnel and Access separately from the restored client databases
