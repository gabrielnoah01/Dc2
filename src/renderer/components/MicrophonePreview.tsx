import { useEffect, useRef, useState } from 'react';
import type { AudioSettings, NoiseSuppressionLevel } from '@shared/settings';
import { captureMicrophone } from '../webrtc/audioDevices';
import { NoiseSuppressionChain, NOISE_PROFILES } from '../webrtc/noiseSuppression';
import { Row, Section } from './controls';

export function MicrophonePreview({ settings }: { settings: AudioSettings }) {
  const [mode, setMode] = useState<'sample' | 'compare' | null>(null);
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const replay = useRef<((level: NoiseSuppressionLevel) => void) | null>(null);

  useEffect(() => {
    if (!mode) return;
    let cancelled = false;
    let raw: MediaStream | undefined;
    let context: AudioContext | undefined;
    let chain: NoiseSuppressionChain | undefined;
    let source: AudioBufferSourceNode | undefined;
    let recorder: MediaRecorder | undefined;
    let timer: number | undefined;
    const player = new Audio();
    const compare = mode === 'compare';

    function finish(message: string) {
      if (cancelled) return;
      setStatus(message);
      setReady(false);
      setMode(null);
    }
    async function start() {
      // Os três níveis usam a mesma primeira camada de supressão do Chromium.
      raw = await captureMicrophone(compare ? { ...settings, noiseSuppressionLevel: 'light' } : settings);
      if (cancelled) { raw.getTracks().forEach(t => t.stop()); return; }
      const ctx = context = new AudioContext({ sampleRate: 48_000 });
      await ctx.resume();
      if (cancelled) return;
      const chunks: Blob[] = [];
      const capture = recorder = new MediaRecorder(raw);
      capture.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      capture.onerror = () => finish('Falha ao gravar a amostra.');
      capture.onstop = () => { void prepare().catch(() => finish('Não foi possível reproduzir a amostra.')); };
      async function prepare() {
        raw?.getTracks().forEach(t => t.stop());
        if (cancelled) return;
        const bytes = await new Blob(chunks, { type: capture.mimeType }).arrayBuffer();
        const buffer = await ctx.decodeAudioData(bytes);
        if (cancelled) return;
        chain = await NoiseSuppressionChain.create(ctx);
        if (cancelled) { chain.dispose(); return; }
        const gain = ctx.createGain();
        gain.gain.value = settings.inputVolume / 100;
        const dest = ctx.createMediaStreamDestination();
        chain.output.connect(gain).connect(dest);
        player.srcObject = dest.stream;
        player.volume = Math.min(1, settings.outputVolume / 100);
        try {
          await player.setSinkId(settings.outputDeviceId);
        } catch {
          finish('A saída selecionada está indisponível. Escolha outro dispositivo para ouvir a amostra.');
          return;
        }
        if (cancelled) return;
        await player.play();
        if (cancelled) return;
        replay.current = level => {
          if (source) { source.onended = null; source.stop(); source.disconnect(); }
          source = ctx.createBufferSource();
          source.buffer = buffer;
          chain!.setLevel(level);
          source.connect(chain!.input);
          source.onended = () => {
            source?.disconnect();
            source = undefined;
            if (compare) setStatus('Escolha outro nível para ouvir a mesma frase.');
            else finish('Teste concluído.');
          };
          setStatus(compare && level !== 'off' ? `Reproduzindo · ${NOISE_PROFILES[level].label}` : 'Reproduzindo sua voz…');
          source.start();
        };
        setReady(true);
        replay.current(compare ? 'light' : settings.noiseSuppressionLevel);
      }
      capture.start();
      setStatus('Gravando por 5 segundos…');
      timer = window.setTimeout(() => { if (capture.state === 'recording') capture.stop(); }, 5000);
    }
    void start().catch(() => finish('Não foi possível abrir o microfone. Confira o dispositivo e a permissão de acesso.'));
    return () => {
      cancelled = true;
      replay.current = null;
      window.clearTimeout(timer);
      if (recorder?.state === 'recording') recorder.stop();
      raw?.getTracks().forEach(t => t.stop());
      if (source) { source.onended = null; source.stop(); source.disconnect(); }
      chain?.dispose();
      player.pause();
      player.srcObject = null;
      if (context && context.state !== 'closed') void context.close();
    };
  }, [mode, settings]);

  function begin(choice: 'sample' | 'compare' | null) {
    setStatus(choice ? 'Abrindo microfone…' : '');
    setReady(false);
    setMode(choice);
  }
  return (
    <Section title="Teste do microfone">
      <Row label="Ouvir meu microfone" hint="Grave uma frase de cinco segundos com uma pequena pausa para ouvir o ruído de fundo.">
        <div className="flex flex-wrap gap-2">
          {mode ? <button className="btn-ghost" onClick={() => begin(null)}>Cancelar teste</button> : <>
            <button className="btn-ghost" onClick={() => begin('sample')}>Ouvir meu microfone</button>
            <button className="btn-ghost" onClick={() => begin('compare')}>Comparar níveis</button>
          </>}
        </div>
      </Row>
      {mode === 'compare' && ready && <div className="flex gap-2">{(['light','medium','max'] as const).map(level =>
        <button key={level} className="btn-ghost" onClick={() => replay.current?.(level)}>{NOISE_PROFILES[level].label}</button>)}</div>}
      <p role="status" className="empty:hidden text-xs text-slate-400">{status}</p>
    </Section>
  );
}
