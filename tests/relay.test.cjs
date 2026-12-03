const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join: joinPath } = require('node:path');
const { after, before, test } = require('node:test');
const { WebSocket } = require('ws');
const { createTestHarness } = require('wrangler');
const {
  DOMAIN_RELAY_HOST, RelayFrame, decodeRelayFrame, encodeRelayFrame, hashRelayKey, relayRoomPath,
} = require('../dist/shared/domainRelay.js');
const { buildInviteCode, buildInviteUrl, inviteAddress, parseInvite } = require('../dist/shared/inviteLink.js');
const { ROOM_ENDED_CLOSE_CODE, ROOM_ENDED_REASON } = require('../dist/shared/constants.js');

const harness = createTestHarness({
  workers: [{ configPath: './relay/wrangler.jsonc', secrets: { TURN_KEY_ID: '', TURN_KEY_API_TOKEN: '' } }],
});
const sockets = new Set();
let origin;

before(async () => {
  ({ url: origin } = await harness.listen());
});

after(async () => {
  for (const socket of sockets) socket.terminate();
  await harness.close();
});

const key = () => randomBytes(32).toString('hex');

async function room() {
  const hostKey = key();
  const guestKey = key();
  return { id: await hashRelayKey(hostKey), hostKey, guestKey, guestHash: await hashRelayKey(guestKey) };
}

function connect(id, role, token, guestHash) {
  const url = new URL(relayRoomPath(id, role), origin);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, {
    handshakeTimeout: 4000,
    headers: {
      Host: DOMAIN_RELAY_HOST,
      Authorization: `Bearer ${token}`,
      ...(guestHash ? { 'X-Only-Guest-Hash': guestHash } : {}),
    },
  });
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

async function register({ id, hostKey, guestHash }) {
  const socket = connect(id, 'host', hostKey, guestHash);
  const [greeting, binary] = await once(socket, 'message');
  assert.equal(binary, false);
  assert.deepEqual(JSON.parse(greeting), { iceServers: [] });
  return socket;
}

async function receive(socket) {
  const [data, binary] = await once(socket, 'message');
  assert.equal(binary, true);
  const frame = decodeRelayFrame(data);
  assert.ok(frame);
  return frame;
}

async function join({ id, guestKey }, host) {
  const accepted = receive(host);
  const guest = connect(id, 'guest', guestKey);
  await once(guest, 'open');
  const frame = await accepted;
  assert.equal(frame.kind, RelayFrame.Open);
  return { socket: guest, peer: frame.peer };
}

