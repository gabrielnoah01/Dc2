import { useCallback, useEffect, useRef, useState } from 'react';
import { useSettings } from '../state/settings';

export function useCallDevices(micReady: boolean) {
  const preferred = useSettings(s => s.settings.audio.outputDeviceId);
  const input = useSettings(s => s.settings.audio.inputDeviceId);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [inputLost, setInputLost] = useState(false);
  const [outputLost, setOutputLost] = useState(false);
  const [route, setRoute] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const lastPreference = useRef(preferred);
  const pinned = useRef<{ preference: string; id: string } | null>(null);

  const confirmOutput = useCallback(() => {
    pinned.current = null;
    setOutputLost(false);
    setRevision(n => n + 1);
  }, []);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    async function refresh() {
      const ticket = ++generation;
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (!alive || ticket !== generation) return;
        setDevices(list);
        if (!micReady && input && !list.some(d => d.kind === 'audioinput' && d.deviceId === input)) setInputLost(true);
        const outputs = list.filter(d => d.kind === 'audiooutput');
        const alias = outputs.find(d => d.deviceId === (preferred || 'default'));
        const physical = outputs.find(d => d.groupId && d.groupId === alias?.groupId && !['default','communications'].includes(d.deviceId));
        const explicit = preferred && !['default','communications'].includes(preferred);
        const id = explicit ? preferred : physical?.deviceId ?? preferred;
        const previous = pinned.current;
        const changed = lastPreference.current !== preferred;
        lastPreference.current = preferred;
        if (previous && previous.preference === preferred && previous.id && !outputs.some(d => d.deviceId === previous.id)) {
          setOutputLost(true);
          setRoute(null);
          return;
        }
        if (explicit && !alias) {
          setOutputLost(true);
          setRoute(null);
          return;
        }
        const target = previous?.preference === preferred && previous.id ? previous.id : id;
        pinned.current = { preference: preferred, id: target };
        setRoute(target);
        if (changed) setOutputLost(false);
      } catch { if (alive && ticket === generation) setOutputLost(true); }
    }
    void refresh();
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    return () => { alive = false; navigator.mediaDevices.removeEventListener('devicechange', refresh); };
  }, [preferred, input, revision, micReady]);
  return { devices, inputLost, setInputLost, outputLost, setOutputLost, outputId: outputLost ? null : route, confirmOutput };
}
