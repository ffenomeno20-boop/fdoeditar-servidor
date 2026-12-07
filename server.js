/*
 * FDOeditar v1.5 — servidor seguro (proxy de IA + contas + créditos).
 *
 * COMO FUNCIONA (leia antes de mexer):
 * - As chaves da A2E, do Gemini e do Pollo ficam SÓ neste servidor, lidas
 *   das variáveis de ambiente (GEMINI_API_KEY, POLLO_API_KEY, A2E_API_KEY).
 *   Nunca coloque chave neste arquivo, nunca devolva chave numa resposta e
 *   nunca imprima chave em log. O APK não contém nenhuma chave.
 * - O app fala com este servidor, e só este servidor fala com as IAs.
 * - Cada usuário tem conta (e-mail + senha com hash) e saldo de créditos
 *   guardado aqui. Cada uso de IA desconta do saldo ANTES de chamar a IA;
 *   se a IA falhar, o valor é devolvido. Sem saldo, o servidor responde
 *   402 "Créditos insuficientes" e nada é chamado.
 * - Uploads (foto/vídeo/áudio) ficam em ./data/uploads com nome aleatório,
 *   servidos em /uploads/<nome> só para a IA ler, e apagados após 1 hora.
 * - Sem dependências: só Node 18+ (fetch embutido). Rode com `npm start`.
 * - Admin (confirmar pagamento Pix): defina ADMIN_TOKEN no ambiente e
 *   chame POST /api/admin/confirm-order com o cabeçalho x-admin-token.
 *   Sem ADMIN_TOKEN, a confirmação fica desligada (503).
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const VERSION = '1.7.5';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const PIX_KEY = process.env.PIX_KEY || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const POLLO_KEY = process.env.POLLO_API_KEY || '';
const A2E_KEY = process.env.A2E_API_KEY || '';

const MAX_BODY = 20 * 1024 * 1024; // 20 MB
const MAX_UPLOAD = 15 * 1024 * 1024; // 15 MB
const UPLOAD_TTL_MS = 60 * 60 * 1000; // 1 hora
const SESSION_DAYS = 30;

/* Pacotes de créditos vendidos no app (preço em R$ — o dono edita aqui ou
   via PACK_PRICES_JSON, ex.: {"30":9.9,"100":24.9,"300":59.9,"1000":149.9}). */
let PACKS = { 30: 9.90, 100: 24.90, 300: 59.90, 1000: 149.90 };
try {
  if (process.env.PACK_PRICES_JSON) {
    const p = JSON.parse(process.env.PACK_PRICES_JSON);
    Object.keys(p).forEach(function (k) { PACKS[Number(k)] = Number(p[k]); });
  }
} catch (e) { /* mantém a tabela padrão */ }

/* Custo de cada uso, em créditos do app (o dono edita aqui).
   A2E: valores da tabela oficial a2e.ai/pricing, arredondados para o uso
   típico (ex.: foto falante V1 de 5 s = 30). Gemini/Pollo: 1 texto, 5 imagem, 20 vídeo. */
const COST = {
  geminiText: 1,
  geminiImage: 5,
  geminiVideo: 20,
  polloImage: 5,
  polloVideo: 20,
  a2e: {
    '/v1/usertext2image/start': 10,
    '/v1/userimage2video/start': 30,
    '/v1/usergptimage/start': 20,
    '/v1/userwan27image/start': 8,
    '/v1/talkingphoto/start': 30,
    '/v1/talkingvideo/start': 30,
    '/v1/virtualtryon/start': 10,
    '/v1/motiontransfer/start': 30,
    '/v1/userphotobook/start': 10,
    '/v1/userfaceswaptask/add': 1,
    '/v1/headswap/start': 10,
    '/v1/seedance2video/start': 40,
    '/v1/uservoice/training': 0,
    '/v1/seedaudio/generate': 10
  },
  a2eDefault: 10
};

/* ---------------- banco simples (JSON em ./data/db.json) ---------------- */
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    db.users = db.users || [];
    db.sessions = db.sessions || {};
    db.orders = db.orders || [];
    return db;
  } catch (e) {
    return { users: [], sessions: {}, orders: [] };
  }
}
let DB = loadDb();
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}
function findUserByEmail(email) {
  return DB.users.find(function (u) { return u.email === String(email).toLowerCase(); });
}
function findUserById(id) {
  return DB.users.find(function (u) { return u.id === id; });
}

/* ---------------- senhas e tokens (nunca guardamos senha aberta) ---------------- */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function newId() { return crypto.randomBytes(16).toString('hex'); }
function createSession(userId) {
  const token = newToken();
  DB.sessions[token] = { userId: userId, expires: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000 };
  saveDb();
  return token;
}
function authUser(req, urlObj) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  let token = m ? m[1] : null;
  if (!token && urlObj) token = urlObj.searchParams.get('token');
  if (!token) return null;
  const s = DB.sessions[token];
  if (!s || s.expires < Date.now()) return null;
  return findUserById(s.userId) || null;
}

