// Electron shell for Windows, macOS and Linux. It loads the same web app from
// src/ over a private secure scheme (Web Bluetooth needs a secure context) and
// supplies the Bluetooth device chooser Chromium shows in a normal browser.

import { app, BrowserWindow, ipcMain, net, protocol, shell } from 'electron';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, normalize, sep } from 'node:path';
import * as updater from './updater.js';

const root = fileURLToPath(new URL('../src/', import.meta.url));
const SCHEME = 'kindling';

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// Web Bluetooth is still behind a flag in Chromium on Linux. Turn on just that feature rather than
// enable-experimental-web-platform-features, which turns on every experimental Blink feature.
if (process.platform === 'linux') app.commandLine.appendSwitch('enable-features', 'WebBluetooth');

// One app at a time: two windows would fight over the same amp. A second launch focuses the first.
const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) app.quit();
let mainWindow = null;
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

let pendingBluetoothCallback = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1240,
    height: 880,
    minWidth: 380,
    minHeight: 500,
    title: 'KindlingControl',
    icon: fileURLToPath(new URL('../src/icons/icon-512.png', import.meta.url)), // Windows/Linux window + taskbar
    backgroundColor: '#121417',
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // Called repeatedly while scanning, each time with the full list so far.
  win.webContents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault();
    pendingBluetoothCallback = callback;
    win.webContents.send(
      'bt:devices',
      devices.map((d) => ({ id: d.deviceId, name: d.deviceName })),
    );
  });

  const query = process.argv.includes('--mock') ? '?mock=Spark%20GO' : '';
  win.loadURL(`${SCHEME}://app/index.html${query}`);
  return win;
}

// Every window (the app, the guide and the Console windows) gets the same link rules:
// external https links open in the real browser; only our own scheme loads inside the app.
app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    // The user guide ("Open in a new window" in Help) opens in its own locked-down window.
    if (url.startsWith(`${SCHEME}://app/guide/`)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1000,
          height: 820,
          title: 'KindlingControl user guide',
          backgroundColor: '#0d0e10',
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }, // no preload
        },
      };
    }
    // The popped-out Console: same origin, so the app window can move its live Console into it.
    if (url === `${SCHEME}://app/console.html`) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 760,
          height: 680,
          title: 'KindlingControl console',
          backgroundColor: '#121417',
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }, // no preload
        },
      };
    }
    if (url.startsWith('https:')) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${SCHEME}:`)) {
      e.preventDefault();
      if (url.startsWith('https:')) shell.openExternal(url);
    }
  });
});

ipcMain.on('bt:select', (_e, id) => {
  if (!pendingBluetoothCallback) return;
  pendingBluetoothCallback(id || ''); // '' cancels requestDevice()
  pendingBluetoothCallback = null;
});

// In-app updates (desktop/updater.js). The page finds the update on GitHub; this side downloads only
// this repository's release files, checks the SHA-256 and installs. Nothing happens unless the user asks.
const updateKind = () => updater.packaging({ isPackaged: app.isPackaged });
let updateFile = null; // { file, sha256 } of the last download that was checked; install() only takes that one
ipcMain.handle('update:info', () => ({ platform: process.platform, arch: process.arch, packaging: updateKind() }));
ipcMain.handle('update:download', async (e, req) => {
  const kind = updateKind();
  if (!kind) throw new Error('this copy of the app can\'t update itself');
  // .deb/.dmg are finished by the user in the system's installer, so keep them where they can find them.
  // Everything else goes to this user's own app-data folder, never a shared temp folder.
  const dir = kind === 'deb' || kind === 'dmg' ? app.getPath('downloads') : join(app.getPath('userData'), 'updates');
  updateFile = null;
  // the private folder holds only the current update: clear older installers (never the Downloads folder)
  if (kind === 'nsis' || kind === 'appimage') await rm(dir, { recursive: true, force: true });
  const file = await updater.download(req, {
    dir,
    kind,
    fetchImpl: (url, opts) => net.fetch(url, opts),
    onProgress: (p) => !e.sender.isDestroyed() && e.sender.send('update:progress', p),
  });
  updateFile = { file, sha256: req.sha256 };
  return file;
});
ipcMain.handle('update:install', async (_e, file) => {
  const kind = updateKind();
  if (!kind || !updateFile || file !== updateFile.file) throw new Error('download the update first');
  // check the file again right before using it: it may have sat on disk since the download
  if ((await updater.sha256File(updateFile.file)) !== updateFile.sha256) {
    updateFile = null;
    throw new Error('the downloaded file changed since it was checked; download it again');
  }
  return updater.install(updateFile.file, kind, {
    spawn,
    openPath: (f) => shell.openPath(f),
    appImage: process.env.APPIMAGE,
    quit: () => app.quit(),
    relaunch: (execPath) => {
      app.relaunch({ execPath, args: process.argv.slice(1) });
      app.exit(0);
    },
  });
});

app.whenReady().then(() => {
  if (!isFirstInstance) return; // quitting: the first instance has been focused instead
  protocol.handle(SCHEME, (req) => {
    const { pathname } = new URL(req.url);
    const file = normalize(join(root, decodeURIComponent(pathname)));
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  mainWindow = createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
