// In-app updates for the desktop app: download a release file, check its SHA-256, and install it.
// The renderer (src/app/updates.js) finds the update on GitHub and asks for it over IPC (main.js);
// this side only accepts files from this repository's GitHub Releases, and never installs a file whose
// hash doesn't match GitHub's digest. Plain Node: tested in test/desktop-updater.test.js.

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const DOWNLOAD_PREFIX = 'https://github.com/bluedog-consulting/kindling-control-spark-amps/releases/download/';
/** Release file names: kindling-control-<version>-<os>-<arch>.<ext>, nothing else. */
const NAME = /^kindling-control-[0-9A-Za-z.-]+\.(exe|AppImage|deb|dmg)$/;
const EXT = { nsis: 'exe', appimage: 'AppImage', deb: 'deb', dmg: 'dmg' };

/**
 * How this copy of the app was installed, or null when it can't update itself (not packaged: npm run desktop).
 * Linux: an AppImage sets APPIMAGE to its own path; anything else packaged is the .deb.
 */
export function packaging({ isPackaged, platform = process.platform, env = process.env }) {
  if (!isPackaged) return null;
  if (platform === 'win32') return 'nsis';
  if (platform === 'darwin') return 'dmg';
  if (platform === 'linux') return env.APPIMAGE ? 'appimage' : 'deb';
  return null;
}

/** Throws unless `req` is a release file of ours, of the kind this app installs. */
export function checkRequest(req, kind) {
  const url = String(req?.url ?? '');
  const name = String(req?.name ?? '');
  if (!url.toLowerCase().startsWith(DOWNLOAD_PREFIX.toLowerCase()) || /[?#]/.test(url)) throw new Error('not a KindlingControl release file');
  if (!NAME.test(name) || basename(new URL(url).pathname) !== name) throw new Error('unexpected file name');
  if (!name.endsWith(`.${EXT[kind]}`)) throw new Error('that file is for a different kind of install');
  if (!/^[0-9a-f]{64}$/.test(String(req?.sha256 ?? ''))) throw new Error('missing checksum');
  return { url, name, sha256: req.sha256, size: Number(req.size) || 0 };
}

/**
 * Download `req.url` to `dir/req.name`, hashing as it goes. Deletes the file and throws if the SHA-256
 * doesn't match. `fetchImpl` follows GitHub's redirect to its file host. Resolves the file path.
 */
export async function download(req, { dir, kind, fetchImpl = globalThis.fetch, onProgress = () => {} }) {
  const { url, name, sha256, size } = checkRequest(req, kind);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  const part = `${file}.part`;
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || size;
  const hash = createHash('sha256');
  const out = createWriteStream(part);
  let received = 0;
  let last = 0;
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      received += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (received - last > 256 * 1024 || received === total) {
        last = received;
        onProgress({ received, total });
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    await rm(part, { force: true });
    throw err;
  }
  if (hash.digest('hex') !== sha256) {
    await rm(part, { force: true });
    throw new Error('the downloaded file is damaged (checksum mismatch); nothing was installed');
  }
  await rename(part, file);
  onProgress({ received, total: received });
  return file;
}

/**
 * Start installing a downloaded, checked file. `sys` carries the Electron calls (tests pass fakes):
 * { spawn, openPath, relaunch, quit, appImage }.
 *   nsis      run the installer and quit, so it can replace the app (the installer shows its own window)
 *   appimage  replace the running AppImage file and restart it
 *   deb, dmg  hand the file to the system (Software Install / Finder); the user finishes there
 */
export async function install(file, kind, sys) {
  if (kind === 'nsis') {
    sys.spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => sys.quit(), 300);
    return { status: 'started' };
  }
  if (kind === 'appimage') {
    const target = sys.appImage;
    if (!target) throw new Error('not running as an AppImage');
    const next = join(dirname(target), `.${basename(target)}.update`);
    try {
      await copyFile(file, next);
      await chmod(next, 0o755);
      await rename(next, target); // atomic on one file system; the running copy keeps its old inode
    } catch (err) {
      await rm(next, { force: true });
      throw new Error(`couldn't replace ${basename(target)} (${err.code ?? err.message}); the new version is in ${file}`);
    }
    await rm(file, { force: true });
    sys.relaunch(target);
    return { status: 'started' };
  }
  const err = await sys.openPath(file);
  if (err) throw new Error(`couldn't open the downloaded file: ${err}`);
  return { status: 'opened', file };
}
