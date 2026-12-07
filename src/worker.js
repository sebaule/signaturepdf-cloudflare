/*
 * Signature PDF sur Cloudflare — Worker (API de partage + service des pages).
 *
 * Principe : le serveur ne voit JAMAIS le contenu des PDF ni des signatures.
 * Tout est chiffré dans le navigateur (AES-GCM) avec une clé placée dans le fragment #... de l'URL,
 * que le navigateur n'envoie pas au serveur. Le Worker se contente de stocker des blobs opaques
 * (KV) et un petit index (D1), et de purger ce qui a expiré.
 *
 * Licence : AGPL-3.0 (projet dérivé de 24eme/signaturepdf).
 */

const LANGS = ['ar', 'de', 'en', 'es', 'eu', 'fr', 'it', 'gl', 'kab', 'nl', 'oc', 'pl', 'ro', 'ta', 'tr'];
const DEFAULT_LANG = 'fr';

const ID_RE = /^[a-z0-9]{24}$/;
const META_RE = /^[A-Za-z0-9_-]{1,4096}$/;

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function num(env, name, def) {
  const v = parseInt(env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : def;
}

function secure(headers) {
  headers.set('Content-Security-Policy', CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  return headers;
}

function json(data, status = 200, extra = {}) {
  const h = secure(new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }));
  return new Response(JSON.stringify(data), { status, headers: h });
}

function bytes(buf, status = 200) {
  const h = secure(new Headers({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }));
  return new Response(buf, { status, headers: h });
}

// ---------------------------------------------------------------- utilitaires crypto
function randomString(len, alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789') {
  // rejet pour éviter le biais modulo
  const n = alphabet.length;
  const limit = Math.floor(256 / n) * n;
  let out = '';
  while (out.length < len) {
    const buf = crypto.getRandomValues(new Uint8Array(len * 2));
    for (const b of buf) {
      if (b < limit) {
        out += alphabet[b % n];
        if (out.length === len) break;
      }
    }
  }
  return out;
}

async function sha256Hex(str) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------------------------------------------------------------- verrouillage par mot de passe (SHARE_PASSWORD)
// Si SHARE_PASSWORD est défini : les pages d'outils et la création de partage exigent d'abord /login.
// Les liens de partage (/signature/<id>) restent ouverts à qui possède le lien complet (id + clé dans le #).
const AUTH_COOKIE = 'spauth';

async function authToken(env) {
  return sha256Hex('signaturepdf-gate:' + env.SHARE_PASSWORD);
}

async function isAuthed(request, env) {
  if (!env.SHARE_PASSWORD) return true;
  const c = parseCookies(request.headers.get('Cookie'))[AUTH_COOKIE];
  return !!c && safeEqual(c, await authToken(env));
}

// Limitation des essais de mot de passe : binding « ratelimits » de Workers (LOGIN_LIMITER, voir wrangler.jsonc).
// Absent (tests, ancien déploiement) = pas de limitation côté Worker ; la règle WAF Cloudflare du README reste utile.
async function tooManyAttempts(env, request, scope) {
  if (!env.LOGIN_LIMITER) return false;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  try {
    const { success } = await env.LOGIN_LIMITER.limit({ key: scope + ':' + ip });
    return !success;
  } catch (e) {
    return false; // en cas d'erreur du limiteur, on ne bloque pas un utilisateur légitime
  }
}

function loginPage(request, message, next, status = 200) {
  const fr = !/^en/i.test(request.headers.get('Accept-Language') || 'fr');
  const t = fr
    ? { title: 'Accès protégé', label: 'Mot de passe', btn: 'Entrer' }
    : { title: 'Protected access', label: 'Password', btn: 'Enter' };
  const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const html = `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${t.title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f5f7;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}form{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 2px 12px #0002;width:min(92vw,340px)}h1{font-size:1.2rem;margin:0 0 1rem}label{display:block;font-size:.85rem;margin-bottom:.3rem}input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;border:1px solid #bbb;border-radius:6px}button{margin-top:1rem;width:100%;padding:.6rem;font-size:1rem;border:0;border-radius:6px;background:#212529;color:#fff;cursor:pointer}.err{color:#b00020;font-size:.85rem;margin-top:.6rem}</style></head>
<body><form method="post" action="/login"><h1>${t.title}</h1><label for="p">${t.label}</label><input id="p" name="password" type="password" autocomplete="current-password" autofocus required><input type="hidden" name="next" value="${esc(next || '/')}"><button type="submit">${t.btn}</button>${message ? `<div class="err">${esc(message)}</div>` : ''}</form></body></html>`;
  const h = secure(new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }));
  return new Response(html, { status, headers: h });
}

