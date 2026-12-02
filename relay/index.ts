import { DurableObject } from 'cloudflare:workers';
import onlyIcon from '../build/icon.png';
import { ROOM_ENDED_CLOSE_CODE, ROOM_ENDED_REASON } from '../src/shared/constants';
import {
  DOMAIN_RELAY_GUEST_HASH_HEADER,
  RELAY_MAX_PAYLOAD,
  RELAY_MAX_PEERS,
  RelayFrame,
  decodeRelayFrame,
  encodeRelayFrame,
  hashRelayKey,
  isRelayKey,
  parseRelayRoomPath,
  relayRoomFromInvitePath,
} from '../src/shared/domainRelay';
import { invitePage, inviteScript } from './invitePage';

interface Env {
  ROOMS: DurableObjectNamespace<DomainRoom>;
  ROOM_CONNECTIONS: RateLimit;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

type SocketInfo =
  | { kind: 'host'; id: string; guestHash: string }
  | { kind: 'guest'; hostId: string; peer: string };
const hostTag = 'host';
const guestTag = 'guest';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET') {
      if (pathname === '/health') return new Response('ok');
      if (pathname === '/invite.js') return inviteScript();
      if (pathname === '/only-icon.png') {
        return new Response(onlyIcon, {
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      if (relayRoomFromInvitePath(pathname)) return invitePage();
    }

    const route = parseRelayRoomPath(pathname);
    if (!route) return new Response(null, { status: 404 });
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(null, { status: 426 });
    }
    if (!bearerKey(request)) return new Response(null, { status: 403 });

    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const limit = await env.ROOM_CONNECTIONS.limit({ key: ip });
    if (!limit.success) return new Response(null, { status: 429 });
    return env.ROOMS.getByName(route.room).fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class DomainRoom extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const path = parseRelayRoomPath(new URL(request.url).pathname);
    const key = bearerKey(request);
    if (!path || !key) return new Response(null, { status: 403 });
    const keyHash = await hashRelayKey(key);

    if (path.endpoint === 'host') {
      const guestHash = request.headers.get(DOMAIN_RELAY_GUEST_HASH_HEADER);
      if (keyHash !== path.room || !isRelayKey(guestHash)) return new Response(null, { status: 403 });
      if (this.host()) return new Response(null, { status: 409 });

      const iceServers = await roomIceServers(this.env);
      if (this.host()) return new Response(null, { status: 409 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [hostTag]);
      server.serializeAttachment({ kind: 'host', id: crypto.randomUUID(), guestHash } satisfies SocketInfo);
      server.send(JSON.stringify({ iceServers }));
      return new Response(null, { status: 101, webSocket: client });
    }

    const host = this.host();
    if (!host) return new Response(null, { status: 404 });
    const info = host.deserializeAttachment() as SocketInfo;
    if (info.kind !== 'host' || info.guestHash !== keyHash) return new Response(null, { status: 403 });
    if (this.ctx.getWebSockets(guestTag).length >= RELAY_MAX_PEERS) return new Response(null, { status: 429 });

    const peer = crypto.randomUUID();
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [guestTag, peer, info.id]);
    server.serializeAttachment({ kind: 'guest', hostId: info.id, peer } satisfies SocketInfo);
    this.send(host, encodeRelayFrame(RelayFrame.Open, peer));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const info = socket.deserializeAttachment() as SocketInfo;
    if (info.kind === 'host') {
      if (typeof message === 'string') return;
      const frame = decodeRelayFrame(new Uint8Array(message));
      if (!frame) return this.close(socket, 1009, 'frame inválido');
      const guest = this.ctx.getWebSockets(frame.peer)[0];
      if (!guest) return;
      if (frame.kind === RelayFrame.Data) this.send(guest, decoder.decode(frame.payload));
      else if (frame.kind === RelayFrame.Close) this.close(guest, 1000, 'conexão com o host encerrada');
      return;
    }

    if (typeof message !== 'string' || message.length > RELAY_MAX_PAYLOAD) {
      return this.close(socket, 1009, 'mensagem grande demais');
    }
    const data = encoder.encode(message);
    if (data.byteLength > RELAY_MAX_PAYLOAD) return this.close(socket, 1009, 'mensagem grande demais');
    const host = this.host(info.hostId);
    if (host) this.send(host, encodeRelayFrame(RelayFrame.Data, info.peer, data));
    else this.close(socket, 1001, 'a sala foi encerrada');
  }

  webSocketClose(socket: WebSocket, code: number): void {
    const info = socket.deserializeAttachment() as SocketInfo;
    if (info.kind === 'guest') {
      const host = this.host(info.hostId);
      if (host) this.send(host, encodeRelayFrame(RelayFrame.Close, info.peer));
    } else {
      const ended = code === ROOM_ENDED_CLOSE_CODE;
      const reason = ended ? ROOM_ENDED_REASON : 'a conexão com o host caiu';
      for (const guest of this.ctx.getWebSockets(info.id)) {
        this.close(guest, ended ? ROOM_ENDED_CLOSE_CODE : 1001, reason);
      }
    }
  }

  webSocketError(socket: WebSocket): void {
    this.close(socket, 1011, 'conexão interrompida');
  }

  private host(id?: string): WebSocket | undefined {
    return this.ctx.getWebSockets(hostTag).find((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      if (!id) return true;
      const info = socket.deserializeAttachment() as SocketInfo;
      return info.kind === 'host' && info.id === id;
    });
  }

  private send(socket: WebSocket, message: string | Uint8Array<ArrayBuffer>): void {
    try {
      socket.send(message);
    } catch {
      this.close(socket, 1011, 'conexão interrompida');
    }
  }

  private close(socket: WebSocket, code: number, reason: string): void {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
      socket.close(code, reason);
    }
  }
}

function bearerKey(request: Request): string | null {
  const key = request.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
  return isRelayKey(key) ? key : null;
}

async function roomIceServers(env: Env): Promise<unknown[]> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return [];

  try {
    const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`;
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: 86400 }),
    });
    if (response.ok) {
      const result = await response.json<{ iceServers?: unknown }>();
      if (Array.isArray(result.iceServers)) return result.iceServers;
    }
  } catch {
    // A sala ainda pode usar ICE direto ou os servidores configurados no app.
  }
  return [];
}