/* ---------------- utilidades HTTP ---------------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-admin-token',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  });
  res.end(body);
}
function sendRaw(res, code, buf, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/octet-stream',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(buf);
}
function err(res, code, message, extra) {
  const o = { error: { message: message } };
  if (extra) Object.assign(o.error, extra);
  return send(res, code, o);
}
function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let total = 0;
    req.on('data', function (c) {
      total += c.length;
      if (total > (limit || MAX_BODY)) { reject(new Error('Corpo muito grande.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (e) { throw new Error('JSON inválido.'); }
}
function log(req, code, ms) {
  // Log sem segredos: só método, caminho e resultado.
  console.log(new Date().toISOString(), req.method, req.url.split('?')[0], code, ms + 'ms');
}
function publicBase(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return proto + '://' + req.headers.host;
}

/* ---------------- rate limit simples (por IP) ---------------- */
const RL = new Map();
function rateLimited(req, max, windowMs) {
  const ip = req.socket.remoteAddress || 'x';
  const now = Date.now();
  const key = ip + '|' + Math.floor(now / windowMs);
  const n = (RL.get(key) || 0) + 1;
  RL.set(key, n);
  if (RL.size > 5000) RL.clear();
  return n > max;
}

/* ---------------- limpeza de uploads antigos ---------------- */
const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a'
};
function sweepUploads() {
  try {
    const now = Date.now();
    fs.readdirSync(UPLOAD_DIR).forEach(function (f) {
      const p = path.join(UPLOAD_DIR, f);
      try { if (now - fs.statSync(p).mtimeMs > UPLOAD_TTL_MS) fs.unlinkSync(p); } catch (e) { /* ignora */ }
    });
  } catch (e) { /* ignora */ }
}
setInterval(sweepUploads, 15 * 60 * 1000).unref();
sweepUploads();

