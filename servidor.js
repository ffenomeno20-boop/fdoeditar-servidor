/*
 * FDOeditar v1.5 — servidor seguro (proxy de IA + contas + créditos).
 *
 * COMO FUNCIONA (leia antes de mexer):
 * - As chaves da A2E, do Gemini e do Pollo ficam SÓ neste servidor, lidas
 *   das variáveis de ambiente (GEMINI_API_KEY, POLLO_API_KEY, A2E_API_KEY).
 *   A chave do Tavily (TAVILY_API_KEY, pesquisa feita para IA) também
 *   fica só aqui. Nunca coloque chave neste arquivo, nunca devolva chave
 *   numa resposta e nunca imprima chave em log. O APK não contém
 *   nenhuma chave.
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
 * - v1.8.5 — Mercado Pago (Pix automático, SÓ ele): com MP_ACCESS_TOKEN
 *   no ambiente, /api/buy cria o Pix no Mercado Pago e devolve o QR
 *   Code e o copia e cola do MP; o webhook /api/mp/webhook confirma o
 *   pagamento e libera os créditos sozinhos. Sem o token, ou se o MP
 *   falhar, /api/buy devolve 503 e o app avisa para tentar de novo —
 *   não existe mais Pix manual (chave do Nubank) na compra.
 *   O token nunca aparece em resposta nem em log.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const VERSION = '1.8.5';
/* v1.8.2 — conta do dono (painel escondido com PIN, chave Pix no servidor).
   O dono é identificado pelo e-mail; troque por OWNER_EMAIL no ambiente
   se a conta do dono mudar. O e-mail do dono NÃO é segredo (é o login
   dele), mas o PIN e as chaves nunca aparecem em resposta nem em log. */
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || 'ffenomeno20@gmail.com').toLowerCase();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const POLLO_KEY = process.env.POLLO_API_KEY || '';
const A2E_KEY = process.env.A2E_API_KEY || '';
/* v1.7.8 — Tavily (API de pesquisa feita para IA): a chave fica SÓ no
   Environment da Render (TAVILY_API_KEY); nunca aparece em log nem em
   resposta. Sem a chave, o servidor nem tenta o Tavily e a pesquisa
   antiga continua igual. TAVILY_BASE_URL só existe para teste local
   (o teste usa um servidor falso no lugar da api.tavily.com); na Render
   não é configurado. */
const TAVILY_KEY = process.env.TAVILY_API_KEY || '';
const TAVILY_BASE_URL = (process.env.TAVILY_BASE_URL || 'https://api.tavily.com').replace(/\/+$/, '');
/* v1.8.5 — Mercado Pago (Pix automático, SÓ ele): o access token de
   PRODUÇÃO (começa com APP_USR-) fica SÓ no Environment da Render
   (MP_ACCESS_TOKEN); nunca aparece em log nem em resposta. Sem ele,
   /api/buy devolve 503 e o app avisa para tentar de novo. MP_BASE_URL
   só existe para teste local (o teste usa um servidor falso no lugar
   da api.mercadopago.com); na Render não é configurado. */
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const MP_BASE_URL = (process.env.MP_BASE_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');

const MAX_BODY = 20 * 1024 * 1024; // 20 MB
const MAX_UPLOAD = 15 * 1024 * 1024; // 15 MB
const UPLOAD_TTL_MS = 60 * 60 * 1000; // 1 hora
const SESSION_DAYS = 30;

/* Pacotes de créditos vendidos no app (preço em R$ — o dono edita aqui ou
   via PACK_PRICES_JSON, ex.: {"30":9.9,"100":24.9,"300":59.9,"1000":149.9}). */
let PACKS = { 50: 20.00, 100: 39.00, 300: 69.00, 1000: 149.90 };
try {
  if (process.env.PACK_PRICES_JSON) {
    const p = JSON.parse(process.env.PACK_PRICES_JSON);
    Object.keys(p).forEach(function (k) { PACKS[Number(k)] = Number(p[k]); });
  }
} catch (e) { /* mantém a tabela padrão */ }

/* Custo de cada uso, em créditos do app (o dono edita aqui).
   A2E: valores da tabela oficial a2e.ai/pricing, conferidos em 2026-12-07.
   Vídeo é cobrado POR SEGUNDO (taxa × duração), igual a A2E cobra — ver
   a2eCost() abaixo. Gemini/Pollo: 1 texto, 5 imagem, 100 vídeo. */
const COST = {
  geminiText: 1,
  geminiImage: 5,
  geminiVideo: 100,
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

/* ---------------- banco de dados (db.json ou Supabase) ----------------
   v1.8.3: os dados (usuários, sessões, pedidos, configurações) podem
   viver no Supabase — tabelas users, sessions, orders e settings, ver
   supabase-tabelas.sql. O servidor lê SUPABASE_URL e
   SUPABASE_SERVICE_ROLE_KEY do ambiente (Render → Environment). Sem as
   duas, continua no db.json exatamente como antes (fallback, igual ao
   Tavily sem chave): o servidor nunca quebra por falta do Supabase.
   A chave service_role NUNCA aparece em resposta nem em log — só no
   cabeçalho Authorization das chamadas REST do servidor. /health só
   mostra supabase:true/false. */
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    db.users = db.users || [];
    db.sessions = db.sessions || {};
    db.orders = db.orders || [];
    db.settings = db.settings || {};
    return db;
  } catch (e) {
    return { users: [], sessions: {}, orders: [], settings: {} };
  }
}
let DB = loadDb();
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

/* --- cliente REST do Supabase (fetch nativo, sem dependência nova) --- */
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_ON = SUPABASE_URL.length > 0 && SUPABASE_KEY.length > 0;
function sbHeaders(extra) {
  return Object.assign({ apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY, 'Content-Type': 'application/json' }, extra || {});
}
async function sbReq(path, opts) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, 10000);
  try {
    const o = Object.assign({}, opts || {});
    o.signal = c.signal;
    o.headers = sbHeaders(o.headers);
    if (o.body == null) delete o.body;
    return await fetch(SUPABASE_URL + '/rest/v1/' + path, o);
  } finally { clearTimeout(t); }
}
async function sbList(path) {
  const r = await sbReq(path, { method: 'GET' });
  if (!r.ok) throw new Error('Supabase falhou (' + r.status + ').');
  const j = await r.json().catch(function () { return null; });
  return Array.isArray(j) ? j : [];
}
async function sbOne(path) {
  const list = await sbList(path);
  return list.length ? list[0] : null;
}
async function sbWrite(path, method, body, extraHeaders) {
  const r = await sbReq(path, { method: method, headers: extraHeaders || {}, body: body == null ? null : JSON.stringify(body) });
  if (!r.ok) throw new Error('Supabase falhou (' + r.status + ').');
  return r;
}
/* Conversão entre o objeto do app (camelCase) e a linha do Supabase
   (snake_case, igual ao supabase-tabelas.sql). */
