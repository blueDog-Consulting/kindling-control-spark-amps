// Desktop in-app updates: what may be downloaded, the SHA-256 check, and each install path (desktop/updater.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { packaging, checkRequest, download, install, sha256File, DOWNLOAD_PREFIX } from '../desktop/updater.js';

const URL_BASE = 'https://github.com/blueDog-Consulting/kindling-control-spark-amps/releases/download/v0.5.0/';
const body = Buffer.from('pretend installer '.repeat(5000));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const req = (name, extra = {}) => ({ url: URL_BASE + name, name, sha256: sha(body), size: body.length, ...extra });
const EXE = 'kindling-control-0.5.0-win-x64.exe';
const APPIMAGE = 'kindling-control-0.5.0-linux-x86_64.AppImage';

/** A fetch that serves `data` in a few chunks, like a real download. */
const fakeFetch = (data, { status = 200 } = {}) => async (url) => {
  fakeFetch.last = url;
  return {
    ok: status === 200,
    status,
    headers: new Headers({ 'content-length': String(data.length) }),
    body: (async function* () {
      for (let i = 0; i < data.length; i += 30000) yield data.subarray(i, i + 30000);
    })(),
  };
};

test('packaging: only a packaged app updates itself, and says how it was installed', () => {
  assert.equal(packaging({ isPackaged: false, platform: 'win32' }), null);
  assert.equal(packaging({ isPackaged: true, platform: 'win32', env: {} }), 'nsis');
  assert.equal(packaging({ isPackaged: true, platform: 'darwin', env: {} }), 'dmg');
  const mounted = { APPIMAGE: '/home/me/KC.AppImage', APPDIR: '/tmp/.mount_KCabc' };
  assert.equal(packaging({ isPackaged: true, platform: 'linux', env: mounted, execPath: '/tmp/.mount_KCabc/kindling-control' }), 'appimage');
  assert.equal(
    packaging({ isPackaged: true, platform: 'linux', env: mounted, execPath: '/opt/KindlingControl/kindling-control' }),
    'deb',
    'a .deb install started from another AppImage inherits APPIMAGE but doesn\'t run from its APPDIR',
  );
  assert.equal(packaging({ isPackaged: true, platform: 'linux', env: { APPIMAGE: '/x.AppImage' }, execPath: '/x' }), 'deb');
  assert.equal(packaging({ isPackaged: true, platform: 'linux', env: {} }), 'deb');
  assert.equal(packaging({ isPackaged: true, platform: 'freebsd', env: {} }), null);
});

test('checkRequest only accepts this repository\'s release files of the right kind', () => {
  assert.ok(DOWNLOAD_PREFIX.startsWith('https://github.com/'));
  assert.equal(checkRequest(req(EXE), 'nsis').name, EXE);
  assert.throws(() => checkRequest({ ...req(EXE), url: `https://example.com/${EXE}` }, 'nsis'), /not a KindlingControl release/);
  assert.throws(() => checkRequest({ ...req(EXE), url: `http://github.com/bluedog-consulting/kindling-control-spark-amps/releases/download/v1/${EXE}` }, 'nsis'), /not a/);
  assert.throws(() => checkRequest({ ...req(EXE), url: `${URL_BASE}${EXE}?x=1` }, 'nsis'), /not a/);
  for (const rest of [
    `../../../../evil/repo/releases/download/v1/${EXE}`,
    `v1/../../../../evil/repo/releases/download/v1/${EXE}`,
    `%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/repo/releases/download/v1/${EXE}`,
    `v1/%2e%2e/${EXE}`,
    `v1/sub/${EXE}`,
  ]) assert.throws(() => checkRequest({ ...req(EXE), url: DOWNLOAD_PREFIX + rest }, 'nsis'), /not a KindlingControl release/, rest);
  assert.throws(() => checkRequest({ ...req(EXE), name: '../../evil.exe' }, 'nsis'), /file name/);
  assert.throws(() => checkRequest({ ...req(EXE), name: 'kindling-control-0.5.0-other.exe' }, 'nsis'), /file name/, 'name must match the URL');
  assert.throws(() => checkRequest(req(EXE), 'appimage'), /different kind/);
  assert.throws(() => checkRequest(req(EXE, { sha256: 'abc' }), 'nsis'), /checksum/);
});

test('download writes the file, reports progress and checks the SHA-256', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-update-'));
  const progress = [];
  const file = await download(req(EXE), { dir, kind: 'nsis', fetchImpl: fakeFetch(body), onProgress: (p) => progress.push(p) });
  assert.equal(file, join(dir, EXE));
  assert.deepEqual(await readFile(file), body);
  assert.equal(fakeFetch.last, URL_BASE + EXE);
  assert.ok(progress.length >= 2);
  assert.deepEqual(progress.at(-1), { received: body.length, total: body.length });
});