/* ---------------- proxy para as IAs ---------------- */
async function proxyUpstream(res, upstreamUrl, method, headers, bodyBuf, charge) {
  // charge: {user, cost} | null — desconta antes, devolve se a IA falhar.
  if (charge) {
    charge.user.credits -= charge.cost;
    saveDb();
  }
  let up;
  try {
    up = await fetch(upstreamUrl, { method: method, headers: headers, body: bodyBuf });
  } catch (e) {
    if (charge) { charge.user.credits += charge.cost; saveDb(); }
    return err(res, 502, 'Não consegui falar com a IA. Tente de novo em instantes.');
  }
  const text = await up.text();
  if (!up.ok && charge) { charge.user.credits += charge.cost; saveDb(); }
  res.writeHead(up.status, {
    'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(text);
}
function a2eCost(pathname) {
  const p = pathname.toLowerCase();
  if (COST.a2e[p] !== undefined) return COST.a2e[p];
  if (p.indexOf('/start') >= 0 || p.indexOf('/add') >= 0 || p.indexOf('/generate') >= 0 || p.indexOf('/training') >= 0) return COST.a2eDefault;
  return 0; // consultas de andamento (detail/list) não cobram de novo
}
function geminiCost(pathname) {
  const p = pathname.toLowerCase();
  if (p.indexOf('predictlongrunning') >= 0) return COST.geminiVideo;
  if (p.indexOf('image') >= 0) return COST.geminiImage;
  return COST.geminiText;
}
function polloCost(pathname, method) {
  if (method !== 'POST') return 0;
  return pathname.toLowerCase().indexOf('/video') >= 0 ? COST.polloVideo : COST.polloImage;
}
function needCredits(res, user, cost) {
  if (cost <= 0) return true;
  if (user.credits < cost) {
    err(res, 402, 'Créditos insuficientes. Você tem ' + user.credits + ' e este uso custa ' + cost + '. Compre um pacote por Pix para continuar.', { code: 'INSUFFICIENT_CREDITS', balance: user.credits, cost: cost });
    return false;
  }
  return true;
}

/* ---------------- pesquisa na internet (grátis, sem chave) ----------------
   v1.7.3: a v1.7.2 não achava nada porque as duas fontes falham a partir de
   IPs de servidor: o DuckDuckGo Lite devolve página anti-robô (HTTP 202, sem
   resultados) e a Wikipédia limita (HTTP 429) com User-Agent genérico de
   navegador. Testado ao vivo: o Bing RSS devolve lixo para perguntas de
   notícia (controlador PID, Copa Airlines, Yahoo Mail) e NÃO pode ser a
   primeira fonte — por isso a ordem aqui é: 1) Google Notícias RSS, 2) Bing
   RSS, 3) Wikipédia (com User-Agent próprio, que a Wikimedia aceita),
   4) DuckDuckGo Lite (último recurso). A busca de notícias usa só as
   palavras-chave da pergunta + o ano atual (ex.: "copa brasil campeao
   2026"), porque a pergunta inteira ("qual time foi campeão recentemente
   ...") faz o ranking piorar. Para na primeira fonte com resultado
   RELEVANTE (título/resumo contém uma palavra-chave da pergunta). Cada
   fonte tem 5 s de limite; o pior caso fica em ~24 s, e o caso normal em
   1-2 s. Custo: 0 créditos. Nunca devolve 500 por causa da pesquisa: sem
   resultado, devolve [].
   v1.7.5: "campeão brasileiro" é ambíguo e o Google Notícias devolve
   notícia da Copa do Brasil (Palmeiras penta) em vez do campeão do
   Campeonato Brasileiro (Flamengo). Por isso a busca agora tenta a
   pergunta de MAIS DE UM JEITO: além da consulta normal, tenta variantes
   com o nome comum da competição (ex.: "brasileirao 2026 campeao" e
   "campeonato brasileiro 2026 campeao") e junta os resultados. Também
   ficou mais exigente: um resultado só vale se trouxer pelo menos 2
   palavras-chave da pergunta (antes bastava 1, e a notícia da Copa
   passava só por ter a palavra "campeão"). Para pergunta de campeão, só
   para de procurar quando já tem 3 resultados e pelo menos 1 deles fala
   de campeão. O app pode mandar o contexto da conversa (opcional):
   pergunta de continuação curta ("e quem ganhou?") herda as palavras da
   pergunta anterior. Tudo com prazo total de 15 s, para não demorar. */
const SEARCH_UA = 'FDOeditar/1.7.5 (https://github.com/ffenomeno20-boop/fdoeditar-servidor)';
function fetchTimeout(url, ms, headers) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms);
  return fetch(url, { signal: c.signal, headers: headers || {} }).finally(function () { clearTimeout(t); });
}
function stripTags(s) {
  return String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-fA-F]+);/g, function (m, n) { return String.fromCharCode(parseInt(n, 16)); });
}
function cleanText(s) { return decodeEntities(stripTags(s)).slice(0, 400); }
/* Tira acentos e deixa minúsculo, para comparar "grêmio" com "gremio". */
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
const STOPWORDS = {
  qual: 1, quais: 1, quem: 1, como: 1, quando: 1, onde: 1, para: 1, pela: 1, pelo: 1,
  com: 1, sem: 1, foi: 1, foram: 1, essa: 1, esse: 1, esta: 1, este: 1, isso: 1,
  desse: 1, dessa: 1, deste: 1, desta: 1, disso: 1, nesse: 1, nessa: 1,
  neste: 1, nesta: 1, nisso: 1, daquele: 1, daquela: 1, aquilo: 1,
  sobre: 1, ontem: 1, hoje: 1, mais: 1, muito: 1, ainda: 1, entao: 1, porque: 1,
  nao: 1, sim: 1, seu: 1, sua: 1, seus: 1, suas: 1, dos: 1, das: 1, aos: 1, uma: 1,
  uns: 1, umas: 1, era: 1, sao: 1, esta: 1, estao: 1, vai: 1, vou: 1, pode: 1,
  podem: 1, deve: 1, fazer: 1, saber: 1, dizer: 1, vez: 1, vezes: 1, depois: 1,
  antes: 1, entre: 1, ate: 1, nos: 1, nas: 1, por: 1, que: 1, de: 1, do: 1, da: 1,
  em: 1, no: 1, na: 1, os: 1, as: 1, o: 1, a: 1, e: 1, ou: 1, se: 1, ao: 1, time: 1,
  jogo: 1, jogos: 1, contra: 1, jogou: 1, jogaram: 1, ano: 1, anos: 1,
  recente: 1, recentemente: 1, atual: 1, atualmente: 1, ultimo: 1, ultima: 1,
  ultimos: 1, ultimas: 1
};
/* Palavras-chave da pergunta: palavras com 4+ letras que não são comuns.
   Ex.: "Qual time foi campeão recentemente da copa do Brasil" ->
   ["campeao", "recentemente", "copa", "brasil"]. */
function extractKeywords(q) {
  const words = norm(q).split(/[^a-z0-9]+/).filter(function (w) { return w.length >= 4 && !STOPWORDS[w] && !/^\d+$/.test(w); });
  const out = [];
  words.forEach(function (w) { if (out.indexOf(w) < 0) out.push(w); });
  return out;
}
/* Um resultado só vale se o título ou o resumo trouxer pelo menos uma
   palavra-chave da pergunta. Isso descarta o lixo que o Bing às vezes
   devolve (ex.: anúncio de e-mail) e deixa a busca passar para a próxima
   fonte em vez de responder com coisa errada. */
function isRelevant(r, keywords) {
  if (!keywords.length) return true;
  const hay = norm((r.title || '') + ' ' + (r.snippet || ''));
  return keywords.some(function (k) { return hay.indexOf(k) >= 0; });
}
/* Quantas palavras-chave o resultado traz. */
function matchCount(r, keywords) {
  const hay = norm((r.title || '') + ' ' + (r.snippet || ''));
  let n = 0;
  keywords.forEach(function (k) { if (hay.indexOf(k) >= 0) n++; });
  return n;
}
/* v1.7.5 — versão exigente: com 2+ palavras-chave, o resultado tem que
   trazer pelo menos 2 delas. Antes bastava 1, e a notícia da Copa do
   Brasil passava no "campeão brasileiro" só por ter a palavra "campeão",
   sem falar do Campeonato Brasileiro. Com 1 palavra-chave só, basta 1. */
