import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  matchesHistory,
  type HistoryPage,
  type Attachment,
  type ChatMessage,
  type ChatQuote,
  type Participant,
} from '@shared/protocol';
import { MAX_CHAT_LENGTH } from '@shared/constants';
import type { ChatPayload, OutgoingAttachment } from '@shared/ipc';
import { useSettings } from '../state/settings';
import { useWindowActivity } from '../state/windowActivity';
import { compressImage } from '../image';
import { Icon } from './Icons';
import { Avatar } from './Avatar';
import { ChatText } from './ChatText';
import { ProfileCard } from './ProfileCard';

interface Props {
  messages: ChatMessage[];
  participants: Participant[];
  selfId: string;
  /** Com alguém compartilhando tela o chat cede espaço para o vídeo. */
  compact: boolean;
  onSend(payload: ChatPayload): Promise<void>;
  isHost: boolean;
  pin: ChatQuote | null;
}

const VISIBLE_WINDOW_STEP = 60;

export const ChatPanel = memo(function ChatPanel({ messages, participants, selfId, compact, onSend, isHost, pin }: Props) {
  const [draft, setDraft] = useState('');
  const [reply, setReply] = useState<ChatMessage | null>(null);
  const composer = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<OutgoingAttachment | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_WINDOW_STEP);
  const windowHidden = useWindowActivity() === 'hidden';

  const hiddenCount = Math.max(0, messages.length - visibleLimit);
  const visibleMessages = useMemo(
    () => (hiddenCount > 0 ? messages.slice(-visibleLimit) : messages),
    [messages, visibleLimit, hiddenCount],
  );

  // Quando a janela vai para a bandeja, volta a janela de renderização para o
  // padrão enxuto (60 mensagens) para liberar nós DOM e bitmaps antigos.
  useEffect(() => {
    if (windowHidden) setVisibleLimit(VISIBLE_WINDOW_STEP);
  }, [windowHidden]);

  const participantLookup = useMemo(() => {
    const byId = new Map<string, Participant>();
    const byName = new Map<string, Participant>();
    for (const person of participants) {
      byId.set(person.id, person);
      byName.set(person.username.toLowerCase(), person);
    }
    return { byId, byName };
  }, [participants]);

  const inspectedParticipant = inspectingId
    ? participantLookup.byId.get(inspectingId) ?? null
    : null;

  const chat = useSettings((s) => s.settings.chat);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ChatMessage[] | null>(null);
  const [context, setContext] = useState<ChatMessage[] | null>(null);
  const [anchor, setAnchor] = useState('');
  const [searchStatus, setSearchStatus] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const ticket = useRef(0);
  const settingsOpen = useSettings(s => s.open);

  function closeSearch() {
    ticket.current++;
    setSearchOpen(false); setResults(null); setContext(null); setAnchor(''); setQuery(''); setSearchStatus('');
  }
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!settingsOpen && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault(); setSearchOpen(true); searchInput.current?.focus();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [settingsOpen]);
  useEffect(() => { if (searchOpen) searchInput.current?.focus(); }, [searchOpen]);
  useEffect(() => {
    if (context && anchor) document.getElementById('chat-' + anchor)?.scrollIntoView({ block: 'center' });
  }, [context, anchor]);
  useEffect(() => window.only.onAttachment(({ messageId, dataUrl }) => {
    if (dataUrl) setContext(rows => rows?.map(m => m.id === messageId && m.attachment ?
      { ...m, attachment: { ...m.attachment, dataUrl } } : m) ?? null);
  }), []);
  async function search(id?: string) {
    const text = query.trim();
    if (!text && !id) return;
    const mine = ++ticket.current;
    setSearchStatus('Buscando…');
    let page: HistoryPage = { messages: [], since: 0 };
    let offline = false;
    try { page = await window.only.searchChat({ text, anchor: id }); } catch { offline = true; }
    if (mine !== ticket.current) return;
    const available = messages.filter(m => m.ts >= page.since);
    const index = available.findIndex(m => m.id === id);
    const local = id ? (index >= 0 ? available.slice(Math.max(0, index - 10), index + 11) : [])
      : available.filter(m => matchesHistory(m, text));
    const byId = new Map([...page.messages, ...local].map(m => [m.id, m]));
    const rows = [...byId.values()].sort((a, b) => a.ts - b.ts);
    if (id && !rows.some(message => message.id === id)) {
      setSearchStatus('Essa mensagem já não está disponível no histórico.');
      return;
    }
    if (id) { setAnchor(id); setContext(rows); }
    else { setResults(rows.reverse().slice(0, 60)); setContext(null); setAnchor(''); }
    setSearchStatus(offline ? 'Histórico remoto indisponível. Exibindo mensagens desta sessão.' : '');
  }

  useEffect(() => {
    if (!searchOpen) bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages, searchOpen]);

  async function attach(file: File | null | undefined) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('só dá para mandar imagem por enquanto');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      setPending(await compressImage(file, chat.maxImageMb, chat.imageQuality));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'não deu para preparar a imagem');
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    const text = draft.trim();
    if (busy || (!text && !pending)) return;
    setBusy(true);
    try {
      await onSend({ text, attachment: pending ?? undefined, replyTo: reply?.id });
      setDraft(current => current === draft ? '' : current);
      setPending(current => current === pending ? null : current);
      setReply(current => current === reply ? null : current);
    } catch {
      setError('Não foi possível enviar a mensagem.');
    } finally {
      setBusy(false);
    }
  }

  function jumpTo(id: string) {
    const row = document.getElementById('chat-' + id);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.focus({ preventScroll: true });
      return;
    }
    const index = messages.findIndex((message) => message.id === id);
    if (index >= 0) {
      const needed = messages.length - index + 10;
      setVisibleLimit((current) => Math.max(current, needed));
      window.requestAnimationFrame(() => {
        const target = document.getElementById('chat-' + id);
        target?.scrollIntoView({ block: 'center' });
        target?.focus({ preventScroll: true });
      });
      return;
    }
    setSearchOpen(true);
    void search(id);
  }

  const setPin = useCallback(async (id: string | null) => {
    if (!await window.only.setPin(id).catch(() => false)) setError('Não foi possível atualizar a mensagem fixada.');
  }, []);

  const beginReply = useCallback((message: ChatMessage) => {
    setReply(message);
    composer.current?.focus();
  }, []);

  return (
    <section
      className={`relative flex min-h-0 flex-col ${compact ? 'h-[min(38vh,15rem)] shrink-0 border-t border-ink-700' : 'flex-1'}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void attach(event.dataTransfer.files[0]);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-10 flex animate-fade-in items-center justify-center rounded-xl border-2 border-dashed border-accent bg-ink-950/90 text-sm text-accent">
          Solte a imagem para anexar
        </div>
      )}

      <h2 className="flex shrink-0 items-center gap-2.5 border-b border-ink-700 px-4 py-3 text-sm font-semibold text-slate-100 lg:px-5">
        <Icon.chat size={17} className="text-accent" />
        Chat da sala
        <button className="btn-ghost ml-auto px-2 py-1 text-xs" onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}>
          {searchOpen ? 'Fechar busca' : 'Buscar (Ctrl+F)'}</button>
      </h2>
      {pin && <div className="flex shrink-0 items-center gap-2 border-b border-ink-700 px-4 py-1 text-xs">
        <button className="min-w-0 flex-1 truncate text-left text-accent" onClick={() => jumpTo(pin.id)}>
          Fixada · {pin.username} · {pin.text}
        </button>
        {isHost && <button className="btn-ghost px-2 py-1" onClick={() => void setPin(null)}>Desafixar</button>}
      </div>}
      {searchOpen && <form className="flex items-center gap-2 px-3 py-1" onSubmit={e => { e.preventDefault(); void search(); }}>
        <input ref={searchInput} className="field min-w-0 flex-1" aria-label="Buscar por palavra ou participante"
          placeholder="Palavra ou participante" maxLength={200} value={query} onChange={e => {
            ticket.current++; setQuery(e.target.value); setResults(null); setContext(null); setSearchStatus('');
          }} onKeyDown={e => { if (e.key === 'Escape') closeSearch(); }} />
        <button className="btn-ghost" disabled={!query.trim()}>Buscar</button>
        {context && <button type="button" className="btn-ghost" onClick={() => setContext(null)}>Resultados</button>}
      </form>}
      {searchStatus && <p role="status" className="px-3 text-xs text-slate-400">{searchStatus}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 lg:px-4">
        {results && !context && <div className="flex flex-col">
          {!results.length && <p className="text-sm text-slate-400">Nenhuma mensagem encontrada.</p>}
          {results.map(m => <button key={m.id} className="truncate rounded p-2 text-left text-sm hover:bg-ink-800"
            onClick={() => void search(m.id)}><strong>{m.username}</strong> · {new Date(m.ts).toLocaleDateString('pt-BR')} · {m.text || m.attachment?.name}</button>)}
        </div>}
        {!results && messages.length === 0 && (
          <div className="flex h-full min-h-fit flex-col items-center justify-center gap-2 px-3 text-center">
            {!compact && <span className="surface-icon mb-1 h-12 w-12"><Icon.chat size={22} /></span>}
            <p className="text-sm font-medium text-slate-100">Nenhuma mensagem ainda</p>
            {!compact && <p className="text-sm text-slate-400">Envie uma mensagem ou arraste uma imagem para cá.</p>}
          </div>
        )}
        {!results && !context && hiddenCount > 0 && (
          <div className="mb-2 flex justify-center">
            <button
              type="button"
              className="btn-ghost px-3 py-1 text-xs"
              onClick={() => setVisibleLimit((current) => current + VISIBLE_WINDOW_STEP)}
            >
              Carregar mensagens anteriores ({hiddenCount} {hiddenCount === 1 ? 'restante' : 'restantes'})
            </button>
          </div>
        )}
        {(context ?? (results ? [] : visibleMessages)).map((message) => {
          const author =
            participantLookup.byId.get(message.fromId) ??
            participantLookup.byName.get(message.username.toLowerCase());
          return (
            <MessageRow
              key={message.id}
              selected={!!context && message.id === anchor}
              message={message}
              author={author}
              isOwn={message.fromId === selfId}
              windowHidden={windowHidden}
              onOpen={setLightbox}
              onInspect={author ? () => setInspectingId(author.id) : undefined}
              onJump={message.reply ? jumpTo : undefined}
              onReply={beginReply}
              onPin={isHost ? setPin : undefined}
              pinned={message.id === pin?.id}
            />
          );
        })}
        <div ref={bottomRef} />
      </div>

      {error && (
        <p className="px-3 pb-1 text-xs text-amber-300" onClick={() => setError(null)}>
          {error}
        </p>
      )}

      {reply && <div className="mx-3 flex shrink-0 items-center gap-2 rounded bg-ink-800 px-2 py-1 text-xs">
        <span className="min-w-0 flex-1 truncate">Respondendo a {reply.username} · {reply.text || 'Imagem anexada'}</span>
        <button className="btn-ghost px-2 py-1" onClick={() => setReply(null)}>Cancelar resposta</button>
      </div>}
      {pending && (
        <div className="mx-3 mb-2 flex animate-pop-in items-center gap-3 rounded-lg bg-ink-800 p-2 ring-1 ring-ink-600">
          <img src={pending.dataUrl} alt="" className="h-14 w-20 rounded object-cover" />
          <span className="min-w-0 flex-1 truncate text-xs text-slate-400">
            {pending.name} · {formatSize(estimateBytes(pending.dataUrl))}
          </span>
          <button
            className="text-xs text-slate-500 hover:text-red-300"
            onClick={() => setPending(null)}
          >
            remover
          </button>
        </div>
      )}

      <div className="flex shrink-0 gap-2 border-t border-ink-700 bg-ink-800 px-3 py-3 lg:px-4">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(event) => {
            void attach(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        <button
          className="btn-ghost shrink-0 px-3"
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          title="Anexar imagem"
        >
          {busy ? <span className="animate-pulse">···</span> : <Icon.paperclip size={16} />}
        </button>
        <input
          className="field min-w-0 flex-1"
          ref={composer}
          aria-label="Mensagem"
          value={draft}
          maxLength={MAX_CHAT_LENGTH}
          placeholder="Escreva uma mensagem"
          onChange={(event) => setDraft(event.target.value)}
          onPaste={(event) => {
            // Ctrl+V com print na área de transferência: o caminho mais usado.
            const file = [...event.clipboardData.items]
              .find((item) => item.type.startsWith('image/'))
              ?.getAsFile();
            if (file) {
              event.preventDefault();
              void attach(file);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
        />
        <button
          className="btn-primary shrink-0"
          onClick={send}
          disabled={busy || (draft.trim().length === 0 && !pending)}
        >
          <Icon.send size={15} />
          Enviar
        </button>
      </div>

      {lightbox && (
        <div
          className="fixed inset-0 z-40 flex animate-fade-in items-center justify-center bg-ink-950/95 p-6"
          onClick={() => setLightbox(null)}
        >
          <img
            src={lightbox}
            alt=""
            className="max-h-full max-w-full animate-pop-in rounded-lg object-contain shadow-pop"
          />
        </div>
      )}

      {inspectedParticipant && (
        <div
          className="scrim z-40"
          onClick={() => setInspectingId(null)}
        >
          <div className="w-full max-w-xs animate-pop-in" onClick={(event) => event.stopPropagation()}>
            <ProfileCard
              username={inspectedParticipant.username}
              profile={inspectedParticipant.profile}
              activity={inspectedParticipant.activity}
              listening={inspectedParticipant.listening}
              isHost={inspectedParticipant.isHost}
              isSelf={inspectedParticipant.id === selfId}
              clipBuffer={inspectedParticipant.clipBuffer}
              footer={
                <div className="flex justify-end">
                  <button className="btn-ghost px-3 py-1 text-xs" onClick={() => setInspectingId(null)}>
                    Fechar
                  </button>
                </div>
              }
            />
          </div>
        </div>
      )}
    </section>
  );
});

const messageTime = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });

const MessageRow = memo(function MessageRow({ message, author, selected, isOwn, windowHidden, onOpen, onInspect, onJump, onReply, onPin, pinned }: {
  message: ChatMessage;
  author?: Participant;
  selected: boolean;
  isOwn: boolean;
  windowHidden: boolean;
  onOpen(dataUrl: string): void;
  onInspect?(): void;
  onJump?(id: string): void;
  onReply(message: ChatMessage): void;
  onPin?(id: string | null): void;
  pinned: boolean;
}) {
  const sentAt = new Date(message.ts);
  return (
    <div id={'chat-' + message.id} tabIndex={-1} className={`flex items-start gap-3 rounded-lg px-2 py-2 text-sm leading-relaxed hover:bg-ink-800 ${selected ? 'bg-ink-800 ring-1 ring-accent' : ''}`}>
      <button
        type="button"
        onClick={onInspect}
        disabled={!onInspect}
        className="shrink-0 rounded-lg transition-transform hover:scale-105 disabled:cursor-default disabled:hover:scale-100"
        title={onInspect ? `Ver perfil de ${message.username}` : undefined}
      >
        <Avatar
          username={message.username}
          avatar={author?.profile?.avatar}
          accentColor={author?.profile?.accentColor}
          size="sm"
        />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <button
            type="button"
            onClick={onInspect}
            disabled={!onInspect}
            className={`truncate font-semibold hover:underline disabled:cursor-default disabled:no-underline ${isOwn ? 'text-accent' : 'text-slate-100'}`}
          >
            {message.username}
          </button>
          <span className="shrink-0 text-xs tabular-nums text-slate-400">
            {Number.isNaN(sentAt.getTime()) ? '' : messageTime.format(sentAt)}
          </span>
        </div>
        {message.reply && <button className="block max-w-full truncate border-l border-accent pl-2 text-left text-xs text-slate-400"
          onClick={() => onJump?.(message.reply!.id)}>{message.reply.username} · {message.reply.text}</button>}
        {message.text && (
          <p className="whitespace-pre-wrap break-words text-slate-300">
            <ChatText text={message.text} />
          </p>
        )}
        {message.attachment && (
          <AttachmentView
            messageId={message.id}
            attachment={message.attachment}
            windowHidden={windowHidden}
            onOpen={onOpen}
          />
        )}
      </div>
      <div className="ml-auto flex shrink-0 gap-1">
        <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => onReply(message)}>Responder</button>
        {onPin && <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => onPin(pinned ? null : message.id)}>{pinned ? 'Desafixar' : 'Fixar'}</button>}
      </div>
    </div>
  );
});

function useBlobUrl(dataUrl: string | undefined, enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!dataUrl || !enabled) {
      setUrl(null);
      return;
    }
    const comma = dataUrl.indexOf(',');
    if (comma < 0) {
      setUrl(dataUrl);
      return;
    }
    try {
      const header = dataUrl.slice(5, comma);
      const mimeType = header.split(';')[0] || 'application/octet-stream';
      const binary = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
      setUrl(objectUrl);
      return () => URL.revokeObjectURL(objectUrl);
    } catch {
      setUrl(dataUrl);
      return undefined;
    }
  }, [dataUrl, enabled]);

  return url;
}

/**
 * Imagem da mensagem. Do histórico antigo pode vir só o descritor (sem os
 * bytes) — nesse caso mostramos um marcador e buscamos sob demanda, para
 * entrar na sala não custar centenas de megabytes de fotos velhas.
 *
 * Quando a janela está oculta na bandeja ou a imagem sai do DOM, o `ObjectURL`
 * é revogado para liberar o bitmap decodificado no renderer e na GPU.
 */
function AttachmentView({
  messageId,
  attachment,
  windowHidden,
  onOpen,
}: {
  messageId: string;
  attachment: Attachment;
  windowHidden: boolean;
  onOpen(dataUrl: string): void;
}) {
  const [loading, setLoading] = useState(false);
  const blobUrl = useBlobUrl(attachment.dataUrl, !windowHidden);

  useEffect(() => {
    if (attachment.dataUrl) setLoading(false);
  }, [attachment.dataUrl]);

  if (!attachment.dataUrl) {
    return (
      <button
        className="mt-1 flex items-center gap-2 rounded-lg bg-ink-800 px-3 py-2 text-xs text-slate-400 ring-1 ring-ink-600 transition-colors hover:ring-accent"
        disabled={loading}
        onClick={() => {
          setLoading(true);
          void window.only.requestAttachment(messageId);
        }}
      >
        <Icon.image size={14} />
        {attachment.name} · {formatSize(attachment.size)}
        <span className="text-slate-500">{loading ? 'carregando…' : 'clique para ver'}</span>
      </button>
    );
  }

  if (windowHidden || !blobUrl) {
    return (
      <div
        className="mt-1 flex items-center gap-2 rounded-lg bg-ink-800/80 px-3 py-2 text-xs text-slate-400 ring-1 ring-ink-700"
        style={{ maxWidth: '24rem' }}
      >
        <Icon.image size={14} />
        <span className="truncate">{attachment.name}</span>
      </div>
    );
  }

  return (
    <button
      className="mt-1 block max-w-sm overflow-hidden rounded-lg ring-1 ring-ink-600 transition-all duration-200 hover:scale-[1.01] hover:ring-accent"
      onClick={() => onOpen(attachment.dataUrl!)}
      title={`${attachment.name} · ${formatSize(attachment.size)}`}
    >
      <img
        src={blobUrl}
        alt={attachment.name}
        loading="lazy"
        decoding="async"
        className="max-h-64 w-full object-contain"
        // Reserva o espaço certo antes de decodificar: evita o chat pular.
        width={attachment.width || undefined}
        height={attachment.height || undefined}
      />
    </button>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** base64 ocupa ~4/3 do original. */
function estimateBytes(dataUrl: string): number {
  return Math.floor(((dataUrl.length - dataUrl.indexOf(',') - 1) * 3) / 4);
}
