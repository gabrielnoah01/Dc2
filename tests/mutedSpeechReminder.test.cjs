const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MutedSpeechReminder } = require('../dist/shared/mutedSpeechReminder.js');

const interval = 30_000;

test('requer nível sustentado e tolera uma pausa curta entre amostras', () => {
  const reminder = new MutedSpeechReminder();
  assert.equal(reminder.sample(true, 0, interval), false);
  assert.equal(reminder.sample(false, 150, interval), false);
  assert.equal(reminder.sample(false, 300, interval), false);
  assert.equal(reminder.sample(true, 450, interval), false);
  assert.equal(reminder.sample(true, 600, interval), false);
  assert.equal(reminder.sample(false, 750, interval), false);
  assert.equal(reminder.sample(true, 900, interval), true);
});

test('respeita o intervalo mesmo ao alternar o mudo e só avisa quando houver fala', () => {
  const reminder = new MutedSpeechReminder();
  reminder.sample(true, 0, interval);
  reminder.sample(true, 150, interval);
  assert.equal(reminder.sample(true, 300, interval), true);
  reminder.resetSpeech();

  for (let time = 450; time < 30_300; time += 150) {
    assert.equal(reminder.sample(true, time, interval), false);
  }
  assert.equal(reminder.sample(true, 30_300, interval), true);
  for (let time = 30_450; time <= 70_000; time += 150) {
    assert.equal(reminder.sample(false, time, interval), false);
  }
  assert.equal(reminder.sample(true, 70_100, interval), false);
  assert.equal(reminder.sample(true, 70_250, interval), false);
  assert.equal(reminder.sample(true, 70_400, interval), true);
});
