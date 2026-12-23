import type { AudioSettings } from '@shared/settings';
import { browserSuppression } from './noiseSuppression';

function buildAudioConstraints(settings: AudioSettings, deviceId?: string): MediaTrackConstraints {
  const { echoCancellation, autoGainControl } = settings;
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    echoCancellation,
    noiseSuppression: browserSuppression(settings.noiseSuppressionLevel),
    autoGainControl,
    sampleRate: 48_000,
    channelCount: 2,
  };
}

export function captureMicrophone(settings: AudioSettings): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: buildAudioConstraints(settings, settings.inputDeviceId || undefined),
    video: false,
  });
}

export interface CapturedMicrophone {
  stream: MediaStream;
  usedFallback: boolean;
}

/**
 * Tenta capturar o microfone preferido; se ele estiver desligado/desconectado
 * (`NotFoundError`, `OverconstrainedError` ou `NotReadableError`), tenta
 * automaticamente o microfone padrão disponível no sistema sem apagar a
 * preferência salva do usuário.
 */
export async function captureMicrophoneWithFallback(
  settings: AudioSettings,
): Promise<CapturedMicrophone> {
  try {
    const stream = await captureMicrophone(settings);
    return { stream, usedFallback: false };
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    const canFallback =
      Boolean(settings.inputDeviceId) &&
      name !== 'NotAllowedError' &&
      name !== 'SecurityError';
    if (!canFallback) throw error;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: buildAudioConstraints(settings, undefined),
      video: false,
    });
    return { stream, usedFallback: true };
  }
}
