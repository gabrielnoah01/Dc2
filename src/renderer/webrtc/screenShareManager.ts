import type { IncomingSignal } from '@shared/ipc';
import type { StreamOwner } from '@shared/protocol';
import { PointerSession, type ScreenPointers } from './screenPointers';
import { PeerLink } from './peerLink';
import {
  DEFAULT_PRESET,
  sharePresets,
  type SenderQuality,
  throttledQuality,
  type SharePresetId,
  type WindowActivity,
} from './quality';
import { onRuntimeChange, runtime } from './runtime';
import { captureNativeSystemAudio, excludesOwnAudio, nativeDisplayCapture } from './displayCapture';

/**
 * Quanto esperar antes de tratar uma faixa emudecida como acabada. Curto
 * demais e um engasgo de rede tira a tela do ar; longo demais e a tela de quem
 * saiu fica congelada na grade.
 */
const MUTE_GRACE_MS = 5_000;

/** Uma tela recebida, já resolvida para o dono. */
export interface RemoteScreen {
  ownerId: string;
  stream: MediaStream;
}

interface ScreenShareOptions {
  selfId: string;
  isHost: boolean;
  hostId: string | null;
  /** Todas as telas que estamos recebendo agora. */
  onPointers?(pointers: ScreenPointers): void;
  onRemoteScreens(screens: RemoteScreen[]): void;
  /** Prévia da própria tela compartilhada. */
  onLocalStream(stream: MediaStream | null): void;
  /** O usuário parou pelo botão do Chromium, não pela UI do app. */
  onLocalStopped(): void;
  onError(detail: string): void;
}

interface ReceivedTrack {
  track: MediaStreamTrack;
  stream: MediaStream;
  /** De qual conexão veio — no host, é o próprio dono. */
  from: string;
}

/**
 * Compartilhamento de tela — mesma topologia da voz, em conexões separadas
 * (canal `screen`) para que ligar/desligar a tela nunca derrube o áudio.
 *
 * Várias pessoas podem compartilhar ao mesmo tempo. Como o convidado recebe
 * todas as telas por uma conexão só (a do host), o host envia junto o mapa
 * `streamId -> dono`, que é o que permite rotular cada vídeo.
 */
export class ScreenShareManager {
  private readonly links = new Map<string, PeerLink>();
  // Uma faixa tem um sender próprio em cada conexão, inclusive o som da tela.
  private readonly outgoing = new Map<string, Map<string, { sender: RTCRtpSender; owner: string }>>();
  private unwatched = new Set<string>();
  private audioOnly = new Set<string>();
  private readonly peerAudioOnly = new Map<string, Set<string>>();
  private readonly peerUnwatched = new Map<string, Set<string>>();
  private readonly advertised = new Map<string, string>();
  private readonly received: ReceivedTrack[] = [];
  private readonly streamOwner = new Map<string, string>();

  /** Faixas que emudeceram e estão no prazo antes de contar como acabadas. */
  private readonly muteTimers = new Map<string, number>();

  private localStream: MediaStream | null = null;
  private stopSystemAudio: (() => void) | null = null;
  private starting = false;
  /** Modo escolhido para a transmissão local (fluidez ou nitidez). */
  private presetId: SharePresetId = DEFAULT_PRESET;
  private get preset() {
    const presets = sharePresets(runtime.performanceMode);
    return presets[this.presetId] ?? presets[DEFAULT_PRESET];
  }
  private captureConstraints(id = this.presetId): MediaTrackConstraints {
    return {
      ...sharePresets(runtime.performanceMode)[id].constraints,
      cursor: runtime.showCursor ? 'always' : 'never',
    } as MediaTrackConstraints;
  }
  /** Agrupa as atualizações do mapa de donos num envio só. */
  private streamMapTimer: number | null = null;
  /** Estado da janela, para aliviar o encoder quando ninguém está olhando. */
  private activity: WindowActivity = 'active';

  /**
   * Preset escolhido, com o teto das configurações e uma redução conforme o
   * tamanho da sala.
   *
   * O host manda a mesma tela para cada destinatário separadamente, então o
   * upload dele é (bitrate × pessoas). Com 6 pessoas a 6 Mbps seriam 36 Mbps,
   * acima do que a maioria das conexões domésticas sustenta — e o resultado
   * não é "um pouco pior para todos", é travamento para todos. Reduzir pela
   * raiz do número de destinatários degrada de forma suave em vez de estourar.
   */
  private limitBitrate(sender: SenderQuality, recipients: number): SenderQuality {
    const scale = recipients <= 1 ? 1 : Math.max(0.35, 1 / Math.sqrt(recipients));
    const ceiling = Math.min(sender.maxBitrate, runtime.screenBitrate);
    return { ...sender, maxBitrate: Math.round(ceiling * scale) };
  }

