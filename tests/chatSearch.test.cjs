const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

test('busca no disco respeita o início do histórico, limita resultados e retorna contexto', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'only-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const load = Module._load;
  let archive;
  try {
    Module._load = function (id, ...args) {
      return id === 'electron' ? { app: { getPath: () => dir } } : load.call(this, id, ...args);
    };
    archive = require('../dist/main/chatStore.js');
  } finally {
    Module._load = load;
  }
  archive.openConversation({});
  t.after(() => archive.closeConversation());
  assert.deepEqual((await archive.searchConversation({ text: 'linha' }, 0)).messages, []);
  for (let i = 0; i < 85; i++) {
    archive.appendMessage({ id: String(i), username: 'João', fromId: 'a', text: 'Anotação ' + i, ts: Math.floor(i / 2) });
  }
  const recent = await archive.searchConversation({ text: 'joao' }, 0);
  assert.equal(recent.messages.length, 60);
  assert.equal(recent.messages[0].id, '25');
  const allowed = await archive.searchConversation({ text: 'anotacao' }, 30, '61');
  assert.equal(allowed.messages[0].id, '61');
  const around = await archive.searchConversation({ text: '', anchor: '67' }, 30, '61');
  assert.deepEqual(around.messages.map(m => m.id), Array.from({ length: 17 }, (_, i) => String(61 + i)));
  const unavailable = await archive.searchConversation({ text: '', anchor: '60' }, 30, '61');
  assert.deepEqual(unavailable.messages, []);
});
