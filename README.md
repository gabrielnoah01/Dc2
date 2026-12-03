# Only

Chat de texto, voz e compartilhamento de tela entre amigos. Uma pessoa abre o servidor
no próprio PC e compartilha um convite. Na criação, ela pode escolher a conexão direta
ou marcar **Usar rooms.fsociety.city** para gerar um convite pelo domínio.

## Como funciona

- O host sobe um **servidor WebSocket** (`ws`) em `0.0.0.0:PORTA`. Cada convidado abre **uma**
  conexão WebSocket para o host, direta ou pelo domínio de convites. A mídia usa estrela por padrão, com malha opcional.
- Esse canal WebSocket carrega: chat de texto (o host faz o broadcast), presença e a
  **sinalização WebRTC** (SDP/ICE) repassada pelo host.
- Voz e tela rodam em `RTCPeerConnection` host↔convidado. O host recebe o áudio de cada um e
  **repassa** (forwarding) as tracks para os demais na conexão já existente. Sem mixagem.
- O anfitrião mantém a sala aberta enquanto o app está em execução. Na conexão direta,
  o sinalizador é o próprio computador dele.

## Rodar em desenvolvimento

Use Node.js 22.12 ou mais recente.

```bash
npm install
npm run dev
```

Abre Vite (`localhost:5173`), compila o processo main em watch e sobe o Electron.
Para testar host + convidado na mesma máquina, abra **duas instâncias** (o app não bloqueia
segunda instância em dev) e use `127.0.0.1:51820#TOKEN` no convidado.

## Build do executável (Windows)

