const assert = require('node:assert/strict');
const { test } = require('node:test');

const { parseChatLinks, isSafeExternalUrl } = require('../dist/shared/chatLinks.js');
const {
  sanitizeProfileSettings,
  sanitizeParticipantProfile,
  sanitizeActivity,
  formatActivityLine,
  DEFAULT_PROFILE_SETTINGS,
} = require('../dist/shared/profile.js');
const { mergeSettings } = require('../dist/shared/settings.js');

test('parseChatLinks reconhece http, https e www sem engolir pontuação final', () => {
  const segments = parseChatLinks(
    'Olha isso https://example.com/jogo?a=1&b=2, e também www.roblox.com/games! E (https://pt.wikipedia.org/wiki/Rust_(linguagem)).',
  );
  const links = segments.filter((s) => s.kind === 'link');
  assert.deepEqual(links, [
    {
      kind: 'link',
      text: 'https://example.com/jogo?a=1&b=2',
      href: 'https://example.com/jogo?a=1&b=2',
    },
    {
      kind: 'link',
      text: 'www.roblox.com/games',
      href: 'https://www.roblox.com/games',
    },
    {
      kind: 'link',
      text: 'https://pt.wikipedia.org/wiki/Rust_(linguagem)',
      href: 'https://pt.wikipedia.org/wiki/Rust_(linguagem)',
    },
  ]);
});

test('parseChatLinks ignora esquemas perigosos e domínios incompletos', () => {
  const unsafe = parseChatLinks('javascript:alert(1) file:///C:/Windows data:text/html,hi www.sóumaparte');
  assert.equal(unsafe.some((s) => s.kind === 'link'), false);
  assert.equal(isSafeExternalUrl('https://only.app'), true);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
});

test('profile sanitization valida avatar, bio, status, cor e atividade', () => {
  const merged = mergeSettings({ app: { username: 'Ana' } });
  assert.deepEqual(merged.profile, DEFAULT_PROFILE_SETTINGS);

  const sanitized = sanitizeProfileSettings({
    avatar: 'preset:aurora',
    bio: 'Jogando todo dia\nhttps://example.com',
    customStatus: 'Bora squad',
    pronouns: 'ela/dela',
    status: 'busy',
    accentColor: '#ff5500',
    shareActivity: true,
    shareMusic: false,
  });
  assert.equal(sanitized.avatar, 'preset:aurora');
  assert.equal(sanitized.status, 'busy');
  assert.equal(sanitized.accentColor, '#ff5500');
  assert.equal(sanitized.shareMusic, false);

  const rejected = sanitizeParticipantProfile({
    avatar: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    status: 'invalido',
    accentColor: 'url(evil)',
    bio: 'ok',
  });
  assert.equal(rejected.avatar, undefined);
  assert.equal(rejected.status, undefined);
  assert.equal(rejected.accentColor, undefined);
  assert.equal(rejected.bio, 'ok');

  const activity = sanitizeActivity({
    kind: 'playing',
    name: 'Roblox',
    startedAt: 1700000000000,
  });
  assert.equal(formatActivityLine(activity), 'Jogando Roblox');
  assert.equal(sanitizeActivity({ kind: 'hacking', name: 'x' }), null);
});
