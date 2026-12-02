const SPEECH_SAMPLES = 3;
const SILENT_SAMPLES = 2;

/** Amostras de nível local. Um ruído breve não basta para disparar o lembrete. */
export class MutedSpeechReminder {
  private speech = 0;
  private silence = 0;
  private lastAlertAt = -Infinity;

  sample(audible: boolean, now: number, intervalMs: number): boolean {
    if (!audible) {
      this.silence = Math.min(SILENT_SAMPLES, this.silence + 1);
      if (this.silence >= SILENT_SAMPLES) this.speech = 0;
      return false;
    }

    this.silence = 0;
    this.speech = Math.min(SPEECH_SAMPLES, this.speech + 1);
    if (this.speech < SPEECH_SAMPLES || now - this.lastAlertAt < intervalMs) return false;
    this.lastAlertAt = now;
    this.resetSpeech();
    return true;
  }

  resetSpeech(): void {
    this.speech = 0;
    this.silence = 0;
  }
}