  private senderQuality(recipients: number) {
    const quality = this.limitBitrate(this.preset.sender, recipients);
    // Só entra no caminho quando a pessoa pediu: por padrão a janela em segundo
    // plano não muda nada do que os outros recebem.
    return runtime.throttleShareWhenHidden
      ? throttledQuality(quality, this.activity)
      : quality;
  }

  private forwardQuality(recipients: number): SenderQuality {
    // O dono recebe as outras telas, mas nunca recebe a sua de volta.
    const presets = sharePresets(runtime.performanceMode);
    return this.limitBitrate({
      ...presets.sharp.sender,
      maxFramerate: presets.fluid.sender.maxFramerate,
      degradationPreference: 'balanced',
    }, recipients);
  }

  /**
   * A janela mudou de estado. Reaplicar a qualidade é barato (é só
   * `setParameters`) e não renegocia nada, então pode acompanhar de perto.
   */
  setActivity(activity: WindowActivity): void {
    if (this.activity === activity) return;
    this.activity = activity;
    this.retuneSenders();
  }

  /**
   * As preferências de tela mudaram: o teto de banda, o modo, ou a própria
   * redução de segundo plano. Sem isto, desligar a redução com a janela
   * minimizada deixava o envio preso em um quarto do bitrate até que alguém
   * entrasse ou saísse da sala.
   */
  private applyPreferences(modeChanged: boolean): void {
    if (this.stopped) return;
    const track = this.localStream?.getVideoTracks()[0];
    if (modeChanged && track) this.updateCapture(track);
    this.retuneSenders();
  }

  private updateCapture(track: MediaStreamTrack): void {
    void track.applyConstraints(this.captureConstraints()).catch(() => {
      if (track.readyState === 'live' && this.localStream?.getVideoTracks()[0] === track) {
        this.options.onError('A fonte manteve a captura anterior. Compartilhe de novo para tentar a nova resolução.');
      }
    });
  }

  /** Reaplica a qualidade quando a sala muda de tamanho. */
  private retuneSenders(): void {
    for (const [peerId, tracks] of this.outgoing) {
      const link = this.links.get(peerId);
      if (!link) continue;
      for (const { sender, owner } of tracks.values()) this.tune(link, sender, owner);
    }
  }

  private tune(link: PeerLink, sender: RTCRtpSender, owner: string): void {
    const wantsAudio = !this.peerUnwatched.get(link.peerId)?.has(owner);
    if (sender.track?.kind === 'audio') {
      void link.tuneSender(sender, { maxBitrate: 192_000, active: wantsAudio });
      return;
    }
    const recipients = [...this.links.keys()].filter(id =>
      id !== owner && this.wantsVideo(id, owner)).length;
    const quality = owner === this.options.selfId ? this.senderQuality(recipients) : this.forwardQuality(recipients);
    void link.tuneSender(sender, { ...quality, active: this.wantsVideo(link.peerId, owner) });
  }

  private wantsVideo(peerId: string, owner: string): boolean {
    return !this.peerUnwatched.get(peerId)?.has(owner) && !this.peerAudioOnly.get(peerId)?.has(owner);
  }

  setUnwatched(owners: string[], audioOnly: string[] = []): void {
    if (owners.length === this.unwatched.size && owners.every(id => this.unwatched.has(id)) &&
        audioOnly.length === this.audioOnly.size && audioOnly.every(id => this.audioOnly.has(id))) return;
    this.unwatched = new Set(owners);
    this.audioOnly = new Set(audioOnly);
    this.publishView();
  }

