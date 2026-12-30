import { useEffect, useState } from 'react';
import { useSettings, type SettingsTab } from '../state/settings';
import { Row, Section, Select, ShortcutInput, Slider, Toggle } from '../components/controls';
import { MicrophonePreview } from '../components/MicrophonePreview';
import { IceServerEditor } from '../components/IceServerEditor';
import { ProfileSettingsTab } from '../components/ProfileSettingsTab';
import { MAX_USERNAME_LENGTH } from '@shared/constants';
import type { ConversationSummary, UpdateStatus } from '@shared/ipc';
import { Icon } from '../components/Icons';
import { RetentionPicker } from '../components/RetentionPicker';
import { NOISE_PROFILES } from '../webrtc/noiseSuppression';
import { sharePresets } from '../webrtc/quality';
import type { NoiseSuppressionLevel } from '@shared/settings';

/**
 * O que cada degrau faz, em uma linha. Supressão é o ajuste que mais gera
 * "minha voz ficou estranha", e a saída quase sempre é descer um nível — dizer
 * isso na própria dica evita a viagem até o suporte.
 */
const NOISE_LEVEL_HINTS: Record<NoiseSuppressionLevel, string> = {
  off: 'Nada é filtrado. Só para microfone com tratamento próprio',
  light: `${NOISE_PROFILES.light.description} Use se a sua voz sumir nos outros níveis`,
  medium: `${NOISE_PROFILES.medium.description} É o equilíbrio para a maioria`,
  max: `${NOISE_PROFILES.max.description} Desça um nível se comer o começo das frases`,
};

function describeUpdate(status: UpdateStatus): string {
  switch (status.state) {
    case 'store': return 'A Microsoft Store instala as atualizações do Only.';
    case 'idle': return 'Você já está na versão mais recente.';
    case 'checking': return 'Procurando uma nova versão.';
    case 'downloading': return `Baixando a versão ${status.version ?? ''} (${status.percent}%).`;
    case 'available': return `Versão ${status.version} disponível para download.`;
    case 'ready': return `Versão ${status.version ?? ''} pronta para instalar.`;
    case 'unavailable': return status.detail || 'Não foi possível verificar se há atualizações.';
  }
}

const TABS: { id: SettingsTab; label: string; icon: typeof Icon.mic }[] = [
  { id: 'profile', label: 'Perfil', icon: Icon.user },
  { id: 'audio', label: 'Voz e áudio', icon: Icon.mic },
  { id: 'chat', label: 'Chat e histórico', icon: Icon.chat },
  { id: 'shortcuts', label: 'Atalhos', icon: Icon.enter },
  { id: 'screen', label: 'Tela', icon: Icon.screen },
  { id: 'people', label: 'Pessoas', icon: Icon.users },
  { id: 'network', label: 'Rede', icon: Icon.globe },
  { id: 'app', label: 'Aplicativo', icon: Icon.settings },
];

