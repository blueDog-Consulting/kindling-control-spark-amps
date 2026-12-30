// In-app updates: finding the update on GitHub Releases and the download -> install steps (src/app/updates.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareVersions,
  findUpdate,
  checkForUpdate,
  assetPattern,
  updateTarget,
  createUpdater,
  installKind,
  isReleaseUrl,
  RELEASES_API,
  STORAGE_KEY,
  CHECK_INTERVAL_MS,
} from '../src/app/updates.js';

const BASE = 'https://github.com/blueDog-Consulting/kindling-control-spark-amps/releases/download';
const digest = (c) => `sha256:${c.repeat(64)}`;
const asset = (tag, name, c = 'a') => ({ name, browser_download_url: `${BASE}/${tag}/${name}`, size: 1234, digest: digest(c) });
function release(version, names, extra = {}) {
  const tag = `v${version}`;
  return {
    tag_name: tag,
    html_url: `https://github.com/blueDog-Consulting/kindling-control-spark-amps/releases/tag/${tag}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T00:00:00Z',
    assets: names.map((n) => asset(tag, n.replace('{v}', version))),
    ...extra,
  };
}
const ALL = [
  'kindling-control-{v}-android-whatsnew.txt',
  'kindling-control-{v}-android.aab',
  'kindling-control-{v}-android.apk',
  'kindling-control-{v}-linux-amd64.deb',
  'kindling-control-{v}-linux-x86_64.AppImage',
  'kindling-control-{v}-win-x64.exe',
];
const ANDROID = { app: 'android' };
const WIN = { app: 'desktop', platform: 'win32', arch: 'x64', packaging: 'nsis' };
const APPIMAGE = { app: 'desktop', platform: 'linux', arch: 'x64', packaging: 'appimage' };
const DEB = { app: 'desktop', platform: 'linux', arch: 'x64', packaging: 'deb' };

const memory = (initial = {}) => {
  const m = new Map(Object.entries(initial));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test('compareVersions follows semver, including pre-releases', () => {
  assert.ok(compareVersions('0.4.1', '0.4.0') > 0);
  assert.ok(compareVersions('v0.10.0', '0.9.9') > 0);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.ok(compareVersions('0.5.0', '0.5.0-beta.1') > 0);
  assert.ok(compareVersions('0.5.0-beta.2', '0.5.0-beta.1') > 0);
  assert.ok(compareVersions('0.5.0-beta.10', '0.5.0-beta.9') > 0);
  assert.ok(compareVersions('0.5.0-beta', '0.5.0-alpha') > 0);
  assert.ok(compareVersions('0.5.0-pr7', '0.5.0') < 0);
  assert.ok(compareVersions('dev', '0.0.1') < 0);
});

test('asset names match what the release workflow publishes, per platform', () => {
  assert.ok(assetPattern(ANDROID, '0.4.0').test('kindling-control-0.4.0-android.apk'));
  assert.ok(!assetPattern(ANDROID, '0.4.0').test('kindling-control-0.4.0-android-debug.apk'));
  assert.ok(!assetPattern(ANDROID, '0.4.0').test('kindling-control-0.4.0-android.aab'));
  assert.ok(assetPattern(WIN, '0.4.0').test('kindling-control-0.4.0-win-x64.exe'));
  assert.ok(assetPattern(APPIMAGE, '0.4.0').test('kindling-control-0.4.0-linux-x86_64.AppImage'));
  assert.ok(assetPattern(DEB, '0.4.0').test('kindling-control-0.4.0-linux-amd64.deb'));
  assert.ok(assetPattern({ app: 'desktop', arch: 'arm64', packaging: 'dmg' }, '0.4.0').test('kindling-control-0.4.0-mac-arm64.dmg'));
  assert.ok(!assetPattern(WIN, '0.4.0').test('kindling-control-0.4.01-win-x64.exe'), 'the version is matched exactly');
  assert.equal(assetPattern({ app: 'desktop', arch: 'ia32', packaging: 'nsis' }, '0.4.0'), null);
  assert.equal(assetPattern({ app: 'ios' }, '0.4.0'), null);
});

test('findUpdate picks the newest newer final release that has this platform\'s file', () => {
  const releases = [release('0.4.0', ALL), release('0.3.2', ALL), release('0.3.1', ALL)];
  const u = findUpdate(releases, { current: '0.3.2', target: WIN });
  assert.equal(u.version, '0.4.0');
  assert.equal(u.tag, 'v0.4.0');
  assert.equal(u.asset.name, 'kindling-control-0.4.0-win-x64.exe');
  assert.equal(u.asset.sha256, 'a'.repeat(64));
  assert.equal(u.asset.size, 1234);
  assert.match(u.page, /releases\/tag\/v0\.4\.0$/);
  assert.equal(findUpdate(releases, { current: '0.4.0', target: WIN }), null, 'already the newest');
  assert.equal(findUpdate(releases, { current: '0.5.0', target: WIN }), null, 'newer than any release');
});

test('a release that only rebuilt other apps is passed over for an older one that has the file', () => {
  const releases = [release('0.4.1', ['kindling-control-{v}-win-x64.exe']), release('0.4.0', ALL)];
  assert.equal(findUpdate(releases, { current: '0.3.0', target: ANDROID }).version, '0.4.0');
  assert.equal(findUpdate(releases, { current: '0.4.0', target: ANDROID }), null);
  assert.equal(findUpdate(releases, { current: '0.4.0', target: WIN }).version, '0.4.1');
});

test('drafts, pre-releases, files without a digest and foreign URLs are never offered', () => {
  const noDigest = release('0.6.0', ALL);
  for (const a of noDigest.assets) delete a.digest;
  const foreign = release('0.7.0', ALL);
  for (const a of foreign.assets) a.browser_download_url = `https://example.com/${a.name}`;
  const releases = [
    release('0.9.0', ALL, { draft: true }),
    release('0.8.0', ALL, { prerelease: true }),
    release('0.8.0-beta.1', ALL),
    foreign,
    noDigest,
    release('0.5.0', ALL),
  ];
  assert.equal(findUpdate(releases, { current: '0.4.0', target: ANDROID }).version, '0.5.0');
});

