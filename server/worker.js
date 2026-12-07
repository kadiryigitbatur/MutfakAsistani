/**
 * World Wide Kitchen sunucusu (Cloudflare Worker)
 *
 * Uygulama Gemini'ye doğrudan değil buraya istek atar. Gemini anahtarı yalnızca burada,
 * Cloudflare secret'ı olarak durur (GEMINI_API_KEY); telefona hiç gitmez.
 *
 *   POST /v1/models/<model>:generateContent  → Gemini'ye iletir
 *   POST /v1/report                          → yapay zekâ içeriği bildirimlerini saklar (90 gün)
 *   POST /v1/pro/verify                      → Play satın almasını Google'a sorarak doğrular
 *   GET  /v1/health                          → durum kontrolü
 *
 * Korumalar: model izin listesi, kurulum ve IP başına günlük sınır, istek boyutu sınırı,
 * aynı restoran araması için 3 günlük önbellek.
 */

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const ALLOWED_ORIGINS = ['https://appassets.androidplatform.net'];
const MAX_BODY = 6 * 1024 * 1024;          // fotoğraf tarama dahil
const LIMIT_INSTALL = 80;                  // kurulum başına günlük Gemini çağrısı (bir arama birden çok çağrı yapabilir)
const LIMIT_PRO = 300;                     // doğrulanmış Pro kurulumlar
const PACKAGE = 'com.mutfak.asistan';
const PRODUCTS = ['pro_lifetime'];
const LIMIT_IP = 400;                      // IP başına günlük (aynı ağdaki birçok telefon)
const CACHE_TTL = 3 * 24 * 3600;           // restoran sonuçları
const REPORT_TTL = 90 * 24 * 3600;
const MODEL_OK = /^gemini-[a-z0-9.\-]*flash[a-z0-9.\-]*$/;   // sadece Flash / Flash-Lite ailesi
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const day = () => new Date().toISOString().slice(0, 10);

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(o) ? o : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Install-Id, X-App',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'X-Limit, X-Cache',
    'Vary': 'Origin',
  };
}

function json(req, status, obj, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(req), ...extra } });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Günlük sayaç: sınırı aşarsa false döner */
async function bump(env, key, limit) {
  const k = `q:${day()}:${key}`;
  const n = parseInt((await env.KV.get(k)) || '0', 10);
  if (n >= limit) return false;
  await env.KV.put(k, String(n + 1), { expirationTtl: 2 * 24 * 3600 });
  return true;
}

async function handleGemini(req, env, ctx, model) {
  if (!env.GEMINI_API_KEY) return json(req, 500, { error: { message: 'server not configured' } });
  model = decodeURIComponent(model);
  // Model adı izin listesinde değilse sessizce ucuz varsayılan modele çevir
  if (!MODEL_OK.test(model) || /pro|ultra/.test(model)) model = DEFAULT_MODEL;

  const len = parseInt(req.headers.get('Content-Length') || '0', 10);
  if (len > MAX_BODY) return json(req, 413, { error: { message: 'request too large' } });
  const body = await req.text();
  if (body.length > MAX_BODY) return json(req, 413, { error: { message: 'request too large' } });

  const install = (req.headers.get('X-Install-Id') || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!install) return json(req, 400, { error: { message: 'missing install id' } });

  // Restoran (Google Arama / Haritalar bağlamalı) istekleri önbellekten
  const grounded = /"(googleSearch|googleMaps|google_search|google_maps)"/.test(body);
  let cacheKey = '';
  if (grounded) {
    cacheKey = 'c:' + (await sha256(model + '|' + body));
    const hit = await env.KV.get(cacheKey);
    if (hit) return new Response(hit, { status: 200, headers: { 'Content-Type': 'application/json', 'X-Cache': 'HIT', ...cors(req) } });
  }

  const isPro = !!(await env.KV.get('pro:' + install));
  if (!(await bump(env, 'i:' + install, isPro ? LIMIT_PRO : LIMIT_INSTALL)) || !(await bump(env, 'p:' + ip, LIMIT_IP)))
    return json(req, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'daily limit reached' } }, { 'X-Limit': 'daily' });

  const up = await fetch(GEMINI + encodeURIComponent(model) + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body,
  });
  const text = await up.text();
  if (up.ok && cacheKey) ctx.waitUntil(env.KV.put(cacheKey, text, { expirationTtl: CACHE_TTL }));
  return new Response(text, { status: up.status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
}

async function handleReport(req, env) {
  const body = (await req.text()).slice(0, 8000);
  let r; try { r = JSON.parse(body); } catch { return json(req, 400, { ok: false }); }
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await bump(env, 'r:' + ip, 30))) return json(req, 429, { ok: false });
  const entry = {
    at: new Date().toISOString(),
    kind: String(r.kind || '').slice(0, 20), name: String(r.name || '').slice(0, 200),
    reason: String(r.reason || '').slice(0, 20), note: String(r.note || '').slice(0, 500),
    text: String(r.text || '').slice(0, 2000), lang: String(r.lang || '').slice(0, 5),
  };
  await env.KV.put(`report:${entry.at}:${crypto.randomUUID().slice(0, 8)}`, JSON.stringify(entry), { expirationTtl: REPORT_TTL });
  return json(req, 200, { ok: true });
}

