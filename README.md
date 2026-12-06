# FDOeditar v1.5 — servidor seguro

Este servidor guarda as chaves de IA (A2E, Gemini e Pollo), as contas dos
usuários e os créditos. O app (APK) **não contém nenhuma chave**: ele fala
com este servidor, e só este servidor fala com as IAs.

## Rodar no seu computador (teste)
```bash
cd server
cp .env.example .env   # edite o .env e cole as suas chaves (só no servidor)
npm start              # escuta na porta 8787
curl http://localhost:8787/health
```

## Colocar online
Veja o passo a passo completo em **README-DEPLOY-PT-BR.md** (Render,
plano gratuito, é o recomendado).

## Segurança
- Nenhuma chave vai no APK (o APK pode ser descompactado por qualquer pessoa).
- Nunca imprima chave em log nem devolva chave numa resposta.
- O arquivo `.env` nunca vai para o GitHub (veja `.gitignore`).
- Para produção, use sempre HTTPS (a Render já dá HTTPS de graça).
