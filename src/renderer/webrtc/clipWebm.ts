// MediaRecorder can split a WebM element between events. Keep only complete
// media blocks and remux the selected window from a decodable key frame.
const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const TIMESTAMP = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const MAX_BYTES = 16 * 1024 * 1024;

interface Element {
  id: number;
  start: number;
  end: number;
  unknown: boolean;
}

interface Packet {
  id: number;
  time: number;
  relativeOffset: number;
  key: boolean;
  data: Uint8Array<ArrayBuffer>;
}

function vint(bytes: Uint8Array, offset: number, keepMarker = false) {
  const first = bytes[offset];
  if (!first) return null;
  const width = Math.clz32(first) - 23;
  if (offset + width > bytes.length) return null;
  let value = keepMarker ? first : first & (0xff >> width);
  let unknown = !keepMarker && value === (0xff >> width);
  for (let i = 1; i < width; i++) {
    const byte = bytes[offset + i];
    value = value * 256 + byte;
    unknown &&= byte === 255;
  }
  return { value, end: offset + width, unknown };
}

function element(bytes: Uint8Array, offset: number): Element | null {
  const id = vint(bytes, offset, true);
  const size = id && vint(bytes, id.end);
  if (!id || !size) return null;
  return { id: id.value, start: size.end, end: size.end + size.value, unknown: size.unknown };
}

function* children(bytes: Uint8Array): Generator<Element> {
  let at = 0;
  while (at < bytes.length) {
    const item = element(bytes, at);
    if (!item || item.unknown || item.end > bytes.length) return;
    yield item;
    at = item.end;
  }
}

function unsigned(bytes: Uint8Array): number {
  return bytes.reduce((value, byte) => value * 256 + byte, 0);
}

function uintBytes(value: number): number[] {
  const bytes = [value % 256];
  while (value >= 256) {
    value = Math.floor(value / 256);
    bytes.unshift(value % 256);
  }
  return bytes;
}

function header(id: number, size: number): Uint8Array<ArrayBuffer> {
  let width = 1;
  while (size >= 2 ** (7 * width) - 1) width++;
  const encoded = uintBytes(2 ** (7 * width) + size);
  return Uint8Array.from([...uintBytes(id), ...encoded]);
}

export class ClipWebm {
  private pending = new Uint8Array(0);
  private ebml?: Uint8Array<ArrayBuffer>;
  private tracks?: Uint8Array<ArrayBuffer>;
  private info?: Uint8Array<ArrayBuffer>;
  private scaleMs = 1;
  private videoTrack?: number;
  private clusterTime: number | null = null;
  private packets: Packet[] = [];
  private bytes = 0;
  private lastTime = 0;

  constructor(private readonly seconds: number, private readonly video: boolean) {}

  get ready(): boolean { return this.packets.some(packet => packet.key); }

  append(chunk: Uint8Array<ArrayBuffer>): void {
    const bytes = new Uint8Array(this.pending.length + chunk.length);
    bytes.set(this.pending);
    bytes.set(chunk, this.pending.length);
    let offset = 0;
    while (offset < bytes.length) {
      const item = element(bytes, offset);
      if (!item) break;
      if (item.id === SEGMENT || item.id === CLUSTER) {
        this.clusterTime = null;
        offset = item.start;
        continue;
      }
      if (item.unknown || item.end > bytes.length) break;
      const data = bytes.subarray(item.start, item.end);
      switch (item.id) {
        case EBML: this.ebml = bytes.slice(offset, item.end); break;
        case INFO:
          this.info = data.slice();
          for (const field of children(data)) {
            if (field.id === 0x2ad7b1) this.scaleMs = unsigned(data.subarray(field.start, field.end)) / 1_000_000 || 1;
          }
          break;
        case TRACKS:
          this.tracks = bytes.slice(offset, item.end);
          for (const entry of children(data)) {
            if (entry.id !== 0xae) continue;
            const track = data.subarray(entry.start, entry.end);
            let number = 0;
            let type = 0;
            for (const field of children(track)) {
              if (field.id === 0xd7) number = unsigned(track.subarray(field.start, field.end));
              if (field.id === 0x83) type = unsigned(track.subarray(field.start, field.end));
            }
            if (type === 1) this.videoTrack = number;
          }
          break;
        case TIMESTAMP: this.clusterTime = unsigned(data); break;
        case SIMPLE_BLOCK:
        case BLOCK_GROUP:
          this.addPacket(item.id, data);
          break;
      }
      offset = item.end;
    }
    this.pending = bytes.length - offset <= MAX_BYTES ? bytes.slice(offset) : new Uint8Array(0);
    const cutoff = this.lastTime - this.seconds * 1000 / this.scaleMs;
    let remove = 0;
    while (remove < this.packets.length && (this.packets[remove].time < cutoff || this.bytes > MAX_BYTES)) {
      this.bytes -= this.packets[remove++].data.length;
    }
    if (remove) this.packets.splice(0, remove);
  }