function safeNext(v) {
  return typeof v === 'string' && /^\/(?!\/)[^\s\\]*$/.test(v) && !v.startsWith('/login') ? v : '/';
}

async function handleLogin(request, env, url) {
  if (!env.SHARE_PASSWORD) return Response.redirect(new URL('/', url), 302);
  if (request.method === 'POST') {
    let given = '', next = '/';
    if (await tooManyAttempts(env, request, 'login')) {
      const en = /^en/i.test(request.headers.get('Accept-Language') || '');
      return loginPage(request, en ? 'Too many attempts, try again in a minute' : 'Trop de tentatives, réessaie dans une minute', '/', 429);
    }
    try {
      const form = await request.formData();
      given = String(form.get('password') || '');
      next = safeNext(String(form.get('next') || '/'));
    } catch (e) { /* formulaire invalide */ }
    if (safeEqual(await sha256Hex(given), await sha256Hex(env.SHARE_PASSWORD))) {
      const h = secure(new Headers({ Location: next, 'Cache-Control': 'no-store' }));
      h.append('Set-Cookie', `${AUTH_COOKIE}=${await authToken(env)}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`);
      return new Response(null, { status: 303, headers: h });
    }
    return loginPage(request, /^en/i.test(request.headers.get('Accept-Language') || '') ? 'Incorrect password' : 'Mot de passe incorrect', next, 401);
  }
  return loginPage(request, '', safeNext(url.searchParams.get('next') || '/'));
}

