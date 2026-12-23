import systemAudioWorkletUrl from './systemAudio.worklet.js?url';

interface OwnAudioRestriction {
  restrictOwnAudio?: boolean;
}

export function supportsNativeShareAudio(): boolean {
  if (typeof window.only.startSystemAudio === 'function') return true;
  const supported = navigator.mediaDevices?.getSupportedConstraints() as
    (MediaTrackSupportedConstraints & OwnAudioRestriction) | undefined;
  return supported?.restrictOwnAudio === true;
}

export function nativeDisplayCapture(video: MediaTrackConstraints, includeAudio: boolean): Promise<MediaStream> {
  const options: DisplayMediaStreamOptions & {
    windowAudio: 'system' | 'exclude';
    systemAudio: 'include' | 'exclude';
    selfBrowserSurface: 'exclude';
    audio: boolean | (MediaTrackConstraints & OwnAudioRestriction);
  } = {
    video,
    audio: includeAudio ? { restrictOwnAudio: true } : false,
    windowAudio: includeAudio ? 'system' : 'exclude',
    systemAudio: includeAudio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
  };
  return navigator.mediaDevices.getDisplayMedia(options);
}

export function excludesOwnAudio(track: MediaStreamTrack): boolean {
  const settings = track.getSettings() as MediaTrackSettings & OwnAudioRestriction;
  return settings.restrictOwnAudio === true;
}

export interface NativeSystemAudioCapture {
  track: MediaStreamTrack;
  stop(): void;
}

/**
 * Captura o áudio do sistema via WASAPI Process Loopback no backend Rust,
 * excluindo automaticamente toda a árvore de processos do Only (sem eco das
 * vozes da sala) — funciona tanto para tela inteira quanto para janelas.
 */
export async function captureNativeSystemAudio(): Promise<NativeSystemAudioCapture> {
  const starter = window.only.startSystemAudio;
  if (!starter) {
    throw new Error('Captura nativa de áudio indisponível.');
  }
  const context = new AudioContext({ sampleRate: 48_000 });
  if (context.state === 'suspended') {
    await context.resume().catch(() => undefined);
  }
  try {
    await context.audioWorklet.addModule(systemAudioWorkletUrl);
    const node = new AudioWorkletNode(context, 'system-audio', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const destination = context.createMediaStreamDestination();
    node.connect(destination);

    let closed = false;
    const stopBackend = await starter((pcm) => {
      if (closed) return;
      node.port.postMessage(pcm, [pcm]);
    });

    const track = destination.stream.getAudioTracks()[0];
    if (!track) {
      closed = true;
      await stopBackend();
      throw new Error('Não foi possível criar a faixa de áudio da transmissão.');
    }

    const stop = () => {
      if (closed) return;
      closed = true;
      void stopBackend();
      node.disconnect();
      track.stop();
      void context.close().catch(() => undefined);
    };

    return { track, stop };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}
