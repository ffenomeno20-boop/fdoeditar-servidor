/* ============================================================================
   EFRAIM OBRAS FÁCIL — rota do Pix (R$ 10 para ver o contato) — v1.1
   v1.1: send() agora devolve os cabeçalhos CORS (igual ao server.js) —
   sem eles o app, que chama pelo WebView, não consegue ler a resposta.
   ----------------------------------------------------------------------------
   O QUE É: as 3 rotas que fazem o pagamento do desbloqueio funcionar.
   Segue o MESMO padrão do Mercado Pago do servidor do FDOeditar
   (server-v1.9.23-web.js, conferido): criar Pix com POST /v1/payments,
   webhook que NUNCA confia no corpo (faz GET /v1/payments/{id} e só
   confirma se o status for "approved" e o valor bater), e resposta 200
   sempre no webhook (o MP retenta se não responder).

   ROTAS:
     POST /obrasfacil/pix/criar    { desbloqueio_id, email }
       → cria o Pix de R$ 10 no Mercado Pago e devolve { desbloqueio_id,
         valor, qr_code, qr_code_base64, mp_payment_id }.
       Só cria se o desbloqueio existir e estiver "pendente".
     POST /obrasfacil/pix/webhook   (o Mercado Pago chama sozinho)
       → confirma o pagamento e marca o desbloqueio como "pago" no Supabase.
     GET  /obrasfacil/pix/status/:id
       → { status: "pendente" | "pago" | "cancelado" } — o app consulta
         aqui no botão "Já paguei" e sozinho de 12 em 12 segundos.

   REGRA DE OURO (igual ao FDOeditar: "se não gerar, não desconta"):
   o contato e o chat só liberam quando o desbloqueio está "pago".
   Se o pagamento falhar, expirar ou o valor não bater, NADA é liberado
   e nada é cobrado.

   COMO LIGAR (no servidor Render do FDOeditar, sem tocar a lógica dele):
     1. Copie este arquivo para o repositório do servidor, ao lado do
        server.js (o nome do arquivo pode ficar server-obrasfacil-pix.js).
     2. No server.js, perto das outras rotas, cole:
          const pixObras = require('./server-obrasfacil-pix.js');
          // dentro do roteador, ANTES da resposta 404:
          if (req.url.indexOf('/obrasfacil/pix/') === 0) {
            return pixObras.handleObrasFacilPix(req, res);
          }
        (se o server.js for ES module, troque o require por import.)
     3. Na Render, nas Environment Variables do MESMO serviço, adicione:
          SUPABASE_OBRASFACIL_URL = https://SEU-PROJETO-NOVO.supabase.co
          SUPABASE_OBRASFACIL_SERVICE_ROLE_KEY = (a chave service_role do
            projeto NOVO — só no ambiente, NUNCA no APK nem no chat)
        O token do Mercado Pago é o MESMO do FDOeditar (MP_ACCESS_TOKEN),
        que já está no ambiente — não precisa de outro.
     4. Suba o server.js novo no GitHub, espere o deploy e teste:
          curl https://fdoeditar-servidor.onrender.com/obrasfacil/pix/status/1
        Tem que responder {"status":"pendente"} (ou "pago", se já pagou).
        Se responder 404, a rota não entrou — confira o passo 2.

   MODO SOZINHO (teste local): rode `node server-obrasfacil-pix.js` e ele
   sobe um servidor pequeno na porta 3001 com as mesmas 3 rotas.
   ========================================================================== */

'use strict';

const http = require('http');

/* ---------- configuração (só de variável de ambiente — nunca fixa aqui) ---------- */
const MP_TOKEN = (process.env.MP_ACCESS_TOKEN || '').trim();
const MP_BASE_URL = (process.env.MP_BASE_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');
const SB_URL = (process.env.SUPABASE_OBRASFACIL_URL || '').replace(/\/+$/, '');
const SB_SERVICE_KEY = (process.env.SUPABASE_OBRASFACIL_SERVICE_ROLE_KEY || '').trim();
const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || 'https://fdoeditar-servidor.onrender.com').replace(/\/+$/, '');

