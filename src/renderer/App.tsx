import { lazy, Suspense, useEffect, useState } from 'react';
import type { UpdateStatus } from '@shared/ipc';
import { useSession } from './state/store';
import { HomeScreen } from './screens/HomeScreen';
import { UpdateBanner } from './components/UpdateBanner';
import { UpdateScreen } from './components/UpdateScreen';
import { ReconnectBanner } from './components/ReconnectBanner';
import { Splash } from './components/Splash';
import { TitleBar } from './components/TitleBar';
import { initSettings, useSettings } from './state/settings';
import { applyRuntimeSettings, applyRoomFeatures } from './webrtc/runtime';
import { playCue } from './sounds';

const SettingsScreen = lazy(() => import('./screens/SettingsScreen'));
let ServerScreen: typeof import('./screens/ServerScreen').ServerScreen | undefined;

/** Carrega a sala antes de abrir o socket, para receber a sinalização desde a entrada. */
async function prepareRoom(): Promise<void> {
  ServerScreen ??= (await import('./screens/ServerScreen')).ServerScreen;
}

export function App() {
  const role = useSession((s) => s.role);
  const setParticipants = useSession((s) => s.setParticipants);
  const addMessage = useSession((s) => s.addMessage);
  const setHistory = useSession((s) => s.setHistory);
  const setAttachmentData = useSession((s) => s.setAttachmentData);
  const setScreenSharers = useSession((s) => s.setScreenSharers);
  const endSession = useSession((s) => s.endSession);
  const setError = useSession((s) => s.setError);
  const applyConnectionUpdate = useSession((s) => s.applyConnectionUpdate);
  const applyReconnect = useSession((s) => s.applyReconnect);
  const setJoinRequests = useSession((s) => s.setJoinRequests);
  const setJoinPending = useSession((s) => s.setJoinPending);
  const [update, setUpdate] = useState<UpdateStatus>({ state: 'idle' });
  const receiveSettings = useSettings((s) => s.receive);
  const settingsOpen = useSettings((s) => s.open);
  const setSettingsOpen = useSettings((s) => s.setOpen);

  const settingsLoaded = useSettings((s) => s.loaded);

  useEffect(() => {
    applyRuntimeSettings(useSettings.getState().settings);
    const unsubscribe = useSettings.subscribe((state, previous) => {
      if (state.settings !== previous.settings) applyRuntimeSettings(state.settings);
    });
    void initSettings();
    return unsubscribe;
  }, []);

  // Eventos do main valem para as duas telas — assinamos uma vez só.
  useEffect(() => {
    const unsubscribers = [
      window.only.onParticipants((next) => {
        announcePresence(next);
        setParticipants(next);
      }),
      window.only.onChat((message) => {
        const { notifications } = useSettings.getState().settings;
        if (notifications.soundOnMessage) playCue('message', notifications.volume);
        addMessage(message);
      }),
      window.only.onScreenShare(setScreenSharers),
      window.only.onDisconnected(endSession),
      window.only.onReconnect((status) => {
        const { notifications } = useSettings.getState().settings;
        // A volta merece o mesmo aviso sonoro de quando alguém entra.
        if (status.state === 'reconnected') {
          // A sala pode ter voltado com outro combinado; a malha se refaz sozinha depois.
          applyRoomFeatures(status.features);
          if (notifications.soundOnJoin) playCue('join', notifications.volume);
        }
        applyReconnect(status);
      }),
      window.only.onError(setError),
      window.only.onUpdate(setUpdate),
      window.only.onJoinRequests(setJoinRequests),
      // Enquanto o host não decide, a tela de conexão explica a demora.
      window.only.onJoinPending(setJoinPending),
      window.only.onConnection(applyConnectionUpdate),
      window.only.onSettings(receiveSettings),
      window.only.onHistory(setHistory),
      window.only.onAttachment(({ messageId, dataUrl }) =>
        setAttachmentData(messageId, dataUrl),
      ),
    ];
    return () => unsubscribers.forEach((off) => off());
  }, [
    setParticipants,
    addMessage,
    setScreenSharers,
    endSession,
    setError,
    applyConnectionUpdate,
    applyReconnect,
    receiveSettings,
    setHistory,
    setAttachmentData,
    setJoinRequests,
    setJoinPending,
  ]);

  return (
    <div className="flex h-full flex-col">
      <Splash ready={settingsLoaded} />
      <TitleBar />
      {/* Fora da sala a atualização merece a tela toda; dentro dela, só o canto. */}
      {role === null && <UpdateScreen status={update} />}
      <UpdateBanner status={update} />
      <ReconnectBanner />
      <div className="min-h-0 flex-1">
        {role === null ? <HomeScreen prepareRoom={prepareRoom} /> : ServerScreen && <ServerScreen />}
      </div>
      {settingsOpen && (
        <Suspense>
          <SettingsScreen onClose={() => setSettingsOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}

/**
 * Compara com a lista anterior para saber quem entrou e quem saiu — o
 * protocolo manda a lista inteira, não eventos individuais.
 */
let previousIds: string[] = [];

function announcePresence(next: { id: string }[]): void {
  const { notifications } = useSettings.getState().settings;
  const nextIds = next.map((participant) => participant.id);

  // Na primeira lista (você acabou de entrar) todo mundo é "novo": não avisa.
  if (previousIds.length > 0) {
    const joined = nextIds.some((id) => !previousIds.includes(id));
    const left = previousIds.some((id) => !nextIds.includes(id));
    if (joined && notifications.soundOnJoin) playCue('join', notifications.volume);
    if (left && notifications.soundOnLeave) playCue('leave', notifications.volume);
  }

  previousIds = nextIds;
}
