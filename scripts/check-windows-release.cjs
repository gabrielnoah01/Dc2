const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createReadStream, createWriteStream, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { version } = require('../package.json');

const release = resolve('release');
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'only-release-'));

async function install(executable, directory = join(scratch, 'installed')) {
  const installer = spawn(executable, ['/S', `/D=${directory}`], {
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
  const [code] = await once(installer, 'exit', { signal: AbortSignal.timeout(120_000) });
  assert.equal(code, 0, 'O instalador deve concluir a instalação silenciosa');
  return join(directory, 'Only.exe');
}

async function findPage(portFile) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const port = Number(readFileSync(portFile, 'utf8').split(/\r?\n/, 1)[0]);
      if (port > 0) {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        if (response?.ok) {
          const pages = await response.json();
          const page = pages.find((item) => item.type === 'page' && item.url.endsWith('/index.html'));
          if (page) return page;
        }
      }
    }
    await delay(250);
  }
  throw Error('A janela do Only não abriu');
}

async function evaluate(socket, expression) {
  const response = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  const [data] = await response;
  const message = JSON.parse(data.toString());
  assert.equal(message.error, undefined);
  assert.equal(message.result.exceptionDetails, undefined);
  return message.result.result.value;
}

async function checkApp(executable, label, check) {
  const profile = join(scratch, label);
  mkdirSync(profile);
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    app: { username: 'Teste de release', checkUpdates: false, minimizeToTray: false },
    shortcuts: { global: false },
  }));
  const child = spawn(executable, [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
  ], { windowsHide: true, stdio: 'ignore' });
  await once(child, 'spawn');
  let socket;
  try {
    const page = await findPage(join(profile, 'DevToolsActivePort'));
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const expression = 'Boolean(window.only && document.querySelector("#only-username")?.value === "Teste de release")';
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      ready = await evaluate(socket, expression);
      if (!ready) await delay(250);
    }
    assert.ok(ready, 'A tela inicial e a ponte IPC devem carregar');
    assert.match(readFileSync(join(profile, 'only.log'), 'utf8'), /empacotado: true/);
    console.log(`${label}: executável, janela e preferências carregados`);
    await check?.(socket);
  } finally {
    socket?.close();
    if (child.exitCode === null) {
      const stop = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      await once(stop, 'exit', { signal: AbortSignal.timeout(10_000) });
    }
  }
}

function installerManifest(text, expectedVersion) {
  const installer = 'Only-' + expectedVersion + '-setup.exe';
  assert.equal(text.match(/^version: (.+)$/m)?.[1].trim(), expectedVersion);
  assert.equal(text.match(/^path: (.+)$/m)?.[1].trim(), installer);
  const sha512 = text.match(/^sha512: ([A-Za-z0-9+/=]+)$/m)?.[1];
  assert.ok(sha512, 'O manifesto precisa conter o SHA-512 do instalador');
  return { installer, sha512 };
}

async function checkHash(file, expected) {
  const hash = createHash('sha512');
  for await (const data of createReadStream(file)) hash.update(data);
  assert.equal(hash.digest('base64'), expected, 'O instalador deve corresponder ao manifesto');
}

async function checkUpgrade(previousTag, artifacts) {
  assert.match(previousTag, /^v?\d+\.\d+\.\d+$/);
  const previousVersion = previousTag.replace(/^v/, '');
  const publicRelease = 'https://github.com/gabrielnoah01/Dc2/releases/download/' + previousTag + '/';
  const metadata = await fetch(publicRelease + 'latest.yml', { signal: AbortSignal.timeout(20_000) });
  assert.ok(metadata.ok, 'A release anterior precisa ter um manifesto disponível');
  const previous = installerManifest(await metadata.text(), previousVersion);
  const previousFile = join(scratch, previous.installer);
  const download = await fetch(publicRelease + previous.installer, { signal: AbortSignal.timeout(120_000) });
  assert.ok(download.ok && download.body, 'O instalador anterior precisa estar disponível');
  await pipeline(Readable.fromWeb(download.body), createWriteStream(previousFile));
  await checkHash(previousFile, previous.sha512);
  const installed = await install(previousFile);

  const server = createServer((request, response) => {
    const artifact = artifacts.get(new URL(request.url, 'http://127.0.0.1').pathname);
    if (!artifact) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Length', statSync(artifact).size);
    createReadStream(artifact).pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const configFile = join(scratch, 'installed', 'resources', 'app-update.yml');
    const config = readFileSync(configFile, 'utf8').replace(/^provider: github\s*$/m, 'provider: generic');
    const localUrl = 'http://127.0.0.1:' + server.address().port;
    assert.match(config, /^provider: generic$/m);
    writeFileSync(configFile, config.trimEnd() + '\nurl: ' + localUrl + '\n');
    await checkApp(installed, 'Atualização de ' + previousVersion, async socket => {
      let status = await evaluate(socket, 'window.only.checkUpdate()');
      const deadline = Date.now() + 120_000;
      while (status.state !== 'ready' && status.state !== 'unavailable' && Date.now() < deadline) {
        await delay(400);
        status = await evaluate(socket, 'window.only.getUpdateStatus()');
      }
      assert.equal(status.state, 'ready', status.detail || 'A versão anterior deve concluir o download da atualização');
      assert.equal(status.version, version);
      console.log(previousVersion + ' baixou a atualização ' + version + ' e a marcou como pronta para instalar');
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function main() {
  const latest = join(release, 'latest.yml');
  const manifest = installerManifest(readFileSync(latest, 'utf8'), version);
  const installer = join(release, manifest.installer);
  await checkHash(installer, manifest.sha512);
  console.log('SHA-512 do manifesto confere com o instalador');
  const previousTag = process.env.ONLY_TEST_UPGRADE_FROM?.trim();
  if (previousTag) {
    await checkUpgrade(previousTag, new Map([
      ['/latest.yml', latest],
      ['/' + manifest.installer, installer],
      ['/' + manifest.installer + '.blockmap', installer + '.blockmap'],
    ]));
  }
  await checkApp(await install(installer), 'Instalado');
  await checkApp(join(release, 'Only-' + version + '-portable.exe'), 'Portátil');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
