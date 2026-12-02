import type { LastSession } from '@shared/settings';
import { useSettings } from '../state/settings';
import { Icon } from './Icons';

export function ResumeCard({ busy, onReconnect }: {
  busy: boolean;
  onReconnect(role: LastSession['role']): Promise<void>;
}) {
  const last = useSettings((s) => s.settings.app.lastSession);
  if (!last) return null;
  const isHost = last.role === 'host';

  return (
    <div className="z-10 mt-6 w-full max-w-md animate-pop-in rounded-xl bg-ink-900/80 p-3 ring-1 ring-ink-700">
      <div className="flex items-center gap-3">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent/15 text-accent">
          <Icon.globe size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm text-slate-200">{isHost ? 'Seu último servidor' : 'Último servidor'}</p>
          <p className="truncate font-mono text-[11px] text-slate-400" title={last.label}>
            {last.label}
          </p>
        </div>
        <button
          className="btn-primary shrink-0 px-3 py-1.5 text-xs"
          disabled={busy}
          onClick={() => void onReconnect(last.role)}
        >
          {isHost ? 'Reabrir' : 'Reconectar'}
        </button>
        <button
          className="btn-ghost shrink-0 px-3 py-1.5 text-xs"
          disabled={busy}
          onClick={() => void window.only.forgetLastSession()}
        >
          Esquecer
        </button>
      </div>
    </div>
  );
}