/* ---------- utilidades ---------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    // v1.1: o app chama estas rotas pelo WebView (outra origem) — sem
    // estes cabeçalhos o navegador bloqueia a resposta e o Pix não gera.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-admin-token',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  });
  res.end(body);
}
function err(res, code, msg) { return send(res, code, { erro: msg }); }

function readJson(req) {
  return new Promise((resolve) => {
    let t = '';
    req.on('data', (c) => { t += c; if (t.length > 200000) req.destroy(); });
    req.on('end', () => {
      try { resolve(t ? JSON.parse(t) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function fetchComPrazo(url, opts, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 15000);
  return fetch(url, Object.assign({}, opts, { signal: c.signal }))
    .finally(() => clearTimeout(t));
}

/* ---------- Supabase (API REST, sem SDK — o arquivo é independente) ---------- */
function sbHeaders() {
  return {
    apikey: SB_SERVICE_KEY,
    Authorization: 'Bearer ' + SB_SERVICE_KEY,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
}

async function sbGetDesbloqueio(id) {
  const r = await fetchComPrazo(
    SB_URL + '/rest/v1/desbloqueios?id=eq.' + encodeURIComponent(id) + '&select=*',
    { method: 'GET', headers: sbHeaders() }, 10000);
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return (j && j[0]) || null;
}

async function sbMarcarPago(id, mpPaymentId) {
  const r = await fetchComPrazo(
    SB_URL + '/rest/v1/desbloqueios?id=eq.' + encodeURIComponent(id),
    {
      method: 'PATCH',
      headers: sbHeaders(),
      body: JSON.stringify({ status: 'pago', pago_em: new Date().toISOString(), mp_payment_id: String(mpPaymentId) })
    }, 10000);
  return r.ok;
}

async function sbPrecoDesbloqueio() {
  try {
    const r = await fetchComPrazo(
      SB_URL + '/rest/v1/configuracoes?chave=eq.preco_desbloqueio&select=valor',
      { method: 'GET', headers: sbHeaders() }, 10000);
    if (!r.ok) return 10;
    const j = await r.json().catch(() => null);
    const v = Number(j && j[0] && j[0].valor);
    return (isFinite(v) && v > 0) ? v : 10;
  } catch (e) { return 10; }
}

/* ---------- Mercado Pago ---------- */
async function mpCriarPix(valor, email, referencia) {
  const r = await fetchComPrazo(MP_BASE_URL + '/v1/payments', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + MP_TOKEN,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': 'obrasfacil-' + referencia
    },
    body: JSON.stringify({
      transaction_amount: valor,
      description: 'Efraim Obras Fácil - ver contato do pedido',
      payment_method_id: 'pix',
      payer: { email: email || 'cliente@obrasfacil.app' },
      external_reference: String(referencia),
      notification_url: PUBLIC_BASE + '/obrasfacil/pix/webhook'
    })
  }, 15000);
  const texto = await r.text().catch(() => '');
  if (!r.ok) {
    console.log('[ObrasPix] criar Pix falhou: status=' + r.status + ' corpo=' + String(texto || '').slice(0, 300));
    return null;
  }
  let j = null;
  try { j = JSON.parse(texto); } catch (e) { j = null; }
  const td = j && j.point_of_interaction && j.point_of_interaction.transaction_data;
  if (!td || !td.qr_code) {
    console.log('[ObrasPix] criar Pix sem QR: status=' + r.status + ' corpo=' + String(texto || '').slice(0, 300));
    return null;
  }
  return { qrCode: td.qr_code, qrCodeBase64: td.qr_code_base64 || '', mpId: j.id ? String(j.id) : null };
}

async function mpGetPayment(paymentId) {
  try {
    const r = await fetchComPrazo(MP_BASE_URL + '/v1/payments/' + encodeURIComponent(String(paymentId)), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + MP_TOKEN }
    }, 10000);
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch (e) { return null; }
}

/* Confirma um desbloqueio pago: só se existir, estiver pendente e o valor
   pago for igual ao preço. Devolve true quando confirmou (ou já estava pago). */
async function confirmarDesbloqueio(payment) {
  const ref = payment && payment.external_reference;
  if (!ref) return false;
  const d = await sbGetDesbloqueio(ref);
  if (!d) return false;
  if (d.status === 'pago') return true;
  if (d.status !== 'pendente') return false;
  const pago = Number(payment.transaction_amount);
  const preco = Number(d.valor) || (await sbPrecoDesbloqueio());
  if (!isFinite(pago) || Math.abs(pago - preco) >= 0.01) return false;
  return sbMarcarPago(d.id, payment.id);
}

