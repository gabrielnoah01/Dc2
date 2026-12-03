import { useEffect, useRef, useState } from 'react';
import { ClipWebm } from '../webrtc/clipWebm';

interface Props {
  seconds: 30 | 60;
  kind: 'voice' | 'screen';
  label: string;
  video?: MediaStreamTrack;
  audio?: MediaStreamTrack;
  paused?: boolean;
}

export function ClipButton({ seconds, kind, label, video, audio, paused = false }: Props) {
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const backend = useRef<{ buffer: ClipWebm; recorder: MediaRecorder; drain: () => Promise<void> } | null>(null);

  useEffect(() => {
    setReady(false);
    setStatus('');
    if ((kind === 'screen' && !video) || (kind === 'voice' && !audio)) return;
    const tracks = [video, audio].filter((track): track is MediaStreamTrack => track?.readyState === 'live');
    const mimeType = video ? 'video/webm;codecs=vp8' + (audio ? ',opus' : '') : 'audio/webm;codecs=opus';
    let recorder: MediaRecorder;
    try {
      const options = { mimeType, videoBitsPerSecond: 1_500_000, audioBitsPerSecond: 80_000, videoKeyFrameIntervalDuration: 1000 };
      recorder = new MediaRecorder(new MediaStream(tracks), options);
    } catch {
      setStatus('Gravação indisponível para esta mídia.');
      return;
    }

    let active = true;
    let pending = Promise.resolve();
    let flush: (() => void) | undefined;
    const buffer = new ClipWebm(seconds, !!video);
    const drain = () => new Promise<void>(resolve => {
      if (recorder.state === 'inactive') { void pending.finally(resolve); return; }
      const timer = window.setTimeout(resolve, 1500);
      flush = () => { window.clearTimeout(timer); resolve(); };
      recorder.requestData();
    });

    recorder.ondataavailable = event => {
      const done = flush;
      flush = undefined;
      pending = pending.then(async () => {
        if (!active || !event.data.size) return;
        const bytes = new Uint8Array(await event.data.arrayBuffer());
        if (!active) return;
        buffer.append(bytes);
        if (buffer.ready) setReady(true);
      }).catch(() => { if (active) setStatus('Não foi possível processar a gravação.'); }).finally(done);
    };
    recorder.onerror = () => { if (active) setStatus('A gravação foi interrompida.'); };
    try {
      recorder.start(1000);
      backend.current = { buffer, recorder, drain };
    } catch {
      setStatus('Não foi possível iniciar a gravação.');
      return;
    }
    return () => {
      active = false;
      backend.current = null;
      flush?.();
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') recorder.stop();
    };
  }, [audio, video, kind, seconds]);

  useEffect(() => {
    const recorder = backend.current?.recorder;
    if (paused && recorder?.state === 'recording') recorder.pause();
    else if (!paused && recorder?.state === 'paused') recorder.resume();
  }, [audio, video, kind, seconds, paused]);

  async function save() {
    const current = backend.current;
    if (!current || saving) return;
    setSaving(true);
    setStatus('');
    try {
      await current.drain();
      if (backend.current !== current) return;
      const file = current.buffer.clip(30);
      if (!file) { setStatus('Aguarde a gravação acumular alguns segundos.'); return; }
      const result = await window.only.saveClip(kind, await file.arrayBuffer());
      setStatus(result.ok ? (result.data ? 'Clipe salvo.' : '') : result.error);
    } catch {
      setStatus('Não foi possível montar o clipe.');
    } finally {
      setSaving(false);
    }
  }

  return <span className="inline-flex items-center gap-2">
    <button className="btn-ghost px-2 py-1 text-xs" type="button" disabled={!ready || saving} onClick={() => void save()}>
      {saving ? 'Preparando clipe…' : label}
    </button>
    {status && <span role="status" className="text-xs text-slate-400">{status}</span>}
  </span>;
}
