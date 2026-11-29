# Stack review, 29 November 2026

A point-in-time review of the KindlingControl stack across its three repositories: this app repo, the website (`kindling-control-website`) and the private store repo. It was done with an evidence-based scoring method (weighted categories, a three-year cost estimate and a sensitivity check). Versions, prices and support dates below are as of this date. Re-check them before acting on this file later.

**Verdict: keep the stack.** Plain-JS web app in Electron (desktop) and Capacitor (Android, iOS) shells, with the backend on Cloudflare Workers, D1 and Email Service. It wins clearly for a project with one maintainer, and it fits the planned iOS app. Confidence: medium (71%). The ranking holds when any one weight moves by 50% either way.

## Options compared

| Option | Weighted score | 3-year cost (estimate) |
|---|---|---|
| **Stay:** vanilla JS + Electron + Capacitor | **84.6** | ~$17k |
| Rewrite in React Native (Expo), Electron kept for desktop | 68.2 | ~$82k |
| Replace Electron with Tauri 2, keep Capacitor | 60.8 | ~$44k |

Weights: developer experience 25, ecosystem 15, learning curve 15, performance 10, documentation 10, community 10, enterprise readiness 10, scalability 5. Developer experience and learning curve are weighted highest because there is one maintainer and JavaScript is the preferred language.

Why the alternatives lose:

- **Tauri 2:** the system web views (WKWebView, WebKitGTK) have no Web Bluetooth, so desktop would need a second Bluetooth transport written in Rust. The main Bluetooth plugin, `tauri-plugin-blec`, last released 0.3.6 on 24 January 2025 and gets about 395 downloads a month.
- **React Native:** a full rewrite of the UI, plus a bundler and a native build chain, against the "no build step" rule for `src/`. Desktop and the browser would still need Electron, so you'd end up with two UIs.

Cost assumptions: one maintainer at a notional $100/hour, Workers Paid at $5/month, the Apple Developer Program at $99/year, and migration estimates of about 120 hours for Tauri and about 400 hours for React Native. All hours are estimates, not measurements.

## Findings by layer

| Layer | Finding |
|---|---|
| App core (`src/`, ES modules, no build) | **Keep.** The DOM-free protocol library, the simulated amp and the `node:test` suite are the project's biggest asset. One codebase serves every platform, and the website reuses `src/spark/` directly. |
| Desktop (Electron) | **Keep. Upgraded to 45.3.2 in the same change as this review** (from 44.9.3). Electron 44 support ends 2 March 2027 and Electron 45 support ends 27 April 2027. Electron ships a major every 8 weeks and supports the latest three. Dependabot only covers GitHub Actions, so nothing reminds you; plan the next bump (46) for about March 2027. macOS is still missing from the CI desktop matrix. |
| Android (Capacitor 8.5.3, `@capacitor-community/bluetooth-le` 8.3.0) | **Keep.** This is the current major. Capacitor 9 is expected around the end of 2026: give it time to settle, then upgrade the Bluetooth plugin together with it, since plugin majors track Capacitor majors. |
| Backend (Workers, D1, Email Service) | **Keep.** Two small Workers and two D1 databases, using a tiny fraction of the included limits. The D1 free tier allows 5M rows read and 100k written a day; Workers Paid includes 10M requests a month. The only hard limit, 10 GB per D1 database, is nowhere near. |
| Release and CI | **Keep.** Mature for a solo project: a tag-driven plan, per-app builds, the docs rule and pinned Actions. The gap is that only mocks and the iOS Simulator run in CI, which can't be avoided for Bluetooth. |

## iOS fit

- **The stack fits iOS.** Capacitor is the only way to reach the amp on iPad, because WebKit has no Web Bluetooth. The `ios/` project already uses Swift Package Manager and already adopts the UIScene lifecycle (`SceneDelegate.swift`). Capacitor 8.5 requires UIScene for builds made with Xcode 27 for iOS 27. The project also sets `NSBluetoothAlwaysUsageDescription`.
- **Testing gap.** The iOS Simulator has no Bluetooth (the plugin rejects `initialize` with "BLE unsupported"), so the CI build only proves the app compiles. Before every TestFlight upload, smoke-test on a real iPad: connect, change a preset, turn a knob, and reconnect after sleep.
- **Plugin differences.** On iOS, `requestDevice` shows an alert by default; `displayMode: 'list'` gives a picker closer to Android's. Pairing and bonding calls aren't available on iOS, but the app doesn't use them.
- **Background.** No `bluetooth-central` background mode is set, so the link drops when the app goes to the background. That's fine for a foreground controller. Make reconnecting on return smooth, and say so in the guide.
- **App Review (guideline 4.2, minimum functionality).** Low risk: the app does something a website can't do on iOS (Bluetooth to hardware) and uses the native share sheet and storage. Reviewers won't have a Spark amp, so give them review notes and a short video; a reviewer demo using the simulated amp is an option. The Buy me a coffee link is already hidden in the native apps.

## Electron 45 upgrade notes

Electron 45.3.2 was the newest 45.x at least 14 days old (published 13 November 2026), per the pinning rule. Checked against the [45.0 breaking changes](https://www.electronjs.org/docs/latest/breaking-changes):

- Sandboxed preloads lose the `events`/`timers`/`url` shims and the `Buffer`/`setImmediate` globals. `desktop/preload.cjs` only uses `require('electron')` and `process.platform`, so it isn't affected.
- `window.open` children whose sandbox state differs from their opener get their own process. The guide and Console windows are sandboxed like the main window, so the Console pop-out (which moves live nodes between windows) still shares the process.
- Nothing in the release mentions Web Bluetooth, `select-bluetooth-device`, `protocol.handle` or the `enable-features` switch.
- 32-bit Windows builds are gone (the app only built x64), and macOS 13 is still the minimum.

The upgrade was checked under Xvfb on Linux with the simulated Spark GO: the app connects, the knobs render, the desktop bridge is exposed, and the Console pops out with its log. A real amp and macOS/Windows weren't tested.

## Next steps

1. Smoke-test the Electron 45 desktop build with a real amp on macOS and Windows.
2. Write an iPad real-device checklist and an App Review notes template before the first TestFlight build.
3. Decide whether to use `displayMode: 'list'` on iOS.
4. Revisit this review when Capacitor 9 ships, and plan Electron 46 for about March 2027.

## Sources

- [Capacitor 8.5 released](https://ionic.io/blog/capacitor-8-5-released) (Ionic, 31 July 2026)
- [capacitor-community/bluetooth-le](https://github.com/capacitor-community/bluetooth-le) (read November 2026)
- [Electron support dates](https://endoflife.date/electron) (updated 25 November 2026) and [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) (Cloudflare, October–November 2026)
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) (Cloudflare, November 2026)
- [tauri-plugin-blec](https://lib.rs/crates/tauri-plugin-blec) (lib.rs, read November 2026)
- [App Store guideline 4.2 and web-view apps](https://www.mobiloud.com/blog/app-store-review-guidelines-webview-wrapper) (vendor blog, secondary source)
- The interactive version of this review, with weight sliders: [artifact](https://claude.ai/artifact/Q9mFj67uDbpmQ64Fe5MGgE) (private to the maintainer)
