import { useEffect, useState, type ReactNode } from 'react';
import { Dropdown } from './Dropdown';

/** Controles reutilizados pela tela de configurações. */

export function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-ink-700 bg-ink-900">
      <header className="rounded-t-2xl border-b border-ink-700 bg-ink-800 px-4 py-3">
        <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
        {hint && <p className="mt-1 text-xs leading-relaxed text-slate-400">{hint}</p>}
      </header>
      <div className="flex flex-col gap-3 p-4">
        {children}
      </div>
    </section>
  );
}

export function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="settings-row flex items-center gap-4">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-slate-200">{label}</p>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export function Toggle({ value, onChange, ariaLabel }: {
  value: boolean;
  onChange(next: boolean): void;
  ariaLabel?: string;
}) {
  return (
    <button
      role="switch"
      aria-label={ariaLabel}
      aria-checked={value}
      onClick={() => onChange(!value)}
      className={`relative h-6 w-11 rounded-full transition-colors duration-150 ${
        value ? 'bg-accent-dim' : 'bg-ink-500'
      }`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white transition-transform duration-150 ${
          value ? 'translate-x-5' : ''
        }`}
      />
    </button>
  );
}

export function Slider({
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  suffix = '',
  ariaLabel,
}: {
  value: number;
  onChange(next: number): void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
  ariaLabel?: string;
}) {
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        aria-label={ariaLabel}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1.5 w-44 cursor-pointer appearance-none rounded-full bg-ink-600 accent-accent
          transition-colors hover:bg-ink-500"
      />
      <span className="w-14 text-right text-xs tabular-nums text-slate-400">
        {value}
        {suffix}
      </span>
    </div>
  );
}

export function Select<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange(next: T): void;
}) {
  return <Dropdown value={value} options={options} onChange={onChange} />;
}

/**
 * Captura uma combinação de teclas. Grava o que for pressionado no formato de
 * acelerador do Electron — digitar isso à mão é fonte garantida de erro.
 */
export function ShortcutInput({
  value,
  onChange,
}: {
  value: string;
  onChange(next: string): void;
}) {
  const [recording, setRecording] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);

  useEffect(() => {
    if (!recording) return;

    const onKeyDown = async (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      if (event.key === 'Escape') {
        setRecording(false);
        return;
      }

      const parts: string[] = [];
      if (event.ctrlKey) parts.push('CommandOrControl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');

      const key = normalizeKey(event);
      // Só modificador não vira atalho; espera a tecla de verdade.
      if (!key) return;
      parts.push(key);

      const accelerator = parts.join('+');
      const result = await window.only.testShortcut(accelerator);
      if (!result.ok) {
        setConflict(result.detail ?? 'combinação indisponível');
        return;
      }
      setConflict(null);
      setRecording(false);
      onChange(accelerator);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, onChange]);

  return (
    <div className="flex items-center gap-2">
      {conflict && <span className="text-xs text-amber-300">{conflict}</span>}
      <button
        onClick={() => {
          setConflict(null);
          setRecording((current) => !current);
        }}
        className={`w-56 rounded-lg px-3 py-2 text-xs ring-1 transition-all duration-150 ${
          recording
            ? 'animate-pulse bg-accent-soft text-accent ring-2 ring-accent'
            : 'bg-ink-950/80 text-slate-300 ring-ink-600 hover:ring-ink-500'
        }`}
      >
        {recording ? 'pressione a combinação…' : value || 'nenhum atalho'}
      </button>
      {value && !recording && (
        <button
          className="text-xs text-slate-500 hover:text-slate-300"
          onClick={() => onChange('')}
          title="remover atalho"
        >
          limpar
        </button>
      )}
    </div>
  );
}

/** Converte o evento do teclado para o nome que o Electron entende. */
function normalizeKey(event: KeyboardEvent): string | null {
  const { key, code } = event;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) return null;

  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `num${code.slice(6).toLowerCase()}`;
  if (/^F\d{1,2}$/.test(key)) return key;

  const named: Record<string, string> = {
    ' ': 'Space',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Enter: 'Return',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
  };
  if (named[key]) return named[key];

  return key.length === 1 ? key.toUpperCase() : null;
}
