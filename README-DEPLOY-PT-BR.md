# Como colocar o servidor do FDOeditar online (passo a passo)

Este guia é para o dono do app (Fernando). Não precisa saber programar:
é só criar contas, copiar e colar. Leia com calma, um passo de cada vez.

## O que é o servidor, em poucas palavras

O servidor é um computador na internet, ligado 24 horas, que guarda as
suas chaves de IA numa "gavetinha" que só ele abre. O app do usuário fala
com o servidor, o servidor confere login e créditos, chama a IA com a sua
chave escondida e devolve só o resultado. O usuário nunca vê a chave.

O banco de dados é só o caderninho do servidor: quem é cada usuário,
quantos créditos ele tem e o que ele comprou. Ele fica dentro da pasta
`data/` do servidor, não precisa instalar nada separado.

## O que você precisa ter antes

1. **As 3 chaves** (cada uma no site dela):
   - Gemini: Google AI Studio (a chave que você já tem)
   - Pollo: painel da API do Pollo (a chave que já está no app hoje)
   - A2E: a2e.ai, plano Pro (você vai assinar depois — pode subir o
     servidor sem ela; as ferramentas A2E ficam desligadas até lá)
2. **Uma chave Pix sua** para receber os pagamentos (e-mail, telefone,
   CPF ou aleatória — a mesma que você já usa para receber).
3. **Uma senha de dono** inventada por você (ex.: uma frase só sua). Ela
   serve para você confirmar os pagamentos Pix. Guarde bem.
4. Conta no **GitHub** (grátis) e conta na **Render** (grátis).

## Parte 1 — Subir o código para o GitHub (5 minutos)

1. Entre em github.com e crie uma conta (se já tem, entre nela).
2. Clique em **New repository**, dê o nome `fdoeditar-servidor`, deixe
   **Public** ou **Private** (tanto faz) e clique em **Create repository**.
3. No seu computador, entre na pasta do código-fonte do app
   (`FDOeditar-v1.5-codigo-fonte.zip` descompactado) e depois na pasta
   `build/server/`.
4. **Confira antes de subir:** dentro de `server/` NÃO pode existir
   arquivo chamado `.env` (só `.env.example`, que não tem valor nenhum).
   Se existir `.env`, apague-o — ele tem as suas chaves.
5. Suba o conteúdo da pasta `server/` para o repositório. O jeito mais
   fácil é pela própria página do GitHub: **Add file → Upload files** e
   arraste os arquivos (`server.js`, `package.json`, `render.yaml`,
   `Dockerfile`, `.env.example`, `.gitignore`, `README.md`,
   `README-DEPLOY-PT-BR.md`).

## Parte 2 — Criar o servidor na Render (10 minutos)

1. Entre em render.com e crie uma conta (pode entrar com o GitHub).
2. Clique em **New → Web Service**.
3. Escolha **Build and deploy from a Git repository** e selecione o
   repositório `fdoeditar-servidor`.
4. Preencha assim:
   - **Name:** `fdoeditar-server`
   - **Region:** escolha a mais perto (ex.: Ohio ou Oregon)
   - **Branch:** `main`
   - **Root Directory:** `server` (se você subiu só a pasta server, deixe em branco)
   - **Runtime:** `Node`
   - **Build Command:** `npm install --omit=dev || true`
   - **Start Command:** `node server.js`
   - **Instance Type:** **Free** (grátis, sem cartão)
5. Clique em **Create Web Service** e espere ele ligar (pode demorar
   uns 2 minutos na primeira vez).

## Parte 3 — Colar as chaves na Render (a parte mais importante)

1. Dentro do serviço, abra a aba **Environment**.
2. Clique em **Add Environment Variable** e adicione uma por uma:
   - `GEMINI_API_KEY` = a sua chave do Gemini
   - `POLLO_API_KEY` = a sua chave do Pollo
   - `A2E_API_KEY` = a sua chave da A2E (quando tiver; pode deixar para depois)
   - `ADMIN_TOKEN` = a senha de dono que você inventou
   - `PIX_KEY` = a sua chave Pix para receber
