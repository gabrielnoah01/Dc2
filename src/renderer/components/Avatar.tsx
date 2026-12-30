import { memo } from 'react';
import {
  getAvatarPreset,
  resolveBannerStyle,
  statusMeta,
  type PresenceStatus,
} from '@shared/profile';

type AvatarSize = 'sm' | 'md' | 'lg' | 'xl';

const SIZE_CLASSES: Record<AvatarSize, { box: string; text: string; dot: string }> = {
  sm: { box: 'h-8 w-8 rounded-lg', text: 'text-xs', dot: 'h-2.5 w-2.5 -bottom-0.5 -right-0.5 ring-2' },
  md: { box: 'h-9 w-9 rounded-xl', text: 'text-sm', dot: 'h-2.5 w-2.5 -bottom-0.5 -right-0.5 ring-2' },
  lg: { box: 'h-12 w-12 rounded-2xl', text: 'text-base', dot: 'h-3 w-3 -bottom-0.5 -right-0.5 ring-2' },
  xl: { box: 'h-16 w-16 rounded-2xl', text: 'text-xl', dot: 'h-3.5 w-3.5 -bottom-0.5 -right-0.5 ring-[3px]' },
};

interface Props {
  username: string;
  avatar?: string;
  accentColor?: string;
  status?: PresenceStatus;
  showStatus?: boolean;
  speaking?: boolean;
  size?: AvatarSize;
  className?: string;
}

export const Avatar = memo(function Avatar({
  username,
  avatar,
  accentColor,
  status,
  showStatus = false,
  speaking = false,
  size = 'md',
  className = '',
}: Props) {
  const { box, text, dot } = SIZE_CLASSES[size];
  const preset = getAvatarPreset(avatar);
  const isImage = !!avatar && avatar.startsWith('data:image/');
  const initial = (username.trim().slice(0, 1) || '?').toUpperCase();
  const banner = resolveBannerStyle(accentColor);
  const presence = statusMeta(status);

  const ringClass = speaking
    ? 'ring-2 ring-speak shadow-[0_0_12px_rgba(63,214,140,0.35)]'
    : 'ring-1 ring-inset ring-white/10';

  return (
    <span className={`relative inline-flex shrink-0 ${className}`}>
      <span
        className={`flex items-center justify-center overflow-hidden font-semibold select-none ${box} ${text} ${ringClass} ${
          !isImage && !preset && speaking
            ? 'bg-emerald-950 text-speak'
            : !isImage && !preset
              ? 'bg-ink-700 text-white'
              : ''
        }`}
        style={
          preset
            ? { backgroundImage: `linear-gradient(135deg, ${preset.from}, ${preset.to})` }
            : !isImage && !speaking && accentColor
              ? { backgroundImage: banner.gradient }
              : undefined
        }
      >
        {isImage ? (
          <img
            src={avatar}
            alt=""
            className="h-full w-full object-cover"
            draggable={false}
          />
        ) : preset ? (
          <span aria-hidden="true" className="text-white drop-shadow-sm">
            {preset.symbol}
          </span>
        ) : (
          <span aria-hidden="true">{initial}</span>
        )}
      </span>

      {showStatus && (
        <span
          aria-label={presence.label}
          title={presence.label}
          className={`absolute rounded-full ring-ink-900 ${dot} ${presence.dotClass}`}
        />
      )}
    </span>
  );
});
