import { BrowserWindow, Notification } from 'electron';
import type { NotificationConstructorOptions } from 'electron';
import { APP_NAME } from '../shared/constants';
import { loadSettings } from './settings';
import { isMainWindow, revealWindow } from './window';
import type { ChatMessage } from '../shared/protocol';

/**
 * Aviso do sistema quando chega mensagem no chat.
 *
 * Mora no main de propósito: o renderer só recebe aviso quando está vivo e em
 * primeiro plano no Chromium, e é justamente com a janela escondida que a
 * notificação importa. Aqui também é onde o clique consegue trazer a janela
 * de volta.
 */
export function notifyChat(message: ChatMessage, selfId: string | null): void {
  // A própria mensagem ecoando de volta não é novidade para ninguém.
  if (selfId && message.fromId === selfId) return;

  const { notifications } = loadSettings();
  if (!notifications.desktopOnMessage) return;

  const window = BrowserWindow.getAllWindows().filter(isMainWindow).find((candidate) => !candidate.isDestroyed());
  if (notifications.onlyWhenUnfocused && window && isForeground(window)) return;

  showDesktopNotification(window, {
    title: message.username || APP_NAME,
    body: describeBody(message, notifications.showPreview),
    silent: true, // o som já é do app, tocado pelo renderer conforme o volume.
  });

}

export function notifyMutedSpeech(window: BrowserWindow): boolean {
  const { notifications } = loadSettings();
  if (!notifications.mutedSpeechReminder || isForeground(window)) return false;
  return showDesktopNotification(window, {
    title: 'Only · Microfone mutado',
    body: 'Você está falando. Reative o microfone para a sala ouvir.',
    silent: notifications.volume <= 0,
  });
}

export function notifyUpdate(version: string | undefined, portable: boolean): void {
  const window = BrowserWindow.getAllWindows().filter(isMainWindow).find((candidate) => !candidate.isDestroyed());
  if (!window || isForeground(window)) return;
  showDesktopNotification(window, {
    title: portable ? 'Only · Nova versão disponível' : 'Only · Atualização pronta',
    body: version ? `Abra o Only para atualizar para a versão ${version}.` : 'Abra o Only para atualizar.',
    silent: true,
  });
}

function isForeground(window: BrowserWindow): boolean {
  return window.isFocused() && window.isVisible() && !window.isMinimized();
}

function showDesktopNotification(window: BrowserWindow | undefined, options: NotificationConstructorOptions): boolean {
  if (!Notification.isSupported()) return false;
  try {
    const notification = new Notification(options);
    notification.on('click', () => {
      const target = window ?? BrowserWindow.getAllWindows().filter(isMainWindow).find((candidate) => !candidate.isDestroyed());
      if (target) revealWindow(target);
    });
    notification.show();
    return true;
  } catch (error) {
    // Sistema sem suporte real (ou sem permissão) não derruba a conversa.
    console.error('[only] não deu para mostrar o aviso do sistema:', error);
    return false;
  }
}

/** Uma linha curta: prévia quando permitido e legível, senão o genérico. */
function describeBody(message: ChatMessage, showPreview: boolean): string {
  const attachment = message.attachment ? 'enviou uma imagem' : '';
  if (!showPreview) return attachment || 'mandou uma mensagem';

  const text = message.text.trim();
  if (!text) return attachment || 'mandou uma mensagem';
  const preview = text.length > 120 ? `${text.slice(0, 119)}…` : text;
  return attachment ? `${preview} (com imagem)` : preview;
}
