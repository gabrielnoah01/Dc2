import { memo, useEffect, useState, type ReactNode } from 'react';
import {
  formatActivityLine,
  formatElapsed,
  resolveBannerStyle,
  statusMeta,
  type ParticipantProfile,
  type UserActivity,
} from '@shared/profile';
import { Avatar } from './Avatar';
import { ChatText } from './ChatText';
import { Icon } from './Icons';

interface Props {
  username: string;
  profile?: ParticipantProfile;
  activity?: UserActivity | null;
  listening?: UserActivity | null;
  isHost?: boolean;
  isSelf?: boolean;
  speaking?: boolean;
  clipBuffer?: boolean;
  footer?: ReactNode;
  className?: string;
}

export const ProfileCard = memo(function ProfileCard({
  username,
  profile,
  activity,
  listening,
  isHost = false,
  isSelf = false,
  speaking = false,
  clipBuffer = false,
  footer,
  className = '',
}: Props) {
  const banner = resolveBannerStyle(profile?.accentColor);
  const status = statusMeta(profile?.status ?? 'online');
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!activity?.startedAt && !listening?.startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [activity?.startedAt, listening?.startedAt]);

  return (
    <div
      className={`overflow-hidden rounded-2xl border border-ink-600 bg-ink-900 shadow-pop ${className}`}
    >
      <div
        className="relative h-16 w-full"
        style={{ backgroundImage: banner.gradient }}
      >
        <div
          className="absolute inset-0 opacity-20"
          style={{
            backgroundImage:
              'radial-gradient(circle at 85% 20%, rgba(255,255,255,0.45), transparent 55%)',
          }}
        />
      </div>

      <div className="px-4 pb-4">
        <div className="-mt-8 mb-2.5 flex items-end justify-between gap-2">
          <div className="rounded-[1.15rem] bg-ink-900 p-1">
            <Avatar
              username={username}
              avatar={profile?.avatar}
              accentColor={profile?.accentColor}
              status={profile?.status ?? 'online'}
              showStatus
              speaking={speaking}
              size="xl"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-1.5 pb-1">
            {isHost && (
              <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                Host
              </span>
            )}
            {isSelf && (
              <span className="rounded-md bg-ink-700 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                Você
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h3 className="truncate text-base font-semibold text-white">
            {username || 'Seu nome'}
          </h3>
          {profile?.pronouns && (
            <span className="rounded bg-ink-800 px-1.5 py-0.5 text-[11px] text-slate-400">
              {profile.pronouns}
            </span>
          )}
        </div>

        <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
          <span className={`h-2 w-2 rounded-full ${status.dotClass}`} />
          <span>{status.label}</span>
          {profile?.customStatus && (
            <>
              <span className="text-ink-500">·</span>
              <span className="min-w-0 truncate text-slate-300">{profile.customStatus}</span>
            </>
          )}
        </div>

        {clipBuffer && (
          <p className="mt-2 rounded-lg bg-red-950/50 px-2.5 py-1.5 text-[11px] text-red-200 ring-1 ring-inset ring-red-900/50">
            Buffer de clipes ativo neste dispositivo
          </p>
        )}

        {(activity || listening) && (
          <div className="mt-3 flex flex-col gap-2">
            {activity && <ActivityBadge activity={activity} now={now} />}
            {listening && <ActivityBadge activity={listening} now={now} />}
          </div>
        )}

        {profile?.bio && (
          <div className="mt-3 rounded-xl bg-ink-800/80 p-3 ring-1 ring-inset ring-ink-700">
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Sobre mim
            </p>
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-200">
              <ChatText text={profile.bio} />
            </p>
          </div>
        )}

        {footer && (
          <div className="mt-3 border-t border-ink-700 pt-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
});

export function ActivityIcon({ kind, size = 14, className }: {
  kind: UserActivity['kind'];
  size?: number;
  className?: string;
}) {
  switch (kind) {
    case 'playing':
      return <Icon.gamepad size={size} className={className} />;
    case 'listening':
      return <Icon.music size={size} className={className} />;
    case 'watching':
      return <Icon.play size={size} className={className} />;
    case 'creating':
      return <Icon.sparkles size={size} className={className} />;
  }
}

function ActivityBadge({ activity, now }: { activity: UserActivity; now: number }) {
  const elapsed = formatElapsed(activity.startedAt, now);
  const isSpotify = activity.kind === 'listening' && activity.name.toLowerCase() === 'spotify';

  return (
    <div
      className={`flex items-start gap-2.5 rounded-xl p-2.5 ring-1 ring-inset ${
        isSpotify
          ? 'bg-emerald-950/40 ring-emerald-700/40'
          : 'bg-ink-800/90 ring-ink-700'
      }`}
    >
      <span
        className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
          isSpotify
            ? 'bg-emerald-500/20 text-emerald-300'
            : activity.kind === 'playing'
              ? 'bg-accent-soft text-accent'
              : 'bg-ink-700 text-slate-200'
        }`}
      >
        <ActivityIcon kind={activity.kind} size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold text-slate-100">
          {formatActivityLine(activity)}
        </p>
        {activity.details && (
          <p className="truncate text-[11px] text-slate-300" title={activity.details}>
            {activity.details}
          </p>
        )}
        {elapsed && (
          <p className="mt-0.5 text-[10px] text-slate-400">{elapsed}</p>
        )}
      </div>
    </div>
  );
}
