import { APP_NAME } from '@shared/constants';
import { usesTauri, windowCommand } from '../tauriBridge';
import { Logo } from './Logo';

/**
 * Barra de título própria.
 *
 * A do Windows é cinza e destoa de tudo. Escondemos ela e mantemos só os
 * botões nativos (minimizar/maximizar/fechar), que o Electron redesenha na
 * nossa cor — assim a janela continua se comportando como janela.
 *
 * `app-region: drag` é o que devolve o arrastar; sem isso a janela ficaria
 * presa no lugar.
 */
export function TitleBar() {
  return (
    <header
      className="flex h-8 shrink-0 select-none items-stretch border-b border-ink-700 bg-ink-900"
      style={usesTauri ? undefined : { WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <div className="flex flex-1 items-center gap-2 px-3" data-tauri-drag-region={usesTauri ? '' : undefined}>
        <div className="pointer-events-none flex items-center gap-2">
          <Logo size={14} />
          <span className="text-xs font-semibold tracking-wide text-slate-300">{APP_NAME}</span>
        </div>
      </div>
      {usesTauri && (
        <div className="flex items-stretch text-slate-300">
          <button type="button" aria-label="Minimizar" onClick={() => windowCommand('minimize')} className="w-11 hover:bg-ink-700">−</button>
          <button type="button" aria-label="Maximizar ou restaurar" onClick={() => windowCommand('toggleMaximize')} className="w-11 hover:bg-ink-700">□</button>
          <button type="button" aria-label="Fechar" onClick={() => windowCommand('close')} className="w-11 hover:bg-red-700">×</button>
        </div>
      )}
    </header>
  );
}
