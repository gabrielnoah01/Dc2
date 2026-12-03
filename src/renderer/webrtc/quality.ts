import type { SharePresetId } from '@shared/settings';
export type { SharePresetId } from '@shared/settings';

/**
 * Todos os parâmetros de qualidade num lugar só, para dar para afinar sem
 * caçar número mágico espalhado pelos gerentes de mídia.
 *
 * Os padrões do Chromium são conservadores porque ele mira em conexões ruins:
 * ~2 Mbps de vídeo e 32 kbps de áudio mono. Numa rede local — que é o caso de
 * uso principal aqui — isso é desperdício de banda sobrando.
 */

export interface SenderQuality {
  active?: boolean;
  maxBitrate: number;
  maxFramerate?: number;
  /**
   * Divisor de resolução. `1` proíbe o Chromium de encolher a imagem por
   * conta própria — é o que evita a tela chegar borrada mesmo com banda de
   * sobra, porque o encoder decide a escala uma vez e não volta atrás sozinho.
   */
  scaleResolutionDownBy?: number;
  /**
   * `maintain-framerate` sacrifica resolução para não perder quadro (jogo,
   * vídeo); `maintain-resolution` faz o contrário (texto, código, planilha).
   */
  degradationPreference?: RTCDegradationPreference;
}

// Negociamos o teto maior na conexão. O limite de envio muda durante a chamada.
export const OPUS_BITRATE = 224_000;

export function voiceQuality(performanceMode: boolean): SenderQuality {
  return { maxBitrate: performanceMode ? 144_000 : OPUS_BITRATE };
}

export interface SharePreset {
  id: SharePresetId;
  label: string;
  description: string;
  constraints: MediaTrackConstraints;
  sender: SenderQuality;
  /**
   * Dica para o codificador. `motion` aceita borrar um pouco para manter a
   * cadência; `detail` faz o oposto, que é o que mantém texto legível.
   */
  contentHint: 'motion' | 'detail';
}

function sharePreset(
  id: SharePresetId,
  width: number,
  height: number,
  fps: number,
  mbps: number,
): SharePreset {
  const fluid = id === 'fluid';
  return {
    id,
    label: `${fluid ? 'Fluidez' : 'Nitidez'} — até ${height}p a ${fps} fps`,
    description: fluid ? 'Movimento suave para jogos e vídeos.' : 'Mais detalhe para código e leitura.',
    constraints: {
      width: { ideal: width, max: width },
      height: { ideal: height, max: height },
      frameRate: { ideal: fps, max: fps },
    },
    sender: {
      maxBitrate: mbps * 1_000_000,
      maxFramerate: fps,
      scaleResolutionDownBy: 1,
      degradationPreference: fluid ? 'maintain-framerate' : 'maintain-resolution',
    },
    contentHint: fluid ? 'motion' : 'detail',
  };
}

const PERFORMANCE_PRESETS = {
  fluid: sharePreset('fluid', 1920, 1080, 60, 10),
  sharp: sharePreset('sharp', 2560, 1440, 30, 10),
};

const QUALITY_PRESETS = {
  fluid: sharePreset('fluid', 2560, 1440, 60, 20),
  sharp: sharePreset('sharp', 3840, 2160, 30, 32),
};

export function sharePresets(performanceMode: boolean): Record<SharePresetId, SharePreset> {
  return performanceMode ? PERFORMANCE_PRESETS : QUALITY_PRESETS;
}

export const DEFAULT_PRESET: SharePresetId = 'fluid';

// ---------------------------------------------------------------------------
// Estado da janela
// ---------------------------------------------------------------------------

/**
 * O quanto a janela está sendo olhada agora.
 *
 * - `active`: em primeiro plano, alguém está vendo.
 * - `background`: aberta mas sem foco (outra janela por cima).
 * - `hidden`: minimizada, na bandeja ou totalmente coberta.
 *
 * Isso vale muito mais que parece: decodificar e pintar várias telas 1080p60
 * custa GPU e CPU o tempo todo, mesmo quando ninguém está olhando. Num jogo em
 * tela cheia com o Only minimizado, esse trabalho sai direto do orçamento de
 * quadros do jogo.
 */
export type WindowActivity = 'active' | 'background' | 'hidden';

/**
 * Redução aplicada ao *envio* quando a janela não está em primeiro plano.
 *
 * Fica desligado por padrão de propósito. Minimizar o Only enquanto compartilha
 * é justamente o caso de quem está jogando em tela cheia — cortar a qualidade
 * bem aí pioraria a tela para quem assiste no exato momento em que ela importa.
 * Quem prefere trocar essa qualidade por FPS liga nas preferências.
 */
export const SEND_THROTTLE: Record<WindowActivity, { bitrate: number; framerate: number }> = {
  active: { bitrate: 1, framerate: 1 },
  background: { bitrate: 0.6, framerate: 0.5 },
  hidden: { bitrate: 0.25, framerate: 0.25 },
};

/** Aplica a redução de segundo plano sobre uma qualidade já calculada. */
export function throttledQuality(
  sender: SenderQuality,
  activity: WindowActivity,
): SenderQuality {
  const factor = SEND_THROTTLE[activity];
  if (factor.bitrate === 1 && factor.framerate === 1) return sender;
  return {
    ...sender,
    maxBitrate: Math.round(sender.maxBitrate * factor.bitrate),
    maxFramerate: sender.maxFramerate
      ? Math.max(10, Math.round(sender.maxFramerate * factor.framerate))
      : undefined,
    // Encolher a imagem é o que de fato economiza encoder; só o bitrate faria
    // o Chromium gastar a mesma CPU para produzir quadros mais feios. Multiplica
    // o divisor do modo em vez de trocá-lo, para não desfazer o que o preset
    // já tinha pedido.
    scaleResolutionDownBy:
      (sender.scaleResolutionDownBy ?? 1) * (activity === 'hidden' ? 2 : 1),
  };
}
