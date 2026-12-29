# Android testing

One Mac can share one persistent headless Android emulator with one managed agent at a time. Anyone who can prompt that agent can use the device. Use only trusted APKs and synthetic accounts. Detaching does not erase apps, files or sign-ins. Do not share the emulator between different trust groups

## Enable on a registered Mac

Use the Lima owner's account. The Mac needs mise, Node 24, `java@temurin-17`, `android-sdk@22.0`, platform tools, the emulator, `system-images;android-36;google_apis;arm64-v8a` and `agent-device` 0.21.36 available through mise. Reserve ports 5560, 5561 and 14310. Run from the installed host directory:

```sh
cd ~/.local/share/cloud-agents/host/current
bash ops/android.sh setup
```

In **Settings → Agents → Virtual machine**, select **Attach device** on an idle running VM. This installs the matching guest CLI through mise. Wait for **Connected**. The Mac starts `mobile-test`, checks its identity and boot status, and forwards the [restricted proxy](https://agent-device.dev/docs/remote-proxy) to guest loopback through SSH. The guest gets a temporary token under `/run`, not Mac shell or ADB access. No public listener is needed

For **+ → Android viewer**, the Mac needs FFmpeg at `/opt/homebrew/bin/ffmpeg`. The host checks the assignment and emulator identity before it captures a frame or sends a gesture

The Android viewer and the embedded QA view start read-only. Select **Take control**. Click or touch to tap. Drag with a mouse or finger to swipe. Select **Watch only** to stop sending input. Control is shared with the agent. The viewer does not expose keyboard input, shell access or ADB

For an existing ready attachment, update the web client and Mac host. No guest update, reattachment or `agent-device` session is necessary for viewer control

Use **Detach device** before deleting or restoring the VM. Duplicates do not inherit access. VM backups do not include emulator data. If the connection stays pending, check `launchctl print gui/$(id -u)/local.cloud-agents.android`, the installed CLI version and port availability on the Mac

## Test an APK

Give the agent an approved ARM64 or universal test APK, its application ID, the revision and the expected result. Use a CI artifact or a private transfer. One worker operates the device at a time. Example guest commands:

```sh
agent-device devices --json
agent-device install ./app.apk
agent-device open com.example.mobile
agent-device snapshot -i
agent-device record start ./flow.mp4
agent-device press @e1
agent-device wait text 'Welcome'
agent-device screenshot ./welcome.png
agent-device record stop
agent-device close
```

Use current snapshot references. Captures download to the guest. Use `publish_image` to attach screenshots to chat. Keep evidence out of Git

## Local development API

Use `http://127.0.0.1:54321` in the Android debug build. The bridge routes this port through a private Mac socket to the assigned VM's loopback port 54321. Start the development API in that VM. For Supabase use its local publishable key, not a service key. All apps on the dedicated emulator can reach this port. No Mac TCP listener is added

`10.0.2.2` points to the Mac, not the VM. Rebuild apps that use that address. After upgrading an existing attachment, restart the Android bridge once while idle so it creates the route

## Optional Flutter build

The proxy does not build code or run Flutter integration tests. A trusted operator can build a reviewed commit with `git archive --format=tar REVISION > input.tar` and privately transfer the archive to a separate non-root Mac build account with Flutter 3.47.2 stable. Run `bash ops/build-android.sh input.tar apps/mobile output.apk`. Use `.` for a root app. Extra arguments go to `flutter build apk --debug`

The build runs project code and can fetch dependencies. A temporary directory is not a sandbox. Do not expose this script to guests or supply production secrets. Keep iOS signing and Simulator `.app` builds separate