Para receber atualizações automáticas pelo Only, baixe o arquivo
`Only-<versão>-setup.exe` da [página de releases](https://github.com/gabrielnoah01/Dc2/releases/latest).
A versão portátil avisa quando há uma atualização e abre a página de download.

```bash
npm run dist
```

Isso faz, em ordem: gera o ícone (`npm run icon` → `build/icon.ico`), compila main +
renderer e empacota com `electron-builder`. Saída em `release/`:

- `Only-0.1.0-setup.exe` — instalador NSIS (permite escolher a pasta, cria atalho,
  desinstala pelo painel de controle).
- `Only-0.1.0-portable.exe` — **executável único**, roda sem instalar. É o jeito mais
  fácil de mandar para um amigo.

O ícone é gerado por código (`scripts/make-icon.mjs`), sem ferramenta externa. Para trocar,
sobrescreva `build/icon.ico` com seu próprio arquivo (256x256 incluído).

Só quer o portátil ou só o instalador:

```bash
npx electron-builder --win portable
npx electron-builder --win nsis
```

Para testar o empacotamento sem gerar instalador (gera a pasta descompactada):

```bash
npm run dist:dir
```

Se preferir rodar o projeto pelo código, use `npm ci` e depois `npm start`.

### Publicar uma atualização no GitHub

As builds do GitHub são distribuídas sem assinatura de código. O Windows pode
exibir um aviso ao abrir o instalador ou o portátil. Baixe os arquivos da
[página oficial do Only](https://github.com/gabrielnoah01/Dc2/releases/latest).

Incremente a versão no package e no lockfile. Execute o workflow
**Validar release Windows** para gerar os arquivos e testar a abertura do
instalador e do portátil. Para também testar a atualização a partir de uma
release existente, informe a tag anterior na opção do workflow.

Para publicar, anexe os quatro arquivos de uma mesma compilação à mesma release.
O instalador e seu mapa de blocos precisam corresponder ao manifesto. A versão
instalada pelo GitHub consulta o manifesto e verifica o hash SHA-512 do
instalador baixado.

- Instalador NSIS e sua extensão .blockmap
- Executável portátil
- Manifesto latest.yml

É possível usar o script de release para enviar os quatro arquivos a um
rascunho no GitHub com a credencial GH_TOKEN. Revise o rascunho e publique-o
como release estável para disponibilizar a atualização automática.

### Empacotar para a Microsoft Store

O build da Microsoft Store usa o pacote AppX. A Store assina o pacote após a
certificação e gerencia as atualizações nas instalações feitas por ela.

Reserve o produto no [Partner Center](https://partner.microsoft.com/dashboard)
e copie os valores de **Identidade do produto** para o PowerShell.

```powershell
$env:ONLY_STORE_IDENTITY_NAME = '<Package/Identity/Name>'
$env:ONLY_STORE_PUBLISHER = '<Package/Identity/Publisher>'
$env:ONLY_STORE_PUBLISHER_DISPLAY_NAME = '<Package/Properties/PublisherDisplayName>'
$env:ONLY_STORE_DISPLAY_NAME = '<nome reservado na loja>'
npm run dist:store
```

O pacote fica em `release/store/`. A submissão inclui o pacote, a ficha do app,
a política de privacidade e a classificação etária. Antes de enviar, revise os
requisitos de conteúdo de usuários na [política da Microsoft Store](https://learn.microsoft.com/windows/apps/publish/store-policies#1112-user-generated-content).

## Link de convite

Formato curto (o que aparece na UI para copiar):

```
203.0.113.5:51820#Xk29Ab3F
```

Formato URI (para quando o protocolo `only://` estiver registrado no Windows):

```
only://join?host=<ip>&port=<port>&token=<token>
```

O token é regerado toda vez que o servidor sobe. Token errado = conexão fechada na hora,
com rate limit de 5 tentativas por IP por minuto.

## Rede

- Ao criar o servidor o app tenta abrir a porta automaticamente via **UPnP/NAT-PMP**.
  Se falhar, a UI mostra "abra a porta X (TCP) no roteador".
- O IP público é descoberto via `api.ipify.org` (única chamada externa; serve só para montar
  o link, não é sinalização).
- Para amigos na mesma rede Wi-Fi existe sempre um link de IP local, que funciona sem
  qualquer configuração de roteador.
- Se a operadora do host usar **CGNAT**, port-forward e UPnP não resolvem — nesse caso só
  LAN ou um túnel externo.

### Convites pelo domínio

Com **Usar rooms.fsociety.city** marcado, o app abre uma conexão de saída para um Worker
da Cloudflare. O serviço encaminha chat e sinalização aos participantes daquela sala.
Voz e tela continuam em WebRTC. Cada anfitrião mantém seu app aberto e pode continuar
usando o convite de rede local. A opção vem desmarcada para manter o fluxo atual.

O convite HTTPS abre uma página com o botão **Abrir no Only**. O app instalado
registra `only://` na primeira execução. Na versão portátil, é possível colar o convite
na aba **Entrar**. Ao reabrir a última sala pelo cartão, o anfitrião mantém a
conversa e recebe um convite novo. Esse comportamento vale também para a rede
local. O link ainda funciona quando alguém perde a conexão por um instante e a
sala segue aberta.

O Worker roda sem VPS. A configuração e os testes estão no [guia do serviço](relay/README.md).

## Estrutura

```
src/
  main/            # processo Node: servidor ws, cliente ws, UPnP, IPC
    network/       # hostServer.ts, guestClient.ts, upnp.ts, publicIp.ts
    ipc/           # handlers.ts (ponte main <-> renderer)
  preload/         # contextBridge -> window.only
  renderer/        # React + Vite + Tailwind
    webrtc/        # peerLink.ts, voiceManager.ts, screenShareManager.ts
    screens/       # HomeScreen (criar/entrar), ServerScreen (sala)
  shared/          # protocol.ts (mensagens ws), ipc.ts, inviteLink.ts, constants.ts
```

Regra de divisão: `ws` só existe no processo main; `RTCPeerConnection`, `getUserMedia` e
`getDisplayMedia` só existem no renderer. A sinalização atravessa por IPC.

## Conversa e clipes

- Use **Responder** em uma mensagem para citá-la. O anfitrião pode manter
  uma mensagem fixada no topo do chat enquanto a sala estiver aberta.
- Nas transmissões com som, **Só áudio** pausa o vídeo e continua a reprodução
  do áudio mesmo quando a janela está minimizada.
- O anfitrião pode remover alguém em **Pessoas** ou **Trocar convite**. O novo
  convite invalida os anteriores para futuras entradas. Quem já está na sala
  pode continuar, e, se cair, pode precisar do convite atualizado.
- Em **Configurações → Aplicativo → Clipes**, ative o buffer de 30 ou 60 segundos.
  O Only indica na sala quem tem o buffer ativo. A voz e as transmissões com
  vídeo ativo são capturadas localmente em memória. Os botões **Clipar** salvam
  até os últimos 30 segundos em WebM na pasta escolhida pelo usuário.

## Limitações conhecidas

- O chat de texto trafega **sem criptografia** (`ws://`, sem TLS). Voz e tela já são
  criptografadas por DTLS-SRTP.
- Sem identidade real: o nome é escolhido livremente por quem entra.
- Áudio com forwarding começa a degradar acima de ~5 participantes.
- O upload do anfitrião cresce com o número de espectadores e transmissões na configuração em estrela.
