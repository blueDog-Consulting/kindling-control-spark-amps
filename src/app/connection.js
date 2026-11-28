// Connection and preset-refresh flows, kept free of the DOM so they can be unit-tested
// against MockSparkTransport (test/connection.test.js). app.js wires them to the UI.

import { SparkClient } from '../spark/client.js';

/**
 * Owns the amp connection: one Connect attempt at a time, the current SparkClient, and the
 * status line. The UI talks to it through callbacks:
 *
 *   createTransport()            a fresh transport for each attempt
 *   onClient(client)             a new client exists (wire its events before it connects)
 *   onStatus(state, text)        state: idle | busy | connected | error
 *   onConnecting(busy)           true from the click until the attempt ends (disables Connect)
 *   onConnected(info, client)    the handshake finished; may be async (reads the preset)
 *   onDisconnected()             a live connection dropped or was closed
 *   onConnectError(err)          a failed attempt (log, toast, report); not for NotFoundError's status
 */
export class ConnectionController {
  constructor({
    createTransport,
    createClient = (t) => new SparkClient(t),
    onClient = () => {},
    onStatus = () => {},
    onConnecting = () => {},
    onConnected = () => {},
    onDisconnected = () => {},
    onConnectError = () => {},
  }) {
    Object.assign(this, { createTransport, createClient, onClient, onStatus, onConnecting });
    Object.assign(this, { onConnected, onDisconnected, onConnectError });
    this.client = null;
    this.connected = false;
    this.connecting = false;
  }

  /** Connect, or do nothing while connected or while an attempt is running (issue #47). Resolves info or null. */
  async connect() {
    if (this.connected || this.connecting) return null;
    this._setConnecting(true);
    this.onStatus('busy', 'Connecting…');
    const client = this.createClient(this.createTransport());
    this.client = client;
    // A failed attempt is torn down with disconnect(), which can fire 'disconnected' (for example when
    // GATT was up but the handshake timed out). That must not replace "Couldn't connect" with
    // "Disconnected", so a failed client's events are ignored from then on.
    let failed = false;
    client.addEventListener('disconnected', () => {
      if (this.client !== client || failed) return; // an earlier or failed attempt; nothing to update
      const was = this.connected;
      this.connected = false;
      if (was) {
        this.onStatus('idle', 'Disconnected');
        this.onDisconnected();
      }
    });
    this.onClient(client);
    try {
      await client.connect();
      this.onStatus('busy', 'Handshake…');
      const info = await client.handshake();
      this.connected = true;
      this._setConnecting(false);
      this.onStatus('connected', info.name);
      await this.onConnected(info, client);
      return info;
    } catch (err) {
      if (this.connected) {
        // The handshake finished and only the follow-up (reading the preset) failed: the link is up.
        this.onConnectError(err);
        return null;
      }
      failed = true;
      if (err.name === 'NotFoundError') this.onStatus('idle', 'Not connected'); // the user closed the chooser
      else this.onStatus('error', "Couldn't connect");
      this.onConnectError(err);
      try {
        await client.disconnect();
      } catch {}
      return null;
    } finally {
      if (this.client === client && this.connecting) this._setConnecting(false);
    }
  }

  async disconnect() {
    if (this.client) await this.client.disconnect();
  }

  _setConnecting(on) {
    this.connecting = on;
    this.onConnecting(on);
  }
}

/**
 * Coalesces preset reads. Amp events (preset button, effect change) can ask for a refresh while
 * one is running; instead of queueing one read per event, a request made meanwhile makes the
 * running one read once more when it finishes, and every caller awaits that same, latest read.
 *
 *   read()        does one read (resolves when done; errors are the caller's to handle)
 *   canRead()     false stops reading (not connected, or a new connect started)
 */
export function createRefresher({ read, canRead = () => true }) {
  let running = null;
  let again = false;
  return function refresh() {
    if (!canRead()) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        if (!canRead()) break;
        await read();
      } while (again);
    })().finally(() => (running = null));
    return running;
  };
}

/**
 * Index of the pedal named `effect` in `preset`, or -1. Effect names are matched case-insensitively,
 * as swapEffect() does: the amp's own messages don't always use the preset's spelling (unverified).
 */
export function findPedal(preset, effect) {
  if (!preset?.pedals || typeof effect !== 'string') return -1;
  const want = effect.toLowerCase();
  return preset.pedals.findIndex((f) => typeof f?.name === 'string' && f.name.toLowerCase() === want);
}