function userToRow(u) {
  return {
    id: u.id, name: u.name, email: u.email, salt: u.salt, pass_hash: u.passHash,
    credits: u.credits, created_at: u.createdAt,
    recovery_salt: u.recoverySalt || null, recovery_hash: u.recoveryHash || null,
    recovery_shown: !!u.recoveryShown,
    owner_pin_salt: u.ownerPinSalt || null, owner_pin_hash: u.ownerPinHash || null,
    pin_fails: u.pinFails || 0, pin_locked_until: u.pinLockedUntil || 0
  };
}
function rowToUser(r) {
  return {
    id: r.id, name: r.name, email: r.email, salt: r.salt, passHash: r.pass_hash,
    credits: Number(r.credits || 0), createdAt: Number(r.created_at || 0),
    recoverySalt: r.recovery_salt || undefined, recoveryHash: r.recovery_hash || undefined,
    recoveryShown: !!r.recovery_shown,
    ownerPinSalt: r.owner_pin_salt || undefined, ownerPinHash: r.owner_pin_hash || undefined,
    pinFails: Number(r.pin_fails || 0), pinLockedUntil: Number(r.pin_locked_until || 0)
  };
}
function orderToRow(o) {
  return { id: o.id, user_id: o.userId, credits: o.credits, price: o.price, status: o.status, created_at: o.createdAt, confirmed_at: o.confirmedAt || null };
}
function rowToOrder(r) {
  const o = { id: r.id, userId: r.user_id, credits: Number(r.credits), price: Number(r.price), status: r.status, createdAt: Number(r.created_at) };
  if (r.confirmed_at != null) o.confirmedAt = Number(r.confirmed_at);
  return o;
}
function rowToSession(r) { return { userId: r.user_id, expires: Number(r.expires) }; }

/* --- "store": a mesma interface para os dois bancos. As rotas só falam
   com o store; o resto do servidor não sabe onde os dados vivem. --- */
const store = {
  /* db.json (fallback): tudo na memória + arquivo, como antes. */
  json: {
    async getUserByEmail(email) { return DB.users.find(function (u) { return u.email === String(email).toLowerCase(); }) || null; },
    async getUserById(id) { return DB.users.find(function (u) { return u.id === id; }) || null; },
    async insertUser(user) { DB.users.push(user); saveDb(); return user; },
    async updateUser(user) { saveDb(); return user; },
    async createSession(userId) {
      const token = newToken();
      DB.sessions[token] = { userId: userId, expires: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000 };
      saveDb();
      return token;
    },
    async getSession(token) { return DB.sessions[token] || null; },
    async deleteSession(token) { delete DB.sessions[token]; saveDb(); },
    async deleteSessionsForUser(userId) {
      Object.keys(DB.sessions).forEach(function (t) { if (DB.sessions[t].userId === userId) delete DB.sessions[t]; });
      saveDb();
    },
    async insertOrder(order) { DB.orders.push(order); saveDb(); return order; },
    async getOrderById(id) { return DB.orders.find(function (o) { return o.id === id; }) || null; },
    async updateOrder(order) { saveDb(); return order; },
    async listOrdersByUser(userId) { return DB.orders.filter(function (o) { return o.userId === userId; }); },
    async listPendingOrders() { return DB.orders.filter(function (o) { return o.status === 'pending'; }); },
    async getSetting(key) { return DB.settings[key] || ''; },
    async setSetting(key, value) { DB.settings[key] = String(value); saveDb(); }
  },
  /* Supabase (REST): uma chamada por operação; nada fica guardado na
     memória do servidor, então os dados sobrevivem a redeploy. */
  sb: {
    async getUserByEmail(email) {
      const row = await sbOne('users?email=eq.' + encodeURIComponent(String(email).toLowerCase()) + '&select=*');
      return row ? rowToUser(row) : null;
    },
    async getUserById(id) {
      const row = await sbOne('users?id=eq.' + encodeURIComponent(id) + '&select=*');
      return row ? rowToUser(row) : null;
    },
    async insertUser(user) { await sbWrite('users', 'POST', userToRow(user)); return user; },
    async updateUser(user) { await sbWrite('users?id=eq.' + encodeURIComponent(user.id), 'PATCH', userToRow(user)); return user; },
    async createSession(userId) {
      const token = newToken();
      await sbWrite('sessions', 'POST', { token: token, user_id: userId, expires: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000 });
      return token;
    },
    async getSession(token) {
      const row = await sbOne('sessions?token=eq.' + encodeURIComponent(token) + '&select=*');
      return row ? rowToSession(row) : null;
    },
    async deleteSession(token) { await sbWrite('sessions?token=eq.' + encodeURIComponent(token), 'DELETE', null); },
    async deleteSessionsForUser(userId) { await sbWrite('sessions?user_id=eq.' + encodeURIComponent(userId), 'DELETE', null); },
    async insertOrder(order) { await sbWrite('orders', 'POST', orderToRow(order)); return order; },
    async getOrderById(id) {
      const row = await sbOne('orders?id=eq.' + encodeURIComponent(id) + '&select=*');
      return row ? rowToOrder(row) : null;
    },
    async updateOrder(order) { await sbWrite('orders?id=eq.' + encodeURIComponent(order.id), 'PATCH', orderToRow(order)); return order; },
    async listOrdersByUser(userId) {
      const rows = await sbList('orders?user_id=eq.' + encodeURIComponent(userId) + '&order=created_at.desc&select=*');
      return rows.map(rowToOrder);
    },
    async listPendingOrders() {
      const rows = await sbList('orders?status=eq.pending&order=created_at.desc&select=*');
      return rows.map(rowToOrder);
    },
    async getSetting(key) {
      const row = await sbOne('settings?key=eq.' + encodeURIComponent(key) + '&select=*');
      return row ? String(row.value || '') : '';
    },
    /* Upsert pela chave primária: cria na 1ª vez e atualiza depois. */
    async setSetting(key, value) {
      await sbWrite('settings', 'POST', { key: key, value: String(value) }, { Prefer: 'resolution=merge-duplicates' });
    }
  }
};
const S = SUPABASE_ON ? store.sb : store.json;
async function findUserByEmail(email) { return S.getUserByEmail(email); }
async function findUserById(id) { return S.getUserById(id); }

/* ---------------- senhas e tokens (nunca guardamos senha aberta) ---------------- */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function isOwner(user) { return !!user && String(user.email || '').toLowerCase() === OWNER_EMAIL; }

