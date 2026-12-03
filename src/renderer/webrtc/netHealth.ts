import type { PeerLink } from './peerLink';

/**
 * Diagnóstico de rede por conexão, lido do `getStats()` do próprio WebRTC.
 *
 * Existe porque "está travando" não é diagnóstico: quando alguém cai no meio
 * da conversa, ninguém sabe dizer se foi o Wi-Fi de quem caiu, o upload de
 * quem transmite ou a rede do host. Com número na tela, dá para apontar o
 * culpado em vez de reiniciar tudo na esperança.
 *
 * Tudo aqui é derivado de duas amostras seguidas — o WebRTC só entrega
 * contadores acumulados, e taxa é o que interessa para uma pessoa olhando.
 */

export type NetGrade = 'good' | 'fair' | 'poor' | 'unknown';

export interface PeerHealth {
  peerId: string;
  channel: PeerLink['channel'];
  sendLossPercent: number | null;
  grade: NetGrade;
  /** Ida e volta em ms, do par candidato em uso. */
  rttMs: number | null;
  /** Perda de pacote no intervalo, em % do que era esperado chegar. */
  lossPercent: number | null;
  /** Bits por segundo no intervalo. */
  downBps: number;
  upBps: number;
  /** `false` enquanto o ICE ainda não fechou, ou depois que caiu. */
  connected: boolean;
  state: RTCPeerConnectionState;
  recovering: boolean;
}

export interface ScreenStats {
  width?: number;
  height?: number;
  fps: number | null;
  freezes: number | null;
  seconds: number;
}

export interface NetHealth {
  screens: Record<string, ScreenStats>;
  peers: PeerHealth[];
  /** A pior nota da sala: é ela que decide a cor do indicador. */
  grade: NetGrade;
  downBps: number;
  upBps: number;
}

export const EMPTY_HEALTH: NetHealth = { screens: {}, peers: [], grade: 'unknown', downBps: 0, upBps: 0 };

/** Intervalo entre amostras. Abaixo disso o ruído domina a conta de taxa. */
export const SAMPLE_INTERVAL_MS = 2_000;

interface Snapshot {
  at: number;
  bytesIn: number;
  bytesOut: number;
  packetsIn: number;
  packetsLost: number;
}

/**
 * Guarda a leitura anterior de cada conexão para conseguir falar em taxa.
 * Uma instância por sessão; some junto com ela.
 */
export class NetHealthProbe {
  private readonly previous = new WeakMap<PeerLink, Map<string, Snapshot>>();

  private readonly videoHistory = new Map<string, { id: string; time: number; frames: number; freezes?: number }[]>();

  private sampleVideo(stat: RTCInboundRtpStreamStats, screens: Record<string, ScreenStats>): void {
    const key = stat.trackIdentifier;
    if (!key || stat.framesDecoded === undefined) return;
    const now = stat.timestamp;
    let history = this.videoHistory.get(key) ?? [];
    const prev = history.at(-1);
    if (prev && (prev.id !== stat.id || prev.frames > stat.framesDecoded || now - prev.time > 10_000)) history = [];
    const last = history.at(-1);
    history.push({ id: stat.id, time: now, frames: stat.framesDecoded, freezes: stat.freezeCount });
    while (history.length > 1 && history[1].time <= now - 60_000) history.shift();
    this.videoHistory.set(key, history);
    const first = history[0];
    screens[key] = {
      width: stat.frameWidth,
      height: stat.frameHeight,
      fps: last && now > last.time ? Math.round(1000 * (stat.framesDecoded - last.frames) / (now - last.time)) : null,
      freezes: last && stat.freezeCount !== undefined && first.freezes !== undefined
        ? Math.max(0, stat.freezeCount - first.freezes) : null,
      seconds: Math.min(60, Math.round((now - first.time) / 1000)),
    };
  }

  async sample(links: Iterable<PeerLink>): Promise<NetHealth> {
    const peers: PeerHealth[] = [];
    const screens: Record<string, ScreenStats> = {};
    const measurements = await Promise.all(Array.from(links, link => this.sampleLink(link, screens)));
    for (const measurement of measurements) if (measurement) peers.push(measurement);

    for (const key of this.videoHistory.keys()) if (!screens[key]) this.videoHistory.delete(key);
    if (peers.length === 0) return EMPTY_HEALTH;
    const downBps = peers.reduce((total, peer) => total + peer.downBps, 0);
    const upBps = peers.reduce((total, peer) => total + peer.upBps, 0);
    return { screens, peers, grade: worstGrade(peers), downBps, upBps };
  }

