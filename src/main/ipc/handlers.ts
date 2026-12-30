import { isMainWindow } from '../window';
import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { isSafeExternalUrl } from '../../shared/chatLinks';
import type { ParticipantProfile, UserActivity } from '../../shared/profile';
import { writeFile } from 'node:fs/promises';
import { listScreenSources, selectScreenSource } from '../screenSource';
import { checkForUpdates, checkForUpdatesInBackground, getUpdateStatus, installUpdate } from '../updater';
import { loadSettings, resetSettings, updateSettings } from '../settings';
import {
  appendMessage,
  attachmentDataUrl,
  clearMessages,
  closeConversation,
  currentConversationId,
  deleteConversation,
  listConversations,
  openConversation,
  pruneConversations,
  pruneEmptyConversations,
  pruneMessages,
  recentMessages,
  searchConversation,
} from '../chatStore';
import { notifyChat, notifyMutedSpeech } from '../notify';
import { registerShortcuts } from '../shortcuts';
import { globalShortcut } from 'electron';
import type { SettingsPatch } from '../../shared/ipc';
import { HostServer } from '../network/hostServer';
import { GuestClient } from '../network/guestClient';
import { createRelayKey, DomainHostRelay, parseManagedIceServers } from '../network/domainRelay';
import { mapPort, unmapPort, type PortMappingResult } from '../network/upnp';
import { startTunnel, stopTunnel } from '../network/tunnel';
import { resolveLocalIp, resolvePublicIp } from '../network/publicIp';
import {
  ActionResult,
  ConnectionUpdate,
  CreateServerOptions,
  CreateServerResult,
  IPC,
  IPC_EVENT,
  IncomingSignal,
  JoinServerOptions,
  JoinServerResult,
  ReconnectedSession,
  ReconnectStatus,
  Role,
  ScreenSource,
  SignalPayload,
} from '../../shared/ipc';
import type { LastSession } from '../../shared/settings';
import { DOMAIN_RELAY_HOST } from '../../shared/domainRelay';
import { randomUUID } from 'node:crypto';
import { type HistoryPage, type HistoryQuery, ChatMessage, ChatQuote, Participant, RoomFeatures, ServerMessage } from '../../shared/protocol';
import {
  InviteInfo,
  buildInviteCode,
  buildInviteUrl,
  generateToken,
  inviteLabel,
  parseInvite,
} from '../../shared/inviteLink';

interface Session {
  role: Exclude<Role, null>;
  host?: HostServer;
  guest?: GuestClient;
  relay?: DomainHostRelay;
  retiredRelays?: Set<DomainHostRelay>;
  inviteUpdate?: ConnectionUpdate;
  rotating?: boolean;
  getPin?: () => ChatQuote | null;
}

let session: Session | null = null;
const searches = new Map<string, (page?: HistoryPage) => void>();

function searchSaved(query: HistoryQuery, since: number, firstId?: string | null): Promise<HistoryPage> {
  const chat = loadSettings().chat;
  const cutoff = chat.retentionDays > 0 ? Math.max(since, Date.now() - chat.retentionDays * 86_400_000) : since;
  if (!chat.saveHistory || chat.retentionDays === 0) return Promise.resolve({ since: cutoff, messages: [] });
  return searchConversation(query, cutoff, cutoff === since ? firstId : undefined);
}


// ---------------------------------------------------------------------------
// Volta automática depois de uma queda
// ---------------------------------------------------------------------------

/** O host guarda a conversa e o convidado guarda o link da sala em que entrou. */
type ReconnectPlan =
  | {
      role: 'host';
      label: string;
      username: string;
      port: number;
      conversationId?: string;
    }
  | { role: 'guest'; label: string; username: string; invite: string };

/**
 * Espera crescente para voltar à sala após uma interrupção temporária da rede.
 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 20_000, 30_000, 30_000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length;

let plan: ReconnectPlan | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let attempt = 0;
let retryReason = '';
let retrying = false;

/**
 * Cada socket carrega o número da sessão que o criou: um cliente antigo que
 * fecha tarde não pode derrubar a sessão que já voltou.
 */
let generation = 0;

function emitReconnect(status: ReconnectStatus): void {
  broadcastToRenderer(IPC_EVENT.reconnect, status);
}

/** Grava a sala no disco — é o que a tela inicial lê para oferecer a volta. */
function rememberSession(dropped: boolean, reason?: string): void {
  if (!plan) return;
  const last: LastSession = {
    role: plan.role,
    label: plan.label,
    invite: plan.role === 'guest' ? plan.invite : '',
    username: plan.username,
    conversationId: plan.role === 'host' ? plan.conversationId : undefined,
    port: plan.role === 'host' ? plan.port : undefined,
    endedAt: Date.now(),
    dropped,
    reason,
  };
  updateSettings({ app: { lastSession: last } });
}

function planFromLastSession(last: LastSession): ReconnectPlan | null {
  if (last.role === 'guest') {
    if (!last.invite) return null;
    return { role: 'guest', label: last.label, username: last.username, invite: last.invite };
  }
  if (!last.port) return null;
  return {
    role: 'host',
    label: last.label,
    username: last.username,
    port: last.port,
    conversationId: last.conversationId,
  };
}

