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
    <aside aria-label="Último servidor" className="rounded-2xl border border-ink-600 bg-ink-800 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="surface-icon h-9 w-9">
          <Icon.globe size={17} />
        </span>
        <div className="min-w-0 flex-1 basis-28">
          <p className="text-sm font-medium text-slate-100">{isHost ? 'Seu último servidor' : 'Último servidor'}</p>
          <p className="truncate text-xs text-slate-400" title={last.label}>
            {last.label}
          </p>
        </div>
        <button
          className="btn-ghost shrink-0 px-3 py-1.5 text-xs"
          disabled={busy}
          title={isHost ? 'Reabre a conversa com um novo convite' : undefined}
          onClick={() => void onReconnect(last.role)}
        >
          {isHost ? 'Reabrir' : 'Reconectar'}
        </button>
        <button
          className="rounded-lg px-1.5 py-2 text-xs text-slate-400 transition-colors hover:text-red-200 disabled:opacity-50"
          disabled={busy}
          onClick={() => void window.only.forgetLastSession()}
        >
          Esquecer
        </button>
      </div>
    </aside>
  );
}
