import { useEffect, useMemo, useState } from 'react';
import { useSession, participantName } from '../state/store';
import { useMediaSession } from '../webrtc/useMediaSession';
import { ParticipantList } from '../components/ParticipantList';
import { ChatPanel } from '../components/ChatPanel';
import { VoiceControls } from '../components/VoiceControls';
import { ScreenShareView, type ScreenTile } from '../components/ScreenShareView';
import { InviteBar } from '../components/InviteBar';
import { JoinRequests } from '../components/JoinRequests';
import { Icon } from '../components/Icons';
import { ClipButton } from '../components/ClipButton';
import { useSettings } from '../state/settings';
import { useLocalActivity } from '../state/activity';
import { toWireProfile } from '@shared/profile';
import type { ChatPayload } from '@shared/ipc';
import type { ChatQuote, Participant } from '@shared/protocol';

function sendChat(payload: ChatPayload): Promise<void> {
  return window.only.sendChat(payload);
}

export function ServerScreen() {
  const role = useSession((s) => s.role);
  const selfId = useSession((s) => s.selfId);
  const secureChat = useSession(s => s.secureChat);
  const participants = useSession((s) => s.participants);
  const messages = useSession((s) => s.messages);
  const screenSharerIds = useSession((s) => s.screenSharerIds);
  const connection = useSession((s) => s.connection);
  const lastError = useSession((s) => s.lastError);
  const endSession = useSession((s) => s.endSession);
  const setError = useSession((s) => s.setError);

  const media = useMediaSession({ role, selfId, participants });
  const setSettingsOpen = useSettings((s) => s.setOpen);
  const profileSettings = useSettings((s) => s.settings.profile);
  const localActivity = useLocalActivity((s) => s.activity);
  const clipSeconds = useSettings(s => s.settings.app.clipBufferSeconds);
  const clipping = clipSeconds !== 0;
  useEffect(() => {
    if (selfId) void window.only.setClipBuffer(clipping).catch(() => undefined);
  }, [selfId, clipping]);

  // Sincroniza avatar, bio, status e atividade detectada (jogos / Spotify) com a sala.
  useEffect(() => {
    if (!selfId) return;
    const hideActivity = profileSettings.status === 'invisible';
    void window.only
      .updateProfilePresence({
        profile: toWireProfile(profileSettings),
        activity: hideActivity ? null : localActivity.primary,
        listening: hideActivity ? null : localActivity.music,
      })
      .catch(() => undefined);
  }, [selfId, profileSettings, localActivity]);
  const [leaving, setLeaving] = useState(false);

  const isHost = role === 'host';
  const [pin, setPin] = useState<ChatQuote | null>(null);
  useEffect(() => {
    let current = true;
    let delivered = false;
    setPin(null);
    const off = window.only.onPin(value => { delivered = true; setPin(value); });
    void window.only.getPin().then(value => { if (current && !delivered) setPin(value); }).catch(() => undefined);
    return () => { current = false; off(); };
  }, [selfId]);

  async function kick(person: Participant) {
    if (!window.confirm('Remover ' + person.username + ' da sala? Para invalidar o acesso anterior, troque o convite.')) return;
    if (!await window.only.kick(person.id).catch(() => false)) setError('Não foi possível remover o participante.');
  }

  /**
   * A minha tela vem da prévia local; as outras chegam por WebRTC. Junto as
   * duas fontes numa lista só para a grade não precisar saber dessa diferença.
   */
  const tiles = useMemo<ScreenTile[]>(() => {
    const list: ScreenTile[] = [];

    if (media.sharingLocally) {
      list.push({ ownerId: selfId, label: 'Você', stream: media.localScreen, isLocal: true });
    }

    for (const screen of media.remoteScreens) {
      list.push({
        ownerId: screen.ownerId,
        label: participantName(participants, screen.ownerId),
        stream: screen.stream,
        isLocal: false,
      });
    }

    // Quem o host anunciou mas cujo vídeo ainda não chegou entra como "carregando",
    // para a grade não piscar quando alguém começa a compartilhar.
    for (const ownerId of screenSharerIds ?? []) {
      if (list.some((tile) => tile.ownerId === ownerId)) continue;
      // ...mas só se a pessoa ainda estiver na sala. O aviso de "parou de
      // compartilhar" e o de "saiu" são duas mensagens independentes, e quando
      // a segunda chegava sem a primeira sobrava um retângulo carregando para
      // sempre, de alguém que já tinha ido embora. A lista de participantes é a
      // verdade; o anúncio de tela é só um complemento dela.
      if (ownerId !== selfId && !participants.some((person) => person.id === ownerId)) continue;
      list.push({
        ownerId,
        label: ownerId === selfId ? 'Você' : participantName(participants, ownerId),
        stream: null,
        isLocal: ownerId === selfId,
      });
    }

    return list;
  }, [media.sharingLocally, media.localScreen, media.remoteScreens, screenSharerIds, participants, selfId]);

  const sharing = tiles.length > 0;

  async function leave() {
    setLeaving(true);
    await window.only.leave();
    endSession();
  }

  return (
    <div className="flex h-full flex-col bg-ink-950">
      <header className="flex shrink-0 items-center gap-4 border-b border-ink-700 bg-ink-900 px-4 py-2.5 lg:gap-6 lg:px-5">
        <div className="flex shrink-0 items-center gap-3">
          <span className="surface-icon h-10 w-10"><Icon.headphones size={20} /></span>
          <h1 className="text-lg font-semibold tracking-tight text-white">
            {isHost ? 'Seu servidor' : 'Servidor'}
          </h1>
        </div>
        {isHost && connection && <InviteBar connection={connection} />}
        {role === 'guest' && secureChat !== undefined && <p className="text-xs text-slate-400">
          {secureChat ? 'Chat protegido em trânsito pelo TLS.' : 'Conexão direta. Chat sem TLS.'} Voz e tela usam WebRTC criptografado.
        </p>}
      </header>
      {isHost && <JoinRequests />}
      {(['voice', 'screen'] as const).map(channel => {
        const problem = media.health.peers.find(peer => peer.channel === channel &&
          (peer.recovering || peer.state === 'failed' || peer.state === 'disconnected'));
        if (!problem) return null;
        const label = channel === 'voice' ? 'voz' : 'transmissão';
        return <div key={channel} role="status" className="flex items-center gap-2 bg-ink-800 px-4 py-1 text-sm">
          {problem.recovering ? 'Reconectando ' + label + '…' : 'Conexão de ' + label + ' interrompida.'}
          <button className="btn-ghost px-2 py-1 text-xs" onClick={() => media.reconnectMedia(channel)}>Reconectar {label}</button>
        </div>;
      })}
      {(['audiooutput', 'audioinput'] as const).map(kind => {
        const output = kind === 'audiooutput';
        if (!(output ? media.devices.outputLost : media.devices.inputLost)) return null;
        return <div key={kind} role="status" className="flex items-center gap-3 bg-ink-800 px-4 py-2 text-sm">
          {output ? 'Saída de áudio indisponível. A reprodução está pausada.' : 'Microfone desconectado. Procurando automaticamente…'}
          <select className="field" aria-label={output ? 'Escolher saída de áudio' : 'Escolher microfone'} value="choose"
            onChange={e => void media.recoverDevice(kind, e.target.value)}>
            <option value="choose" disabled>Usar outro dispositivo</option>
            <option value="">Padrão do sistema</option>
            {media.devices.devices.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default').map(d =>
              <option key={d.deviceId} value={d.deviceId}>{d.label || 'Dispositivo de áudio'}</option>)}
          </select>
        </div>;
      })}

      {(lastError || media.mediaError) && (
        <div className="flex items-center justify-between gap-4 bg-red-950/60 px-4 py-2 text-sm text-red-300">
          <span>{lastError ?? media.mediaError}</span>
          <button
            className="btn-ghost px-2 py-1 text-xs"
            onClick={() => {
              if (lastError) setError(null);
              if (media.mediaError) media.clearMediaError();
            }}
          >
            ok
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-3 p-3 lg:gap-4 lg:p-4">
        <ParticipantList
          participants={participants}
          selfId={selfId}
          speakingIds={media.speakingIds}
          screenSharerIds={screenSharerIds}
          onKick={isHost ? person => void kick(person) : undefined}
        />

        <main className="room-panel flex min-w-0 flex-1 flex-col overflow-hidden">
          <ScreenShareView outputId={media.devices.outputId} speaking={media.speakingIds.length > 0}
            pointers={media.pointers} onPoint={media.point} onFloat={media.setFloating} tiles={tiles} stats={media.health.screens} onUnwatched={media.setUnwatched} deafened={media.deafened} />
          <ChatPanel
            messages={messages}
            participants={participants}
            selfId={selfId}
            compact={sharing}
            onSend={sendChat}
            pin={pin}
            isHost={isHost}
          />
        </main>
      </div>

      {media.sharingLocally && <div className="flex items-center gap-4 bg-ink-900 px-4 py-2 text-xs">
        <label>Transmissão <select className="field" value={media.preset}
          onChange={e => void media.changePreset(e.target.value as 'fluid' | 'sharp')}>
          <option value="fluid">Fluidez</option><option value="sharp">Nitidez</option>
        </select></label>
        <label><input type="checkbox" checked={media.pointers[selfId]?.allowed ?? false}
          onChange={e => media.allowPointers(e.target.checked)} /> Permitir apontar na minha tela</label>
      </div>}
      {clipSeconds !== 0 && <div className="flex shrink-0 items-center gap-2 bg-ink-900 px-4 py-1 text-xs">
        <span className="text-red-300">Gravação temporária local · {clipSeconds}s</span>
        <ClipButton key={selfId} kind="voice" seconds={clipSeconds} label="Clipar últimas vozes"
          audio={media.voiceClipStream?.getAudioTracks()[0]} />
      </div>}
      <VoiceControls
        muted={media.muted}
        mutedSpeechAlert={media.mutedSpeechAlert}
        deafened={media.deafened}
        micReady={media.micReady}
        sharing={media.sharingLocally}
        leaving={leaving}
        isHost={isHost}
        sharerCount={tiles.length}
        health={media.health}
        participants={participants}
        listSources={media.listSources}
        onStartShare={media.startShare}
        onStopShare={media.stopShare}
        onToggleMute={media.toggleMute}
        onToggleDeafen={media.toggleDeafen}
        onOpenSettings={() => setSettingsOpen(true)}
        onLeave={leave}
      />
    </div>
  );
}