test('convites do domínio, antigos e links de abertura', async () => {
  const config = JSON.parse(readFileSync(joinPath(__dirname, '../relay/wrangler.jsonc'), 'utf8'));
  assert.deepEqual(config.routes, [{ pattern: DOMAIN_RELAY_HOST, custom_domain: true }]);
  const { id, guestKey } = await room();
  const invite = { host: DOMAIN_RELAY_HOST, port: 443, token: guestKey, secure: true, relayRoom: id };
  assert.deepEqual(parseInvite(buildInviteCode(invite)), invite);
  assert.deepEqual(parseInvite(buildInviteUrl(invite)), invite);
  assert.equal(inviteAddress(invite), `wss://${DOMAIN_RELAY_HOST}${relayRoomPath(id, 'guest')}`);
  assert.equal(parseInvite(buildInviteCode(invite).replace(DOMAIN_RELAY_HOST, 'only.fsociety.city')), null);
  assert.equal(parseInvite(`only://other?room=${id}&token=${guestKey}`), null);
  assert.equal(inviteAddress(parseInvite('127.0.0.1:51820#abc')), 'ws://127.0.0.1:51820');
  assert.equal(inviteAddress(parseInvite('wss://abc.trycloudflare.com#token')), 'wss://abc.trycloudflare.com');

  const page = await fetch(new URL(`/join/${id}`, origin), { headers: { Host: DOMAIN_RELAY_HOST } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Abrir no Only/);
  assert.match(page.headers.get('content-security-policy'), /img-src 'self'/);
  const icon = await fetch(new URL('/only-icon.png', origin));
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

test('autenticação, isolamento, mensagens grandes e reabertura', { timeout: 20_000 }, async () => {
  const a = await room();
  const b = await room();
  await assert.rejects(once(connect(a.id, 'guest', a.guestKey), 'open'), /404/);
  const firstHost = await register(a);
  const secondHost = await register(b);
  await assert.rejects(once(connect(a.id, 'host', a.guestKey, a.guestHash), 'open'), /403/);
  await assert.rejects(once(connect(a.id, 'host', a.hostKey, a.guestHash), 'open'), /409/);
  await assert.rejects(once(connect(a.id, 'guest', b.guestKey), 'open'), /403/);
  const ali = await join(a, firstHost);
  const bia = await join(a, firstHost);
  const cai = await join(b, secondHost);
  assert.notEqual(ali.peer, bia.peer);
  let leaked = false;
  for (const socket of [bia.socket, cai.socket, secondHost]) socket.on('message', () => { leaked = true; });

  const chat = receive(firstHost);
  ali.socket.send('olá do convidado');
  const forwarded = await chat;
  assert.equal(forwarded.kind, RelayFrame.Data);
  assert.equal(forwarded.peer, ali.peer);
  assert.equal(Buffer.from(forwarded.payload).toString(), 'olá do convidado');

  const history = Buffer.from(JSON.stringify({ history: 'a'.repeat(8 * 1024 * 1024) }));
  const reply = once(ali.socket, 'message');
  firstHost.send(encodeRelayFrame(RelayFrame.Data, ali.peer, history));
  const [received, binary] = await reply;
  assert.equal(binary, false);
  assert.deepEqual(received, history);
  firstHost.send(encodeRelayFrame(RelayFrame.Data, randomUUID(), Buffer.from('sem destino')));

  const disconnected = once(bia.socket, 'close');
  firstHost.close();
  assert.equal((await disconnected)[0], 1001);
  assert.equal(leaked, false);
  assert.equal(cai.socket.readyState, WebSocket.OPEN);
  const reopened = await register(a);
  const rejoined = await join(a, reopened);
  assert.notEqual(rejoined.peer, ali.peer);
});

test('sala encerrada avisa os convidados e recusa novas conexões', { timeout: 20_000 }, async () => {
  const active = await room();
  const host = await register(active);
  const guest = await join(active, host);
  const ended = once(guest.socket, 'close');
  host.close(ROOM_ENDED_CLOSE_CODE);
  const [code, reason] = await ended;
  assert.equal(code, ROOM_ENDED_CLOSE_CODE);
  assert.equal(reason.toString(), ROOM_ENDED_REASON);
  await assert.rejects(once(connect(active.id, 'guest', active.guestKey), 'open'), /404/);
});

test('convite de domínio novo mantém o convidado ativo na ponte anterior', { timeout: 30_000 }, async t => {
  const priorOrigin = process.env.ONLY_RELAY_ORIGIN;
  process.env.ONLY_RELAY_ORIGIN = new URL(origin).origin;
  t.after(() => {
    if (priorOrigin === undefined) delete process.env.ONLY_RELAY_ORIGIN;
    else process.env.ONLY_RELAY_ORIGIN = priorOrigin;
  });
  const Module = require('node:module');
  const load = Module._load;
  let DomainHostRelay;
  try {
    Module._load = function (id, ...args) {
      return id === 'electron' ? { app: { isPackaged: false } } : load.call(this, id, ...args);
    };
    ({ DomainHostRelay } = require('../dist/main/network/domainRelay.js'));
  } finally {
    Module._load = load;
  }
  const { HostServer } = require('../dist/main/network/hostServer.js');
  const { PROTOCOL_VERSION } = require('../dist/shared/constants.js');
  const old = await room();
  const fresh = await room();
  const host = new HostServer(old.guestKey, 'Host', {
    onParticipants() {}, onChat() {}, onSignal() {}, onScreenShare() {}, onJoinRequests() {}, onError: assert.fail,
  }, { history: () => [], persist: message => message, attachment: () => null });
  await host.start(0);
  t.after(() => host.stop());
  const { port } = host.server.address();
  const oldRelay = await DomainHostRelay.create(old.hostKey, old.guestKey, port, () => {});
  const freshRelay = await DomainHostRelay.create(fresh.hostKey, fresh.guestKey, port, () => {});
  t.after(() => Promise.all([oldRelay.stop(), freshRelay.stop()]));
  await oldRelay.connect();

  const awaitMessage = (socket, type) => new Promise(resolve => {
    function receiveMessage(data) {
      const message = JSON.parse(data);
      if (message.type !== type) return;
      socket.off('message', receiveMessage);
      resolve(message);
    }
    socket.on('message', receiveMessage);
  });
  const joinRoom = async credentials => {
    const socket = connect(credentials.id, 'guest', credentials.guestKey);
    const admit = awaitMessage(socket, 'join:accepted');
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'join', token: credentials.guestKey, username: 'Convidado',
      protocol: PROTOCOL_VERSION }));
    await admit;
    return socket;
  };

  const existing = await joinRoom(old);
  await freshRelay.connect();
  host.rotateToken(fresh.guestKey);
  const drained = new Promise(resolve => oldRelay.retire(resolve));
  const blocked = connect(old.id, 'guest', old.guestKey);
  const blockedClose = once(blocked, 'close');
  await blockedClose;

  const newcomer = await joinRoom(fresh);
  const existingChat = awaitMessage(existing, 'chat:broadcast');
  const newcomerChat = awaitMessage(newcomer, 'chat:broadcast');
  await host.sendChatFromHost('Continuidade após trocar convite');
  assert.equal((await existingChat).message.id, (await newcomerChat).message.id);

  existing.close();
  await drained;
});
