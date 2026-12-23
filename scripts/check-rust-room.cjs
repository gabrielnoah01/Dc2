const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function until(action, description) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const result = await action();
    if (result) return result;
    await delay(200);
  }
  throw new Error(description);
}

async function launch(executable, profile, prefs, children) {
  const port = await freePort();
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'settings.json'), JSON.stringify(prefs));
  const child = spawn(executable, [], {
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ONLY_DATA_DIR: profile,
      ONLY_ALLOW_MULTIPLE: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=' + port,
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
      ].join(' '),
    },
  });
  await once(child, 'spawn');
  children.push(child);
  const page = await until(async () => {
    if (child.exitCode !== null) throw new Error('O Only encerrou com código ' + child.exitCode);
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
      return (await response.json()).find(page => page.type === 'page' && page.url !== 'about:blank');
    } catch {
      return null;
    }
  }, 'A janela WebView2 não abriu.');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  child.debugSocket = socket;
  await once(socket, 'open');
  let nextId = 0;
  async function command(method, params) {
    const id = ++nextId;
    const { error, result } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.off('message', receive);
        reject(new Error('Tempo esgotado no comando ' + method + ': ' + String(params?.expression ?? '').slice(0, 120)));
      }, 10_000);
      function receive(raw) {
        const response = JSON.parse(raw);
        if (response.id !== id) return;
        clearTimeout(timer);
        socket.off('message', receive);
        resolve(response);
      }
      socket.on('message', receive);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (error) throw new Error(error.message);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result?.value;
  }
  const evaluate = expression => command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  await until(() => evaluate('!!(window.only && document.querySelector("#only-username"))'), 'A interface não abriu.');
  assert.equal(await evaluate('window.isSecureContext'), true);
  await evaluate(`window.testPeers = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) { super(...args); testPeers.push(this); }
    };`);
  return evaluate;
}

function click(label, last = true) {
  return `Array.from(document.querySelectorAll('button')).${last ? 'findLast' : 'find'}(b => b.textContent.trim() === ${JSON.stringify(label)})?.click()`;
}

function fill(selector, value) {
  return `(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`;
}

