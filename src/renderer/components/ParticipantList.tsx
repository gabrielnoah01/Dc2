import { memo, useEffect, useRef, useState } from 'react';
import type { Participant } from '@shared/protocol';
import {
  formatActivityLine,
  PRESENCE_STATUSES,
  statusMeta,
  type PresenceStatus,
} from '@shared/profile';
import { useSettings } from '../state/settings';
import { Avatar } from './Avatar';
import { ActivityIcon, ProfileCard } from './ProfileCard';
import { Icon } from './Icons';

interface Props {
  participants: Participant[];
  selfId: string;
  speakingIds: string[];
  screenSharerIds: string[];
  onKick?(participant: Participant): void;
}

export const ParticipantList = memo(function ParticipantList({
  participants,
  selfId,
  speakingIds,
  screenSharerIds,
  onKick,
}: Props) {
  const speaking = new Set(speakingIds);
  const sharing = new Set(screenSharerIds);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const peers = useSettings((s) => s.settings.peers);

  const selectedParticipant = openFor
    ? participants.find((person) => person.id === openFor) ?? null
    : null;

  return (
    <aside className="room-panel flex w-56 shrink-0 flex-col lg:w-64">
      <div className="flex shrink-0 items-center gap-2 border-b border-ink-700 px-4 py-3">
        <h2 className="flex min-w-0 items-center gap-2.5 text-sm font-semibold text-slate-100">
          <Icon.users size={17} className="text-accent" />
          Pessoas
        </h2>
        <span className="ml-auto rounded-md bg-ink-700 px-2 py-0.5 text-xs font-medium tabular-nums text-slate-300">
          {participants.length}
        </span>
      </div>

      <ul className="flex-1 space-y-1 overflow-y-auto p-2">
        {participants.map((participant) => {
          const isSelf = participant.id === selfId;
          const peer = peers[participant.username];
          const isMuted = !isSelf && peer?.muted === true;
          const isSpeaking = speaking.has(participant.id) && !isMuted;
          const primaryActivity = participant.activity ?? participant.listening ?? null;
          const customStatus = participant.profile?.customStatus;

          return (
            <li key={participant.id} className="relative">
              <button
                onClick={() => setOpenFor((current) => (current === participant.id ? null : participant.id))}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors duration-150 ${
                  openFor === participant.id
                    ? 'bg-ink-700/90 ring-1 ring-inset ring-accent/40'
                    : isSelf
                      ? 'bg-ink-800 hover:bg-ink-700/80'
                      : 'hover:bg-ink-700/70'
                }`}
                title={
                  isSelf
                    ? 'Clique para ver ou editar seu perfil'
                    : 'Clique para ver perfil, volume ou silenciar (só para você)'
                }
              >
                <Avatar
                  username={participant.username}
                  avatar={participant.profile?.avatar}
                  accentColor={participant.profile?.accentColor}
                  status={participant.profile?.status ?? 'online'}
                  showStatus
                  speaking={isSpeaking}
                  size="md"
                />

                <span
                  className={`min-w-0 flex-1 ${
                    isMuted ? 'text-slate-400 line-through' : 'text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{participant.username}</span>
                    {participant.isHost && (
                      <span
                        className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
                        title="Dono do servidor"
                      >
                        Host
                      </span>
                    )}
                  </span>

                  {primaryActivity ? (
                    <span
                      className={`mt-0.5 flex items-center gap-1 truncate text-[11px] ${
                        primaryActivity.kind === 'listening'
                          ? 'text-emerald-300'
                          : 'text-accent'
                      }`}
                      title={
                        primaryActivity.details
                          ? `${formatActivityLine(primaryActivity)} · ${primaryActivity.details}`
                          : formatActivityLine(primaryActivity)
                      }
                    >
                      <ActivityIcon kind={primaryActivity.kind} size={11} className="shrink-0" />
                      <span className="truncate">
                        {formatActivityLine(primaryActivity)}
                        {primaryActivity.details ? ` · ${primaryActivity.details}` : ''}
                      </span>
                    </span>
                  ) : customStatus ? (
                    <span className="mt-0.5 block truncate text-[11px] text-slate-400" title={customStatus}>
                      {customStatus}
                    </span>
                  ) : isSelf ? (
                    <span className="block text-[11px] text-slate-400">Você</span>
                  ) : null}

                  {participant.clipBuffer && (
                    <span
                      className="block text-[11px] text-red-300"
                      title="Gravação temporária ativada no dispositivo desta pessoa"
                    >
                      Buffer de clipes ativo
                    </span>
                  )}
                </span>

                <span className="flex shrink-0 items-center gap-1">
                  {sharing.has(participant.id) && (
                    <Icon.screen size={13} className="text-accent" />
                  )}
                  {isMuted && <Icon.micOff size={13} className="text-slate-500" />}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {selectedParticipant && (
        <ParticipantModal
          participant={selectedParticipant}
          isSelf={selectedParticipant.id === selfId}
          isSpeaking={speaking.has(selectedParticipant.id)}
          onClose={() => setOpenFor(null)}
          onKick={
            selectedParticipant.id !== selfId && onKick
              ? () => {
                  onKick(selectedParticipant);
                  setOpenFor(null);
                }
              : undefined
          }
        />
      )}
    </aside>
  );
});

function ParticipantModal({
  participant,
  isSelf,
  isSpeaking,
  onClose,
  onKick,
}: {
  participant: Participant;
  isSelf: boolean;
  isSpeaking: boolean;
  onClose(): void;
  onKick?(): void;
}) {
  const forPeer = useSettings((s) => s.forPeer);
  const setPeer = useSettings((s) => s.setPeer);
  const setSettingsOpen = useSettings((s) => s.setOpen);
  const save = useSettings((s) => s.save);
  const currentStatus = useSettings((s) => s.settings.profile.status);
  const peer = forPeer(participant.username);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="scrim z-40"
      onClick={(event) => {
        if (!cardRef.current?.contains(event.target as Node)) onClose();
      }}
    >
      <div ref={cardRef} className="w-full max-w-xs animate-pop-in">
        <ProfileCard
          username={participant.username}
          profile={participant.profile}
          activity={participant.activity}
          listening={participant.listening}
          isHost={participant.isHost}
          isSelf={isSelf}
          speaking={isSpeaking && (isSelf || !peer.muted)}
          clipBuffer={participant.clipBuffer}
          footer={
            isSelf ? (
              <div className="flex flex-col gap-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  {PRESENCE_STATUSES.map((value: PresenceStatus) => {
                    const meta = statusMeta(value);
                    const active = currentStatus === value;
                    return (
                      <button
                        key={value}
                        onClick={() => void save({ profile: { status: value } })}
                        className={`flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors ${
                          active
                            ? 'bg-accent-soft font-medium text-white ring-1 ring-inset ring-accent/40'
                            : 'bg-ink-800 text-slate-300 hover:bg-ink-700'
                        }`}
                      >
                        <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dotClass}`} />
                        <span className="truncate">{meta.label}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2">
                  <button
                    className="btn-primary flex-1 py-1.5 text-xs"
                    onClick={() => {
                      onClose();
                      setSettingsOpen(true, 'profile');
                    }}
                  >
                    <Icon.user size={14} />
                    Editar perfil
                  </button>
                  <button className="btn-ghost px-3 py-1.5 text-xs" onClick={onClose}>
                    Fechar
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-300">Áudio local</span>
                  <button
                    className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors ${
                      peer.muted
                        ? 'bg-red-900 text-red-100 hover:bg-red-800'
                        : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                    }`}
                    onClick={() => void setPeer(participant.username, { muted: !peer.muted })}
                  >
                    {peer.muted ? <Icon.micOff size={12} /> : <Icon.mic size={12} />}
                    {peer.muted ? 'Silenciada' : 'Silenciar'}
                  </button>
                </div>

                <label className="flex flex-col gap-1">
                  <span className="flex justify-between text-[11px] text-slate-400">
                    <span>Volume</span>
                    <span className="tabular-nums">{peer.volume}%</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={200}
                    value={peer.volume}
                    disabled={peer.muted}
                    onChange={(event) =>
                      void setPeer(participant.username, { volume: Number(event.target.value) })
                    }
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-ink-600 accent-accent disabled:opacity-40"
                  />
                </label>

                <div className="flex items-center gap-2">
                  {onKick && (
                    <button className="btn-danger flex-1 px-2 py-1.5 text-xs" onClick={onKick}>
                      Remover da sala
                    </button>
                  )}
                  <button className="btn-ghost px-3 py-1.5 text-xs" onClick={onClose}>
                    Fechar
                  </button>
                </div>

                <p className="text-[11px] leading-snug text-slate-500">
                  Volume e silenciamento valem só para você. A pessoa não é avisada.
                </p>
              </div>
            )
          }
        />
      </div>
    </div>
  );
}
