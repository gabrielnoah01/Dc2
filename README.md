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

No Windows, use Node.js 22.12 ou mais recente, Rust estável com o toolchain MSVC, o Windows SDK e o runtime WebView2.

```bash
npm install
npm run dev
```

O comando abre o Vite em `localhost:5173` e inicia o shell Rust. Para testar duas
instâncias na mesma máquina, defina `ONLY_ALLOW_MULTIPLE=1` e use um diretório
`ONLY_DATA_DIR` diferente em cada processo. O convidado pode entrar com
`127.0.0.1:51820#TOKEN`. Fora desse modo de teste, o Only usa uma instância por usuário.

## Build do executável (Windows)

Para receber atualizações automáticas pelo Only, baixe o arquivo
`Only-<versão>-setup.exe` da [página de releases](https://github.com/gabrielnoah01/Dc2/releases/latest).
A versão portátil avisa quando há uma atualização e abre a página de download.

```bash
npm run dist
```

O Tauri compila o aplicativo e gera o instalador NSIS e o executável portátil em
`release/rust/`. A versão do app Rust vem de `src-tauri/tauri.conf.json` e
`src-tauri/Cargo.toml`. O Only mantém as configurações e as conversas no diretório
`%APPDATA%\only`, que também era usado pela versão 0.1.15.

`npm run build` compila o executável sem gerar o instalador. Os comandos
`npm run dev:legacy` e `npm run dist:electron` permitem comparar com a versão
Electron. O `package.json` conserva a versão do pacote Electron para essa comparação.

### Publicar uma atualização no GitHub

Use a mesma versão no manifesto Tauri e no Cargo. O comando `npm run release`
gera os artefatos localmente e exige `ONLY_UPDATER_PUBLIC_KEY` e
`TAURI_SIGNING_PRIVATE_KEY`. Configure `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` se a
chave exigir senha. Use a mesma chave pública nas próximas versões.

Publique os arquivos de uma mesma compilação na mesma release. `latest.yml` e
o mapa de blocos atendem à versão Electron já instalada. `latest.json` e a
assinatura do instalador atendem ao atualizador Rust. A assinatura de atualização
é verificada pelo aplicativo. A assinatura de código reconhecida pelo Windows é
uma etapa separada.

O workflow **Validar release Windows** verifica o instalador, o portátil e a
atualização entre dois builds de teste. A opção de fornecer uma tag antiga
também exercita a migração do instalador Electron em um ambiente descartável.
É possível rodar a validação isolada do atualizador com
`node scripts/check-rust-windows-release.cjs` no Windows.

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
src-tauri/src/     # Shell Rust, armazenamento, rede e atualização
src/renderer/      # React, Vite e WebRTC via WebView2
src/shared/        # Formatos do WebSocket, IPC, convites e padrões
relay/             # Worker Cloudflare
src/main/          # Processo desktop Electron usado para comparação
src/preload/       # Ponte Electron usada para comparação
```

O núcleo Rust recebe chat e sinalização pelo WebSocket e os entrega ao renderer por IPC.
O WebRTC continua responsável pela voz e pelo vídeo. No Windows, o seletor do
WebView2 escolhe o monitor ou a janela e oferece as opções de áudio da fonte.

## Conversa, perfil e clipes

- Em **Configurações → Perfil**, personalize seu avatar (imagem do PC ou estilos prontos),
  bio, status de presença (`Online`, `Ausente`, `Ocupado`, `Invisível`), frase de status,
  pronomes e cor do banner do cartão.
- A detecção automática de atividade identifica jogos famosos (Roblox, Minecraft, VALORANT,
  League of Legends, CS2, Fortnite, GTA V, FiveM e mais de 100 títulos), músicas tocando no
  Spotify e apps criativos, com chaves de privacidade no Perfil.
- Links enviados no chat (e na bio) ficam clicáveis e abrem com segurança no navegador padrão.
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
