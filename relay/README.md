# Convites em rooms.fsociety.city

O Worker recebe WebSockets de saída do anfitrião e dos convidados. Um Durable Object
separa as conexões de cada sala. Cada convite usa um token de acesso, e o anfitrião
possui uma chave independente para reconectar o transporte enquanto hospeda a sala.
Ao reabrir a conversa depois de encerrar o servidor, o app gera outro endereço e
outro token. O token do convite fica
no fragmento do link, que o navegador não envia na requisição HTTP da página. O serviço
encaminha chat e sinalização sem guardar o histórico em disco.

## Desenvolvimento

```powershell
npm ci
npm run typecheck
npm run test:relay
npm run relay:dev
```

Para testar com o Electron desempacotado, execute `npm run start` com
`ONLY_RELAY_ORIGIN=http://127.0.0.1:8787`. O app usa a instância local para os WebSockets,
mas o convite continua mostrando o domínio de produção. Use outro perfil do Electron
para iniciar um segundo app na mesma máquina. É possível colar o convite no app mesmo
antes de apontar o subdomínio público.

## Publicação na Cloudflare

Use o PowerShell na raiz do repositório, com Node.js 22.12 ou mais recente. No login
do Wrangler, autorize a conta da Cloudflare que administra `fsociety.city`.

```powershell
npm ci
npx wrangler login
npm run relay:deploy
Invoke-RestMethod https://rooms.fsociety.city/health
```

O deploy cria o Worker `only-room-relay` e o Durable Object. O arquivo
[wrangler.jsonc](wrangler.jsonc) vincula `rooms.fsociety.city` como domínio personalizado.
Confira o vínculo em **Workers & Pages → only-room-relay → Settings → Domains & Routes**.
A Cloudflare provisiona o registro DNS e o certificado para o hostname.

Se o deploy informar conflito, procure um CNAME existente para `rooms.fsociety.city`
em **DNS → Records** ou um domínio personalizado com esse nome em outro Worker.
Confira o que está usando o hostname antes de substituí-lo. A conta do login precisa
ter permissão para criar o Worker e editar as rotas da zona.

Quando `/health` responder `ok`, crie uma sala no Only com **Usar rooms.fsociety.city**.
Valide o convite com um convidado em outra rede e teste chat, voz e tela.

O limite inicial é de 32 conexões de convidados por sala. O Worker aplica um limite de
60 tentativas de conexão por IP por minuto em cada localidade da Cloudflare.

### TURN gerenciado

Crie uma chave no Cloudflare Realtime TURN e cadastre seu ID e token no Worker como
segredos. Configure os dois valores com a sessão autenticada.

```powershell
npx wrangler secret put TURN_KEY_ID --config relay/wrangler.jsonc
npx wrangler secret put TURN_KEY_API_TOKEN --config relay/wrangler.jsonc
```

Ao abrir a sala, o Worker solicita credenciais temporárias de 24 horas. O anfitrião
as entrega aos convidados que entram. O WebRTC pode usar TURN se a rota direta
falhar. Sem esses segredos, o domínio continua disponível para chat e sinalização,
e a mídia usa as rotas diretas e os servidores ICE configurados no aplicativo.