function handleLogout(url) {
  const h = secure(new Headers({ Location: '/login', 'Cache-Control': 'no-store' }));
  h.append('Set-Cookie', `${AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return new Response(null, { status: 303, headers: h });
}

// ---------------------------------------------------------------- pages (HTML statique par langue)
function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function pickLang(request, url) {
  const q = url.searchParams.get('lang');
  if (q && LANGS.includes(q)) return { lang: q, remember: true };
  const c = parseCookies(request.headers.get('Cookie')).lang;
  if (c && LANGS.includes(c)) return { lang: c, remember: false };
  const al = request.headers.get('Accept-Language') || '';
  for (const part of al.split(',')) {
    const code = part.split(';')[0].trim().toLowerCase().split('-')[0];
    if (LANGS.includes(code)) return { lang: code, remember: false };
  }
  return { lang: DEFAULT_LANG, remember: false };
}

async function servePage(request, env, url, page) {
  const { lang, remember } = pickLang(request, url);
  const asset = await env.ASSETS.fetch(new Request(new URL(`/_pages/${lang}/${page}.html`, url), { method: 'GET' }));
  if (!asset.ok) return new Response('Page introuvable', { status: 404 });
  const h = secure(new Headers());
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  h.set('Vary', 'Accept-Language, Cookie');
  if (remember) h.append('Set-Cookie', `lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`);
  return new Response(request.method === 'HEAD' ? null : asset.body, { status: 200, headers: h });
}

// ---------------------------------------------------------------- API
async function usedBytes(env) {
  const row = await env.DB.prepare(
    'SELECT (SELECT COALESCE(SUM(size),0) FROM shares) + (SELECT COALESCE(SUM(size),0) FROM layers) AS total'
  ).first();
  return row ? row.total : 0;
}

async function getShare(env, id) {
  if (!ID_RE.test(id)) return null;
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare('SELECT * FROM shares WHERE id = ?1 AND expires_at > ?2').bind(id, now).first();
  return row || null;
}

async function readBody(request, max) {
  const len = parseInt(request.headers.get('Content-Length') || '', 10);
  if (!Number.isFinite(len)) return { error: json({ message: 'Content-Length requis' }, 411) };
  if (len > max) return { error: json({ message: 'Fichier trop volumineux' }, 413) };
  const buf = await request.arrayBuffer();
  if (buf.byteLength > max || buf.byteLength < 29) {
    return { error: json({ message: 'Corps invalide' }, buf.byteLength > max ? 413 : 400) };
  }
  return { buf };
}

// Notifications Gotify (facultatives) : l'adresse et le jeton sont des secrets du Worker (GOTIFY_URL, GOTIFY_TOKEN).
// Le message ne contient jamais le nom du fichier (il est chiffré) : seulement le nombre de signatures.
// none | each | count:N (message final seul) | each+count:N (chaque signature + message final)
const NOTIFY_RE = /^(none|each|count:[1-9][0-9]{0,2}|each\+count:[1-9][0-9]{0,2})$/;
// Événements facultatifs : open (lien ouvert pour la première fois), expire (expiration proche sans aucune signature)
const EVENTS_RE = /^(|open|expire|open,expire)$/;
// Le drapeau « w » (alerte d'expiration encore à envoyer) est copié dans les métadonnées KV : le cron le retrouve avec un seul list().
async function putNotifyCfg(env, id, cfg) {
  await env.BLOBS.put(`n:${id}`, JSON.stringify(cfg), { metadata: { w: cfg.expire && !cfg.warned ? 1 : 0 } });
}
function notifyAvailable(env) { return /^https?:\/\//i.test(env.GOTIFY_URL || '') && !!env.GOTIFY_TOKEN; }
// Envoie un message au serveur Gotify. Ne lève jamais d'exception : retourne { ok, status, detail }.
async function sendGotify(env, message) {
  try {
    const base = env.GOTIFY_URL.replace(/\/+$/, '').replace(/\/message$/, '');
    const init = () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gotify-Key': env.GOTIFY_TOKEN },
      body: JSON.stringify({ title: 'Signature PDF', message, priority: 5 }),
      signal: AbortSignal.timeout(8000),
    });
    let r = null, via = 'http', bindingStatus = 0;
    // Liaison de service vers le Worker « notify » (facultative) : un appel Worker -> adresse publique du même compte
    // peut échouer (erreur 522), alors que la liaison de service passe directement, sans réseau.
    if (env.NOTIFY) {
      try { r = await env.NOTIFY.fetch(base + '/message', init()); via = 'binding'; } catch (_) { r = null; }
      if (r && r.status >= 500) { bindingStatus = r.status; r = null; } // liaison indisponible : on retente par l'adresse publique
    }
    if (!r) { r = await fetch(base + '/message', init()); via = bindingStatus ? 'http (liaison : ' + bindingStatus + ')' : 'http'; }
    let detail = '';
    if (!r.ok) { try { detail = (await r.text()).slice(0, 200); } catch (_) { /* ignore */ } }
    return { ok: r.ok, status: r.status, detail, via };
  } catch (e) {
    return { ok: false, status: 0, detail: String(e).slice(0, 200), via: 'http' };
  }
}
// Garde la trace du dernier envoi pour pouvoir diagnostiquer (visible dans Mes partages, jamais de secret dedans).
async function rememberNotify(env, entry) {
  try { await env.BLOBS.put('notify:last', JSON.stringify({ at: Math.floor(Date.now() / 1000), ...entry }), { expirationTtl: 7 * 86400 }); } catch (_) { /* ignore */ }
}
async function notifySignature(env, id, total) {
  try {
    if (!notifyAvailable(env)) return;
    const cfg = await env.BLOBS.get(`n:${id}`, 'json');
    if (!cfg) return rememberNotify(env, { outcome: 'no-config', total });
    if (cfg.expire && !cfg.warned) { cfg.warned = true; await putNotifyCfg(env, id, cfg); } // une signature est arrivée : plus d'alerte d'expiration
    // Anciens réglages : { mode:'each' } ou { mode:'count', n }. Nouveaux : { each, n }.
    const each = cfg.each === true || cfg.mode === 'each';
    const n = Number.isInteger(cfg.n) && cfg.n > 0 ? cfg.n : 0;
    let message = null;
    if (n && total === n) message = `Terminé : ${total} signature(s) reçue(s), le nombre que vous aviez fixé est atteint.`;
    else if (each) message = total === 1 ? 'Nouvelle signature reçue (1 au total).' : `Nouvelle signature reçue (${total} au total).`;
    if (!message) return rememberNotify(env, { outcome: 'below-threshold', total, each, n });
    const r = await sendGotify(env, message);
    await rememberNotify(env, { outcome: r.ok ? 'sent' : 'failed', total, each, n, status: r.status, detail: r.detail, via: r.via });
  } catch (e) { console.error('gotify', String(e)); }
}

async function notifyOpened(env, id) {
  try {
    if (!notifyAvailable(env)) return;
    const cfg = await env.BLOBS.get(`n:${id}`, 'json');
    if (!cfg || !cfg.open || cfg.opened) return;
    cfg.opened = true;
    await putNotifyCfg(env, id, cfg); // marqué avant l'envoi : un seul message même si deux personnes ouvrent en même temps (à quelques secondes près)
    const r = await sendGotify(env, "Le lien de partage vient d'être ouvert pour la première fois.");
    await rememberNotify(env, { outcome: r.ok ? 'sent' : 'failed', event: 'open', status: r.status, detail: r.detail, via: r.via });
  } catch (e) { console.error('gotify', String(e)); }
}

/** Cron : prévient (une seule fois) quand un partage sans aucune signature approche de son expiration :
 *  délai d'alerte = un quart de la durée choisie, au moins 1 h et au plus 7 jours (1 mois -> 7 j, 1 semaine -> 42 h, 1 jour -> 6 h).
 *  2 partages par passage au maximum (limite de sous-requêtes). */
export async function warnExpiring(env) {
  if (!notifyAvailable(env)) return 0;
  let listed;
  try { listed = await env.BLOBS.list({ prefix: 'n:', limit: 1000 }); } catch (_) { return 0; }
  const ids = listed.keys.filter((k) => k.metadata && k.metadata.w === 1).map((k) => k.name.slice(2)).filter((x) => ID_RE.test(x)).slice(0, 50);
  if (!ids.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  const ph = ids.map((_, i) => '?' + (i + 1)).join(',');
  const due = await env.DB.prepare(
    `SELECT id, expires_at FROM shares WHERE id IN (${ph}) AND layers = 0 AND expires_at > ?${ids.length + 1}
       AND expires_at - ?${ids.length + 1} <= MAX(3600, MIN(604800, duration / 4)) ORDER BY expires_at LIMIT 2`
  ).bind(...ids, now).all();
  let sent = 0;
  for (const row of due.results) {
    try {
      const cfg = await env.BLOBS.get(`n:${row.id}`, 'json');
      if (!cfg || !cfg.expire || cfg.warned) continue;
      cfg.warned = true;
      await putNotifyCfg(env, row.id, cfg); // marqué avant l'envoi : pas de doublon à l'heure suivante
      const h = Math.max(1, Math.round((row.expires_at - now) / 3600));
      const left = h >= 48 ? Math.round(h / 24) + ' jours' : h + ' h';
      const r = await sendGotify(env, `Un partage expire dans environ ${left} et n'a encore reçu aucune signature.`);
      await rememberNotify(env, { outcome: r.ok ? 'sent' : 'failed', event: 'expire', status: r.status, detail: r.detail, via: r.via });
      sent++;
    } catch (e) { console.error('gotify', String(e)); }
  }
  return sent;
}

