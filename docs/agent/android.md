# Android testing

## Check the attachment

Check that `/run/cloud-android/token` exists without reading or printing it. If absent, ask an administrator to attach the device in **Settings → Agents → Virtual machine**. Verify the `mobile-test` emulator with `agent-device devices`.

Use only the provided `agent-device` wrapper. Never use ADB or change device or proxy settings. The emulator is shared and persistent. Assign only one operator at a time. Anyone with access to the agent can open **+ → Android** to watch. The viewer starts read-only. **Take control** permits taps and swipes, not keyboard, shell or ADB access. Coordinate manual input with the user to avoid simultaneous actions.

## Test the app

- Use synthetic data. Install only an approved ARM64 or universal test APK: `agent-device install ./app.apk`. Open the real app: `agent-device open PACKAGE`.
- For local Supabase, start the API in the VM. Android `127.0.0.1:54321` forwards to VM `127.0.0.1:54321`. Build the real app entry point with `http://127.0.0.1:54321` and the local publishable key, not a service key. Do not use `10.0.2.2` (the Mac) or a sample-data preview.
- Use `agent-device snapshot -i`, `agent-device press @ref`, `agent-device fill @ref "text"`, `agent-device scroll` and `agent-device wait`. Refresh snapshot references after changes. Verify the expected screen or state, not just command success.
- For requested evidence, use `agent-device screenshot ./screen.png` or `agent-device record start ./clip.mp4` followed by `agent-device record stop`. Stop recording even on failure. Review screenshots with `read` and check video with `ffprobe`. Attach requested screenshots with `publish_image`. Do not commit recordings or screenshots.
- Run `agent-device close` when finished unless the user asks to leave the app open. Report the build, observed results, failures and VM file paths.
