import { memo, useEffect, useRef, useState } from 'react';
import type { Participant } from '@shared/protocol';
import { useSettings } from '../state/settings';
import { Icon } from './Icons';

interface Props {
  participants: Participant[];
  selfId: string;
  speakingIds: string[];
  screenSharerIds: string[];
  onKick?(participant: Participant): void;
}

export const ParticipantList = memo(function ParticipantList({ participants, selfId, speakingIds, screenSharerIds, onKick }: Props) {
  const speaking = new Set(speakingIds);
  const sharing = new Set(screenSharerIds);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const peers = useSettings((s) => s.settings.peers);

  return (
    <aside className="room-panel flex w-52 shrink-0 flex-col lg:w-60">
      <div className="flex shrink-0 items-center gap-2 border-b border-ink-700 px-4 py-3">
        <h2 className="flex min-w-0 items-center gap-2.5 text-sm font-semibold text-slate-100">
          <Icon.users size={17} className="text-accent" />
          Pessoas
        </h2>
        <span className="ml-auto rounded-md bg-ink-700 px-2 py-0.5 text-xs font-medium tabular-nums text-slate-300">{participants.length}</span>
      </div>

      <ul className="flex-1 space-y-1 overflow-y-auto p-2">
        {participants.map((participant) => {
          const isSelf = participant.id === selfId;
          const peer = peers[participant.username];
          const isMuted = !isSelf && peer?.muted === true;
          const isSpeaking = speaking.has(participant.id) && !isMuted;

          return (
            <li key={participant.id} className="relative">
              <button
                onClick={() => setOpenFor((current) => (current === participant.id ? null : participant.id))}
                disabled={isSelf}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors duration-150 ${
                  isSelf ? 'bg-ink-800' : 'hover:bg-ink-700/70'
                }`}
                title={isSelf ? '' : 'clique para ajustar volume ou silenciar (só para você)'}
              >
                <span
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-sm font-semibold ring-1 ring-inset ${
                    isSpeaking
                      ? 'bg-emerald-950 text-speak ring-speak'
                      : 'bg-ink-700 text-accent ring-ink-600'
                  }`}
                >
                  {participant.username.slice(0, 1).toUpperCase()}
                </span>
                <span
                  className={`min-w-0 flex-1 ${
                    isMuted ? 'text-slate-400 line-through' : 'text-slate-100'
                  }`}
                >
                  <span className="block truncate text-sm font-medium">{participant.username}</span>
                  {isSelf && <span className="block text-xs text-slate-400">Você</span>}
                  {participant.clipBuffer && <span className="block text-xs text-red-300" title="Gravação temporária ativada no dispositivo desta pessoa">
                    Buffer de clipes ativo
                  </span>}
                </span>
                {participant.isHost && (
                  <span className="shrink-0 rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent" title="dono do servidor">
                    Host
                  </span>
                )}
                {sharing.has(participant.id) && (
                  <Icon.screen size={13} className="text-accent" />
                )}
                {isMuted && <Icon.micOff size={13} className="text-slate-600" />}
              </button>

              {openFor === participant.id && !isSelf && (
                <PeerPopover
                  username={participant.username}
                  onClose={() => setOpenFor(null)}
                  onKick={onKick ? () => onKick(participant) : undefined}
                />
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
});

/**
 * Ajustes locais de uma pessoa. Vale reforçar na própria interface que isso é
 * só para quem está mexendo — silenciar aqui não afeta ninguém mais.
 */
function PeerPopover({ username, onClose, onKick }: { username: string; onClose(): void; onKick?(): void }) {
  const forPeer = useSettings((s) => s.forPeer);
  const setPeer = useSettings((s) => s.setPeer);
  const peer = forPeer(username);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    // `setTimeout` evita fechar no mesmo clique que abriu.
    const timer = window.setTimeout(
      () => window.addEventListener('mousedown', onPointerDown),
      0,
    );
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="absolute left-2 right-2 z-10 mt-1 flex animate-pop-in flex-col gap-3 rounded-lg bg-ink-800 p-3 shadow-pop ring-1 ring-ink-500"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium text-slate-300">{username}</span>
        <button
          className={`flex items-center gap-1.5 rounded px-2 py-1 text-xs transition-colors ${
            peer.muted
              ? 'bg-red-900 text-red-100 hover:bg-red-800'
              : 'bg-ink-600 text-slate-300 hover:bg-ink-500'
          }`}
          onClick={() => void setPeer(username, { muted: !peer.muted })}
        >
          {peer.muted ? <Icon.micOff size={12} /> : <Icon.mic size={12} />}
          {peer.muted ? 'Silenciada' : 'Silenciar'}
        </button>
      </div>

      <label className="flex flex-col gap-1">
        <span className="flex justify-between text-[11px] text-slate-500">
          <span>Volume</span>
          <span className="tabular-nums">{peer.volume}%</span>
        </span>
        <input
          type="range"
          min={0}
          max={200}
          value={peer.volume}
          disabled={peer.muted}
          onChange={(event) => void setPeer(username, { volume: Number(event.target.value) })}
          className="h-1 w-full cursor-pointer appearance-none rounded-full bg-ink-500 accent-accent disabled:opacity-40"
        />
      </label>

      {onKick && <button className="btn-danger px-2 py-1 text-xs" onClick={onKick}>Remover da sala</button>}
      <p className="text-[11px] leading-snug text-slate-600">
        Só para você. A pessoa não é avisada e continua sendo ouvida pelos outros.
      </p>
    </div>
  );
}
