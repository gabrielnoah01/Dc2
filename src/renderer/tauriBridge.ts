import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { IPC_EVENT, type OnlyApi, type WindowActivityState } from '@shared/ipc';

function call<T>(method: string, payload: unknown = null): Promise<T> {
  return invoke('only_request', { method, payload });
}

function subscribe<T>(channel: string, handler: (payload: T) => void): () => void {
  let active = true;
  let unlisten: (() => void) | undefined;
  void listen<T>(channel, event => {
    if (active) handler(event.payload);
  }).then(remove => {
    if (active) unlisten = remove;
    else remove();
  }).catch(error => console.error('Only:', channel, error));
  return () => {
    active = false;
    unlisten?.();
  };
}

function subscribeWindowActivity(handler: (activity: WindowActivityState) => void): () => void {
  let received = false;
  let active = true;
  const remove = subscribe<WindowActivityState>(IPC_EVENT.windowActivity, activity => {
    received = true;
    handler(activity);
  });
  void call<WindowActivityState>('windowActivity').then(activity => {
    if (active && !received) handler(activity);
  }).catch(error => console.error('Only:', error));
  return () => { active = false; remove(); };
}

export const usesTauri = isTauri();

export function windowCommand(action: 'minimize' | 'toggleMaximize' | 'close'): void {
  void call('windowCommand', action).catch(error => console.error('Only:', error));
}

if (usesTauri) {
  const api: OnlyApi = {
    supportsShareAudio: navigator.platform.startsWith('Win'),
    nativeScreenPicker: true,
    createServer: options => call('createServer', options),
    joinServer: options => call('joinServer', options),
    leave: () => call('leave'),
    reconnectNow: () => call('reconnectNow'),
    cancelReconnect: () => call('cancelReconnect'),
    forgetLastSession: () => call('forgetLastSession'),
    takePendingInvite: () => call('takePendingInvite'),
    searchChat: query => call('searchChat', query),
    sendChat: payload => call('sendChat', payload),
    getPin: () => call('getPin'),
    saveClip: (kind, data) => invoke('save_clip', data, { headers: { 'x-only-clip-kind': kind } }),
    setClipBuffer: active => call('setClipBuffer', active),
    setPin: id => call('setPin', id),
    kick: id => call('kick', id),
    rotateInvite: () => call('rotateInvite'),
    notifyMutedSpeech: () => call('notifyMutedSpeech'),
    requestAttachment: id => call('requestAttachment', id),
    listConversations: () => call('listConversations'),
    deleteConversation: id => call('deleteConversation', id),
    clearConversation: id => call('clearConversation', id),
    sendSignal: payload => call('sendSignal', payload),
    setScreenShare: active => call('setScreenShare', active),
    floatOnTop: enabled => call('floatOnTop', enabled),
    closeFloatingScreen: () => call('floatClose'),
    toggleFloatingFullscreen: () => call('floatToggleFullscreen'),
    hideSharingIndicator: () => call('hideSharingIndicator'),
    startSystemAudio: async (onChunk) => {
      const url = await invoke<string>('start_system_audio');
      const socket = new WebSocket(url);
      socket.binaryType = 'arraybuffer';
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          socket.close();
          reject(new Error('Tempo esgotado ao conectar ao canal de áudio do sistema.'));
        }, 5000);
        socket.addEventListener('open', () => {
          window.clearTimeout(timer);
          resolve();
        }, { once: true });
        socket.addEventListener('error', () => {
          window.clearTimeout(timer);
          reject(new Error('Não foi possível conectar ao canal de áudio do sistema.'));
        }, { once: true });
      });
      socket.addEventListener('message', (event) => {
        if (event.data instanceof ArrayBuffer) {
          onChunk(event.data);
        }
      });
      let stopped = false;
      return async () => {
        if (stopped) return;
        stopped = true;
        socket.close();
        await invoke('stop_system_audio').catch(() => undefined);
      };
    },
    getScreenSources: async () => [],
    selectScreenSource: async () => false,
    checkUpdate: () => call('checkUpdate'),
    getUpdateStatus: () => call('getUpdateStatus'),
    installUpdate: () => call('installUpdate'),
    getSettings: () => call('getSettings'),
    updateSettings: patch => call('updateSettings', patch),
    resetSettings: () => call('resetSettings'),
    testShortcut: accelerator => call('testShortcut', accelerator),
    decideJoin: (id, accept) => call('decideJoin', { id, accept }),
    listJoinRequests: () => call('listJoinRequests'),
    openExternal: url => call('openExternal', url),
    getLocalActivity: () => call('getLocalActivity'),
    updateProfilePresence: payload => call('updateProfilePresence', payload),
    onParticipants: handler => subscribe(IPC_EVENT.participants, handler),
    onPin: handler => subscribe(IPC_EVENT.pin, handler),
    onChat: handler => subscribe(IPC_EVENT.chat, handler),
    onHistory: handler => subscribe(IPC_EVENT.history, handler),
    onAttachment: handler => subscribe(IPC_EVENT.attachment, handler),
    onSignal: handler => subscribe(IPC_EVENT.signal, handler),
    onScreenShare: handler => subscribe(IPC_EVENT.screenShare, handler),
    onDisconnected: handler => subscribe(IPC_EVENT.disconnected, handler),
    onReconnect: handler => subscribe(IPC_EVENT.reconnect, handler),
    onError: handler => subscribe(IPC_EVENT.error, handler),
    onUpdate: handler => subscribe(IPC_EVENT.update, handler),
    onJoinRequests: handler => subscribe(IPC_EVENT.joinRequests, handler),
    onJoinPending: handler => subscribe(IPC_EVENT.joinPending, handler),
    onSettings: handler => subscribe(IPC_EVENT.settings, handler),
    onShortcut: handler => subscribe(IPC_EVENT.shortcut, handler),
    onWindowActivity: subscribeWindowActivity,
    onConnection: handler => subscribe(IPC_EVENT.connection, handler),
    onManagedIce: handler => subscribe(IPC_EVENT.managedIce, handler),
    onInviteActivated: handler => subscribe(IPC_EVENT.inviteActivated, handler),
    onLocalActivity: handler => subscribe(IPC_EVENT.localActivity, handler),
  };
  window.only = api;
}
