const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { version } = require('../package.json');

const release = resolve('release');
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'only-release-'));

async function install() {
  const directory = join(scratch, 'installed');
  const installer = spawn(join(release, `Only-${version}-setup.exe`), ['/S', `/D=${directory}`], {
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
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  const [data] = await response;
  const message = JSON.parse(data.toString());
  assert.equal(message.error, undefined);
  assert.equal(message.result.exceptionDetails, undefined);
  return message.result.result.value;
}

async function checkApp(executable, label) {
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
  } finally {
    socket?.close();
    if (child.exitCode === null) {
      const stop = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      await once(stop, 'exit', { signal: AbortSignal.timeout(10_000) });
    }
  }
}

async function main() {
  await checkApp(await install(), 'Instalado');
  await checkApp(join(release, `Only-${version}-portable.exe`), 'Portátil');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
