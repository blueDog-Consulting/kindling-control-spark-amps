import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Footswitch,
  ACTIONS,
  LAYOUTS,
  DEFAULT_BINDINGS,
  STORAGE_KEY,
  MIDI_SERVICE,
  MIDI_CHAR,
  keyInput,
  parseBleMidi,
  midiInput,
  describeInput,
  stepSlot,
  findSlotBlock,
} from '../src/app/footswitch.js';
import { BleMidiPedal, MockMidiPedal } from '../src/app/midi-pedal.js';
import { slotOf, SLOT_ORDER } from '../src/spark/effects.js';

const memoryStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m };
};

// ---- key presses ----------------------------------------------------------------------------

test('keyInput: letters are case-insensitive, named keys keep their name', () => {
  assert.equal(keyInput({ key: 'A' }), 'key:a');
  assert.equal(keyInput({ key: 'a' }), 'key:a');
  assert.equal(keyInput({ key: '1' }), 'key:1');
  assert.equal(keyInput({ key: 'PageDown' }), 'key:PageDown');
});

test('keyInput: ignores repeats, shortcuts and reserved keys', () => {
  assert.equal(keyInput({ key: 'a', repeat: true }), null);
  assert.equal(keyInput({ key: 'r', ctrlKey: true }), null);
  assert.equal(keyInput({ key: 'r', metaKey: true }), null);
  assert.equal(keyInput({ key: 'r', altKey: true }), null);
  for (const key of ['Tab', 'Enter', 'Escape', ' ', 'Shift']) assert.equal(keyInput({ key }), null, key);
});

test('keyInput: typing in a text field never counts; a knob keeps its arrow keys but not "1"', () => {
  assert.equal(keyInput({ key: '1' }, { tag: 'INPUT', type: 'text' }), null);
  assert.equal(keyInput({ key: '1' }, { tag: 'INPUT', type: '' }), null);
  assert.equal(keyInput({ key: '1' }, { tag: 'TEXTAREA' }), null);
  assert.equal(keyInput({ key: '1' }, { tag: 'SELECT' }), null);
  assert.equal(keyInput({ key: '1' }, { tag: 'DIV', editable: true }), null);
  // after touching a knob (a range input) the Ignitron's keys must still work
  assert.equal(keyInput({ key: '1' }, { tag: 'INPUT', type: 'range' }), 'key:1');
  assert.equal(keyInput({ key: 'ArrowLeft' }, { tag: 'INPUT', type: 'range' }), null);
  assert.equal(keyInput({ key: 'ArrowRight' }, { tag: 'BUTTON', role: 'tab' }), null);
  assert.equal(keyInput({ key: 'ArrowRight' }, { tag: 'BODY' }), 'key:ArrowRight');
});

// ---- BLE MIDI -----------------------------------------------------------------------------------

test('parseBleMidi: one Control Change', () => {
  assert.deepEqual(parseBleMidi(Uint8Array.from([0x80, 0x80, 0xb0, 0x50, 0x7f])), [[0xb0, 0x50, 0x7f]]);
});

test('parseBleMidi: several messages, with and without timestamps (running status)', () => {
  // header, ts, Note On ch1 60 100, running status 62 100 (no ts), ts, running 64 0, ts, Program Change ch2 5
  const pkt = [0x81, 0x82, 0x90, 60, 100, 62, 100, 0x83, 64, 0, 0x84, 0xc1, 5];
  assert.deepEqual(parseBleMidi(Uint8Array.from(pkt)), [
    [0x90, 60, 100],
    [0x90, 62, 100],
    [0x90, 64, 0],
    [0xc1, 5],
  ]);
});

test('parseBleMidi: skips SysEx and system common, keeps real-time, survives junk', () => {
  const pkt = [0x80, 0x80, 0xf0, 0x7e, 0x01, 0x02, 0x80, 0xf7, 0x80, 0xf8, 0x80, 0xf2, 0x10, 0x20, 0x80, 0xb3, 7, 100];
  assert.deepEqual(parseBleMidi(Uint8Array.from(pkt)), [[0xf8], [0xb3, 7, 100]]);
  assert.deepEqual(parseBleMidi(Uint8Array.from([0x00, 0x80, 0xb0, 1, 2])), [], 'header must have the top bit set');
  assert.deepEqual(parseBleMidi(Uint8Array.from([0x80])), []);
  assert.deepEqual(parseBleMidi(Uint8Array.from([0x80, 0x80, 0xb0, 1])), [], 'cut-off message');
  assert.deepEqual(parseBleMidi(Uint8Array.from([0x80, 0x10, 0x20])), [], 'data without a status');
  assert.deepEqual(parseBleMidi(null), []);
});