async function connectFromPlan(saved: ReconnectPlan): Promise<ActionResult<ReconnectedSession>> {
  if (saved.role === 'guest') {
    const result = await rejoin(saved.invite, saved.username);
    if (!result.ok) return result;
    return { ok: true, data: { state: 'reconnected', role: 'guest', ...result.data } };
  }

  const result = await startHostSession({
    username: saved.username,
    port: saved.port,
    conversationId: saved.conversationId,
    useDomain: saved.label === DOMAIN_RELAY_HOST,
  });
  if (!result.ok) return result;

  const { selfId, participants, features, token: _token, ...connection } = result.data;
  return {
    ok: true,
    data: {
      state: 'reconnected',
      role: 'host',
      selfId,
      participants,
      screenSharerIds: [],
      features,
      connection,
    },
  };
}

function clearRetryTimer(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Desiste da volta sem apagar o rastro: usado ao abrir uma sala nova. */
function forgetPlan(): void {
  clearRetryTimer();
  plan = null;
  attempt = 0;
  retrying = false;
  retryReason = '';
}

/**
 * O socket caiu sem ninguém ter pedido. A tela da sala continua de pé: quem
 * estava conversando não perde o histórico nem a lista de quem estava lá.
 */
function handleDrop(reason: string, from: number, ended: boolean): void {
  if (from !== generation) return; // eco de uma sessão antiga
  session = null;

  if (ended) {
    const closedInvite = plan?.role === 'guest' ? plan.invite : undefined;
    forgetPlan();
    updateSettings({
      app: {
        lastSession: null,
        recentServers: loadSettings().app.recentServers.filter((server) => server.invite !== closedInvite),
      },
    });
    broadcastToRenderer(IPC_EVENT.disconnected, reason);
    return;
  }

  const autoReconnect = loadSettings().app.autoReconnect;
  rememberSession(true, reason);

  if (!plan || !autoReconnect) {
    // Sem volta automática a sessão acabou aqui — mas a sala fica salva para o
    // convite da tela inicial.
    plan = null;
    broadcastToRenderer(IPC_EVENT.disconnected, reason);
    return;
  }

  attempt = 0;
  retryReason = reason;
  scheduleRetry();
}

function scheduleRetry(): void {
  if (!plan) return;
  const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
  clearRetryTimer();
  emitReconnect({
    state: 'retrying',
    attempt: attempt + 1,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: Date.now() + delay,
    reason: retryReason,
    label: plan.label,
  });
  retryTimer = setTimeout(() => void runRetry(), delay);
}

/** Uma tentativa. Devolve `true` quando a sala voltou. */
async function runRetry(): Promise<boolean> {
  if (!plan || retrying) return false;
  clearRetryTimer();
  retrying = true;
  attempt += 1;

  const current = plan;
  emitReconnect({
    state: 'connecting',
    attempt,
    maxAttempts: MAX_ATTEMPTS,
    reason: retryReason,
    label: current.label,
  });

  try {
    const result = await connectFromPlan(current);

    retrying = false;

    if (result.ok) {
      rememberSession(true, 'o app fechou no meio da conversa');
      emitReconnect(result.data);
      return true;
    }
    retryReason = result.error;
  } catch (error) {
    retrying = false;
    retryReason = error instanceof Error ? error.message : String(error);
  }

  if (attempt >= MAX_ATTEMPTS) {
    giveUp(retryReason);
    return false;
  }
  scheduleRetry();
  return false;
}

function giveUp(reason: string): void {
  const label = plan?.label ?? '';
  rememberSession(true, reason);
  forgetPlan();
  emitReconnect({ state: 'failed', reason, label });
  broadcastToRenderer(IPC_EVENT.disconnected, reason);
}

/**
 * Tenta a volta agora: vale tanto para o botão "tentar de novo" do aviso na
 * sala quanto para o convite da tela inicial depois de o app ter fechado.
 */
async function reconnectNow(): Promise<ActionResult<null>> {
  if (session || retrying) return { ok: false, error: 'já existe uma conexão em andamento' };
  if (!plan) return resumeLastSession();

  clearRetryTimer();
  // Um clique não gasta tentativa: quem está olhando a tela merece paciência.
  if (attempt > 0) attempt -= 1;

  const ok = await runRetry();
  return ok ? { ok: true, data: null } : { ok: false, error: retryReason };
}

/** O cartão da tela inicial faz uma tentativa e permanece disponível se falhar. */
async function resumeLastSession(): Promise<ActionResult<null>> {
  const last = loadSettings().app.lastSession;
  const saved = last ? planFromLastSession(last) : null;
  if (!saved) return { ok: false, error: 'não há sala recente para voltar' };

  retrying = true;
  try {
    const result = await connectFromPlan(saved);
    if (!result.ok) return result;
    plan ??= saved;
    rememberSession(true, 'o app fechou no meio da conversa');
    emitReconnect(result.data);
    return { ok: true, data: null };
  } finally {
    retrying = false;
  }
}

/** O usuário preferiu voltar para a tela inicial. */
async function cancelReconnect(): Promise<void> {
  if (!plan) return;
  const reason = retryReason || 'você cancelou a volta';
  // Desistir é uma saída consciente: nada de insistir na próxima abertura.
  rememberSession(false, reason);
  const label = plan.label;
  forgetPlan();
  emitReconnect({ state: 'failed', reason, label });
}

function forgetLastSession(): void {
  updateSettings({ app: { lastSession: null } });
}

/** Saída pedida pela pessoa: encerra de vez, sem volta automática. */
async function leaveSession(): Promise<void> {
  clearRetryTimer();
  rememberSession(false);
  forgetPlan();
  await disposeSession();
}

/** Reentra pelo código guardado enquanto aquela sala estiver ativa. */
function rejoin(invite: string, username: string): Promise<ActionResult<JoinServerResult>> {
  const parsed = parseInvite(invite);
  if (!parsed) return Promise.resolve({ ok: false, error: 'o convite guardado não vale mais' });
  return startGuestSession(parsed, username);
}

function broadcastToRenderer(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows().filter(isMainWindow)) {
    // A janela pode ser destruída entre a checagem e o envio; e um payload que
    // o Electron não consiga serializar lançaria daqui de dentro.
    try {
      if (!window.isDestroyed()) window.webContents.send(channel, payload);
    } catch (error) {
      console.error('[only] falha ao avisar a interface:', error);
    }
  }
}

