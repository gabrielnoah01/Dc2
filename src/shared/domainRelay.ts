export const DOMAIN_RELAY_HOST = 'rooms.fsociety.city';
export const DOMAIN_RELAY_ORIGIN = `https://${DOMAIN_RELAY_HOST}`;
export const DOMAIN_RELAY_GUEST_HASH_HEADER = 'X-Only-Guest-Hash';

const hexKey = '[a-f0-9]{64}';
const keyPattern = new RegExp(`^${hexKey}$`);
const roomPattern = new RegExp(`^/v1/rooms/(${hexKey})/(host|guest)$`);
const invitePattern = new RegExp(`^/join/(${hexKey})$`);

export function isRelayKey(value: unknown): value is string {
  return typeof value === 'string' && keyPattern.test(value);
}

export function relayRoomPath(room: string, endpoint: RelayEndpoint): string {
  return `/v1/rooms/${room}/${endpoint}`;
}

export function relayInvitePath(room: string): string {
  return `/join/${room}`;
}

export function relayRoomFromInvitePath(path: string): string | undefined {
  return invitePattern.exec(path)?.[1];
}

export type RelayEndpoint = 'host' | 'guest';

export function parseRelayRoomPath(path: string): { room: string; endpoint: RelayEndpoint } | null {
  const match = roomPattern.exec(path);
  return match ? { room: match[1], endpoint: match[2] as RelayEndpoint } : null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function hashRelayKey(key: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(key));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Anexos de até 8 MiB são transmitidos como base64 junto ao JSON.
export const RELAY_MAX_PAYLOAD = 12 * 1024 * 1024;
export const RELAY_MAX_PEERS = 32;

export const RelayFrame = {
  Open: 1,
  Data: 2,
  Close: 3,
} as const;

type RelayFrameKind = (typeof RelayFrame)[keyof typeof RelayFrame];
const ID_LENGTH = 36;
export const RELAY_HEADER_BYTES = 1 + ID_LENGTH;
const peerPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** O socket do host carrega os frames das conexões, identificados pelo convidado. */
export function encodeRelayFrame(kind: RelayFrameKind, peer: string, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(RELAY_HEADER_BYTES + (payload?.byteLength ?? 0));
  frame[0] = kind;
  encoder.encodeInto(peer, frame.subarray(1, RELAY_HEADER_BYTES));
  if (payload) frame.set(payload, RELAY_HEADER_BYTES);
  return frame;
}

export function decodeRelayFrame(frame: Uint8Array): {
  kind: RelayFrameKind;
  peer: string;
  payload: Uint8Array;
} | null {
  if (frame.byteLength < RELAY_HEADER_BYTES || frame.byteLength > RELAY_HEADER_BYTES + RELAY_MAX_PAYLOAD) return null;
  const kind = frame[0];
  if (kind !== RelayFrame.Open && kind !== RelayFrame.Data && kind !== RelayFrame.Close) return null;
  if (kind !== RelayFrame.Data && frame.byteLength !== RELAY_HEADER_BYTES) return null;
  const peer = decoder.decode(frame.subarray(1, RELAY_HEADER_BYTES));
  if (!peerPattern.test(peer)) return null;
  return { kind, peer, payload: frame.subarray(RELAY_HEADER_BYTES) };
}
