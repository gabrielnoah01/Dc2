export const MAX_BIO_LENGTH = 190;
export const MAX_STATUS_TEXT_LENGTH = 60;
export const MAX_PRONOUNS_LENGTH = 24;
export const MAX_ACTIVITY_NAME_LENGTH = 64;
export const MAX_ACTIVITY_DETAILS_LENGTH = 120;
/** Limite generoso para avatar WebP 160x160 (normalmente fica entre 5 e 25 KB). */
export const MAX_AVATAR_DATA_URL_LENGTH = 220_000;

export const PRESENCE_STATUSES = ['online', 'away', 'busy', 'invisible'] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];

export const ACTIVITY_KINDS = ['playing', 'listening', 'watching', 'creating'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface UserActivity {
  kind: ActivityKind;
  name: string;
  details?: string;
  startedAt?: number;
}

export interface LocalActivityState {
  primary: UserActivity | null;
  music: UserActivity | null;
}

export interface ParticipantProfile {
  avatar?: string;
  bio?: string;
  customStatus?: string;
  pronouns?: string;
  status?: PresenceStatus;
  accentColor?: string;
}

export interface ProfileSettings {
  avatar: string;
  bio: string;
  customStatus: string;
  pronouns: string;
  status: PresenceStatus;
  accentColor: string;
  shareActivity: boolean;
  shareMusic: boolean;
}

export interface AccentPreset {
  id: string;
  label: string;
  color: string;
  from: string;
  to: string;
}

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: 'indigo', label: 'Índigo', color: '#637bff', from: '#394ba8', to: '#1b2244' },
  { id: 'violet', label: 'Violeta', color: '#9b7bff', from: '#5b37b8', to: '#231942' },
  { id: 'cyan', label: 'Ciano', color: '#22d3ee', from: '#0e7490', to: '#122938' },
  { id: 'emerald', label: 'Esmeralda', color: '#34d399', from: '#0f7656', to: '#112e2a' },
  { id: 'rose', label: 'Rosa', color: '#fb7185', from: '#9f1d45', to: '#361426' },
  { id: 'amber', label: 'Âmbar', color: '#fbbf24', from: '#9a580a', to: '#352212' },
  { id: 'crimson', label: 'Rubi', color: '#f87171', from: '#991b1b', to: '#33151c' },
  { id: 'slate', label: 'Grafite', color: '#94a3b8', from: '#334155', to: '#171e2c' },
];

export interface AvatarPreset {
  id: string;
  label: string;
  from: string;
  to: string;
  symbol: string;
}

export const AVATAR_PRESETS: readonly AvatarPreset[] = [
  { id: 'preset:aurora', label: 'Aurora', from: '#5c7cfa', to: '#22d3ee', symbol: '✦' },
  { id: 'preset:nebula', label: 'Nebulosa', from: '#9333ea', to: '#ec4899', symbol: '◈' },
  { id: 'preset:forest', label: 'Floresta', from: '#10b981', to: '#0f766e', symbol: '❖' },
  { id: 'preset:sunset', label: 'Pôr do sol', from: '#f97316', to: '#e11d48', symbol: '☀' },
  { id: 'preset:midnight', label: 'Meia-noite', from: '#1d4ed8', to: '#312e81', symbol: '☾' },
  { id: 'preset:volt', label: 'Volt', from: '#eab308', to: '#22c55e', symbol: '⚡' },
  { id: 'preset:sakura', label: 'Sakura', from: '#f472b6', to: '#818cf8', symbol: '✿' },
  { id: 'preset:crimson', label: 'Rubi', from: '#ef4444', to: '#7f1d1d', symbol: '♦' },
];

export const DEFAULT_PROFILE_SETTINGS: ProfileSettings = {
  avatar: '',
  bio: '',
  customStatus: '',
  pronouns: '',
  status: 'online',
  accentColor: 'indigo',
  shareActivity: true,
  shareMusic: true,
};

const VALID_PRESET_IDS = new Set(AVATAR_PRESETS.map((preset) => preset.id));
const VALID_ACCENT_IDS = new Set(ACCENT_PRESETS.map((preset) => preset.id));
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const AVATAR_DATA_URL = /^data:image\/(webp|png|jpeg);base64,[a-z0-9+/=]+$/i;

export function isValidAvatar(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (VALID_PRESET_IDS.has(value)) return true;
  return value.length <= MAX_AVATAR_DATA_URL_LENGTH && AVATAR_DATA_URL.test(value);
}

export function isValidAccentColor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return VALID_ACCENT_IDS.has(value) || HEX_COLOR.test(value);
}

export function isValidStatus(value: unknown): value is PresenceStatus {
  return typeof value === 'string' && (PRESENCE_STATUSES as readonly string[]).includes(value);
}

export function isValidActivityKind(value: unknown): value is ActivityKind {
  return typeof value === 'string' && (ACTIVITY_KINDS as readonly string[]).includes(value);
}

export function cleanSingleLine(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function cleanBio(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_BIO_LENGTH);
}