export function registerIpcHandlers(): void {
  ipcMain.handle(IPC.createServer, (_event, options: CreateServerOptions) =>
    createServer(options),
  );
  ipcMain.handle(IPC.joinServer, (_event, options: JoinServerOptions) =>
    joinServer(options),
  );
  ipcMain.handle(IPC.leave, () => leaveSession());
  ipcMain.handle(IPC.reconnectNow, () => reconnectNow());
  ipcMain.handle(IPC.cancelReconnect, () => cancelReconnect());
  ipcMain.handle(IPC.listJoinRequests, () =>
    session?.role === 'host' ? (session.host?.listJoinRequests() ?? []) : [],
  );
  ipcMain.handle(IPC.decideJoin, (_event, id: string, accept: boolean) =>
    session?.role === 'host' ? (session.host?.decideJoin(id, accept) ?? false) : false,
  );
  ipcMain.handle(IPC.forgetLastSession, () => forgetLastSession());
  ipcMain.handle(IPC.sendChat, (_event, payload: ChatPayload) => sendChat(payload));
  ipcMain.handle(IPC.saveClip, async (event, kind: 'voice' | 'screen', data: ArrayBuffer): Promise<ActionResult<boolean>> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || !isMainWindow(window) || !session || !(data instanceof ArrayBuffer) ||
        data.byteLength < 4 || data.byteLength > 18 * 1024 * 1024 || (kind !== 'voice' && kind !== 'screen')) {
      return { ok: false, error: 'Clipe inválido.' };
    }
    const bytes = Buffer.from(data);
    if (bytes.readUInt32BE() !== 0x1a45dfa3) return { ok: false, error: 'O formato do clipe não foi reconhecido.' };
    try {
      const now = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
      const name = kind === 'voice' ? 'voz' : 'tela';
      const result = await dialog.showSaveDialog(window, {
        title: 'Salvar clipe', defaultPath: 'Only-' + name + '-' + now + '.webm',
        filters: [{ name: 'WebM', extensions: ['webm'] }],
      });
      if (result.canceled || !result.filePath) return { ok: true, data: false };
      await writeFile(result.filePath, bytes);
      return { ok: true, data: true };
    } catch {
      return { ok: false, error: 'Não foi possível salvar o clipe.' };
    }
  });
  ipcMain.handle(IPC.setClipBuffer, (event, active: boolean) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (typeof active !== 'boolean' || !window || !isMainWindow(window)) return;
    if (session?.host) session.host.setHostClipBuffer(active);
    else session?.guest?.send({ type: 'room:clip-buffer', active });
  });
  ipcMain.handle(IPC.getPin, () => session?.host?.pinnedMessage ?? session?.getPin?.() ?? null);
  ipcMain.handle(IPC.setPin, async (_event, id: string | null) =>
    (await session?.host?.setPin(id).catch(() => false)) ?? false);
  ipcMain.handle(IPC.kick, (_event, id: string) => session?.host?.kick(id) ?? false);
  ipcMain.handle(IPC.rotateInvite, () => rotateInvite());
  ipcMain.handle(IPC.notifyMutedSpeech, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return session && window && !window.isDestroyed() ? notifyMutedSpeech(window) : false;
  });
  ipcMain.handle(IPC.searchChat, async (_event, query: HistoryQuery): Promise<HistoryPage> => {
    if (!session || (!query?.text?.trim() && !query?.anchor)) return { messages: [], since: 0 };
    if (session.role === 'host') return searchSaved(query, 0);
    const guest = session.guest;
    if (!guest) return { messages: [], since: 0 };
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => searches.get(id)?.(), 4500);
      searches.set(id, page => {
        clearTimeout(timer);
        searches.delete(id);
        if (page) resolve(page); else reject(new Error('Histórico remoto indisponível.'));
      });
      guest.send({ type: 'chat:search', requestId: id, query });
    });
  });
  ipcMain.handle(IPC.sendSignal, (_event, payload: SignalPayload) => sendSignal(payload));
  ipcMain.handle(IPC.setScreenShare, (_event, active: boolean) => setScreenShare(active));
  ipcMain.handle(IPC.getScreenSources, () => getScreenSources());
  ipcMain.handle(IPC.selectScreenSource, (_event, sourceId: string, includeAudio?: boolean) =>
    selectScreenSource(sourceId, includeAudio === true),
  );
  ipcMain.handle(IPC.checkUpdate, () => checkForUpdates());
  ipcMain.handle(IPC.getUpdateStatus, () => getUpdateStatus());
  ipcMain.handle(IPC.installUpdate, () => installUpdate());

  ipcMain.handle(IPC.requestAttachment, (_event, messageId: string) =>
    requestAttachment(messageId),
  );
  ipcMain.handle(IPC.listConversations, () => listConversations());
  ipcMain.handle(IPC.deleteConversation, (_event, id: string) => deleteConversation(id));
  ipcMain.handle(IPC.clearConversation, (_event, id: string) => clearMessages(id));

  ipcMain.handle(IPC.getSettings, () => loadSettings());
  ipcMain.handle(IPC.updateSettings, (_event, patch: SettingsPatch) => {
    const wasCheckingForUpdates = loadSettings().app.checkUpdates;
    const settings = updateSettings(patch);
    // Atalho mudou? precisa reprogramar o registro global na hora.
    if (patch.shortcuts || patch.audio?.pttReleaseDelay !== undefined) {
      registerShortcuts(settings);
    }
    if (!wasCheckingForUpdates && settings.app.checkUpdates) checkForUpdatesInBackground();
    return settings;
  });
  ipcMain.handle(IPC.resetSettings, () => {
    const settings = resetSettings();
    registerShortcuts(settings);
    checkForUpdatesInBackground();
    return settings;
  });
  ipcMain.handle(IPC.testShortcut, (_event, accelerator: string) =>
    testShortcut(accelerator),
  );
  ipcMain.handle(IPC.openExternal, async (_event, url: string) => {
    if (typeof url !== 'string' || !isSafeExternalUrl(url.trim())) return false;
    try {
      await shell.openExternal(url.trim());
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle(IPC.getLocalActivity, () => ({ primary: null, music: null }));
  ipcMain.handle(
    IPC.updateProfilePresence,
    (
      _event,
      payload: {
        profile?: ParticipantProfile;
        activity?: UserActivity | null;
        listening?: UserActivity | null;
      },
    ) => {
      if (!session || !payload || typeof payload !== 'object') return;
      if (session.host) session.host.updateHostProfile(payload);
      else session.guest?.send({ type: 'profile:update', ...payload });
    },
  );
}

/**
 * Confere se uma combinação está livre. Registrar e soltar na hora é o único
 * jeito confiável — o Electron não expõe consulta de atalhos de outros apps.
 */
function testShortcut(accelerator: string): { ok: boolean; detail?: string } {
  if (!accelerator) return { ok: true };
  if (globalShortcut.isRegistered(accelerator)) {
    // Já é nosso: continua valendo.
    return { ok: true };
  }
  try {
    const ok = globalShortcut.register(accelerator, () => undefined);
    if (ok) globalShortcut.unregister(accelerator);
    return ok
      ? { ok: true }
      : { ok: false, detail: 'outro programa já usa esta combinação' };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : 'combinação inválida',
    };
  }
}

// ---------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------

async function createServer(
  options: CreateServerOptions,
): Promise<ActionResult<CreateServerResult>> {
  // Abrir uma sala nova desiste da volta para a antiga.
  forgetPlan();
  await disposeSession();

  const result = await startHostSession(options);
  if (result.ok) rememberSession(true, 'o app fechou no meio da conversa');
  return result;
}

/** Toda abertura do servidor gera um convite próprio, inclusive pelo cartão de voltar. */
async function startHostSession(options: CreateServerOptions): Promise<ActionResult<CreateServerResult>> {
  const token = options.useDomain ? createRelayKey() : generateToken();
  const chat = loadSettings().chat;
  let relay: DomainHostRelay | undefined;
  const features = () => ({
    ...currentFeatures(),
    ...((session?.relay ?? relay)?.iceServers.length ? { managedIce: (session?.relay ?? relay)?.iceServers } : {}),
  });

  // Abre (ou cria) a conversa antes do servidor subir: quem entrar já encontra
  // o histórico pronto para ser enviado.
  openConversation({ id: options.conversationId });
  pruneMessages(chat.retentionDays);
  // A conversa recém-aberta já está protegida: a limpeza pula a que está em uso.
  pruneConversations(chat.conversationRetentionDays);
  pruneEmptyConversations();

  const host = new HostServer(token, options.username, {
    onParticipants: (participants: Participant[]) =>
      broadcastToRenderer(IPC_EVENT.participants, participants),
    onChat: (message: ChatMessage) => {
      broadcastToRenderer(IPC_EVENT.chat, message);
      notifyChat(message, host.hostId);
    },
    onPin: message => broadcastToRenderer(IPC_EVENT.pin, message),
    onSignal: (message) => broadcastToRenderer(IPC_EVENT.signal, toIncomingSignal(message)),
    onScreenShare: (sharerIds) => broadcastToRenderer(IPC_EVENT.screenShare, sharerIds),
    onJoinRequests: (requests) => broadcastToRenderer(IPC_EVENT.joinRequests, requests),
    onError: (detail) => broadcastToRenderer(IPC_EVENT.error, detail),
  }, {
    // Com a gravação desligada, a sala funciona igual — só não deixa rastro.
    persist: (message) => (loadSettings().chat.saveHistory ? appendMessage(message) : message),
    search: searchSaved,
    history: () => recentMessages(loadSettings().chat.historyOnJoin),
    attachment: (messageId) => attachmentDataUrl(messageId),
  }, () => loadSettings().security.approval, features);

  try {
    await host.start(options.port);
  } catch (error) {
    closeConversation();
    return { ok: false, error: describePortError(error, options.port) };
  }

  if (options.useDomain) {
    try {
      relay = await DomainHostRelay.create(createRelayKey(), token, options.port, (online) => {
        if (session?.host !== host || !relay || session.relay !== relay) return;
        publishConnection(domainConnection(relay.room, host.inviteToken, online));
        if (online) broadcastToRenderer(IPC_EVENT.managedIce, relay.iceServers);
      });
      await relay.connect();
    } catch (error) {
      await relay?.stop();
      await host.stop();
      closeConversation();
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  session = { role: 'host', host, relay };
  generation += 1;
  startRetentionTimer();

  const localIp = resolveLocalIp() ?? '127.0.0.1';
  plan = {
    role: 'host',
    label: relay ? DOMAIN_RELAY_HOST : `${localIp}:${options.port}`,
    username: options.username,
    port: options.port,
    conversationId: currentConversationId() ?? options.conversationId,
  };

  // O host também vê a conversa que escolheu continuar.
  const history = recentMessages(chat.historyOnJoin);
  if (history.length > 0) {
    setTimeout(() => broadcastToRenderer(IPC_EVENT.history, history), 0);
  }

  // A sala abre na hora com o link de rede local, que já basta para o caso mais
  // comum. UPnP e IP público levam segundos e chegam depois, por evento — antes
  // isso segurava a tela por até 8s à toa.
  if (!relay) void resolveNetworkInBackground(host, options.port);

  return {
    ok: true,
    data: {
      selfId: host.hostId,
      port: options.port,
      token,
      participants: host.getParticipants(),
      ...(relay ? domainConnection(relay.room, token, true) : {
        inviteCode: null,
        inviteUrl: null,
        publicIp: null,
        portStatus: 'checking' as const,
      }),
      localInviteCode: buildInviteCode({ host: localIp, port: options.port, token }),
      localIp,
      features: features(),
    },
  };
}

function publishConnection(update: ConnectionUpdate): void {
  if (session?.host) session.inviteUpdate = update;
  broadcastToRenderer(IPC_EVENT.connection, update);
}

async function rotateInvite(): Promise<ActionResult<null>> {
  const current = session;
  const host = current?.host;
  if (!current || !host || plan?.role !== 'host' || current.rotating) {
    return { ok: false, error: 'A troca de convite não está disponível agora.' };
  }
  const port = plan.port;
  const token = current.relay ? createRelayKey() : generateToken();
  const localInviteCode = buildInviteCode({ host: resolveLocalIp() ?? '127.0.0.1', port, token });
  current.rotating = true;
  let replacement: DomainHostRelay | undefined;
  try {
    const previous = current.relay;
    if (previous) {
      replacement = await DomainHostRelay.create(createRelayKey(), token, port, online => {
        if (session !== current || !replacement || current.relay !== replacement) return;
        publishConnection({ ...domainConnection(replacement.room, host.inviteToken, online), localInviteCode });
        if (online) broadcastToRenderer(IPC_EVENT.managedIce, replacement.iceServers);
      });
      await replacement.connect();
      if (session !== current) {
        await replacement.stop();
        return { ok: false, error: 'A sala foi encerrada.' };
      }
      host.rotateToken(token);
      current.relay = replacement;
      const retired = current.retiredRelays ??= new Set();
      retired.add(previous);
      previous.retire(() => retired.delete(previous));
      publishConnection({ ...domainConnection(replacement.room, token, true), localInviteCode });
      broadcastToRenderer(IPC_EVENT.managedIce, replacement.iceServers);
    } else {
      host.rotateToken(token);
      const update = current.inviteUpdate;
      const parsed = update?.inviteCode ? parseInvite(update.inviteCode) : null;
      const invite = parsed ? { ...parsed, token } : null;
      publishConnection({
        ...(update ?? { publicIp: null, portStatus: 'checking' }),
        localInviteCode,
        inviteCode: invite ? buildInviteCode(invite) : null,
        inviteUrl: invite ? buildInviteUrl(invite) : null,
      });
    }
    return { ok: true, data: null };
  } catch {
    await replacement?.stop();
    return { ok: false, error: 'Não foi possível gerar um novo convite.' };
  } finally {
    current.rotating = false;
  }
}

function domainConnection(room: string, token: string, online: boolean): ConnectionUpdate {
  const invite = { host: DOMAIN_RELAY_HOST, port: 443, secure: true, relayRoom: room, token };
  return {
    inviteCode: buildInviteCode(invite),
    inviteUrl: buildInviteUrl(invite),
    publicIp: null,
    portStatus: online ? 'domain' : 'domain-offline',
  };
}

/** Descobre acesso pela internet sem segurar a abertura da sala. */
async function resolveNetworkInBackground(host: HostServer, port: number): Promise<void> {
  const { network } = loadSettings();
  const [mapping, publicIp] = await Promise.all([
    network.useUpnp
      ? mapPort(port)
      : Promise.resolve<PortMappingResult>({
          status: 'unavailable',
          detail: 'UPnP desligado nas configurações',
        }),
    resolvePublicIp(),
  ]);

  // Se o usuário já fechou o servidor nesse meio tempo, não há o que avisar.
  if (session?.host !== host) return;

  // Se o serviço externo falhar, o roteador ainda sabe o IP de saída.
  const externalIp = publicIp ?? mapping.routerExternalIp ?? null;

  /*
   * "Mapeado" não quer dizer "alcançável". Dois casos comuns de roteador que
   * responde "abri" e ninguém entra:
   *  - CGNAT: o IP que o roteador anuncia é privado (a operadora está no meio).
   *  - NAT duplo: o roteador com quem falamos não é o que tem o IP público —
   *    o IP que o mundo vê é outro, então a porta foi aberta no lugar errado.
   * Nos dois o convite direto nasce quebrado; melhor descobrir agora, sozinho,
   * do que o amigo do outro lado descobrir errando a entrada.
   */
  const doubleNat =
    mapping.status === 'mapped' &&
    !!publicIp &&
    !!mapping.routerExternalIp &&
    publicIp !== mapping.routerExternalIp;
  const directWorks = mapping.status === 'mapped' && !mapping.behindCarrierNat && !doubleNat;

  const detail = doubleNat
    ? `porta aberta no roteador ${mapping.routerExternalIp}, mas a internet chega por ${publicIp} — há outro roteador na frente`
    : mapping.detail;

  const token = host.inviteToken;
  publishConnection({
    inviteCode: directWorks && externalIp ? buildInviteCode({ host: externalIp, port, token }) : null,
    inviteUrl: directWorks && externalIp ? buildInviteUrl({ host: externalIp, port, token }) : null,
    publicIp: externalIp,
    portStatus: directWorks ? 'mapped' : network.useTunnel ? 'tunneling' : 'closed',
    portMappingDetail: detail,
    behindCarrierNat: mapping.behindCarrierNat,
  });

  if (directWorks || !network.useTunnel) return;
  await openTunnelFallback(port, host, externalIp, mapping.behindCarrierNat);
}

/**
 * Plano B: quando a porta não serve, sobe a ponte e troca o convite de internet
 * pelo endereço dela. A sala nunca cai por causa disto — quem já está dentro
 * pelo Wi-Fi continua conversando enquanto o túnel sobe.
 */
async function openTunnelFallback(
  port: number,
  host: HostServer,
  publicIp: string | null,
  behindCarrierNat: boolean | undefined,
): Promise<void> {
  // Retrato do momento: se a pessoa fechar a sala e abrir outra enquanto a
  // ponte sobe, a resposta atrasada não pode contaminar a sala nova.
  const mine = generation;
  const stillMine = () => session?.role === 'host' && generation === mine;

  const hostname = await startTunnel(port, {
    onStage: (stage) => {
      if (!stillMine()) return;
      if (stage.stage === 'downloading') {
        broadcastToRenderer(IPC_EVENT.connection, {
          portStatus: 'tunneling',
          portMappingDetail: `preparando a ponte de internet (${stage.percent}%)`,
        });
      } else if (stage.stage === 'starting') {
        broadcastToRenderer(IPC_EVENT.connection, {
          portStatus: 'tunneling',
          portMappingDetail: 'abrindo a ponte de internet',
        });
      }
    },
  });

  // A sala pode ter fechado (ou virado outra) enquanto a ponte subia.
  if (!stillMine()) {
    if (hostname) await stopTunnel();
    return;
  }

  if (!hostname) {
    publishConnection({
      inviteCode: null,
      inviteUrl: null,
      portStatus: 'closed',
      publicIp,
      portMappingDetail: behindCarrierNat
        ? 'sua operadora usa CGNAT e a ponte de internet não subiu — pela internet, só com a porta liberada por outro caminho'
        : 'não consegui abrir a porta nem subir a ponte de internet',
      behindCarrierNat,
    });
    return;
  }

  const token = host.inviteToken;
  publishConnection({
    inviteCode: buildInviteCode({ host: hostname, port, token, secure: true }),
    inviteUrl: buildInviteUrl({ host: hostname, port, token, secure: true }),
    publicIp,
    portStatus: 'tunnel',
    portMappingDetail: `entrando pela ponte ${hostname} — não precisou mexer no roteador`,
    behindCarrierNat,
  });
}

// ---------------------------------------------------------------------------
// Convidado
// ---------------------------------------------------------------------------

async function joinServer(
  options: JoinServerOptions,
): Promise<ActionResult<JoinServerResult>> {
  forgetPlan();
  await disposeSession();

  const invite = parseInvite(options.invite);
  if (!invite) {
    return { ok: false, error: 'link de convite inválido — cole o código completo' };
  }

  const result = await startGuestSession(invite, options.username);
  if (result.ok) {
    plan = {
      role: 'guest',
      label: inviteLabel(invite),
      username: options.username,
      invite: options.invite.trim(),
    };
    rememberSession(true, 'o app fechou no meio da conversa');
  }
  return result;
}

async function startGuestSession(
  invite: InviteInfo,
  username: string,
): Promise<ActionResult<JoinServerResult>> {
  const mine = generation + 1;

  let accepted: Extract<ServerMessage, { type: 'join:accepted' }> | null = null;
  let pin: ChatQuote | null = null;
  // O convidado acompanha quem está compartilhando; o host manda só as mudanças.
  const sharers = new Set<string>();

  const guest = new GuestClient({
    onPending: (reason) => broadcastToRenderer(IPC_EVENT.joinPending, reason),
    onMessage: (message) => {
      switch (message.type) {
        case 'join:accepted':
          accepted = message;
          // Host de versão antiga não manda a lista; tratar como vazia.
          for (const id of message.screenSharerIds ?? []) sharers.add(id);
          break;
        case 'presence:update': {
          // Quem saiu não compartilha mais nada. Confiar só no
          // `screenshare:stopped` deixava o conjunto crescendo com ids mortos
          // ao longo de uma sessão longa — e cada um deles virava uma tela
          // fantasma na grade de quem ficou.
          const present = new Set(message.participants.map((person) => person.id));
          let dropped = false;
          for (const id of sharers) {
            if (present.has(id)) continue;
            sharers.delete(id);
            dropped = true;
          }

          broadcastToRenderer(IPC_EVENT.participants, message.participants);
          if (dropped) broadcastToRenderer(IPC_EVENT.screenShare, [...sharers]);
          break;
        }
        case 'room:kicked':
          handleDrop(message.reason, mine, true);
          break;
        case 'chat:pin':
          pin = message.message;
          broadcastToRenderer(IPC_EVENT.pin, pin);
          break;
        case 'chat:broadcast':
          broadcastToRenderer(IPC_EVENT.chat, message.message);
          notifyChat(message.message, accepted?.selfId ?? null);
          break;
        case 'chat:results':
          if (mine === generation && Array.isArray(message.page?.messages)) searches.get(message.requestId)?.(message.page);
          break;
        case 'chat:history':
          broadcastToRenderer(IPC_EVENT.history, message.messages);
          break;
        case 'chat:attachment':
          broadcastToRenderer(IPC_EVENT.attachment, {
            messageId: message.messageId,
            dataUrl: message.dataUrl,
          });
          break;
        case 'rtc:offer':
        case 'rtc:answer':
        case 'rtc:ice':
        case 'rtc:streams':
        case 'rtc:pointer':
        case 'rtc:view':
          broadcastToRenderer(IPC_EVENT.signal, toIncomingSignal(message));
          break;
        case 'screenshare:started':
          sharers.add(message.fromId);
          broadcastToRenderer(IPC_EVENT.screenShare, [...sharers]);
          break;
        case 'screenshare:stopped':
          sharers.delete(message.fromId);
          broadcastToRenderer(IPC_EVENT.screenShare, [...sharers]);
          break;
      }
    },
    onClosed: (reason, ended) => handleDrop(reason, mine, ended),
    onError: (detail) => broadcastToRenderer(IPC_EVENT.error, detail),
  });

  try {
    await guest.connect(invite, username);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  session = { role: 'guest', guest, getPin: () => pin };
  generation = mine;

  if (!accepted) {
    return { ok: false, error: 'host não confirmou a entrada' };
  }

  const joined: Extract<ServerMessage, { type: 'join:accepted' }> = accepted;
  const { selfId, participants, screenSharerIds } = joined;
  // Host de versão antiga não anuncia nada: sala em estrela, sem cifra.
  const features: RoomFeatures = {
    mesh: joined.features?.mesh === true,
    approval: joined.features?.approval === true,
    ...(invite.relayRoom ? { managedIce: parseManagedIceServers(joined.features?.managedIce) } : {}),
  };
  return {
    ok: true,
    // Blindagem: um campo faltando aqui vira exceção no React e tela preta.
    data: {
      selfId,
      participants: participants ?? [],
      screenSharerIds: screenSharerIds ?? [],
      secureChat: !!(invite.secure || invite.relayRoom),
      features,
    },
  };
}

// ---------------------------------------------------------------------------
// Ações comuns
// ---------------------------------------------------------------------------

async function sendChat(payload: ChatPayload): Promise<void> {
  if (!session) return;
  const { text, attachment } = normalizeChatPayload(payload);
  const replyTo = typeof payload === 'object' ? payload.replyTo : undefined;
  if (session.role === 'host') await session.host?.sendChatFromHost(text, attachment, replyTo);
  else session.guest?.send({ type: 'chat:send', text, attachment, replyTo });
}

/**
 * O que a sala combina com quem entra. O host lê das próprias preferências; o
 * convidado obedece o que veio no aceite - decidir sozinho seria falar sozinho.
 */
function currentFeatures(): RoomFeatures {
  const settings = loadSettings();
  return {
    mesh: settings.network.mesh,
    approval: settings.security.approval === 'manual',
  };
}

/**
 * Imagem antiga sob demanda. O host lê do próprio disco; o convidado pede ao
 * host e a resposta chega pelo evento.
 */
function requestAttachment(messageId: string): void {
  if (!session) return;
  if (session.role === 'host') {
    broadcastToRenderer(IPC_EVENT.attachment, {
      messageId,
      dataUrl: attachmentDataUrl(messageId),
    });
    return;
  }
  session.guest?.send({ type: 'chat:attachment', messageId });
}

/** Aceita o formato antigo (string) para não quebrar nada que ainda o use. */
function normalizeChatPayload(payload: ChatPayload): {
  text: string;
  attachment?: OutgoingAttachment;
} {
  if (typeof payload === 'string') return { text: payload };
  return { text: payload.text ?? '', attachment: payload.attachment };
}

/**
 * A retenção roda de hora em hora — não a cada mensagem, que reescreveria o
 * arquivo inteiro à toa.
 */
let retentionTimer: NodeJS.Timeout | null = null;

function startRetentionTimer(): void {
  stopRetentionTimer();
  retentionTimer = setInterval(
    () => {
      const { chat } = loadSettings();
      if (!chat.saveHistory) return;
      pruneMessages(chat.retentionDays);
      pruneConversations(chat.conversationRetentionDays);
    },
    60 * 60 * 1000,
  );
}

function stopRetentionTimer(): void {
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = null;
}

function sendSignal(payload: SignalPayload): void {
  if (!session) return;
  const { targetId, channel, sdp, candidate, streams, unwatched, audioOnly } = payload;
  if (channel === 'screen' && payload.pointer) {
    const point = { type: 'rtc:pointer', channel, pointer: payload.pointer } as const;
    if (session.role === 'guest') session.guest?.send({ ...point, targetId });
    else if (session.host) session.host.sendSignal(targetId, { ...point, fromId: session.host.hostId });
    return;
  }
  if (channel === 'screen' && unwatched) {
    const view = { type: 'rtc:view', channel, unwatched, ...(audioOnly?.length ? { audioOnly } : {}) } as const;
    if (session.role === 'guest') session.guest?.send({ ...view, targetId });
    else if (session.host) session.host.sendSignal(targetId, { ...view, fromId: session.host.hostId });
    return;
  }

  if (session.role === 'guest') {
    // Convidado não repassa mídia de ninguém, então nunca envia mapa de streams.
    if (candidate) session.guest?.send({ type: 'rtc:ice', targetId, channel, candidate });
    else if (sdp?.type === 'offer') session.guest?.send({ type: 'rtc:offer', targetId, channel, sdp });
    else if (sdp) session.guest?.send({ type: 'rtc:answer', targetId, channel, sdp });
    return;
  }

  const host = session.host;
  if (!host) return;
  if (streams) host.sendSignal(targetId, { type: 'rtc:streams', fromId: host.hostId, channel, streams });
  else if (candidate) host.sendSignal(targetId, { type: 'rtc:ice', fromId: host.hostId, channel, candidate });
  else if (sdp?.type === 'offer') host.sendSignal(targetId, { type: 'rtc:offer', fromId: host.hostId, channel, sdp });
  else if (sdp) host.sendSignal(targetId, { type: 'rtc:answer', fromId: host.hostId, channel, sdp });
}

function setScreenShare(active: boolean): void {
  if (!session) return;
  if (session.role === 'host') session.host?.setHostScreenShare(active);
  else session.guest?.send({ type: active ? 'screenshare:start' : 'screenshare:stop' });
}

function getScreenSources(): Promise<ScreenSource[]> {
  return listScreenSources();
}

/** Encerra tudo: sockets fechados e porta UPnP desmapeada. */
export async function disposeSession(): Promise<void> {
  for (const finish of searches.values()) finish();
  const current = session;
  session = null;
  if (!current) return;

  if (current.role === 'host') {
    await Promise.all([current.relay?.stop(), current.host?.stop(),
      ...Array.from(current.retiredRelays ?? [], relay => relay.stop())]);
    stopRetentionTimer();
    closeConversation();
    if (!current.relay) await Promise.all([unmapPort(), stopTunnel()]);
  } else {
    current.guest?.disconnect();
  }
}

// ---------------------------------------------------------------------------

function toIncomingSignal(
  message: Extract<ServerMessage, { type: `rtc:${string}` }>,
): IncomingSignal {
  if (message.type === 'rtc:pointer') return { fromId: message.fromId, channel: 'screen', kind: 'pointer', pointer: message.pointer };
  if (message.type === 'rtc:view') {
    return { fromId: message.fromId, channel: 'screen', kind: 'view', unwatched: message.unwatched, audioOnly: message.audioOnly };
  }
  if (message.type === 'rtc:streams') {
    return {
      fromId: message.fromId,
      channel: message.channel,
      kind: 'streams',
      streams: message.streams,
    };
  }
  if (message.type === 'rtc:ice') {
    return {
      fromId: message.fromId,
      channel: message.channel,
      kind: 'ice',
      candidate: message.candidate,
    };
  }
  return {
    fromId: message.fromId,
    channel: message.channel,
    kind: message.type === 'rtc:offer' ? 'offer' : 'answer',
    sdp: message.sdp,
  };
}

function describePortError(error: unknown, port: number): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('EADDRINUSE')) {
    return `a porta ${port} já está em uso — escolha outra`;
  }
  if (message.includes('EACCES')) {
    return `sem permissão para usar a porta ${port} — tente uma acima de 1024`;
  }
  return message;
}

type OutgoingAttachment = {
  name: string;
  mimeType: string;
  dataUrl: string;
  width: number;
  height: number;
};

type ChatPayload = string | { text?: string; attachment?: OutgoingAttachment; replyTo?: string };
