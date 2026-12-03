import { app, BrowserWindow, ipcMain } from 'electron';
import { createMainWindow, isMainWindow, revealWindow } from './window';
import { registerIpcHandlers, disposeSession } from './ipc/handlers';
import { registerDisplayMediaHandler } from './screenSource';
import { registerUpdater, startUpdateChecks, stopUpdateChecks } from './updater';
import { applySystemSettings, loadSettings } from './settings';
import { registerShortcuts, unregisterShortcuts } from './shortcuts';
import { createTray, destroyTray } from './tray';
import { logToFile, step } from './log';
import { APP_PROTOCOL } from '../shared/constants';
import { IPC, IPC_EVENT } from '../shared/ipc';
import { parseInvite } from '../shared/inviteLink';

// Uma segunda instância seria útil só para testes locais (host + convidado na
// mesma máquina), então em desenvolvimento não bloqueamos instâncias extras.
const isDev = process.env.NODE_ENV === 'development';

/** Só é seguro esconder a janela se existe um ícone para trazê-la de volta. */
let trayActive = false;

/**
 * Rede de segurança do processo principal.
 *
 * Num app comum, morrer numa exceção é aceitável. Aqui não: este processo é o
 * servidor de todo mundo que está na sala. Derrubar a conversa inteira por
 * causa de um erro isolado é sempre pior do que seguir em frente mancando.
 */
process.on('uncaughtException', (error) => {
  logToFile('erro', `exceção não tratada: ${error.stack ?? error.message}`);
  notifyRenderer(`erro interno contornado: ${error.message}`);
});

process.on('unhandledRejection', (reason) => {
  logToFile('erro', `promessa rejeitada: ${reason instanceof Error ? reason.stack : String(reason)}`);
});

function notifyRenderer(detail: string): void {
  for (const window of BrowserWindow.getAllWindows().filter(isMainWindow)) {
    try {
      if (!window.isDestroyed()) window.webContents.send('event:error', detail);
    } catch {
      // Janela morrendo no meio do envio: nada a fazer.
    }
  }
}

/**
 * Só uma instância. Sem isto, abrir o app de novo quando ele já está escondido
 * na bandeja cria um segundo processo que também não aparece — e o usuário
 * acumula cópias invisíveis rodando de fundo.
 */
const primary = app.requestSingleInstanceLock();

if (!primary) {
  // `quit()` é assíncrono e o resto do arquivo continuava correndo: a segunda
  // abertura chegava a montar janela, bandeja e atalhos globais antes de
  // morrer — roubando o atalho de mudo de quem já estava de pé, e piscando
  // uma janela vazia. `exit` corta na hora, antes do `whenReady`.
  logToFile('boot', 'já existe uma instância — saindo');
  app.exit(0);
}

let pendingInvite: string | null = null;

function receiveInvite(args: string[]): void {
  const invite = args.find((arg) => arg.startsWith(`${APP_PROTOCOL}://`) && parseInvite(arg)?.relayRoom);
  if (!invite) return;
  pendingInvite = invite;
  for (const window of BrowserWindow.getAllWindows().filter(isMainWindow)) {
    if (!window.isDestroyed()) window.webContents.send(IPC_EVENT.inviteActivated);
  }
}

if (primary) receiveInvite(process.argv);
app.on('second-instance', (_event, args) => {
  receiveInvite(args);
  logToFile('boot', 'segunda abertura — trazendo a janela existente para a frente');
  const [window] = BrowserWindow.getAllWindows().filter(isMainWindow);
  if (window) revealWindow(window);
});

app.whenReady().then(() => {
  // Cinto e suspensório: se o `exit` acima não tiver alcançado o processo,
  // ninguém aqui pode subir uma segunda cópia do app.
  if (!primary) return;

  logToFile('boot', `iniciando — empacotado: ${app.isPackaged}`);

  const settings = loadSettings();
  step('preferências do sistema', () => applySystemSettings(settings));

  // Cada etapa isolada: uma falhando não pode impedir a janela de abrir, que é
  // o que transformava um erro qualquer em "app invisível rodando de fundo".
  step('canais IPC', () => registerIpcHandlers());
  ipcMain.handle(IPC.takePendingInvite, () => {
    const invite = pendingInvite;
    pendingInvite = null;
    return invite;
  });
  if (app.isPackaged && process.platform === 'win32' && !process.windowsStore && !process.env.PORTABLE_EXECUTABLE_FILE) {
    step('links de convite', () => app.setAsDefaultProtocolClient(APP_PROTOCOL));
  }
  step('captura de tela', () => registerDisplayMediaHandler());
  step('atualizador', () => registerUpdater());
  step('atalhos globais', () => registerShortcuts(settings));

  const window = step('janela', () => createMainWindow());
  if (!window) {
    logToFile('boot', 'sem janela — encerrando em vez de virar processo fantasma');
    app.quit();
    return;
  }

  // A bandeja pode falhar (ícone ausente). Nesse caso o "fechar esconde" fica
  // desligado: melhor encerrar de verdade do que sumir sem volta.
  const hasTray =
    settings.app.minimizeToTray && step('bandeja', () => createTray(window)) === true;
  trayActive = hasTray;
  if (settings.app.minimizeToTray && !hasTray) {
    logToFile('boot', 'bandeja indisponível — fechar a janela vai encerrar o app');
  }

  startUpdateChecks();
  logToFile('boot', 'pronto');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().filter(isMainWindow).length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Com a bandeja de pé, fechar a janela não encerra: o servidor do host
  // precisa continuar existindo enquanto a conversa durar.
  if (!trayActive) app.quit();
});

// Fecha sockets e libera a porta mapeada antes de sair.
app.on('before-quit', () => {
  stopUpdateChecks();
  unregisterShortcuts();
  destroyTray();
  disposeSession();
});

if (!isDev) {
  app.setAppUserModelId('com.gabrielnoah.only');
}
