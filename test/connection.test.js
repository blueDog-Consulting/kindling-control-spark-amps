import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionController, createRefresher, findPedal } from '../src/app/connection.js';
import { SparkClient } from '../src/spark/client.js';
import { MockSparkTransport } from '../src/spark/transport-mock.js';

/** A controller against the simulated amp that records every status line and callback. */
function controller(mockOpts = {}, { clientOpts = { timeoutMs: 200 }, onConnected } = {}) {
  const statuses = [];
  const events = [];
  const transports = [];
  const conn = new ConnectionController({
    createTransport: () => {
      const t = new MockSparkTransport({ latencyMs: 1, ...mockOpts });
      transports.push(t);
      return t;
    },
    createClient: (t) => new SparkClient(t, clientOpts),
    onStatus: (state, text) => statuses.push(`${state}:${text}`),
    onConnecting: (busy) => events.push(`connecting:${busy}`),
    onConnected: async (info) => {
      events.push(`connected:${info.name}`);
      await onConnected?.(info);
    },
    onDisconnected: () => events.push('disconnected'),
    onConnectError: (err) => events.push(`error:${err.message}`),
  });
  return { conn, statuses, events, transports };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('a successful connect ends on the amp name and enables Connect again', async () => {
  const { conn, statuses, events } = controller({ name: 'Spark 2' });
  const info = await conn.connect();
  assert.equal(info.name, 'Spark 2');
  assert.equal(conn.connected, true);
  assert.deepEqual(statuses, ['busy:Connecting…', 'busy:Handshake…', 'connected:Spark 2']);
  assert.deepEqual(events, ['connecting:true', 'connecting:false', 'connected:Spark 2']);
});

test('a failed handshake keeps "Couldn\'t connect", even though tearing it down fires "disconnected"', async () => {
  // The amp answers nothing, so the handshake times out; disconnect() then fires onDisconnect.
  const { conn, statuses, events } = controller({ dropFirstRequests: 100 });
  assert.equal(await conn.connect(), null);
  await tick();
  assert.equal(conn.connected, false);
  assert.equal(conn.connecting, false);
  assert.equal(statuses.at(-1), "error:Couldn't connect");
  assert.ok(!statuses.includes('idle:Disconnected'), statuses.join(', '));
  assert.ok(!events.includes('disconnected'));
  assert.ok(events.some((e) => e.startsWith('error:')));
});

test('closing the device chooser shows "Not connected", not an error status', async () => {
  const { conn, statuses } = controller();
  conn.createTransport = () => ({
    connect: async () => {
      throw Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' });
    },
    disconnect: async () => {},
    write: async () => {},
  });
  await conn.connect();
  assert.equal(statuses.at(-1), 'idle:Not connected');
});

test('a live connection that drops shows "Disconnected"', async () => {
  const { conn, statuses, events, transports } = controller();
  await conn.connect();
  await transports[0].disconnect(); // the amp went away
  assert.equal(conn.connected, false);
  assert.equal(statuses.at(-1), 'idle:Disconnected');
  assert.equal(events.at(-1), 'disconnected');
});

test('a second Connect while one is running is ignored (issue #47)', async () => {
  const { conn, transports } = controller();
  const first = conn.connect();
  const second = await conn.connect();
  assert.equal(second, null);
  await first;
  assert.equal(transports.length, 1);
  assert.equal(conn.connected, true);
});

test('a disconnect from an earlier client does not touch the current connection', async () => {
  const { conn, statuses, transports } = controller();
  await conn.connect();
  await conn.disconnect();
  await conn.connect();
  const before = statuses.length;
  transports[0].onDisconnect(); // late event from the first link
  assert.equal(conn.connected, true);
  assert.equal(statuses.length, before);
});

test('a link that drops during the handshake fails the connect (issue #43)', async () => {
  const { conn, statuses, transports } = controller({}, { clientOpts: { timeoutMs: 100 } });
  const p = conn.connect();
  await tick(1);
  transports[0].dropRequests = 100; // stop answering, then drop
  await transports[0].disconnect();
  await p;
  assert.equal(conn.connected, false);
  assert.equal(statuses.at(-1), "error:Couldn't connect");
});

test('createRefresher merges reads requested while one runs into one more read', async () => {
  let reads = 0;
  const refresh = createRefresher({ read: async () => (reads++, tick(10)) });
  await Promise.all([refresh(), refresh(), refresh(), refresh()]);
  assert.equal(reads, 2);
  await refresh();
  assert.equal(reads, 3);
});

test('createRefresher does nothing, and stops, when it cannot read', async () => {
  let ok = false;
  let reads = 0;
  const refresh = createRefresher({ read: async () => (reads++, (ok = false), tick(5)), canRead: () => ok });
  await refresh();
  assert.equal(reads, 0);
  ok = true;
  const a = refresh();
  refresh(); // asks for one more, but canRead() is false by then
  await a;
  assert.equal(reads, 1);
});

test('findPedal matches effect names case-insensitively', () => {
  const preset = { pedals: [{ name: 'bias.noisegate' }, { name: 'Twin' }] };
  assert.equal(findPedal(preset, 'Twin'), 1);
  assert.equal(findPedal(preset, 'twin'), 1);
  assert.equal(findPedal(preset, 'Bias.NoiseGate'), 0);
  assert.equal(findPedal(preset, 'Plexi'), -1);
  assert.equal(findPedal(null, 'Twin'), -1);
  assert.equal(findPedal(preset, undefined), -1);
});
