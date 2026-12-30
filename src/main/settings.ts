import type { SettingsPatch } from '../shared/ipc';
import { isMainWindow } from './window';
import { app, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS, mergeSettings, updateAudioSettings, sanitizeIceServers, type Settings } from '../shared/settings';
import { sanitizeProfileSettings } from '../shared/profile';

/**
 * Persistência das preferências, em JSON dentro de `userData`.
 *
 * Escrita é síncrona de propósito: o arquivo tem alguns KB e assim uma
 * alteração feita segundos antes de fechar o app não se perde.
 */

let cache: Settings | null = null;

function filePath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

export function loadSettings(): Settings {
  if (cache) return cache;
  try {
    cache = mergeSettings(JSON.parse(readFileSync(filePath(), 'utf-8')));
  } catch {
    // Arquivo ausente na primeira execução, ou corrompido: começa do padrão.
    cache = { ...DEFAULT_SETTINGS };
  }
  return cache;
}

/**
 * Aplica um patch parcial. O renderer manda só o que mudou, então mesclamos
 * por seção para não zerar o resto.
 */
export function updateSettings(patch: SettingsPatch): Settings {
  const current = loadSettings();
  const next: Settings = {
    audio: patch.audio ? updateAudioSettings(current.audio, patch.audio) : current.audio,
    chat: { ...current.chat, ...(patch.chat ?? {}) },
    shortcuts: { ...current.shortcuts, ...(patch.shortcuts ?? {}) },
    screen: { ...current.screen, ...(patch.screen ?? {}) },
    notifications: { ...current.notifications, ...(patch.notifications ?? {}) },
    network: {
      ...current.network,
      ...(patch.network ?? {}),
      // A lista de ICE vai inteira ou não vai: mesclar item a item faria um
      // servidor apagado voltar do nada na próxima gravação.
      iceServers: patch.network?.iceServers
        ? sanitizeIceServers(patch.network.iceServers)
        : current.network.iceServers,
    },
    security: { ...current.security, ...(patch.security ?? {}) },
    app: {
      ...current.app,
      ...(patch.app ?? {}),
      clipBufferSeconds: patch.app?.clipBufferSeconds === undefined ? current.app.clipBufferSeconds
        : patch.app.clipBufferSeconds === 30 || patch.app.clipBufferSeconds === 60 ? patch.app.clipBufferSeconds : 0,
    },
    profile: patch.profile
      ? sanitizeProfileSettings({ ...current.profile, ...patch.profile }, current.profile)
      : current.profile,
    // `peers` é substituído inteiro quando vem: é assim que dá para remover uma
    // pessoa da lista em vez de só sobrescrever.
    peers: patch.peers
      ? ({ ...current.peers, ...patch.peers } as Settings['peers'])
      : current.peers,
  };

  cache = next;
  persist(next);
  if (next.app.startWithWindows !== current.app.startWithWindows) applySystemSettings(next);
  broadcast(next);
  return next;
}

export function resetSettings(): Settings {
  cache = { ...DEFAULT_SETTINGS };
  persist(cache);
  applySystemSettings(cache);
  broadcast(cache);
  return cache;
}

function persist(settings: Settings): void {
  try {
    mkdirSync(dirname(filePath()), { recursive: true });
    writeFileSync(filePath(), JSON.stringify(settings, null, 2), 'utf-8');
  } catch (error) {
    console.error('[only] não deu para salvar as configurações', error);
  }
}

function broadcast(settings: Settings): void {
  for (const window of BrowserWindow.getAllWindows().filter(isMainWindow)) {
    if (!window.isDestroyed()) window.webContents.send('event:settings', settings);
  }
}

/** O que depende do sistema operacional, não do renderer. */
export function applySystemSettings(settings: Settings): void {
  try {
    app.setLoginItemSettings({
      openAtLogin: settings.app.startWithWindows,
      // Abrir junto com o Windows sem janela pulando na cara é o comportamento
      // esperado de um app que fica de fundo.
      args: ['--hidden'],
    });
  } catch (error) {
    console.error('[only] não deu para configurar o início automático', error);
  }
}