export default function SettingsScreen({ update, onClose }: { update: UpdateStatus; onClose(): void }) {
  const tab = useSettings((s) => s.activeTab);
  const setTab = useSettings((s) => s.setActiveTab);
  const [checkedUpdates, setCheckedUpdates] = useState(false);
  const [updateActionFailed, setUpdateActionFailed] = useState(false);
  const settings = useSettings((s) => s.settings);
  const save = useSettings((s) => s.save);
  const reset = useSettings((s) => s.reset);
  const setPeer = useSettings((s) => s.setPeer);
  const currentTab = TABS.find((item) => item.id === tab) ?? TABS[0];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="absolute inset-0 z-30 flex bg-ink-950">
      <nav aria-label="Configurações" className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto border-r border-ink-700 bg-ink-900 p-3 lg:w-60 lg:p-4">
        <div className="mb-3 flex items-center gap-2.5 px-2 pt-2">
          <span className="surface-icon h-8 w-8"><Icon.settings size={16} /></span>
          <h2 className="text-sm font-semibold text-slate-100">Configurações</h2>
        </div>
        {TABS.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            aria-current={tab === item.id ? 'page' : undefined}
            className={`flex items-center gap-3 rounded-[.625rem] px-3 py-2.5 text-left text-sm transition-colors ${
              tab === item.id
                ? 'bg-accent-soft font-semibold text-accent ring-1 ring-inset ring-accent/25'
                : 'text-slate-300 hover:bg-ink-800 hover:text-white'
            }`}
          >
            <item.icon size={16} />
            {item.label}
          </button>
        ))}
        <button
          className="mt-auto rounded-lg px-3 py-2.5 text-left text-xs font-medium text-slate-400 transition-colors hover:bg-red-950 hover:text-red-200"
          onClick={() => {
            if (confirm('Voltar tudo ao padrão de fábrica?')) void reset();
          }}
        >
          Restaurar padrões
        </button>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-b border-ink-700 bg-ink-950 px-6 py-4 lg:px-8">
          <div className="mx-auto flex max-w-3xl items-center gap-3">
            <span className="surface-icon h-10 w-10"><currentTab.icon size={20} /></span>
            <h1 className="text-2xl font-semibold tracking-tight text-white">{currentTab.label}</h1>
            <button className="btn-ghost ml-auto gap-2.5" onClick={onClose}>
              Fechar <kbd className="rounded bg-ink-950 px-1.5 py-0.5 font-sans text-[11px] text-slate-400">Esc</kbd>
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 lg:px-8">
          <div className="mx-auto flex max-w-3xl flex-col gap-4">
            {tab === 'profile' && <ProfileSettingsTab />}
            {tab === 'audio' && <AudioTab />}
            {tab === 'chat' && <ChatTab />}
            {tab === 'shortcuts' && <ShortcutsTab />}
            {tab === 'screen' && <ScreenTab />}
            {tab === 'people' && <PeopleTab />}
            {tab === 'network' && <NetworkTab />}
            {tab === 'app' && renderAppTab()}
          </div>
        </div>
      </div>
    </div>
  );

  function AudioTab() {
    const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
    const { audio } = settings;

    useEffect(() => {
      // A lista só vem com rótulo depois de o usuário liberar o microfone.
      void navigator.mediaDevices
        .getUserMedia({ audio: true })
        .then((stream) => stream.getTracks().forEach((track) => track.stop()))
        .catch(() => undefined)
        .then(() => navigator.mediaDevices.enumerateDevices())
        .then(setDevices)
        .catch(() => undefined);
    }, []);

    const inputs = devices.filter((device) => device.kind === 'audioinput');
    const outputs = devices.filter((device) => device.kind === 'audiooutput');

    return (
      <>
        <Section title="Dispositivos">
          <Row label="Microfone" hint="O ganho e a supressão de ruído são lembrados para o microfone selecionado.">
            <Select
              value={audio.inputDeviceId}
              onChange={(inputDeviceId) => void save({ audio: { inputDeviceId } })}
              options={[
                { value: '', label: 'Padrão do sistema' },
                ...inputs.map((device) => ({
                  value: device.deviceId,
                  label: device.label || 'Microfone',
                })),
              ]}
            />
          </Row>
          <Row label="Saída de som" hint="Onde você ouve os outros">
            <Select
              value={audio.outputDeviceId}
              onChange={(outputDeviceId) => void save({ audio: { outputDeviceId } })}
              options={[
                { value: '', label: 'Padrão do sistema' },
                ...outputs.map((device) => ({
                  value: device.deviceId,
                  label: device.label || 'Saída',
                })),
              ]}
            />
          </Row>
        </Section>

        <MicrophonePreview settings={audio} />

        <Section title="Volumes">
          <Row label="Volume do microfone" hint="Quanto os outros te ouvem">
            <Slider
              value={audio.inputVolume}
              max={200}
              suffix="%"
              onChange={(inputVolume) => void save({ audio: { inputVolume } })}
            />
          </Row>
          <Row label="Volume geral" hint="Quanto você ouve todo mundo">
            <Slider
              value={audio.outputVolume}
              max={200}
              suffix="%"
              onChange={(outputVolume) => void save({ audio: { outputVolume } })}
            />
          </Row>
        </Section>

        <Section
          title="Modo de transmissão"
          hint="Voz aberta manda áudio o tempo todo; push-to-talk só enquanto a tecla estiver pressionada."
        >
          <Row label="Modo">
            <Select
              value={audio.voiceMode}
              onChange={(voiceMode) => void save({ audio: { voiceMode } })}
              options={[
                { value: 'open', label: 'Voz sempre aberta' },
                { value: 'ptt', label: 'Push-to-talk' },
              ]}
            />
          </Row>
          {audio.voiceMode === 'ptt' && (
            <Row
              label="Atraso ao soltar"
              hint="Mantém o microfone aberto por um instante para não cortar o fim da frase"
            >
              <Slider
                value={audio.pttReleaseDelay}
                min={150}
                max={1000}
                step={50}
                suffix="ms"
                onChange={(pttReleaseDelay) => void save({ audio: { pttReleaseDelay } })}
              />
            </Row>
          )}
          <Row
            label="Sensibilidade do indicador de fala"
            hint="Mais alto exige voz mais forte para acender o anel verde"
          >
            <Slider
              value={audio.speakingSensitivity}
              max={50}
              onChange={(speakingSensitivity) => void save({ audio: { speakingSensitivity } })}
            />
          </Row>
        </Section>

        <Section
          title="Processamento"
          hint="Desligue se usar microfone profissional com tratamento próprio."
        >
          <Row label="Cancelamento de eco" hint="Evita microfonia quando você usa caixa de som">
            <Toggle
              value={audio.echoCancellation}
              onChange={(echoCancellation) => void save({ audio: { echoCancellation } })}
            />
          </Row>
          <Row
            label="Supressão de ruído"
            hint={
              NOISE_LEVEL_HINTS[audio.noiseSuppressionLevel] ??
              'Corta ventilador, teclado, ar-condicionado'
            }
          >
            <Select
              value={audio.noiseSuppressionLevel}
              onChange={(noiseSuppressionLevel) =>
                void save({ audio: { noiseSuppressionLevel } })
              }
              options={[
                { value: 'off', label: 'Desligada' },
                { value: 'light', label: 'Leve' },
                { value: 'medium', label: 'Média' },
                { value: 'max', label: 'Máxima' },
              ]}
            />
          </Row>
          <Row label="Ganho automático" hint="Nivela o volume da sua voz sozinho">
            <Toggle
              value={audio.autoGainControl}
              onChange={(autoGainControl) => void save({ audio: { autoGainControl } })}
            />
          </Row>
        </Section>
      </>
    );
  }

  function ChatTab() {
    const { chat } = settings;
    const [conversations, setConversations] = useState<ConversationSummary[]>([]);

    const refresh = () =>
      void window.only.listConversations().then(setConversations).catch(() => undefined);
    useEffect(refresh, []);

    return (
      <>
        <Section
          title="Histórico"
          hint="Só quem abre o servidor guarda a conversa — os outros recebem as mensagens recentes ao entrar."
        >
          <Row
            label="Salvar a conversa"
            hint="Desligado, a sala funciona igual: só não fica registro novo em disco"
          >
            <Toggle
              value={chat.saveHistory}
              onChange={(saveHistory) => void save({ chat: { saveHistory } })}
            />
          </Row>
          <Row
            label="Apagar mensagens antigas"
            hint="Contado a partir da data de cada mensagem"
          >
            <RetentionPicker
              value={chat.retentionDays}
              onChange={(retentionDays) => void save({ chat: { retentionDays } })}
            />
          </Row>
          <Row
            label="Apagar conversas paradas"
            hint="A conversa inteira some, com imagens e tudo. A que estiver em uso nunca é apagada."
          >
            <RetentionPicker
              value={chat.conversationRetentionDays}
              neverLabel="Guardar para sempre"
              onChange={(conversationRetentionDays) =>
                void save({ chat: { conversationRetentionDays } })
              }
            />
          </Row>
          <Row label="Mensagens enviadas a quem entra">
            <Slider
              value={chat.historyOnJoin}
              min={0}
              max={500}
              step={25}
              onChange={(historyOnJoin) => void save({ chat: { historyOnJoin } })}
            />
          </Row>
        </Section>

        <Section title="Imagens">
          <Row label="Tamanho máximo por imagem" hint="Acima disso a compressão aperta mais">
            <Slider
              value={chat.maxImageMb}
              min={1}
              max={8}
              suffix=" MB"
              onChange={(maxImageMb) => void save({ chat: { maxImageMb } })}
            />
          </Row>
          <Row label="Qualidade da compressão">
            <Slider
              value={chat.imageQuality}
              min={30}
              max={100}
              onChange={(imageQuality) => void save({ chat: { imageQuality } })}
            />
          </Row>
        </Section>

        <Section title="Conversas salvas" hint="Guardadas no seu PC, em %APPDATA%\Only\conversations.">
          {conversations.length === 0 && (
            <p className="text-sm text-slate-500">Nenhuma conversa salva ainda.</p>
          )}
          {conversations.map((conversation) => (
            <div
              key={conversation.id}
              className="flex items-center gap-3 rounded-md bg-ink-800 p-3"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-slate-200">{conversation.name}</p>
                <p className="text-xs text-slate-500">
                  {conversation.messageCount} mensagens
                  {conversation.attachmentBytes > 0 &&
                    ` · ${(conversation.attachmentBytes / (1024 * 1024)).toFixed(1)} MB em imagens`}
                </p>
              </div>
              <button
                className="text-xs text-slate-500 hover:text-amber-300"
                onClick={() => {
                  if (confirm(`Apagar as mensagens de "${conversation.name}"?`)) {
                    void window.only.clearConversation(conversation.id).then(refresh);
                  }
                }}
              >
                limpar
              </button>
              <button
                className="text-xs text-slate-500 hover:text-red-300"
                onClick={() => {
                  if (confirm(`Excluir a conversa "${conversation.name}" de vez?`)) {
                    void window.only.deleteConversation(conversation.id).then(refresh);
                  }
                }}
              >
                excluir
              </button>
            </div>
          ))}
        </Section>
      </>
    );
  }

  function ShortcutsTab() {
    const { shortcuts } = settings;
    return (
      <>
        <Section
          title="Atalhos globais"
          hint="Funcionam mesmo com o Only atrás de um jogo ou de outra janela."
        >
          <Row label="Ativar atalhos globais">
            <Toggle
              value={shortcuts.global}
              onChange={(global) => void save({ shortcuts: { global } })}
            />
          </Row>
          <Row label="Mutar / desmutar microfone">
            <ShortcutInput
              value={shortcuts.toggleMute}
              onChange={(toggleMute) => void save({ shortcuts: { toggleMute } })}
            />
          </Row>
          <Row label="Ensurdecer" hint="Para de ouvir todo mundo e cala seu microfone junto">
            <ShortcutInput
              value={shortcuts.toggleDeafen}
              onChange={(toggleDeafen) => void save({ shortcuts: { toggleDeafen } })}
            />
          </Row>
          <Row
            label="Push-to-talk"
            hint={
              settings.audio.voiceMode === 'ptt'
                ? 'Segure para falar'
                : 'Só tem efeito no modo push-to-talk'
            }
          >
            <ShortcutInput
              value={shortcuts.pushToTalk}
              onChange={(pushToTalk) => void save({ shortcuts: { pushToTalk } })}
            />
          </Row>
        </Section>
        <p className="text-xs text-slate-500">
          Combinações já usadas por outro programa são recusadas na hora da gravação — se
          aparecer aviso, escolha outra.
        </p>
      </>
    );
  }

  function ScreenTab() {
    const { screen } = settings;
    return (
      <Section title="Compartilhamento de tela">
        <Row label="Modo padrão" hint="Já vem selecionado quando você abre o seletor de tela">
          <Select
            value={screen.defaultPreset}
            onChange={(defaultPreset) => void save({ screen: { defaultPreset } })}
            options={Object.values(sharePresets(settings.app.performanceMode)).map(({ id, label }) => ({
              value: id, label,
            }))}
          />
        </Row>
        <Row label="Teto de banda por tela" hint="Vale nos dois modos. Aumente se a imagem perder detalhes e houver upload disponível.">
          <Slider
            value={screen.maxBitrateMbps}
            min={1}
            max={32}
            suffix=" Mbps"
            onChange={(maxBitrateMbps) => void save({ screen: { maxBitrateMbps } })}
          />
        </Row>
        <Row label="Baixar o som da tela durante a fala" hint="Escolha quanto reduzir o som compartilhado enquanto alguém fala.">
          <Slider value={screen.speechDuckingPercent} min={0} max={100} suffix="%"
            onChange={speechDuckingPercent => void save({ screen: { speechDuckingPercent } })} />
        </Row>
        <Row label="Mostrar o cursor do mouse">
          <Toggle
            value={screen.showCursor}
            onChange={(showCursor) => void save({ screen: { showCursor } })}
          />
        </Row>
        <Row
          label="Pausar as telas com a janela minimizada"
          hint="Para de decodificar o que ninguém está vendo. É a maior economia de CPU do app"
        >
          <Toggle
            value={screen.pauseVideoWhenHidden}
            onChange={(pauseVideoWhenHidden) => void save({ screen: { pauseVideoWhenHidden } })}
          />
        </Row>
        <Row
          label="Reduzir a minha transmissão em segundo plano"
          hint="Devolve CPU para o jogo, ao custo de piorar a sua tela para quem assiste"
        >
          <Toggle
            value={screen.throttleWhenHidden}
            onChange={(throttleWhenHidden) => void save({ screen: { throttleWhenHidden } })}
          />
        </Row>
      </Section>
    );
  }

  function PeopleTab() {
    const names = Object.keys(settings.peers).sort((a, b) => a.localeCompare(b));
    const { security } = settings;

    const peerAdjustments =
      names.length === 0 ? (
        <p className="text-sm text-slate-500">
          Ninguém ajustado ainda. Dentro de um servidor, clique numa pessoa na lista para
          silenciá-la ou mudar o volume dela — só para você. Os ajustes aparecem aqui.
        </p>
      ) : (
      <Section
        title="Ajustes por pessoa"
        hint="Valem só para você. A pessoa não é avisada e continua sendo ouvida pelos outros."
      >
        {names.map((name) => {
          const peer = settings.peers[name];
          return (
            <div key={name} className="flex flex-col gap-2 rounded-md bg-ink-800 p-3">
              <div className="flex items-center gap-3">
                <span className="flex-1 truncate text-sm text-slate-200">{name}</span>
                <button
                  className="text-xs text-slate-500 hover:text-red-300"
                  onClick={() => {
                    const peers = { ...settings.peers };
                    delete peers[name];
                    void save({ peers });
                  }}
                >
                  esquecer
                </button>
              </div>
              <Row label="Silenciada">
                <Toggle value={peer.muted} onChange={(muted) => void setPeer(name, { muted })} />
              </Row>
              <Row label="Volume">
                <Slider
                  value={peer.volume}
                  max={200}
                  suffix="%"
                  onChange={(volume) => void setPeer(name, { volume })}
                />
              </Row>
            </div>
          );
        })}
      </Section>
      );

    return (
      <>
        <Section
          title="Entrada no servidor"
          hint="Vale quando você é o host. Mudar no meio da conversa só afeta quem chegar depois."
        >
          <Row
            label="Aprovar cada pessoa na mão"
            hint="Desligado, quem tem o convite entra direto. Ligado, você vê o pedido e decide."
          >
            <Toggle
              value={security.approval === 'manual'}
              onChange={(manual) =>
                void save({ security: { approval: manual ? 'manual' : 'auto' } })
              }
            />
          </Row>
          <Row
            label="Cada um fala direto com todos (malha)"
            hint="Tira o gargalo de upload do host, que hoje repassa o áudio de todo mundo. Em troca, cada máquina abre mais conexões — bom até umas 5 pessoas."
          >
            <Toggle
              value={settings.network.mesh}
              onChange={(mesh) => void save({ network: { mesh } })}
            />
          </Row>
        </Section>
        {peerAdjustments}
      </>
    );
  }

  function NetworkTab() {
    const { network } = settings;
    return (
      <Section title="Rede">
        <Row label="Porta padrão" hint="Usada ao criar um servidor">
          <input
            className="field w-32"
            value={String(network.defaultPort)}
            inputMode="numeric"
            onChange={(event) => {
              const defaultPort = Number(event.target.value.replace(/[^0-9]/g, '').slice(0, 5));
              if (defaultPort > 0) void save({ network: { defaultPort } });
            }}
          />
        </Row>
        <Row
          label="Abrir a porta automaticamente (UPnP)"
          hint="Desligue se preferir liberar a porta na mão no roteador"
        >
          <Toggle
            value={network.useUpnp}
            onChange={(useUpnp) => void save({ network: { useUpnp } })}
          />
        </Row>
        <Row
          label="Ponte de internet quando a porta não abre"
          hint="Se o roteador não liberar a porta (ou a operadora usar CGNAT), o convite passa a entrar por uma ponte da Cloudflare. Baixa ~35 MB na primeira vez. Voz e tela continuam diretas."
        >
          <Toggle
            value={network.useTunnel}
            onChange={(useTunnel) => void save({ network: { useTunnel } })}
          />
        </Row>
        <Row
          label="Usar STUN público"
          hint="Necessário para voz e tela pela internet. Desligado, só funciona na rede local — e nenhum servidor de terceiro é contatado."
        >
          <Toggle
            value={network.useStun}
            onChange={(useStun) => void save({ network: { useStun } })}
          />
        </Row>
        <Row
          label="Passar toda a mídia pelo TURN"
          hint="Esconde os IPs e prova que o seu TURN funciona, mas gasta a banda do servidor. Sem TURN configurado, não conecta."
        >
          <Toggle
            value={network.forceRelay}
            onChange={(forceRelay) => void save({ network: { forceRelay } })}
          />
        </Row>
        <IceServerEditor
          servers={network.iceServers}
          onChange={(iceServers) => void save({ network: { iceServers } })}
        />
      </Section>
    );
  }

  function renderAppTab() {
    const { app, notifications } = settings;
    const updateReady = update.state === 'ready' || update.state === 'available';
    const updateBusy = update.state === 'checking' || update.state === 'downloading';

    function runUpdateAction() {
      setCheckedUpdates(true);
      setUpdateActionFailed(false);
      const action = updateReady ? window.only.installUpdate() : window.only.checkUpdate();
      void action.catch(() => setUpdateActionFailed(true));
    }

    return (
      <>
        <Section title="Identidade">
          <Row label="Seu nome" hint="Vem preenchido ao criar ou entrar num servidor">
            <input
              className="field w-64"
              value={app.username}
              maxLength={MAX_USERNAME_LENGTH}
              placeholder="como os outros vão te ver"
              onChange={(event) => void save({ app: { username: event.target.value } })}
            />
          </Row>
        </Section>

        <Section title="Áudio e vídeo">
          <Row
            label="Modo desempenho"
            hint="Economiza recursos durante as chamadas. Desative para enviar voz com mais banda, compartilhar em maior resolução e suavizar a reprodução das telas recebidas."
          >
            <Toggle
              ariaLabel="Modo desempenho"
              value={app.performanceMode}
              onChange={(performanceMode) => void save({ app: { performanceMode } })}
            />
          </Row>
        </Section>

        <Section title="Clipes">
          <Row label="Gravação temporária" hint="Guarda em memória a voz da sala e as transmissões com vídeo ativo. Só grava no disco quando você salva um clipe.">
            <select className="field" aria-label="Duração do buffer de clipes" value={app.clipBufferSeconds}
              onChange={event => void save({ app: { clipBufferSeconds: Number(event.target.value) as 0 | 30 | 60 } })}>
              <option value={0}>Desativada</option>
              <option value={30}>30 segundos</option>
              <option value={60}>60 segundos</option>
            </select>
          </Row>
        </Section>

        <Section title="Janela">
          <Row
            label="Fechar manda para a bandeja"
            hint="Importante para quem hospeda: fechar a janela derrubaria a conversa de todo mundo"
          >
            <Toggle
              value={app.minimizeToTray}
              onChange={(minimizeToTray) => void save({ app: { minimizeToTray } })}
            />
          </Row>
          <Row label="Abrir junto com o Windows">
            <Toggle
              value={app.startWithWindows}
              onChange={(startWithWindows) => void save({ app: { startWithWindows } })}
            />
          </Row>
        </Section>

        <Section title="Atualizações">
          {update.state === 'store' ? (
            <p className="text-sm text-slate-300">{describeUpdate(update)}</p>
          ) : (
            <>
              <Row label="Verificar automaticamente" hint="Ao abrir e a cada 15 minutos, inclusive na bandeja.">
                <Toggle
                  ariaLabel="Verificar atualizações automaticamente"
                  value={app.checkUpdates}
                  onChange={(checkUpdates) => void save({ app: { checkUpdates } })}
                />
              </Row>
              <Row label="Versão do Only">
                <button className="btn-ghost px-3 py-1.5 text-xs" disabled={updateBusy} onClick={runUpdateAction}>
                  {update.state === 'ready' ? 'Reiniciar e atualizar'
                    : update.state === 'available' ? 'Baixar versão'
                      : update.state === 'checking' ? 'Verificando…'
                        : update.state === 'downloading' ? 'Baixando…' : 'Verificar agora'}
                </button>
              </Row>
              {(checkedUpdates || updateReady) && (
                <p role="status" className="break-words text-xs text-slate-400">
                  {updateActionFailed ? 'Não foi possível abrir a atualização.' : describeUpdate(update)}
                </p>
              )}
            </>
          )}
        </Section>

        <Section title="Avisos sonoros">
          <Row label="Alguém entrou">
            <Toggle
              value={notifications.soundOnJoin}
              onChange={(soundOnJoin) => void save({ notifications: { soundOnJoin } })}
            />
          </Row>
          <Row label="Alguém saiu">
            <Toggle
              value={notifications.soundOnLeave}
              onChange={(soundOnLeave) => void save({ notifications: { soundOnLeave } })}
            />
          </Row>
          <Row label="Mensagem no chat">
            <Toggle
              value={notifications.soundOnMessage}
              onChange={(soundOnMessage) => void save({ notifications: { soundOnMessage } })}
            />
          </Row>
          <Row label="Volume dos avisos">
            <Slider
              value={notifications.volume}
              onChange={(volume) => void save({ notifications: { volume } })}
            />
          </Row>
        </Section>

        <Section title="Microfone mutado">
          <Row
            label="Avisar se eu falar mutado"
            hint="Som e aviso no Only. Em segundo plano, aparece uma notificação do Windows."
          >
            <Toggle
              ariaLabel="Avisar se eu falar mutado"
              value={notifications.mutedSpeechReminder}
              onChange={(mutedSpeechReminder) => void save({ notifications: { mutedSpeechReminder } })}
            />
          </Row>
          {notifications.mutedSpeechReminder && (
            <Row label="Intervalo mínimo entre avisos">
              <Slider
                ariaLabel="Intervalo mínimo entre avisos"
                value={notifications.mutedSpeechIntervalSeconds}
                min={15}
                max={120}
                step={15}
                suffix=" s"
                onChange={(mutedSpeechIntervalSeconds) => void save({ notifications: { mutedSpeechIntervalSeconds } })}
              />
            </Row>
          )}
        </Section>

        <Section title="Avisos do sistema">
          <Row
            label="Notificar mensagem no chat"
            hint="O aviso do Windows, que aparece mesmo com o Only na bandeja"
          >
            <Toggle
              value={notifications.desktopOnMessage}
              onChange={(desktopOnMessage) => void save({ notifications: { desktopOnMessage } })}
            />
          </Row>
          <Row
            label="Só com a janela em segundo plano"
            hint="Desligado, avisa também enquanto você está olhando a conversa"
          >
            <Toggle
              value={notifications.onlyWhenUnfocused}
              onChange={(onlyWhenUnfocused) => void save({ notifications: { onlyWhenUnfocused } })}
            />
          </Row>
          <Row
            label="Mostrar o texto no aviso"
            hint="Desligado, aparece só quem mandou. Mensagem cifrada nunca vaza aqui"
          >
            <Toggle
              value={notifications.showPreview}
              onChange={(showPreview) => void save({ notifications: { showPreview } })}
            />
          </Row>
        </Section>
      </>
    );
  }
}
