# FDOeditar v1.5 — servidor seguro (uso alternativo ao Render)
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev || true
COPY server.js ./
RUN mkdir -p data/uploads
EXPOSE 8787
# As chaves chegam por variáveis de ambiente (-e GEMINI_API_KEY=... etc.)
# Nunca escreva chave neste arquivo nem na imagem.
CMD ["node", "server.js"]