  private async sampleLink(link: PeerLink, screens: Record<string, ScreenStats>): Promise<PeerHealth | null> {
    let report: RTCStatsReport;
    try { report = await link.pc.getStats(); } catch { return null; }
    const previous = this.previous.get(link);
    const next = new Map<string, Snapshot>();
    let downBps = 0, upBps = 0, received = 0, lost = 0;
    let sent = 0, remoteLost = 0, hasFeedback = false;
    let rttMs: number | null = null;
    report.forEach(stat => {
      if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.nominated) {
        if (stat.currentRoundTripTime != null) rttMs = Math.round(stat.currentRoundTripTime * 1000);
      }
      if (stat.type !== 'inbound-rtp' && stat.type !== 'outbound-rtp') return;
      const incoming = stat.type === 'inbound-rtp';
      if (incoming && link.channel === 'screen' && stat.kind === 'video') this.sampleVideo(stat, screens);
      const remote = stat.remoteId ? report.get(stat.remoteId) : undefined;
      const snapshot = {
        at: stat.timestamp, bytesIn: num(stat.bytesReceived), bytesOut: num(stat.bytesSent),
        packetsIn: num(incoming ? stat.packetsReceived : stat.packetsSent),
        packetsLost: incoming ? num(stat.packetsLost) : (remote?.packetsLost ?? -1),
      };
      next.set(stat.id, snapshot);
      const before = previous?.get(stat.id);
      if (!before || snapshot.at <= before.at) return;
      const seconds = (snapshot.at - before.at) / 1000;
      const packets = Math.max(0, snapshot.packetsIn - before.packetsIn);
      const missing = Math.max(0, snapshot.packetsLost - before.packetsLost);
      if (incoming) {
        downBps += rate(snapshot.bytesIn - before.bytesIn, seconds);
        received += packets;
        lost += missing;
      } else {
        upBps += rate(snapshot.bytesOut - before.bytesOut, seconds);
        if (snapshot.packetsLost >= 0 && before.packetsLost >= 0) {
          hasFeedback = true;
          sent += packets;
          remoteLost += missing;
        }
      }
    });
    this.previous.set(link, next);
    const lossPercent = received + lost > 0 ? 100 * lost / (received + lost) : null;
    const sendLossPercent = hasFeedback && sent > 0 ? Math.min(100, 100 * remoteLost / sent) : null;
    const connected = link.pc.connectionState === 'connected';
    const worstLoss = Math.max(lossPercent ?? 0, sendLossPercent ?? 0);
    const grade = next.size || link.pc.connectionState === 'failed'
      ? gradeOf({ rttMs, lossPercent: worstLoss, connected, expected: received + sent }) : 'unknown';
    return { peerId: link.peerId, channel: link.channel, grade, rttMs, lossPercent, sendLossPercent, downBps, upBps, connected, state: link.pc.connectionState, recovering: link.recovering };
  }
}

function rate(deltaBytes: number, seconds: number): number {
  if (deltaBytes <= 0) return 0;
  return Math.round((deltaBytes * 8) / seconds);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Os cortes são de experiência de conversa, não de norma: acima de 3% de perda
 * a voz já pica, e 300 ms de ida e volta é onde as pessoas começam a se
 * atropelar falando.
 */
function gradeOf(input: {
  rttMs: number | null;
  lossPercent: number | null;
  connected: boolean;
  expected: number;
}): NetGrade {
  if (!input.connected) return 'poor';
  if (input.lossPercent === null && input.rttMs === null) return 'unknown';
  if ((input.lossPercent ?? 0) > 5 || (input.rttMs ?? 0) > 300) return 'poor';
  if ((input.lossPercent ?? 0) > 1.5 || (input.rttMs ?? 0) > 150) return 'fair';
  return 'good';
}

const ORDER: Record<NetGrade, number> = { poor: 0, fair: 1, good: 2, unknown: 3 };

function worstGrade(peers: PeerHealth[]): NetGrade {
  let worst: NetGrade = 'unknown';
  for (const peer of peers) {
    if (ORDER[peer.grade] < ORDER[worst]) worst = peer.grade;
  }
  return worst;
}

/** "1,2 Mb/s" — abreviação para caber num rodapé, não para relatório. */
export function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mb/s`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} kb/s`;
  return `${Math.max(0, Math.round(bps))} b/s`;
}
