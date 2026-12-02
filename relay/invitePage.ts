export function invitePage(): Response {
  return new Response(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0b1120">
  <title>Convite para o Only</title>
  <link rel="icon" type="image/png" href="/only-icon.png">
  <style>
    :root {
      color-scheme: dark;
      font-family: "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;
      color: #f1f5ff;
      background: #0b1120;
    }

    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }

    body {
      min-height: 100vh;
      min-height: 100svh;
      margin: 0;
      display: grid;
      place-items: center;
      padding: clamp(1rem, 5vw, 4rem);
      background:
        radial-gradient(ellipse at 84% 15%, #20335d 0%, transparent 50%),
        radial-gradient(ellipse at 10% 100%, #142948 0%, transparent 55%),
        #0b1120;
    }

    .invite {
      display: grid;
      width: min(100%, 58rem);
      grid-template-columns: minmax(0, 1.13fr) minmax(0, .87fr);
      overflow: hidden;
      border: 1px solid #324361;
      border-radius: 1.75rem;
      background: #111b2d;
      box-shadow: 0 26px 72px #03071280;
    }

    .details {
      min-width: 0;
      padding: clamp(1.5rem, 5vw, 3.5rem);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: .65rem;
      margin: 0 0 2rem;
      color: #dfe8ff;
      font-size: 1.05rem;
      font-weight: 650;
    }

    .brand img { display: block; }

    h1 {
      margin: 0;
      max-width: 12ch;
      font-size: clamp(2.5rem, 5vw, 3.85rem);
      font-weight: 690;
      line-height: 1.03;
      letter-spacing: -.06em;
      text-wrap: balance;
    }

    .description {
      margin: 1rem 0 0;
      color: #b7c6df;
      font-size: 1rem;
      line-height: 1.6;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: .7rem;
      margin-top: 1.75rem;
    }

    .action {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: .65rem;
      min-height: 3rem;
      padding: .65rem 1rem;
      border: 1px solid transparent;
      border-radius: .8rem;
      text-align: center;
      text-decoration: none;
      font: inherit;
      font-size: .92rem;
      font-weight: 650;
      cursor: pointer;
      transition: background-color .14s, border-color .14s;
    }

    .primary { background: #4263d7; color: #fff; }
    .primary:hover { background: #506fdf; }
    .secondary { background: #1a2941; border-color: #35496d; color: #e6eeff; }
    .secondary:hover { background: #223657; border-color: #6789de; }

    :focus-visible { outline: 2px solid #adc3ff; outline-offset: 3px; }

    .help {
      margin: .9rem 0 0;
      color: #aabbd8;
      font-size: .85rem;
      line-height: 1.5;
    }

    .help strong { color: #dbe6fc; font-weight: 650; }
    .feedback { color: #b8e0ca; }
    .feedback:empty { display: none; }

    .link-field {
      display: block;
      width: 100%;
      margin-top: .7rem;
      padding: .7rem .85rem;
      border: 1px solid #456197;
      border-radius: .7rem;
      background: #0b1323;
      color: #e6eeff;
      font: inherit;
    }

    .download {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: .35rem .6rem;
      margin-top: 1.8rem;
      padding-top: 1.2rem;
      border-top: 1px solid #2b3a56;
      color: #aabbd8;
      font-size: .88rem;
    }

    .download a {
      color: #b8ccff;
      font-weight: 650;
      text-decoration: underline;
      text-underline-offset: .24em;
    }

    .art {
      position: relative;
      isolation: isolate;
      display: grid;
      place-items: center;
      overflow: hidden;
      min-width: 0;
      border-left: 1px solid #324361;
      background:
        radial-gradient(circle at 50% 42%, #2d4c88 0%, transparent 55%),
        linear-gradient(148deg, #243b6b, #112039 72%);
    }

    .orbit {
      position: relative;
      display: grid;
      width: min(80%, 19rem);
      aspect-ratio: 1;
      place-items: center;
      border: 1px solid #8eaaf047;
      border-radius: 50%;
    }

    .orbit::before, .orbit::after {
      position: absolute;
      border: 1px solid #9eb9ff4d;
      border-radius: 50%;
      content: "";
    }

    .orbit::before { inset: 12%; }
    .orbit::after { inset: 25%; }

    .orbit-point {
      position: absolute;
      z-index: 1;
      top: 11%;
      right: 18%;
      width: .45rem;
      height: .45rem;
      border-radius: 50%;
      background: #afd1ff;
      box-shadow: 0 0 0 .26rem #a2c3ff20;
    }

    .art img {
      z-index: 1;
      display: block;
      width: 40%;
      height: auto;
      filter: drop-shadow(0 12px 16px #07122588);
    }

    @media (max-width: 43rem) {
      .invite { grid-template-columns: minmax(0, 1fr); width: min(100%, 32rem); border-radius: 1.3rem; }
      .details { grid-row: 2; }
      .brand { margin-bottom: 1.25rem; }
      .art { grid-row: 1; height: 8.75rem; border: 0; border-bottom: 1px solid #324361; }
      .orbit { width: 11rem; }
    }

    @media (max-width: 25rem) {
      .actions { display: grid; grid-template-columns: minmax(0, 1fr); }
    }

    @media (prefers-reduced-motion: reduce) {
      .action { transition: none; }
    }
  </style>
  <script src="/invite.js?v=2" defer></script>
</head>
<body>
  <main class="invite" aria-labelledby="invite-title">
    <div class="details">
      <div class="brand"><img src="/only-icon.png" width="29" height="29" alt="">Only</div>
      <h1 id="invite-title">Você foi convidado</h1>
      <p class="description" id="message">Abra o Only para entrar na sala.</p>
      <div id="actions" class="actions" hidden>
        <a id="open" class="action primary">Abrir no Only <span aria-hidden="true">↗</span></a>
        <button id="copy" class="action secondary" type="button">Copiar convite</button>
      </div>
      <p id="portable-help" class="help" hidden>Usa o portátil? Cole o convite na aba <strong>Entrar</strong>.</p>
      <p id="feedback" class="help feedback" role="status"></p>
      <input id="invite-link" class="link-field" type="text" aria-label="Link do convite" readonly hidden>
      <noscript><p class="help">Ative o JavaScript para abrir ou copiar o convite.</p></noscript>
      <div class="download">
        <span>Ainda não tem o app?</span>
        <a href="https://github.com/gabrielnoah01/Dc2/releases/latest">Baixar o Only</a>
      </div>
    </div>
    <div class="art" aria-hidden="true">
      <div class="orbit"><span class="orbit-point"></span><img src="/only-icon.png" width="120" height="120" alt=""></div>
    </div>
  </main>
</body>
</html>`, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function inviteScript(): Response {
  return new Response(`
const room = location.pathname.split('/').at(-1);
const token = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(room) && /^[a-f0-9]{64}$/.test(token)) {
  document.getElementById('open').href = 'only://join?' + new URLSearchParams({ room, token });
  document.getElementById('actions').hidden = false;
  document.getElementById('portable-help').hidden = false;

  const copy = document.getElementById('copy');
  const feedback = document.getElementById('feedback');
  const field = document.getElementById('invite-link');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      field.hidden = true;
      feedback.textContent = 'Convite copiado.';
    } catch {
      field.value = location.href;
      field.hidden = false;
      field.focus();
      field.select();
      feedback.textContent = 'Copie o link selecionado e cole na aba Entrar do Only.';
    }
  });
} else {
  document.getElementById('invite-title').textContent = 'Convite incompleto';
  document.getElementById('message').textContent = 'Peça um novo link para quem criou a sala.';
}
`, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
