import type { IncomingSignal } from '@shared/ipc';
import type { StreamOwner } from '@shared/protocol';
import type { AudioSettings } from '@shared/settings';
import { NoiseSuppressionChain, browserSuppression } from './noiseSuppression';
import { captureMicrophoneWithFallback } from './audioDevices';
import { PeerLink } from './peerLink';
import { runtime } from './runtime';
import { MutedSpeechReminder } from '@shared/mutedSpeechReminder';

/** Como uma pessoa deve ser ouvida por mim — decisão local, ninguém mais vê. */
export interface PeerAudio {
  volume: number;
  muted: boolean;
}

interface VoiceOptions {
  selfId: string;
  isHost: boolean;
  /** Id do host — o único peer com quem o convidado abre conexão. */
  hostId: string | null;
  onInputReady(): void;
  onInputLost(): void;
  onOutputLost(): void;
  onSpeaking(speakingIds: string[]): void;
  onMutedSpeech(): void;
  onError(detail: string): void;
  /** Volume/silenciamento que EU escolhi para cada pessoa. */
  resolvePeerAudio(ownerId: string): PeerAudio;
}

interface RemoteTrack {
  track: MediaStreamTrack;
  stream: MediaStream;
  from: string;
}

const POLL_MS = 150;

/**
 * Voz multi-participante em estrela.
 *
 * Cada convidado tem uma única conexão de voz: a do host. O host recebe o
 * áudio de todos e **repassa** a faixa de cada um para os demais (forwarding,
 * sem mixagem). Como o convidado recebe várias faixas por uma conexão só, o
 * host também envia o mapa `streamId -> dono`, que é o que permite mostrar
 * quem está falando e aplicar volume individual.
 *
 * O microfone passa por uma cadeia do Web Audio (origem → ganho → destino).
 * Isso dá duas coisas de graça: controle de volume de entrada, e troca de
 * microfone **sem renegociar** a conexão — só o nó de origem é trocado, a
 * faixa que sai continua a mesma.
 */
export class VoiceManager {
  private readonly links = new Map<string, PeerLink>();
  private readonly remoteTracks = new Map<string, RemoteTrack[]>();
  /** peerId -> (trackId -> sender), para desfazer o repasse quando alguém sai. */
  private readonly forwarded = new Map<string, Map<string, RTCRtpSender>>();
  private readonly streamOwner = new Map<string, string>();
  private readonly playback = new Map<
    string,
    { source: MediaStreamAudioSourceNode; gain: GainNode; pump: HTMLAudioElement }
  >();
  private mixer: DynamicsCompressorNode | null = null;
  private clipDestination: MediaStreamAudioDestinationNode | null = null;
  private clipMic: MediaStreamAudioSourceNode | null = null;

  setClipCapture(enabled: boolean): MediaStream | null {
    if (!enabled) {
      if (this.clipDestination) this.mixer?.disconnect(this.clipDestination);
      this.clipMic?.disconnect();
      this.clipMic = null;
      this.clipDestination?.stream.getTracks().forEach(track => track.stop());
      this.clipDestination = null;
      return null;
    }
    if (!this.clipDestination) {
      this.clipDestination = this.ensureContext().createMediaStreamDestination();
      this.mixer?.connect(this.clipDestination);
      this.connectClipMic();
    }
    return this.clipDestination.stream;
  }

  private connectClipMic(): void {
    if (!this.clipDestination || !this.outgoingStream || this.clipMic) return;
    this.clipMic = this.ensureContext().createMediaStreamSource(this.outgoingStream);
    this.clipMic.connect(this.clipDestination);
  }
  private output: HTMLAudioElement | null = null;
  private outputId: string | null = null;
  private outputRevision = 0;
  private opening: Promise<boolean> | null = null;
  private inputRevision = 0;
  private inputAlive = false;
  private usingFallbackInput = false;
  private micPermissionDenied = false;
  private recoveringInput = false;
  private recoveryTimer: number | null = null;
  private deviceChangeListener: (() => void) | null = null;
  private readonly monitors = new Map<string, Monitor>();
  private readonly mutedSpeechReminder = new MutedSpeechReminder();
  private localMonitor: Monitor | null = null;
  private mutedSpeechIntervalMs: number | null = null;

