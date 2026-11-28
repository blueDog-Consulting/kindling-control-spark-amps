// The Capacitor helpers: Export through the share sheet, and "My presets" in Preferences.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shareTextFile, preferencesStorage, isNativeApp } from '../src/app/native.js';
import { PresetLibrary, KEY, LEGACY_KEYS } from '../src/app/library.js';
import { blankPreset } from '../src/spark/effects.js';

function fakePrefs(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    m,
    get: async ({ key }) => ({ value: m.has(key) ? m.get(key) : null }),
    set: async ({ key, value }) => void m.set(key, value),
    remove: async ({ key }) => void m.delete(key),
  };
}
const memory = (initial = {}) => {
  const m = new Map(Object.entries(initial));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test('isNativeApp follows Capacitor.isNativePlatform', () => {
  assert.equal(isNativeApp(undefined), false);
  assert.equal(isNativeApp({ isNativePlatform: () => false }), false);
  assert.equal(isNativeApp({ isNativePlatform: () => true }), true);
});

test('shareTextFile writes to the cache folder and shares the file', async () => {
  const calls = [];
  const plugins = {
    Filesystem: { writeFile: async (o) => (calls.push(['write', o]), { uri: 'file:///cache/My_Tone.json' }) },
    Share: { share: async (o) => void calls.push(['share', o]) },
  };
  assert.equal(await shareTextFile('My_Tone.json', '{"a":1}', { plugins }), true);
  assert.deepEqual(calls[0], ['write', { path: 'My_Tone.json', data: '{"a":1}', directory: 'CACHE', encoding: 'utf8', recursive: true }]);
  assert.deepEqual(calls[1][1].files, ['file:///cache/My_Tone.json']);
});

test('shareTextFile: closing the share sheet is not an error; other failures are', async () => {
  const plugins = (err) => ({ Filesystem: { writeFile: async () => ({ uri: 'u' }) }, Share: { share: async () => Promise.reject(err) } });
  assert.equal(await shareTextFile('a.json', '{}', { plugins: plugins(new Error('Share canceled')) }), false);
  await assert.rejects(shareTextFile('a.json', '{}', { plugins: plugins(new Error('boom')) }), /boom/);
  await assert.rejects(shareTextFile('a.json', '{}', { plugins: {} }), /not available/);
});

test('preferencesStorage: null without the plugin', async () => {
  assert.equal(await preferencesStorage([KEY], { prefs: null }), null);
});

test('preferencesStorage moves an existing library from localStorage, then writes through', async () => {
  const prefs = fakePrefs();
  const legacy = memory();
  const old = new PresetLibrary(legacy);
  old.save({ ...blankPreset('Old one'), uuid: 'U-1' });

  const storage = await preferencesStorage([KEY, ...LEGACY_KEYS], { prefs, legacy });
  assert.ok(prefs.m.has(KEY), 'copied into Preferences on first launch');
  const lib = new PresetLibrary(storage);
  assert.deepEqual(lib.list().map((p) => p.name), ['Old one']);
  lib.save({ ...blankPreset('New one'), uuid: 'U-2' });
  await storage.flush();
  // a fresh launch reads Preferences, even if the web view's storage was cleared
  const again = new PresetLibrary(await preferencesStorage([KEY, ...LEGACY_KEYS], { prefs, legacy: memory() }));
  assert.deepEqual(again.list().map((p) => p.name).sort(), ['New one', 'Old one']);
});

test('preferencesStorage migrates the pre-rename key too', async () => {
  const prefs = fakePrefs();
  const legacy = memory();
  new PresetLibrary(legacy).save({ ...blankPreset('Ancient'), uuid: 'U-9' });
  legacy.setItem(LEGACY_KEYS[0], legacy.getItem(KEY));
  legacy.removeItem(KEY);
  const storage = await preferencesStorage([KEY, ...LEGACY_KEYS], { prefs, legacy });
  const lib = new PresetLibrary(storage);
  assert.deepEqual(lib.list().map((p) => p.name), ['Ancient']);
  await storage.flush();
  assert.ok(prefs.m.has(KEY));
  assert.ok(!prefs.m.has(LEGACY_KEYS[0]));
});

test('the library skips stored entries that no longer validate', () => {
  const s = memory();
  const lib = new PresetLibrary(s);
  lib.save({ ...blankPreset('Good'), uuid: 'U-1' });
  const items = JSON.parse(s.getItem(KEY));
  items.push({ json: { UUID: 'U-2', Name: 'Bad', Pedals: [{ Name: 'Twin' }] }, savedAt: 1 });
  s.setItem(KEY, JSON.stringify(items));
  assert.deepEqual(new PresetLibrary(s).list().map((p) => p.name), ['Good']);
});
