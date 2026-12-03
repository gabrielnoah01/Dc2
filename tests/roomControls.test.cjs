const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { WebSocket } = require('ws');
const { HostServer } = require('../dist/main/network/hostServer.js');
const { PROTOCOL_VERSION, KICKED_CLOSE_CODE } = require('../dist/shared/constants.js');

async function until(check) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  throw new Error('A sala não respondeu dentro do prazo.');
}

test('respostas e fixadas são canônicas, e a troca de convite preserva quem já entrou', async t => {
  const saved = [];
  const events = {
    onParticipants() {}, onScreenShare() {}, onJoinRequests() {}, onSignal() {},
    onChat() {}, onError: error => assert.fail(error),
  };
  const archive = {
    persist(message) { saved.push(message); return message; },
    history: () => saved,
    search: async ({ anchor }) => ({ messages: saved.filter(row => row.id === anchor), since: 0 }),
    attachment: () => null,
  };
  const host = new HostServer('old-token', 'Anfitrião', events, archive);
  await host.start(0);
  t.after(() => host.stop());
  const { port } = host.server.address();

  async function join(token, username) {
    const socket = new WebSocket('ws://127.0.0.1:' + port);
    const queue = [];
    const closed = once(socket, 'close');
    socket.on('message', bytes => queue.push(JSON.parse(bytes)));
    t.after(() => socket.terminate());
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'join', token, username, protocol: PROTOCOL_VERSION }));
    const read = (type, predicate = () => true) => until(() => {
      const index = queue.findIndex(message => message.type === type && predicate(message));
      return index < 0 ? null : queue.splice(index, 1)[0];
    });
    return { socket, read, closed };
  }

  const guest = await join('old-token', 'Primeiro');
  const admission = await guest.read('join:accepted');
  await host.sendChatFromHost('Mensagem original');
  const original = (await guest.read('chat:broadcast')).message;
  guest.socket.send(JSON.stringify({ type: 'chat:send', text: 'Resposta', replyTo: original.id,
    reply: { id: 'inventado', username: 'Nome falso', text: 'Texto falso' } }));
  const reply = (await guest.read('chat:broadcast')).message;
  assert.deepEqual(reply.reply, { id: original.id, username: 'Anfitrião', text: 'Mensagem original' });
  assert.equal(saved.at(-1).id, reply.id);

  assert.equal(await host.setPin(reply.id), true);
  assert.equal((await guest.read('chat:pin', value => value.message)).message.id, reply.id);
  guest.socket.send(JSON.stringify({ type: 'chat:pin', message: null }));
  host.rotateToken('new-token');
  await host.sendChatFromHost('A sala segue aberta');
  assert.equal((await guest.read('chat:broadcast')).message.text, 'A sala segue aberta');

  const rejected = await join('old-token', 'Recusado');
  await rejected.read('join:rejected');
  const newcomer = await join('new-token', 'Segundo');
  await newcomer.read('join:accepted');
  assert.equal((await newcomer.read('chat:pin')).message.id, reply.id);
  assert.equal(await host.setPin(null), true);
  assert.equal((await newcomer.read('chat:pin')).message, null);

  assert.equal(host.kick(admission.selfId), true);
  assert.match((await guest.read('room:kicked')).reason, /removeu/);
  assert.equal((await guest.closed)[0], KICKED_CLOSE_CODE);
  assert.equal(host.kick(host.hostId), false);
});
