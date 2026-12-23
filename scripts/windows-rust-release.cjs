const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { copyFile, mkdir, readFile, readdir, writeFile } = require('node:fs/promises');
const { basename, dirname, join, resolve } = require('node:path');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const defaultConfig = require('../src-tauri/tauri.conf.json');

const releasePage = 'https://github.com/gabrielnoah01/Dc2/releases';
const endpoint = releasePage + '/latest/download/latest.json';
const targetDirectory = resolve(process.env.CARGO_TARGET_DIR || 'src-tauri/target');
const tauriCli = resolve('node_modules/@tauri-apps/cli/tauri.js');

async function run(executable, args, options = {}) {
  const child = spawn(executable, args, { stdio: 'inherit', windowsHide: true, ...options });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${basename(executable)} encerrou com código ${code}.`);
}

function tauri(args, env = {}) {
  return run(process.execPath, [tauriCli, ...args], {
    env: { ...process.env, CARGO_TARGET_DIR: targetDirectory, ...env },
  });
}

function updaterConfig(pubkey, manifestUrl = endpoint) {
  const url = new URL(manifestUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new Error('O manifesto do Only exige HTTPS fora dos testes locais.');
  }
  return {
    pubkey: pubkey.trim(),
    endpoints: [manifestUrl],
    requireSignedVersion: true,
    dangerousInsecureTransportProtocol: url.protocol === 'http:',
    windows: { installMode: 'quiet' },
  };
}

async function buildWindows({ config, signEnv = {}, output, debug = false, signed = false, test = false }) {
  const version = config.version ?? defaultConfig.version;
  const binary = config.mainBinaryName ?? defaultConfig.mainBinaryName;
  const buildArgs = ['build', '--bundles', 'nsis', '--ci', '--config', JSON.stringify(config)];
  if (debug) buildArgs.push('--debug');
  if (test) buildArgs.push('--features', 'tauri/devtools');
  await tauri(buildArgs, signEnv);
  const target = join(targetDirectory, debug ? 'debug' : 'release');
  const bundle = join(target, 'bundle', 'nsis');
  const filenames = await readdir(bundle);
  const name = filenames.find(filename => filename.startsWith(`${config.productName ?? defaultConfig.productName}_${version}_`) && filename.endsWith('-setup.exe'));
  if (!name) throw new Error('O instalador NSIS desta compilação não foi gerado.');

  await mkdir(output, { recursive: true });
  const installer = join(output, `Only-${version}-setup.exe`);
  const portable = join(output, `Only-${version}-portable.exe`);
  await copyFile(join(bundle, name), installer);
  await copyFile(join(target, binary + '.exe'), portable);
  if (signed) await copyFile(join(bundle, name + '.sig'), installer + '.sig');
  return { version, installer, portable };
}

async function writeManifests({ version, installer }, manifestBase, signed) {
  const directory = dirname(installer);
  const filename = basename(installer);
  const releaseDate = new Date().toISOString();
  // These are the same block map and digest formats used by the Electron 0.1.15 updater.
  const { sha512, size } = await buildBlockMap(installer, 'gzip', installer + '.blockmap');
  const legacy = [
    `version: ${version}`,
    'files:',
    `  - url: ${filename}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${filename}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
  await writeFile(join(directory, 'latest.yml'), legacy);
  if (!signed) return;
  const signature = (await readFile(installer + '.sig', 'utf8')).trim();
  const asset = { url: new URL(filename, manifestBase).href, signature };
  // Current Tauri release uses installer-specific targets. Keep the fallback for older clients.
  const platforms = { 'windows-x86_64-nsis': asset, 'windows-x86_64': asset };
  const latest = JSON.stringify({ version, pub_date: releaseDate, platforms }, null, 2) + '\n';
  await writeFile(join(directory, 'latest.json'), latest);
}

async function main() {
  const signed = process.argv.includes('--signed');
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('O pacote do Only deve ser gerado no Windows x64.');
  }
  const pubkey = (process.env.ONLY_UPDATER_PUBLIC_KEY ?? defaultConfig.plugins?.updater?.pubkey ?? '').trim();
  const hasSigningKey = Boolean(
    process.env.TAURI_SIGNING_PRIVATE_KEY?.trim() || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim(),
  );
  if (signed && (!pubkey || !hasSigningKey)) {
    throw new Error('Defina TAURI_SIGNING_PRIVATE_KEY (e ONLY_UPDATER_PUBLIC_KEY, se fora do tauri.conf.json) para o atualizador de produção.');
  }
  const config = signed
    ? { bundle: { createUpdaterArtifacts: true }, plugins: { updater: updaterConfig(pubkey) } }
    : {};
  const output = resolve('release/rust');
  const artifacts = await buildWindows({ config, output, signed });
  if (signed) {
    const tag = process.env.ONLY_RELEASE_TAG ?? artifacts.version;
    if (![artifacts.version, 'v' + artifacts.version].includes(tag)) {
      throw new Error('A tag precisa corresponder à versão do aplicativo.');
    }
    await writeManifests(artifacts, releasePage + '/download/' + tag + '/', true);
  }
  console.log('Artefatos Windows ' + artifacts.version + ' em ' + output);
}

module.exports = { buildWindows, run, tauri, targetDirectory, updaterConfig, writeManifests };

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