async function main() {
  const executable = process.argv[2];
  if (process.platform !== 'win32' || !executable) {
    throw new Error('Informe o caminho de um executável Windows do Only Rust.');
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'only-rust-room-'));
  const children = [];
  try {
    const port = await freePort();
    const prefs = username => ({
      audio: { echoCancellation: false, noiseSuppressionLevel: 'off', autoGainControl: false },
      app: { username, minimizeToTray: false, checkUpdates: false },
      shortcuts: { global: false },
      notifications: { desktopOnMessage: false },
      network: { defaultPort: port, useUpnp: false, useTunnel: false, useStun: false },
    });
    const host = await launch(resolve(executable), join(sandbox, 'host'), prefs('Anfitrião Rust'), children);
    const guest = await launch(resolve(executable), join(sandbox, 'guest'), prefs('Convidado Rust'), children);
    await host(`window.testRoom = null;
      const create = window.only.createServer;
      window.only.createServer = async (options) => {
        window.testRoom = await create(options);
        return window.testRoom;
      };`);
    await until(() => host('document.querySelector("#only-username")?.value === "Anfitrião Rust"'), 'Perfil do host não foi carregado.');
    await host(click('Criar servidor'));
    const room = await until(() => host('window.testRoom'), 'A sala não abriu.');
    assert.equal(room.ok, true, room.error);
    assert.equal(room.data.port, port);
    await guest(click('Entrar', false));
    await guest(fill('#only-invite', '127.0.0.1:' + port + '#' + room.data.token));
    await guest(click('Entrar no servidor'));
    await until(() => host("document.body.innerText.includes('Convidado Rust')"), 'O convidado não apareceu na sala.');
    await until(() => guest("document.body.innerText.includes('Chat da sala')"), 'A sala do convidado não abriu.');
    const message = 'Mensagem de teste na sala Rust';
    await guest('window.only.sendChat({ text: ' + JSON.stringify(message) + ' })');
    await until(() => host('document.body.innerText.includes(' + JSON.stringify(message) + ')'), 'O chat não chegou ao host.');
    const history = await host('window.only.searchChat({text: "teste na sala"})');
    assert.equal(history.messages[0].text, message);
    assert.equal(await host('window.only.setPin(' + JSON.stringify(history.messages[0].id) + ')'), true);
    await until(() => guest('window.only.getPin().then(pin => pin?.text === ' + JSON.stringify(message) + ')'), 'A fixação não chegou ao convidado.');
    const hasAudio = `(async () => {
      for (const peer of window.testPeers) {
        for (const sample of (await peer.getStats()).values()) {
          if (sample.type === 'inbound-rtp' && sample.kind === 'audio' &&
              sample.bytesReceived > 100 && sample.totalSamplesReceived > 0) {
            return true;
          }
        }
      }
      return false;
    })()`;
    await until(async () => await host(hasAudio) && await guest(hasAudio), 'Os dois peers não decodificaram voz WebRTC.');
    const hasOutputAudio = `(async () => {
      const output = Array.from(document.querySelectorAll('audio')).find(a => a.srcObject && !a.muted && !a.paused);
      if (!output) return false;
      const ctx = new AudioContext();
      await ctx.resume();
      try {
        const src = ctx.createMediaStreamSource(output.srcObject);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        src.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        for (let i = 0; i < 12; i++) {
          await new Promise(r => setTimeout(r, 40));
          analyser.getFloatTimeDomainData(samples);
          for (let j = 0; j < samples.length; j++) {
            if (Math.abs(samples[j]) > 0.001) return true;
          }
        }
        return false;
      } finally {
        await ctx.close();
      }
    })()`;
    await until(async () => await host(hasOutputAudio) && await guest(hasOutputAudio), 'A saída de áudio do mixer não produziu som audível.');
    await host(`navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      let frame = 0;
      const draw = () => {
        ctx.fillStyle = '#152f4c';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#f3a947';
        ctx.fillRect((frame++ * 12) % canvas.width, 160, 180, 240);
      };
      draw();
      window.testFrameTimer = setInterval(draw, 1000 / 60);
      return canvas.captureStream(60);
    };`);
    await host(click('Compartilhar tela'));
    await until(() => host("Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Escolher tela ou janela')"),
      'O seletor de compartilhamento não abriu.');
    await host(`(() => {
      const box = Array.from(document.querySelectorAll('label'))
        .find(l => l.textContent.includes('Incluir som'))
        ?.querySelector('input[type="checkbox"]');
      if (box && !box.checked) box.click();
    })()`);
    await host(click('Escolher tela ou janela'));
    const video = await until(() => guest(`(async () => {
      for (const peer of window.testPeers) {
        for (const sample of (await peer.getStats()).values()) {
          if (sample.type === 'inbound-rtp' && sample.kind === 'video' &&
              sample.framesDecoded >= 20 && sample.frameWidth === 1280 && sample.frameHeight === 720) {
            return { width: sample.frameWidth, height: sample.frameHeight };
          }
        }
      }
      return null;
    })()`), 'O convidado não decodificou o compartilhamento de tela em 720p.');
    assert.deepEqual(video, { width: 1280, height: 720 });
    await until(() => guest("Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Só áudio')"),
      'O áudio nativo da transmissão de tela não chegou ao convidado.');
    await host(click('Parar de compartilhar'));
    await host('clearInterval(window.testFrameTimer)');
    await guest('window.only.leave()');
    await host('window.only.leave()');
    console.log('Sala Windows validada com duas instâncias: chat, busca, fixação, voz bidirecional e compartilhamento sintético em 720p.');
  } finally {
    await Promise.all(children.map(async child => {
      child.debugSocket?.close();
      if (child.exitCode === null) {
        const kill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        await once(kill, 'exit');
      }
    }));
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
