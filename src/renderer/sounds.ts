/**
 * Avisos sonoros sintetizados na hora.
 *
 * Gerar por código em vez de embutir arquivos de áudio: são bipes curtos,
 * não vale carregar megabytes no instalador nem lidar com caminho de asset
 * dentro do `asar`.
 *
 * O `AudioContext` é encerrado automaticamente alguns segundos após o último
 * aviso para não manter o `AudioService` do WebView2 ativo em segundo plano.
 */

export type Cue = 'join' | 'leave' | 'message' | 'muted-speech';

/** Frequências escolhidas para o ouvido distinguir sem precisar pensar. */
const CUES: Record<Cue, { notes: number[]; duration: number }> = {
  // Sobe: alguém chegou.
  join: { notes: [523.25, 783.99], duration: 0.09 },
  // Desce: alguém saiu.
  leave: { notes: [783.99, 523.25], duration: 0.09 },
  // Nota única, curta e discreta.
  message: { notes: [880], duration: 0.06 },
  'muted-speech': { notes: [659.25, 659.25], duration: 0.11 },
};

const IDLE_CLOSE_MS = 4_000;

let context: AudioContext | null = null;
let idleTimer: number | null = null;

function scheduleClose(delayMs: number): void {
  if (idleTimer !== null) window.clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    idleTimer = null;
    const active = context;
    context = null;
    if (active && active.state !== 'closed') {
      void active.close().catch(() => undefined);
    }
  }, delayMs);
}

export function playCue(cue: Cue, volume: number): void {
  if (volume <= 0) return;

  try {
    if (!context || context.state === 'closed') {
      context = new AudioContext();
    }
    const active = context;
    if (active.state === 'suspended') void active.resume().catch(() => undefined);

    const { notes, duration } = CUES[cue];
    const gain = active.createGain();
    gain.connect(active.destination);
    // Teto baixo de propósito: aviso não pode competir com a voz de ninguém.
    gain.gain.value = Math.min(1, volume / 100) * 0.15;

    let remaining = notes.length;
    notes.forEach((frequency, index) => {
      const oscillator = active.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);

      const start = active.currentTime + index * duration;
      oscillator.onended = () => {
        oscillator.disconnect();
        remaining -= 1;
        if (remaining === 0) gain.disconnect();
      };
      oscillator.start(start);
      oscillator.stop(start + duration);
    });

    const totalMs = Math.ceil(notes.length * duration * 1000);
    scheduleClose(totalMs + IDLE_CLOSE_MS);
  } catch (error) {
    console.warn('[only] não deu para tocar o aviso', error);
  }
}
