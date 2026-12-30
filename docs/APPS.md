# Building the apps

Every platform runs the same UI and protocol code from `src/`. Only the Bluetooth transport changes:

| Platform | Shell | Bluetooth |
|---|---|---|
| Web (Chrome / Edge) | none (`npm run serve` or Cloudflare) | Web Bluetooth (`transport-ble.js`) |
| Windows / macOS / Linux | Electron (`desktop/`) | Chromium's Web Bluetooth, with our own device picker |
| Android | Capacitor (`android/`) | native, via `@capacitor-community/bluetooth-le` (`transport-capacitor.js`) |
| iPad / iPhone | Capacitor (`ios/`) | native CoreBluetooth, same plugin |

The app picks the transport at runtime: native plugin if present, otherwise Web Bluetooth.
The native apps also use three official Capacitor plugins, reached through `window.Capacitor.Plugins` like the Bluetooth one (`src/app/native.js`):

- `@capacitor/filesystem` + `@capacitor/share`: **Export**. The Android and iOS web views ignore `<a download>` with a `blob:` URL (Capacitor has no download handler), so the file is written to the cache folder (already in `file_paths.xml`) and opened in the share sheet.
- `@capacitor/preferences`: **My presets**. The OS can clear a web view's `localStorage`, so the library is kept in Preferences (SharedPreferences / UserDefaults) behind a synchronous cache; on the first launch it copies an existing `localStorage` library over. The browser and desktop app keep using `localStorage`.

After adding or updating a plugin, run `npx cap sync` and commit the regenerated `android/capacitor.settings.gradle`, `android/app/capacitor.build.gradle` and `ios/App/CapApp-SPM/Package.swift`.

Every transport rejects `write()` with `Error('not connected')` until `connect()` has finished, and the app runs one Connect attempt at a time (the button is disabled while it runs).

iPad is the reason the native apps exist. Every browser on iOS/iPadOS uses WebKit, which has no Web Bluetooth, so a web page can't reach the amp there.

Tagged releases are built by CI (web, Android, desktop). See [RELEASING.md](RELEASING.md). The steps below are for building on your own machine.

First, once:

```sh
npm install
```

`npm install` prints deprecation warnings and around 18 *moderate* audit findings. They all come from inside the build tools (electron-builder and the Capacitor CLI) and aren't fixable from this project. None of that code ships in any app, and none of them can be triggered by building your own project. `npm audit --omit=dev` covers what actually ships and reports 0. Don't run `npm audit fix --force`: it downgrades both tools several major versions and breaks the builds. **High** or **critical** findings are a different matter, especially in `electron`, because Electron ships inside the desktop app. Bump it when one appears.

## Desktop (Electron)

```sh
npm run desktop          # run against a real amp
npm run desktop:mock     # run against the simulated amp
npm run desktop:dist     # build an installer for the current OS into dist/
```

`desktop:dist` produces a `.dmg` on macOS, an NSIS `.exe` installer on Windows, and an `AppImage` plus `.deb` on Linux. Build each OS on that OS. Each platform's notes:

* **macOS:** the app declares `NSBluetoothAlwaysUsageDescription`, and macOS asks for Bluetooth permission on the first connect. To give the app to anyone else you'll need to sign and notarize it with an Apple Developer ID (see electron-builder's `mac.identity` and `notarize` options). Unsigned builds only run on your own Mac after right-click → Open.
* **Windows:** works with the built-in Bluetooth stack on Windows 10 and 11. Unsigned installers trigger a SmartScreen warning.
* **Linux:** needs BlueZ. Chromium keeps Web Bluetooth behind a flag on Linux, so the app turns on just that feature (`--enable-features=WebBluetooth`) rather than every experimental web platform feature. Checked with Chromium 158 in a headless test (the API appears and reaches the Bluetooth adapter check); **unverified** with a real amp on Linux.

Only one copy of the desktop app runs at a time (`app.requestSingleInstanceLock()`): two windows would fight over the same amp, so starting it again brings the open window to the front.

The app pages (`src/index.html`, `src/console.html`) carry a strict Content-Security-Policy meta tag: scripts and styles only from the app itself, no inline script or style, and network requests only to the app, the error-report endpoint and GitHub's API (the update check). `test/csp.test.js` checks it. If you add a `fetch()` to another host, add it to `connect-src` too. A meta policy only covers what comes after it, so it sits before the app's script and stylesheet. Capacitor's Android bridge is injected as an inline script straight after `<head>`, ahead of the policy, so it still runs; the iOS bridge is a native user script, which CSP doesn't apply to. **Unverified** on a phone so far: check Connect in the debug APK.