async function handleApi(request, env, url, ctx) {
  const method = request.method;
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const maxBytes = num(env, 'MAX_BYTES', 20 * 1000 * 1000) + 64; // + IV et tag AES-GCM
  const maxLayers = num(env, 'MAX_LAYERS', 30);
  const maxShares = num(env, 'MAX_SHARES', 300);
  const totalBytes = num(env, 'TOTAL_BYTES', 800 * 1000 * 1000);

  // GET /api/config
  if (parts[0] === 'config' && method === 'GET') {
    const gated = !!env.SHARE_PASSWORD;
    const authed = gated && (await isAuthed(request, env));
    return json({ passwordRequired: gated && !authed, gated, authed, maxBytes: maxBytes - 64, maxLayers, notify: notifyAvailable(env) });
  }

  // Diagnostic des notifications (réservé à une session connectée quand le site est verrouillé)
  if (parts[0] === 'notify' && parts.length === 2) {
    if (env.SHARE_PASSWORD && !(await isAuthed(request, env))) return json({ message: 'Non autorisé' }, 401);
    if (parts[1] === 'status' && method === 'GET') {
      let last = null;
      try { last = await env.BLOBS.get('notify:last', 'json'); } catch (_) { /* ignore */ }
      return json({ available: notifyAvailable(env), last });
    }
    if (parts[1] === 'test' && method === 'POST') {
      if (!notifyAvailable(env)) return json({ ok: false, status: 0, detail: 'GOTIFY_URL ou GOTIFY_TOKEN manquant (ou adresse non http/https)' });
      const r = await sendGotify(env, 'Notification de test envoyée depuis Signature PDF.');
      await rememberNotify(env, { outcome: r.ok ? 'test-sent' : 'test-failed', status: r.status, detail: r.detail, via: r.via });
      return json(r);
    }
  }

  if (parts[0] !== 'share') return json({ message: 'Introuvable' }, 404);

  // POST /api/share  (création)
  if (parts.length === 1 && method === 'POST') {
    if (env.SHARE_PASSWORD && !(await isAuthed(request, env))) {
      if (await tooManyAttempts(env, request, 'share')) return json({ message: 'Trop de tentatives' }, 429);
      const given = request.headers.get('X-Share-Password') || '';
      if (!safeEqual(await sha256Hex(given), await sha256Hex(env.SHARE_PASSWORD))) {
        return json({ message: 'Mot de passe de partage incorrect' }, 401);
      }
    }
    const meta = request.headers.get('X-Meta') || '';
    if (!META_RE.test(meta)) return json({ message: 'Métadonnées invalides' }, 400);
    const notify = request.headers.get('X-Notify') || 'none';
    if (!NOTIFY_RE.test(notify)) return json({ message: 'Option de notification invalide' }, 400);
    const events = request.headers.get('X-Notify-Events') || '';
    if (!EVENTS_RE.test(events)) return json({ message: 'Option de notification invalide' }, 400);
    let duration = parseInt(request.headers.get('X-Duration') || '', 10);
    if (!Number.isFinite(duration)) duration = 30 * 86400;
    duration = Math.min(Math.max(duration, 3600), 365 * 86400);

    const { buf, error } = await readBody(request, maxBytes);
    if (error) return error;

    const now = Math.floor(Date.now() / 1000);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM shares WHERE expires_at > ?1').bind(now).first();
    if (count.n >= maxShares || (await usedBytes(env)) + buf.byteLength > totalBytes) {
      return json({ message: 'Stockage plein, réessayez plus tard' }, 507);
    }

    const id = randomString(24);
    const adminKey = randomString(32);
    try {
      await env.BLOBS.put(`o:${id}`, buf);
      await env.DB.prepare(
        'INSERT INTO shares (id, admin_hash, meta, size, duration, layers, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,0,?6,?7)'
      ).bind(id, await sha256Hex(adminKey), meta, buf.byteLength, duration, now, now + duration).run();
    } catch (e) {
      try { await env.BLOBS.delete(`o:${id}`); } catch (_) { /* ignore */ }
      return json({ message: 'Écriture impossible (quota Cloudflare atteint ?)' }, 503);
    }
    if ((notify !== 'none' || events) && notifyAvailable(env)) {
      const m = /count:([0-9]+)$/.exec(notify);
      const cfg = { each: notify.startsWith('each'), n: m ? parseInt(m[1], 10) : 0, open: events.includes('open'), expire: events.includes('expire') };
      try { await putNotifyCfg(env, id, cfg); } catch (_) { /* ignore */ }
    }
    return json({ id, adminKey }, 201);
  }

  const id = parts[1];
  if (!id || !ID_RE.test(id)) return json({ message: 'Introuvable' }, 404);

  // DELETE /api/share/:id
  if (parts.length === 2 && method === 'DELETE') {
    const row = await env.DB.prepare('SELECT admin_hash FROM shares WHERE id = ?1').bind(id).first();
    if (!row) return json({ message: 'Introuvable' }, 404);
    const given = await sha256Hex(request.headers.get('X-Admin-Key') || '');
    if (!safeEqual(given, row.admin_hash)) return json({ message: 'Non autorisé' }, 403);
    await deleteShare(env, id);
    return json({ message: 'Document supprimé' });
  }

  const share = await getShare(env, id);
  if (!share) return json({ message: 'Introuvable ou expiré' }, 404);

  // GET /api/share/:id
  if (parts.length === 2 && method === 'GET') {
    return json({ meta: share.meta, layers: share.layers, expires: share.expires_at });
  }

  // POST /api/share/:id/opened : appelé par la page de partage quand un invité l'ouvre (le propriétaire ne l'appelle pas)
  if (parts.length === 3 && parts[2] === 'opened' && method === 'POST') {
    if (ctx) ctx.waitUntil(notifyOpened(env, id));
    return json({ ok: true });
  }

  // POST /api/share/:id/duration { duration } : nouvelle durée (en secondes) à partir de maintenant ; propriétaire seulement
  if (parts.length === 3 && parts[2] === 'duration' && method === 'POST') {
    if (!safeEqual(await sha256Hex(request.headers.get('X-Admin-Key') || ''), share.admin_hash)) return json({ message: 'Non autorisé' }, 403);
    let d = NaN;
    try { d = parseInt((await request.json()).duration, 10); } catch (_) { /* corps invalide */ }
    if (!Number.isFinite(d)) return json({ message: 'Durée invalide' }, 400);
    d = Math.min(Math.max(d, 3600), 365 * 86400);
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare('UPDATE shares SET duration = ?2, expires_at = ?3 WHERE id = ?1').bind(id, d, now + d).run();
    try { // une durée rallongée ré-arme l'alerte « expire dans 24 h »
      const cfg = await env.BLOBS.get(`n:${id}`, 'json');
      if (cfg && cfg.expire && cfg.warned && share.layers === 0) { cfg.warned = false; await putNotifyCfg(env, id, cfg); }
    } catch (_) { /* ignore */ }
    return json({ expires: now + d, duration: d });
  }

  // POST /api/share/:id/duplicate : nouveau partage du même document chiffré (même clé, sans les signatures) ; propriétaire seulement
  if (parts.length === 3 && parts[2] === 'duplicate' && method === 'POST') {
    if (!safeEqual(await sha256Hex(request.headers.get('X-Admin-Key') || ''), share.admin_hash)) return json({ message: 'Non autorisé' }, 403);
    const now = Math.floor(Date.now() / 1000);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM shares WHERE expires_at > ?1').bind(now).first();
    if (count.n >= maxShares || (await usedBytes(env)) + share.size > totalBytes) return json({ message: 'Stockage plein, réessayez plus tard' }, 507);
    const orig = await env.BLOBS.get(`o:${id}`, 'arrayBuffer');
    if (!orig) return json({ message: 'Introuvable' }, 404);
    const newId = randomString(24);
    const newAdmin = randomString(32);
    try {
      await env.BLOBS.put(`o:${newId}`, orig);
      await env.DB.prepare(
        'INSERT INTO shares (id, admin_hash, meta, size, duration, layers, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,0,?6,?7)'
      ).bind(newId, await sha256Hex(newAdmin), share.meta, share.size, share.duration, now, now + share.duration).run();
    } catch (e) {
      try { await env.BLOBS.delete(`o:${newId}`); } catch (_) { /* ignore */ }
      return json({ message: 'Écriture impossible (quota Cloudflare atteint ?)' }, 503);
    }
    try { // mêmes notifications que le partage d'origine, compteurs remis à zéro
      const cfg = await env.BLOBS.get(`n:${id}`, 'json');
      if (cfg && notifyAvailable(env)) await putNotifyCfg(env, newId, { each: !!cfg.each, n: cfg.n || 0, open: !!cfg.open, expire: !!cfg.expire });
    } catch (_) { /* ignore */ }
    return json({ id: newId, adminKey: newAdmin }, 201);
  }

  // GET /api/share/:id/original
  if (parts.length === 3 && parts[2] === 'original' && method === 'GET') {
    const buf = await env.BLOBS.get(`o:${id}`, 'arrayBuffer');
    return buf ? bytes(buf) : json({ message: 'Introuvable' }, 404);
  }

  // POST /api/share/:id/layers
  if (parts.length === 3 && parts[2] === 'layers' && method === 'POST') {
    if (share.layers >= maxLayers) return json({ message: 'Nombre maximal de signatures atteint' }, 409);
    const { buf, error } = await readBody(request, maxBytes);
    if (error) return error;
    if ((await usedBytes(env)) + buf.byteLength > totalBytes) return json({ message: 'Stockage plein' }, 507);

    const kvKey = `l:${id}:${randomString(12)}`;
    try {
      await env.BLOBS.put(kvKey, buf);
    } catch (e) {
      return json({ message: 'Écriture impossible (quota Cloudflare atteint ?)' }, 503);
    }
    const now = Math.floor(Date.now() / 1000);
    const res = await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO layers (share_id, seq, kv_key, size, created_at) SELECT ?1, COALESCE(MAX(seq),0)+1, ?2, ?3, ?4 FROM layers WHERE share_id = ?1'
      ).bind(id, kvKey, buf.byteLength, now),
      env.DB.prepare('UPDATE shares SET layers = layers + 1, expires_at = ?2 + duration WHERE id = ?1').bind(id, now),
      env.DB.prepare('SELECT layers AS n FROM shares WHERE id = ?1').bind(id),
    ]);
    const total = res[2].results[0].n;
    if (ctx) ctx.waitUntil(notifySignature(env, id, total));
    return json({ n: total }, 201);
  }

  // GET /api/share/:id/layers/:seq
  if (parts.length === 4 && parts[2] === 'layers' && method === 'GET') {
    const seq = parseInt(parts[3], 10);
    if (!Number.isFinite(seq) || seq < 1) return json({ message: 'Introuvable' }, 404);
    const row = await env.DB.prepare('SELECT kv_key FROM layers WHERE share_id = ?1 AND seq = ?2').bind(id, seq).first();
    if (!row) return json({ message: 'Introuvable' }, 404);
    const buf = await env.BLOBS.get(row.kv_key, 'arrayBuffer');
    return buf ? bytes(buf) : json({ message: 'Pas encore disponible' }, 404);
  }

  return json({ message: 'Méthode non supportée' }, 405);
}

