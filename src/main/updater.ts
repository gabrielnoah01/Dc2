import { isMainWindow } from './window';
import { app, BrowserWindow, powerMonitor, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { IPC_EVENT, type UpdateStatus } from '../shared/ipc';
import { notifyUpdate } from './notify';
import { loadSettings } from './settings';

const RELEASES_URL = 'https://github.com/gabrielnoah01/Dc2/releases/latest';
const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MIN_CHECK_GAP_MS = 5 * 60 * 1000;
const STARTUP_DELAY_MS = 4_000;
const managedByStore = process.windowsStore;

let current: UpdateStatus = managedByStore ? { state: 'store' } : { state: 'idle' };
let lastCheckedAt = -Infinity;
let checking = false;
let installing = false;
let notifiedVersion: string | undefined;
let stopSchedule: (() => void) | undefined;

function publish(status: UpdateStatus): void {
  current = status;
  for (const window of BrowserWindow.getAllWindows().filter(isMainWindow)) {
    if (!window.isDestroyed()) window.webContents.send(IPC_EVENT.update, status);
  }

  if ((status.state === 'ready' || status.state === 'available') && status.version !== notifiedVersion) {
    notifiedVersion = status.version;
    notifyUpdate(status.version, status.state === 'available');
  }
}

export function getUpdateStatus(): UpdateStatus {
  return current;
}

export function registerUpdater(): void {
  if (managedByStore) return;
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
  autoUpdater.autoDownload = !portable;
  autoUpdater.autoInstallOnAppQuit = !portable;
  autoUpdater.logger = null;

  autoUpdater.on('checking-for-update', () => {
    if (current.state !== 'available') publish({ state: 'checking' });
  });
  autoUpdater.on('update-available', ({ version }) => {
    if (portable) publish({ state: 'available', version });
    else publish({ state: 'downloading', version, percent: 0 });
  });
  autoUpdater.on('update-not-available', () => publish({ state: 'idle' }));
  autoUpdater.on('download-progress', (progress) => {
    const percent = Math.round(progress.percent);
    if (current.state === 'downloading' && current.percent === percent && current.transferred !== undefined) return;
    publish({
      state: 'downloading',
      version: current.version,
      percent,
      speed: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    });
  });
  autoUpdater.on('update-downloaded', ({ version }) => publish({ state: 'ready', version }));
  autoUpdater.on('error', reportError);
}

function reportError(error: unknown): void {
  if (current.state === 'available' || current.state === 'unavailable') return;
  publish({
    state: 'unavailable',
    detail: error instanceof Error ? error.message : String(error),
  });
}

export function checkForUpdatesInBackground(): void {
  if (managedByStore || !app.isPackaged || !loadSettings().app.checkUpdates) return;
  if (Date.now() - lastCheckedAt < MIN_CHECK_GAP_MS) return;
  void checkForUpdates();
}

export function startUpdateChecks(): void {
  if (managedByStore || stopSchedule || !app.isPackaged) return;

  const startup = setTimeout(checkForUpdatesInBackground, STARTUP_DELAY_MS);
  const interval = setInterval(checkForUpdatesInBackground, CHECK_INTERVAL_MS);
  startup.unref();
  interval.unref();
  app.on('browser-window-focus', checkForUpdatesInBackground);
  powerMonitor.on('resume', checkForUpdatesInBackground);

  stopSchedule = () => {
    clearTimeout(startup);
    clearInterval(interval);
    app.off('browser-window-focus', checkForUpdatesInBackground);
    powerMonitor.off('resume', checkForUpdatesInBackground);
  };
}

export function stopUpdateChecks(): void {
  stopSchedule?.();
  stopSchedule = undefined;
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  if (managedByStore || checking || current.state === 'downloading' || current.state === 'ready') return current;
  if (!app.isPackaged) {
    publish({ state: 'unavailable', detail: 'O atualizador está disponível na versão empacotada.' });
    return current;
  }

  checking = true;
  lastCheckedAt = Date.now();
  try {
    const result = await autoUpdater.checkForUpdates();
    void result?.downloadPromise?.catch(reportError);
  } catch (error) {
    reportError(error);
  } finally {
    checking = false;
  }
  return current;
}

export async function installUpdate(): Promise<void> {
  if (current.state === 'available') {
    await shell.openExternal(RELEASES_URL);
    return;
  }
  if (current.state !== 'ready' || installing) return;
  installing = true;
  setImmediate(() => {
    autoUpdater.quitAndInstall(false, true);
    installing = false;
  });
}