test('midiInput: presses count, releases do not', () => {
  assert.equal(midiInput([0xb0, 80, 127]), 'midi:cc:0:80');
  assert.equal(midiInput([0xb0, 80, 64]), 'midi:cc:0:80');
  assert.equal(midiInput([0xb0, 80, 0]), null);
  assert.equal(midiInput([0x92, 60, 100]), 'midi:note:2:60');
  assert.equal(midiInput([0x92, 60, 0]), null, 'Note On with velocity 0 is a release');
  assert.equal(midiInput([0x82, 60, 64]), null, 'Note Off');
  assert.equal(midiInput([0xc0, 3]), 'midi:pc:0:3');
  assert.equal(midiInput([0xf8]), null);
});

test('describeInput', () => {
  assert.equal(describeInput('key:a'), 'Key A');
  assert.equal(describeInput('key:PageDown'), 'Key Page Down');
  assert.equal(describeInput('key:F5'), 'Key F5');
  assert.equal(describeInput('midi:cc:0:80'), 'MIDI CC 80, channel 1');
  assert.equal(describeInput('midi:pc:15:3'), 'MIDI program 3, channel 16');
});

// ---- mapping --------------------------------------------------------------------------------------

test('the default layout drives Ignitron in Keyboard mode', () => {
  const ran = [];
  const fs = new Footswitch({ run: (a) => ran.push(a) });
  assert.equal(fs.enabled, false, 'key presses are off until the user turns them on');
  assert.equal(fs.handle('key:1'), null);
  fs.enabled = true;
  for (const k of ['1', '2', '3', '4', '5', '6', 'a', 'b', 'c', 'd']) fs.handle(`key:${k}`);
  assert.deepEqual(ran, ['preset1', 'preset2', 'preset3', 'preset4', 'bankDown', 'bankUp', 'toggle:drive', 'toggle:mod', 'toggle:delay', 'toggle:reverb']);
  assert.equal(fs.handle('key:z'), null, 'unbound keys do nothing');
});

test('every layout binds only known actions, and toggles name real slots', () => {
  const ids = new Set(ACTIONS.map((a) => a.id));
  for (const [name, layout] of Object.entries(LAYOUTS)) {
    for (const [input, action] of Object.entries(layout.bindings)) assert.ok(ids.has(action), `${name}: ${input} -> ${action}`);
  }
  for (const a of ACTIONS.filter((x) => x.id.startsWith('toggle:'))) assert.ok(SLOT_ORDER.includes(a.id.slice(7)), a.id);
  assert.deepEqual(DEFAULT_BINDINGS, { ...LAYOUTS.ignitron.bindings, ...LAYOUTS.pageTurner.bindings });
});

test('MIDI presses work without the keyboard switch; learn binds the next press', async () => {
  const ran = [];
  const fs = new Footswitch({ run: (a, input) => ran.push([a, input]) });
  assert.equal(fs.handle('midi:cc:0:80', 'midi'), null, 'nothing bound yet');
  const learned = fs.learn('presetNext');
  assert.equal(fs.learning, 'presetNext');
  assert.equal(fs.handle('midi:cc:0:80', 'midi'), 'learned');
  assert.equal(await learned, 'midi:cc:0:80');
  assert.equal(fs.learning, null);
  assert.deepEqual(ran, [], 'the press that is learned does not also run');
  assert.equal(fs.handle('midi:cc:0:80', 'midi'), 'presetNext');
  assert.deepEqual(ran, [['presetNext', 'midi:cc:0:80']]);
});

test('learning takes keys even while key presses are off, and rebinding moves a button', async () => {
  const fs = new Footswitch();
  const p = fs.learn('tuner');
  fs.handle('key:1', 'key');
  assert.equal(await p, 'key:1');
  assert.equal(fs.bindings['key:1'], 'tuner');
  assert.deepEqual(fs.inputsFor('preset1'), [], 'key 1 no longer selects preset 1');
  fs.clear('tuner');
  assert.deepEqual(fs.inputsFor('tuner'), []);
});

test('cancelLearn resolves with null and binds nothing', async () => {
  const fs = new Footswitch();
  const p = fs.learn('tuner');
  fs.cancelLearn();
  assert.equal(await p, null);
  fs.enabled = true;
  assert.equal(fs.handle('key:1'), 'preset1');
  assert.throws(() => fs.learn('nope'));
  assert.throws(() => fs.bind('bogus', 'tuner'));
  assert.throws(() => fs.applyLayout('nope'));
});