test('isReleaseUrl allows one tag segment and a file name, and no dot segments', () => {
  assert.ok(isReleaseUrl(`${BASE}/v0.5.0/kindling-control-0.5.0-win-x64.exe`));
  for (const rest of [
    '../../../../evil/repo/releases/download/v1/kindling-control-9.9.9-win-x64.exe',
    'v1/../../../evil/repo/releases/download/v1/x.exe',
    'v1/%2e%2e/x.exe',
    '%2e%2e/%2e%2e/x.exe',
    'v1/x.exe?y=1',
    'v1/x.exe#y',
    'v1/sub/x.exe',
    'v1/..\\x.exe',
  ]) assert.equal(isReleaseUrl(`${BASE}/${rest}`), false, rest);
  assert.equal(isReleaseUrl('https://example.com/kindling-control-spark-amps/releases/download/v1/x.exe'), false);
});

test('a pre-release build is offered the final version', () => {
  assert.equal(findUpdate([release('0.5.0', ALL)], { current: '0.5.0-beta.1', target: ANDROID }).version, '0.5.0');
});

test('no update for dev builds or bad data', () => {
  assert.equal(findUpdate([release('0.5.0', ALL)], { current: 'dev', target: ANDROID }), null);
  assert.equal(findUpdate({ message: 'Not Found' }, { current: '0.1.0', target: ANDROID }), null);
  assert.equal(findUpdate([null, { tag_name: 'nightly' }], { current: '0.1.0', target: ANDROID }), null);
});

test('checkForUpdate calls the Releases API and explains rate limits', async () => {
  let seen;
  const fetch = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, json: async () => [release('0.5.0', ALL)] };
  };
  const u = await checkForUpdate({ current: '0.4.0', target: DEB, fetch });
  assert.equal(seen.url, RELEASES_API);
  assert.equal(seen.opts.headers.Accept, 'application/vnd.github+json');
  assert.equal(seen.opts.credentials, undefined, 'no cookies or credentials');
  assert.equal(u.asset.name, 'kindling-control-0.5.0-linux-amd64.deb');
  await assert.rejects(checkForUpdate({ current: '0.4.0', target: DEB, fetch: async () => ({ ok: false, status: 403 }) }), /limiting/);
  await assert.rejects(checkForUpdate({ current: '0.4.0', target: DEB, fetch: async () => ({ ok: false, status: 500 }) }), /500/);
});