function isRelevantStrict(r, keywords) {
  if (!keywords.length) return true;
  return matchCount(r, keywords) >= Math.min(2, keywords.length);
}
/* O resultado fala de campeão de verdade (e não só de prêmio, tabela ou
   "penta")? Vale para decidir se já dá para parar de procurar. */
function looksLikeChampionAnswer(r) {
  const hay = norm((r.title || '') + ' ' + (r.snippet || ''));
  return hay.indexOf('campeao') >= 0 || hay.indexOf('campea') >= 0
    || hay.indexOf('ganhou') >= 0 || hay.indexOf('venceu') >= 0;
}
/* v1.7.5 — mapa genérico de leituras alternativas de uma pergunta de
   campeão: o nome comum da competição. Nenhum nome de time aqui — só o
   nome da competição, que vale para qualquer ano e qualquer campeão.
   Ex.: "campeão brasileiro" (sem "copa") também vira "brasileirao" e
   "campeonato brasileiro", que é o jeito que o Google Notícias acha o
   campeão do Brasileirão em vez da notícia da Copa do Brasil. */
const CHAMPION_SYNONYMS = [
  { re: /campeao brasileiro/, notRe: /copa/, alts: ['brasileirao', 'campeonato brasileiro'] },
  { re: /campeao da copa|campeao copa/, notRe: null, alts: ['copa do brasil'] },
  { re: /campeao da libertadores|campeao libertadores/, notRe: null, alts: ['libertadores'] },
  { re: /campeao mundial/, notRe: null, alts: ['mundial de clubes'] }
];
/* Palavras-chave da última PERGUNTA do usuário no contexto da conversa
   (linha "Usuário: ..."). Se não houver linha de usuário, usa o contexto
   inteiro. Serve para pergunta de continuação curta herdar o assunto da
   pergunta anterior — e não palavras soltas da resposta ("desse", nome de
   time etc.), que puxariam a busca para o lado errado. */
function contextQuestionKeywords(context) {
  const lines = String(context || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*usu[aá]rio\s*:/i.test(lines[i])) {
      return extractKeywords(lines[i].replace(/^\s*usu[aá]rio\s*:/i, ''));
    }
  }
  return extractKeywords(context || '');
}
/* Variantes de consulta para a mesma pergunta, na ordem de tentativa.
   Cada variante traz { query, keywords }: a consulta e as palavras que
   um resultado precisa ter para valer. A 1ª é a de sempre (palavras-chave
   + ano). As seguintes são as leituras alternativas do mapa acima.
   O contexto da conversa (opcional, texto das últimas trocas) só entra
   de um jeito: se a pergunta atual for uma continuação curta, com menos
   de 2 palavras-chave (ex.: "e quem ganhou?"), ela herda as palavras da
   pergunta anterior, para procurar sobre o assunto que já estavam
   falando. Pergunta com assunto próprio não herda nada — o contexto não
   pode puxar a busca para a competição errada. */
