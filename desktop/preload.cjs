// Minimal bridge for the Bluetooth device picker and in-app updates. Nothing else from Node or
// Electron is exposed to the page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kindlingDesktop', {
  platform: process.platform,
  onBluetoothDevices: (cb) => ipcRenderer.on('bt:devices', (_e, devices) => cb(devices)),
  selectBluetoothDevice: (id) => ipcRenderer.send('bt:select', id),
  // In-app updates (desktop/updater.js): the main process only downloads this repo's release files.
  updates: {
    info: () => ipcRenderer.invoke('update:info'),
    download: (req) => ipcRenderer.invoke('update:download', req),
    install: (file) => ipcRenderer.invoke('update:install', file),
    onProgress(cb) {
      const listener = (_e, p) => cb(p);
      ipcRenderer.on('update:progress', listener);
      return () => ipcRenderer.removeListener('update:progress', listener);
    },
  },
});