3. Clique em **Save Changes**. A Render reinicia o servidor sozinha.
4. **Nunca** cole chave em arquivo de código, em print, em grupo de
   WhatsApp ou no próprio app. Só aqui, no painel da Render. A Render
   guarda criptografado e só o servidor lê.

## Parte 4 — Ligar o app ao servidor

1. Depois que o serviço ligar, copie a URL dele. Ela aparece no topo da
   página da Render e termina com `.onrender.com`, por exemplo:
   `https://fdoeditar-server.onrender.com`
2. No celular, abra o FDOeditar, vá em **Menu → Configurações** e cole
   essa URL no campo **Endereço do servidor FDOeditar**.
3. Toque em **Salvar**.
4. Na tela inicial, toque em **Criar minha conta**, digite nome, e-mail
   e senha. Pronto: você já entra com 30 créditos de teste.

## Parte 5 — Como você confirma um pagamento Pix

1. O usuário escolhe um pacote no app, paga o Pix na sua chave e toca
   em **Já fiz o pagamento**. O pedido fica como **pendente** no servidor.
2. Para ver os pedidos pendentes, abra no navegador (computador ou celular):
   `https://SEU-APP.onrender.com/api/admin/orders`
   O navegador vai pedir usuário/senha — não é isso. Use um app de
   requisições ou o comando abaixo no computador (troque os valores):
   ```bash
   curl -H "x-admin-token: SUA_SENHA_DE_DONO" https://SEU-APP.onrender.com/api/admin/orders
   ```
   Ele mostra a lista com `id` do pedido e o e-mail do comprador.
3. Depois de conferir o Pix na sua conta, confirme o pedido:
   ```bash
   curl -X POST -H "Content-Type: application/json" -H "x-admin-token: SUA_SENHA_DE_DONO" \
     -d '{"orderId":"COLE_O_ID_DO_PEDIDO"}' \
     https://SEU-APP.onrender.com/api/admin/confirm-order
   ```
4. Os créditos entram na conta do usuário na hora.
5. **Próxima versão:** confirmação automática por webhook do Pix, sem
   você precisar confirmar um por um.

## Como saber se está tudo certo

Abra no navegador: `https://SEU-APP.onrender.com/health`
Tem que aparecer algo como:
`{"ok":true,"version":"1.5","gemini":true,"pollo":true,"a2e":false}`
- `true` = chave configurada. `false` = falta configurar aquela chave.
- Se aparecer erro ou a página não abrir, o serviço pode estar
  "dormindo": o plano gratuito da Render desliga o servidor após
  15 minutos sem uso e ele demora uns 30–60 segundos para acordar no
  primeiro uso. É normal no plano grátis — toque de novo e funciona.

## Alternativa: Railway

Se preferir, dá para usar a Railway (railway.app) no lugar da Render:
crie um projeto, conecte o mesmo repositório do GitHub, e cole as mesmas
variáveis de ambiente no painel do serviço. O resto (URL no app,
confirmação de Pix) é igual. A Railway não tem plano gratuito permanente
como a Render — confira o valor antes.

## Perguntas frequentes

- **As chaves ficam seguras na Render?** Sim. Variável de ambiente é a
  "gavetinha só do servidor": a hospedagem guarda criptografada e o
  usuário do app nunca vê. Só não mostre o painel da Render para ninguém.
- **E se alguém descobrir a URL do meu servidor?** Não tem problema:
  sem login e sem créditos, o servidor recusa tudo (erro 401). A chave
  continua escondida.
- **Preciso pagar a Render?** Não para começar: o plano Free é grátis e
  sem cartão. Ele desliga após 15 minutos sem uso e acorda sozinho.
- **Perco os usuários se o servidor reiniciar?** Não: contas, créditos
  e pedidos ficam guardados na pasta `data/` do servidor. Mas atenção:
  no plano Free da Render, os arquivos podem ser apagados quando o
  serviço é recriado — faça backup da pasta `data/` de tempos em tempos
  (nas próximas versões o banco vai para um serviço externo).
- **Posso testar no meu computador antes?** Sim: `cd server`,
  copie `.env.example` para `.env`, cole as chaves no `.env`,
  rode `npm start` e no app coloque `http://IP_DO_SEU_COMPUTADOR:8787`.
  Só não suba o `.env` para o GitHub.
