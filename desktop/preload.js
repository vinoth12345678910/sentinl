const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('sentinel', {
  list: () => ipcRenderer.invoke('instances:list'),
  add: (v) => ipcRenderer.invoke('instances:add', v),
  remove: (id) => ipcRenderer.invoke('instances:remove', id),
  open: (id) => ipcRenderer.invoke('instances:open', id),
});
