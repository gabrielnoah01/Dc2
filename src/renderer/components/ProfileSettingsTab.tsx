import { useEffect, useRef, useState } from 'react';
import { MAX_USERNAME_LENGTH } from '@shared/constants';
import {
  ACCENT_PRESETS,
  AVATAR_PRESETS,
  formatActivityLine,
  MAX_BIO_LENGTH,
  MAX_PRONOUNS_LENGTH,
  MAX_STATUS_TEXT_LENGTH,
  PRESENCE_STATUSES,
  statusMeta,
  toWireProfile,
  type PresenceStatus,
} from '@shared/profile';
import { useSettings } from '../state/settings';
import { useLocalActivity } from '../state/activity';
import { compressAvatar } from '../image';
import { Row, Section, Toggle } from './controls';
import { Avatar } from './Avatar';
import { ActivityIcon, ProfileCard } from './ProfileCard';
import { Icon } from './Icons';

export function ProfileSettingsTab() {
  const settings = useSettings((s) => s.settings);
  const save = useSettings((s) => s.save);
  const localActivity = useLocalActivity((s) => s.activity);
  const refreshActivity = useLocalActivity((s) => s.refresh);

  const { profile, app } = settings;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [bioDraft, setBioDraft] = useState(profile.bio);
  const [statusDraft, setStatusDraft] = useState(profile.customStatus);
  const [pronounsDraft, setPronounsDraft] = useState(profile.pronouns);

  useEffect(() => {
    setBioDraft(profile.bio);
  }, [profile.bio]);
  useEffect(() => {
    setStatusDraft(profile.customStatus);
  }, [profile.customStatus]);
  useEffect(() => {
    setPronounsDraft(profile.pronouns);
  }, [profile.pronouns]);

  useEffect(() => {
    if (
      bioDraft === profile.bio &&
      statusDraft === profile.customStatus &&
      pronounsDraft === profile.pronouns
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void save({
        profile: {
          bio: bioDraft,
          customStatus: statusDraft,
          pronouns: pronounsDraft,
        },
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [bioDraft, statusDraft, pronounsDraft, profile.bio, profile.customStatus, profile.pronouns, save]);

  function flushTextFields() {
    const nextBio = bioDraft.trim();
    const nextStatus = statusDraft.trim();
    const nextPronouns = pronounsDraft.trim();
    setBioDraft(nextBio);
    setStatusDraft(nextStatus);
    setPronounsDraft(nextPronouns);
    if (
      nextBio !== profile.bio ||
      nextStatus !== profile.customStatus ||
      nextPronouns !== profile.pronouns
    ) {
      void save({
        profile: {
          bio: nextBio,
          customStatus: nextStatus,
          pronouns: nextPronouns,
        },
      });
    }
  }

  async function handleAvatarUpload(file: File | undefined) {
    if (!file) return;
    setAvatarBusy(true);
    setAvatarError(null);
    try {
      const dataUrl = await compressAvatar(file);
      await save({ profile: { avatar: dataUrl } });
    } catch (problem) {
      setAvatarError(problem instanceof Error ? problem.message : 'Não foi possível carregar o avatar.');
    } finally {
      setAvatarBusy(false);
    }
  }

  async function handleRefreshActivity() {
    setRefreshing(true);
    try {
      await refreshActivity();
    } finally {
      setRefreshing(false);
    }
  }

  const hideActivity = profile.status === 'invisible';
  const customHex = /^#[0-9a-f]{6}$/i.test(profile.accentColor) ? profile.accentColor : '#637bff';

  return (
    <>
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_19rem] md:items-start">
        <div className="flex flex-col gap-4">
          <Section
            title="Avatar"
            hint="Envie uma imagem do seu PC (PNG, JPG ou WebP) ou escolha um dos estilos prontos."
          >
            <div className="flex flex-wrap items-center gap-3">
              <Avatar
                username={app.username || 'Only'}
                avatar={profile.avatar}
                accentColor={profile.accentColor}
                status={profile.status}
                showStatus
                size="lg"
              />
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(event) => {
                  void handleAvatarUpload(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn-primary px-3.5 py-2 text-xs"
                disabled={avatarBusy}
                onClick={() => fileRef.current?.click()}
              >
                <Icon.upload size={14} />
                {avatarBusy ? 'Preparando…' : 'Escolher imagem'}
              </button>
              {profile.avatar && (
                <button
                  type="button"
                  className="btn-ghost px-3 py-2 text-xs"
                  onClick={() => void save({ profile: { avatar: '' } })}
                >
                  Usar inicial
                </button>
              )}
            </div>

            {avatarError && (
              <p role="alert" className="text-xs text-amber-300">
                {avatarError}
              </p>
            )}

            <div>
              <p className="mb-2 text-xs font-medium text-slate-400">Avatares prontos</p>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
                {AVATAR_PRESETS.map((preset) => {
                  const selected = profile.avatar === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      title={preset.label}
                      aria-label={`Avatar ${preset.label}`}
                      aria-pressed={selected}
                      onClick={() => void save({ profile: { avatar: preset.id } })}
                      className={`flex h-10 w-10 items-center justify-center rounded-xl text-base text-white transition-transform hover:scale-105 ${
                        selected ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-900' : 'ring-1 ring-white/15'
                      }`}
                      style={{ backgroundImage: `linear-gradient(135deg, ${preset.from}, ${preset.to})` }}
                    >
                      {preset.symbol}
                    </button>
                  );
                })}
              </div>
            </div>
          </Section>

          <Section title="Identidade e bio">
            <Row label="Nome de exibição" hint="Como os outros participantes veem você na sala">
              <input
                className="field w-52"
                value={app.username}
                maxLength={MAX_USERNAME_LENGTH}
                placeholder="como os outros vão te ver"
                onChange={(event) => void save({ app: { username: event.target.value } })}
              />
            </Row>

            <Row label="Pronomes" hint="Opcional — aparece ao lado do seu nome no cartão">
              <input
                className="field w-52"
                value={pronounsDraft}
                maxLength={MAX_PRONOUNS_LENGTH}
                placeholder="ex.: ele/dele, ela/dela"
                onChange={(event) => setPronounsDraft(event.target.value)}
                onBlur={flushTextFields}
              />
            </Row>

            <Row label="Status personalizado" hint="Frase curta exibida na lista de pessoas e no cartão">
              <div className="flex w-52 flex-col gap-1">
                <input
                  className="field"
                  value={statusDraft}
                  maxLength={MAX_STATUS_TEXT_LENGTH}
                  placeholder="ex.: Bora jogar?"
                  onChange={(event) => setStatusDraft(event.target.value)}
                  onBlur={flushTextFields}
                />
                <span className="text-right text-[10px] tabular-nums text-slate-500">
                  {statusDraft.length}/{MAX_STATUS_TEXT_LENGTH}
                </span>
              </div>
            </Row>

            <div className="settings-row flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between">
                <label htmlFor="only-profile-bio" className="text-sm font-medium text-slate-200">
                  Bio / Sobre mim
                </label>
                <span className="text-[11px] tabular-nums text-slate-500">
                  {bioDraft.length}/{MAX_BIO_LENGTH}
                </span>
              </div>
              <textarea
                id="only-profile-bio"
                rows={3}
                maxLength={MAX_BIO_LENGTH}
                value={bioDraft}
                placeholder="Conte um pouco sobre você, seus jogos favoritos ou cole um link…"
                onChange={(event) => setBioDraft(event.target.value)}
                onBlur={flushTextFields}
                className="field resize-none leading-relaxed"
              />
              <p className="text-xs text-slate-400">
                Links na bio também ficam clicáveis para quem abrir seu perfil.
              </p>
            </div>
          </Section>
        </div>

        <div className="md:sticky md:top-0">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            Prévia do cartão
          </p>
          <ProfileCard
            username={app.username || 'Seu nome'}
            profile={toWireProfile({
              ...profile,
              bio: bioDraft,
              customStatus: statusDraft,
              pronouns: pronounsDraft,
            })}
            activity={hideActivity ? null : localActivity.primary}
            listening={hideActivity ? null : localActivity.music}
            isSelf
          />
        </div>
      </div>

      <Section
        title="Status de presença"
        hint="Aparece no canto do seu avatar. No modo Invisível sua atividade detectada não é compartilhada."
      >
        <div className="grid gap-2 sm:grid-cols-2">
          {PRESENCE_STATUSES.map((value: PresenceStatus) => {
            const meta = statusMeta(value);
            const selected = profile.status === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                onClick={() => void save({ profile: { status: value } })}
                className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
                  selected
                    ? 'border-accent/60 bg-accent-soft'
                    : 'border-ink-700 bg-ink-800/70 hover:border-ink-500'
                }`}
              >
                <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${meta.dotClass}`} />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-slate-100">{meta.label}</span>
                  <span className="mt-0.5 block text-xs text-slate-400">{meta.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      <Section
        title="Banner e cor do cartão"
        hint="Personaliza o topo do seu cartão de perfil e o fundo quando você usa avatar por inicial."
      >
        <div className="flex flex-wrap items-center gap-2.5">
          {ACCENT_PRESETS.map((preset) => {
            const selected = profile.accentColor === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                title={preset.label}
                aria-label={`Cor ${preset.label}`}
                aria-pressed={selected}
                onClick={() => void save({ profile: { accentColor: preset.id } })}
                className={`flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs transition-all ${
                  selected
                    ? 'border-white/70 bg-ink-700 font-semibold text-white'
                    : 'border-ink-700 bg-ink-800 text-slate-300 hover:border-ink-500'
                }`}
              >
                <span
                  className="h-3.5 w-3.5 rounded-full ring-1 ring-white/25"
                  style={{ backgroundImage: `linear-gradient(135deg, ${preset.color}, ${preset.from})` }}
                />
                {preset.label}
              </button>
            );
          })}

          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-ink-700 bg-ink-800 px-3 py-1.5 text-xs text-slate-300 transition-colors hover:border-ink-500">
            <input
              type="color"
              value={customHex}
              onChange={(event) => void save({ profile: { accentColor: event.target.value } })}
              className="h-4 w-4 cursor-pointer rounded border-0 bg-transparent p-0"
            />
            <span>Cor livre</span>
          </label>
        </div>
      </Section>

      <Section
        title="Atividade detectada"
        hint="Detecta automaticamente jogos famosos (Roblox, VALORANT, Minecraft, CS2, League of Legends, GTA V, FiveM, Fortnite e mais de 100 títulos), apps criativos e música no Spotify."
      >
        <Row
          label="Mostrar o que estou jogando ou usando"
          hint="Compartilha automaticamente o jogo ou programa aberto com quem está na sala"
        >
          <Toggle
            ariaLabel="Mostrar o que estou jogando ou usando"
            value={profile.shareActivity}
            onChange={(shareActivity) => void save({ profile: { shareActivity } })}
          />
        </Row>

        <Row
          label="Mostrar música que estou ouvindo"
          hint="Exibe a faixa atual do Spotify, YouTube Music, TIDAL, Deezer ou Apple Music"
        >
          <Toggle
            ariaLabel="Mostrar música que estou ouvindo"
            value={profile.shareMusic}
            onChange={(shareMusic) => void save({ profile: { shareMusic } })}
          />
        </Row>

        <div className="settings-row flex items-center justify-between gap-3 rounded-xl bg-ink-800/80 p-3 ring-1 ring-inset ring-ink-700">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-slate-400">Detectado agora no seu PC</p>
            {hideActivity ? (
              <p className="mt-0.5 text-xs text-slate-400">
                Oculto porque seu status está como Invisível.
              </p>
            ) : localActivity.primary || localActivity.music ? (
              <div className="mt-1 flex flex-col gap-1">
                {localActivity.primary && (
                  <p className="flex items-center gap-1.5 truncate text-xs font-medium text-slate-100">
                    <ActivityIcon kind={localActivity.primary.kind} size={13} className="shrink-0 text-accent" />
                    <span className="truncate">
                      {formatActivityLine(localActivity.primary)}
                      {localActivity.primary.details ? ` · ${localActivity.primary.details}` : ''}
                    </span>
                  </p>
                )}
                {localActivity.music && (
                  <p className="flex items-center gap-1.5 truncate text-xs font-medium text-emerald-300">
                    <ActivityIcon kind={localActivity.music.kind} size={13} className="shrink-0" />
                    <span className="truncate">
                      {formatActivityLine(localActivity.music)}
                      {localActivity.music.details ? ` · ${localActivity.music.details}` : ''}
                    </span>
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-0.5 text-xs text-slate-400">
                {profile.shareActivity || profile.shareMusic
                  ? 'Nenhum jogo, música ou app conhecido detectado no momento.'
                  : 'Detecção desativada.'}
              </p>
            )}
          </div>

          <button
            type="button"
            className="btn-ghost shrink-0 px-2.5 py-1.5 text-xs"
            disabled={refreshing}
            onClick={() => void handleRefreshActivity()}
          >
            <Icon.refresh size={13} className={refreshing ? 'animate-spin-slow' : ''} />
            Atualizar
          </button>
        </div>
      </Section>
    </>
  );
}
