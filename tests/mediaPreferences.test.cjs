const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mergeSettings, updateAudioSettings } = require('../dist/shared/settings.js');

test('restaura ganho e supressão de cada microfone depois de salvar e reabrir', () => {
  const original = mergeSettings({ audio: { inputVolume: 135, noiseSuppression: false } }).audio;
  const headset = updateAudioSettings(original, { inputDeviceId: 'headset' });
  assert.equal(headset.inputVolume, 100);
  assert.equal(headset.noiseSuppressionLevel, 'medium');

  const adjusted = updateAudioSettings(headset, { inputVolume: 75, noiseSuppressionLevel: 'max' });
  const saved = mergeSettings(JSON.parse(JSON.stringify({ audio: adjusted })));
  const system = updateAudioSettings(saved.audio, { inputDeviceId: '' });
  assert.equal(system.inputVolume, 135);
  assert.equal(system.noiseSuppressionLevel, 'off');
  const restored = updateAudioSettings(system, { inputDeviceId: 'headset' });
  assert.equal(restored.inputVolume, 75);
  assert.equal(restored.noiseSuppressionLevel, 'max');
});
