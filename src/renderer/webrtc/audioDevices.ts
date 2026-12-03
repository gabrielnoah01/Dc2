import type { AudioSettings } from '@shared/settings';
import { browserSuppression } from './noiseSuppression';

export function captureMicrophone(settings: AudioSettings): Promise<MediaStream> {
  const { inputDeviceId, echoCancellation, autoGainControl } = settings;
  return navigator.mediaDevices.getUserMedia({
    audio: {
      ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
      echoCancellation,
      noiseSuppression: browserSuppression(settings.noiseSuppressionLevel),
      autoGainControl,
      sampleRate: 48_000,
      channelCount: 2,
    },
    video: false,
  });
}
