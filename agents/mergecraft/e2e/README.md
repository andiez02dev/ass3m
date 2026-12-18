# E2E toolset

Run `mergecraft doctor` before testing. It reports tool versions and available devices. The setup below installs tools on the machine. Product worktrees use their existing dependencies.

## Web setup

Install Google Chrome from https://www.google.com/chrome/. Use Node 20 or newer. With Node 24.22.2 installed through nvm, run these commands from the test shell.

```sh
. "$HOME/.agents/mergecraft/e2e/versions.conf"
export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"
npm install -g @playwright/cli@"$PLAYWRIGHT_CLI_VERSION"
```

Ensure Git ignores `.flow/` in the test worktree before creating seeds. Run `~/.agents/mergecraft/e2e/pw t1 open http://127.0.0.1:3000/`. Keep the same run ID for later commands, such as `pw t1 screenshot` and `pw t1 close` (using the same wrapper path). The screenshot command prints the generated path under `.flow/test/evidence/t1/`. The shared config uses isolated headless Chrome with fake mic and camera input. Its loopback origin allowlist and Chrome resolver rule guard against accidental calls to remote hosts. They are not a security boundary and the resolver rule does not cover IP literals. Use an absolute path to the wrapper in the Mergecraft task worktree when testing changes before installation.

For raw CDP or cases that need Puppeteer, import `launch` and `applySeed` from `~/.agents/mergecraft/e2e/harness.mjs`, using the expanded path in Node. `launch({worktree, run})` uses that worktree's Puppeteer and returns `{browser, page, dir}`. Close the browser in a `finally` block. See the [Tester rules](../tester.md) for selectors, waits, seed handling and evidence.

## Mobile setup

Install JDK 17. On macOS, tell the test shell where Java is and add its binaries to the PATH.

```sh
export JAVA_HOME="$(/usr/libexec/java_home -v 17)"
export PATH="$JAVA_HOME/bin:$PATH"
```

Install Maestro 2.13.0 from https://github.com/mobile-dev-inc/maestro/releases/tag/cli-2.13.0. To install a fresh copy without edits to shell profiles, extract the pinned distribution from a temporary directory.

```sh
. "$HOME/.agents/mergecraft/e2e/versions.conf"
maestro_tmp="$(mktemp -d)"
curl -fLsS "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip" -o "$maestro_tmp/maestro.zip" &&
  unzip -q "$maestro_tmp/maestro.zip" -d "$maestro_tmp" &&
  test ! -e "$HOME/.maestro" &&
  mv "$maestro_tmp/maestro" "$HOME/.maestro"
export PATH="$HOME/.maestro/bin:$PATH"
```

If Maestro is already installed, use the same pinned release to update it through the existing installation method. Delete the temporary download after installation.

For Android, install SDK platform-tools, emulator, cmdline-tools and the API 37.1 Google Play 16 KB ARM64 system image in Android Studio. Set `ANDROID_HOME` to the SDK location and create the AVD once.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
printf "no\n" | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd -n mergecraft-e2e -k "system-images;android-37.1;google_apis_playstore_ps16k;arm64-v8a" -d pixel_9
emulator -list-avds
emulator -avd mergecraft-e2e
```

For iOS, install Xcode. In Xcode Settings → Components, download the iOS 27.0 runtime. List runtimes and available devices, then boot the iPhone 18 Pro Max on that runtime by its device ID.

```sh
xcrun simctl list runtimes
xcrun simctl list devices available
xcrun simctl boot <device-id>
```

Use `maestro --device <device-id> test .flow/test/maestro/login.yaml --test-output-dir .flow/test/evidence/t1/maestro` for a recorded flow. On a failure rerun, add `--debug-output .flow/test/evidence/t1/maestro/debug`. Flutter's `Semantics(identifier: 'submit')` and React Native's `testID="submit"` map to Maestro's `id: submit`. For apps without identifiers, use visible text or accessibility text.

The owner can optionally register Maestro MCP for interactive exploration.

```sh
claude mcp add --scope user maestro -- "$HOME/.maestro/bin/maestro" mcp
codex mcp add maestro -- "$HOME/.maestro/bin/maestro" mcp
```

To bump a pin, update [versions.conf](versions.conf), install the new version, run `mergecraft doctor`, and rerun the plan's W0 web capability checks.