test('a damaged download is deleted, and an HTTP error fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-update-'));
  const bad = Buffer.from(body);
  bad[10] ^= 1;
  await assert.rejects(download(req(EXE), { dir, kind: 'nsis', fetchImpl: fakeFetch(bad) }), /checksum mismatch/);
  assert.deepEqual(await readdir(dir), [], 'nothing left behind');
  await assert.rejects(download(req(EXE), { dir, kind: 'nsis', fetchImpl: fakeFetch(body, { status: 404 }) }), /404/);
});

test('a write error (disk full, unwritable folder) fails the download instead of hanging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-update-'));
  await mkdir(join(dir, `${EXE}.part`)); // the stream can't open a folder as its file: an 'error' event
  await assert.rejects(download(req(EXE), { dir, kind: 'nsis', fetchImpl: fakeFetch(body) }), /EISDIR/);
});

test('sha256File re-checks a file before it is installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-update-'));
  await writeFile(join(dir, 'f'), body);
  assert.equal(await sha256File(join(dir, 'f')), sha(body));
});

test('install (Windows): a blocked installer is an error and the app stays open', async () => {
  let quit = false;
  const sys = {
    spawn: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
      return child;
    },
    quit: () => (quit = true),
  };
  await assert.rejects(install('/tmp/x.exe', 'nsis', sys), /couldn't start the installer \(EACCES\)/);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(quit, false);
});

test('install (Windows): runs the installer detached, then quits', async () => {
  const calls = [];
  const sys = {
    spawn: (f, args, opts) => {
      calls.push(['spawn', f, args, opts]);
      const child = new EventEmitter();
      child.unref = () => calls.push('unref');
      setImmediate(() => child.emit('spawn'));
      return child;
    },
    quit: () => calls.push('quit'),
  };
  assert.deepEqual(await install('/tmp/x.exe', 'nsis', sys), { status: 'started' });
  await new Promise((r) => setTimeout(r, 350));
  assert.deepEqual(calls, [['spawn', '/tmp/x.exe', [], { detached: true, stdio: 'ignore' }], 'unref', 'quit']);
});

test('install (AppImage): replaces the AppImage, keeps it executable, and restarts it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-appimage-'));
  const current = join(dir, 'KindlingControl.AppImage');
  await writeFile(current, 'old version');
  const downloaded = join(dir, APPIMAGE);
  await writeFile(downloaded, body);
  let relaunched;
  const result = await install(downloaded, 'appimage', { appImage: current, relaunch: (p) => (relaunched = p) });
  assert.deepEqual(result, { status: 'started' });
  assert.deepEqual(await readFile(current), body);
  assert.equal((await stat(current)).mode & 0o111, 0o111, 'executable');
  assert.equal(relaunched, current);
  assert.deepEqual((await readdir(dir)).sort(), ['KindlingControl.AppImage'], 'download and temp file removed');
});

test('install (AppImage): a folder it can\'t write to fails without naming the user\'s files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kc-appimage-'));
  const downloaded = join(dir, APPIMAGE);
  await writeFile(downloaded, body);
  await assert.rejects(
    install(downloaded, 'appimage', { appImage: join(dir, 'missing-folder', 'KC.AppImage'), relaunch: () => assert.fail() }),
    /couldn't replace the AppImage \((ENOENT|EACCES|[A-Z]+)\); check that its folder is writable$/,
  );
});

test('install (.deb, .dmg): hands the file to the system', async () => {
  let opened;
  assert.deepEqual(await install('/dl/x.deb', 'deb', { openPath: async (f) => ((opened = f), '') }), { status: 'opened', file: '/dl/x.deb' });
  assert.equal(opened, '/dl/x.deb');
  await assert.rejects(install('/dl/x.dmg', 'dmg', { openPath: async () => 'no app for it' }), /no app for it/);
});

test('the main process wires the bridge to the updater and the preload exposes only these calls', async () => {
  const main = await readFile(new URL('../desktop/main.js', import.meta.url), 'utf8');
  const preload = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  for (const ch of ['update:info', 'update:download', 'update:install']) {
    assert.ok(main.includes(`ipcMain.handle('${ch}'`), `main handles ${ch}`);
    assert.ok(preload.includes(`'${ch}'`), `preload calls ${ch}`);
  }
  assert.match(main, /file !== updateFile/, 'install only takes the file this process downloaded and checked');
});
