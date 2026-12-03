import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, ROOM_ENDED_CLOSE_CODE } from '../../shared/constants';
import {
  DOMAIN_RELAY_GUEST_HASH_HEADER,
  DOMAIN_RELAY_HOST,
  DOMAIN_RELAY_ORIGIN,
  RELAY_HEADER_BYTES,
  RELAY_MAX_PAYLOAD,
  RelayFrame,
  decodeRelayFrame,
  encodeRelayFrame,
  hashRelayKey,
  relayRoomPath,
} from '../../shared/domainRelay';

const CONNECT_TIMEOUT_MS = 8_000;
const RETRY_MS = 4_000;
const MAX_QUEUED_BYTES = 2 * RELAY_MAX_PAYLOAD;
const MAX_JOIN_BYTES = 4096;

export function createRelayKey(): string {
  return randomBytes(32).toString('hex');
}

export function domainSocketUrl(room: string, role: 'host' | 'guest'): URL {
  const local = process.env.ONLY_RELAY_ORIGIN;
  // Permite exercitar o Worker local no Electron sem mudar o destino de produção.
  const origin = !app.isPackaged && /^http:\/\/127\.0\.0\.1:\d+$/.test(local ?? '')
    ? local!
    : DOMAIN_RELAY_ORIGIN;
  const url = new URL(relayRoomPath(room, role), origin);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return url;
}

interface LocalPeer {
  socket: WebSocket;
  awaitingJoin: boolean;
  join?: Uint8Array;
}

/** Cada convidado remoto continua sendo um socket comum para o HostServer. */
export class DomainHostRelay {
  private socket: WebSocket | null = null;
  private readonly peers = new Map<string, LocalPeer>();
  private retryTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private established = false;
  private retired = false;
  private onDrained?: () => void;
  iceServers: RTCIceServer[] = [];

  private constructor(
    readonly room: string,
    private readonly hostKey: string,
    private readonly guestKey: string,
    private readonly guestHash: string,
    private readonly port: number,
    private readonly onStatus: (online: boolean) => void,
  ) {}

  static async create(
    hostKey: string,
    guestKey: string,
    port: number,
    onStatus: (online: boolean) => void,
  ): Promise<DomainHostRelay> {
    const [room, guestHash] = await Promise.all([hashRelayKey(hostKey), hashRelayKey(guestKey)]);
    return new DomainHostRelay(room, hostKey, guestKey, guestHash, port, onStatus);
  }

  connect(): Promise<void> {
    const socket = new WebSocket(domainSocketUrl(this.room, 'host'), {
      handshakeTimeout: CONNECT_TIMEOUT_MS,
      maxPayload: RELAY_MAX_PAYLOAD + RELAY_HEADER_BYTES,
      perMessageDeflate: false,
      headers: {
        Authorization: `Bearer ${this.hostKey}`,
        [DOMAIN_RELAY_GUEST_HASH_HEADER]: this.guestHash,
      },
    });
    this.socket = socket;

    return new Promise((resolve, reject) => {
      let ready = false;
      let lastHeartbeat = Date.now();
      const connectTimer = setTimeout(() => socket.terminate(), CONNECT_TIMEOUT_MS);
      const heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) socket.terminate();
        else socket.ping();
      }, HEARTBEAT_INTERVAL_MS);

