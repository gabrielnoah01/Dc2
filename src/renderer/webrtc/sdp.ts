import { OPUS_BITRATE } from './quality';

/**
 * Reescreve os parâmetros do Opus no SDP. É o único jeito de pedir estéreo e
 * bitrate alto: essas opções não existem em `setParameters`, só no fmtp.
 *
 * Trabalha linha a linha de propósito: SDP usa CRLF e mexer nisso com regex
 * multilinha é como se quebra a sessão inteira.
 */
export function tuneOpus(sdp: string | undefined): string | undefined {
  if (!sdp) return sdp;

  const wanted: Record<string, string> = {
    stereo: '1',
    'sprop-stereo': '1',
    maxaveragebitrate: String(OPUS_BITRATE),
    maxplaybackrate: '48000',
    useinbandfec: '1',
    usedtx: '0',
  };

  const lines = sdp.split(/\r\n|\n/);
  const payloads = new Set<string>();

  for (const line of lines) {
    const match = /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(line.trim());
    if (match) payloads.add(match[1]);
  }
  if (payloads.size === 0) return sdp;

  const output: string[] = [];
  const handled = new Set<string>();

  for (const line of lines) {
    const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
    if (fmtp && payloads.has(fmtp[1])) {
      output.push(`a=fmtp:${fmtp[1]} ${mergeParams(fmtp[2], wanted)}`);
      handled.add(fmtp[1]);
      continue;
    }

    output.push(line);

    // Sem linha fmtp própria, cria uma logo abaixo do rtpmap.
    const rtpmap = /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(line.trim());
    if (rtpmap && !hasFmtp(lines, rtpmap[1])) {
      output.push(`a=fmtp:${rtpmap[1]} ${mergeParams('', wanted)}`);
      handled.add(rtpmap[1]);
    }
  }

  return output.join('\r\n');
}

const SCREEN_VIDEO_CODECS = new Set(['H264', 'VP9', 'AV1', 'VP8']);

/**
 * Define uma taxa inicial de vídeo adequada ao compartilhamento de tela no SDP.
 * Sem isto, o WebRTC começa estimando ~300 kbps e derruba a resolução logo nos
 * primeiros quadros (ex.: 1080p → 360p) em modo Fluidez, podendo ficar preso
 * em resolução baixa em cenas com pouco movimento mesmo com banda de sobra.
 */
export function tuneScreenVideo(
  sdp: string | undefined,
  startBitrateKbps = 6000,
): string | undefined {
  if (!sdp) return sdp;

  const lines = sdp.split(/\r\n|\n/);
  const payloads = new Set<string>();
  let inVideo = false;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      continue;
    }
    if (!inVideo) continue;
    const match = /^a=rtpmap:(\d+) ([A-Za-z0-9]+)\/90000$/i.exec(line.trim());
    if (match && SCREEN_VIDEO_CODECS.has(match[2].toUpperCase())) {
      payloads.add(match[1]);
    }
  }
  if (payloads.size === 0) return sdp;

  const wanted = { 'x-google-start-bitrate': String(startBitrateKbps) };
  const output: string[] = [];
  inVideo = false;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      output.push(line);
      continue;
    }
    if (inVideo) {
      const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
      if (fmtp && payloads.has(fmtp[1])) {
        output.push(`a=fmtp:${fmtp[1]} ${mergeParams(fmtp[2], wanted)}`);
        continue;
      }
    }

    output.push(line);

    if (inVideo) {
      const rtpmap = /^a=rtpmap:(\d+) ([A-Za-z0-9]+)\/90000$/i.exec(line.trim());
      if (rtpmap && payloads.has(rtpmap[1]) && !hasFmtp(lines, rtpmap[1])) {
        output.push(`a=fmtp:${rtpmap[1]} ${mergeParams('', wanted)}`);
      }
    }
  }

  return output.join('\r\n');
}

function hasFmtp(lines: string[], payload: string): boolean {
  return lines.some((line) => line.startsWith(`a=fmtp:${payload} `));
}

/** Mantém o que o navegador já pediu e sobrescreve só o que nos interessa. */
function mergeParams(existing: string, wanted: Record<string, string>): string {
  const params = new Map<string, string>();
  for (const part of existing.split(';')) {
    const [key, value] = part.split('=');
    if (key.trim()) params.set(key.trim(), value ?? '');
  }
  for (const [key, value] of Object.entries(wanted)) params.set(key, value);
  return [...params].map(([key, value]) => (value ? `${key}=${value}` : key)).join(';');
}