test('the same button twice within the debounce time counts once', () => {
  let t = 0;
  const ran = [];
  const fs = new Footswitch({ run: (a) => ran.push(a), now: () => t, debounceMs: 120 });
  fs.enabled = true;
  fs.handle('key:1');
  t = 50;
  fs.handle('key:1');
  fs.handle('key:2');
  t = 300;
  fs.handle('key:2');
  assert.deepEqual(ran, ['preset1', 'preset2', 'preset2']);
});

test('the mapping and the switch are saved, and junk in storage is dropped', () => {
  const storage = memoryStorage();
  const a = new Footswitch({ storage });
  a.enabled = true;
  a.bind('midi:note:0:60', 'toggle:delay');
  const b = new Footswitch({ storage });
  assert.equal(b.enabled, true);
  assert.equal(b.bindings['midi:note:0:60'], 'toggle:delay');

  const junk = memoryStorage({ [STORAGE_KEY]: JSON.stringify({ enabled: 'yes', bindings: { 'key:1': 'preset1', 'evil:x': 'preset2', 'key:2': 'rm -rf' } }) });
  const c = new Footswitch({ storage: junk });
  assert.equal(c.enabled, false);
  assert.deepEqual(c.bindings, { 'key:1': 'preset1' });

  const broken = new Footswitch({ storage: memoryStorage({ [STORAGE_KEY]: '{not json' }) });
  assert.deepEqual(broken.bindings, DEFAULT_BINDINGS);
  broken.reset();
  assert.deepEqual(broken.bindings, DEFAULT_BINDINGS);
});

test('applyLayout adds a layout on top of custom buttons', () => {
  const fs = new Footswitch();
  fs.clear('presetNext');
  fs.clear('presetPrev');
  fs.bind('midi:cc:0:1', 'tuner');
  fs.applyLayout('pageTurner');
  assert.equal(fs.bindings['key:PageDown'], 'presetNext');
  assert.equal(fs.bindings['midi:cc:0:1'], 'tuner');
});

test('change events fire for the settings UI', () => {
  const fs = new Footswitch();
  let n = 0;
  fs.addEventListener('change', () => n++);
  fs.enabled = true;
  fs.learn('tuner');
  fs.cancelLearn();
  assert.equal(n, 3);
});

// ---- helpers the app uses to carry actions out --------------------------------------------------

test('stepSlot wraps around the amp\'s slots', () => {
  assert.equal(stepSlot(0, 1, 4), 1);
  assert.equal(stepSlot(3, 1, 4), 0);
  assert.equal(stepSlot(0, -1, 4), 3);
  assert.equal(stepSlot(7, 1, 8), 0);
  assert.equal(stepSlot(0x7f, 1, 4), 0, 'from the temporary slot, next is the first preset');
  assert.equal(stepSlot(null, -1, 4), 3, 'and previous is the last');
});

test('findSlotBlock finds the block by its slot, not its position', () => {
  const preset = { pedals: [{ name: 'bias.noisegate' }, { name: 'LA2AComp' }, { name: 'Booster' }, { name: 'RolandJC120' }, { name: 'Cloner' }, { name: 'DelayMono' }, { name: 'bias.reverb' }] };
  assert.equal(findSlotBlock(preset, 'drive', slotOf), 2);
  assert.equal(findSlotBlock(preset, 'reverb', slotOf), 6);
  const reordered = { pedals: [preset.pedals[5], ...preset.pedals.slice(0, 5)] };
  assert.equal(findSlotBlock(reordered, 'delay', slotOf), 0);
  assert.equal(findSlotBlock(null, 'drive', slotOf), -1);
});

// ---- the BLE MIDI connection ---------------------------------------------------------------------

function fakeWebBluetooth() {
  const listeners = {};
  const ch = {
    listeners: {},
    addEventListener(t, f) { this.listeners[t] = f; },
    removeEventListener(t) { delete this.listeners[t]; },
    readValue: async () => new DataView(new ArrayBuffer(0)),
    startNotifications: async () => {},
    emit(bytes) { this.listeners.characteristicvaluechanged?.({ target: { value: new DataView(Uint8Array.from(bytes).buffer) } }); },
  };
  const device = {
    name: 'FS-1',
    addEventListener: (t, f) => (listeners[t] = f),
    removeEventListener: (t) => delete listeners[t],
    gatt: {
      connected: false,
      async connect() { this.connected = true; return { getPrimaryService: async (s) => { assert.equal(s, MIDI_SERVICE); return { getCharacteristic: async (c) => { assert.equal(c, MIDI_CHAR); return ch; } }; } }; },
      disconnect() { this.connected = false; listeners.gattserverdisconnected?.(); },
    },
  };
  const bluetooth = { options: null, async requestDevice(o) { this.options = o; return device; } };
  return { bluetooth, device, ch, listeners };
}

