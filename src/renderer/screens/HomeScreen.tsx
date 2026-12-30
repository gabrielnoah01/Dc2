import { useEffect, useState } from 'react';
import { useSession } from '../state/store';
import { APP_NAME, DEFAULT_PORT, MAX_USERNAME_LENGTH } from '@shared/constants';
import { DOMAIN_RELAY_HOST } from '@shared/domainRelay';
import { useSettings } from '../state/settings';
import { useLocalActivity } from '../state/activity';
import { formatActivityLine } from '@shared/profile';
import type { ConversationSummary } from '@shared/ipc';
import { inviteLabel, parseInvite } from '@shared/inviteLink';
import { Logo } from '../components/Logo';
import { Avatar } from '../components/Avatar';
import { ActivityIcon } from '../components/ProfileCard';
import { Dropdown } from '../components/Dropdown';
import { Icon } from '../components/Icons';
import { Connecting, type ConnectionMode } from '../components/Connecting';
import { ResumeCard } from '../components/ResumeCard';
import { applyRoomFeatures } from '../webrtc/runtime';

export function HomeScreen({ prepareRoom, incomingInvite, onInviteShown }: {
  prepareRoom(): Promise<void>;
  incomingInvite: string | null;
  onInviteShown(): void;
}) {
  const startHost = useSession((s) => s.startHost);
  const startGuest = useSession((s) => s.startGuest);
  const setError = useSession((s) => s.setError);
  const setBusy = useSession((s) => s.setBusy);
  const busy = useSession((s) => s.busy);
  const lastError = useSession((s) => s.lastError);

  const settings = useSettings((s) => s.settings);
  const settingsLoaded = useSettings((s) => s.loaded);
  const setSettingsOpen = useSettings((s) => s.setOpen);
  const saveSettings = useSettings((s) => s.save);
  const localActivity = useLocalActivity((s) => s.activity);

  const [mode, setMode] = useState<'create' | 'join'>('create');
  const [connectingMode, setConnectingMode] = useState<ConnectionMode>('create');
  const [name, setName] = useState(settings.app.username);
  const [port, setPort] = useState(String(settings.network.defaultPort || DEFAULT_PORT));
  const [useDomain, setUseDomain] = useState(false);
  const [invite, setInvite] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationId, setConversationId] = useState('');

  useEffect(() => {
    if (!incomingInvite) return;
    setInvite(incomingInvite);
    setMode('join');
    onInviteShown();
  }, [incomingInvite, onInviteShown]);

  useEffect(() => {
    if (!settingsLoaded) return;
    let active = true;
    void window.only.listConversations().then((list) => {
      if (active) setConversations(list);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [settingsLoaded]);

  // As preferências chegam do main um instante depois da primeira renderização.
  useEffect(() => {
    if (settings.app.username) setName((current) => current || settings.app.username);
    setPort((current) =>
      current === String(DEFAULT_PORT) ? String(settings.network.defaultPort) : current,
    );
  }, [settings.app.username, settings.network.defaultPort]);

  function rememberName(value: string) {
    if (value !== settings.app.username) void saveSettings({ app: { username: value } });
  }

  /** Guarda o servidor para voltar depois sem recolar o código. */
  function rememberServer(code: string) {
    const parsed = parseInvite(code);
    if (!parsed) return;

    const entry = {
      invite: code,
      label: inviteLabel(parsed),
      lastJoinedAt: Date.now(),
    };
    const others = settings.app.recentServers.filter((item) => item.invite !== code);
    void saveSettings({ app: { recentServers: [entry, ...others].slice(0, 4) } });
  }

  function createServer() {
    return connect(useDomain ? 'domain' : 'create', async () => {
      const result = await window.only.createServer({
        username: name.trim(),
        port: Number(port) || DEFAULT_PORT,
        useDomain,
        ...(conversationId ? { conversationId } : {}),
      });
      if (!result.ok) return setError(result.error);

      rememberName(name.trim());
      const { selfId, participants, features, token: _token, ...connection } = result.data;
      applyRoomFeatures(features);
      startHost(connection, selfId, participants);
    });
  }

  function joinServer(code = invite) {
    return connect('join', async () => {
      const result = await window.only.joinServer({ invite: code.trim(), username: name.trim() });
      if (!result.ok) return setError(result.error);

      rememberName(name.trim());
      rememberServer(code.trim());

      const { selfId, participants, screenSharerIds, features, secureChat } = result.data;
      applyRoomFeatures(features);
      startGuest(selfId, participants, screenSharerIds, secureChat);
    });
  }

  function reconnect(role: 'host' | 'guest') {
    const mode = role === 'guest' ? 'join' : settings.app.lastSession?.label === DOMAIN_RELAY_HOST ? 'domain' : 'create';
    return connect(mode, async () => {
      const result = await window.only.reconnectNow();
      if (!result.ok) setError(result.error);
    });
  }

  async function connect(mode: ConnectionMode, perform: () => Promise<void>) {
    if (useSession.getState().busy) return;
    setConnectingMode(mode);
    setBusy(true);
    setError(null);
    try {
      await prepareRoom();
      await perform();
    } catch {
      setError('não foi possível abrir a sala');
    } finally {
      useSession.getState().setJoinPending(null);
      setBusy(false);
    }
  }

  const named = name.trim().length > 0;
  const canCreate = named && !busy;
  const canJoin = named && invite.trim().length > 0 && !busy;
  const recent = settings.app.recentServers;

  return (
    <div className="home-background relative h-full overflow-y-auto">
      {busy && <Connecting mode={connectingMode} />}

      <div className="mx-auto flex min-h-full max-w-[74rem] flex-col px-6 lg:px-10">
        <div className="flex items-center justify-end gap-2 pt-4 [@media(max-height:670px)]:pt-3">
          <button
            className="flex max-w-[18rem] items-center gap-2.5 rounded-xl border border-ink-600 bg-ink-900/90 py-1.5 pl-1.5 pr-3 text-left transition-colors hover:border-accent/50 hover:bg-ink-800"
            onClick={() => setSettingsOpen(true, 'profile')}
            title="Personalizar avatar, bio, status e atividade"
          >
            <Avatar
              username={name || settings.app.username || 'Only'}
              avatar={settings.profile.avatar}
              accentColor={settings.profile.accentColor}
              status={settings.profile.status}
              showStatus
              size="sm"
            />
            <span className="min-w-0">
              <span className="block truncate text-xs font-semibold text-slate-100">
                {name.trim() || settings.app.username || 'Seu perfil'}
              </span>
              {localActivity.primary && settings.profile.status !== 'invisible' ? (
                <span className="flex items-center gap-1 truncate text-[11px] text-accent">
                  <ActivityIcon kind={localActivity.primary.kind} size={11} className="shrink-0" />
                  <span className="truncate">{formatActivityLine(localActivity.primary)}</span>
                </span>
              ) : (
                <span className="block truncate text-[11px] text-slate-400">
                  {settings.profile.customStatus || 'Editar perfil'}
                </span>
              )}
            </span>
          </button>
          <button className="btn-ghost gap-2 px-3 text-xs" onClick={() => setSettingsOpen(true, 'audio')}>
            <Icon.settings size={15} />
            Configurações
          </button>
        </div>

        <main className="grid flex-1 content-center gap-4 py-4 md:grid-cols-2 lg:gap-6 lg:pb-10 [@media(max-height:670px)]:py-3">
          <div className="flex min-w-0 flex-col gap-3">
            <header className="home-hero relative isolate flex min-h-[16rem] flex-1 flex-col justify-center overflow-hidden rounded-3xl border border-ink-600 px-7 py-6 lg:px-9">
              <div className="home-orbits" aria-hidden="true" />
              <div className="relative">
                <div className="mb-5 flex items-center gap-3 text-base font-semibold text-white">
                  <span className="brand-mark h-10 w-10 rounded-xl"><Logo size={27} /></span>
                  {APP_NAME}
                </div>
                <h1 className="max-w-[13ch] text-[clamp(2.2rem,4.2vw,3.6rem)] font-semibold leading-[1.04] tracking-[-.045em] text-white">
                  Voz, chat e tela em um só lugar.
                </h1>
                <p className="mt-5 flex items-center gap-2 text-sm text-slate-300">
                  <Icon.shield size={16} className="shrink-0 text-accent" />
                  Voz e tela protegidas pelo WebRTC
                </p>
              </div>
            </header>
            <ResumeCard busy={busy} onReconnect={reconnect} />
          </div>

          <section aria-labelledby="connect-title" className="home-form rounded-3xl border border-ink-600 bg-ink-800 p-5 lg:p-7 [@media(max-height:670px)]:p-4">
            <h2 id="connect-title" className="text-[1.65rem] font-semibold leading-tight tracking-tight text-white">
              Acesse um servidor
            </h2>
            <div className="mb-4 mt-4 flex gap-1 rounded-xl border border-ink-700 bg-ink-950 p-1 [@media(max-height:670px)]:my-3" aria-label="Ações do servidor" role="group">
              <Tab active={mode === 'create'} onClick={() => setMode('create')}>
                <Icon.plus size={16} />
                Criar servidor
              </Tab>
              <Tab active={mode === 'join'} onClick={() => setMode('join')}>
                <Icon.enter size={16} />
                Entrar
              </Tab>
            </div>
            {lastError && (
              <p role="alert" className="mb-4 rounded-lg border border-red-800/60 bg-red-950/50 px-3 py-2 text-sm text-red-200">
                {lastError}
              </p>
            )}
            <label htmlFor="only-username" className="mb-2 block text-sm font-medium text-slate-200">
              Seu nome
            </label>
            <input
              className="field mb-4"
              id="only-username"
              value={name}
              maxLength={MAX_USERNAME_LENGTH}
              placeholder="como os outros vão te ver"
              onChange={(event) => setName(event.target.value)}
            />

            {mode === 'create' ? (
              <div key="create" className="flex flex-col gap-3">
                <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-ink-600 bg-ink-900 p-3 transition-colors hover:border-accent/50 has-[:checked]:border-accent/60 has-[:checked]:bg-accent-soft">
                  <span className="surface-icon h-9 w-9"><Icon.globe size={17} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-slate-100">Usar {DOMAIN_RELAY_HOST}</span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-slate-400">
                      Convite pela internet sem configurar o roteador.
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-accent"
                    checked={useDomain}
                    onChange={(event) => setUseDomain(event.target.checked)}
                  />
                </label>

                {conversations.length > 0 && (
                  <div>
                    <p className="mb-1.5 text-xs font-medium text-slate-300">
                      Continuar conversa
                    </p>
                    <Dropdown
                      className="w-full"
                      value={conversationId}
                      onChange={setConversationId}
                      options={[
                        { value: '', label: 'Nova conversa', hint: 'começa do zero' },
                        ...conversations.map((conversation) => ({
                          value: conversation.id,
                          label: conversation.name,
                          hint: `${conversation.messageCount} mensagens`,
                        })),
                      ]}
                    />
                  </div>
                )}

                <Advanced open={advanced} onToggle={() => setAdvanced((current) => !current)}>
                  <label htmlFor="only-port" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Porta
                  </label>
                  <input
                    id="only-port"
                    className="field"
                    value={port}
                    inputMode="numeric"
                    onChange={(event) =>
                      setPort(event.target.value.replace(/[^0-9]/g, '').slice(0, 5))
                    }
                  />
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    Só mexa aqui se a {DEFAULT_PORT} já estiver ocupada por outro programa.
                    {useDomain
                      ? ' O convite do domínio funciona pela porta HTTPS padrão.'
                      : ' O app tenta abrir esta porta no roteador.'}
                  </p>
                </Advanced>

                <button className="btn-primary min-h-11 w-full" disabled={!canCreate} onClick={createServer}>
                  <Icon.plus size={17} />
                  {busy ? 'Abrindo…' : 'Criar servidor'}
                </button>
                <p className="text-center text-xs leading-relaxed text-slate-400">
                  Mantenha o Only aberto ou na bandeja enquanto hospeda.
                </p>
              </div>
            ) : (
              <div key="join" className="flex flex-col gap-4">
                <div>
                  <label htmlFor="only-invite" className="mb-2 block text-sm font-medium text-slate-200">
                    Link ou código
                  </label>
                  <div className="flex gap-2">
                    <input
                      className="field flex-1 font-mono text-xs"
                      id="only-invite"
                      value={invite}
                      placeholder="Cole o convite que você recebeu"
                      onChange={(event) => setInvite(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && canJoin) void joinServer();
                      }}
                    />
                    <button
                      className="btn-ghost px-3"
                      title="Colar da área de transferência"
                      onClick={async () => setInvite((await navigator.clipboard.readText()).trim())}
                    >
                      <Icon.copy size={15} />
                    </button>
                  </div>
                </div>

                {recent.length > 0 && (
                  <div>
                    <p className="mb-1.5 text-[11px] uppercase tracking-wider text-slate-500">
                      Voltar para
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {recent.map((server) => (
                        <button
                          key={server.invite}
                          className="group flex items-center gap-2 rounded-lg bg-ink-800 px-3 py-1.5 text-xs text-slate-300 ring-1 ring-ink-600 transition-all hover:bg-ink-700 hover:ring-accent"
                          disabled={!named || busy}
                          onClick={() => void joinServer(server.invite)}
                          title="Entrar de novo neste servidor"
                        >
                          <Icon.globe size={13} className="text-slate-500 group-hover:text-accent" />
                          <span className="font-mono">{server.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <button
                  className="btn-primary min-h-11 w-full"
                  disabled={!canJoin}
                  onClick={() => void joinServer()}
                >
                  <Icon.enter size={17} />
                  {busy ? 'Conectando…' : 'Entrar no servidor'}
                </button>
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
function Tab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick(): void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
        active ? 'bg-ink-700 font-semibold text-white ring-1 ring-inset ring-ink-600' : 'text-slate-400 hover:bg-ink-800 hover:text-slate-200'
      }`}
    >
      {children}
    </button>
  );
}

/**
 * Guarda o que quase ninguém precisa mexer. A porta é o exemplo perfeito:
 * obrigatória para o app funcionar, irrelevante para quem só quer conversar.
 */
function Advanced({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle(): void;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg bg-ink-950/40 ring-1 ring-ink-700/70">
      <button
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-xs text-slate-400 transition-colors hover:text-slate-200"
      >
        <Icon.chevron
          size={13}
          className={`transition-transform duration-200 ${open ? 'rotate-0' : '-rotate-90'}`}
        />
        Opções avançadas
      </button>
      {open && <div className="animate-slide-down px-3 pb-3">{children}</div>}
    </div>
  );
}
