const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('tomeDesktop', {
  isElectron: true,
  platform: process.platform
});