      socket.on('pong', () => { lastHeartbeat = Date.now(); });
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(connectTimer);
        clearInterval(heartbeat);
        this.socket = null;
        this.clearPeers();
        if (!ready) reject(new Error(`não consegui abrir a sala em ${DOMAIN_RELAY_HOST}`));
        if (this.stopped || this.retired || !this.established) return;
        if (ready) this.onStatus(false);
        this.retryTimer = setTimeout(() => void this.connect().catch(() => undefined), RETRY_MS);
      });

      socket.on('message', (raw, binary) => {
        lastHeartbeat = Date.now();
        if (!ready) {
          const iceServers = binary ? null : readGreeting(raw);
          if (!iceServers) {
            socket.terminate();
            return;
          }
          this.iceServers = iceServers;
          ready = true;
          clearTimeout(connectTimer);
          if (this.established) this.onStatus(true);
          this.established = true;
          resolve();
          return;
        }
        if (binary) this.receive(asBuffer(raw));
      });
    });
  }

  retire(onDrained: () => void): void {
    this.retired = true;
    this.onDrained = onDrained;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.drainIfEmpty();
  }

  private drainIfEmpty(): void {
    if (!this.retired || this.peers.size || !this.onDrained) return;
    const drained = this.onDrained;
    this.onDrained = undefined;
    void this.stop().finally(drained);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.clearPeers();
    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => socket.terminate(), 2_000);
      socket.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });
      if (socket.readyState === WebSocket.OPEN) socket.close(ROOM_ENDED_CLOSE_CODE);
      else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
    });
  }

  private receive(data: Buffer): void {
    const frame = decodeRelayFrame(data);
    if (!frame) return;
    const { kind, peer, payload } = frame;
    if (kind === RelayFrame.Open) {
      if (this.retired) this.send(RelayFrame.Close, peer);
      else this.openPeer(peer);
      return;
    }

    const local = this.peers.get(peer);
    if (!local) return;
    if (kind === RelayFrame.Close) {
      this.peers.delete(peer);
      local.socket.terminate();
      this.drainIfEmpty();
      return;
    }

    if (local.awaitingJoin) {
      if (!isJoin(payload, this.guestKey)) {
        local.socket.terminate();
        return;
      }
      local.awaitingJoin = false;
    }
    if (local.socket.readyState === WebSocket.OPEN) {
      send(local.socket, payload);
    } else if (local.socket.readyState === WebSocket.CONNECTING && !local.join && payload.length <= MAX_JOIN_BYTES) {
      local.join = payload;
    } else {
      local.socket.terminate();
    }
  }

  private openPeer(peer: string): void {
    if (this.peers.has(peer)) return;
    const socket = new WebSocket(`ws://127.0.0.1:${this.port}`, {
      handshakeTimeout: CONNECT_TIMEOUT_MS,
      maxPayload: RELAY_MAX_PAYLOAD,
      perMessageDeflate: false,
    });
    const local: LocalPeer = { socket, awaitingJoin: true };
    this.peers.set(peer, local);
    socket.on('error', () => socket.terminate());
    socket.on('open', () => {
      if (local.join) send(socket, local.join);
      local.join = undefined;
    });
    socket.on('message', (data) => this.send(RelayFrame.Data, peer, asBuffer(data)));
    socket.on('close', () => {
      if (!this.peers.delete(peer)) return;
      this.send(RelayFrame.Close, peer);
      this.drainIfEmpty();
    });
  }

  private send(kind: typeof RelayFrame.Data | typeof RelayFrame.Close, peer: string, payload?: Uint8Array): void {
    if (this.socket) send(this.socket, encodeRelayFrame(kind, peer, payload), true);
  }

  private clearPeers(): void {
    const peers = [...this.peers.values()];
    this.peers.clear();
    if (!this.stopped) this.drainIfEmpty();
    for (const { socket } of peers) socket.terminate();
  }
}

function send(socket: WebSocket, data: Uint8Array, binary = false): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount + data.byteLength > MAX_QUEUED_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(data, { binary });
}

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

function readGreeting(data: RawData): RTCIceServer[] | null {
  try {
    const greeting = JSON.parse(asBuffer(data).toString('utf8')) as { iceServers?: unknown };
    return Array.isArray(greeting?.iceServers) ? parseManagedIceServers(greeting.iceServers) : null;
  } catch {
    return null;
  }
}

function isJoin(payload: Uint8Array, token: string): boolean {
  if (payload.length > MAX_JOIN_BYTES) return false;
  try {
    const message = JSON.parse(Buffer.from(payload).toString('utf8'));
    return message?.type === 'join' && message.token === token;
  } catch {
    return false;
  }
}

export function parseManagedIceServers(value: unknown): RTCIceServer[] {
  if (!Array.isArray(value) || value.length > 12) return [];
  const servers: RTCIceServer[] = [];
  for (const entry of value) {
    const urls = Array.isArray(entry?.urls) ? entry.urls : [entry?.urls];
    if (urls.length === 0 || urls.length > 12 || !urls.every((url: unknown) =>
      typeof url === 'string' && /^(?:stun:stun|turns?:turn)\.cloudflare\.com(?::\d{1,5})?(?:\?transport=(tcp|udp))?$/.test(url),
    )) continue;
    const { username, credential } = entry;
    if (typeof username === 'string' && typeof credential === 'string') {
      if (username.length <= 512 && credential.length <= 512) servers.push({ urls, username, credential });
    } else if (urls.every((url: string) => url.startsWith('stun:'))) {
      servers.push({ urls });
    }
  }
  return servers;
}
