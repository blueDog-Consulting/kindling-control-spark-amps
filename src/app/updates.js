// In-app updates for the builds that don't come from a store: the desktop app (Windows, Linux, macOS)
// and the Android APK from GitHub Releases. DOM-free, so it's tested in Node (test/updates.test.js).
//
//   checkForUpdate()   asks GitHub's Releases API for the newest final release that is newer than this
//                      app and has a file for this platform, with that file's SHA-256 (GitHub's asset digest).
//   updateTarget()     what this app is (desktop packaging / sideloaded Android), via the platform bridge;
//                      null where updates don't apply (web, dev builds, iOS, the Google Play app).
//   createUpdater()    the settings (automatic daily check on or off, skipped version) and the
//                      download -> install steps, through the desktop bridge or the Android plugin.
//
// Nothing is downloaded or installed without the user pressing Download and install. The check sends
// no identifiers: it is one unauthenticated GET to api.github.com (see the guide's #updates section).

export const REPO = 'bluedog-consulting/kindling-control-spark-amps';
export const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=20`;
/** Downloads must come from this repository's release files (checked again natively). */
export const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;

/** A release file URL of this repository: the prefix, one tag segment, a file name. No dot segments. */
export function isReleaseUrl(url) {
  const u = String(url ?? '');
  return u.toLowerCase().startsWith(DOWNLOAD_PREFIX.toLowerCase()) && /^v[0-9A-Za-z.-]+\/[^/%?#\\]+$/.test(u.slice(DOWNLOAD_PREFIX.length));
}
export const STORAGE_KEY = 'kindling-control.updates.v1';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Parse 'v1.2.3', '1.2.3-beta.1' -> { core: [1,2,3], pre: ['beta', 1] }, or null. */
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/** Semver order: negative if a < b, 0 if equal, positive if a > b. Unparseable versions sort lowest. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  // a pre-release comes before its final version
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? 0 : 1) - (y.pre.length ? 0 : 1);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === 'number' && typeof q === 'number') return p - q;
    if (typeof p === 'number') return -1;
    if (typeof q === 'number') return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

const ESC = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The release file name this app installs from, as a RegExp, or null if there is none.
 * Names come from electron-builder's artifactName (kindling-control-${version}-${os}-${arch}.${ext}) and
 * tools/release-android.sh (kindling-control-<version>-android.apk; the -debug APK is never offered).
 */
export function assetPattern(target, version) {
  const v = ESC(version);
  if (target?.app === 'android') return new RegExp(`^kindling-control-${v}-android\\.apk$`);
  if (target?.app !== 'desktop') return null;
  const { packaging, arch } = target;
  if (packaging === 'nsis') return arch === 'x64' ? new RegExp(`^kindling-control-${v}-win-x64\\.exe$`) : null;
  if (packaging === 'appimage') {
    const a = { x64: 'x86_64', arm64: 'arm64' }[arch];
    return a ? new RegExp(`^kindling-control-${v}-linux-${a}\\.AppImage$`) : null;
  }
  if (packaging === 'deb') {
    const a = { x64: 'amd64', arm64: 'arm64' }[arch];
    return a ? new RegExp(`^kindling-control-${v}-linux-${a}\\.deb$`) : null;
  }
  if (packaging === 'dmg') return arch === 'x64' || arch === 'arm64' ? new RegExp(`^kindling-control-${v}-mac-${arch}\\.dmg$`) : null;
  return null;
}

/**
 * The newest final release that is newer than `current` and has a file for `target`, or null.
 * Releases only rebuild the apps that changed (tools/release-plan.js), so the newest release may not have
 * this platform's file: older ones are searched too. Files without a SHA-256 digest are never offered.
 */
export function findUpdate(releases, { current, target }) {
  if (!Array.isArray(releases) || !parseVersion(current)) return null;
  const candidates = releases
    .filter((r) => r && !r.draft && !r.prerelease && parseVersion(r.tag_name) && !parseVersion(r.tag_name).pre.length)
    .filter((r) => compareVersions(r.tag_name, current) > 0)
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  for (const r of candidates) {
    const version = r.tag_name.replace(/^v/, '');
    const pattern = assetPattern(target, version);
    if (!pattern) return null;
    const asset = (r.assets ?? []).find((a) => pattern.test(a?.name ?? ''));
    const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset?.digest ?? '')?.[1]?.toLowerCase();
    const url = asset?.browser_download_url ?? '';
    if (!asset || !sha256 || !isReleaseUrl(url) || !url.endsWith(`/${asset.name}`)) continue;
    return {
      version,
      tag: r.tag_name,
      page: r.html_url,
      publishedAt: r.published_at ?? null,
      asset: { name: asset.name, url, size: asset.size ?? 0, sha256 },
    };
  }
  return null;
}

/** Ask GitHub for the releases and pick the update for this app. Throws on network or HTTP errors. */
export async function checkForUpdate({ current, target, fetch = globalThis.fetch }) {
  const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(res.status === 403 || res.status === 429 ? 'GitHub is limiting requests; try again later' : `GitHub answered ${res.status}`);
  return findUpdate(await res.json(), { current, target });
}

/**
 * What this app is, for updates: { app: 'desktop', platform, arch, packaging } or { app: 'android' },
 * or null where in-app updates don't apply. The bridges decide that: the desktop main process says null
 * for an unpackaged (npm run desktop) app, and the Android plugin exists only in the GitHub APK
 * (the "direct" build flavour), never in the Google Play build, and says unavailable if Play installed it.
 */
export async function updateTarget({ desktop = globalThis.kindlingDesktop, plugin = globalThis.Capacitor?.Plugins?.AppUpdater } = {}) {
  if (desktop?.updates) {
    const info = await desktop.updates.info();
    return info?.packaging ? { app: 'desktop', platform: info.platform, arch: info.arch, packaging: info.packaging } : null;
  }
  if (plugin) {
    const info = await plugin.info();
    return info?.available ? { app: 'android' } : null;
  }
  return null;
}

/** How the install step works, for the dialog text. */
export function installKind(target) {
  if (target?.app === 'android') return 'android'; // the system installer asks to confirm
  if (target?.packaging === 'nsis') return 'installer'; // the installer opens, the app closes
  if (target?.packaging === 'appimage') return 'restart'; // replaced in place, then restarted
  return 'open'; // .deb / .dmg: opened with the system's installer
}

function readSettings(storage) {
  try {
    const s = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    if (s && typeof s === 'object') {
      return {
        auto: s.auto !== false,
        lastCheck: Number.isFinite(s.lastCheck) ? s.lastCheck : 0,
        skipped: typeof s.skipped === 'string' ? s.skipped : null,
      };
    }
  } catch {}
  return { auto: true, lastCheck: 0, skipped: null };
}

/**
 * The updater the app uses. `target` is updateTarget()'s answer (null = updates unavailable).
 * Bridges: `desktop` = window.kindlingDesktop, `plugin` = the Android AppUpdater plugin.
 */
export function createUpdater({
  current,
  target,
  storage = null,
  desktop = globalThis.kindlingDesktop,
  plugin = globalThis.Capacitor?.Plugins?.AppUpdater,
  fetch = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  let settings = readSettings(storage);
  const save = () => {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {}
  };
  const available = !!target && !!parseVersion(current);
  let busy = false;
  let downloaded = null; // { version, file } once a download has been checked
  let downloadingVersion = null;
  const withProgress = async (off, fn) => {
    try {
      return await fn();
    } finally {
      off?.();
    }
  };
  const withListener = async (sub, fn) => {
    const handle = await sub;
    try {
      return await fn();
    } finally {
      await handle?.remove?.();
    }
  };

  return {
    available,
    target,
    get auto() {
      return settings.auto;
    },
    set auto(on) {
      settings = { ...settings, auto: !!on };
      save();
    },
    get skipped() {
      return settings.skipped;
    },
    /** Don't offer this version again automatically (a manual check still shows it). */
    skip(version) {
      settings = { ...settings, skipped: version };
      save();
    },
    /** True when the automatic check is due (on, and not in the last 24 hours). */
    get due() {
      return available && settings.auto && (!settings.lastCheck || now() - settings.lastCheck >= CHECK_INTERVAL_MS);
    },
    /**
     * Check now. `manual: false` (the automatic check) returns null for a skipped version.
     * Resolves the update or null; throws if GitHub can't be reached.
     */
    async check({ manual = true } = {}) {
      if (!available) return null;
      settings = { ...settings, lastCheck: now() };
      save();
      const update = await checkForUpdate({ current, target, fetch });
      if (update && !manual && settings.skipped === update.version) return null;
      return update;
    },
    /** The version being downloaded right now, or null. */
    get downloading() {
      return downloadingVersion;
    },
    /** True once `update`'s file has been downloaded and checked, so install() needs no download. */
    isDownloaded(update) {
      return !!update && downloaded?.version === update.version;
    },
    /**
     * Download and check the update's file (a file already downloaded for this version is reused, e.g. after
     * Android asked for the install permission, or after the dialog was closed mid-download).
     * `onProgress({ received, total })`. Installs nothing: call install() for that.
     */
    async download(update, { onProgress = () => {} } = {}) {
      if (!available) throw new Error('updates are not available in this app');
      if (!isReleaseUrl(update?.asset?.url)) throw new Error('not a release file');
      if (this.isDownloaded(update)) return;
      if (busy) throw new Error('an update is already downloading');
      busy = true;
      downloadingVersion = update.version;
      try {
        const { url, sha256, size, name } = update.asset;
        downloaded = null;
        const file = target.app === 'desktop'
          ? await withProgress(desktop.updates.onProgress?.(onProgress), () => desktop.updates.download({ url, sha256, size, name }))
          : (await withListener(plugin.addListener?.('progress', onProgress), () => plugin.download({ url, sha256, size, name }))).file;
        downloaded = { version: update.version, file };
      } finally {
        busy = false;
        downloadingVersion = null;
      }
    },
    /**
     * Start installing a downloaded update. Resolves { status }: 'started' (installer/restart under way, the
     * app may close), 'opened' (.deb/.dmg handed to the system), or 'permission' (Android: the user has to
     * allow installs from this app first; the settings screen is open, call install() again afterwards).
     */
    async install(update) {
      if (!available) throw new Error('updates are not available in this app');
      if (!this.isDownloaded(update)) throw new Error('download the update first');
      try {
        return await (target.app === 'desktop' ? desktop.updates.install(downloaded.file) : plugin.install({ file: downloaded.file }));
      } catch (err) {
        // the file may be gone or changed (antivirus, cleared cache): the next press downloads it again
        downloaded = null;
        throw err;
      }
    },
  };
}
