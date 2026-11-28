// Helpers for the Capacitor apps (Android, iPhone, iPad). Capacitor's native bridge injects
// its plugins as window.Capacitor.Plugins.<Name>, so no bundler is needed. Everything here
// does nothing (or returns null) in the browser and the desktop app.
//
//   Filesystem + Share   Export: the web views ignore <a download> with a blob: URL, so the
//                        file is written to the app's cache folder and handed to the share sheet
//                        (Save to Files, Drive, mail, ...).
//   Preferences          "My presets": WebView localStorage can be cleared by the OS, so on the
//                        native apps the library lives in Preferences (SharedPreferences on Android,
//                        UserDefaults on iOS) behind a small synchronous, localStorage-like cache.

const plugin = (name) => globalThis.Capacitor?.Plugins?.[name];

export function isNativeApp(cap = globalThis.Capacitor) {
  return !!cap?.isNativePlatform?.();
}

/**
 * Write `text` to `filename` in the app's cache folder and open the share sheet for it.
 * Resolves true when shared, false when the user closed the sheet. Throws if the plugins are missing.
 */
export async function shareTextFile(filename, text, { plugins = { Filesystem: plugin('Filesystem'), Share: plugin('Share') } } = {}) {
  const { Filesystem, Share } = plugins;
  if (!Filesystem || !Share) throw new Error('saving files is not available in this build of the app');
  const { uri } = await Filesystem.writeFile({ path: filename, data: text, directory: 'CACHE', encoding: 'utf8', recursive: true });
  try {
    await Share.share({ title: filename, files: [uri], dialogTitle: `Save ${filename}` });
    return true;
  } catch (err) {
    if (/cancel/i.test(err?.message ?? '')) return false; // the user closed the share sheet
    throw err;
  }
}

/**
 * A localStorage-like object backed by Capacitor Preferences, for the given keys. Values are read
 * once up front (so getItem stays synchronous) and written through in order. A key that isn't in
 * Preferences yet is copied from `legacy` (the WebView's localStorage), so existing libraries move
 * over on the first launch of this version. Resolves to null when Preferences isn't available.
 */
export async function preferencesStorage(keys, { prefs = plugin('Preferences'), legacy = safeLocalStorage() } = {}) {
  if (!prefs) return null;
  const cache = new Map();
  let writes = Promise.resolve();
  const queue = (fn) => {
    writes = writes.then(fn).catch(() => {}); // a failed write keeps the in-memory copy
    return writes;
  };
  for (const key of keys) {
    const { value } = await prefs.get({ key });
    if (value != null) {
      cache.set(key, value);
      continue;
    }
    let old = null;
    try {
      old = legacy?.getItem(key) ?? null;
    } catch {}
    if (old != null) {
      cache.set(key, old);
      await prefs.set({ key, value: old });
    }
  }
  return {
    getItem: (key) => (cache.has(key) ? cache.get(key) : null),
    setItem(key, value) {
      const v = String(value);
      cache.set(key, v);
      queue(() => prefs.set({ key, value: v }));
    },
    removeItem(key) {
      cache.delete(key);
      queue(() => prefs.remove({ key }));
    },
    /** Resolves when every write so far has finished (tests). */
    flush: () => writes,
  };
}

function safeLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