/* v1.8.2 — código de recuperação da conta: 12 caracteres em 3 grupos de
   4 (ex.: XXXX-XXXX-XXXX), sem 0/O/1/I para não confundir. Só o hash é
   guardado; o código aparece UMA VEZ no app (na criação da conta ou no
   primeiro login de conta antiga) e o app confirma que o dono anotou. */
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newRecoveryCode() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i++) raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
}
function normRecoveryCode(code) { return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase(); }
function setRecoveryCode(user) {
  const code = newRecoveryCode();
  user.recoverySalt = crypto.randomBytes(16).toString('hex');
  user.recoveryHash = hashPassword(normRecoveryCode(code), user.recoverySalt);
  user.recoveryShown = false;
  return code;
}
function verifyRecoveryCode(user, code) {
  if (!user || !user.recoveryHash || !user.recoverySalt) return false;
  const norm = normRecoveryCode(code);
  if (norm.length !== 12) return false;
  return hashPassword(norm, user.recoverySalt) === user.recoveryHash;
}
function verifyPin(user, pin) {
  if (!user || !user.ownerPinHash || !user.ownerPinSalt) return false;
  return hashPassword(String(pin), user.ownerPinSalt) === user.ownerPinHash;
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function newId() { return crypto.randomBytes(16).toString('hex'); }
async function createSession(userId) {
  return S.createSession(userId);
}
async function authUser(req, urlObj) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  let token = m ? m[1] : null;
  if (!token && urlObj) token = urlObj.searchParams.get('token');
  if (!token) return null;
  const s = await S.getSession(token);
  if (!s || s.expires < Date.now()) return null;
  return S.getUserById(s.userId);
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
    await S.updateUser(charge.user);
  }
  let up;
  try {
    up = await fetch(upstreamUrl, { method: method, headers: headers, body: bodyBuf });
  } catch (e) {
    if (charge) { charge.user.credits += charge.cost; await S.updateUser(charge.user); }
    return err(res, 502, 'Não consegui falar com a IA. Tente de novo em instantes.');
  }
  const text = await up.text();
  if (!up.ok && charge) { charge.user.credits += charge.cost; await S.updateUser(charge.user); }
  res.writeHead(up.status, {
    'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(text);
}
/* Taxas por segundo da A2E, conferidas na página oficial a2e.ai/pricing
   em 2026-12-07 (seção "Cost of A2E Functions in Credits" e tabela
   comparativa). Vídeo é cobrado taxa × duração, igual a A2E cobra.
   Duração: o app envia `duration` (foto falante) ou `duration` +
   `video_time` (imagem para vídeo; `video_time` é o parâmetro oficial
   da API). Sem duração no corpo, usa o padrão da ferramenta (5 s para
   imagem para vídeo, 3 s para foto falante). Arredonda para cima, mínimo 1 s. */
function a2eSecs(body, defSecs) {
  var s = 0;
  if (body) {
    if (typeof body.video_time === 'number') s = body.video_time;
    else if (typeof body.duration === 'number') s = body.duration;
    else if (typeof body.video_time === 'string') s = parseFloat(body.video_time);
    else if (typeof body.duration === 'string') s = parseFloat(body.duration);
  }
  if (!isFinite(s) || s <= 0) s = defSecs;
  return Math.max(1, Math.ceil(s));
}
function a2eCost(pathname, body) {
  const p = pathname.toLowerCase();
  /* Imagem para vídeo: V1 6/s, V2 8/s. O app envia model_version
     (doc oficial da API: a2e | a2e-v2 | a2e-v2-flash; a2e-v2-flash usa
     o preço da V1). Sem modelo no corpo, usa 6/s — é o padrão da API
     para quem não é Ultra (doc oficial). Ex.: V2 5 s = 40, 10 s = 80, 15 s = 120. */
  if (p === '/v1/userimage2video/start') {
    var mv = body && typeof body.model_version === 'string' ? body.model_version.toLowerCase() : '';
    var rate = (mv === 'a2e-v2') ? 8 : 6;
    return rate * a2eSecs(body, 5);
  }
  /* Foto falante: V1 6/s, V2 30/s (o app envia model_version v1/v2). */
  if (p === '/v1/talkingphoto/start') {
    var pv = body && (body.model_version || body.product_version);
    var rate2 = (String(pv == null ? '' : pv).toLowerCase() === 'v2') ? 30 : 6;
    return rate2 * a2eSecs(body, 3);
  }
  /* PENDENTE (v1.8.0): as ferramentas abaixo cobram por segundo na A2E,
     mas o corpo da requisição não traz a duração — por isso mantêm o
     custo fixo antigo. Nunca inventar taxa:
     - talking-video: 6/s verificado, sem duração no corpo.
     - face-swap vídeo: 1/s verificado, sem duração e sem dizer se é foto ou vídeo.
     - head-swap vídeo: 6/s verificado, sem duração e sem dizer se é foto ou vídeo.
     - motion-transfer: taxa incerta (não é "Actor Animation"), sem duração.
     - seedance: 2.0 de 40 a 380/s e 2.5 de 50 a 460/s conforme a
       resolução, sem duração nem resolução no corpo. */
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
const SEARCH_UA = 'FDOeditar/1.7.8 (https://github.com/ffenomeno20-boop/fdoeditar-servidor)';
function fetchTimeout(url, ms, headers) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms);
  return fetch(url, { signal: c.signal, headers: headers || {} }).finally(function () { clearTimeout(t); });
}
/* Como o fetchTimeout, mas POST com corpo JSON — para a API do Tavily. */
function fetchPostTimeout(url, ms, headers, body) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms);
  return fetch(url, { method: 'POST', signal: c.signal, headers: headers || {}, body: body }).finally(function () { clearTimeout(t); });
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
/* Uma palavra-chave aparece no título/resumo? Genérico: "campeao" vale
   também para "campeões" (plural) e "campeã" — ex.: "Barcelona conquista
   29º título espanhol; veja lista de campeões" fala do campeão espanhol
   sem trazer a palavra "campeão" exata. Sem isso o filtro exigente
   descartava a resposta certa do campeonato espanhol. */
function keywordHit(hay, k) {
  if (hay.indexOf(k) >= 0) return true;
  if (k === 'campeao') return hay.indexOf('campeoes') >= 0 || hay.indexOf('campea') >= 0;
  return false;
}
/* Um resultado só vale se o título ou o resumo trouxer pelo menos uma
   palavra-chave da pergunta. Isso descarta o lixo que o Bing às vezes
   devolve (ex.: anúncio de e-mail) e deixa a busca passar para a próxima
   fonte em vez de responder com coisa errada. */
