interface OwnAudioRestriction {
  restrictOwnAudio?: boolean;
}

export function supportsNativeShareAudio(): boolean {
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