  private publishView(): void {
    for (const peerId of this.links.keys()) {
      let unwatched: string[];
      let audioOnly: string[];
      if (this.relaying) {
        const viewers = [...this.links.keys()].filter(id => id !== peerId);
        const wantsAudio = !this.unwatched.has(peerId) || viewers.some(id => !this.peerUnwatched.get(id)?.has(peerId));
        const wantsVideo = (!this.unwatched.has(peerId) && !this.audioOnly.has(peerId)) ||
          viewers.some(id => this.wantsVideo(id, peerId));
        unwatched = wantsAudio ? [] : [peerId];
        audioOnly = wantsAudio && !wantsVideo ? [peerId] : [];
      } else if (runtime.mesh) {
        unwatched = this.unwatched.has(peerId) ? [peerId] : [];
        audioOnly = this.audioOnly.has(peerId) ? [peerId] : [];
      } else {
        unwatched = [...this.unwatched].sort();
        audioOnly = [...this.audioOnly].sort();
      }
      const snapshot = JSON.stringify([unwatched, audioOnly]);
      if (this.advertised.get(peerId) === snapshot) continue;
      this.advertised.set(peerId, snapshot);
      void window.only.sendSignal({ targetId: peerId, channel: 'screen', unwatched, audioOnly });
    }
  }

  private stopped = false;

  /** Solto quando o gerente morre; sem isto o ouvinte vazaria por sessão. */
  private readonly offRuntimeChange = onRuntimeChange((changed) => this.applyPreferences(changed));

  readonly pointers: PointerSession;
  constructor(private readonly options: ScreenShareOptions) {
    this.pointers = new PointerSession(options.selfId, states => options.onPointers?.(states));
  }

  async setPreset(id: SharePresetId): Promise<boolean> {
    const track = this.localStream?.getVideoTracks()[0];
    if (!track) return false;
    try {
      await track.applyConstraints(this.captureConstraints(id));
      if (this.localStream?.getVideoTracks()[0] !== track) return false;
      this.presetId = id;
      track.contentHint = this.preset.contentHint;
      this.retuneSenders();
      return true;
    } catch {
      if (this.localStream?.getVideoTracks()[0] === track) {
        this.options.onError('A fonte não aceitou a mudança de preset.');
      }
      return false;
    }
  }

  get isSharing(): boolean {
    return this.localStream !== null;
  }

  /** Conexões vivas, para quem quer medir a rede sem mexer na mídia. */
  activeLinks(): PeerLink[] {
    return [...this.links.values()];
  }

  syncPeers(peerIds: string[]): void {
    if (this.stopped) return;
    this.pointers.sync(peerIds);
    const previousSize = this.links.size;
    const wanted = new Set(this.wantedPeers(peerIds));

    // Quem saiu da sala não pode continuar dono de tela nenhuma. Em estrela o
    // mapa vem do host, e um `screenshare:stopped` perdido no meio de uma saída
    // deixava o dono registrado para sempre — era a tela que ficava lá parada.
    this.pruneOwners(peerIds);

    for (const peerId of wanted) {
      if (!this.links.has(peerId)) this.openLink(peerId);
    }
    for (const peerId of [...this.links.keys()]) {
      if (!wanted.has(peerId)) this.closeLink(peerId);
    }

    // A sala mudou de tamanho: o quanto cada tela pode gastar muda junto.
    if (this.links.size !== previousSize) this.retuneSenders();
    this.publishView();
  }

  handleSignal(signal: IncomingSignal): void {
    if (signal.channel !== 'screen' || this.stopped) return;

    if (signal.kind === 'pointer') { this.pointers.receive(signal.fromId, signal.pointer); return; }
    if (signal.kind === 'view') {
      if (!Array.isArray(signal.unwatched) || signal.unwatched.some(id => typeof id !== 'string')) return;
      this.peerUnwatched.set(signal.fromId, new Set(signal.unwatched));
      this.peerAudioOnly.set(signal.fromId, new Set(Array.isArray(signal.audioOnly) ? signal.audioOnly : []));
      this.retuneSenders();
      this.publishView();
      return;
    }
    if (signal.kind === 'streams') {
      if (!this.options.isHost && !runtime.mesh) this.streamOwner.clear();
      for (const { streamId, ownerId } of signal.streams ?? []) {
        this.streamOwner.set(streamId, ownerId);
      }
      this.emitScreens();
      return;
    }

    const link = this.links.get(signal.fromId) ?? this.openLink(signal.fromId);
    void link.handleSignal(signal);
  }

