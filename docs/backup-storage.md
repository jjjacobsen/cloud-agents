# Backup storage and recovery

In **Settings → Backups**, add existing absolute paths on the Linux client server. Manual and scheduled VM backups and full backups use the same destinations and encryption setting. Use a directory owned by the client service user with mode `0700`. This keeps other users from reading backup files or replacing them. Use a filesystem that supports Unix permissions and hard links. Mount external drives before adding them. The app does not create an external directory or use the mount point after its filesystem disappears. If the filesystem or directory identity changes, verify the mount, then remove and add the path again

Select every location that must receive new backups. The existing `~/.local/share/cloud-agents-client/backups` location is selected by default. Clear its checkbox to write only to external locations. Clear a checkbox to stop writes to that location without hiding its existing copies. Keep at least one destination selected. Removing a location from Settings does not delete any files. Add it again to see its files. If a selected destination fails, the backup fails. The app stages all copies before replacing the rolling archives. Wait for the backup to finish before changing destinations or encryption. Publication is not atomic across filesystems during a crash

The list shows each copy with its full path. Delete acts on one copy only. Copy the file from that path with a trusted host transfer or from the external drive. VM archives end in `.tar.gz`. In Settings, restore a VM archive to its original host after you stop the VM. Plaintext full backups end in `.tar` and use the [installation recovery procedure](installation-backups.md#recover-onto-a-clean-web-host-and-mac), not the VM Restore button

## Encryption

Select **Enable encryption**, save the recovery secret offline, and confirm. The browser needs HTTPS or localhost to generate the key. The web host receives only the public key. New archives have opaque `.enc` names. Their contents, original names and archive metadata are not exposed on the backup media. File sizes and filesystem timestamps are visible. Existing archives do not change. Keep each old recovery secret if you disable encryption or later generate a new key

On a trusted machine with the source and Node.js 24, decrypt the copied file to a new file in an existing private directory. Keep the archive encrypted on portable media. Paste the corresponding secret at the hidden prompt. Do not put it in the command, shell history or web settings

```sh
node ops/decrypt-backup.ts /path/to/backup-example.enc /private/recovery/recovered.tar.gz
```

For a VM, choose a new `.tar.gz` output name. Put the authenticated result in a configured private backup directory on the web host, accessible to the web service user. Select **Restore** for that copy. For installation recovery, use a `.tar` output. Delete the temporary plaintext copy when it is no longer needed. No recovery secret means no recovery. Keep an offline record of archive names and which recovery secret goes with each one. If the catalog is unavailable and you do not know the archive type, decrypt to a new file with no extension. Run `file` on the result. For gzip, use `tar -tzf` to inspect the VM archive and read `agent.json` with `tar -xOzf`. For tar, use `tar -tf` to inspect the installation archive and read `manifest.json` with `tar -xOf`. You do not need the web catalog to decrypt either format

The web host uses private local scratch space for VM uploads. The VM returns to its original power state before the web host publishes the archive. A crash or storage failure can leave a scratch directory or an unfinished destination file. After confirming that no backup is in progress, remove stale `.backup-transfer-*` directories under `~/.local/share/cloud-agents-client` and stale hidden `.part` files at the destination. A hidden `.previous` file can contain the earlier rolling archive after interrupted publication. Keep it until you verify the current copy
