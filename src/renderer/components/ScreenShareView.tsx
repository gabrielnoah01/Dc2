import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ScreenPointers, PointerState } from '../webrtc/screenPointers';
import { useVideoViewport } from './useVideoViewport';
import type { ScreenStats } from '../webrtc/netHealth';
import { Icon } from './Icons';
import { useSettings } from '../state/settings';
import { ClipButton } from './ClipButton';
import { useWindowActivity } from '../state/windowActivity';

function closeFloatingWindow(win: Window): void {
  if (window.only.closeFloatingScreen) {
    void window.only.closeFloatingScreen().catch(() => win.close());
  } else {
    win.close();
  }
}

export interface ScreenTile {
  ownerId: string;
  label: string;
  stream: MediaStream | null;
  isLocal: boolean;
}

interface Props {
  tiles: ScreenTile[];
  stats: Record<string, ScreenStats>;
  onUnwatched(ids: string[], audioOnly: string[]): void;
  deafened: boolean;
  outputId: string | null;
  speaking: boolean;
  pointers: ScreenPointers;
  onPoint(owner: string, x: number, y: number): void;
  onFloat(active: boolean): void;
}

/**
 * Mostra todas as telas em andamento.
 *
 * Três modos, na ordem em que a pessoa costuma querer: grade quando há várias,
 * destaque ao clicar numa, e tela cheia para assistir de verdade. Acompanhar
 * duas telas pequenas lado a lado não funciona — por isso o destaque existe.
 *
 * Toda tela também pode ser fechada individualmente. Não é só arrumação de
 * espaço: uma tela fechada não é decodificada nem pintada, e receber 1080p60 é
 * o trabalho mais caro que o app faz. Quem entrou pela conversa e não quer
 * assistir a ninguém pode zerar esse custo sem sair da sala.
 */