test('BleMidiPedal over Web Bluetooth: asks for MIDI pedals, decodes packets, reports a drop once', async () => {
  const { bluetooth, ch, device, listeners } = fakeWebBluetooth();
  const pedal = new BleMidiPedal({ bluetooth, capacitor: undefined });
  const got = [];
  let drops = 0;
  pedal.onMessage = (m) => got.push(m);
  pedal.onDisconnect = () => drops++;
  assert.deepEqual(await pedal.connect(), { name: 'FS-1' });
  assert.deepEqual(bluetooth.options.filters, [{ services: [MIDI_SERVICE] }]);
  assert.ok(pedal.connected);
  ch.emit([0x80, 0x80, 0xb0, 80, 127]);
  assert.deepEqual(got, [[0xb0, 80, 127]]);
  device.gatt.disconnect();
  assert.equal(pedal.connected, false);
  assert.equal(drops, 1);
  assert.equal(listeners.gattserverdisconnected, undefined, 'listener removed');
  await pedal.disconnect();
  assert.equal(drops, 1);
});

test('BleMidiPedal over Web Bluetooth: a failed setup leaves nothing connected', async () => {
  const { bluetooth, ch } = fakeWebBluetooth();
  ch.startNotifications = async () => { throw new Error('GATT error'); };
  const pedal = new BleMidiPedal({ bluetooth, capacitor: undefined });
  await assert.rejects(pedal.connect(), /MIDI pedal connect failed: GATT error/);
  assert.equal(pedal.connected, false);
});

function fakeCapacitor({ cancel = false } = {}) {
  const listeners = new Map();
  const calls = [];
  const ble = {
    initialize: async () => calls.push('initialize'),
    requestDevice: async (o) => {
      calls.push(['requestDevice', o]);
      if (cancel) throw new Error('requestDevice cancelled.');
      return { deviceId: 'AA:BB', name: 'MIDI FS' };
    },
    addListener: async (ev, cb) => {
      listeners.set(ev, cb);
      return { remove: () => listeners.delete(ev) };
    },
    connect: async (o) => calls.push(['connect', o.deviceId]),
    read: async () => ({ value: '' }),
    startNotifications: async (o) => calls.push(['startNotifications', o.characteristic]),
    disconnect: async () => {
      calls.push('disconnect');
      listeners.get('disconnected|AA:BB')?.();
    },
  };
  return { capacitor: { isNativePlatform: () => true, Plugins: { BluetoothLe: ble } }, listeners, calls };
}

test('BleMidiPedal in the native apps: uses the Capacitor plugin and hex notifications', async () => {
  const { capacitor, listeners, calls } = fakeCapacitor();
  const pedal = new BleMidiPedal({ bluetooth: undefined, capacitor });
  const got = [];
  let drops = 0;
  pedal.onMessage = (m) => got.push(m);
  pedal.onDisconnect = () => drops++;
  await pedal.connect();
  assert.deepEqual(calls.find((c) => c[0] === 'requestDevice')[1].services, [MIDI_SERVICE]);
  assert.deepEqual(calls.at(-1), ['startNotifications', MIDI_CHAR]);
  listeners.get(`notification|AA:BB|${MIDI_SERVICE}|${MIDI_CHAR}`)({ value: '8080c003' });
  assert.deepEqual(got, [[0xc0, 3]]);
  await pedal.disconnect();
  assert.equal(drops, 1);
  assert.equal(pedal.connected, false);
  assert.equal(listeners.size, 0);
});

test('BleMidiPedal: closing the native chooser is a NotFoundError, like the amp', async () => {
  const { capacitor } = fakeCapacitor({ cancel: true });
  const pedal = new BleMidiPedal({ bluetooth: undefined, capacitor });
  await assert.rejects(pedal.connect(), { name: 'NotFoundError' });
});

test('MockMidiPedal feeds packets through the real parser', async () => {
  const pedal = new MockMidiPedal();
  const got = [];
  pedal.onMessage = (m) => got.push(midiInput(m));
  pedal.cc(80);
  assert.deepEqual(got, [], 'nothing before connecting');
  await pedal.connect();
  pedal.cc(80);
  pedal.note(60);
  pedal.program(2, 1);
  assert.deepEqual(got, ['midi:cc:0:80', 'midi:note:0:60', 'midi:pc:1:2']);
});