async function deleteShare(env, id) {
  const layers = await env.DB.prepare('SELECT kv_key FROM layers WHERE share_id = ?1').bind(id).all();
  for (const l of layers.results) {
    try { await env.BLOBS.delete(l.kv_key); } catch (_) { /* ignore */ }
  }
  try { await env.BLOBS.delete(`o:${id}`); } catch (_) { /* ignore */ }
  try { await env.BLOBS.delete(`n:${id}`); } catch (_) { /* ignore */ }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM layers WHERE share_id = ?1').bind(id),
    env.DB.prepare('DELETE FROM shares WHERE id = ?1').bind(id),
  ]);
}

/** Purge des partages expirés. Budget d'opérations limité (plan gratuit : 50 sous-requêtes par exécution). */
export async function purgeExpired(env) {
  const now = Math.floor(Date.now() / 1000);
  let budget = 32; // le reste des 50 sous-requêtes est réservé à warnExpiring()
  const expired = await env.DB.prepare('SELECT id, layers FROM shares WHERE expires_at <= ?1 ORDER BY expires_at LIMIT 20').bind(now).all();
  budget -= 1;
  let purged = 0;
  for (const s of expired.results) {
    const need = s.layers + 4;
    if (need > budget) break;
    await deleteShare(env, s.id);
    budget -= need;
    purged++;
  }
  return purged;
}

