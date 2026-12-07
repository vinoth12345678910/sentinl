// Sentinel desktop app (Electron): every Sentinel server you use, in one window.
// The list is local to this computer. Each server opens in its own isolated browser session. If a server is linked to a
// Sentinel account, its login page offers "Sign in with your Sentinel account".
const { app, BrowserWindow, Menu, Tray, ipcMain, shell, nativeImage } = require('electron');
const path = require('path');
const inst = require('./lib/instances');

const file = () => path.join(app.getPath('userData'), 'instances.json');
let win; let tray;
const open = new Map(); // id -> BrowserWindow

function openServer(item) {
  if (open.has(item.id)) { open.get(item.id).focus(); return; }
  const w = new BrowserWindow({
    width: 1280, height: 860, title: `Sentinel: ${item.name}`,
    webPreferences: { partition: `persist:server-${item.id}`, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  open.set(item.id, w);
  w.on('closed', () => open.delete(item.id));
  // Stay inside this server; everything else opens in the normal browser
  const inside = (u) => { try { return new URL(u).origin === item.url; } catch { return false; } };
  w.webContents.setWindowOpenHandler(({ url }) => { if (!inside(url)) shell.openExternal(url); return { action: 'deny' }; });
  w.webContents.on('will-navigate', (e, url) => { if (!inside(url)) { e.preventDefault(); shell.openExternal(url); } });
  w.loadURL(`${item.url}/login`);
}

function createWindow() {
  win = new BrowserWindow({
    width: 520, height: 640, title: 'Sentinel',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

ipcMain.handle('instances:list', async () => {
  const list = inst.load(file());
  return Promise.all(list.map(async (i) => ({ ...i, online: await inst.ping(i.url) })));
});
ipcMain.handle('instances:add', (e, v) => inst.add(file(), v || {}));
ipcMain.handle('instances:remove', (e, id) => { inst.remove(file(), String(id)); });
ipcMain.handle('instances:open', (e, id) => { const i = inst.load(file()).find((x) => x.id === id); if (i) openServer(i); });

app.whenReady().then(() => {
  if (process.argv.includes('--smoke')) { console.log('SMOKE_OK', app.getVersion()); app.quit(); return; }
  createWindow();
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('Sentinel');
  const rebuild = () => tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Sentinel servers…', click: () => (win ? win.focus() : createWindow()) },
    ...inst.load(file()).map((i) => ({ label: `Open ${i.name}`, click: () => openServer(i) })),
    { type: 'separator' }, { role: 'quit' },
  ]));
  rebuild(); setInterval(rebuild, 30000);
});
app.on('window-all-closed', () => { /* stay in the tray */ });
app.on('activate', () => { if (!win) createWindow(); });
