/**
 * World Wide Kitchen sunucusu (Cloudflare Worker)
 *
 * Uygulama Gemini'ye doğrudan değil buraya istek atar. Gemini anahtarı yalnızca burada,
 * Cloudflare secret'ı olarak durur (GEMINI_API_KEY); telefona hiç gitmez.
 *
 *   POST /v1/models/<model>:generateContent  → Gemini'ye iletir
 *   POST /v1/report                          → yapay zekâ içeriği bildirimlerini saklar (90 gün)
 *   GET  /v1/health                          → durum kontrolü
 *
 * Korumalar: model izin listesi, kurulum ve IP başına günlük sınır, istek boyutu sınırı,
 * aynı restoran araması için 3 günlük önbellek.
 */

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const ALLOWED_ORIGINS = ['https://appassets.androidplatform.net'];
const MAX_BODY = 6 * 1024 * 1024;          // fotoğraf tarama dahil
const LIMIT_INSTALL = 80;                  // kurulum başına günlük Gemini çağrısı (bir arama birden çok çağrı yapabilir)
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

  if (!(await bump(env, 'i:' + install, LIMIT_INSTALL)) || !(await bump(env, 'p:' + ip, LIMIT_IP)))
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

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (req.method === 'GET' && url.pathname === '/v1/health') return json(req, 200, { ok: true, configured: !!env.GEMINI_API_KEY });
    const m = url.pathname.match(/^\/v1\/models\/([^/:]+):generateContent$/);
    if (req.method === 'POST' && m) return handleGemini(req, env, ctx, m[1]);
    if (req.method === 'POST' && url.pathname === '/v1/report') return handleReport(req, env);
    return json(req, 404, { error: { message: 'not found' } });
  },
};
