/**
 * Buffer circular estéreo para o áudio do sistema capturado via WASAPI
 * (process loopback sem o próprio Only) pelo backend Rust.
 *
 * Recebe blocos PCM 16-bit interleaved (48 kHz, 2 canais) por ArrayBuffer
 * transferível e entrega quadros contínuos ao MediaStreamAudioDestinationNode
 * para transmissão em Opus estéreo 192 kbps.
 */
class SystemAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 8192; // ~170 ms a 48 kHz
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.primed = false;
    this.primeFrames = 960; // 20 ms de margem contra jitter
    this.maxBufferedFrames = 4800; // 100 ms máximo para manter sincronia A/V

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!(data instanceof ArrayBuffer) || data.byteLength < 4) return;
      const samples = new Int16Array(data);
      const frames = samples.length >> 1;

      if (this.available + frames > this.maxBufferedFrames) {
        const drop = this.available + frames - 1920;
        if (drop > 0) {
          const skip = Math.min(drop, this.available);
          this.readIndex = (this.readIndex + skip) % this.capacity;
          this.available -= skip;
        }
      }

      const scale = 1 / 32768;
      for (let i = 0; i < frames; i += 1) {
        if (this.available >= this.capacity) {
          this.readIndex = (this.readIndex + 1) % this.capacity;
          this.available -= 1;
        }
        this.left[this.writeIndex] = samples[i * 2] * scale;
        this.right[this.writeIndex] = samples[i * 2 + 1] * scale;
        this.writeIndex = (this.writeIndex + 1) % this.capacity;
        this.available += 1;
      }

      if (!this.primed && this.available >= this.primeFrames) {
        this.primed = true;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outLeft = output[0];
    const outRight = output[1];
    const frames = outLeft.length;

    if (!this.primed || this.available < frames) {
      outLeft.fill(0);
      if (outRight) outRight.fill(0);
      if (this.available === 0) this.primed = false;
      return true;
    }

    for (let i = 0; i < frames; i += 1) {
      outLeft[i] = this.left[this.readIndex];
      if (outRight) outRight[i] = this.right[this.readIndex];
      this.readIndex = (this.readIndex + 1) % this.capacity;
    }
    this.available -= frames;
    return true;
  }
}

registerProcessor('system-audio', SystemAudioProcessor);
