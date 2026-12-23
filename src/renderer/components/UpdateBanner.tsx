import { useState } from 'react';
import type { UpdateStatus } from '@shared/ipc';
import { Icon } from './Icons';

export function UpdateBanner({ status }: { status: UpdateStatus }) {
  const [dismissed, setDismissed] = useState('');
  const [actionFailed, setActionFailed] = useState('');
  if (status.state !== 'downloading' && status.state !== 'ready' && status.state !== 'available') return null;

  const dismissKey = status.version || status.state;
  const phase = `${status.state}:${status.version ?? ''}`;
  if (dismissed === dismissKey) return null;
  const downloading = status.state === 'downloading';
  const percent = downloading ? Math.max(0, Math.min(100, status.percent)) : 100;
  const title = downloading ? 'Baixando atualização' : status.state === 'ready' ? 'Atualização pronta' : 'Nova versão disponível';

  return (
    <section className="relative z-40 flex shrink-0 animate-slide-down items-center gap-3 border-b border-accent/25 bg-ink-800 px-5 py-2 text-sm" aria-label="Atualização do Only">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
        {downloading ? <Icon.chevron size={15} className="rotate-90" /> : <Icon.check size={16} />}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="truncate font-medium text-slate-100">{title}</span>
        {status.version && <span className="shrink-0 text-xs text-slate-400">{status.version}</span>}
        {actionFailed === phase && <span className="text-xs text-amber-200">Não foi possível abrir a atualização.</span>}
      </div>
      {downloading ? (
        <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-slate-300">
          <div
            role="progressbar"
            aria-label="Download da atualização"
            aria-valuenow={percent}
            className="h-1.5 w-24 overflow-hidden rounded-full bg-ink-950"
          >
            <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${percent}%` }} />
          </div>
          <span>{percent}%</span>
        </div>
      ) : (
        <button
          className="btn-primary shrink-0 px-3 py-1.5 text-xs"
          onClick={() => void window.only.installUpdate().catch(() => setActionFailed(phase))}
        >
          {status.state === 'available' ? 'Baixar versão' : 'Reiniciar e atualizar'}
        </button>
      )}
      <button
        type="button"
        className="btn-ghost shrink-0 p-1.5 text-slate-400 hover:text-slate-100"
        aria-label="Fechar aviso de atualização"
        title="Fechar"
        onClick={() => setDismissed(dismissKey)}
      >
        <Icon.close size={15} />
      </button>
    </section>
  );
}
