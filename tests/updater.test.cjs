const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { test } = require('node:test');

const updaterPath = require.resolve('../dist/main/updater.js');

function setup(t, { portable = false, store = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  const app = Object.assign(new EventEmitter(), { isPackaged: true });
  const powerMonitor = new EventEmitter();
  const autoUpdater = new EventEmitter();
  const settings = { app: { checkUpdates: true } };
  const events = [];
  const notices = [];
  const opened = [];
  let requests = 0;
  const electron = {
    app,
    powerMonitor,
    BrowserWindow: {
      getAllWindows: () => [{
        isDestroyed: () => false,
        webContents: { send: (channel, status) => events.push([channel, status]) },
      }],
    },
    shell: { openExternal: async (url) => opened.push(url) },
  };
  autoUpdater.checkForUpdates = async () => {
    ++requests;
    autoUpdater.emit('checking-for-update');
    autoUpdater.emit('update-not-available');
    return null;
  };
  const dependencies = {
    electron,
    'electron-updater': { autoUpdater },
    './settings': { loadSettings: () => settings },
    './notify': { notifyUpdate: (...args) => notices.push(args) },
  };
  const previousLoad = Module._load;
  Module._load = function (id, parent, ...args) {
    if (parent?.filename === updaterPath && Object.hasOwn(dependencies, id)) return dependencies[id];
    return previousLoad.apply(this, [id, parent, ...args]);
  };
  const savedPortable = process.env.PORTABLE_EXECUTABLE_FILE;
  const savedStore = Object.getOwnPropertyDescriptor(process, 'windowsStore');
  let updater;
  try {
    if (portable) process.env.PORTABLE_EXECUTABLE_FILE = 'Only-portable.exe';
    else delete process.env.PORTABLE_EXECUTABLE_FILE;
    Object.defineProperty(process, 'windowsStore', { value: store, configurable: true });
    updater = require(updaterPath);
    updater.registerUpdater();
  } finally {
    Module._load = previousLoad;
    if (savedPortable === undefined) delete process.env.PORTABLE_EXECUTABLE_FILE;
    else process.env.PORTABLE_EXECUTABLE_FILE = savedPortable;
    if (savedStore) Object.defineProperty(process, 'windowsStore', savedStore);
    else delete process.windowsStore;
    delete require.cache[updaterPath];
  }
  t.after(() => updater.stopUpdateChecks());
  return { app, powerMonitor, autoUpdater, updater, settings, events, notices, opened, requests: () => requests };
}

test('consulta na abertura, com a janela aberta ou na bandeja, e evita consultas repetidas', async (t) => {
  const { app, powerMonitor, updater, settings, requests } = setup(t);
  updater.startUpdateChecks();
  updater.startUpdateChecks();
  t.mock.timers.tick(3999);
  assert.equal(requests(), 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(requests(), 1);

  app.emit('browser-window-focus');
  powerMonitor.emit('resume');
  assert.equal(requests(), 1);
  t.mock.timers.tick(5 * 60 * 1000);
  powerMonitor.emit('resume');
  await Promise.resolve();
  assert.equal(requests(), 2);
  t.mock.timers.tick(591_000);
  assert.equal(requests(), 2);
  t.mock.timers.tick(5_000);
  await Promise.resolve();
  assert.equal(requests(), 3);

  settings.app.checkUpdates = false;
  t.mock.timers.tick(15 * 60 * 1000);
  app.emit('browser-window-focus');
  assert.equal(requests(), 3);
  await updater.checkForUpdates();
  assert.equal(requests(), 4);
  updater.stopUpdateChecks();
  settings.app.checkUpdates = true;
  t.mock.timers.tick(30 * 60 * 1000);
  powerMonitor.emit('resume');
  assert.equal(requests(), 4);
});

test('delega as atualizações à Microsoft Store quando o Only está instalado pela loja', async (t) => {
  const { app, powerMonitor, updater, autoUpdater, opened, requests } = setup(t, { store: true });
  updater.startUpdateChecks();
  updater.checkForUpdatesInBackground();
  t.mock.timers.tick(15 * 60 * 1000);
  app.emit('browser-window-focus');
  powerMonitor.emit('resume');
  assert.deepEqual(await updater.checkForUpdates(), { state: 'store' });
  await updater.installUpdate();
  assert.deepEqual(opened, []);
  assert.equal(requests(), 0);
  assert.equal(autoUpdater.listenerCount('update-available'), 0);
});

test('bloqueia a checagem durante o download e trata falhas para tentar novamente', async (t) => {
  const { autoUpdater, updater, notices } = setup(t);
  let rejectDownload;
  autoUpdater.checkForUpdates = async () => {
    autoUpdater.emit('checking-for-update');
    autoUpdater.emit('update-available', { version: '0.1.13' });
    return { downloadPromise: new Promise((_resolve, reject) => { rejectDownload = reject; }) };
  };
  assert.equal(autoUpdater.autoDownload, true);
  assert.equal((await updater.checkForUpdates()).state, 'downloading');
  const firstDownload = rejectDownload;
  await updater.checkForUpdates();
  assert.equal(rejectDownload, firstDownload);
  rejectDownload(new Error('Conexão caiu'));
  await Promise.resolve();
  assert.deepEqual(updater.getUpdateStatus(), { state: 'unavailable', detail: 'Conexão caiu' });
  await updater.checkForUpdates();
  assert.notEqual(rejectDownload, firstDownload);
  autoUpdater.emit('update-downloaded', { version: '0.1.13' });
  assert.deepEqual(await updater.checkForUpdates(), { state: 'ready', version: '0.1.13' });
  assert.deepEqual(notices, [['0.1.13', false]]);
});

test('o portátil informa a versão e abre a página oficial sem aplicar um instalador', async (t) => {
  const { autoUpdater, updater, notices, opened } = setup(t, { portable: true });
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  autoUpdater.emit('update-available', { version: '0.1.13' });
  autoUpdater.emit('update-available', { version: '0.1.13' });
  assert.deepEqual(updater.getUpdateStatus(), { state: 'available', version: '0.1.13' });
  assert.deepEqual(notices, [['0.1.13', true]]);
  await updater.installUpdate();
  assert.deepEqual(opened, ['https://github.com/gabrielnoah01/Dc2/releases/latest']);
});