// ---------------------------------------------------------------- point d'entrée
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path.startsWith('/api/')) {
        return await handleApi(request, env, url, ctx);
      }

      if (path === '/login') return await handleLogin(request, env, url);
      if (path === '/logout') return handleLogout(url);
      // Les pages sources ne sont jamais servies directement : uniquement via servePage()
      if (path.startsWith('/_pages/')) return new Response('Introuvable', { status: 404 });

      if (request.method === 'GET' || request.method === 'HEAD') {
        // Lien de partage : ouvert à qui possède le lien complet (id + clé dans le #)
        if (/^\/signature\/[a-z0-9]{10,64}\/?$/.test(path)) return servePage(request, env, url, 'signature-shared');

        const toolPages = { '/': 'index', '/index.html': 'index', '/signature': 'signature', '/signature/': 'signature', '/organization': 'organization', '/metadata': 'metadata', '/compress': 'compress', '/shares': 'shares' };
        if (toolPages[path]) {
          if (!(await isAuthed(request, env))) {
            return Response.redirect(new URL('/login?next=' + encodeURIComponent(path === '/index.html' ? '/' : path), url), 303);
          }
          return servePage(request, env, url, toolPages[path]);
        }
      }

      // Tout le reste : fichiers statiques
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error(e);
      return json({ message: 'Erreur interne' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(warnExpiring(env).catch((e) => console.error('warn', String(e))).then(() => purgeExpired(env)));
  },
};