test('updateTarget asks the desktop bridge or the Android plugin', async () => {
  const desktop = (packaging) => ({ updates: { info: async () => ({ platform: 'linux', arch: 'x64', packaging }) } });
  assert.deepEqual(await updateTarget({ desktop: desktop('appimage'), plugin: null }), APPIMAGE);
  assert.equal(await updateTarget({ desktop: desktop(null), plugin: null }), null, 'unpackaged desktop app');
  assert.deepEqual(await updateTarget({ desktop: null, plugin: { info: async () => ({ available: true }) } }), ANDROID);
  assert.equal(await updateTarget({ desktop: null, plugin: { info: async () => ({ available: false }) } }), null, 'installed by Google Play');
  assert.equal(await updateTarget({ desktop: null, plugin: null }), null, 'browser, iOS, Google Play build');
});

test('installKind describes the install step', () => {
  assert.equal(installKind(ANDROID), 'android');
  assert.equal(installKind(WIN), 'installer');
  assert.equal(installKind(APPIMAGE), 'restart');
  assert.equal(installKind(DEB), 'open');
});

test('the automatic check is on by default, daily, and remembers the setting', async () => {
  let t = 1_000_000;
  const storage = memory();
  const fetch = async () => ({ ok: true, json: async () => [release('0.5.0', ALL)] });
  const u = createUpdater({ current: '0.4.0', target: WIN, storage, fetch, now: () => t });
  assert.equal(u.available, true);
  assert.equal(u.auto, true);
  assert.equal(u.due, true);
  assert.equal((await u.check({ manual: false })).version, '0.5.0');
  assert.equal(u.due, false, 'checked just now');
  t += CHECK_INTERVAL_MS;
  assert.equal(u.due, true);
  u.auto = false;
  assert.equal(u.due, false);
  assert.equal(JSON.parse(storage.m.get(STORAGE_KEY)).auto, false);
  assert.equal(createUpdater({ current: '0.4.0', target: WIN, storage, fetch }).auto, false, 'kept across launches');
});

test('a skipped version is not offered automatically, but a manual check still shows it', async () => {
  const fetch = async () => ({ ok: true, json: async () => [release('0.5.0', ALL)] });
  const u = createUpdater({ current: '0.4.0', target: WIN, storage: memory(), fetch });
  u.skip('0.5.0');
  assert.equal(await u.check({ manual: false }), null);
  assert.equal((await u.check({ manual: true })).version, '0.5.0');
});

test('no updater without a target or in a dev build', async () => {
  const fetch = async () => assert.fail('must not call GitHub');
  for (const u of [createUpdater({ current: '0.4.0', target: null, fetch }), createUpdater({ current: 'dev', target: WIN, fetch })]) {
    assert.equal(u.available, false);
    assert.equal(u.due, false);
    assert.equal(await u.check(), null);
    await assert.rejects(u.download({ asset: {} }), /not available/);
    await assert.rejects(u.install({ asset: {} }), /not available/);
  }
});

test('desktop install: downloads through the bridge with progress, then installs that file', async () => {
  const calls = [];
  let progressCb;
  const desktop = {
    updates: {
      onProgress: (cb) => {
        progressCb = cb;
        return () => calls.push('off');
      },
      download: async (req) => {
        calls.push(['download', req]);
        progressCb({ received: 5, total: 10 });
        return '/tmp/update/file.exe';
      },
      install: async (file) => {
        calls.push(['install', file]);
        return { status: 'started' };
      },
    },
  };
  const update = findUpdate([release('0.5.0', ALL)], { current: '0.4.0', target: WIN });
  const u = createUpdater({ current: '0.4.0', target: WIN, desktop, plugin: null });
  const progress = [];
  await assert.rejects(u.install(update), /download the update first/);
  await u.download(update, { onProgress: (p) => progress.push(p) });
  assert.equal(u.isDownloaded(update), true);
  assert.deepEqual(await u.install(update), { status: 'started' });
  assert.deepEqual(calls[0], ['download', { url: update.asset.url, sha256: 'a'.repeat(64), size: 1234, name: 'kindling-control-0.5.0-win-x64.exe' }]);
  assert.equal(calls[1], 'off');
  assert.deepEqual(calls[2], ['install', '/tmp/update/file.exe']);
  assert.deepEqual(progress, [{ received: 5, total: 10 }]);
});

