// Web Bluetooth transport (Chrome / Edge on Android, Windows, macOS, Linux,
// ChromeOS, and the Electron desktop app). Needs a secure context.
//
// Write mode: like Ignitron (tested on Spark 40 / MINI / GO / 2), we prefer
// write-without-response. Some amps (seen on Spark 2 + macOS) fail
// write-with-response with "GATT operation failed for unknown reason". If the
// preferred mode fails we switch to the other one once and remember it.

import { BLE_SERVICE, BLE_WRITE_CHAR, BLE_NOTIFY_CHAR, UNKNOWN_MODEL } from './constants.js';

export class WebBluetoothTransport {
  constructor({ writeMode = 'auto' } = {}) {
    this.writeMode = writeMode; // 'auto' | 'withoutResponse' | 'withResponse'
    this.maxWrite = UNKNOWN_MODEL.maxBleWrite;
    this.blockDelayMs = UNKNOWN_MODEL.blockDelayMs;
    this.onData = () => {};
    this.onDisconnect = () => {};
    this.onLog = () => {};
    this.device = null;
    this.bluetooth = globalThis.navigator?.bluetooth;
    // One handler per transport, removed again when the link ends: Chrome hands out the same
    // BluetoothDevice object on every Connect, so listeners would otherwise pile up on it.
    this._onGattDisconnected = () => {
      this._detach();
      this.onDisconnect();
    };
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  async connect() {
    if (!this.bluetooth) {
      throw new Error('Web Bluetooth is not available in this browser. Use Chrome on Android or desktop.');
    }
    this.device = await this.bluetooth.requestDevice({
      filters: [{ services: [BLE_SERVICE] }, { namePrefix: 'Spark' }],
      optionalServices: [BLE_SERVICE],
    });
    this.onLog(`selected "${this.device.name}"`);
    try {
      return await this._setUp();
    } catch (err) {
      // A half-set-up link must not look connected: write() then fails with "not connected".
      this._detach();
      throw err;
    }
  }

  async _setUp() {
    // Windows sometimes drops the link right after connecting ("GATT Server is disconnected" while looking up
    // the service, issue #41), and BlueZ on Linux fails the connect itself with "Connection attempt failed"
    // when the link can't be set up in time (issue #44). Both are NetworkErrors: reconnect and look the
    // service up again, up to twice, waiting a little longer the second time, before giving up.
    const service = await step('find Spark service 0xFFC0', async () => {
      // (Re)attach before each attempt: a drop during a retried attempt removes it (_detach).
      this.device.addEventListener('gattserverdisconnected', this._onGattDisconnected);
      const server = await step('connect to GATT server', () => this.device.gatt.connect());
      return server.getPrimaryService(BLE_SERVICE);
    }, { retries: 2, delayMs: [400, 1200], when: (err) => err?.name === 'NetworkError', log: this.onLog });
    this.tx = await step('find write characteristic 0xFFC1', () => service.getCharacteristic(BLE_WRITE_CHAR));
    this.rx = await step('find notify characteristic 0xFFC2', () => service.getCharacteristic(BLE_NOTIFY_CHAR));
    this.onLog(`0xFFC1 supports: ${describe(this.tx.properties)}`);
    this.onLog(`0xFFC2 supports: ${describe(this.rx.properties)}`);

    if (this.writeMode === 'auto') {
      const p = this.tx.properties ?? {};
      this.writeMode = p.writeWithoutResponse || !p.write ? 'withoutResponse' : 'withResponse';
    }
    this.onLog(`writing ${this.writeMode === 'withResponse' ? 'with' : 'without'} response`);

    this.rx.addEventListener('characteristicvaluechanged', (ev) => {
      const v = ev.target.value;
      this.onData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    // macOS occasionally fails the first CCCD write right after connecting; retry once.
    await step('start notifications on 0xFFC2', () => this.rx.startNotifications(), { retries: 1, delayMs: 400 });
    return { name: this.device.name, id: this.device.id };
  }

  async disconnect() {
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
  }

  /** Forget the characteristics and stop listening to the device (after a drop or a failed connect). */
  _detach() {
    this.tx = null;
    this.rx = null;
    this.device?.removeEventListener?.('gattserverdisconnected', this._onGattDisconnected);
  }

  configure(model) {
    this.maxWrite = model.maxBleWrite;
    this.blockDelayMs = model.blockDelayMs;
  }

  async write(block) {
    // Same error as the Capacitor transport. Without it, a write before connect() finished
    // (or after it failed) hit the missing characteristic as a TypeError (issue #47).
    if (!this.tx) throw new Error('not connected');
    for (let i = 0; i < block.length; i += this.maxWrite) {
      await this._writePart(block.subarray(i, i + this.maxWrite));
    }
    if (this.blockDelayMs) await sleep(this.blockDelayMs);
  }

  async _writePart(part) {
    try {
      await this._writeWith(this.writeMode, part);
    } catch (err) {
      if (this.switchedMode || !this.device?.gatt?.connected) throw wrap('write to 0xFFC1', err);
      const other = this.writeMode === 'withResponse' ? 'withoutResponse' : 'withResponse';
      this.onLog(`write ${this.writeMode} failed (${err.message}); retrying ${other}`);
      this.switchedMode = true;
      this.writeMode = other;
      try {
        await this._writeWith(other, part);
      } catch (err2) {
        throw wrap('write to 0xFFC1 (both write modes)', err2);
      }
    }
  }

  _writeWith(mode, part) {
    if (mode === 'withResponse') {
      return this.tx.writeValueWithResponse ? this.tx.writeValueWithResponse(part) : this.tx.writeValue(part);
    }
    return this.tx.writeValueWithoutResponse(part);
  }
}

// Runs fn, retrying up to `retries` times when `when(err)` holds. `delayMs` is the pause before each retry:
// a number, or a list with one entry per retry (the last one repeats).
async function step(what, fn, { retries = 0, delayMs = 0, when = () => true, log } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !when(err)) throw err.step ? err : wrap(what, err);
      const wait = Array.isArray(delayMs) ? delayMs[Math.min(attempt, delayMs.length - 1)] : delayMs;
      log?.(`${err.step ?? what} failed (${err.message}); retrying in ${wait} ms`);
      await sleep(wait);
    }
  }
}

function wrap(what, err) {
  const e = new Error(`${what} failed: ${err.message}`, { cause: err });
  e.name = err.name;
  e.step = what;
  return e;
}

function describe(p = {}) {
  const keys = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'];
  return keys.filter((k) => p[k]).join(', ') || 'unknown';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