function searchVariants(q, context) {
  const kw = extractKeywords(q);
  const m = /\b(19|20)\d{2}\b/.exec(String(q || ''));
  const year = m ? m[0] : String(new Date().getFullYear());
  const ctxKw = contextQuestionKeywords(context);
  let baseKw = kw.slice();
  if (baseKw.length < 2 && ctxKw.length) {
    ctxKw.slice(0, 3).forEach(function (w) { if (baseKw.indexOf(w) < 0) baseKw.push(w); });
  }
  const variants = [];
  function push(query, keywords) {
    const vq = String(query || '').replace(/\s+/g, ' ').trim();
    if (!vq) return;
    if (variants.some(function (v) { return v.query === vq; })) return;
    variants.push({ query: vq, keywords: keywords });
  }
  push((baseKw.join(' ') || q) + ' ' + year, baseKw);
  const nq = norm(q);
  CHAMPION_SYNONYMS.forEach(function (s) {
    if (s.re.test(nq) && (!s.notRe || !s.notRe.test(nq))) {
      s.alts.forEach(function (a) {
        const altKw = extractKeywords(a + ' campeao');
        const keys = kw.slice();
        altKw.forEach(function (w) { if (keys.indexOf(w) < 0) keys.push(w); });
        push(a + ' ' + year + ' campeao', keys);
      });
    }
  });
  return variants;
}
function rssTag(block, tag) {
  const m = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'i').exec(block);
  if (!m) return '';
  return cleanText(m[1].replace(/<!\[CDATA\[|\]\]>/g, ''));
}
function parseRss(xml, useTitleAsSnippet) {
  const out = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null && out.length < 5) {
    const title = rssTag(m[1], 'title');
    const link = rssTag(m[1], 'link');
    if (!title) continue;
    const snippet = useTitleAsSnippet ? title : (rssTag(m[1], 'description') || title);
    out.push({ title: title, url: link, snippet: snippet });
  }
  return out;
}
async function bingRss(q, ms) {
  const u = 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&format=rss';
  const r = await fetchTimeout(u, ms || 5000, { 'User-Agent': SEARCH_UA });
  if (!r.ok) return [];
  return parseRss(await r.text(), false);
}
async function googleNewsRss(q, ms) {
  const u = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=pt-BR&gl=BR&ceid=BR:pt-419';
  const r = await fetchTimeout(u, ms || 5000, { 'User-Agent': SEARCH_UA });
  if (!r.ok) return [];
  /* A descrição do Google Notícias só traz links; o título é o resumo. */
  return parseRss(await r.text(), true);
}
function ddgRealUrl(href) {
  let h = String(href || '').trim();
  const m = /[?&]uddg=([^&]+)/.exec(h);
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { /* usa o original */ } }
  if (h.indexOf('//') === 0) h = 'https:' + h;
  return h;
}
function parseDdgLite(html) {
  const out = [];
  const links = [];
  const linkRe = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    if (m[0].indexOf('result-link') < 0) continue;
    const hm = /href=["']([^"']+)["']/.exec(m[0]);
    if (!hm) continue;
    links.push({ title: cleanText(m[1]), url: ddgRealUrl(hm[1]) });
  }
  const snips = [];
  const snipRe = /<td\b[^>]*class=["']result-snippet["'][^>]*>([\s\S]*?)<\/td>/gi;
  while ((m = snipRe.exec(html)) !== null) snips.push(cleanText(m[1]));
  for (let i = 0; i < links.length && out.length < 5; i++) {
    if (!links[i].title) continue;
    out.push({ title: links[i].title, url: links[i].url, snippet: snips[i] || '' });
  }
  return out;
}
async function wikiSearch(q, ms) {
  const u = 'https://pt.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(q) + '&srlimit=3&format=json';
  const r = await fetchTimeout(u, ms || 5000, { 'User-Agent': SEARCH_UA });
  if (!r.ok) return [];
  const j = await r.json();
  const list = ((j.query || {}).search) || [];
  const out = list.slice(0, 3).map(function (s) {
    return { title: s.title, url: 'https://pt.wikipedia.org/wiki/' + encodeURIComponent(String(s.title).replace(/ /g, '_')), snippet: cleanText(s.snippet) };
  });
  /* Enriquecimento: o resumo do 1º artigo costuma dizer quem ganhou. */
  if (out.length) {
    try {
      const eu = 'https://pt.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exintro=1&titles=' + encodeURIComponent(out[0].title) + '&format=json';
      const er = await fetchTimeout(eu, 4000, { 'User-Agent': SEARCH_UA });
      if (er.ok) {
        const ej = await er.json();
        const pages = ((ej.query || {}).pages) || {};
        const first = pages[Object.keys(pages)[0]];
        const ext = String((first && first.extract) || '').replace(/\s+/g, ' ').trim().slice(0, 600);
        if (ext) out[0].snippet = ext;
      }
    } catch (e) { /* mantém o resumo da busca */ }
  }
  return out;
}
async function ddgSearch(q, ms) {
  const r = await fetchTimeout('https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(q), ms || 5000, { 'User-Agent': SEARCH_UA });
  if (!r.ok) return [];
  return parseDdgLite(await r.text());
}
/* v1.7.5: tenta a pergunta de MAIS DE UM JEITO e junta os resultados
   (sem repetir), em vez de parar na primeira fonte. Ordem: para cada
   variante, Google Notícias RSS e depois Bing RSS; depois Wikipédia e
   DuckDuckGo com a pergunta original. Fase 1: para pergunta de campeão,
   só vale resultado com 2+ palavras-chave (exigente); para pergunta
   comum, vale 1 palavra-chave como antes. Só para de procurar quando já
   tem 3 resultados e — se a pergunta for de campeão — pelo menos 1 deles
   fala de campeão. Se a fase 1 não achar nada, fase 2 (frouxa, como
   antes): vale 1 palavra-chave, Google Notícias e Bing na variante base.
   Prazo total de 15 s: cada chamada usa no máximo 4 s e o que passar do
   prazo é pulado, para a busca nunca demorar como na v1.7.2. */
async function webSearch(q, context) {
  const deadline = Date.now() + 15000;
  const timeLeft = function () { return deadline - Date.now(); };
  const callMs = function () { return Math.max(500, Math.min(4000, timeLeft())); };
  const kw = extractKeywords(q);
  const variants = searchVariants(q, context);
  const isChamp = /campeao|ganhou|venceu/.test(norm(q));
  const merged = [];
  function addAll(list) {
    list.forEach(function (r) {
      const key = norm(r.url || '') + '|' + norm(r.title || '');
      const dup = merged.some(function (x) { return norm(x.url || '') + '|' + norm(x.title || '') === key; });
      if (!dup) merged.push(r);
    });
  }
  function goodEnough() {
    if (merged.length < 3) return false;
    if (!isChamp) return true;
    return merged.some(looksLikeChampionAnswer);
  }
  /* Fase 1 — exigente SÓ para pergunta de campeão/resultado: aí um
     resultado tem que trazer 2+ palavras-chave, senão a notícia da Copa
     passa no "campeão brasileiro" só por ter a palavra "campeão". Para
     pergunta comum ("quem é o presidente..."), vale 1 palavra-chave
     como antes — senão a resposta some: a notícia que diz quem é o
     presidente nem sempre traz "presidente" e "Brasil" no título. */
  const useStrict = isChamp;
  const passFilter = function (r, keys) { return useStrict ? isRelevantStrict(r, keys) : isRelevant(r, keys); };
  for (let vi = 0; vi < variants.length && timeLeft() > 500 && !goodEnough(); vi++) {
    const v = variants[vi];
    const sources = [googleNewsRss, bingRss];
    for (let si = 0; si < sources.length && timeLeft() > 500 && !goodEnough(); si++) {
      try {
        const res = await sources[si](v.query, callMs());
        addAll(res.filter(function (r) { return passFilter(r, v.keywords); }));
      } catch (e) { /* próxima fonte */ }
    }
  }
  if (!goodEnough() && timeLeft() > 500) {
    try {
      const res = await wikiSearch(q, callMs());
      addAll(res.filter(function (r) { return passFilter(r, kw); }));
    } catch (e) { /* próxima fonte */ }
  }
  if (!goodEnough() && timeLeft() > 500) {
    try {
      const res = await ddgSearch(q, callMs());
      addAll(res.filter(function (r) { return passFilter(r, kw); }));
    } catch (e) { /* sem resultado */ }
  }
  if (merged.length) return merged.slice(0, 5);
  /* Fase 2 — frouxa (não achou nada exigente): vale 1 palavra-chave. */
  for (let vi = 0; vi < variants.length && timeLeft() > 500 && !merged.length; vi++) {
    const v = variants[vi];
    const sources = [googleNewsRss, bingRss];
    for (let si = 0; si < sources.length && timeLeft() > 500 && !merged.length; si++) {
      try {
        const res = await sources[si](v.query, callMs());
        addAll(res.filter(function (r) { return isRelevant(r, v.keywords); }));
      } catch (e) { /* próxima fonte */ }
    }
  }
  return merged.slice(0, 5);
}

/* ---------------- rotas ---------------- */
const server = http.createServer(async function (req, res) {
  const t0 = Date.now();
  const origEnd = res.end.bind(res);
  let logged = false;
  res.end = function () {
    if (!logged) { logged = true; log(req, res.statusCode || 200, Date.now() - t0); }
    return origEnd.apply(res, arguments);
  };
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-admin-token', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS' });
      return res.end();
    }
    const u = new URL(req.url, 'http://x');
    const pathname = u.pathname;

    /* --- saúde (pública, sem segredos) --- */
    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, {
        ok: true, version: VERSION,
        gemini: GEMINI_KEY.length > 0, pollo: POLLO_KEY.length > 0, a2e: A2E_KEY.length > 0
      });
    }

    /* --- arquivos de upload (públicos por nome aleatório, 1 hora) --- */
    if (req.method === 'GET' && pathname.indexOf('/uploads/') === 0) {
      const name = pathname.slice('/uploads/'.length);
      if (!/^[a-f0-9]{32}\.(jpg|jpeg|png|webp|mp4|mov|webm|mp3|wav|m4a)$/.test(name)) return err(res, 400, 'Arquivo inválido.');
      const file = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(file)) return err(res, 404, 'Arquivo expirado ou não encontrado.');
      const ext = name.split('.').pop();
      const type = Object.keys(MIME_EXT).find(function (k) { return MIME_EXT[k] === ext; }) || 'application/octet-stream';
      return sendRaw(res, 200, fs.readFileSync(file), type);
    }

    /* --- autenticação --- */
    if (pathname === '/api/auth/register' && req.method === 'POST') {
      if (rateLimited(req, 20, 60 * 1000)) return err(res, 429, 'Muitas tentativas. Aguarde um minuto.');
      const b = await readJson(req);
      const name = String(b.name || '').trim().slice(0, 60) || 'Fenômeno';
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err(res, 400, 'E-mail inválido.');
      if (password.length < 6) return err(res, 400, 'A senha precisa de pelo menos 6 caracteres.');
      if (findUserByEmail(email)) return err(res, 409, 'Este e-mail já tem conta. Use Entrar.');
      const salt = crypto.randomBytes(16).toString('hex');
      const user = { id: newId(), name: name, email: email, salt: salt, passHash: hashPassword(password, salt), credits: 30, createdAt: Date.now() };
      DB.users.push(user);
      const token = createSession(user.id);
      saveDb();
      return send(res, 201, { token: token, user: { id: user.id, name: user.name, email: user.email, credits: user.credits } });
    }
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      if (rateLimited(req, 20, 60 * 1000)) return err(res, 429, 'Muitas tentativas. Aguarde um minuto.');
      const b = await readJson(req);
      const user = findUserByEmail(b.email || '');
      if (!user || hashPassword(b.password || '', user.salt) !== user.passHash) return err(res, 401, 'E-mail ou senha incorretos.');
      const token = createSession(user.id);
      saveDb();
      return send(res, 200, { token: token, user: { id: user.id, name: user.name, email: user.email, credits: user.credits } });
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const h = req.headers['authorization'] || '';
      const m = /^Bearer\s+(.+)$/.exec(h);
      if (m && DB.sessions[m[1]]) { delete DB.sessions[m[1]]; saveDb(); }
      return send(res, 200, { ok: true });
    }

    /* --- tudo abaixo exige login (exceto o admin do dono, que usa x-admin-token) --- */
    if (rateLimited(req, 120, 60 * 1000)) return err(res, 429, 'Muitas requisições. Aguarde um pouco.');
    const user = authUser(req, u);
    const isAdminRoute = pathname.indexOf('/api/admin/') === 0;
    if (!isAdminRoute && (pathname.indexOf('/api/') === 0 || pathname.indexOf('/gemini') === 0 || pathname.indexOf('/pollo') === 0 || pathname.indexOf('/a2e') === 0)) {
      if (!user) return err(res, 401, 'Faça login para usar a IA.');
    }

    if (pathname === '/api/me' && req.method === 'GET') {
      return send(res, 200, { id: user.id, name: user.name, email: user.email, credits: user.credits });
    }

    /* --- pesquisa na internet (grátis; a resposta do Gemini continua custando 1 crédito) --- */
    if (pathname === '/api/websearch' && req.method === 'POST') {
      try {
        const b = await readJson(req);
        const q = String(b.q || '').trim().slice(0, 200);
        if (!q) return send(res, 200, { results: [] });
        /* v1.7.5: o app pode mandar o contexto da conversa (últimas
           trocas, texto simples, opcional) para a busca desambiguar
           pergunta de continuação. Sem contexto, funciona como antes. */
        const context = String(b.context || '').slice(0, 2000);
        const results = await webSearch(q, context);
        return send(res, 200, { results: results });
      } catch (e) {
        return send(res, 200, { results: [] });
      }
    }
    if (pathname === '/api/prices' && req.method === 'GET') {
      const packs = Object.keys(PACKS).map(function (k) { return { credits: Number(k), price: PACKS[k] }; });
      return send(res, 200, { packs: packs, costs: { geminiText: COST.geminiText, geminiImage: COST.geminiImage, geminiVideo: COST.geminiVideo, polloImage: COST.polloImage, polloVideo: COST.polloVideo } });
    }

    /* --- upload para o servidor (a IA lê pela URL pública do servidor) --- */
    if (pathname === '/api/upload' && req.method === 'POST') {
      const b = await readJson(req);
      const dataUrl = String(b.dataUrl || '');
      const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
      if (!m || !MIME_EXT[m[1]]) return err(res, 400, 'Arquivo inválido. Envie foto, vídeo ou áudio.');
      const raw = Buffer.from(m[2], 'base64');
      if (raw.length > MAX_UPLOAD || raw.length === 0) return err(res, 400, 'Arquivo muito grande (máximo 15 MB).');
      const name = crypto.randomBytes(16).toString('hex') + '.' + MIME_EXT[m[1]];
      fs.writeFileSync(path.join(UPLOAD_DIR, name), raw);
      return send(res, 201, { url: publicBase(req) + '/uploads/' + name, expiresInMinutes: 60 });
    }

    /* --- comprar créditos por Pix (pedido pendente; o dono confirma) --- */
    if (pathname === '/api/buy' && req.method === 'POST') {
      const b = await readJson(req);
      const credits = Number(b.credits);
      if (!PACKS[credits]) return err(res, 400, 'Pacote inválido. Escolha 30, 100, 300 ou 1.000 créditos.');
      const order = { id: newId(), userId: user.id, credits: credits, price: PACKS[credits], status: 'pending', createdAt: Date.now() };
      DB.orders.push(order);
      saveDb();
      return send(res, 201, { orderId: order.id, credits: credits, price: order.price, pixKey: PIX_KEY, status: 'pending', note: 'Pague por Pix e avise: o dono confirma o pedido e os créditos entram na sua conta.' });
    }
    if (pathname === '/api/my-orders' && req.method === 'GET') {
      return send(res, 200, { orders: DB.orders.filter(function (o) { return o.userId === user.id; }).map(function (o) { return { id: o.id, credits: o.credits, price: o.price, status: o.status, createdAt: o.createdAt }; }) });
    }

    /* --- admin do dono (confirmar Pix) --- */
    if (pathname.indexOf('/api/admin/') === 0) {
      if (!ADMIN_TOKEN) return err(res, 503, 'Confirmação de pagamento desligada: configure ADMIN_TOKEN no servidor.');
      if (req.headers['x-admin-token'] !== ADMIN_TOKEN) return err(res, 403, 'Acesso negado.');
      if (pathname === '/api/admin/orders' && req.method === 'GET') {
        return send(res, 200, { orders: DB.orders.filter(function (o) { return o.status === 'pending'; }) });
      }
      if (pathname === '/api/admin/confirm-order' && req.method === 'POST') {
        const b = await readJson(req);
        const order = DB.orders.find(function (o) { return o.id === b.orderId; });
        if (!order) return err(res, 404, 'Pedido não encontrado.');
        if (order.status === 'confirmed') return send(res, 200, { ok: true, already: true });
        const buyer = findUserById(order.userId);
        if (!buyer) return err(res, 404, 'Usuário do pedido não encontrado.');
        order.status = 'confirmed';
        order.confirmedAt = Date.now();
        buyer.credits += order.credits;
        saveDb();
        return send(res, 200, { ok: true, email: buyer.email, credits: buyer.credits });
      }
      return err(res, 404, 'Rota de admin não encontrada.');
    }

    /* --- baixar vídeo do Gemini (o servidor coloca a chave; o app nunca vê) --- */
    if (pathname === '/api/gemini-file' && req.method === 'GET') {
      if (!GEMINI_KEY) return err(res, 503, 'Servidor sem chave do Gemini.');
      const target = u.searchParams.get('url') || '';
      if (target.indexOf('https://generativelanguage.googleapis.com/') !== 0) return err(res, 400, 'URL inválida.');
      const sep = target.indexOf('?') < 0 ? '?key=' : '&key=';
      let up;
      try { up = await fetch(target + sep + encodeURIComponent(GEMINI_KEY)); } catch (e) { return err(res, 502, 'Não consegui baixar o vídeo.'); }
      if (!up.ok) return err(res, up.status, 'A IA não devolveu o vídeo.');
      const buf = Buffer.from(await up.arrayBuffer());
      return sendRaw(res, 200, buf, up.headers.get('content-type') || 'video/mp4');
    }

    /* --- Gemini (proxy; a chave fica aqui) --- */
    if (pathname.indexOf('/gemini') === 0) {
      if (!GEMINI_KEY) return err(res, 503, 'Servidor sem chave do Gemini. O dono precisa configurar GEMINI_API_KEY.');
      const rest = pathname.slice('/gemini'.length) || '/';
      const cost = req.method === 'POST' ? geminiCost(rest) : 0;
      if (!needCredits(res, user, cost)) return;
      const body = req.method === 'POST' ? await readBody(req) : null;
      return proxyUpstream(res, 'https://generativelanguage.googleapis.com/v1beta' + rest + u.search, req.method,
        { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY }, body,
        cost ? { user: user, cost: cost } : null);
    }

    /* --- Pollo (proxy; a chave fica aqui) --- */
    if (pathname.indexOf('/pollo') === 0) {
      if (!POLLO_KEY) return err(res, 503, 'Servidor sem chave do Pollo. O dono precisa configurar POLLO_API_KEY.');
      const rest = pathname.slice('/pollo'.length) || '/';
      const cost = polloCost(rest, req.method);
      if (!needCredits(res, user, cost)) return;
      const body = req.method === 'POST' ? await readBody(req) : null;
      return proxyUpstream(res, 'https://pollo.ai/api/platform' + rest + u.search, req.method,
        { 'Content-Type': 'application/json', 'x-api-key': POLLO_KEY }, body,
        cost ? { user: user, cost: cost } : null);
    }

    /* --- A2E (proxy; a chave fica aqui) --- */
    if (pathname.indexOf('/a2e') === 0) {
      if (!A2E_KEY) return err(res, 503, 'Servidor sem chave da A2E. O dono precisa configurar A2E_API_KEY (plano Pro).');
      const rest = pathname.slice('/a2e'.length) || '/';
      const cost = req.method === 'POST' ? a2eCost(rest) : 0;
      if (!needCredits(res, user, cost)) return;
      const body = req.method === 'POST' ? await readBody(req) : null;
      return proxyUpstream(res, 'https://api.a2e.ai' + rest + u.search, req.method,
        { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + A2E_KEY }, body,
        cost ? { user: user, cost: cost } : null);
    }

    return err(res, 404, 'Rota não encontrada.');
  } catch (e) {
    return err(res, 500, 'Erro no servidor: ' + (e && e.message ? e.message : 'erro interno'));
  }
});

server.listen(PORT, function () {
  console.log('FDOeditar v' + VERSION + ' na porta ' + PORT
    + ' | Gemini: ' + (GEMINI_KEY ? 'OK' : 'AUSENTE')
    + ' | Pollo: ' + (POLLO_KEY ? 'OK' : 'AUSENTE')
    + ' | A2E: ' + (A2E_KEY ? 'OK' : 'AUSENTE')
    + ' | Admin: ' + (ADMIN_TOKEN ? 'OK' : 'DESLIGADO'));
});
