import { useState } from 'react';
import type { ScreenSource } from '@shared/ipc';
import { ScreenPicker } from './ScreenPicker';
import { NetworkHealth } from './NetworkHealth';
import type { Participant } from '@shared/protocol';
import type { NetHealth } from '../webrtc/netHealth';
import { Icon } from './Icons';
import type { SharePresetId } from '../webrtc/quality';

interface Props {
  muted: boolean;
  mutedSpeechAlert: boolean;
  deafened: boolean;
  micReady: boolean;
  sharing: boolean;
  leaving: boolean;
  isHost: boolean;
  /** Quantas telas estão no ar — várias ao mesmo tempo é permitido. */
  sharerCount: number;
  /** Termômetro da conexão: fica no rodapé, perto da contagem de gente. */
  health: NetHealth;
  participants: Participant[];
  listSources(): Promise<ScreenSource[]>;
  onStartShare(sourceId: string | null, preset: SharePresetId, includeAudio: boolean): Promise<void>;
  onStopShare(): void;
  onToggleMute(): void;
  onToggleDeafen(): void;
  onOpenSettings(): void;
  onLeave(): void;
}

export function VoiceControls(props: Props) {
  const [picking, setPicking] = useState(false);

  async function pick(sourceId: string | null, preset: SharePresetId, includeAudio: boolean) {
    await props.onStartShare(sourceId, preset, includeAudio);
    setPicking(false);
  }

  return (
    <>
      {props.muted && props.mutedSpeechAlert && (
        <div role="status" className="flex items-center gap-2 border-t border-amber-800/60 bg-amber-950/40 px-4 py-2 text-sm text-amber-200">
          <Icon.micOff size={15} />
          <span>Você está falando com o microfone mutado.</span>
          <button className="btn-ghost ml-auto px-2 py-1 text-xs" onClick={props.onToggleMute}>
            Reativar microfone
          </button>
        </div>
      )}
      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-ink-700 bg-ink-900 px-4 py-2.5 lg:px-5">
        <button
          className={props.muted ? 'btn-danger px-3' : 'btn-ghost px-3'}
          onClick={props.onToggleMute}
          aria-pressed={props.muted}
          disabled={!props.micReady}
          title={props.micReady ? '' : 'microfone indisponível'}
        >
          {props.muted ? <Icon.micOff size={15} /> : <Icon.mic size={15} />}
          {props.muted ? 'Microfone mutado' : 'Microfone'}
        </button>

        <button
          className={props.deafened ? 'btn-danger px-3' : 'btn-ghost px-3'}
          onClick={props.onToggleDeafen}
          aria-pressed={props.deafened}
          title="Para de ouvir todo mundo e cala seu microfone junto"
        >
          {props.deafened ? <Icon.headphonesOff size={15} /> : <Icon.headphones size={15} />}
          {props.deafened ? 'Áudio silenciado' : 'Áudio'}
        </button>

        {props.sharing ? (
          <button className="btn-danger px-3" onClick={props.onStopShare}>
            <Icon.screen size={15} />
            Parar de compartilhar
          </button>
        ) : (
          <button
            className="btn-ghost px-3"
            onClick={() => setPicking(true)}
          >
            <Icon.screenShare size={15} />
            Compartilhar tela
          </button>
        )}

        <div className="ml-auto flex items-center gap-1">
          <NetworkHealth health={props.health} participants={props.participants} />
        </div>

        {props.sharerCount > 0 && (
          <span className="text-xs tabular-nums text-slate-400">
            {props.sharerCount === 1 ? '1 tela no ar' : `${props.sharerCount} telas no ar`}
          </span>
        )}

        <button className="btn-ghost px-3" onClick={props.onOpenSettings} aria-label="Configurações" title="Configurações">
          <Icon.settings size={16} />
        </button>

        <button
          className="btn-danger"
          onClick={props.onLeave}
          disabled={props.leaving}
        >
          <Icon.exit size={15} />
          {props.isHost ? 'Encerrar servidor' : 'Sair'}
        </button>
      </footer>

      {picking && (
        <ScreenPicker
          listSources={props.listSources}
          onConfirm={pick}
          onCancel={() => setPicking(false)}
        />
      )}
    </>
  );
}