The zero-effort alternative on desktop is the web version in Chrome or Edge, using *Install app* from the address bar. It gets its own window and Dock/Start-menu icon, and needs no Electron.

## Android (Capacitor)

Needs [Android Studio](https://developer.android.com/studio). It provides the SDK and the JDK.

```sh
npm run android          # copies src/ into the project and opens Android Studio
```

In Android Studio, press **Run** with your phone or tablet plugged in (USB debugging on). To share an APK: *Build → Build App Bundle(s) / APK(s) → Build APK(s)*.

For a signed release (`.apk` and the `.aab` Google Play needs) from the command line, use `npm run release:android`; see [Building Android locally](RELEASING.md#building-android-locally). It needs JDK 21+ and your own keystore.

**Two build flavours** (`android/app/build.gradle`, dimension `distribution`): `direct` is the APK on GitHub Releases, `play` is the bundle for Google Play. They differ only in the in-app updater (see [In-app updates](#in-app-updates)): `direct` adds `src/direct/` (`AppUpdaterPlugin` and the `REQUEST_INSTALL_PACKAGES` permission), `play` has neither, because Google Play doesn't allow apps to update themselves or ask for that permission to do it. Android Studio shows both under *Build Variants*; `directDebug` is the one to run. `tools/release-android.sh` builds `assembleDirectRelease` (the `.apk`) and `bundlePlayRelease` (the `.aab`).

Permissions: on Android 12+ the app asks only for *Nearby devices*. It declares `neverForLocation`, so there's no location prompt. Android 11 and older ask for location, because the OS requires it for BLE scans.

## iPad / iPhone (Capacitor)

Needs a Mac with Xcode. No CocoaPods: Capacitor 8 uses Swift Package Manager.

```sh
npm run ios              # copies src/ into the project and opens Xcode
```

In Xcode:

1. Select the **App** target → *Signing & Capabilities* → choose your **Team**. A free Apple ID works for installing on your own devices; those builds expire after 7 days.
2. Plug in the iPad, select it as the run destination, and press **Run**.
3. The first time, approve the developer certificate on the iPad: *Settings → General → VPN & Device Management*.

The project is already universal (iPhone + iPad, all orientations). Getting it to friends via TestFlight or the App Store needs a paid Apple Developer account.

To check that it compiles without opening Xcode or signing anything, run `npm run release:ios` (an unsigned iOS Simulator build in `out/`). CI runs the same script on PRs and release tags; see [RELEASING.md](RELEASING.md#ios-builds).

## In-app updates

The desktop app and the Android APK from GitHub Releases can check for, download and install new versions (user guide: `#updates`). Google Play and the App Store update their own apps, so the Play build and iOS never show it; neither do the browser, dev builds (`VERSION` is `'dev'`), an unpackaged `npm run desktop` or `?mock`.

* **Check** (`src/app/updates.js`, shared, DOM-free): one unauthenticated `GET https://api.github.com/repos/bluedog-consulting/kindling-control-spark-amps/releases?per_page=20` (in `connect-src`), at most once a day if **Check automatically, once a day** is on (default on; Settings → Updates; localStorage `kindling-control.updates.v1` = `{auto, lastCheck, skipped}`), or when the user presses **Check for updates**. It picks the newest final release (no drafts or pre-releases) newer than `VERSION` that has this platform's file, because a release only rebuilds the apps that changed. The file must have GitHub's SHA-256 `digest`, or it's skipped. The dialog offers **Download and install**, **Later** or **Skip this version** (a manual check still shows a skipped one). Downloading and installing are separate steps (`download()`, `install()`): closing the dialog during a download lets it finish but installs nothing (reopening it shows the running download), a failed install forgets the file so the next press downloads it again, and install error messages carry no file names or paths (they can go into error reports) (a toast says it's ready; the next **Install** uses the checked file). An automatic check never opens its dialog over another one; it waits for that one to close. The live region announces state changes only; the byte count isn't live.
* **Desktop** (`desktop/updater.js`, IPC `update:info`/`update:download`/`update:install` in `main.js`, `kindlingDesktop.updates` in the preload): the main process only downloads URLs that are exactly this repo's `releases/download/<tag>/<file>` (one tag segment, no `/`, `%`, `?` or `#` after it, so no dot segments lead to another repo) with a release file name of the right kind. It streams through `pipeline()` (write errors fail the download), hashes while it downloads (`net.fetch`), deletes the file on a mismatch, saves to the user's own `userData/updates` folder, emptied before each download (Downloads for `.deb`/`.dmg`, never emptied), and re-hashes the file just before installing it, which only takes the file it just checked. Windows (NSIS): runs the installer detached and quits only once it has started (a blocked launch is shown as an error). Linux AppImage (`APPIMAGE` is set and the executable runs from inside `APPDIR`, since both variables leak into child processes): copies the new file next to the old one, `chmod 755`, renames it over the running AppImage and relaunches. `.deb` and `.dmg`: saved to Downloads and opened with `shell.openPath` (the system installer). macOS isn't built in CI yet, so no `.dmg` is offered until it is.
* **Android** (`android/app/src/direct/.../AppUpdaterPlugin.java`, Capacitor plugin `AppUpdater`, `direct` flavour only): `info()` says unavailable if Google Play installed the app or the build is debuggable (PR test APKs are debug-signed and could never install a release); `download()` takes only this repo's `releases/download/<tag>/<…-android.apk>` URLs (same no-dot-segment rule), hashes on a background thread (progress events), and checks the APK is this package with a higher `versionCode`; `install()` opens the system installer through the existing FileProvider, or, when the user hasn't allowed installs from this app yet, opens that settings screen and returns `permission` (the downloaded file is kept, so pressing Install again doesn't download it twice). Android itself refuses an APK signed with a different key, so a debug-signed build can't update to a release build (or the other way round).

Tested with fakes only (`test/updates.test.js`, `test/desktop-updater.test.js`); the Android flavours were compiled, but the install paths are **unverified** on real Windows, Linux and Android installs.

## After changing the web code

`src/` is copied into the native projects, so after edits run:

```sh
npx cap sync             # or npm run android / npm run ios, which sync first
```

Electron and the web version read `src/` directly; just reload.

## App icons and splash screens

Every platform's icons are generated from the logo SVGs in `assets/logo/concepts/<concept>/`. Each concept has an `icon.svg` (full-bleed 1024 tile) and a `foreground.svg` (transparent, for Android adaptive icons). The current concept is `CONCEPT` in `tools/build-icons.js` ("pick", the Pick Flame: a guitar pick holding a flame over kindling).

```sh
npm run icons              # regenerate everything from the current concept
npm run icons -- kindling  # try another concept: kindling, knob, monogram, necks, amp, pick
```

The script writes, and you commit:

| Platform | Files |
|---|---|
| Web | `src/icon.svg` (favicon), `src/icons/icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` |
| Desktop | `build/icon.png` (Windows/Linux), `build/icon-mac.png` (macOS template with margin and shadow) |
| Android | `mipmap-*/ic_launcher*.png` (legacy, round, adaptive foreground), the `ic_launcher_background` colour, `drawable*/splash.png` |
| iOS | `AppIcon-512@2x.png` (opaque, 1024), `Splash.imageset/*.png` |

Run `npx cap sync` afterwards so the native projects pick up the new web icons.

## Troubleshooting the connection

Every Bluetooth step is logged in the **Console** tab (lines starting `bluetooth:`), and errors name the step that failed. That makes it easy to tell whether it was the GATT connect, finding the service, starting notifications, or a write.

* **"GATT operation failed for unknown reason"** (`NotSupportedError`, common on macOS): the app now writes without response, like Ignitron does. It falls back to the other write mode by itself, and it retries starting notifications once. If it still fails, note which step the Console names.
* **The amp only accepts one app at a time.** Close the official Spark app on your phone, or turn off Bluetooth on the phone, before connecting.
* **"Paired" in the chooser** just means the OS already knows the amp, for example from Bluetooth audio. That's fine. If connecting keeps failing on a Mac, try disconnecting the Spark as an *audio* device in System Settings → Bluetooth (don't forget it) and connect again.
* **macOS:** Chrome needs Bluetooth permission under System Settings → Privacy & Security → Bluetooth.
* `chrome://bluetooth-internals` shows what Chrome sees: services, characteristics and their properties.
