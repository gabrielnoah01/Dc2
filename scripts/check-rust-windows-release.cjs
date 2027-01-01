const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { createReadStream } = require('node:fs');
const { access, mkdir, mkdtemp, readFile, stat, unlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { buildWindows, tauri, updaterConfig, writeManifests } = require('./windows-rust-release.cjs');
const { version } = require('../src-tauri/tauri.conf.json');

const username = 'Preferências da versão anterior';
const dataOptions = { app: { username, checkUpdates: false, minimizeToTray: false }, shortcuts: { global: false } };
const debug = process.argv.includes('--debug');
const nextVersion = version.replace(/\d+$/, patch => String(Number(patch) + 1));
const verificationTimeout = 120_000;

async function until(action, description, timeout = verificationTimeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await action();
    if (result) return result;
    await delay(250);
  }
  throw new Error(description);
}

async function processExit(child, timeout = verificationTimeout) {
  if (child.exitCode !== null) return child.exitCode;
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(timeout) });
  return code;
}

function install(exe, args) {
  return spawn(exe, args, { windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore' });
}

async function stopBinary(binary) {
  const stop = spawn('taskkill.exe', ['/IM', binary + '.exe', '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  await processExit(stop, 15_000);
}

async function isRunning(binary) {
  const probe = spawn('tasklist.exe', ['/FI', `IMAGENAME eq ${binary}.exe`, '/NH'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  probe.stdout.on('data', chunk => { output += chunk.toString(); });
  await processExit(probe, 15_000);
  return output.toLowerCase().includes((binary + '.exe').toLowerCase());
}

async function removeTestInstallation(directory, binary) {
  await stopBinary(binary);
  const uninstaller = join(directory, 'uninstall.exe');
  if (await access(uninstaller).then(() => true, () => false)) {
    assert.equal(await processExit(install(uninstaller, ['/S'])), 0);
    await until(async () => {
      if (await isRunning(binary)) await stopBinary(binary);
      return !await access(join(directory, binary + '.exe')).then(() => true, () => false);
    }, 'O desinstalador não removeu o executável');
  }
}

async function createFeed() {
  let artifacts;
  let wrongVersion;
  const server = createServer(async (request, response) => {
    try {
      if (!artifacts) return response.writeHead(204).end();
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      if (path === '/latest.json' && wrongVersion) {
        const manifest = JSON.parse(await readFile(join(artifacts, 'latest.json'), 'utf8'));
        manifest.version = wrongVersion;
        return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(manifest));
      }
      const name = basename(path);
      if (!/^(latest\.(?:json|yml)|Only-\d+\.\d+\.\d+-setup\.exe(?:\.blockmap)?)$/.test(name)) {
        return response.writeHead(404).end();
      }
      const file = join(artifacts, name);
      response.writeHead(200, { 'Content-Length': (await stat(file)).size });
      const stream = createReadStream(file);
      stream.pipe(response);
      response.on('close', () => stream.destroy());
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    use(directory, versionOverride) { artifacts = directory; wrongVersion = versionOverride; },
    close() { server.close(); server.closeAllConnections(); },
  };
}

async function reservePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

async function connectToPage(port) {
  const page = await until(async () => {
    try {
      const reply = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
      if (!reply.ok) return null;
      return (await reply.json()).find(target => target.type === 'page' && target.url !== 'about:blank');
    } catch {
      return null;
    }
  }, 'A janela do Only não abriu');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  return socket;
}

async function evaluate(socket, expression) {
  const response = once(socket, 'message', { signal: AbortSignal.timeout(15_000) });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  const [data] = await response;
  const message = JSON.parse(data.toString());
  assert.equal(message.error, undefined);
  assert.equal(message.result.exceptionDetails, undefined, 'O IPC não pode falhar ao executar ' + expression);
  return message.result.result.value;
}

async function checkApp(executable, profile, options, perform) {
  const port = await reservePort();
  const electronArgs = [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
  ];
  const child = spawn(executable, options.electron ? electronArgs : [], {
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ...options.env,
      ONLY_DATA_DIR: profile,
      ONLY_ALLOW_MULTIPLE: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  });
  await once(child, 'spawn');
  let socket;
  try {
    socket = await connectToPage(port);
    const ready = await until(
      () => evaluate(socket, 'Boolean(window.only && document.querySelector("#only-username")?.value === ' + JSON.stringify(username) + ')'),
      'O Only não carregou as preferências da versão anterior',
    );
    assert.ok(ready);
    await perform?.(socket, child);
  } finally {
    socket?.close();
    if (child.exitCode === null) {
      const stop = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      await processExit(stop, 15_000);
    }
  }
}

async function waitForUpdate(page, state) {
  await evaluate(page, 'window.only.checkUpdate()');
  const status = await until(async () => {
    const result = await evaluate(page, 'window.only.getUpdateStatus()');
    return result.state === state || result.state === 'unavailable' ? result : null;
  }, 'A atualização nunca chegou ao estado ' + state);
  assert.equal(status.state, state, status.detail);
  return status;
}

async function hash(file) {
  return createHash('sha512').update(await readFile(file)).digest('base64');
}

async function prepareLegacyFixture(scratch, feed, installed, profile, upgrade, binary) {
  const url = 'https://github.com/gabrielnoah01/Dc2/releases/download/0.1.15/';
  const legacy = join(scratch, 'Only-0.1.15-setup.exe');
  const manifest = await fetch(url + 'latest.yml', { signal: AbortSignal.timeout(30_000) });
  assert.ok(manifest.ok);
  const expected = (await manifest.text()).match(/^sha512: (.+)$/m)?.[1].trim();
  const response = await fetch(url + basename(legacy), { signal: AbortSignal.timeout(verificationTimeout) });
  assert.ok(response.ok);
  await writeFile(legacy, Buffer.from(await response.arrayBuffer()));
  assert.equal(await hash(legacy), expected, 'Digest do instalador oficial 0.1.15');
  assert.equal(await processExit(install(legacy, ['/S', '--no-desktop-shortcut', '/D=' + installed])), 0);

  const file = join(installed, 'resources', 'app-update.yml');
  const config = (await readFile(file, 'utf8')).replace(/^provider: github\s*$/m, 'provider: generic');
  await writeFile(file, config.trimEnd() + '\nurl: ' + feed.origin + '\n');
  await checkApp(join(installed, 'Only.exe'), profile, { electron: true }, async (page, child) => {
    const status = await waitForUpdate(page, 'ready');
    assert.equal(status.version, upgrade.version);
    // A normal Electron quit uses the updater's unattended install-on-quit path.
    page.send(JSON.stringify({ id: 2, method: 'Page.close' }));
    await processExit(child);
  });
  await until(() => access(join(installed, '.only-installed')).then(() => true, () => false),
    'O instalador Rust não reaproveitou o diretório da versão Electron');
  await delay(2500);
  await stopBinary(binary);
  console.log('Electron 0.1.15 baixou e instalou o pacote Rust em seu diretório original');
}

async function main() {
  assert.equal(process.platform, 'win32');
  const legacyMigration = process.env.ONLY_TEST_LEGACY_MIGRATION === '1';
  assert.ok(!legacyMigration || process.env.GITHUB_ACTIONS === 'true', 'Use um runner descartável do GitHub para migrar a instalação legada.');
  const scratch = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), 'only-rust-release-'));
  const key = join(scratch, 'test.key');
  const profile = join(scratch, 'prefs');
  const installed = join(scratch, 'installed');
  const feed = await createFeed();
  const binary = legacyMigration ? 'Only' : 'OnlyReleaseTest';
  try {
    await mkdir(profile);
    await writeFile(join(profile, 'settings.json'), JSON.stringify(dataOptions));
    await tauri(['signer', 'generate', '--ci', '--password', '', '--write-keys', key]);
    const signEnv = {
      TAURI_SIGNING_PRIVATE_KEY: (await readFile(key, 'utf8')).trim(),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
    };
    const pubkey = await readFile(key + '.pub', 'utf8');
    const config = {
      productName: binary,
      mainBinaryName: binary,
      identifier: 'com.gabrielnoah.only.releasetest',
      bundle: { createUpdaterArtifacts: true },
      plugins: { updater: updaterConfig(pubkey, feed.origin + '/latest.json') },
    };
    const baseOutput = join(scratch, version);
    const base = await buildWindows({ config, signEnv, output: baseOutput, debug, signed: true, test: true });
    await writeManifests(base, feed.origin + '/', true);
    if (legacyMigration) {
      feed.use(baseOutput);
      await prepareLegacyFixture(scratch, feed, installed, profile, base, binary);
    } else {
      assert.equal(await processExit(install(base.installer, ['/S', '/NS', '/D=' + installed])), 0);
      await access(join(installed, '.only-installed'));
    }
    console.log('Instalador ' + version + ' concluído');
    await checkApp(join(installed, binary + '.exe'), profile, {});
    console.log('Instalado carregou a janela e as preferências anteriores');

    const updateOutput = join(scratch, nextVersion);
    const update = await buildWindows({ config: { ...config, version: nextVersion }, signEnv, output: updateOutput, debug, signed: true, test: true });
    await writeManifests(update, feed.origin + '/', true);
    feed.use(updateOutput, nextVersion.replace(/\d+$/, patch => String(Number(patch) + 1)));
    const installedExe = join(installed, binary + '.exe');
    const baseHash = await hash(installedExe);
    await checkApp(installedExe, profile, {}, async page => {
      const status = await waitForUpdate(page, 'unavailable');
      assert.match(status.detail, /version|signature/i);
    });
    assert.equal(await hash(installedExe), baseHash);
    console.log('Atualizador rejeitou manifesto cuja versão diverge da versão assinada');

    feed.use(updateOutput);
    await checkApp(base.portable, profile, {}, async page => {
      const status = await waitForUpdate(page, 'available');
      assert.equal(status.version, nextVersion);
    });
    console.log('Portátil abriu e detectou a atualização');
    await checkApp(installedExe, profile, {}, async (page, child) => {
      const status = await waitForUpdate(page, 'ready');
      assert.equal(status.version, nextVersion);
      await evaluate(page, 'window.only.installUpdate()').catch(() => null);
      await processExit(child);
    });
    await until(async () => (await hash(installedExe).catch(() => baseHash)) !== baseHash,
      'O instalador da atualização não substituiu o aplicativo');
    await until(() => isRunning(binary), 'O aplicativo atualizado não reiniciou após a atualização');
    await stopBinary(binary);
    await checkApp(installedExe, profile, {});
    console.log(`Atualização assinada de ${version} para ${nextVersion} aplicada e validada`);
  } finally {
    feed.close();
    await removeTestInstallation(installed, binary);
    await unlink(key).catch(() => {});
    await unlink(key + '.pub').catch(() => {});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
