import type { ScreenPointerMessage } from '@shared/protocol';

export interface PointerState {
  streamId: string;
  allowed: boolean;
  mark?: { x: number; y: number };
}
export type ScreenPointers = Record<string, PointerState>;

export class PointerSession {
  private states: ScreenPointers = {};
  private peers = new Set<string>();
  private timers = new Map<string, number>();
  constructor(private self: string, private changed: (states: ScreenPointers) => void) {}

  sync(ids: string[]) {
    const next = new Set(ids.filter(id => id !== this.self));
    const local = this.states[this.self];
    for (const id of next) {
      if (!this.peers.has(id) && local?.allowed) this.send(id, { action: 'permission', streamId: local.streamId, allowed: true });
    }
    for (const id of this.peers) if (!next.has(id)) this.update(id, undefined);
    this.peers = next;
  }

  share(stream: MediaStream | null) {
    this.allow(false);
    this.update(this.self, stream ? { streamId: stream.id, allowed: false } : undefined);
  }

  allow(allowed: boolean) {
    const local = this.states[this.self];
    if (!local || local.allowed === allowed) return;
    this.update(this.self, { streamId: local.streamId, allowed });
    this.broadcast({ action: 'permission', streamId: local.streamId, allowed });
  }

  point(owner: string, x: number, y: number) {
    const state = this.states[owner];
    if (state?.allowed && this.peers.has(owner)) this.send(owner, { action: 'point', streamId: state.streamId, x, y });
  }

  receive(from: string, msg?: ScreenPointerMessage) {
    if (!msg || from === this.self || typeof msg.streamId !== 'string' || !this.peers.has(from)) return;
    if (msg.action === 'permission') {
      if (typeof msg.allowed === 'boolean') this.update(from, { streamId: msg.streamId, allowed: msg.allowed });
      return;
    }
    if (![msg.x, msg.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return;
    const owner = msg.action === 'point' ? this.self : from;
    const state = this.states[owner];
    if (!state?.allowed || state.streamId !== msg.streamId) return;
    if (msg.action === 'point') this.broadcast({ ...msg, action: 'mark' });
    else if (msg.action !== 'mark') return;
    this.update(owner, { ...state, mark: { x: msg.x, y: msg.y } });
    this.timers.set(owner, window.setTimeout(() => this.update(owner, { ...state, mark: undefined }), 2500));
  }

  private update(id: string, state: PointerState | undefined) {
    window.clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.states = { ...this.states };
    if (state) this.states[id] = state;
    else delete this.states[id];
    this.changed(this.states);
  }
  private send(targetId: string, pointer: ScreenPointerMessage) {
    void window.only.sendSignal({ targetId, channel: 'screen', pointer });
  }
  private broadcast(msg: ScreenPointerMessage) { for (const id of this.peers) this.send(id, msg); }
  dispose() {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
    this.states = {};
    this.changed(this.states);
  }
}