  // Cadeia de captura do microfone.
  private audioContext: AudioContext | null = null;
  private rawStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micGain: GainNode | null = null;
  /** Segunda camada de supressão de ruído, entre o microfone e o ganho. */
  private suppression: NoiseSuppressionChain | null = null;
  private micDestination: MediaStreamAudioDestinationNode | null = null;
  private outgoingStream: MediaStream | null = null;

  private settings: AudioSettings;
  private timer: number | null = null;
  private speakingVisible = true;
  private speaking: string[] = [];
  private muted = false;
  private deafened = false;
  /** Portão do push-to-talk: em modo `open` fica sempre aberto. */
  private transmitting = true;
  /** Agrupa as atualizações do mapa de donos num envio só. */
  private streamMapTimer: number | null = null;
  private stopped = false;

  constructor(
    private readonly options: VoiceOptions,
    settings: AudioSettings,
  ) {
    this.settings = settings;
    this.transmitting = settings.voiceMode === 'open';
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get isDeafened(): boolean {
    return this.deafened;
  }

  /** Liga o microfone. Falhar aqui não derruba a sessão — segue procurando automaticamente. */
  startMicrophone(silent = false): Promise<boolean> {
    this.opening ??= this.openMicrophone(silent).finally(() => { this.opening = null; });
    return this.opening;
  }

  private async openMicrophone(silent = false): Promise<boolean> {
    if (this.outgoingStream) return true;
    try {
      const { stream: raw, usedFallback } = await captureMicrophoneWithFallback(this.settings);
      if (this.stopped) {
        raw.getTracks().forEach((track) => track.stop());
        return false;
      }

      const context = this.ensureContext();
      this.rawStream = raw;
      this.inputAlive = true;
      this.usingFallbackInput = usedFallback;
      this.micPermissionDenied = false;
      this.watchInput(raw);
      this.micSource = context.createMediaStreamSource(raw);
      this.micGain = context.createGain();
      this.micDestination = context.createMediaStreamDestination();

      // microfone -> supressão -> ganho -> faixa que sai.
      // Buscar e compilar o worklet leva um tempo, e sair da sala nesse meio
      // fecha o contexto por baixo. Sem reconferir, o que vinha depois
      // estourava e virava um "erro de microfone" que nunca existiu.
      this.suppression = await NoiseSuppressionChain.create(context);
      if (this.stopped) {
        this.suppression.dispose();
        this.suppression = null;
        raw.getTracks().forEach((track) => track.stop());
        return false;
      }
      this.suppression.setLevel(this.settings.noiseSuppressionLevel);
      this.micSource.connect(this.suppression.input);
      this.suppression.output.connect(this.micGain);

      this.micGain.connect(this.micDestination);
      this.applyGain();

      this.outgoingStream = this.micDestination.stream;
      this.connectClipMic();
      this.streamOwner.set(this.outgoingStream.id, this.options.selfId);

      const track = this.outgoingStream.getAudioTracks()[0];
      if (track) {
        // Avisa o codificador que é fala, não música: melhora inteligibilidade.
        track.contentHint = 'speech';
        this.applyTransmitState();
        for (const link of this.links.values()) link.addTrack(track, this.outgoingStream);
        // O medidor escuta depois do ganho: é o que o outro lado realmente ouve.
        this.monitor(track, () => this.options.selfId, this.micGain);
      }

      this.broadcastStreamMap();
      this.syncInputRecovery();
      this.options.onInputReady();
      return true;
    } catch (error) {
      // Sair da sala no meio da montagem fecha o contexto por baixo e faz o
      // resto estourar. É o fim esperado, não um problema de microfone para
      // mostrar na cara de quem já foi embora.
      if (this.stopped) return false;
      this.inputAlive = false;
      this.usingFallbackInput = false;
      const denied = isPermissionDenied(error);
      this.micPermissionDenied = denied;
      this.options.onInputLost();
      if (!silent || denied) this.options.onError(describeMicError(error));
      this.syncInputRecovery();
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Controles
  // -------------------------------------------------------------------------

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyTransmitState();
    this.mutedSpeechReminder.resetSpeech();
    this.updateSpeakingTimer();
  }

  /** Ensurdecer: para de ouvir todo mundo — e, como no Discord, também cala você. */
  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    if (deafened) this.setMuted(true);
    this.refreshVolumes();
  }

  /** Portão do push-to-talk. Ignorado quando o modo é voz sempre aberta. */
  setTransmitting(active: boolean): void {
    if (this.settings.voiceMode === 'open') return;
    this.transmitting = active;
    this.applyTransmitState();
  }

  /** Reaplica preferências de áudio; troca de microfone não renegocia nada. */
  async applySettings(settings: AudioSettings): Promise<void> {
    const previous = this.settings;
    this.settings = settings;

    if (settings.voiceMode === 'open') this.transmitting = true;
    else if (previous.voiceMode === 'open') this.transmitting = false;

    this.applyGain();
    this.applyTransmitState();
    this.refreshVolumes();

    // Mudar de nível é só remontar nós: não mexe na faixa que sai, então a
    // pessoa pode experimentar os três no meio da conversa sem cortar a voz.
    if (previous.noiseSuppressionLevel !== settings.noiseSuppressionLevel) {
      this.suppression?.setLevel(settings.noiseSuppressionLevel);
    }

    const deviceChanged =
      previous.inputDeviceId !== settings.inputDeviceId ||
      previous.echoCancellation !== settings.echoCancellation ||
      browserSuppression(previous.noiseSuppressionLevel) !==
        browserSuppression(settings.noiseSuppressionLevel) ||
      previous.autoGainControl !== settings.autoGainControl;

    if (deviceChanged) {
      // Uma captura inicial pendente pode ter começado com o dispositivo anterior.
      if (this.opening) await this.opening;
      if (!this.stopped && this.settings.inputDeviceId === settings.inputDeviceId) {
        await this.recoverMicrophone();
      }
    }
  }

  /** Reaplica volume/silenciamento individuais (chamado quando você muda algo). */
  refreshVolumes(): void {
    for (const [trackId, { gain }] of this.playback) {
      const ownerId = this.ownerOfTrack(trackId);
      const peer = ownerId ? this.options.resolvePeerAudio(ownerId) : { volume: 100, muted: false };
      const volume = this.deafened || peer.muted ? 0 : (this.settings.outputVolume / 100) * (peer.volume / 100);
      gain.gain.setTargetAtTime(Math.max(0, volume), this.ensureContext().currentTime, 0.012);
    }
  }

  // -------------------------------------------------------------------------
  // Conexões
  // -------------------------------------------------------------------------

  /** Conexões vivas, para quem quer medir a rede sem mexer na mídia. */
  activeLinks(): PeerLink[] {
    return [...this.links.values()];
  }

  syncPeers(peerIds: string[]): void {
    if (this.stopped) return;
    const wanted = new Set(this.wantedPeers(peerIds));

    for (const peerId of wanted) {
      if (!this.links.has(peerId)) this.openLink(peerId);
    }
    for (const peerId of [...this.links.keys()]) {
      if (!wanted.has(peerId)) this.closeLink(peerId);
    }
  }

  handleSignal(signal: IncomingSignal): void {
    if (signal.channel !== 'voice' || this.stopped) return;

    if (signal.kind === 'streams') {
      for (const { streamId, ownerId } of signal.streams ?? []) {
        this.streamOwner.set(streamId, ownerId);
      }
      // Agora que sabemos de quem é cada faixa, o volume individual vale.
      this.refreshVolumes();
      return;
    }

    // Uma oferta pode chegar antes de `presence:update` trazer o participante.
    const link = this.links.get(signal.fromId) ?? this.openLink(signal.fromId);
    void link.handleSignal(signal);
  }

  stop(): void {
    this.stopped = true;
    this.stopInputRecovery();
    if (this.streamMapTimer !== null) window.clearTimeout(this.streamMapTimer);
    this.streamMapTimer = null;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;

    for (const peerId of [...this.links.keys()]) this.closeLink(peerId);

    for (const { source, gain, pump } of this.playback.values()) {
      source.disconnect();
      gain.disconnect();
      pump.pause();
      pump.srcObject = null;
    }
    this.playback.clear();
    this.setClipCapture(false);
    this.mixer?.disconnect();
    if (this.output) {
      this.output.pause();
      this.output.srcObject = null;
      this.output.remove();
      this.output = null;
    }

    for (const monitor of this.monitors.values()) monitor.tap.disconnect();
    this.monitors.clear();
    this.localMonitor = null;

    this.micSource?.disconnect();
    this.suppression?.dispose();
    this.micGain?.disconnect();
    this.rawStream?.getTracks().forEach((track) => track.stop());
    this.rawStream = null;
    this.micSource = null;
    this.suppression = null;
    this.micGain = null;
    this.micDestination = null;
    this.outgoingStream = null;
    this.streamOwner.clear();

    void this.audioContext?.close();
    this.audioContext = null;
  }

  /**
   * Em estrela o convidado só conhece o host; em malha ele fala com a sala toda.
   * O host sempre enxerga todo mundo - é ele quem serve de campainha.
   */
  private wantedPeers(peerIds: string[]): string[] {
    if (this.options.isHost || runtime.mesh) {
      return peerIds.filter((id) => id !== this.options.selfId);
    }
    return this.options.hostId ? [this.options.hostId] : [];
  }

  /**
   * Só um lado pode ceder numa colisão de ofertas. Com o host a regra é fixa;
   * entre convidados o id decide, para os dois chegarem na mesma conclusão.
   */
  private politeWith(peerId: string): boolean {
    if (this.options.isHost) return false;
    if (peerId === this.options.hostId) return true;
    return this.options.selfId < peerId;
  }

  /** Repasse do host só existe na estrela: em malha a faixa já chega direto. */
  private get relaying(): boolean {
    return this.options.isHost && !runtime.mesh;
  }

  private openLink(peerId: string): PeerLink {
    // Host é o lado "impolite" da negociação: em colisão, a oferta dele vence.
    const link = new PeerLink(peerId, 'voice', this.politeWith(peerId), {
      onTrack: (track, stream) => this.handleRemoteTrack(peerId, track, stream),
      onTrackEnded: (track) => this.handleTrackEnded(peerId, track),
    });
    this.links.set(peerId, link);
    this.forwarded.set(peerId, new Map());

    const localTrack = this.outgoingStream?.getAudioTracks()[0];
    if (localTrack && this.outgoingStream) {
      link.addTrack(localTrack, this.outgoingStream);
    }

    // Host abre a conexão já repassando o áudio de quem entrou antes.
    if (this.relaying) {
      for (const [originId, tracks] of this.remoteTracks) {
        if (originId === peerId) continue;
        for (const { track, stream } of tracks) this.forward(peerId, link, track, stream);
      }
      this.broadcastStreamMap();
    }

    return link;
  }

  private closeLink(peerId: string): void {
    this.links.get(peerId)?.close();
    this.links.delete(peerId);
    this.forwarded.delete(peerId);

    for (const { track, stream } of this.remoteTracks.get(peerId) ?? []) {
      this.dropForwarded(track);
      this.stopPlayback(track);
      this.streamOwner.delete(stream.id);
    }
    this.remoteTracks.delete(peerId);

    if (this.options.isHost) this.broadcastStreamMap();
  }

  private handleRemoteTrack(peerId: string, track: MediaStreamTrack, stream: MediaStream): void {
    if (track.kind !== 'audio') return;

    const list = this.remoteTracks.get(peerId) ?? [];
    list.push({ track, stream, from: peerId });
    this.remoteTracks.set(peerId, list);

    if (this.options.isHost || runtime.mesh) {
      // Numa conexão direta a faixa é de quem está do outro lado.
      this.streamOwner.set(stream.id, peerId);
    }
    if (this.relaying) {
      for (const [otherId, link] of this.links) {
        if (otherId === peerId) continue;
        this.forward(otherId, link, track, stream);
      }
      this.broadcastStreamMap();
    }

    this.play(track, stream);
    this.monitor(track, () => this.ownerOfStream(stream, peerId));
  }

  private handleTrackEnded(peerId: string, track: MediaStreamTrack): void {
    const list = this.remoteTracks.get(peerId);
    if (list) {
      this.remoteTracks.set(
        peerId,
        list.filter((entry) => entry.track.id !== track.id),
      );
    }
    this.dropForwarded(track);
    this.stopPlayback(track);
    if (this.options.isHost) this.broadcastStreamMap();
  }

  private forward(
    peerId: string,
    link: PeerLink,
    track: MediaStreamTrack,
    stream: MediaStream,
  ): void {
    const senders = this.forwarded.get(peerId);
    if (!senders || senders.has(track.id)) return;
    const sender = link.addTrack(track, stream);
    if (!sender) return;
    senders.set(track.id, sender);
  }

  private dropForwarded(track: MediaStreamTrack): void {
    for (const [peerId, senders] of this.forwarded) {
      const sender = senders.get(track.id);
      if (!sender) continue;
      this.links.get(peerId)?.removeSender(sender);
      senders.delete(track.id);
    }
  }

  /**
   * Só o host chama: conta a cada convidado de quem é cada stream repassada.
   *
   * Agrupado de propósito. Quando alguém entra ou começa a compartilhar, o
   * mapa muda várias vezes em poucos milissegundos, e mandar a cada mudança
   * custa (participantes × mudanças) mensagens — com 6 pessoas isso vira uma
   * enxurrada de IPC bem no pior momento, que é justamente quando a
   * renegociação do WebRTC está acontecendo.
   */
  private broadcastStreamMap(): void {
    // Em malha ninguém precisa do mapa: cada faixa chega pela conexão do dono.
    if (!this.options.isHost || runtime.mesh || this.stopped) return;
    if (this.streamMapTimer !== null) return;

    this.streamMapTimer = window.setTimeout(() => {
      this.streamMapTimer = null;
      if (this.stopped) return;

      const streams: StreamOwner[] = [...this.streamOwner].map(([streamId, ownerId]) => ({
        streamId,
        ownerId,
      }));
      for (const peerId of this.links.keys()) {
        void window.only.sendSignal({ targetId: peerId, channel: 'voice', streams });
      }
    }, 120);
  }

  // -------------------------------------------------------------------------
  // Captura
  // -------------------------------------------------------------------------

  /**
   * Troca o microfone sem renegociar: o nó de destino (e portanto a faixa que
   * sai) continua o mesmo, só a origem é substituída.
   */
  async recoverMicrophone(silent = false): Promise<boolean> {
    if (!silent) this.micPermissionDenied = false;
    return this.outgoingStream ? this.switchInputDevice(silent) : this.startMicrophone(silent);
  }

  private async switchInputDevice(silent = false): Promise<boolean> {
    if (!this.audioContext || !this.micGain) return false;
    const revision = ++this.inputRevision;
    try {
      const { stream: raw, usedFallback } = await captureMicrophoneWithFallback(this.settings);
      if (this.stopped || revision !== this.inputRevision) { raw.getTracks().forEach(t => t.stop()); return false; }
      this.micSource?.disconnect();
      this.rawStream?.getTracks().forEach((track) => track.stop());

      this.rawStream = raw;
      this.inputAlive = true;
      this.usingFallbackInput = usedFallback;
      this.micPermissionDenied = false;
      this.watchInput(raw);
      this.micSource = this.audioContext.createMediaStreamSource(raw);
      // Volta para a entrada da cadeia, não direto no ganho: senão trocar de
      // microfone desligava a supressão sem ninguém notar.
      this.micSource.connect(this.suppression?.input ?? this.micGain);
      this.syncInputRecovery();
      this.options.onInputReady();
      return true;
    } catch (error) {
      if (!this.stopped && revision === this.inputRevision) {
        this.inputAlive = false;
        this.usingFallbackInput = false;
        const denied = isPermissionDenied(error);
        this.micPermissionDenied = denied;
        this.options.onInputLost();
        if (!silent || denied) this.options.onError(describeMicError(error));
        this.syncInputRecovery();
      }
      return false;
    }
  }

  private watchInput(stream: MediaStream): void {
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.stopped || this.rawStream !== stream) return;
      this.inputAlive = false;
      this.usingFallbackInput = false;
      this.options.onInputLost();
      this.syncInputRecovery();
      // Tenta recuperar de imediato caso outro microfone já esteja ativo.
      void this.tryAutoRecover();
    }, { once: true });
  }

  /**
   * Mantém a detecção automática enquanto o microfone estiver desconectado ou
   * rodando em fallback (ex.: headset desligado no botão físico).
   */
  private syncInputRecovery(): void {
    if (this.stopped || this.micPermissionDenied) {
      this.stopInputRecovery();
      return;
    }
    const needsPoll = !this.inputAlive;
    const needsDeviceWatch = !this.inputAlive || this.usingFallbackInput;

    if (needsDeviceWatch && !this.deviceChangeListener && navigator.mediaDevices) {
      this.deviceChangeListener = () => { void this.tryAutoRecover(); };
      navigator.mediaDevices.addEventListener('devicechange', this.deviceChangeListener);
    } else if (!needsDeviceWatch && this.deviceChangeListener && navigator.mediaDevices) {
      navigator.mediaDevices.removeEventListener('devicechange', this.deviceChangeListener);
      this.deviceChangeListener = null;
    }

    if (needsPoll && this.recoveryTimer === null) {
      this.recoveryTimer = window.setInterval(() => {
        void this.tryAutoRecover();
      }, 2_500);
    } else if (!needsPoll && this.recoveryTimer !== null) {
      window.clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private stopInputRecovery(): void {
    if (this.recoveryTimer !== null) {
      window.clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.deviceChangeListener && navigator.mediaDevices) {
      navigator.mediaDevices.removeEventListener('devicechange', this.deviceChangeListener);
      this.deviceChangeListener = null;
    }
  }

  private async tryAutoRecover(): Promise<void> {
    if (this.stopped || this.micPermissionDenied || this.recoveringInput || this.opening) return;
    if (this.inputAlive && !this.usingFallbackInput) return;

    this.recoveringInput = true;
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []);
      if (this.stopped) return;
      const inputs = devices.filter((device) => device.kind === 'audioinput');
      if (inputs.length === 0) return;

      // Se já estamos falando via fallback, só volta quando o preferido reaparecer.
      if (this.inputAlive && this.usingFallbackInput) {
        const preferred = this.settings.inputDeviceId;
        if (!preferred || !inputs.some((device) => device.deviceId === preferred)) return;
      }
      await this.recoverMicrophone(true);
    } finally {
      this.recoveringInput = false;
    }
  }

  private applyGain(): void {
    if (!this.micGain) return;
    this.micGain.gain.value = Math.max(0, this.settings.inputVolume / 100);
  }

  /** Mudo, ensurdecido ou push-to-talk solto: tudo fecha a mesma torneira. */
  private applyTransmitState(): void {
    const track = this.outgoingStream?.getAudioTracks()[0];
    if (track) track.enabled = !this.muted && this.transmitting;
  }

  async setOutputDevice(deviceId: string | null): Promise<void> {
    this.outputId = deviceId;
    const revision = ++this.outputRevision;
    const player = this.output;
    if (!player) return;
    player.muted = true;
    if (deviceId === null) return;
    try {
      this.ensureContext();
      await player.setSinkId(deviceId);
      if (revision !== this.outputRevision || this.stopped) return;
      player.muted = false;
      await player.play();
    } catch {
      if (revision === this.outputRevision && !this.stopped) this.options.onOutputLost();
    }
  }

  private ensureContext(): AudioContext {
    this.audioContext ??= new AudioContext({ sampleRate: 48_000 });
    if (this.audioContext.state === 'suspended') {
      void this.audioContext.resume().catch(() => undefined);
    }
    return this.audioContext;
  }

  private ownerOfStream(stream: MediaStream, peerId: string): string | null {
    // Em malha (e no host) toda faixa chega pela conexão do próprio dono.
    if (this.options.isHost || runtime.mesh) return peerId;
    return this.streamOwner.get(stream.id) ?? null;
  }

  private ownerOfTrack(trackId: string): string | null {
    for (const [peerId, tracks] of this.remoteTracks) {
      for (const entry of tracks) {
        if (entry.track.id === trackId) return this.ownerOfStream(entry.stream, peerId);
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Reprodução e detecção de fala
  // -------------------------------------------------------------------------

  private play(track: MediaStreamTrack, _stream: MediaStream): void {
    if (this.playback.has(track.id)) return;
    const context = this.ensureContext();
    if (!this.mixer) {
      const destination = context.createMediaStreamDestination();
      this.mixer = context.createDynamicsCompressor();
      this.mixer.threshold.value = -3;
      this.mixer.knee.value = 2;
      this.mixer.ratio.value = 20;
      this.mixer.attack.value = 0.003;
      this.mixer.release.value = 0.12;
      this.mixer.connect(destination);
      if (this.clipDestination) this.mixer.connect(this.clipDestination);
      this.output = new Audio();
      this.output.muted = true;
      this.output.srcObject = destination.stream;
      document.body.appendChild(this.output);
      void this.setOutputDevice(this.outputId);
    }
    const trackStream = new MediaStream([track]);
    // No Chromium/WebView2 (bug #933677), uma faixa WebRTC remota ligada apenas
    // ao Web Audio não aciona o decodificador NetEQ e produz silêncio total até
    // existir um elemento <audio> mudo consumindo a mesma faixa.
    const pump = new Audio();
    pump.muted = true;
    pump.autoplay = true;
    pump.srcObject = trackStream;
    void pump.play().catch(() => undefined);

    const source = context.createMediaStreamSource(trackStream);
    const gain = context.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(this.mixer);
    this.playback.set(track.id, { source, gain, pump });
    this.refreshVolumes();
  }

  private stopPlayback(track: MediaStreamTrack): void {
    const nodes = this.playback.get(track.id);
    nodes?.source.disconnect();
    nodes?.gain.disconnect();
    if (nodes) {
      nodes.pump.pause();
      nodes.pump.srcObject = null;
    }
    this.playback.delete(track.id);
    const monitor = this.monitors.get(track.id);
    if (monitor) {
      monitor.tap.disconnect();
      this.monitors.delete(track.id);
      if (this.localMonitor === monitor) this.localMonitor = null;
      this.updateSpeakingTimer();
    }
  }

  /**
   * Medidor de fala. Para o microfone local o tap vem depois do ganho; para
   * faixas remotas criamos uma origem a partir da própria faixa.
   */
  private monitor(
    track: MediaStreamTrack,
    ownerOf: () => string | null,
    upstream?: AudioNode,
  ): void {
    try {
      const context = this.ensureContext();
      const tap = upstream ?? context.createMediaStreamSource(new MediaStream([track]));
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      tap.connect(analyser);
      const monitor: Monitor = {
        analyser,
        tap,
        ownerOf,
        isLocal: upstream !== undefined,
        data: new Uint8Array(analyser.fftSize),
      };
      this.monitors.set(track.id, monitor);
      if (monitor.isLocal) this.localMonitor = monitor;
      this.updateSpeakingTimer();
    } catch (error) {
      console.warn('[voz] sem indicador de fala para esta faixa', error);
    }
  }

  setSpeakingVisible(visible: boolean): void {
    this.speakingVisible = visible;
    this.updateSpeakingTimer();
  }

  setMutedSpeechInterval(intervalMs: number | null): void {
    if (this.mutedSpeechIntervalMs === intervalMs) return;
    this.mutedSpeechIntervalMs = intervalMs;
    this.mutedSpeechReminder.resetSpeech();
    this.updateSpeakingTimer();
  }

  private updateSpeakingTimer(): void {
    const showSpeaking = this.speakingVisible && this.monitors.size > 0;
    const watchMuted = this.muted && this.mutedSpeechIntervalMs !== null && this.localMonitor !== null;
    if (!this.stopped && (showSpeaking || watchMuted)) {
      if (this.timer === null) this.timer = window.setInterval(() => this.pollSpeaking(), POLL_MS);
    } else if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }

    if (!this.stopped && !showSpeaking && this.speaking.length > 0) {
      this.speaking = [];
      this.options.onSpeaking(this.speaking);
    }
  }

  private pollSpeaking(): void {
    // 0–100 na interface vira 0–0.2 de RMS, faixa onde fala normal se separa
    // bem do ruído de fundo.
    const threshold = Math.max(0.005, (this.settings.speakingSensitivity / 100) * 0.2);
    const local = this.localMonitor;
    if (this.muted && local && this.mutedSpeechIntervalMs !== null) {
      // O analisador está antes da faixa de envio. Mesmo mutado, só o nível
      // do microfone local é lido aqui, sem reabrir o áudio para a sala.
      local.analyser.getByteTimeDomainData(local.data);
      const audible = rms(local.data) > Math.max(0.02, threshold);
      if (this.mutedSpeechReminder.sample(audible, performance.now(), this.mutedSpeechIntervalMs)) {
        this.options.onMutedSpeech();
      }
    }

    if (!this.speakingVisible) return;

    const active = new Set<string>();
    for (const monitor of this.monitors.values()) {
      if (monitor.isLocal && (this.muted || !this.transmitting)) continue;
      const ownerId = monitor.ownerOf();
      if (!ownerId) continue;
      if (!monitor.isLocal && this.deafened) continue;

      monitor.analyser.getByteTimeDomainData(monitor.data);
      if (rms(monitor.data) > threshold) active.add(ownerId);
    }

    const next = [...active].sort();
    if (next.length !== this.speaking.length || next.some((id, i) => id !== this.speaking[i])) {
      this.speaking = next;
      this.options.onSpeaking(next);
    }
  }
}

interface Monitor {
  analyser: AnalyserNode;
  tap: AudioNode;
  ownerOf: () => string | null;
  isLocal: boolean;
  /** Buffer reaproveitado; `getByteTimeDomainData` não aceita `SharedArrayBuffer`. */
  data: Uint8Array<ArrayBuffer>;
}

/** Volume médio da janela, em 0..1 (128 é o silêncio no formato de 8 bits). */
function rms(data: Uint8Array): number {
  let sum = 0;
  for (const sample of data) {
    const value = (sample - 128) / 128;
    sum += value * value;
  }
  return Math.sqrt(sum / data.length);
}

function isPermissionDenied(error: unknown): boolean {
  const name = error instanceof DOMException ? error.name : '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}

function describeMicError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') {
    return 'permissão de microfone negada — libere o acesso nas configurações do Windows';
  }
  if (name === 'NotFoundError') {
    return 'nenhum microfone encontrado — você continua ouvindo os outros';
  }
  if (name === 'OverconstrainedError') {
    return 'o microfone escolhido sumiu — selecione outro nas configurações';
  }
  return error instanceof Error ? error.message : 'não foi possível abrir o microfone';
}