export const ScreenShareView = memo(function ScreenShareView({ tiles, stats, onUnwatched, deafened, outputId, speaking, pointers, onPoint, onFloat }: Props) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  /** Telas que a pessoa fechou de propósito. */
  const [closedIds, setClosedIds] = useState<string[]>([]);
  const [audioOnly, setAudioOnly] = useState<string[]>([]);
  const containerRef = useRef<HTMLElement | null>(null);

  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const duck = useSettings(s => s.settings.screen.speechDuckingPercent);
  const [floating, setFloating] = useState<{ owner: string; win: Window } | null>(null);
  const [onTop, setOnTop] = useState(true);
  const [floatError, setFloatError] = useState('');
  const popup = useRef<Window | null>(null);
  useEffect(() => {
    const nativeClosed = () => { popup.current = null; setFloating(null); };
    window.addEventListener('only-float-closed', nativeClosed);
    return () => {
      window.removeEventListener('only-float-closed', nativeClosed);
      if (popup.current) closeFloatingWindow(popup.current);
    };
  }, []);
  useEffect(() => { onFloat(!!floating); return () => onFloat(false); }, [floating, onFloat]);
  function detach(tile: ScreenTile) {
    const win = window.open('about:blank', 'only-screen-view', 'width=720,height=440');
    if (!win) { setFloatError('Não foi possível abrir a janela flutuante.'); return; }
    try {
      if (popup.current !== win) {
        win.document.title = tile.label;
        for (const style of document.querySelectorAll('style,link[rel="stylesheet"]')) {
          const copy = style.cloneNode(true) as HTMLStyleElement | HTMLLinkElement;
          if (copy instanceof HTMLLinkElement) copy.href = (style as HTMLLinkElement).href;
          win.document.head.appendChild(copy);
        }
        win.document.body.className = 'flex h-screen flex-col bg-ink-950 text-white';
        win.addEventListener('pagehide', () => { if (popup.current === win) { popup.current = null; setFloating(null); } }, { once: true });
        setOnTop(true);
      }
    } catch {
      closeFloatingWindow(win);
      setFloatError('Não foi possível exibir a tela na janela flutuante.');
      return;
    }
    popup.current = win;
    setFloatError('');
    setFloating({ owner: tile.ownerId, win });
    win.focus();
  }
  const activity = useWindowActivity();
  const pauseWhenHidden = useSettings((s) => s.settings.screen.pauseVideoWhenHidden);
  const performanceMode = useSettings((s) => s.settings.app.performanceMode);
  const clipSeconds = useSettings(s => s.settings.app.clipBufferSeconds);

  // Minimizado, todo vídeo recebido para de ser decodificado. Ninguém está
  // olhando, e o que se ganha em CPU/GPU vai direto para os FPS do que a
  // pessoa estiver fazendo na frente.
  const paused = pauseWhenHidden && activity === 'hidden';

  const closed = useMemo(() => new Set(closedIds), [closedIds]);
  const watching = useMemo(() => tiles.filter(tile => !closed.has(tile.ownerId)), [tiles, closed]);
  const open = useMemo(() => watching.filter(tile => tile.ownerId !== floating?.owner && !audioOnly.includes(tile.ownerId)), [watching, floating, audioOnly]);
  const detached = watching.find(tile => tile.ownerId === floating?.owner && !audioOnly.includes(tile.ownerId));
  useEffect(() => { if (floating && !detached) closeFloatingWindow(floating.win); }, [floating, detached]);
  const shut = useMemo(() => tiles.filter((tile) => closed.has(tile.ownerId)), [tiles, closed]);

  useEffect(() => {
    const silent = tiles.filter(tile => !tile.isLocal &&
      (closed.has(tile.ownerId) || (paused && tile.ownerId !== floating?.owner && !audioOnly.includes(tile.ownerId))));
    onUnwatched(silent.map(tile => tile.ownerId), audioOnly);
  }, [tiles, closed, paused, onUnwatched, floating, audioOnly]);

  function interactions(tile: ScreenTile) {
    const pointer = pointers[tile.ownerId];
    return {
      onDetach: () => detach(tile),
      pointer: pointer?.streamId === tile.stream?.id ? pointer : undefined,
      point: (x: number, y: number) => onPoint(tile.ownerId, x, y),
    };
  }

  function controls(tile: ScreenTile) {
    if (tile.isLocal || !tile.stream) return null;
    const track = tile.stream.getVideoTracks()[0];
    const hasAudio = tile.stream.getAudioTracks().length > 0;
    return <>
      {hasAudio && <button className="btn-ghost px-2 py-1 text-xs"
        onClick={() => setAudioOnly(ids => [...ids, tile.ownerId])}>Só áudio</button>}
      <ScreenDetails stats={track && stats[track.id]} hasAudio={hasAudio}
        volume={volumes[tile.ownerId] ?? 100}
        onVolume={volume => setVolumes(v => ({ ...v, [tile.ownerId]: volume }))} />
    </>;
  }

  const toggleClosed = useCallback((ownerId: string) => {
    setClosedIds((current) =>
      current.includes(ownerId)
        ? current.filter((id) => id !== ownerId)
        : [...current, ownerId],
    );
  }, []);

  // Quem parou de compartilhar sai da lista de fechados: se voltar depois, a
  // tela abre de novo em vez de reaparecer misteriosamente escondida.
  useEffect(() => {
    setAudioOnly(ids => ids.some(id => !tiles.some(tile => tile.ownerId === id))
      ? ids.filter(id => tiles.some(tile => tile.ownerId === id)) : ids);
    setClosedIds((current) => {
      const alive = current.filter((id) => tiles.some((tile) => tile.ownerId === id));
      return alive.length === current.length ? current : alive;
    });
  }, [tiles]);

  // Se quem estava em destaque parou de compartilhar (ou foi fechado), volta
  // para a grade.
  useEffect(() => {
    if (focusedId && !open.some((tile) => tile.ownerId === focusedId)) {
      setFocusedId(null);
    }
  }, [open, focusedId]);

  // Uma tela só não precisa de escolha: ela já é o destaque.
  useEffect(() => {
    if (open.length === 1) setFocusedId(open[0].ownerId);
  }, [open]);

  const toggleFullscreen = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void element.requestFullscreen().catch(() => undefined);
  }, []);

  // O Esc do navegador sai da tela cheia sem passar pelo nosso botão, então
  // seguimos o estado real do documento em vez de guardar o nosso.
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Só quando não se está digitando, senão "f" no chat abriria tela cheia.
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA'].includes(target.tagName)) return;
      if (event.key.toLowerCase() === 'f' && open.length > 0) toggleFullscreen();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleFullscreen, open.length]);

  if (tiles.length === 0) return null;

  const focused = focusedId ? open.find((tile) => tile.ownerId === focusedId) : null;
  const others = focused ? open.filter((tile) => tile.ownerId !== focused.ownerId) : [];

  return (
    <section
      ref={containerRef}
      className={`relative flex min-h-0 animate-fade-in flex-col bg-ink-950 ${
        open.length > 0 ? 'flex-1' : 'shrink-0'
      }`}
    >
      {floatError && <p role="status">{floatError}</p>}
      {clipSeconds !== 0 && <div className="flex shrink-0 flex-wrap gap-2 px-2">
        {tiles.filter(tile => tile.stream?.getVideoTracks().length).map(tile => (
          <ClipButton key={tile.ownerId} kind="screen" seconds={clipSeconds} label={'Clipar tela · ' + tile.label}
            paused={closed.has(tile.ownerId) || audioOnly.includes(tile.ownerId) ||
              (paused && tile.ownerId !== floating?.owner && !tile.isLocal)}
            video={tile.stream?.getVideoTracks()[0]} audio={tile.stream?.getAudioTracks()[0]} />
        ))}
      </div>}
      {floating && detached && <>
        <button className="btn-ghost self-start" onClick={() => closeFloatingWindow(floating.win)}>Trazer a tela de {detached.label} de volta</button>
        {createPortal(<>
          <header className="flex items-center justify-between px-3 py-1.5 text-xs">
            <span>{detached.label}</span>
            <label><input type="checkbox" checked={onTop} onChange={e => {
              const value = e.target.checked;
              void window.only.floatOnTop(value).then(() => setOnTop(value));
            }} /> Sempre no topo</label>
          </header>
          <ScreenTileView key={detached.ownerId} {...interactions(detached)} floating
            tile={detached} controls={controls(detached)} focused onClick={() => undefined}
            onToggleFullscreen={() => {
              if (window.only.toggleFloatingFullscreen) {
                void window.only.toggleFloatingFullscreen().catch(() => setFloatError('Não foi possível alterar a tela cheia.'));
                return;
              }
              const doc = floating.win.document;
              if (doc.fullscreenElement) void doc.exitFullscreen(); else void doc.body.requestFullscreen();
            }}
            onClose={() => closeFloatingWindow(floating.win)} />
        </>, floating.win.document.body)}
      </>}
      {watching.filter(tile => (!paused || floating?.owner === tile.ownerId || audioOnly.includes(tile.ownerId)) && !tile.isLocal && tile.stream?.getAudioTracks().length).map(tile => (
        <ScreenAudio key={tile.ownerId} stream={tile.stream!} volume={volumes[tile.ownerId] ?? 100}
          duck={speaking ? duck : 0} muted={deafened} deviceId={outputId} />
      ))}
      {watching.filter(tile => audioOnly.includes(tile.ownerId)).map(tile => (
        <div key={tile.ownerId} className="flex shrink-0 items-center gap-2 border-b border-ink-700 px-3 py-1 text-xs">
          <span className="min-w-0 flex-1 truncate">Só áudio · {tile.label}</span>
          <label>Volume <input type="range" min={0} max={100} value={volumes[tile.ownerId] ?? 100}
            onChange={event => setVolumes(v => ({ ...v, [tile.ownerId]: Number(event.target.value) }))} /></label>
          <button className="btn-ghost px-2 py-1" onClick={() => setAudioOnly(ids => ids.filter(id => id !== tile.ownerId))}>Voltar ao vídeo</button>
          <button className="btn-ghost px-2 py-1" onClick={() => { toggleClosed(tile.ownerId); setAudioOnly(ids => ids.filter(id => id !== tile.ownerId)); }}>Fechar</button>
        </div>
      ))}
      {open.length > 0 &&
        (focused ? (
          <>
            <ScreenTileView
              key={focused.ownerId}
              controls={controls(focused)}
              {...interactions(focused)}
              tile={focused}
              focused
              fullscreen={fullscreen}
              paused={paused}
              onClick={() => open.length > 1 && setFocusedId(null)}
              onToggleFullscreen={toggleFullscreen}
              onClose={() => toggleClosed(focused.ownerId)}
            />
            {others.length > 0 && (
              <div className="flex shrink-0 animate-slide-down gap-2 overflow-x-auto bg-ink-900/80 p-2">
                {others.map((tile) => (
                  <div key={tile.ownerId} className="h-24 w-40 shrink-0">
                    <ScreenTileView
                      {...interactions(tile)}
                      tile={tile}
                      controls={controls(tile)}
                      paused={paused}
                      pauseOffscreen={performanceMode}
                      onClick={() => setFocusedId(tile.ownerId)}
                      onToggleFullscreen={toggleFullscreen}
                      onClose={() => toggleClosed(tile.ownerId)}
                    />
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className={`grid min-h-0 flex-1 gap-2 p-2 ${gridColumns(open.length)}`}>
            {open.map((tile) => (
              <ScreenTileView
                key={tile.ownerId}
                {...interactions(tile)}
                tile={tile}
                controls={controls(tile)}
                paused={paused}
                onClick={() => setFocusedId(tile.ownerId)}
                onToggleFullscreen={toggleFullscreen}
                onClose={() => toggleClosed(tile.ownerId)}
              />
            ))}
          </div>
        ))}

      {shut.length > 0 && <ClosedStrip tiles={shut} onOpen={toggleClosed} />}

      {paused && open.length > 0 && (
        <span className="pointer-events-none absolute bottom-2 right-2 rounded-md bg-ink-950/80 px-2 py-1 text-[11px] text-slate-400">
          vídeo pausado — janela minimizada
        </span>
      )}
    </section>
  );
});

/**
 * As telas fechadas viram uma faixa de botões.
 *
 * Elas continuam à vista de propósito: uma tela que some por completo vira
 * "sumiu do nada" na cabeça de quem fechou, e reabrir precisa ser um clique no
 * mesmo lugar onde ela estava.
 */
function ClosedStrip({
  tiles,
  onOpen,
}: {
  tiles: ScreenTile[];
  onOpen(ownerId: string): void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-ink-800 bg-ink-900/60 px-3 py-2">
      <span className="text-[11px] uppercase tracking-wide text-slate-500">
        {tiles.length === 1 ? 'tela fechada' : 'telas fechadas'}
      </span>
      {tiles.map((tile) => (
        <button
          key={tile.ownerId}
          className="flex items-center gap-1.5 rounded-md bg-ink-800/80 px-2 py-1 text-xs text-slate-300 transition-colors hover:bg-ink-700 hover:text-white"
          onClick={() => onOpen(tile.ownerId)}
          title={`Voltar a receber a tela de ${tile.label}`}
        >
          <EyeIcon />
          {tile.isLocal ? 'Sua tela' : tile.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Colunas conforme a quantidade. Três telas em duas colunas deixa uma órfã
 * ocupando metade da largura, então a partir daí vale abrir a terceira coluna.
 */
function gridColumns(count: number): string {
  if (count <= 1) return 'grid-cols-1';
  if (count <= 4) return 'grid-cols-2';
  if (count <= 9) return 'grid-cols-3';
  return 'grid-cols-4';
}

function ScreenTileView({
  tile,
  controls, onDetach, pointer, point, floating = false,
  onClick,
  onToggleFullscreen,
  onClose,
  paused = false,
  pauseOffscreen = false,
  focused = false,
  fullscreen = false,
}: {
  tile: ScreenTile;
  controls: ReactNode;
  onDetach(): void;
  point(x: number, y: number): void;
  pointer?: PointerState;
  floating?: boolean;
  onClick(): void;
  onToggleFullscreen(): void;
  onClose(): void;
  paused?: boolean;
  pauseOffscreen?: boolean;
  focused?: boolean;
  fullscreen?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const viewport = useVideoViewport(videoRef, tile.stream, onClick, point, !!pointer?.allowed && !tile.isLocal);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Pausar não basta: com a faixa ainda ligada no elemento, o Chromium
    // continua decodificando quadro a quadro. Soltar a origem é o que
    // realmente devolve a CPU e a GPU.
    if (paused) {
      video.srcObject = null;
      video.load();
      setLive(false);
      return;
    }

    const showStream = (visible: boolean) => {
      const stream = visible ? tile.stream : null;
      if (video.srcObject === stream) return;
      setLive(false);
      video.srcObject = stream;
      if (stream) void video.play().catch(() => undefined);
      else video.load();
    };
    // Na faixa horizontal só as miniaturas à vista precisam pintar quadros.
    const observer = pauseOffscreen
      ? new IntersectionObserver(([entry]) => showStream(entry.isIntersecting))
      : null;
    setLive(false);
    if (observer) observer.observe(video);
    else showStream(true);
    return () => {
      observer?.disconnect();
      video.srcObject = null;
      video.load();
    };
  }, [tile.stream, paused, pauseOffscreen]);

  return (
    <div
      className={`group relative min-h-0 overflow-hidden bg-black ${
        focused ? 'flex-1' : 'h-full w-full rounded-lg ring-1 ring-ink-700'
      }`}
    >
      <div className="absolute inset-0" style={viewport.style}>
      <video
        ref={videoRef}
        className={`h-full w-full object-contain transition-opacity duration-500 ${
          live ? 'opacity-100' : 'opacity-0'
        }`}
        autoPlay
        playsInline
        // O som da transmissão tem um player estável ao alternar destaque e grade.
        muted
        // O primeiro quadro pintado é o momento certo de revelar; antes disso
        // o elemento é um retângulo preto.
        onPlaying={() => setLive(true)}
      />

      {pointer?.mark && viewport.markStyle(pointer.mark) && <span aria-label="Ponteiro compartilhado"
        className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-red-500/80 shadow"
        style={viewport.markStyle(pointer.mark)} />}
      </div>
      {/* Camada de clique separada do vídeo, para os botões ficarem por cima. */}
      <button
        className="absolute inset-0 cursor-pointer"
        {...viewport.events}
        onDoubleClick={onToggleFullscreen}
        title={focused ? 'clique para voltar à grade · duplo clique para tela cheia' : 'clique para ampliar'}
        aria-label={`Tela de ${tile.label}`}
      />

      {!live && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
          {paused ? (
            <p className="text-xs text-slate-500">vídeo pausado enquanto a janela está minimizada</p>
          ) : (
            <>
              <span className="h-6 w-6 animate-spin-slow rounded-full border-2 border-ink-600 border-t-accent" />
              <p className="text-xs text-slate-500">Recebendo a tela de {tile.label}…</p>
            </>
          )}
        </div>
      )}

      <span className="pointer-events-none absolute left-2 top-2 flex items-center gap-1.5 rounded-md bg-ink-950/80 px-2 py-1 text-xs text-slate-200">
        <Icon.screen size={12} className={tile.isLocal ? 'text-accent' : 'text-speak'} />
        {tile.isLocal ? 'Você está compartilhando' : tile.label}
      </span>

      <div className="absolute right-2 top-2 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        {controls}
        {focused && !floating && <button className="btn-ghost px-2 py-1 text-xs" onClick={onDetach}>Destacar</button>}
        {viewport.zoomed && <button className="btn-ghost px-2 py-1 text-xs" onClick={viewport.reset}>Ajustar à janela</button>}
        {pointer?.allowed && !tile.isLocal && <button className="btn-ghost px-2 py-1 text-xs"
          aria-pressed={viewport.pointing} onClick={viewport.togglePoint}>Apontar</button>}
        {focused && (
          <button
            className="rounded-md bg-ink-950/80 p-2 text-slate-300 transition-colors hover:text-white"
            onClick={onToggleFullscreen}
            title={fullscreen ? 'Sair da tela cheia (F ou Esc)' : 'Tela cheia (F)'}
          >
            {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
          </button>
        )}
        <button
          className="rounded-md bg-ink-950/80 p-2 text-slate-300 transition-colors hover:text-white"
          onClick={onClose}
          title={
            tile.isLocal
              ? 'Fechar a prévia da sua tela (você continua compartilhando)'
              : `Fechar a tela de ${tile.label} — para de decodificar e economiza CPU`
          }
        >
          <EyeOffIcon />
        </button>
      </div>
    </div>
  );
}

function ScreenAudio({ stream, volume, duck, muted, deviceId }: {
  stream: MediaStream; volume: number; duck: number; muted: boolean; deviceId: string | null;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const previousVolume = useRef<number | null>(null);
  const track = stream.getAudioTracks()[0];
  const [routed, setRouted] = useState<string | null>(null);
  useEffect(() => {
    const player = ref.current;
    if (!player || !track || deviceId === null) return;
    let alive = true;
    player.muted = true;
    player.srcObject = new MediaStream([track]);
    void player.setSinkId(deviceId).then(() => {
      if (!alive) return;
      setRouted(deviceId);
      return player.play();
    }).catch(() => { if (alive) setRouted(null); });
    return () => { alive = false; player.muted = true; player.srcObject = null; setRouted(null); };
  }, [track, deviceId]);
  useEffect(() => {
    if (ref.current) ref.current.muted = muted || deviceId === null || routed !== deviceId;
  }, [muted, routed, deviceId]);
  useEffect(() => {
    const player = ref.current;
    if (!player) return;
    const target = volume / 100 * (1 - duck / 100);
    if (previousVolume.current !== volume) {
      previousVolume.current = volume;
      player.volume = Math.max(0, Math.min(1, target));
      return;
    }
    const from = player.volume;
    if (from === target) return;
    const start = performance.now();
    const timer = window.setInterval(() => {
      const progress = Math.min(1, (performance.now() - start) / (duck ? 120 : 350));
      player.volume = Math.max(0, Math.min(1, from + (target - from) * progress));
      if (progress === 1) window.clearInterval(timer);
    }, 30);
    return () => window.clearInterval(timer);
  }, [volume, duck]);
  return <audio ref={ref} muted />;
}

function ScreenDetails({ stats, hasAudio, volume, onVolume }: {
  stats?: ScreenStats; hasAudio: boolean; volume: number; onVolume(volume: number): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="rounded-md bg-ink-950/80 px-2 py-1 text-xs text-slate-200"
        aria-label="Detalhes da transmissão" aria-expanded={open} onClick={() => setOpen(!open)}>
        Detalhes
      </button>
      {open && (
        <div className="absolute right-0 top-full z-10 mt-1 w-max max-w-[15rem] rounded-md bg-ink-950/95 p-2 text-xs text-white">
          <p>{stats?.width && stats.height ? `${stats.width} × ${stats.height}` : 'Medindo resolução…'}
            {stats?.fps != null && ` · ${stats.fps} fps`}</p>
          <p className="text-slate-400">{stats?.freezes != null
            ? `${stats.freezes} ${stats.freezes === 1 ? 'congelamento' : 'congelamentos'} nos últimos ${stats.seconds} s`
            : 'Medindo congelamentos…'}</p>
          {hasAudio && <label className="mt-1 flex items-center gap-1">Som {volume}%
            <input className="w-20" aria-label="Volume da transmissão" type="range" min="0" max="100"
              value={volume} onChange={e => onVolume(Number(e.target.value))} />
          </label>}
        </div>
      )}
    </>
  );
}

function FullscreenIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M16 21h3a2 2 0 0 0 2-2v-3M8 21H5a2 2 0 0 1-2-2v-3" />
    </svg>
  );
}

function ExitFullscreenIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 8h3a2 2 0 0 0 2-2V3M21 8h-3a2 2 0 0 1-2-2V3M21 16h-3a2 2 0 0 0-2 2v3M3 16h3a2 2 0 0 1 2 2v3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M10.6 5.2A9.9 9.9 0 0 1 12 5c5 0 9 4.5 9 7a11 11 0 0 1-2.3 3.5M6.2 6.7C3.9 8.2 3 10.4 3 12c0 2.5 4 7 9 7a9.6 9.6 0 0 0 4.3-1M3 3l18 18M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 12s3.5-7 9-7 9 7 9 7-3.5 7-9 7-9-7-9-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}
