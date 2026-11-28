// Electron shell for Windows, macOS and Linux. It loads the same web app from
// src/ over a private secure scheme (Web Bluetooth needs a secure context) and
// supplies the Bluetooth device chooser Chromium shows in a normal browser.

import { app, BrowserWindow, ipcMain, net, protocol, shell } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, normalize, sep } from 'node:path';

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