/* ---------- Google Play satın alma doğrulaması (hizmet hesabı) ---------- */
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = str => b64url(new TextEncoder().encode(str));

async function googleToken(env) {
  const cached = await env.KV.get('gtok');
  if (cached) return cached;
  const sa = JSON.parse(env.PLAY_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const head = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64urlStr(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + claim));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claim + '.' + b64url(sig),
  });
  const d = await res.json();
  if (!d.access_token) throw new Error('google auth ' + res.status + ' ' + JSON.stringify(d).slice(0, 200));
  await env.KV.put('gtok', d.access_token, { expirationTtl: Math.max(60, (d.expires_in || 3600) - 300) });
  return d.access_token;
}

async function handleVerify(req, env) {
  if (!env.PLAY_SERVICE_ACCOUNT) return json(req, 200, { pro: null, reason: 'unconfigured' });
  let b; try { b = await req.json(); } catch { return json(req, 400, { pro: null }); }
  const token = String(b.token || ''), product = String(b.product || 'pro_lifetime');
  const install = (req.headers.get('X-Install-Id') || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
  if (!PRODUCTS.includes(product) || !/^[A-Za-z0-9._\-]{20,600}$/.test(token) || !install) return json(req, 400, { pro: null });
  if (!(await bump(env, 'v:' + install, 30))) return json(req, 429, { pro: null }, { 'X-Limit': 'daily' });

  const ck = 'vr:' + (await sha256(token));
  let out = JSON.parse((await env.KV.get(ck)) || 'null');
  if (!out) {
    try {
      const at = await googleToken(env);
      const r = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases/products/${product}/tokens/${encodeURIComponent(token)}`, { headers: { Authorization: 'Bearer ' + at } });
      if (!r.ok) return json(req, 200, { pro: null, reason: 'play ' + r.status });
      const p = await r.json();
      // purchaseState: 0 satın alındı, 1 iptal / iade edildi, 2 beklemede
      out = { pro: p.purchaseState === 0, state: p.purchaseState, final: p.purchaseState === 1, test: p.purchaseType === 0 };
      await env.KV.put(ck, JSON.stringify(out), { expirationTtl: 6 * 3600 });
    } catch (e) { return json(req, 200, { pro: null, reason: String(e.message || e).slice(0, 120) }); }
  }
  if (out.pro) await env.KV.put('pro:' + install, '1', { expirationTtl: 40 * 24 * 3600 });
  else await env.KV.delete('pro:' + install);
  return json(req, 200, out);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (req.method === 'GET' && url.pathname === '/v1/health') return json(req, 200, { ok: true, configured: !!env.GEMINI_API_KEY, play: !!env.PLAY_SERVICE_ACCOUNT });
    if (req.method === 'POST' && url.pathname === '/v1/pro/verify') return handleVerify(req, env);
    const m = url.pathname.match(/^\/v1\/models\/([^/:]+):generateContent$/);
    if (req.method === 'POST' && m) return handleGemini(req, env, ctx, m[1]);
    if (req.method === 'POST' && url.pathname === '/v1/report') return handleReport(req, env);
    return json(req, 404, { error: { message: 'not found' } });
  },
};
