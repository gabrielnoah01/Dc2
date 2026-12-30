import { memo } from 'react';
import { parseChatLinks } from '@shared/chatLinks';
import { Icon } from './Icons';

interface Props {
  text: string;
  className?: string;
}

/**
 * Renderiza texto de chat (ou bio) transformando links HTTP(S) e `www.` em
 * links clicáveis que abrem com segurança no navegador padrão do sistema.
 */
export const ChatText = memo(function ChatText({ text, className = '' }: Props) {
  const segments = parseChatLinks(text);

  return (
    <span className={className}>
      {segments.map((segment, index) => {
        if (segment.kind === 'text') {
          return <span key={index}>{segment.text}</span>;
        }
        return (
          <a
            key={index}
            href={segment.href}
            title={`Abrir no navegador: ${segment.href}`}
            className="inline-flex items-baseline gap-0.5 break-all text-accent underline decoration-accent/45 underline-offset-2 transition-colors hover:text-accent-hover hover:decoration-accent"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void window.only.openExternal(segment.href);
            }}
          >
            <span>{segment.text}</span>
            <Icon.externalLink size={11} className="inline shrink-0 self-center opacity-70" />
          </a>
        );
      })}
    </span>
  );
});