/* ---------- rotas ---------- */
async function handleObrasFacilPix(req, res) {
  const url = req.url || '';
  const metodo = req.method || 'GET';

  if (!SB_URL || !SB_SERVICE_KEY) return err(res, 503, 'Supabase do Obras Fácil não configurado no servidor.');
  if (!MP_TOKEN && metodo === 'POST' && url.indexOf('/obrasfacil/pix/criar') === 0) {
    return err(res, 503, 'Pagamento indisponível agora. Tente de novo mais tarde.');
  }

  // POST /obrasfacil/pix/criar
  if (metodo === 'POST' && url.split('?')[0] === '/obrasfacil/pix/criar') {
    const b = await readJson(req);
    const id = Number(b.desbloqueio_id);
    if (!id) return err(res, 400, 'desbloqueio_id inválido.');
    const d = await sbGetDesbloqueio(id);
    if (!d) return err(res, 404, 'Desbloqueio não encontrado.');
    if (d.status === 'pago') return err(res, 409, 'Este contato já foi pago.');
    if (d.status !== 'pendente') return err(res, 409, 'Desbloqueio cancelado.');
    const valor = Number(d.valor) || (await sbPrecoDesbloqueio());
    const pix = await mpCriarPix(valor, String(b.email || ''), id);
    if (!pix) return err(res, 502, 'Não foi possível gerar o Pix agora. Tente de novo.');
    // guarda o id do pagamento no MP para o webhook achar depois
    await fetchComPrazo(
      SB_URL + '/rest/v1/desbloqueios?id=eq.' + encodeURIComponent(id),
      { method: 'PATCH', headers: sbHeaders(), body: JSON.stringify({ mp_payment_id: pix.mpId }) }, 10000
    ).catch(() => {});
    return send(res, 200, {
      desbloqueio_id: id,
      valor: valor,
      qr_code: pix.qrCode,
      qr_code_base64: pix.qrCodeBase64,
      mp_payment_id: pix.mpId
    });
  }

  // POST /obrasfacil/pix/webhook (o Mercado Pago chama sozinho)
  if (metodo === 'POST' && url.split('?')[0] === '/obrasfacil/pix/webhook') {
    const b = await readJson(req);
    // o corpo NUNCA é confiável sozinho: busca o pagamento no MP pelo id
    const pid = (b && b.data && b.data.id) || (b && b.id) || null;
    const q = req.url.split('?')[1] || '';
    const qid = /id=([0-9]+)/.exec(q);
    const paymentId = pid || (qid && qid[1]) || null;
    if (paymentId) {
      const payment = await mpGetPayment(paymentId);
      if (payment && payment.status === 'approved') {
        await confirmarDesbloqueio(payment);
      }
    }
    return send(res, 200, { ok: true });
  }

  // GET /obrasfacil/pix/status/:id
  const m = /^\/obrasfacil\/pix\/status\/([0-9]+)/.exec(url.split('?')[0]);
  if (metodo === 'GET' && m) {
    const d = await sbGetDesbloqueio(Number(m[1]));
    if (!d) return err(res, 404, 'Desbloqueio não encontrado.');
    return send(res, 200, { status: d.status, valor: Number(d.valor) || 10 });
  }

  return err(res, 404, 'Rota do Obras Fácil não encontrada.');
}

module.exports = { handleObrasFacilPix };

/* ---------- modo sozinho (teste local: node server-obrasfacil-pix.js) ---------- */
if (require.main === module) {
  const porta = Number(process.env.PORT || 3001);
  http.createServer((req, res) => {
    if ((req.url || '').indexOf('/obrasfacil/pix/') === 0) return handleObrasFacilPix(req, res);
    return err(res, 404, 'Use /obrasfacil/pix/criar, /obrasfacil/pix/webhook ou /obrasfacil/pix/status/:id');
  }).listen(porta, () => {
    console.log('[ObrasPix] ouvindo na porta ' + porta + ' — configure MP_ACCESS_TOKEN, SUPABASE_OBRASFACIL_URL e SUPABASE_OBRASFACIL_SERVICE_ROLE_KEY');
  });
}
