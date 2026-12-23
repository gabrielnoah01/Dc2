const { copyFile, mkdtemp, unlink, rmdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { run, tauri, targetDirectory } = require('./windows-rust-release.cjs');
const { mainBinaryName, version } = require('../src-tauri/tauri.conf.json');

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('O pacote da Microsoft Store deve ser gerado no Windows x64.');
  }
  for (const variable of ['ONLY_STORE_IDENTITY_NAME', 'ONLY_STORE_PUBLISHER', 'ONLY_STORE_PUBLISHER_DISPLAY_NAME']) {
    if (!process.env[variable]?.trim()) throw new Error('Defina ' + variable + ' com a identidade do Partner Center.');
  }
  await run(process.execPath, ['scripts/make-icon.mjs', '--store']);
  await tauri(['build', '--no-bundle', '--ci']);
  const stage = await mkdtemp(join(tmpdir(), 'only-store-'));
  const executable = mainBinaryName + '.exe';
  try {
    await copyFile(join(targetDirectory, 'release', executable), join(stage, executable));
    await run(process.execPath, [
      resolve('node_modules/electron-builder/cli.js'),
      '--win', 'appx', '--x64', '--prepackaged', stage,
      '--config', 'scripts/windows-store.cjs', '--publish', 'never',
      '--config.extraMetadata.version=' + version,
    ]);
  } finally {
    await unlink(join(stage, executable)).catch(() => {});
    await rmdir(stage).catch(() => {});
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
