# E2E toolset

Run `ass3m doctor` before testing. It reports tool versions, available runtimes and booted iOS simulators. The setup below installs tools on the machine. Product worktrees use their existing dependencies.

## Web setup

For disposable checks, follow the [Tester cleanup rules](../tester.md#tools). Keep one isolated environment through browser close and confirm shutdown before removing it. The installations below are deliberate machine setup.

Install Google Chrome from https://www.google.com/chrome/. Use Node 20 or newer. With Node 24.22.2 installed through nvm, run these commands from the test shell.

```sh
. "$HOME/.agents/mergecraft/e2e/versions.conf"
export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"
npm install -g @playwright/cli@"$PLAYWRIGHT_CLI_VERSION"
```

Ensure Git ignores `.flow/` in the test worktree before creating seeds. Run `~/.agents/mergecraft/e2e/pw t1 open http://127.0.0.1:3000/`. Keep the same run ID for later commands, such as `pw t1 screenshot` and `pw t1 close` (using the same wrapper path). The screenshot command prints the generated path under `.flow/test/evidence/t1/`. The shared config uses isolated headless Chrome with fake mic and camera input. Its loopback origin allowlist and Chrome resolver rule guard against accidental calls to remote hosts. They are not a security boundary and the resolver rule does not cover IP literals. Use an absolute path to the wrapper in the ASS3M task worktree when testing changes before installation.

For raw CDP or cases that need Puppeteer, import `launch` and `applySeed` from `~/.agents/mergecraft/e2e/harness.mjs`, using the expanded path in Node. `launch({worktree, run})` uses that worktree's Puppeteer and returns `{browser, page, dir}`. Close the browser in a `finally` block. See the [Tester rules](../tester.md) for selectors, waits, seed handling and evidence.

## Mobile setup

Install JDK 17. On macOS, tell the test shell where Java is and add its binaries to the PATH.

```sh
export JAVA_HOME="$(/usr/libexec/java_home -v 17)"
export PATH="$JAVA_HOME/bin:$PATH"
```

Install Maestro 2.13.0 from https://github.com/mobile-dev-inc/maestro/releases/tag/cli-2.13.0. To install a fresh copy without edits to shell profiles, extract the pinned distribution from a temporary directory.

```zsh
(
  . "$HOME/.agents/mergecraft/e2e/versions.conf" || exit 1
  [[ ! -e "$HOME/.maestro" && ! -L "$HOME/.maestro" ]] || exit 1
  zmodload zsh/stat || exit 1
  maestro_tmp=$(mktemp -d "${TMPDIR:-/tmp}/maestro.XXXXXXXX") || exit 1
  zstat -L -H original -- "$maestro_tmp" || { print -u2 -- "Cleanup unresolved: $maestro_tmp"; exit 1; }
  child=
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap '
    rc=$?
    trap "" INT TERM
    if [[ -n $child ]]; then
      kill -TERM "$child" 2>/dev/null
      wait "$child" 2>/dev/null
    fi
    if zstat -L -H current -- "$maestro_tmp" &&
       [[ ! -L $maestro_tmp && -d $maestro_tmp &&
          $current[device] == $original[device] && $current[inode] == $original[inode] ]]; then
      rm -rf -- "$maestro_tmp" || { print -u2 -- "Cleanup failed: $maestro_tmp"; (( rc )) || rc=1; }
    else
      print -u2 -- "Cleanup unresolved: $maestro_tmp"
      (( rc )) || rc=1
    fi
    exit "$rc"
  ' EXIT
  run_step() {
    "$@" &
    child=$!
    wait "$child"
    result=$?
    child=
    return "$result"
  }
  run_step curl -fLsS "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip" -o "$maestro_tmp/maestro.zip" &&
    run_step unzip -q "$maestro_tmp/maestro.zip" -d "$maestro_tmp" &&
    [[ ! -e "$HOME/.maestro" && ! -L "$HOME/.maestro" ]] &&
    mv "$maestro_tmp/maestro" "$HOME/.maestro"
) && export PATH="$HOME/.maestro/bin:$PATH"
```

If Maestro is already installed, use the same pinned release to update it through the existing installation method.

For Android, install SDK platform-tools, emulator, cmdline-tools and the API 37.1 Google Play 16 KB ARM64 system image in Android Studio. Set `ANDROID_HOME` to the SDK location and create the AVD once.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
printf "no\n" | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd -n mergecraft-e2e -k "system-images;android-37.1;google_apis_playstore_ps16k;arm64-v8a" -d pixel_9
emulator -list-avds
```

For Android reuse, the request must identify the running serial. Leave that emulator running after the test. Launch with `emulator -avd <assigned-avd> -port <console-port>` only for an AVD assigned as `boot for this run`. Check that the AVD is stopped and choose a free even console port. If the assigned AVD is already running, leave it untouched, do not treat it as reuse or use another serial, and report the affected cases as `BLOCKED`. Record the corresponding serial (for example, `emulator-5554` for port 5554) as `pending boot` before launch. Confirm the serial with `adb devices` and confirm this run owns the instance before marking it `booted by this run`. Use that serial for Maestro and stop only that owned instance with `adb -s <serial> emu kill`. If state or ownership is unclear, leave the device untouched and report the affected cases as `BLOCKED`. [Android Emulator command-line options](https://developer.android.com/studio/run/emulator-commandline)

For iOS, install Xcode and download the iOS 27.0 runtime in Xcode Settings → Components. Run `ass3m doctor`. Reuse a booted simulator only when the request assigns reuse of that exact device ID. Leave it running after the test.

For a simulator assigned as `boot for this run`, check its exact ID in `xcrun simctl list devices` immediately before boot. A doctor listing failure or missing runtime gives no evidence that the device is stopped. If it is already running or its state or ownership is unclear, leave it untouched and report the affected cases as `BLOCKED` with the reason. For an assigned device confirmed stopped, record `pending boot` as described in the [Tester rules](../tester.md), then run `xcrun simctl boot <device-id>`. Record `booted by this run` once it is running and ownership is confirmed. If the boot fails or ownership becomes unclear, leave the device untouched and report it as unresolved.

At cleanup, use `xcrun simctl shutdown <device-id>` only for the exact device recorded as `booted by this run` and still confirmed to belong to this run. Never run `xcrun simctl shutdown all`.

Use `maestro --device <device-id> test .flow/test/maestro/login.yaml --test-output-dir .flow/test/evidence/t1/maestro` for a recorded flow. On a failure rerun, add `--debug-output .flow/test/evidence/t1/maestro/debug`. Flutter's `Semantics(identifier: 'submit')` and React Native's `testID="submit"` map to Maestro's `id: submit`. For apps without identifiers, use visible text or accessibility text.

The owner can optionally register Maestro MCP for interactive exploration.

```sh
claude mcp add --scope user maestro -- "$HOME/.maestro/bin/maestro" mcp
codex mcp add maestro -- "$HOME/.maestro/bin/maestro" mcp
```

To bump a pin, update [versions.conf](versions.conf), install the new version, run `ass3m doctor`, and rerun the plan's W0 web capability checks.
