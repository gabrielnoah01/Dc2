export type TextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string };

const URL_CANDIDATE = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:'"»”’]+$/;

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function trimLinkTail(candidate: string): string {
  let result = candidate;
  while (result.length > 0) {
    const stripped = result.replace(TRAILING_PUNCTUATION, '');
    if (stripped !== result) {
      result = stripped;
      continue;
    }
    const last = result[result.length - 1];
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      let opens = 0;
      let closes = 0;
      for (const ch of result) {
        if (ch === open) opens += 1;
        else if (ch === last) closes += 1;
      }
      if (closes > opens) {
        result = result.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return result;
}

/**
 * Quebra um texto de chat (ou bio) em pedaços de texto comum e links clicáveis.
 * Aceita `https://`, `http://` e `www.` e descarta pontuação solta no final
 * sem quebrar links com parênteses balanceados (como artigos da Wikipédia).
 */
export function parseChatLinks(input: string): TextSegment[] {
  if (!input) return [];

  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const match of input.matchAll(URL_CANDIDATE)) {
    const start = match.index ?? 0;
    const raw = match[0];

    // Evita linkificar meio de palavra (ex.: foohttps://bar ou awww.teste.com).
    if (start > 0 && /[a-z0-9@._-]/i.test(input[start - 1])) {
      continue;
    }

    const display = trimLinkTail(raw);
    if (!display) continue;

    const href = /^https?:\/\//i.test(display) ? display : `https://${display}`;
    if (!isSafeExternalUrl(href)) continue;

    // `www.` precisa de pelo menos um ponto de domínio válido (ex.: www.google.com).
    if (/^www\./i.test(display) && !/^www\.[^./]+\.[^./]+/i.test(display)) {
      continue;
    }

    if (start > cursor) {
      segments.push({ kind: 'text', text: input.slice(cursor, start) });
    }
    segments.push({ kind: 'link', text: display, href });
    cursor = start + display.length;
  }

  if (cursor < input.length) {
    segments.push({ kind: 'text', text: input.slice(cursor) });
  }

  return segments;
}