function isRelevant(r, keywords) {
  if (!keywords.length) return true;
  const hay = norm((r.title || '') + ' ' + (r.snippet || ''));
  return keywords.some(function (k) { return keywordHit(hay, k); });
}
/* Quantas palavras-chave o resultado traz. */
function matchCount(r, keywords) {
  const hay = norm((r.title || '') + ' ' + (r.snippet || ''));
  let n = 0;
  keywords.forEach(function (k) { if (keywordHit(hay, k)) n++; });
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
   campeão do Brasileirão em vez da notícia da Copa do Brasil.
   v1.7.6: as outras ligas também — "campeão do campeonato espanhol"
   vira "La Liga", "campeão inglês" vira "Premier League" etc. Só o nome
   da liga, nunca o nome de um time ou da resposta. */
const CHAMPION_SYNONYMS = [
  { re: /campeao brasileiro/, notRe: /copa/, alts: ['brasileirao', 'campeonato brasileiro'] },
  { re: /campeao da copa|campeao copa/, notRe: null, alts: ['copa do brasil'] },
  { re: /campeao da libertadores|campeao libertadores/, notRe: null, alts: ['libertadores'] },
  { re: /campeao mundial/, notRe: null, alts: ['mundial de clubes'] },
  { re: /campeao espanhol|campeonato espanhol/, notRe: null, alts: ['la liga'] },
  { re: /campeao ingles|campeonato ingles/, notRe: null, alts: ['premier league'] },
  { re: /campeao italiano|campeonato italiano/, notRe: null, alts: ['serie a'] },
  { re: /campeao alemao|campeonato alemao/, notRe: null, alts: ['bundesliga'] },
  { re: /campeao frances|campeonato frances/, notRe: null, alts: ['ligue 1'] },
  { re: /campeao portugues|campeonato portugues/, notRe: null, alts: ['primeira liga'] }
];
/* v1.7.6 — palavras de assunto (competição/evento) que podem vir do
   contexto da conversa. Genéricas: só o nome da competição, nenhum time.
   Ex.: "Qual o time que jogou contra o Palmeiras" depois de ela ter
   dito que o Palmeiras foi campeão da Libertadores — o "Libertadores"
   só existe na resposta dela, não na pergunta. */
const TOPIC_WORDS = ['libertadores', 'copa', 'brasileirao', 'brasileiro', 'mundial', 'champions', 'sul-americana', 'sulamericana', 'recopa', 'intercontinental', 'campeonato', 'serie'];
/* Assunto da conversa: palavras de TOPIC_WORDS que aparecem nas últimas
   trocas do contexto — perguntas do usuário E respostas dela (linhas
   "Usuário:" e "FDOeditar:"). Lê da troca mais recente para a mais
   antiga, no máximo 3. "Copa" sozinha não vale quando a mesma fala traz
   "Libertadores" ("Copa Libertadores" não é a Copa do Brasil). */
function contextTopicKeywords(context) {
  const lines = String(context || '').split('\n');
  const found = [];
  for (let i = lines.length - 1; i >= 0 && found.length < 3; i--) {
    const lineKw = extractKeywords(lines[i].replace(/^\s*(usuario|fdoeditar)\s*:/i, ''));
    let topics = lineKw.filter(function (w) { return TOPIC_WORDS.indexOf(w) >= 0; });
    if (topics.indexOf('libertadores') >= 0) topics = topics.filter(function (w) { return w !== 'copa'; });
    topics.forEach(function (w) { if (found.indexOf(w) < 0) found.push(w); });
  }
  return found.slice(0, 3);
}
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
   pode puxar a busca para a competição errada.
   v1.7.6: o assunto também pode vir da RESPOSTA dela (não só da pergunta
   anterior): "Qual o time que jogou contra o Palmeiras" depois de ela
   ter dito que o Palmeiras foi campeão da Libertadores — o "Libertadores"
   só existe na resposta. E pergunta sobre adversário ("contra",
   "enfrentou", "jogou") ganha uma variante com o assunto + "adversario",
   que é a consulta que devolve quem foi o adversário na final. */
function searchVariants(q, context) {
  const kw = extractKeywords(q);
  const m = /\b(19|20)\d{2}\b/.exec(String(q || ''));
  const year = m ? m[0] : String(new Date().getFullYear());
  const ctxKw = contextQuestionKeywords(context);
  const topicKw = contextTopicKeywords(context);
  const nq = norm(q);
  /* A pergunta já traz o assunto (ex.: "Libertadores")? Se sim, não
     herda assunto nenhum — o contexto não pode puxar para outra
     competição. Se não traz, herda o assunto da conversa. */
  const hasOwnTopic = TOPIC_WORDS.some(function (w) { return nq.indexOf(w) >= 0; });
  let baseKw = kw.slice();
  if (baseKw.length < 2 && ctxKw.length) {
    ctxKw.slice(0, 3).forEach(function (w) { if (baseKw.indexOf(w) < 0) baseKw.push(w); });
  }
  /* v1.7.6: pergunta vaga de continuação sem assunto próprio (ex.:
     "Qual o time que jogou contra o Palmeiras") herda o assunto das
     últimas trocas — que pode estar só na resposta dela. */
  if (!hasOwnTopic && topicKw.length) {
    topicKw.forEach(function (w) { if (baseKw.indexOf(w) < 0) baseKw.push(w); });
  }
  const variants = [];
  function push(query, keywords) {
    const vq = String(query || '').replace(/\s+/g, ' ').trim();
    if (!vq) return;
    if (variants.some(function (v) { return v.query === vq; })) return;
    variants.push({ query: vq, keywords: keywords });
  }
  /* v1.7.6: pergunta sobre adversário ("contra", "enfrentou", "jogou"):
     a variante com o assunto + "adversario" vai PRIMEIRO, porque é ela
     que devolve quem foi o adversário na final (ex.: "palmeiras campeao
     libertadores 2026 adversario" → Estudiantes). Ela é montada só com
     as palavras da pergunta que também aparecem no contexto + o assunto
     herdado — sem os verbos ("enfrentou", "ganhar"), que só atrapalham
     a consulta. Sem inventar adversário: se a pesquisa não trouxer
     ninguém, a resposta continua sendo "não sei". */
  const isOpponentQ = /contra|enfrent|jogou|jogaram|adversar|oponente|rival/.test(nq);
  if (isOpponentQ) {
    const ctxAllKw = extractKeywords(context || '');
    const coreKw = baseKw.filter(function (w) { return ctxAllKw.indexOf(w) >= 0 || topicKw.indexOf(w) >= 0; });
    if (coreKw.length) push(coreKw.join(' ') + ' ' + year + ' adversario', coreKw);
  }
  /* v1.7.9 — pergunta de campeão ("quem foi campeão da Libertadores"):
     só perguntar "campeão" traz página de favoritos e apostas ("quem
     será o campeão neste ano", prêmio, odds) sem dizer quem ganhou —
     foi o que aconteceu com o Tavily: 7 resultados e nenhum com o nome
     do campeão, e o chat respondeu "não sei". Por isso a pergunta de
     campeão ganha PRIMEIRO duas variantes com a redação que devolve o
     vencedor de verdade: "quem ganhou <assunto> <ano>" e "<assunto>
     final resultado <ano>" (ex.: "quem ganhou libertadores 2026" →
     "quanto o Palmeiras ganhou com o título"; "libertadores final
     resultado 2026" → o resultado da final, com os dois finalistas).
     O assunto vem do mapa de sinônimos (ex.: "campeão da libertadores"
     → "libertadores") ou, sem sinônimo, das palavras de assunto da
     pergunta (ex.: "champions"). Genérico: só o nome da competição,
     nunca o nome de um time ou da resposta. */
  const isChampQ = /campeao|campea|ganhou|venceu/.test(nq);
  if (isChampQ) {
    const champTopics = [];
    CHAMPION_SYNONYMS.forEach(function (s) {
      if (s.re.test(nq) && (!s.notRe || !s.notRe.test(nq))) {
        s.alts.forEach(function (a) {
          if (champTopics.indexOf(a) < 0) champTopics.push(a);
        });
      }
    });
    if (!champTopics.length) {
      baseKw.forEach(function (w) {
        if (TOPIC_WORDS.indexOf(w) >= 0 && champTopics.indexOf(w) < 0) champTopics.push(w);
      });
    }
    champTopics.slice(0, 2).forEach(function (t) {
      push('quem ganhou ' + t + ' ' + year, extractKeywords(t + ' ganhou'));
      push(t + ' final resultado ' + year, extractKeywords(t + ' final resultado'));
    });
  }
  push((baseKw.join(' ') || q) + ' ' + year, baseKw);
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
  /* Enriquecimento: o resumo de CADA artigo (não só do 1º) — ex.: para
     "quantos títulos da Libertadores tem o Palmeiras", o artigo
     "Títulos da Sociedade Esportiva Palmeiras" lista as Libertadores de
     1999, 2020, 2021 e 2026, e é ele que permite contar 4. Se só o 1º
     artigo fosse enriquecido, a resposta podia ficar de fora. */
  if (out.length) {
    await Promise.all(out.map(async function (art) {
      try {
        const eu = 'https://pt.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exintro=1&titles=' + encodeURIComponent(art.title) + '&format=json';
        const er = await fetchTimeout(eu, 4000, { 'User-Agent': SEARCH_UA });
        if (er.ok) {
          const ej = await er.json();
          const pages = ((ej.query || {}).pages) || {};
          const first = pages[Object.keys(pages)[0]];
          const ext = String((first && first.extract) || '').replace(/\s+/g, ' ').trim().slice(0, 600);
          if (ext) art.snippet = ext;
        }
      } catch (e) { /* mantém o resumo da busca */ }
    }));
  }
  return out;
}
async function ddgSearch(q, ms) {
  const r = await fetchTimeout('https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(q), ms || 5000, { 'User-Agent': SEARCH_UA });
  if (!r.ok) return [];
  return parseDdgLite(await r.text());
}
/* v1.7.8 — Tavily (API de pesquisa feita para IA), confirmado na
   documentação oficial (https://docs.tavily.com/documentation/api-reference/endpoint/search):
   POST https://api.tavily.com/search com "Authorization: Bearer <chave>"
   e corpo { query, search_depth: "basic", max_results: 5,
   include_answer: false }. A resposta traz
   { results: [{ title, url, content, score, ... }] } — o "content" é o
   resumo da página e vira o snippet. Sem a chave, devolve [] na hora
   (o servidor nem chama a API). Erro de rede, chave inválida ou
   resposta estranha também devolvem [] — nunca estoura a pesquisa. */
async function tavilySearch(q, ms) {
  if (!TAVILY_KEY) return [];
  let r;
  try {
    r = await fetchPostTimeout(TAVILY_BASE_URL + '/search', ms || 4000, {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + TAVILY_KEY
    }, JSON.stringify({ query: q, search_depth: 'basic', max_results: 5, include_answer: false }));
  } catch (e) { return []; }
  if (!r.ok) return [];
  let j;
  try { j = await r.json(); } catch (e) { return []; }
  const list = (j && Array.isArray(j.results)) ? j.results : [];
  return list.slice(0, 5).map(function (x) {
    return { title: cleanText(x.title), url: String(x.url || ''), snippet: cleanText(x.content || x.snippet || '') };
  }).filter(function (x) { return x.title && x.url; });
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
   v1.7.6 — VELOCIDADE: as consultas rodam EM PARALELO, em ondas
   (1ª variante, depois as demais, depois Wikipédia + DuckDuckGo), cada
   fonte com no máximo 3 s, e a busca para assim que já tem resposta boa
   — em vez de tentar uma fonte de cada vez e somar 30 s quando algo
   demorava. Prazo total continua 15 s no máximo. */
async function webSearch(q, context) {
  const deadline = Date.now() + 15000;
  const timeLeft = function () { return deadline - Date.now(); };
  /* v1.7.6 — VELOCIDADE: cada fonte tem no máximo 3 s (era 4 s) e as
     consultas rodam EM PARALELO, em ondas: 1ª onda = 1ª variante
     (Google Notícias + Bing juntos); se já respondeu, para por aí e
     nem tenta o resto. 2ª onda = demais variantes juntas. 3ª onda =
     Wikipédia + DuckDuckGo juntos. No normal, a 1ª onda já resolve em
     1 a 2 s. Antes era uma fonte de cada vez, uma variante de cada vez,
     e a soma passava de 30 s quando algo demorava. */
  const callMs = function () { return Math.max(500, Math.min(3000, timeLeft())); };
  const kw = extractKeywords(q);
  /* v1.7.6: a Wikipédia responde melhor com as palavras do assunto, sem
     a palavra da pergunta — "quantos" puxa o ranking para as finais
     (2026, 2021, 2020) e o artigo de títulos, que lista as Libertadores
     de 1999, 2020, 2021 e 2026, some da lista. */
  const wikiQ = kw.filter(function (w) { return ['quantos', 'quantas', 'quanto', 'quanta'].indexOf(w) < 0; }).join(' ') || q;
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
     presidente nem sempre traz "presidente" e "Brasil" no título.
     v1.7.6: pergunta com ano PASSADO (ex.: campeão de 2020) também vale
     1 palavra-chave — o índice de notícias é de coisa atual, e o artigo
     que relembra 2020 nem sempre traz as 2 palavras no título. O rigor
     de 2 palavras continua só para o ano atual, que é onde a notícia da
     Copa confundia com o Brasileirão. */
  const ym = /\b(19|20)\d{2}\b/.exec(String(q || ''));
  const qYear = ym ? Number(ym[0]) : new Date().getFullYear();
  const isPastYear = qYear < new Date().getFullYear();
  const useStrict = isChamp && !isPastYear;
  const passFilter = function (r, keys) { return useStrict ? isRelevantStrict(r, keys) : isRelevant(r, keys); };
  /* v1.7.6 — o Bing volta e meia devolve lixo (ex.: um site italiano de
     karatê para "presidente brasil 2026", ou a Copa Airlines para "copa
     brasil campeao 2026"). O lixo quase nunca traz a palavra da pergunta
     no TÍTULO — ela só aparece na descrição cheia de palavras. Por isso
     resultado do Bing só vale se o título trouxer pelo menos uma
     palavra-chave da pergunta. No Google Notícias o título já é o
     resumo, então não precisa disso. */
  function titleHasKeyword(r, keywords) {
    const hay = norm(r.title || '');
    return keywords.some(function (k) { return keywordHit(hay, k); });
  }
  /* Uma onda: todas as variantes da onda consultam Google Notícias e
     Bing ao mesmo tempo; o filtro passado decide o que vale. Se `wiki`
     for verdadeiro, a Wikipédia vai junto na mesma onda — é para pergunta
     de fato ("quantos títulos...", "qual foi o placar..."), que a
     notícia quase nunca responde direto e a enciclopédia responde
     (ex.: o artigo de títulos do Palmeiras lista as Libertadores de
     1999, 2020, 2021 e 2026). */
  async function wave(vs, filterFn, wiki) {
    const jobs = [];
    vs.forEach(function (v) {
      jobs.push(googleNewsRss(v.query, callMs()).catch(function () { return []; })
        .then(function (res) { return { v: v, res: res, bing: false }; }));
      jobs.push(bingRss(v.query, callMs()).catch(function () { return []; })
        .then(function (res) { return { v: v, res: res, bing: true }; }));
    });
    if (wiki) {
      jobs.push(wikiSearch(wikiQ, callMs()).catch(function () { return []; })
        .then(function (res) { return { v: { keywords: kw }, res: res, bing: false, wiki: true }; }));
    }
    const done = await Promise.all(jobs);
    done.forEach(function (d) {
      if (d.wiki) d.res.forEach(function (r) { r.wiki = true; });
      addAll(d.res.filter(function (r) {
        if (!filterFn(r, d.v.keywords)) return false;
        if (d.bing && !titleHasKeyword(r, d.v.keywords)) return false;
        return true;
      }));
    });
  }
  /* v1.7.8 — Tavily PRIMEIRO, quando a chave existe: as variantes da
     pergunta vão em paralelo para a API (4 s no máximo cada), com o
     mesmo filtro de antes. O Tavily é uma API de verdade, feita para
     IA, então o resultado dele não precisa da regra do título do Bing.
     Se já respondeu bem (3+ resultados, e campeão falando de campeão),
     nem tenta o resto — economiza tempo e crédito. Se trouxe pouco ou
     nada, a pesquisa antiga continua por baixo e completa (ou assume).
     Sem a chave, pula direto para a pesquisa antiga. */
  if (TAVILY_KEY && variants.length && timeLeft() > 500) {
    const tMs = function () { return Math.max(500, Math.min(4000, timeLeft())); };
    const tDone = await Promise.all(variants.map(function (v) {
      return tavilySearch(v.query, tMs()).catch(function () { return []; })
        .then(function (res) { return { v: v, res: res }; });
    }));
    tDone.forEach(function (d) {
      addAll(d.res.filter(function (r) { return passFilter(r, d.v.keywords); }));
    });
    if (goodEnough()) return merged.slice(0, 7);
  }
  /* v1.7.6: pergunta de fato (contagem ou placar/resultado) — a notícia
     do dia quase nunca traz a resposta; a Wikipédia, sim. Por isso ela
     já entra na 1ª onda, em paralelo com as notícias. */
  const isFactoidQ = /quantos|quantas|placar|resultado|quanto ficou/.test(norm(q));
  if (variants.length && timeLeft() > 500) await wave([variants[0]], passFilter, isFactoidQ);
  if (!goodEnough() && variants.length > 1 && timeLeft() > 500) await wave(variants.slice(1), passFilter);
  if (!goodEnough() && timeLeft() > 500) {
    const settled = await Promise.allSettled([wikiSearch(wikiQ, callMs()), ddgSearch(q, callMs())]);
    settled.forEach(function (s) {
      if (s.status === 'fulfilled' && Array.isArray(s.value)) {
        addAll(s.value.filter(function (r) { return passFilter(r, kw); }));
      }
    });
  }
  /* v1.7.6: pergunta de fato — o resumo da Wikipédia vai logo depois da
     1ª notícia (não em 1º, para não empurrar o placar para fora, e não
     no fim, para não ficar fora do corte). O corte é 7 resultados, não
     5, para caber notícia e enciclopédia juntas. */
  if (isFactoidQ) {
    const wikiRes = merged.filter(function (r) { return r.wiki; });
    const newsRes = merged.filter(function (r) { return !r.wiki; });
    merged.length = 0;
    newsRes.slice(0, 1).concat(wikiRes, newsRes.slice(1)).forEach(function (r) { merged.push(r); });
  }
  if (merged.length) return merged.slice(0, 7);
  /* Fase 2 — frouxa (não achou nada exigente): vale 1 palavra-chave. */
  if (variants.length && timeLeft() > 500) {
    await wave(variants, function (r, keys) { return isRelevant(r, keys); });
  }
  return merged.slice(0, 7);
}

/* ---------------- rotas ---------------- */
/* ---------------- Mercado Pago — Pix automático (v1.8.4) ----------------
   Doc oficial (developer.mercadopago.com, conferido em 2026-12-09):
   - Criar Pix: POST /v1/payments, header Authorization: Bearer <token>
     e X-Idempotency-Key obrigatório, corpo { transaction_amount,
     description, payment_method_id: "pix", payer: { email },
     external_reference, notification_url }. A resposta traz
     point_of_interaction.transaction_data.qr_code (copia e cola) e
     qr_code_base64 (imagem do QR), com status "pending".
   - Webhook: o MP chama a notification_url com POST { id, live_mode,
     type: "payment", action: "payment.created"|"payment.updated",
     data: { id: "<paymentId>" } } (variação antiga: topic/id na
     query). O corpo NUNCA é confiável sozinho: o servidor faz GET
     /v1/payments/{id} com o token e só confirma se status for
     "approved" e o valor bater com o preço do pedido. Responde 200
     sempre (o MP retenta se não responder).
   O token só vai no header Authorization — nunca em URL, corpo,
   resposta ou log. Sem token, nada do MP é chamado e /api/buy devolve
   503 (o app avisa para tentar de novo). */
function mpPublicBase(req) {
  return publicBase(req);
}
async function mpCreatePix(order, email, req) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, 15000);
  try {
    const r = await fetch(MP_BASE_URL + '/v1/payments', {
      method: 'POST',
      signal: c.signal,
      headers: {
        'Authorization': 'Bearer ' + MP_TOKEN,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': order.id
      },
      body: JSON.stringify({
        transaction_amount: order.price,
        description: 'FDOeditar - ' + order.credits + ' créditos',
        payment_method_id: 'pix',
        payer: { email: email },
        external_reference: order.id,
        notification_url: mpPublicBase(req) + '/api/mp/webhook'
      })
    });
    /* v1.8.5: lê o corpo como texto primeiro — se o MP recusar, o
       status e o corpo (curto) vão para o log da Render, para descobrir
       por que falhou (ex.: token inválido/expirado/de teste, dados
       rejeitados). O token NUNCA vai para o log. */
    const bodyText = await r.text().catch(function () { return ''; });
    if (!r.ok) {
      console.log('[MP] criar Pix falhou: status=' + r.status + ' corpo=' + String(bodyText || '').slice(0, 300));
      return null;
    }
    let j = null;
    try { j = JSON.parse(bodyText); } catch (e) { j = null; }
    const td = j && j.point_of_interaction && j.point_of_interaction.transaction_data;
    if (!td || !td.qr_code) {
      console.log('[MP] criar Pix sem QR: status=' + r.status + ' corpo=' + String(bodyText || '').slice(0, 300));
      return null;
    }
    return { qrCode: td.qr_code, qrCodeBase64: td.qr_code_base64 || '' };
  } catch (e) {
    console.log('[MP] criar Pix erro: ' + (e && e.name ? e.name : 'erro') + ' ' + (e && e.message ? String(e.message).slice(0, 200) : ''));
    return null;
  } finally { clearTimeout(t); }
}
async function mpGetPayment(paymentId) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, 10000);
  try {
    const r = await fetch(MP_BASE_URL + '/v1/payments/' + encodeURIComponent(String(paymentId)), {
      method: 'GET',
      signal: c.signal,
      headers: { 'Authorization': 'Bearer ' + MP_TOKEN }
    });
    if (!r.ok) return null;
    return await r.json().catch(function () { return null; });
  } catch (e) {
    return null;
  } finally { clearTimeout(t); }
}
/* Confirma um pedido pago no MP: só se o pedido existir, estiver
   pendente e o valor pago for igual ao preço do pedido. Devolve true
   quando confirmou (ou já estava confirmado). */
