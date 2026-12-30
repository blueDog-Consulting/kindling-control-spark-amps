// In-app updates for the desktop app: download a release file, check its SHA-256, and install it.
// The renderer (src/app/updates.js) finds the update on GitHub and asks for it over IPC (main.js);
// this side only accepts files from this repository's GitHub Releases, and never installs a file whose
// hash doesn't match GitHub's digest. Plain Node: tested in test/desktop-updater.test.js.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const DOWNLOAD_PREFIX = 'https://github.com/bluedog-consulting/kindling-control-spark-amps/releases/download/';
/** Release file names: kindling-control-<version>-<os>-<arch>.<ext>, nothing else. */
const NAME = /^kindling-control-[0-9A-Za-z.-]+\.(exe|AppImage|deb|dmg)$/;
/** What may follow DOWNLOAD_PREFIX: one tag segment and the file name. No '/', '%', '?' or '#' anywhere else,
 *  so no dot segments (plain or percent-encoded) can lead out of this repository. */
const REST = /^v[0-9A-Za-z.-]+\/([^/%?#\\]+)$/;
const EXT = { nsis: 'exe', appimage: 'AppImage', deb: 'deb', dmg: 'dmg' };

/**
 * How this copy of the app was installed, or null when it can't update itself (not packaged: npm run desktop).
 * Linux: an AppImage sets APPIMAGE to its own path and APPDIR to where it is mounted. Both are inherited by
 * child processes, so a .deb install started from some other AppImage (a terminal, a launcher) would see
 * them too: only count it as an AppImage when this executable really runs from inside APPDIR.
 */
export function packaging({ isPackaged, platform = process.platform, env = process.env, execPath = process.execPath }) {
  if (!isPackaged) return null;
  if (platform === 'win32') return 'nsis';
  if (platform === 'darwin') return 'dmg';
  if (platform === 'linux') {
    const dir = env.APPDIR ? (env.APPDIR.endsWith(sep) ? env.APPDIR : env.APPDIR + sep) : '';
    return env.APPIMAGE && dir && String(execPath).startsWith(dir) ? 'appimage' : 'deb';
  }
  return null;
}

/** Throws unless `req` is a release file of ours, of the kind this app installs. */
export function checkRequest(req, kind) {
  const raw = String(req?.url ?? '');
  const name = String(req?.name ?? '');
  if (!raw.toLowerCase().startsWith(DOWNLOAD_PREFIX.toLowerCase())) throw new Error('not a KindlingControl release file');
  const rest = REST.exec(raw.slice(DOWNLOAD_PREFIX.length));
  if (!rest) throw new Error('not a KindlingControl release file');
  if (!NAME.test(name) || rest[1] !== name) throw new Error('unexpected file name');
  // the URL that is fetched is the parsed one; with REST it can't differ from the raw string, but check anyway
  const url = new URL(raw).href;
  if (!url.toLowerCase().startsWith(DOWNLOAD_PREFIX.toLowerCase()) || !url.endsWith(`/${name}`)) throw new Error('not a KindlingControl release file');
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
  let received = 0;
  let last = 0;
  try {
    // pipeline() handles backpressure and rejects on any stream error (disk full, unwritable folder)
    await pipeline(async function* () {
      for await (const chunk of res.body) {
        hash.update(chunk);
        received += chunk.length;
        if (received - last > 256 * 1024 || received === total) {
          last = received;
          onProgress({ received, total });
        }
        yield chunk;
      }
    }, createWriteStream(part));
  } catch (err) {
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

/** SHA-256 of a file on disk, as hex. */
export async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), async function* (src) {
    for await (const chunk of src) hash.update(chunk);
  });
  return hash.digest('hex');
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
    // spawn() reports a failed launch (blocked by antivirus, file gone) through 'error', after it returns:
    // only quit once the installer has really started.
    const child = sys.spawn(file, [], { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (err) => reject(new Error(`couldn't start the installer (${err.code ?? err.message})`)));
    });
    child.unref();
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
      // no file names or paths: this message can end up in an (opted-in) error report
      throw new Error(`couldn't replace the AppImage (${err.code ?? 'error'}); check that its folder is writable`);
    }
    await rm(file, { force: true });
    sys.relaunch(target);
    return { status: 'started' };
  }
  const err = await sys.openPath(file);
  if (err) throw new Error(`couldn't open the downloaded file: ${err}`);
  return { status: 'opened', file };
}