  /** Começa a compartilhar a janela/tela escolhida na UI. */
  async start(sourceId: string | null, presetId: SharePresetId = DEFAULT_PRESET, includeAudio = false): Promise<boolean> {
    if (this.stopped || this.starting) return false;
    this.starting = true;
    if (this.localStream) this.stopSharing();
    this.presetId = presetId;
    const nativePicker = window.only.nativeScreenPicker === true;
    try {
      if (!nativePicker) {
        if (!sourceId || !await window.only.selectScreenSource(sourceId, includeAudio)) {
          throw new Error('A fonte escolhida deixou de estar disponível.');
        }
      }
      const captureMode = runtime.performanceMode;
      const video = this.captureConstraints();
      const useRustAudio = nativePicker && includeAudio && typeof window.only.startSystemAudio === 'function';
      // O WebView2 exige que o pedido comece no próprio clique do usuário.
      // Quando usamos a captura WASAPI nativa em Rust, não pedimos áudio ao
      // seletor do WebView2 — assim funciona para tela inteira e janelas sem
      // precisar marcar uma segunda opção escondida no diálogo do Windows.
      const stream = nativePicker ? await nativeDisplayCapture(video, includeAudio && !useRustAudio)
        : await navigator.mediaDevices.getDisplayMedia({ audio: includeAudio, video });
      if (this.stopped) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }

      if (nativePicker) {
        void window.only.hideSharingIndicator?.().catch(() => undefined);
      }

      const track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach(item => item.stop());
        throw new Error('A fonte escolhida não devolveu vídeo.');
      }

      if (useRustAudio) {
        // Descarta qualquer faixa de áudio devolvida pelo seletor nativo para
        // garantir que apenas o fluxo WASAPI sem eco da chamada seja enviado.
        for (const stray of stream.getAudioTracks()) {
          stream.removeTrack(stray);
          stray.stop();
        }
        try {
          const systemAudio = await captureNativeSystemAudio();
          if (this.stopped) {
            systemAudio.stop();
            stream.getTracks().forEach(item => item.stop());
            return false;
          }
          this.stopSystemAudio = systemAudio.stop;
          stream.addTrack(systemAudio.track);
        } catch (audioError) {
          stream.getTracks().forEach(item => item.stop());
          throw audioError instanceof Error
            ? audioError
            : new Error(typeof audioError === 'string' ? audioError : 'Não foi possível capturar o áudio do sistema.');
        }
      }

      const audio = stream.getAudioTracks()[0];
      if (includeAudio && !audio) {
        stream.getTracks().forEach(item => item.stop());
        throw new Error(nativePicker
          ? 'O Windows não forneceu o som. Marque a opção de áudio no seletor ou desmarque Incluir som.'
          : 'O Windows não forneceu o som. Tente novamente ou desmarque Incluir som.');
      }
      if (nativePicker && !useRustAudio && audio && !excludesOwnAudio(audio)) {
        stream.getTracks().forEach(item => item.stop());
        throw new Error('O Windows não conseguiu separar a conversa do Only. Tente outra fonte ou compartilhe sem som.');
      }
      this.localStream = stream;
      this.pointers.share(stream);
      for (const audio of stream.getAudioTracks()) audio.contentHint = 'music';

      // Diz ao codificador o que sacrificar quando a banda apertar.
      track.contentHint = this.preset.contentHint;
      if (captureMode !== runtime.performanceMode) this.updateCapture(track);

      track.addEventListener('ended', () => {
        if (this.localStream !== stream) return;
        // Usuário clicou em "parar compartilhamento" fora do app.
        this.stopSharing();
        this.options.onLocalStopped();
      });

      this.streamOwner.set(stream.id, this.options.selfId);

      for (const link of this.links.values()) {
        for (const item of stream.getTracks()) this.sendTrack(link, item, stream, this.options.selfId);
      }

