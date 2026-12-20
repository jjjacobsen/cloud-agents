# One-off Android tests for a Flutter agent

Get approval for one project revision, one agent guest and one test run. Use a dedicated Apple silicon Mac worker to build the APK and run a headless ARM64 Android Virtual Device (AVD). Use a separate non-root build account or an isolated worker. Keep personal data, production credentials and devices off the worker. Give the guest no Mac login, shell, file share or ADB access

## Build and boot on the Mac

Use the project's pinned Flutter, JDK and Android SDK versions. Use the same `agent-device` version on the Mac and in the guest

1. On the project machine, export the approved full commit ID with `git archive --format=tar "$REVISION" > "$INPUT_TAR"`. Supply any pinned submodule or other build inputs separately. Transfer the inputs through an approved private channel. Extract them in a disposable directory on the Mac. Do not clone or mount the project checkout there
2. In the extracted Flutter project, run the project's Android debug build task. For a standard Flutter app, run `flutter build apk --debug`. The APK is `build/app/outputs/flutter-apk/app-debug.apk`. Do not use production signing keys or data
3. Create a fresh AVD named `mobile-test` with `avdmanager` and an installed `arm64-v8a` image at the project's test API level. Start it in a separate terminal:

   ```sh
   emulator -avd mobile-test -no-window -no-audio -no-snapshot -port 5560
   ```

4. On the Mac, confirm that `adb -s emulator-5560 emu avd name` reports `mobile-test` and `adb -s emulator-5560 shell getprop sys.boot_completed` returns `1`. Then install the approved APK:

   ```sh
   adb -s emulator-5560 install build/app/outputs/flutter-apk/app-debug.apk
   ```

## Expose only this AVD to the guest

The Mac operator saves this [daemon policy](https://agent-device.dev/docs/remote-proxy#restrict-what-clients-can-do) outside the build directory, where the guest cannot change it. Use the running ADB serial, not the AVD name. The client's `--serial` selects a device. The server policy enforces which device the client can use

```json
{
  "version": 1,
  "devices": { "allow": [{ "serial": "emulator-5560" }] },
  "commands": { "allow": ["devices", "open", "snapshot", "screenshot", "press", "fill", "scroll", "wait", "close"] },
  "capabilities": { "deny": ["device-shutdown"] }
}
```

On the Mac, set `POLICY` to the absolute path of that file and `DEVICE_STATE` to a fresh private directory. Start the [proxy](https://agent-device.dev/docs/remote-proxy) in the foreground:

```sh
AGENT_DEVICE_DAEMON_POLICY="$POLICY" \
  agent-device proxy --host 127.0.0.1 --port 14310 --state-dir "$DEVICE_STATE"
```

From the Mac, use a private reverse SSH forward to the one approved guest. Use a trusted guest host key and a dedicated guest SSH account restricted to remote forwarding at `127.0.0.1:14310`, with no login sessions. Keep `GatewayPorts no` on the guest:

```sh
ssh -aNT -S none -o BatchMode=yes -o ExitOnForwardFailure=yes \
  -R 127.0.0.1:14310:127.0.0.1:14310 forwarder@android-guest.example.test
```

In the guest, run `ss -ltn 'sport = :14310'`. Give the agent access only if the listener binds to `127.0.0.1:14310` and not to a network interface. Do not use a public tunnel or forward ADB, emulator ports or any other Mac service

## Test and close

Supply the proxy's generated token as `AGENT_DEVICE_DAEMON_AUTH_TOKEN` in the guest test process through an approved secret channel. Keep it out of commands, history, files and logs. Use a named session for all guest commands:

```sh
export AGENT_DEVICE_SESSION=android-smoke
agent-device connect proxy --daemon-base-url http://127.0.0.1:14310/agent-device
agent-device devices --platform android
```

Stop if the result does not show exactly the approved running serial. Open the test app by its Android application ID and check an expected screen. Use only synthetic test data:

```sh
agent-device open com.example.mobile --platform android --serial emulator-5560
agent-device wait text 'Welcome'
agent-device snapshot -i
agent-device close
agent-device disconnect
unset AGENT_DEVICE_DAEMON_AUTH_TOKEN
```

Run Flutter `integration_test` suites on the Mac worker with the project's test task and explicit emulator serial. The UI proxy does not carry ADB traffic

After the run, stop the SSH forward and proxy. Stop the dedicated daemon with `agent-device daemon stop --state-dir "$DEVICE_STATE"`. Stop the AVD on the Mac. Discard the disposable AVD, build inputs and outputs. Keep only approved test results outside the repository

## Keep iOS separate

Use a separate approved Xcode and iOS Simulator workflow with a simulator `.app`, not the Android APK or a device `.ipa`. Use a separate device policy, proxy token and tunnel if remote iOS control is approved. Do not give the Android worker access to iOS signing keys
