import { create } from 'zustand';
import type { ChatMessage, Participant } from '@shared/protocol';
import type { JoinRequest } from '@shared/ipc';
import type { ConnectionUpdate, HostConnectionInfo, ReconnectStatus, Role } from '@shared/ipc';

interface SessionState {
  role: Role;
  selfId: string;
  secureChat?: boolean;
  participants: Participant[];
  messages: ChatMessage[];
  /** Quem está compartilhando a tela agora (vazio = ninguém). */
  screenSharerIds: string[];
  connection: HostConnectionInfo | null;
  /** Erro fatal que derrubou a sessão; mostrado na HomeScreen. */
  lastError: string | null;
  busy: boolean;
  /**
   * Andamento da volta automática. Enquanto não desistir, a tela da sala
   * continua montada - o histórico e a lista de gente seguem valendo.
   */
  reconnect: ReconnectStatus;
  /** Quem bateu na porta e ainda espera o host decidir (só o host vê). */
  joinRequests: JoinRequest[];
  /** Convidado esperando o host abrir a porta (aprovação manual). */
  joinPending: string | null;
  startHost(info: HostConnectionInfo, selfId: string, participants: Participant[]): void;
  startGuest(selfId: string, participants: Participant[], screenSharerIds: string[], secureChat?: boolean): void;
  endSession(reason?: string): void;
  setParticipants(participants: Participant[]): void;
  addMessage(message: ChatMessage): void;
  /** Substitui o histórico (chega logo depois de entrar na sala). */
  setHistory(messages: ChatMessage[]): void;
  /** Preenche a imagem de uma mensagem que veio só com o descritor. */
  setAttachmentData(messageId: string, dataUrl: string | null): void;
  setScreenSharers(sharerIds: string[]): void;
  /** Dados de rede que chegaram depois da sala abrir. */
  applyConnectionUpdate(update: ConnectionUpdate): void;
  setError(error: string | null): void;
  setBusy(busy: boolean): void;
  /** Traduz o andamento da volta em estado de tela. */
  applyReconnect(status: ReconnectStatus): void;
  setJoinRequests(requests: JoinRequest[]): void;
  setJoinPending(reason: string | null): void;
}

const MAX_SESSION_MESSAGES = 300;
/** Quantas imagens mantêm o `dataUrl` em RAM ao mesmo tempo; as mais antigas voltam sob demanda ao clicar. */
const MAX_INLINE_ATTACHMENTS = 8;

function pruneSessionMessages(messages: ChatMessage[], keepAttachmentId?: string): ChatMessage[] {
  const trimmed = messages.slice(-MAX_SESSION_MESSAGES);
  let keptImages = 0;
  let changed = trimmed.length !== messages.length;

  const result = new Array<ChatMessage>(trimmed.length);
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const message = trimmed[i];
    if (message.attachment?.dataUrl) {
      const keep = message.id === keepAttachmentId || keptImages < MAX_INLINE_ATTACHMENTS;
      if (keep) {
        if (message.id !== keepAttachmentId) keptImages += 1;
        result[i] = message;
      } else {
        changed = true;
        const { dataUrl: _evicted, ...meta } = message.attachment;
        result[i] = { ...message, attachment: meta };
      }
    } else {
      result[i] = message;
    }
  }

  return changed ? result : messages;
}

const EMPTY = {
  role: null as Role,
  selfId: '',
  secureChat: undefined,
  participants: [] as Participant[],
  messages: [] as ChatMessage[],
  screenSharerIds: [] as string[],
  connection: null as HostConnectionInfo | null,
  reconnect: { state: 'idle' } as ReconnectStatus,
  joinRequests: [] as JoinRequest[],
  joinPending: null as string | null,
};

export const useSession = create<SessionState>((set) => ({
  ...EMPTY,
  lastError: null,
  busy: false,

  startHost: (connection, selfId, participants) =>
    set({
      ...EMPTY,
      role: 'host',
      selfId,
      participants,
      connection,
      lastError: null,
      busy: false,
    }),

  startGuest: (selfId, participants, screenSharerIds, secureChat) =>
    set({
      ...EMPTY,
      role: 'guest',
      secureChat,
      selfId,
      participants,
      screenSharerIds,
      lastError: null,
      busy: false,
    }),

  endSession: (reason) => set({ ...EMPTY, lastError: reason ?? null, busy: false }),

  setParticipants: (participants) => set({ participants }),

  addMessage: (message) =>
    set((state) => ({ messages: pruneSessionMessages([...state.messages, message]) })),

  setHistory: (messages) =>
    set((state) => {
      // O histórico pode chegar depois de já ter conversa na tela; junta sem
      // duplicar e mantém a ordem cronológica.
      const known = new Set(state.messages.map((message) => message.id));
      const merged = [...messages.filter((message) => !known.has(message.id)), ...state.messages];
      return {
        messages: pruneSessionMessages(merged.sort((a, b) => a.ts - b.ts)),
      };
    }),

  setAttachmentData: (messageId, dataUrl) =>
    set((state) => ({
      messages: pruneSessionMessages(
        state.messages.map((message) =>
          message.id === messageId && message.attachment
            ? { ...message, attachment: { ...message.attachment, dataUrl: dataUrl ?? undefined } }
            : message,
        ),
        dataUrl ? messageId : undefined,
      ),
    })),

  setScreenSharers: (screenSharerIds) => set({ screenSharerIds }),

  applyConnectionUpdate: (update) =>
    set((state) =>
      state.connection ? { connection: { ...state.connection, ...update } } : {},
    ),

  setError: (lastError) => set({ lastError }),

  setBusy: (busy) => set({ busy }),

  applyReconnect: (status) =>
    set((state) => {
      if (status.state === 'reconnected') {
        // A sala voltou: troca só a identidade e quem está lá. Mensagens
        // continuam onde estavam - a conversa não pisca.
        return {
          reconnect: status,
          role: status.role,
          selfId: status.selfId,
          secureChat: status.secureChat,
          participants: status.participants,
          screenSharerIds: status.screenSharerIds,
          connection: status.role === 'host' ? status.connection : null,
          joinPending: null,
          lastError: null,
        };
      }
      if (status.state === 'failed') {
        // Desistimos de verdade: aí sim volta para a tela inicial.
        return { ...EMPTY, lastError: status.reason || null, busy: false };
      }
      // 'retrying' e 'connecting' mantêm a sala de pé.
      return state.role ? { reconnect: status } : {};
    }),

  setJoinRequests: (joinRequests) => set({ joinRequests }),

  setJoinPending: (joinPending) => set({ joinPending }),
}));

/** Helper: nome de um participante pelo id (fallback para ids já desconectados). */
export function participantName(participants: Participant[], id: string): string {
  return participants.find((p) => p.id === id)?.username ?? 'alguém';
}