      this.broadcastStreamMap();
      this.options.onLocalStream(stream);
      return true;
    } catch (error) {
      this.stopSystemAudio?.();
      this.stopSystemAudio = null;
      if (this.localStream) this.stopSharing();
      if (this.stopped) return false;
      // Usuário cancelou o seletor de tela: não é um erro para travar na tela.
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        return false;
      }
      this.options.onError(
        error instanceof Error ? error.message : 'não foi possível capturar a tela',
      );
      return false;
    } finally {
      this.starting = false;
    }
  }

  /** Para de enviar a própria tela (mantém as conexões vivas). */
  stopSharing(): void {
    this.stopSystemAudio?.();
    this.stopSystemAudio = null;
    if (!this.localStream) return;

    for (const track of this.localStream.getTracks()) this.dropTrack(track);

    this.streamOwner.delete(this.localStream.id);
    this.localStream.getTracks().forEach((track) => track.stop());
    this.localStream = null;
    this.pointers.share(null);

    this.broadcastStreamMap();
    this.options.onLocalStream(null);
  }

  dispose(): void {
    this.stopped = true;
    this.offRuntimeChange();
    if (this.streamMapTimer !== null) window.clearTimeout(this.streamMapTimer);
    this.streamMapTimer = null;
    for (const timer of this.muteTimers.values()) window.clearTimeout(timer);
    this.muteTimers.clear();
    this.stopSharing();
    this.pointers.dispose();
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.outgoing.clear();
    this.peerUnwatched.clear();
    this.advertised.clear();
    this.received.length = 0;
    this.streamOwner.clear();
    this.options.onRemoteScreens([]);
  }

  // -------------------------------------------------------------------------

  /** Em malha o convidado abre tela com a sala toda; em estrela só com o host. */
  private wantedPeers(peerIds: string[]): string[] {
    if (this.options.isHost || runtime.mesh) {
      return peerIds.filter((id) => id !== this.options.selfId);
    }
    return this.options.hostId ? [this.options.hostId] : [];
  }

  /** Entre convidados o id desempata a colisão de ofertas; com o host, o papel. */
  private politeWith(peerId: string): boolean {
    if (this.options.isHost) return false;
    if (peerId === this.options.hostId) return true;
    return this.options.selfId < peerId;
  }

  /** Repasse do host só existe na estrela: em malha a tela já chega direto. */
  private get relaying(): boolean {
    return this.options.isHost && !runtime.mesh;
  }

  private openLink(peerId: string): PeerLink {
    // Host é o lado "impolite" da negociação: em colisão, a oferta dele vence.
    const link = new PeerLink(peerId, 'screen', this.politeWith(peerId), {
      onTrack: (track, stream) => this.handleRemoteTrack(peerId, track, stream),
      onTrackEnded: (track) => this.handleTrackEnded(peerId, track),
      onTrackMuted: (track) => this.handleTrackMuted(peerId, track),
      onTrackUnmuted: (track, stream) => this.handleTrackUnmuted(peerId, track, stream),
    });
    this.links.set(peerId, link);
    this.outgoing.set(peerId, new Map());
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) this.sendTrack(link, track, this.localStream, this.options.selfId);
    }

    // Quem entra no meio já recebe as telas que estão rolando.
    if (this.relaying) {
      for (const entry of this.received) {
        if (entry.from === peerId) continue;
        this.sendTrack(link, entry.track, entry.stream, entry.from);
      }
      this.broadcastStreamMap();
    }

    return link;
  }

  private closeLink(peerId: string): void {
    this.links.get(peerId)?.close();
    this.links.delete(peerId);
    this.outgoing.delete(peerId);
    this.peerUnwatched.delete(peerId);
    this.peerAudioOnly.delete(peerId);
    this.advertised.delete(peerId);

    // Tira as telas de quem saiu de todas as outras conexões.
    for (const entry of this.received.filter((item) => item.from === peerId)) {
      this.dropTrack(entry.track);
      this.streamOwner.delete(entry.stream.id);
    }
    this.removeReceived((entry) => entry.from === peerId);

    if (this.options.isHost) this.broadcastStreamMap();
    this.emitScreens();
  }

  private handleRemoteTrack(peerId: string, track: MediaStreamTrack, stream: MediaStream): void {
    if (this.received.some(item => item.track === track)) return;

    this.received.push({ track, stream, from: peerId });

    if (this.options.isHost || runtime.mesh) {
      // Numa conexão direta a tela é de quem está do outro lado.
      this.streamOwner.set(stream.id, peerId);
    }
    if (this.relaying) {
      for (const [otherId, link] of this.links) {
        if (otherId === peerId) continue;
        this.sendTrack(link, track, stream, peerId);
      }
      this.broadcastStreamMap();
    }

    this.emitScreens();
  }

  private handleTrackEnded(peerId: string, track: MediaStreamTrack): void {
    this.cancelMuteTimer(track);

    const entry = this.received.find(
      (item) => item.from === peerId && item.track.id === track.id,
    );
    if (!entry) return;

    this.dropTrack(track);
    this.removeReceived((item) => item.track === track);
    if ((this.options.isHost || runtime.mesh) && !this.received.some(item => item.stream.id === entry.stream.id)) {
      this.streamOwner.delete(entry.stream.id);
    }

    if (this.options.isHost) this.broadcastStreamMap();
    this.emitScreens();
  }

  /**
   * Faixa emudecida: pode ser um engasgo de rede (volta sozinha em segundos) ou
   * a tela tendo acabado sem `ended`. Esperar o prazo distingue os dois casos
   * sem tirar da tela quem só teve uma oscilação.
   */
  private handleTrackMuted(peerId: string, track: MediaStreamTrack): void {
    if (this.stopped || this.muteTimers.has(track.id)) return;

    const timer = window.setTimeout(() => {
      this.muteTimers.delete(track.id);
      // Voltou a receber no meio do caminho: não era o fim.
      if (this.stopped || !track.muted) return;
      this.handleTrackEnded(peerId, track);
    }, MUTE_GRACE_MS);

    this.muteTimers.set(track.id, timer);
  }

  /**
   * A faixa voltou a receber. Se o prazo já tinha vencido, ela foi tratada
   * como acabada e saiu de tudo — do mapa de donos ao repasse. Cancelar o
   * timer não desfaz nada disso, então ela precisa entrar de novo pela porta
   * da frente; senão um engasgo de mais de cinco segundos derruba a tela para
   * sempre — e, no host, para todo mundo junto.
   */
  private handleTrackUnmuted(
    peerId: string,
    track: MediaStreamTrack,
    stream: MediaStream,
  ): void {
    if (this.stopped) return;
    this.cancelMuteTimer(track);

    const known = this.received.some((item) => item.track.id === track.id);
    if (known || track.readyState === 'ended') return;

    this.handleRemoteTrack(peerId, track, stream);
  }

  private cancelMuteTimer(track: MediaStreamTrack): void {
    const timer = this.muteTimers.get(track.id);
    if (timer === undefined) return;
    window.clearTimeout(timer);
    this.muteTimers.delete(track.id);
  }

  /** Tira do mapa de donos quem não está mais na sala. */
  private pruneOwners(peerIds: string[]): void {
    const present = new Set([...peerIds, this.options.selfId]);
    let changed = false;
    for (const [streamId, ownerId] of this.streamOwner) {
      if (present.has(ownerId)) continue;
      this.streamOwner.delete(streamId);
      changed = true;
    }
    if (changed) this.emitScreens();
  }

  private sendTrack(link: PeerLink, track: MediaStreamTrack, stream: MediaStream, owner: string): void {
    const tracks = this.outgoing.get(link.peerId);
    if (!tracks || tracks.has(track.id)) return;
    const sender = link.addTrack(track, stream);
    if (!sender) return;
    tracks.set(track.id, { sender, owner });
    this.tune(link, sender, owner);
  }

  private dropTrack(track: MediaStreamTrack): void {
    for (const [id, tracks] of this.outgoing) {
      const entry = tracks.get(track.id);
      if (!entry) continue;
      this.links.get(id)?.removeSender(entry.sender);
      tracks.delete(track.id);
    }
  }

  private removeReceived(predicate: (entry: ReceivedTrack) => boolean): void {
    for (let index = this.received.length - 1; index >= 0; index -= 1) {
      if (predicate(this.received[index])) this.received.splice(index, 1);
    }
  }

  /**
   * Só o host chama: conta a cada convidado de quem é cada tela repassada.
   *
   * Agrupado de propósito. Quando alguém entra ou começa a compartilhar, o
   * mapa muda várias vezes em poucos milissegundos, e mandar a cada mudança
   * custa (participantes × mudanças) mensagens — bem no momento em que a
   * renegociação do WebRTC já está consumindo tudo.
   */
  private broadcastStreamMap(): void {
    if (!this.options.isHost || this.stopped) return;
    if (this.streamMapTimer !== null) return;

    this.streamMapTimer = window.setTimeout(() => {
      this.streamMapTimer = null;
      if (this.stopped) return;

      const streams: StreamOwner[] = [...this.streamOwner].map(([streamId, ownerId]) => ({
        streamId,
        ownerId,
      }));
      for (const peerId of this.links.keys()) {
        void window.only.sendSignal({ targetId: peerId, channel: 'screen', streams });
      }
    }, 120);
  }

  private emitScreens(): void {
    const screens = new Map<string, RemoteScreen>();
    for (const entry of this.received) {
      // No host o dono é o peer da conexão; no convidado vem do mapa do host.
      const ownerId = this.options.isHost || runtime.mesh
        ? entry.from
        : this.streamOwner.get(entry.stream.id);
      // Sem dono conhecido ainda, esperamos o mapa chegar em vez de rotular errado.
      if (ownerId && (!screens.has(ownerId) || entry.track.kind === 'video')) screens.set(ownerId, { ownerId, stream: entry.stream });
    }
    this.options.onRemoteScreens([...screens.values()]);
  }
}