async function mpConfirmOrder(payment) {
  const ref = payment && payment.external_reference;
  if (!ref) return false;
  const order = await S.getOrderById(String(ref));
  if (!order) return false;
  if (order.status === 'confirmed') return true;
  if (order.status !== 'pending') return false;
  const paid = Number(payment.transaction_amount);
  if (!isFinite(paid) || Math.abs(paid - Number(order.price)) >= 0.01) return false;
  const buyer = await findUserById(order.userId);
  if (!buyer) return false;
  order.status = 'confirmed';
  order.confirmedAt = Date.now();
  buyer.credits += order.credits;
  await S.updateOrder(order);
  await S.updateUser(buyer);
  return true;
}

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
        gemini: GEMINI_KEY.length > 0, pollo: POLLO_KEY.length > 0, a2e: A2E_KEY.length > 0,
        tavily: TAVILY_KEY.length > 0, supabase: SUPABASE_ON, mp: MP_TOKEN.length > 0
      });
    }

    /* --- webhook do Mercado Pago (público; o MP chama sem login) ---
       v1.8.4: recebe a notificação, busca o pagamento de verdade com o
       token e só confirma se estiver aprovado e o valor bater. Qualquer
       erro, pedido desconhecido ou valor divergente responde 200 sem
       confirmar — e sem vazar nada. Sem token, ignora tudo. */
    if (req.method === 'POST' && pathname === '/api/mp/webhook') {
      try {
        const b = await readJson(req).catch(function () { return {}; });
        let paymentId = null;
        if (b && b.data && (b.data.id || b.data.ID)) paymentId = String(b.data.id || b.data.ID);
        else if (b && (b.type === 'payment' || (b.action && String(b.action).indexOf('payment.') === 0)) && b.id) paymentId = String(b.id);
        if (!paymentId) {
          const qTopic = u.searchParams.get('topic') || u.searchParams.get('type');
          const qId = u.searchParams.get('id') || u.searchParams.get('data.id');
          if (qTopic === 'payment' && qId) paymentId = String(qId);
        }
        if (paymentId && MP_TOKEN) {
          const payment = await mpGetPayment(paymentId);
          if (payment && payment.status === 'approved') {
            await mpConfirmOrder(payment);
          }
        }
      } catch (e) { /* webhook nunca quebra: responde 200 mesmo assim */ }
      return send(res, 200, { ok: true });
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
      if (await findUserByEmail(email)) return err(res, 409, 'Este e-mail já tem conta. Use Entrar.');
      const salt = crypto.randomBytes(16).toString('hex');
      /* v1.8.4: conta nova ganha 20 créditos grátis (antes eram 30). */
      const user = { id: newId(), name: name, email: email, salt: salt, passHash: hashPassword(password, salt), credits: 20, createdAt: Date.now() };
      /* v1.8.2: código de recuperação — o app mostra UMA VEZ para anotar. */
      const recoveryCode = setRecoveryCode(user);
      await S.insertUser(user);
      const token = await createSession(user.id);
      return send(res, 201, { token: token, recoveryCode: recoveryCode, user: { id: user.id, name: user.name, email: user.email, credits: user.credits, isOwner: isOwner(user) } });
    }
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      if (rateLimited(req, 20, 60 * 1000)) return err(res, 429, 'Muitas tentativas. Aguarde um minuto.');
      const b = await readJson(req);
      const user = await findUserByEmail(b.email || '');
      if (!user || hashPassword(b.password || '', user.salt) !== user.passHash) return err(res, 401, 'E-mail ou senha incorretos.');
      const token = await createSession(user.id);
      /* v1.8.2: conta antiga sem código ganha um no primeiro login depois
         desta versão; conta com código ainda não anotado ganha um código
         NOVO a cada login (o antigo não anotado perde a validade), até o
         app confirmar que o dono anotou. Só o hash é guardado — o código
         em si nunca volta do servidor depois de anotado. */
      let recoveryCode = null;
      if (!user.recoveryHash || !user.recoveryShown) recoveryCode = setRecoveryCode(user);
      await S.updateUser(user);
      const out = { token: token, user: { id: user.id, name: user.name, email: user.email, credits: user.credits, isOwner: isOwner(user) } };
      if (recoveryCode) out.recoveryCode = recoveryCode;
      return send(res, 200, out);
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const h = req.headers['authorization'] || '';
      const m = /^Bearer\s+(.+)$/.exec(h);
      if (m) await S.deleteSession(m[1]);
      return send(res, 200, { ok: true });
    }
    /* v1.8.2 — redefinir a senha com o código de recuperação (pública,
       sem login). A mensagem de erro é SEMPRE a mesma, exista a conta
       ou não, para não revelar se o e-mail tem conta. */
    if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
      if (rateLimited(req, 20, 60 * 1000)) return err(res, 429, 'Muitas tentativas. Aguarde um minuto.');
      const b = await readJson(req);
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      const user = await findUserByEmail(email);
      const okCode = verifyRecoveryCode(user, b.code);
      if (!user || !okCode || password.length < 6) return err(res, 400, 'Código de recuperação ou e-mail incorretos.');
      user.salt = crypto.randomBytes(16).toString('hex');
      user.passHash = hashPassword(password, user.salt);
      /* Quem usou o código provou que o tem anotado — não reemitir. */
      user.recoveryShown = true;
      await S.deleteSessionsForUser(user.id);
      await S.updateUser(user);
      return send(res, 200, { ok: true });
    }

    /* --- tudo abaixo exige login (exceto o admin do dono, que usa x-admin-token) --- */
    if (rateLimited(req, 120, 60 * 1000)) return err(res, 429, 'Muitas requisições. Aguarde um pouco.');
    const user = await authUser(req, u);
    const isAdminRoute = pathname.indexOf('/api/admin/') === 0;
    if (!isAdminRoute && (pathname.indexOf('/api/') === 0 || pathname.indexOf('/gemini') === 0 || pathname.indexOf('/pollo') === 0 || pathname.indexOf('/a2e') === 0)) {
      if (!user) return err(res, 401, 'Faça login para usar a IA.');
    }

    if (pathname === '/api/me' && req.method === 'GET') {
      return send(res, 200, { id: user.id, name: user.name, email: user.email, credits: user.credits, isOwner: isOwner(user), hasOwnerPin: !!(isOwner(user) && user.ownerPinHash) });
    }

    /* v1.8.2 — o app confirma que o dono anotou o código de recuperação
       (a partir daí o código nunca mais volta do servidor). */
    if (pathname === '/api/auth/recovery-ack' && req.method === 'POST') {
      user.recoveryShown = true;
      await S.updateUser(user);
      return send(res, 200, { ok: true });
    }
    /* v1.8.2 — gerar um código de recuperação NOVO (o antigo perde a
       validade). Exige a senha atual e login. */
    if (pathname === '/api/auth/recovery-regenerate' && req.method === 'POST') {
      const b = await readJson(req);
      if (hashPassword(b.password || '', user.salt) !== user.passHash) return err(res, 401, 'Senha atual incorreta.');
      const code = setRecoveryCode(user);
      await S.updateUser(user);
      return send(res, 200, { ok: true, recoveryCode: code });
    }

    /* v1.8.2 — painel do dono (PIN) e chave Pix no servidor. Só a conta
       do dono; qualquer outra conta recebe 403. */
    if (pathname === '/api/owner/pin-setup' && req.method === 'POST') {
      if (!isOwner(user)) return err(res, 403, 'Acesso negado.');
      const b = await readJson(req);
      const pin = String(b.pin || '');
      if (!/^\d{4}$/.test(pin)) return err(res, 400, 'O PIN precisa de 4 números.');
      if (String(b.pinConfirm || '') !== pin) return err(res, 400, 'Os PINs não são iguais.');
      if (user.ownerPinHash) return err(res, 409, 'O PIN já existe. Use Esqueci o PIN para trocar.');
      user.ownerPinSalt = crypto.randomBytes(16).toString('hex');
      user.ownerPinHash = hashPassword(pin, user.ownerPinSalt);
      user.pinFails = 0;
      user.pinLockedUntil = 0;
      await S.updateUser(user);
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/owner/unlock' && req.method === 'POST') {
      if (!isOwner(user)) return err(res, 403, 'Acesso negado.');
      if (!user.ownerPinHash) return err(res, 400, 'O PIN ainda não foi criado.');
      if (user.pinLockedUntil && Date.now() < user.pinLockedUntil) return err(res, 429, 'PIN bloqueado por 5 minutos. Tente de novo depois.');
      const b = await readJson(req);
      if (!verifyPin(user, b.pin)) {
        user.pinFails = (user.pinFails || 0) + 1;
        if (user.pinFails >= 5) {
          user.pinFails = 0;
          user.pinLockedUntil = Date.now() + 5 * 60 * 1000;
          await S.updateUser(user);
          return err(res, 429, 'PIN bloqueado por 5 minutos. Tente de novo depois.');
        }
        await S.updateUser(user);
        return err(res, 401, 'PIN incorreto.');
      }
      user.pinFails = 0;
      user.pinLockedUntil = 0;
      await S.updateUser(user);
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/owner/pin-reset' && req.method === 'POST') {
      if (!isOwner(user)) return err(res, 403, 'Acesso negado.');
      const b = await readJson(req);
      const pin = String(b.pin || '');
      if (String(b.email || '').trim().toLowerCase() !== user.email) return err(res, 400, 'Código de recuperação ou e-mail incorretos.');
      if (!verifyRecoveryCode(user, b.code)) return err(res, 400, 'Código de recuperação ou e-mail incorretos.');
      if (!/^\d{4}$/.test(pin)) return err(res, 400, 'O PIN precisa de 4 números.');
      if (String(b.pinConfirm || '') !== pin) return err(res, 400, 'Os PINs não são iguais.');
      user.ownerPinSalt = crypto.randomBytes(16).toString('hex');
      user.ownerPinHash = hashPassword(pin, user.ownerPinSalt);
      user.pinFails = 0;
      user.pinLockedUntil = 0;
      /* Quem usou o código provou que o tem anotado — não reemitir. */
      user.recoveryShown = true;
      await S.updateUser(user);
      return send(res, 200, { ok: true });
    }
    /* v1.8.2 — chave Pix do dono guardada NO SERVIDOR (tabela settings
       do Supabase na v1.8.3; no db.json quando o Supabase não está
       configurado). */
    if (pathname === '/api/owner/pixkey' && req.method === 'GET') {
      if (!isOwner(user)) return err(res, 403, 'Acesso negado.');
      return send(res, 200, { key: (await S.getSetting('pixKey')) || '' });
    }
    if (pathname === '/api/owner/pixkey' && req.method === 'POST') {
      if (!isOwner(user)) return err(res, 403, 'Acesso negado.');
      const b = await readJson(req);
      const key = String(b.key || '').trim().slice(0, 100);
      await S.setSetting('pixKey', key);
      return send(res, 200, { ok: true });
    }

    /* --- pesquisa na internet (grátis; a resposta do Gemini continua custando 1 crédito) --- */
    if (pathname === '/api/websearch' && req.method === 'POST') {
      try {
        const b = await readJson(req);
        const q = String(b.q || '').trim().slice(0, 200);
        if (!q) return send(res, 200, { results: [] });
        /* v1.7.6: o app pode mandar o contexto da conversa (últimas
           trocas, texto simples, opcional — perguntas E respostas dela)
           para a busca desambiguar pergunta de continuação. Sem contexto,
           funciona como antes. */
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
      if (!PACKS[credits]) return err(res, 400, 'Pacote inválido. Escolha 50, 100, 300 ou 1.000 créditos.');
      const order = { id: newId(), userId: user.id, credits: credits, price: PACKS[credits], status: 'pending', createdAt: Date.now() };
      await S.insertOrder(order);
      /* v1.8.5 — compra SÓ pelo Mercado Pago: se o token existe, cria
         o Pix no MP e devolve o QR e o copia e cola do MP; o webhook
         confirma e os créditos caem sozinhos. Se o MP falhar ou não
         estiver configurado, devolve 503 e o app avisa para tentar de
         novo em alguns minutos. NÃO existe mais Pix manual (chave do
         Nubank) na compra — o QR manual fazia o dinheiro cair no
         Nubank e os créditos não caíam sozinhos. */
      if (MP_TOKEN) {
        const mp = await mpCreatePix(order, user.email, req);
        if (mp) {
          return send(res, 201, { orderId: order.id, credits: credits, price: order.price, status: 'pending', mpQrCode: mp.qrCode, mpQrCodeBase64: mp.qrCodeBase64, note: 'Pague o Pix: os créditos caem sozinhos na sua conta quando o pagamento for confirmado.' });
        }
      }
      return err(res, 503, 'Pagamento por Pix indisponível no momento. Tente de novo em alguns minutos.');
    }
    if (pathname === '/api/my-orders' && req.method === 'GET') {
      const myOrders = await S.listOrdersByUser(user.id);
      return send(res, 200, { orders: myOrders.map(function (o) { return { id: o.id, credits: o.credits, price: o.price, status: o.status, createdAt: o.createdAt }; }) });
    }
    /* v1.8.4 — estado de um pedido (o app sonda enquanto aguarda o Pix
       do Mercado Pago). Só o dono do pedido; pedido de outro usuário
       ou inexistente devolve 404, sem revelar nada. */
    if (pathname.indexOf('/api/orders/') === 0 && req.method === 'GET') {
      const orderId = pathname.slice('/api/orders/'.length);
      const order = await S.getOrderById(orderId);
      if (!order || order.userId !== user.id) return err(res, 404, 'Pedido não encontrado.');
      return send(res, 200, { orderId: order.id, credits: order.credits, price: order.price, status: order.status, confirmed_at: order.confirmedAt || null });
    }

    /* --- admin do dono (confirmar Pix) --- */
    if (pathname.indexOf('/api/admin/') === 0) {
      if (!ADMIN_TOKEN) return err(res, 503, 'Confirmação de pagamento desligada: configure ADMIN_TOKEN no servidor.');
      if (req.headers['x-admin-token'] !== ADMIN_TOKEN) return err(res, 403, 'Acesso negado.');
      if (pathname === '/api/admin/orders' && req.method === 'GET') {
        return send(res, 200, { orders: await S.listPendingOrders() });
      }
      if (pathname === '/api/admin/confirm-order' && req.method === 'POST') {
        const b = await readJson(req);
        const order = await S.getOrderById(b.orderId);
        if (!order) return err(res, 404, 'Pedido não encontrado.');
        if (order.status === 'confirmed') return send(res, 200, { ok: true, already: true });
        const buyer = await findUserById(order.userId);
        if (!buyer) return err(res, 404, 'Usuário do pedido não encontrado.');
        order.status = 'confirmed';
        order.confirmedAt = Date.now();
        buyer.credits += order.credits;
        await S.updateOrder(order);
        await S.updateUser(buyer);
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
      /* v1.8.0: lê o corpo ANTES de calcular o custo — o vídeo é cobrado
         por segundo (taxa × duração) e a duração vem no corpo. */
      const body = req.method === 'POST' ? await readBody(req) : null;
      let bodyJson = null;
      if (body && body.length) { try { bodyJson = JSON.parse(body.toString('utf8')); } catch (e) { bodyJson = null; } }
      const cost = req.method === 'POST' ? a2eCost(rest, bodyJson) : 0;
      if (!needCredits(res, user, cost)) return;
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
    + ' | Tavily: ' + (TAVILY_KEY ? 'OK' : 'AUSENTE')
    + ' | MP: ' + (MP_TOKEN ? 'OK' : 'AUSENTE')
    + ' | Admin: ' + (ADMIN_TOKEN ? 'OK' : 'DESLIGADO')
    + ' | Supabase: ' + (SUPABASE_ON ? 'OK' : 'AUSENTE'));
});
