import { useEffect, useState } from 'react';
import { DOMAIN_RELAY_HOST } from '@shared/domainRelay';
import { Logo } from './Logo';
import { useSession } from '../state/store';

/**
 * Sobreposição enquanto o servidor sobe ou a conexão é feita.
 *
 * Conectar pode levar segundos — descobrir o endereço, abrir a porta, esperar
 * o host aceitar. Sem retorno visual, o clique parece não ter funcionado e a
 * pessoa clica de novo. Os passos mostram que algo está acontecendo, mesmo que
 * não sejam medições precisas.
 */
export type ConnectionMode = 'create' | 'join' | 'domain';

const stepsByMode: Record<ConnectionMode, string[]> = {
  create: ['Subindo o servidor', 'Descobrindo seu endereço', 'Preparando a sala'],
  join: ['Procurando o host', 'Conferindo o convite', 'Entrando na sala'],
  domain: ['Subindo o servidor', `Conectando a ${DOMAIN_RELAY_HOST}`, 'Preparando o convite'],
};

export function Connecting({ mode }: { mode: ConnectionMode }) {
  const steps = stepsByMode[mode];

  const [step, setStep] = useState(0);
  // Sala com aprovação manual: a espera deixa de ser técnica e vira humana.
  const pending = useSession((s) => s.joinPending);

  useEffect(() => {
    // Avança sozinho: é indicação de progresso, não medição — travar no passo 1
    // enquanto o roteador demora passaria a impressão errada.
    if (step >= steps.length - 1) return;
    const timer = window.setTimeout(() => setStep(step + 1), 900);
    return () => window.clearTimeout(timer);
  }, [step, steps.length]);

  return (
    <div className="scrim flex-col gap-7">
      <div className="brand-mark h-20 w-20">
        <Logo size={54} />
      </div>

      <div className="flex flex-col gap-2.5">
        {steps.map((label, index) => (
          <div
            key={label}
            className={`flex items-center gap-3 text-sm transition-all duration-300 ${
              index <= step ? 'text-slate-300' : 'text-slate-700'
            }`}
          >
            <span className="flex h-4 w-4 items-center justify-center">
              {index < step ? (
                <svg
                  viewBox="0 0 12 12"
                  className="h-3.5 w-3.5 text-speak"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M2 6.5 4.5 9 10 3.5" />
                </svg>
              ) : index === step ? (
                <span className="h-3.5 w-3.5 animate-spin-slow rounded-full border-2 border-ink-600 border-t-accent" />
              ) : (
                <span className="h-1.5 w-1.5 rounded-full bg-ink-600" />
              )}
            </span>
            {label}
          </div>
        ))}
      </div>

      {pending && (
        <p className="max-w-xs animate-fade-up text-center text-[11px] leading-relaxed text-slate-500">
          {pending}
          <br />
          Dá para fechar o app: nada se perde, é só entrar de novo.
        </p>
      )}
    </div>
  );
}
