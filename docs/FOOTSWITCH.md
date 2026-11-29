# Footswitch support

KindlingControl can be driven by a Bluetooth pedal (issue #10): switch presets and banks, turn effect blocks on and off, and switch the tuner, while the app stays connected to the amp. Users set it up in **Settings → Footswitch…**; the user guide's [Footswitch](../src/guide/index.html#footswitch) section is the user-facing description.

Status: tested against the simulated amp and fake Bluetooth APIs only. Behaviour with real pedals is **unverified**.

## Supported pedals

| Kind | How it reaches the app | Platforms |
|---|---|---|
| Keyboard-style (HID): page turners, [Ignitron](https://github.com/stangreg/Ignitron) in Keyboard mode, pedals in keyboard mode | Paired in the OS as a keyboard; the app listens to `keydown` | all (web, desktop, Android, iOS) |
| Bluetooth LE MIDI | The app connects to the pedal itself, next to the amp, over the BLE MIDI service | all: Web Bluetooth in browsers and the desktop app, `@capacitor-community/bluetooth-le` in the native apps |
| Positive Grid Spark Control | not supported yet: its protocol isn't documented. A capture (see [CAPTURE.md](CAPTURE.md)) is the first step. | – |

Web MIDI isn't used: the Android and iOS web views don't implement it, and a pedal the OS has paired as a MIDI device usually won't accept a second connection. So BLE MIDI pedals must **not** be paired in the system settings.

## Inputs and actions

`src/app/footswitch.js` (no DOM; tests in `test/footswitch.test.js`) turns presses into input ids:

- `key:<key>`: `KeyboardEvent.key`, lower-cased if it's one character (`key:a`, `key:1`, `key:PageDown`). Ignored: auto-repeat, Ctrl/Alt/Meta combinations, Tab, Enter, Escape, Space, modifier keys, typing in a text field, and arrow/Page/Home/End keys while a knob (range input) or a tab has focus. Key presses only count while **Use key presses from a pedal** is on and no dialog is open.
- `midi:note:<ch>:<n>` (Note On, velocity > 0), `midi:cc:<ch>:<n>` (Control Change, value ≥ 64), `midi:pc:<ch>:<n>` (Program Change); channel 0–15. Releases don't count, so a momentary switch sending 127 then 0 fires once; a latching switch that alternates 127/0 fires on every other press.

The same input twice within 120 ms counts once (switch bounce).

Actions: presets 1–4 of the current bank, next/previous preset (wrapping over all the amp's slots), next/previous bank (Spark 2), on/off for the gate, comp/wah, drive, modulation/EQ, delay and reverb blocks (found by slot, so a reordered chain still works), and the tuner.

## Default buttons

| Input | Action | Why |
|---|---|---|
| `1`–`4` | Preset 1–4 | Ignitron Keyboard mode, short press on Preset 1–4 |
| `5` / `6` | Previous / next bank | Ignitron Bank down / Bank up |
| `A`–`D` | Drive, modulation, delay, reverb on/off | Ignitron long press on Preset 1–4 |
| Left/Up arrow, Page Up | Previous preset | page turners |
| Right/Down arrow, Page Down | Next preset | page turners |

Users change them with **Learn** (the next press is bound to that action; an input does only one thing, so learning it moves it). The mapping and the switch are stored in localStorage under `kindling-control.footswitch.v1`.

## BLE MIDI

`src/app/midi-pedal.js` connects to service `03B80E5A-EDE8-4B33-A751-6CE34EC4C700`, reads characteristic `7772E5DB-3868-4112-A1A9-F2669D106BF3` once (some pedals start pairing on that read), and subscribes to its notifications. `parseBleMidi()` decodes the packets: a header byte, then timestamp + status + data per message, with running status; SysEx and system common messages are skipped.

With `?mock`, a simulated pedal (`window.mockPedal`) replaces it: `mockPedal.cc(80)`, `mockPedal.note(60)`, `mockPedal.program(2)` send a press once it's "connected" from the Footswitch settings.
