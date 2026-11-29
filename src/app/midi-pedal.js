// A Bluetooth LE MIDI pedal, connected next to the amp (issue #10). The app talks to it directly over
// Bluetooth (Web Bluetooth in browsers and the desktop app, the Capacitor plugin in the native apps)
// rather than through Web MIDI, which the Android and iOS web views don't have. The pedal must not be
// paired in the system's Bluetooth or MIDI settings first: most accept only one connection.

import { MIDI_SERVICE, MIDI_CHAR, parseBleMidi } from './footswitch.js';

const hexToBytes = (hex) => Uint8Array.from((hex.replace(/\s+/g, '').match(/../g) ?? []).map((h) => parseInt(h, 16)));

export class BleMidiPedal {
  constructor({ bluetooth = globalThis.navigator?.bluetooth, capacitor = globalThis.Capacitor } = {}) {
    this.bluetooth = bluetooth;
    this.capacitor = capacitor;
    this.onMessage = () => {};
    this.onDisconnect = () => {};
    this.onLog = () => {};
    this.name = null;
    this._device = null; // Web Bluetooth
    this._deviceId = null; // Capacitor
    this._listeners = [];
    this._onGattDisconnected = () => this._dropped();
    this._onValue = (ev) => {
      const v = ev.target.value;
      this._packet(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    };
  }

  get native() {
    return !!(this.capacitor?.isNativePlatform?.() && this.capacitor.Plugins?.BluetoothLe);
  }

  static isSupported(env = globalThis) {
    const cap = env.Capacitor;
    return !!((cap?.isNativePlatform?.() && cap.Plugins?.BluetoothLe) || env.navigator?.bluetooth);
  }

  get connected() {
    return !!(this._device || this._deviceId);
  }

  /** Ask the user to pick a MIDI pedal and connect to it. Must run from a click (Web Bluetooth rule). */
  async connect() {
    if (this.connected) return { name: this.name };
    return this.native ? this._connectNative() : this._connectWeb();
  }

  async disconnect() {
    if (this._deviceId) {
      const deviceId = this._deviceId;
      await this.capacitor.Plugins.BluetoothLe.disconnect({ deviceId }).catch(() => {});
      this._dropped();
    } else if (this._device) {
      if (this._device.gatt?.connected) this._device.gatt.disconnect(); // fires gattserverdisconnected
      else this._dropped();
    }
  }

  _packet(bytes) {
    for (const msg of parseBleMidi(bytes)) this.onMessage(msg);
  }

  async _connectWeb() {
    if (!this.bluetooth) throw new Error('Bluetooth is not available here.');
    const device = await this.bluetooth.requestDevice({ filters: [{ services: [MIDI_SERVICE] }], optionalServices: [MIDI_SERVICE] });
    this.onLog(`MIDI pedal selected: "${device.name}"`);
    try {
      device.addEventListener('gattserverdisconnected', this._onGattDisconnected);
      this._device = device;
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(MIDI_SERVICE);
      const ch = await service.getCharacteristic(MIDI_CHAR);
      // The spec has the central read the characteristic once; some pedals start pairing on it.
      await ch.readValue?.().catch(() => {});
      ch.addEventListener('characteristicvaluechanged', this._onValue);
      await ch.startNotifications();
      this._char = ch;
    } catch (err) {
      device.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
      if (device.gatt?.connected) device.gatt.disconnect();
      this._device = null;
      throw new Error(`MIDI pedal connect failed: ${err.message}`, { cause: err });
    }
    this.name = device.name || 'MIDI pedal';
    return { name: this.name };
  }

  async _connectNative() {
    const ble = this.capacitor.Plugins.BluetoothLe;
    await ble.initialize({ androidNeverForLocation: true });
    let device;
    try {
      device = await ble.requestDevice({ services: [MIDI_SERVICE], optionalServices: [MIDI_SERVICE] });
    } catch (err) {
      // same as the amp: closing the chooser is the user backing out, not a failure
      if (/cancel/i.test(err?.message || '')) throw Object.assign(new Error(err.message), { name: 'NotFoundError' });
      throw err;
    }
    const deviceId = device.deviceId;
    this.onLog(`MIDI pedal selected: "${device.name}"`);
    try {
      this._deviceId = deviceId;
      this._listeners.push(await ble.addListener(`disconnected|${deviceId}`, () => this._dropped()));
      await ble.connect({ deviceId, timeout: 15000 });
      this._listeners.push(
        await ble.addListener(`notification|${deviceId}|${MIDI_SERVICE}|${MIDI_CHAR}`, (ev) => {
          if (ev?.value) this._packet(hexToBytes(ev.value));
        }),
      );
      await ble.read({ deviceId, service: MIDI_SERVICE, characteristic: MIDI_CHAR }).catch(() => {});
      await ble.startNotifications({ deviceId, service: MIDI_SERVICE, characteristic: MIDI_CHAR });
    } catch (err) {
      this._cleanup();
      await ble.disconnect({ deviceId }).catch(() => {});
      throw new Error(`MIDI pedal connect failed: ${err.message}`, { cause: err });
    }
    this.name = device.name || 'MIDI pedal';
    return { name: this.name };
  }

  _cleanup() {
    for (const l of this._listeners) l?.remove?.();
    this._listeners = [];
    this._deviceId = null;
    this._char?.removeEventListener?.('characteristicvaluechanged', this._onValue);
    this._char = null;
    this._device?.removeEventListener?.('gattserverdisconnected', this._onGattDisconnected);
    this._device = null;
  }

  _dropped() {
    const was = this.connected;
    this._cleanup();
    if (was) this.onDisconnect();
  }
}

/** A simulated MIDI pedal for ?mock: press buttons from devtools with mockPedal.cc(80) or mockPedal.note(60). */
export class MockMidiPedal {
  constructor() {
    this.onMessage = () => {};
    this.onDisconnect = () => {};
    this.onLog = () => {};
    this.name = null;
  }

  static isSupported() {
    return true;
  }

  get connected() {
    return !!this.name;
  }

  async connect() {
    this.name = 'Simulated MIDI pedal';
    return { name: this.name };
  }

  async disconnect() {
    if (!this.name) return;
    this.name = null;
    this.onDisconnect();
  }

  /** Feed a raw BLE MIDI packet, as a pedal would send it. */
  packet(bytes) {
    if (this.connected) for (const msg of parseBleMidi(Uint8Array.from(bytes))) this.onMessage(msg);
  }

  cc(number, value = 127, channel = 0) {
    this.packet([0x80, 0x80, 0xb0 | channel, number, value]);
  }

  note(number, velocity = 100, channel = 0) {
    this.packet([0x80, 0x80, 0x90 | channel, number, velocity]);
  }

  program(number, channel = 0) {
    this.packet([0x80, 0x80, 0xc0 | channel, number]);
  }
}