test('Android install: a second press after the permission screen installs without downloading again', async () => {
  const calls = [];
  const plugin = {
    addListener: async (event, cb) => {
      calls.push(['listen', event]);
      cb({ received: 1, total: 2 });
      return { remove: async () => calls.push('remove') };
    },
    download: async (req) => {
      calls.push(['download', req.name]);
      return { file: req.name };
    },
    install: async ({ file }) => {
      calls.push(['install', file]);
      return { status: calls.filter((c) => c[0] === 'install').length === 1 ? 'permission' : 'started' };
    },
  };
  const update = findUpdate([release('0.5.0', ALL)], { current: '0.4.0', target: ANDROID });
  const u = createUpdater({ current: '0.4.0', target: ANDROID, desktop: null, plugin });
  await u.download(update);
  assert.equal((await u.install(update)).status, 'permission');
  await u.download(update); // pressing the button again: already downloaded, no second download
  assert.equal((await u.install(update)).status, 'started');
  assert.deepEqual(calls, [
    ['listen', 'progress'],
    ['download', 'kindling-control-0.5.0-android.apk'],
    'remove',
    ['install', 'kindling-control-0.5.0-android.apk'],
    ['install', 'kindling-control-0.5.0-android.apk'],
  ]);
});

test('a failed install forgets the download, so the next press downloads again', async () => {
  let downloads = 0;
  let fail = true;
  const desktop = {
    updates: {
      download: async () => (++downloads, '/tmp/x.exe'),
      install: async () => {
        if (fail) throw new Error('the downloaded file changed since it was checked; download it again');
        return { status: 'started' };
      },
    },
  };
  const u = createUpdater({ current: '0.4.0', target: WIN, desktop, plugin: null });
  const update = findUpdate([release('0.5.0', ALL)], { current: '0.4.0', target: WIN });
  await u.download(update);
  await assert.rejects(u.install(update), /changed/);
  assert.equal(u.isDownloaded(update), false);
  fail = false;
  await u.download(update);
  assert.equal(downloads, 2);
  assert.equal((await u.install(update)).status, 'started');
});

test('downloading names the version while its download runs', async () => {
  let finish;
  const desktop = { updates: { download: () => new Promise((r) => (finish = r)) } };
  const u = createUpdater({ current: '0.4.0', target: WIN, desktop, plugin: null });
  const update = findUpdate([release('0.5.0', ALL)], { current: '0.4.0', target: WIN });
  assert.equal(u.downloading, null);
  const p = u.download(update);
  assert.equal(u.downloading, '0.5.0');
  finish('/tmp/x.exe');
  await p;
  assert.equal(u.downloading, null);
});

test('install refuses files from anywhere but this repository\'s releases, and one download at a time', async () => {
  let release_;
  const desktop = { updates: { download: () => new Promise((r) => (release_ = r)), install: async () => ({ status: 'started' }) } };
  const u = createUpdater({ current: '0.4.0', target: WIN, desktop, plugin: null });
  await assert.rejects(u.download({ version: '0.5.0', asset: { url: 'https://example.com/x.exe' } }), /not a release file/);
  const dotted = `${BASE}/v1/../../../../evil/repo/releases/download/v1/kindling-control-9.9.9-win-x64.exe`;
  await assert.rejects(u.download({ version: '9.9.9', asset: { url: dotted } }), /not a release file/);
  const update = findUpdate([release('0.5.0', ALL)], { current: '0.4.0', target: WIN });
  const other = findUpdate([release('0.6.0', ALL)], { current: '0.4.0', target: WIN });
  const first = u.download(update);
  await assert.rejects(u.download(other), /already downloading/);
  release_('/tmp/x.exe');
  await first;
  assert.equal((await u.install(update)).status, 'started');
});
