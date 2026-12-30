import { lazy, Suspense, useEffect, useState } from 'react';
import type { UpdateStatus } from '@shared/ipc';
import { useSession } from './state/store';
import { HomeScreen } from './screens/HomeScreen';
import { UpdateBanner } from './components/UpdateBanner';
import { ReconnectBanner } from './components/ReconnectBanner';
import { Splash } from './components/Splash';
import { TitleBar } from './components/TitleBar';
import { initSettings, useSettings } from './state/settings';
import { useLocalActivity } from './state/activity';
import { applyRuntimeSettings, applyRoomFeatures, applyManagedIce } from './webrtc/runtime';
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
  const [incomingInvite, setIncomingInvite] = useState<string | null>(null);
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

  useEffect(() => {
    const takePendingInvite = () => {
      void window.only.takePendingInvite().then((invite) => {
        if (invite) setIncomingInvite(invite);
      }).catch(() => undefined);
    };
    const unsubscribe = window.only.onInviteActivated(takePendingInvite);
    takePendingInvite();
    return unsubscribe;
  }, []);

  // Eventos do main valem para as duas telas — assinamos uma vez só.
  useEffect(() => {
    let listening = true;
    let receivedUpdateEvent = false;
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
      window.only.onDisconnected((reason) => {
        applyManagedIce([]);
        endSession(reason);
      }),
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
      window.only.onUpdate((status) => {
        receivedUpdateEvent = true;
        setUpdate(status);
      }),
      window.only.onJoinRequests(setJoinRequests),
      // Enquanto o host não decide, a tela de conexão explica a demora.
      window.only.onJoinPending(setJoinPending),
      window.only.onConnection(applyConnectionUpdate),
      window.only.onManagedIce(applyManagedIce),
      window.only.onSettings(receiveSettings),
      window.only.onLocalActivity((activity) => useLocalActivity.getState().setActivity(activity)),
      window.only.onHistory(setHistory),
      window.only.onAttachment(({ messageId, dataUrl }) =>
        setAttachmentData(messageId, dataUrl),
      ),
    ];
    void useLocalActivity.getState().refresh();
    void window.only.getUpdateStatus().then((status) => {
      if (listening && !receivedUpdateEvent) setUpdate(status);
    }).catch(() => undefined);
    return () => {
      listening = false;
      unsubscribers.forEach((off) => off());
    };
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
      <UpdateBanner status={update} />
      <ReconnectBanner />
      <div className="relative min-h-0 flex-1">
        {role === null ? (
          <HomeScreen
            prepareRoom={prepareRoom}
            incomingInvite={incomingInvite}
            onInviteShown={() => setIncomingInvite(null)}
          />
        ) : ServerScreen && <ServerScreen />}
        {settingsOpen && (
          <Suspense>
            <SettingsScreen update={update} onClose={() => setSettingsOpen(false)} />
          </Suspense>
        )}
      </div>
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