  private addPacket(id: number, data: Uint8Array<ArrayBuffer>): void {
    if (this.clusterTime === null) return;
    let blockStart = 0;
    let hasReference = false;
    if (id === BLOCK_GROUP) {
      const fields = [...children(data)];
      const block = fields.find(item => item.id === BLOCK);
      if (!block) return;
      blockStart = block.start;
      hasReference = fields.some(item => item.id === 0xfb);
    }
    const track = vint(data, blockStart);
    if (!track || track.end + 2 >= data.length) return;
    const relative = new DataView(data.buffer, data.byteOffset, data.byteLength).getInt16(track.end);
    const time = this.clusterTime + relative;
    const key = !this.video || (track.value === this.videoTrack &&
      (id === SIMPLE_BLOCK ? Boolean(data[track.end + 2] & 0x80) : !hasReference));
    this.lastTime = Math.max(time, this.lastTime);
    this.packets.push({ id, time, key, relativeOffset: track.end, data: data.slice() });
    this.bytes += data.length;
  }

  clip(seconds: number): Blob | null {
    if (!this.ebml || !this.info || !this.tracks) return null;
    const cutoff = this.lastTime - seconds * 1000 / this.scaleMs;
    const first = this.packets.findIndex(packet => packet.time >= cutoff && packet.key);
    if (first < 0) return null;
    const start = this.packets[first].time;
    const duration = new Uint8Array(8);
    new DataView(duration.buffer).setFloat64(0, Math.max(1, this.lastTime - start));
    const info: BlobPart[] = [];
    for (const item of children(this.info)) {
      if (item.id === 0x4489) continue;
      info.push(header(item.id, item.end - item.start), this.info.slice(item.start, item.end));
    }
    info.push(header(0x4489, duration.length), duration);
    const newInfo = new Blob(info);
    const output: BlobPart[] = [
      this.ebml, Uint8Array.from([0x18, 0x53, 0x80, 0x67, 0xff]),
      header(INFO, newInfo.size), newInfo, this.tracks,
    ];
    let clusterAt = -4000;
    let cluster: BlobPart[] = [];
    let clusterSize = 0;
    const flush = () => {
      if (clusterSize) output.push(header(CLUSTER, clusterSize), ...cluster);
    };
    for (const packet of this.packets.slice(first)) {
      const time = packet.time - start;
      if (time < 0) continue;
      if ((time - clusterAt) * this.scaleMs >= 2000 || time - clusterAt > 32000) {
        flush();
        clusterAt = time;
        const timestamp = Uint8Array.from(uintBytes(time));
        const prefix = header(TIMESTAMP, timestamp.length);
        cluster = [prefix, timestamp];
        clusterSize = prefix.length + timestamp.length;
      }
      const data = packet.data.slice();
      new DataView(data.buffer).setInt16(packet.relativeOffset, time - clusterAt);
      const prefix = header(packet.id, data.length);
      cluster.push(prefix, data);
      clusterSize += prefix.length + data.length;
    }
    flush();
    return new Blob(output, { type: this.video ? 'video/webm' : 'audio/webm' });
  }
}