export function sanitizeProfileSettings(
  stored: unknown,
  fallback: ProfileSettings = DEFAULT_PROFILE_SETTINGS,
): ProfileSettings {
  const source = (stored && typeof stored === 'object' ? stored : {}) as Partial<ProfileSettings>;
  return {
    avatar: isValidAvatar(source.avatar) ? source.avatar : fallback.avatar,
    bio:
      typeof source.bio === 'string'
        ? source.bio.replace(/\r\n/g, '\n').replace(/\r/g, '\n').slice(0, MAX_BIO_LENGTH)
        : fallback.bio,
    customStatus:
      typeof source.customStatus === 'string'
        ? source.customStatus.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_STATUS_TEXT_LENGTH)
        : fallback.customStatus,
    pronouns:
      typeof source.pronouns === 'string'
        ? source.pronouns.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_PRONOUNS_LENGTH)
        : fallback.pronouns,
    status: isValidStatus(source.status) ? source.status : fallback.status,
    accentColor: isValidAccentColor(source.accentColor) ? source.accentColor : fallback.accentColor,
    shareActivity: typeof source.shareActivity === 'boolean' ? source.shareActivity : fallback.shareActivity,
    shareMusic: typeof source.shareMusic === 'boolean' ? source.shareMusic : fallback.shareMusic,
  };
}

export function sanitizeParticipantProfile(input: unknown): ParticipantProfile {
  if (!input || typeof input !== 'object') return {};
  const source = input as Partial<ParticipantProfile>;
  const profile: ParticipantProfile = {};
  if (isValidAvatar(source.avatar) && source.avatar) profile.avatar = source.avatar;
  const bio = cleanBio(source.bio);
  if (bio) profile.bio = bio;
  const customStatus = cleanSingleLine(source.customStatus, MAX_STATUS_TEXT_LENGTH);
  if (customStatus) profile.customStatus = customStatus;
  const pronouns = cleanSingleLine(source.pronouns, MAX_PRONOUNS_LENGTH);
  if (pronouns) profile.pronouns = pronouns;
  if (isValidStatus(source.status)) profile.status = source.status;
  if (isValidAccentColor(source.accentColor)) profile.accentColor = source.accentColor;
  return profile;
}

export function sanitizeActivity(input: unknown): UserActivity | null {
  if (!input || typeof input !== 'object') return null;
  const source = input as Partial<UserActivity>;
  if (!isValidActivityKind(source.kind)) return null;
  const name = cleanSingleLine(source.name, MAX_ACTIVITY_NAME_LENGTH);
  if (!name) return null;
  const details = cleanSingleLine(source.details, MAX_ACTIVITY_DETAILS_LENGTH);
  const startedAt =
    typeof source.startedAt === 'number' && Number.isFinite(source.startedAt) && source.startedAt > 0
      ? Math.round(source.startedAt)
      : undefined;
  return {
    kind: source.kind,
    name,
    ...(details ? { details } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
}

export function toWireProfile(settings: ProfileSettings): ParticipantProfile {
  return sanitizeParticipantProfile({
    avatar: settings.avatar,
    bio: settings.bio,
    customStatus: settings.customStatus,
    pronouns: settings.pronouns,
    status: settings.status,
    accentColor: settings.accentColor,
  });
}

export function getAvatarPreset(value?: string): AvatarPreset | undefined {
  if (!value) return undefined;
  return AVATAR_PRESETS.find((preset) => preset.id === value);
}

export function resolveBannerStyle(accentColor?: string): { color: string; gradient: string } {
  const preset = ACCENT_PRESETS.find((item) => item.id === accentColor);
  if (preset) {
    return {
      color: preset.color,
      gradient: `linear-gradient(135deg, ${preset.from}, ${preset.to})`,
    };
  }
  if (accentColor && HEX_COLOR.test(accentColor)) {
    return {
      color: accentColor,
      gradient: `linear-gradient(135deg, ${accentColor}cc, #151a2c)`,
    };
  }
  const fallback = ACCENT_PRESETS[0];
  return {
    color: fallback.color,
    gradient: `linear-gradient(135deg, ${fallback.from}, ${fallback.to})`,
  };
}

export function statusMeta(status: PresenceStatus = 'online'): {
  label: string;
  dotClass: string;
  description: string;
} {
  switch (status) {
    case 'busy':
      return {
        label: 'Ocupado',
        dotClass: 'bg-rose-500',
        description: 'Mostra que você prefere não ser interrompido',
      };
    case 'away':
      return {
        label: 'Ausente',
        dotClass: 'bg-amber-400',
        description: 'Mostra que você pode demorar para responder',
      };
    case 'invisible':
      return {
        label: 'Invisível',
        dotClass: 'bg-slate-500',
        description: 'Aparece como offline na lista da sala',
      };
    default:
      return {
        label: 'Online',
        dotClass: 'bg-speak',
        description: 'Disponível para conversar',
      };
  }
}

export function activityVerb(kind: ActivityKind): string {
  switch (kind) {
    case 'playing':
      return 'Jogando';
    case 'listening':
      return 'Ouvindo';
    case 'watching':
      return 'Assistindo';
    case 'creating':
      return 'Usando';
  }
}

export function formatActivityLine(activity: UserActivity): string {
  const prefix = activityVerb(activity.kind);
  return `${prefix} ${activity.name}`;
}

export function formatElapsed(startedAt?: number, now = Date.now()): string | null {
  if (!startedAt || startedAt <= 0 || startedAt > now) return null;
  const totalMinutes = Math.floor((now - startedAt) / 60_000);
  if (totalMinutes < 1) return 'agora mesmo';
  if (totalMinutes < 60) return `há ${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `há ${hours}h ${minutes}m` : `há ${hours}h`;
}
