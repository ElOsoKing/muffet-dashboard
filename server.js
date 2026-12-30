const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// ── Avisos de fallas a Discord (ver avisos.js) ──
const ALERTAS = process.env.DISCORD_ALERT_WEBHOOK;
const avisos = require('./avisos')({ app: 'Página / dashboard', send: ALERTAS ? async (embed) => (await discordPost(ALERTAS, { username: 'SilklyBot · Avisos', embeds: [embed], allowed_mentions: { parse: [] } })).ok : null });
// Manda un mensaje a un webhook de Discord. Si Discord frena a la página (429: Render comparte su dirección con otras páginas), lo manda el bot desde la suya
async function discordPost(url, body) {
  const pide = (u, b) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify(b) });
  const r = await pide(url, body).catch(() => null);
  if (r && r.status !== 429 && r.status < 500) { if (!r.ok) console.error('[discord] el webhook respondió', r.status); return { ok: r.ok, status: r.status }; }
  try {
    const x = await (await pide(`${BOT_BASE}/discord`, { secret: BOT_SECRET, url, body })).json();
    if (!x.ok) console.error('[discord] tampoco pudo el bot:', x.status || 'sin respuesta');
    return { ok: x.ok === true, status: x.status || r?.status || 0 };
  } catch (e) { console.error('[discord] el bot no contestó:', e.name); return { ok: false, status: r?.status || 0 }; }
}
// ── Red de seguridad: un error suelto en una petición no debe tumbar la página para todos ──
process.on('unhandledRejection', (e) => { avisos.fallo('error:' + String(e?.message).slice(0, 60), 'Error inesperado en la página', e?.message); console.error('🚨 [unhandledRejection]', e?.message || e, String(e?.stack || '').slice(0, 500)); });
process.on('uncaughtException', (e) => {
  avisos.fallo('error:' + String(e?.message).slice(0, 60), 'Error inesperado en la página', e?.message);
  console.error('🚨 [uncaughtException]', e?.message || e, String(e?.stack || '').slice(0, 500));
  if (e?.code === 'EADDRINUSE') process.exit(1);
});
// ── Tiempo límite para todas las peticiones (2 min para subir archivos): un servicio colgado no deja la página esperando ──
const _rawFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => {
  const p = _rawFetch(url, opts.signal ? opts : { ...opts, signal: AbortSignal.timeout(String(url).includes('/storage/v1/') ? 120000 : 20000) });
  if (SUPABASE_URL && String(url).startsWith(SUPABASE_URL)) p.then(r => avisos.base(r.status), e => avisos.base(0, e.message));
  // Lo que se escribe en la base deja de valer en la memoria de los overlays (ver liveRow)
  return opts.method && opts.method !== 'GET' && String(url).includes('/rest/v1/') ? p.finally(() => onDbWrite(String(url), opts)) : p;
};

const app = express();

const SUPABASE_URL     = process.env.SUPABASE_URL;
const SUPABASE_KEY     = process.env.SUPABASE_KEY;
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const TWITCH_SECRET    = process.env.TWITCH_SECRET;
const BASE_URL         = process.env.BASE_URL || 'http://localhost:8080';
const PORT             = process.env.PORT || 8080;
const SPOTIFY_SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing';
const IS_PROD          = process.env.NODE_ENV === 'production' || !!process.env.RENDER;

// Claves. En Render nunca se usa una escrita en el código: si falta alguna, se inventa una al arrancar (y se avisa en el log y en Admin).
const clave = (k) => {
  if (process.env[k]) return process.env[k];
  if (!IS_PROD) return 'solo-para-pruebas-' + k;
  console.warn(`⚠️ [seguridad] Falta ${k} en las variables de Render: se usa una temporal que cambia en cada reinicio`);
  return crypto.randomBytes(32).toString('hex');
};
const SESSION_SECRET  = clave('SESSION_SECRET');
const BOT_SECRET      = clave('BOT_SECRET'); // tiene que ser igual a la del bot en Railway
// La de los avisos de Twitch sale de SESSION_SECRET: no hay que crearla. Si cambia, los permisos se renuevan solos (ver renewEventSubs)
const EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || crypto.createHmac('sha256', SESSION_SECRET).update('eventsub').digest('hex');
const EVENTSUB_PATH   = '/webhook/twitch/' + crypto.createHash('sha256').update('huella:' + EVENTSUB_SECRET).digest('hex').slice(0, 12); // la dirección lleva la huella de la clave
const sameText = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ── Trust proxy para HTTPS en Render/Railway ──
app.set('trust proxy', 1);
app.disable('x-powered-by');
// ── Cabeceras de seguridad y límite de visitas (proteccion.js). Va antes de todo lo demás para que frenar sea gratis ──
const frenos = new Map(); // dirección -> última vez que se anotó
const proteccion = require('./proteccion')({ prod: IS_PROD, onFreno: (ruta, ip) => {
  if (Date.now() - (frenos.get(ip) || 0) < 10 * 60000) return;
  if (frenos.size > 500) frenos.clear();
  frenos.set(ip, Date.now());
  const quien = crypto.createHash('sha256').update(SESSION_SECRET + ip).digest('hex').slice(0, 6); // para distinguirlos sin guardar la dirección
  console.warn(`[límites] frené a ${quien} en ${ruta}`);
  avisos.fallo('limite', 'Alguien está pidiendo demasiado a la página', `Se frenó a una conexión (${quien}). Última dirección: ${ruta}`);
} });
app.use(proteccion.cabeceras, proteccion.limite);

// Raw body para verificar firma de Twitch EventSub
app.use('/webhook/twitch', express.raw({ type: 'application/json' }));

// ── LEMON SQUEEZY WEBHOOK — debe ir ANTES de express.json() ──
app.post('/webhooks/lemonsqueezy', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const secret = process.env.LEMONSQUEEZY_WEBHOOK_SECRET;
    const signature = req.headers['x-signature'];
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));

    // Verificar firma
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(rawBody);
    const digest = hmac.digest('hex');

    if (!sameText(digest, signature)) {
      console.log('[LS Webhook] Firma inválida: se rechazó');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const payload = JSON.parse(rawBody.toString());
    const eventName = payload.meta?.event_name;
    const data = payload.data?.attributes;
    const customData = payload.meta?.custom_data;
    const variantId = String(data?.variant_id || '');
    const customerId = String(data?.customer_id || '');
    const subscriptionId = String(payload.data?.id || '');
    const twitchId = customData?.twitch_id;

    console.log(`[LS Webhook] Event: ${eventName} | twitch_id: ${twitchId} | variant: ${variantId}`);

    const variantMap = {
      [process.env.LEMONSQUEEZY_VARIANT_MONTHLY]:   1,
      [process.env.LEMONSQUEEZY_VARIANT_QUARTERLY]:  3,
      [process.env.LEMONSQUEEZY_VARIANT_BIANNUAL]:   6,
      [process.env.LEMONSQUEEZY_VARIANT_ANNUAL]:     12,
    };
    const months = variantMap[variantId] || 1;

    const expiresAt = new Date();
    expiresAt.setMonth(expiresAt.getMonth() + months);

    // Hasta cuándo dura de verdad: la fecha del próximo cobro que manda Lemon Squeezy, con un día de margen por si el aviso tarda.
    // Antes se sumaban los meses desde hoy en cada aviso, y cambiar la tarjeta regalaba tiempo.
    const renueva = Date.parse(data?.renews_at || '');
    if (renueva > Date.now()) expiresAt.setTime(renueva + 24 * 60 * 60 * 1000);

    let streamer = null;
    if (twitchId) streamer = await sbSelect('streamers', { twitch_id: twitchId });

    if (!streamer) {
      console.log(`[LS Webhook] Streamer no encontrado — twitch_id: ${twitchId}`);
      if (eventName === 'subscription_created') avisos.fallo('pago:' + subscriptionId, 'Alguien pagó Pro y no se encontró su cuenta', `Suscripción ${subscriptionId}. Búscala en Lemon Squeezy y actívale Pro a mano desde Admin.`);
      return res.status(200).json({ received: true });
    }

    if (eventName === 'subscription_created' || eventName === 'subscription_updated') {
      const status = data?.status;
      if (status === 'active' || status === 'on_trial') {
        const up = await sbUpdate('streamers', {
          plan: 'pro',
          plan_expires_at: expiresAt.toISOString(),
          lemon_customer_id: customerId,
          lemon_subscription_id: subscriptionId,
        }, { twitch_id: streamer.twitch_id });
        if (up?.plan !== 'pro') throw new Error(`no se pudo activar Pro a ${streamer.twitch_username}`); // con el error 500, Lemon Squeezy lo vuelve a intentar
        console.log(`[LS] ✅ Plan Pro activado para ${streamer.twitch_username} hasta ${expiresAt.toISOString()}`);
      }
    }

    // Un aviso de una suscripción vieja no debe quitarle el Pro a quien ya tiene otra nueva
    const esOtra = streamer.lemon_subscription_id && String(streamer.lemon_subscription_id) !== subscriptionId;
    if (esOtra && ['subscription_cancelled', 'subscription_expired'].includes(eventName)) return res.status(200).json({ received: true });

    if (eventName === 'subscription_cancelled') {
      // Al cancelar mantenemos el Pro hasta que venza el período pagado
      await sbUpdate('streamers', {
        lemon_subscription_id: null, // ya no hay suscripción activa para cobrar
      }, { twitch_id: streamer.twitch_id });
      console.log(`[LS] ⚠️ Suscripción cancelada para ${streamer.twitch_username} — mantiene Pro hasta ${streamer.plan_expires_at}`);
    }

    if (eventName === 'subscription_expired') {
      // Solo al expirar quitamos el Pro
      await sbUpdate('streamers', {
        plan: 'free',
        plan_expires_at: null,
        lemon_subscription_id: null,
      }, { twitch_id: streamer.twitch_id });
      console.log(`[LS] ❌ Plan expirado para ${streamer.twitch_username}`);
    }

    res.status(200).json({ received: true });
  } catch(err) {
    console.error('[LS Webhook Error]', err.message);
    avisos.fallo('pago-error', 'Falló un aviso de pago de Pro', err.message);
    res.status(500).json({ error: err.message });
  }
});

const globalJsonParser = express.json({ limit: '50kb' });
app.use((req, res, next) => {
  // El upload de media alerts usa su propio parser con límite de 8MB — el global lo saltea
  if (req.path === '/api/media-alerts/upload' || req.path === '/api/alert-box' || /^\/api\/voz\/[a-z0-9_]+\/note$/i.test(req.path)) return next(); // estas traen su propio parser (archivos / código de alertas / notas de voz)
  return globalJsonParser(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.png'))); // icono de la pestaña en las páginas que no lo traen puesto
// ── Sesiones guardadas en Supabase (tabla web_sessions): actualizar la página ya no saca a nadie del dashboard ──
//  Se guarda la huella del identificador, no el identificador. Si la tabla no existe o la base falla, siguen en memoria.
class SupabaseSessions extends session.Store {
  constructor() {
    super();
    this.mem = new Map(); // huella -> { data, exp, saved }
    this.offUntil = 0;
    setInterval(() => {
      for (const [k, v] of this.mem) if (v.exp < Date.now()) this.mem.delete(k);
      this.db('DELETE', `expires_at=lt.${encodeURIComponent(new Date().toISOString())}`);
    }, 60 * 60 * 1000).unref();
  }
  key(sid) { return crypto.createHash('sha256').update(sid).digest('hex'); }
  async db(method, qs, body) {
    if (Date.now() < this.offUntil) return null;
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/web_sessions${qs ? '?' + qs : ''}`, { method, signal: AbortSignal.timeout(5000),
        headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return method === 'GET' ? await r.json() : true;
    } catch (e) {
      this.offUntil = Date.now() + 60 * 1000;
      if (!this.warned) { this.warned = true; console.warn(`[sesiones] web_sessions no disponible (${e.message}): se guardan en memoria`); }
      return null;
    }
  }
  async get(sid, cb) {
    const k = this.key(sid);
    let hit = this.mem.get(k);
    if (!hit) {
      const row = (await this.db('GET', `sid=eq.${k}&select=data,expires_at&limit=1`))?.[0];
      if (row) { hit = { data: JSON.stringify(row.data), exp: Date.parse(row.expires_at), saved: Date.now() }; this.mem.set(k, hit); }
    }
    if (!hit || hit.exp < Date.now()) return cb(null, null);
    cb(null, JSON.parse(hit.data));
  }
  async set(sid, sess, cb) {
    const k = this.key(sid);
    const exp = sess.cookie?.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 24 * 60 * 60 * 1000;
    const hit = { data: JSON.stringify(sess), exp, saved: 0 };
    this.mem.set(k, hit);
    if (await this.db('POST', 'on_conflict=sid', { sid: k, data: sess, expires_at: new Date(exp).toISOString() })) hit.saved = Date.now();
    cb?.(null);
  }
  // Cada visita alarga la sesión: en la base se anota como mucho una vez por hora
  touch(sid, sess, cb) {
    const hit = this.mem.get(this.key(sid));
    if (hit && Date.now() - hit.saved < 60 * 60 * 1000) { hit.exp = new Date(sess.cookie.expires).getTime(); return cb?.(null); }
    if (hit && Date.now() < this.offUntil) { hit.exp = new Date(sess.cookie.expires).getTime(); return cb?.(null); }
    this.set(sid, sess, cb);
  }
  async destroy(sid, cb) {
    const k = this.key(sid);
    this.mem.delete(k);
    await this.db('DELETE', `sid=eq.${k}`);
    cb?.(null);
  }
}

app.use(session({
  store: new SupabaseSessions(),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: IS_PROD,   // HTTPS en producción
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000
  }
}));

// ── El nombre de canal de cualquier dirección solo puede tener letras, números y guion bajo (como en Twitch) ──
for (const p of ['username', 'canal', 'channel']) app.param(p, (req, res, next, v) => /^[a-z0-9_]{1,25}$/i.test(v) ? next() : res.status(404).json({ error: 'Canal no encontrado' }));

// ── Una sesión abierta no manda más que la cuenta: si te bloquean, te borran o te cambian el rol, se nota en menos de un minuto ──
function accountNow(id) {
  return ttlCache('cuenta:' + id, 60000, async () => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${encodeURIComponent(id)}&select=role,approved&limit=1`, { headers: sbHeaders, signal: AbortSignal.timeout(6000) });
    const d = r.ok ? await r.json() : null;
    if (!Array.isArray(d)) throw new Error('sin respuesta');
    return d[0] || { gone: true };
  });
}
app.use(async (req, res, next) => {
  const u = req.session?.user;
  if (!u) return next();
  let a; try { a = await accountNow(u.id); } catch (e) { return next(); } // si la base no contesta, nadie se queda fuera
  if (a.gone) { delete req.session.user; return next(); }
  const role = a.role || 'streamer', approved = a.approved !== false;
  if (u.role !== role || u.approved !== approved) { u.role = role; u.approved = approved; }
  if (role === 'blocked' && req.path.startsWith('/api/') && req.path !== '/api/check-approval') return res.status(403).json({ error: 'Esta cuenta no puede usar SilklyBot' });
  next();
});

// ── Supabase helpers ──
const sbHeaders = {
  'apikey': SUPABASE_KEY,
  'Authorization': `Bearer ${SUPABASE_KEY}`,
  'Content-Type': 'application/json',
};

// ══════════════════════════════════════════
//  AVISOS AL BOT. Si el bot se está reiniciando se reintenta hasta 5 min; cada aviso lleva un id y el bot
//  lo atiende una sola vez aunque le llegue repetido.
// ══════════════════════════════════════════
const BOT_BASE = process.env.BOT_URL || 'http://localhost:' + (process.env.BOT_PORT || 3001);
const BOT_RETRY_S = [2, 4, 8, 15, 30];
const BOT_RETRY_MAX_MS = 5 * 60 * 1000;
function botEvent(type, event) { sendToBot({ id: crypto.randomUUID(), type, event }, 0, Date.now()); }
async function sendToBot(msg, tries, since) {
  let why;
  try {
    const r = await fetch(`${BOT_BASE}/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ secret: BOT_SECRET, ...msg }) });
    if (r.ok) { if (tries) console.log(`[bot] ${msg.type} entregado en el intento ${tries + 1}`); return; }
    if (r.status === 400 || r.status === 403) { console.error(`[bot] ${msg.type} rechazado (${r.status})`); return; } // reintentar no lo arregla
    why = `HTTP ${r.status}`;
  } catch (e) { why = e.message; }
  if (Date.now() - since > BOT_RETRY_MAX_MS) { console.error(`[bot] ${msg.type} no se pudo entregar (${why})`); return; }
  setTimeout(() => sendToBot(msg, tries + 1, since), BOT_RETRY_S[Math.min(tries, BOT_RETRY_S.length - 1)] * 1000).unref();
}
// Lo que el bot tiene en memoria: cuando el dashboard cambia algo de esto, se le avisa y lo recarga al momento
const BOT_COLUMNS = new Set(['approved', 'twitch_username', 'tips_config', 'ai_enabled', 'auto_message_interval', 'auto_messages', 'banned_words', 'bot_prompt', 'commands', 'counters', 'counters_permission', 'custom_bot_token', 'custom_bot_username', 'dbdle_config', 'emojigame_config', 'feature_flags', 'live_announcement', 'mod_config', 'mod_enabled', 'off_message', 'on_message', 'on_off_ai', 'plan', 'points_config', 'plan_expires_at', 'pokedle_config', 'primerin_config', 'raffle_settings', 'social_links', 'subathon_config', 'system_commands', 'warn_message', 'youtube_music_config']);
const botPendingNotice = new Set();
function notifyBotOf(row) {
  const cols = Object.keys(row || {});
  const type = cols.includes('raffle_active') || cols.includes('raffle_settings') ? 'raffle.changed' : cols.some(c => BOT_COLUMNS.has(c)) ? 'config.changed' : null;
  if (!type || botPendingNotice.has(type)) return;
  botPendingNotice.add(type); // varios cambios seguidos = un solo aviso
  setTimeout(() => { botPendingNotice.delete(type); botEvent(type, {}); }, 500);
}

// cols: columnas a pedir (por defecto todas). Los endpoints que se consultan seguido piden solo las que usan;
// si Supabase rechaza alguna columna, se reintenta pidiendo todas para no dejar el endpoint sin respuesta.
async function sbSelect(table, filters = {}, cols = '*') {
  const query = Object.entries(filters).map(([k,v]) => `${k}=eq.${encodeURIComponent(v)}`).join('&');
  const run = async (c) => {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}&select=${c}&limit=1`, { headers: sbHeaders });
    return res.json();
  };
  let data = await run(cols);
  if (!Array.isArray(data) && cols !== '*') data = await run('*');
  return Array.isArray(data) ? data[0] || null : null;
}

// Caché corta con "una sola consulta a la vez": muchos overlays abiertos preguntando lo mismo comparten una respuesta
const _ttlCache = new Map(); // key -> { ts, promise }
function ttlCache(key, ttlMs, fn) {
  const hit = _ttlCache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.promise;
  const promise = Promise.resolve().then(fn);
  _ttlCache.set(key, { ts: Date.now(), promise });
  promise.catch(() => { if (_ttlCache.get(key)?.promise === promise) _ttlCache.delete(key); }); // los errores no se guardan
  if (_ttlCache.size > 500) { const lim = Date.now() - 60000; for (const [k, v] of _ttlCache) if (v.ts < lim) _ttlCache.delete(k); }
  return promise;
}

// ══════════════════════════════════════════
//  DATOS DE LOS OVERLAYS EN MEMORIA. Los overlays preguntan cada pocos segundos durante todo el directo; antes cada
//  pregunta era una consulta a Supabase. Ahora se lee una vez y se vuelve a leer solo cuando algo cambia:
//   - si lo escribe este servidor, se nota solo (onDbWrite);
//   - si lo escribe el bot, avisa a /api/internal/changed.
//  Por si un aviso se pierde, también caduca solo. Si la base falla, se sigue usando lo último que se leyó.
// ══════════════════════════════════════════
const LIVE_GROUPS = {
  main: { ttl: 60000, cols: ['plan', 'plan_expires_at', 'feature_flags', 'overlay_scenes', 'counters', 'subathon_config', 'tips_config', 'goal_progress', 'spotify_token', 'spotify_refresh', 'spotify_client_id', 'spotify_client_secret', 'spotify_config'] },
  box: { ttl: 60000, cols: ['alert_box'] },
  recent: { ttl: 60000, cols: ['alert_recent'] },
  yt: { ttl: 30000, cols: ['youtube_config'] },
  raffle: { ttl: 15000, cols: ['approved', 'raffle_active', 'raffle_settings'] },
};
const _liveRows = new Map(); // "grupo:canal" -> { ts, stale, p, val, has, id }
async function liveRead(u, cols) {
  const get = (c) => fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(u)}&select=${c}&limit=1`, { headers: sbHeaders });
  let r = await get(['twitch_id', 'twitch_username', ...cols].join(','));
  if (r.status === 400) r = await get('*'); // alguna columna no existe en esta base
  const d = r.ok ? await r.json() : null;
  if (!Array.isArray(d)) throw new Error(`Supabase respondió ${r.status}`);
  return d[0] || null;
}
function liveRow(username, group = 'main') {
  const u = String(username || '').toLowerCase(), g = LIVE_GROUPS[group], k = group + ':' + u;
  if (!/^[a-z0-9_]{1,30}$/.test(u)) return Promise.resolve(null);
  const old = _liveRows.get(k);
  if (old && !old.stale && Date.now() - old.ts < g.ttl) return old.p;
  const e = { ts: Date.now(), stale: false, val: old?.val, has: !!old?.has, id: old?.id };
  e.p = liveRead(u, g.cols).then(v => { e.val = v; e.has = true; e.id = v?.twitch_id; return v; }, (err) => {
    if (!e.has) { if (_liveRows.get(k) === e) _liveRows.delete(k); throw err; }
    e.ts = Date.now() - g.ttl + 3000; // con lo último que se sabía, y se vuelve a probar en 3 s
    return e.val;
  });
  _liveRows.set(k, e);
  if (_liveRows.size > 3000) for (const [x, v] of _liveRows) if (Date.now() - v.ts > 10 * 60000) _liveRows.delete(x);
  return e.p;
}
// who: { u } o { id }; sin ninguno, todos los canales. cols: columnas que cambiaron (null = cualquiera)
function liveForget(who, cols) {
  const hit = (g) => !cols || LIVE_GROUPS[g].cols.some(c => cols.includes(c));
  const forgetU = new Set(who.u ? [who.u] : []);
  for (const [k, e] of _liveRows) {
    const [g, u] = k.split(':');
    if (who.u ? u !== who.u : who.id ? (e.id && String(e.id) !== who.id) : false) continue;
    forgetU.add(u);
    if (hit(g)) e.stale = true;
  }
  const has = (...c) => !cols || c.some(x => cols.includes(x));
  for (const u of forgetU) {
    if (has('tips_config', 'goal_progress', 'plan')) _ttlCache.delete('goal:' + u);
    if (has('spotify_config', 'spotify_token')) _ttlCache.delete('spotify:' + u);
    if (has('youtube_config') && ytCfgCache) delete ytCfgCache[u];
  }
}
function onDbWrite(url, opts) {
  try {
    const m = url.match(/\/rest\/v1\/(streamers|tips)(?:\?(.*))?$/);
    if (!m) return;
    const q = new URLSearchParams(m[2] || ''), eq = (k) => { const v = q.get(k); return v?.startsWith('eq.') ? v.slice(3) : null; };
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (m[1] === 'tips') {
      const u = String(eq('streamer') || body?.streamer || '').toLowerCase();
      if (u) { _ttlCache.delete('goal:' + u); _ttlCache.delete('lasttip:' + u); }
      return;
    }
    liveForget({ u: eq('twitch_username')?.toLowerCase(), id: eq('twitch_id') }, opts.method === 'PATCH' && body ? Object.keys(body) : null);
  } catch (e) { liveForget({}, null); }
}

// ══════════════════════════════════════════
//  PLANES: qué tiene el plan gratis y qué el Pro
//  Los límites se aplican al USAR (no al guardar): si un Pro vence, su configuración queda guardada
//  y vuelve completa cuando renueva. (Los mismos números están en dashboard.html → PLAN_LIMITS)
// ══════════════════════════════════════════
const PLAN_LIMITS = {
  free: { music_queue: 10, music_per_user: 1, music_max_min: 6, media_alerts: 5, ab_variations: 2, upload_bytes: 10 * 1024 * 1024, storage_bytes: 100 * 1024 * 1024, commands: 15, goals: 1, scenes: 1 },
  pro:  { music_queue: 50, music_per_user: 10, music_max_min: 180, media_alerts: 20, ab_variations: 5, upload_bytes: 15 * 1024 * 1024, storage_bytes: 1024 * 1024 * 1024, commands: 50, goals: 3, scenes: 3 },
};
const AB_FREE_STYLES = ['tarjeta', 'neon', 'limpio', 'telarana'];
const TICKER_FREE_STYLES = ['rotar', 'barra'];
const isProPlan = (p) => p === 'pro' || p === 'admin';
const limitsFor = (plan) => PLAN_LIMITS[isProPlan(plan) ? 'pro' : 'free'];
// Plan de un canal por nombre (caché de 1 min; los overlays preguntan seguido)
// Un Pro vencido (o una prueba terminada) cuenta como gratis aunque el bot todavía no lo haya bajado
const effectivePlan = (row) => row?.plan === 'pro' && row.plan_expires_at && Date.parse(row.plan_expires_at) < Date.now() ? 'free' : (row?.plan || 'free');
const planOf = (channel) => ttlCache('plan:' + String(channel || '').toLowerCase(), 60000, async () => {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(String(channel || '').toLowerCase())}&select=plan,plan_expires_at&limit=1`, { headers: sbHeaders });
  const rows = await r.json();
  return effectivePlan(Array.isArray(rows) ? rows[0] : null);
});
const channelIsPro = async (channel) => isProPlan(await planOf(channel).catch(() => 'free'));

async function sbInsert(table, row) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbHeaders, 'Prefer': 'return=representation' },
    body: JSON.stringify(row)
  });
  if (table === 'streamers' && res.ok) notifyBotOf(row);
  const data = await res.json();
  return Array.isArray(data) ? data[0] : data;
}

async function sbUpdate(table, row, filters = {}) {
  const query = Object.entries(filters).map(([k,v]) => `${k}=eq.${encodeURIComponent(v)}`).join('&');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, {
    method: 'PATCH',
    headers: { ...sbHeaders, 'Prefer': 'return=representation' },
    body: JSON.stringify(row)
  });
  if (table === 'streamers' && res.ok) notifyBotOf(row);
  const data = await res.json();
  return Array.isArray(data) ? data[0] : data;
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/');
  if (!req.session.user.approved) return res.redirect('/pending');
  next();
}

// ── Validadores ──
function isValidObject(val) {
  return val && typeof val === 'object' && !Array.isArray(val);
}
function isValidArray(val) {
  return Array.isArray(val);
}
function isValidString(val, maxLen = 2000) {
  return typeof val === 'string' && val.length <= maxLen;
}

// ══════════════════════════════════════════
//  RUTAS PÚBLICAS
// ══════════════════════════════════════════
app.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ══════════════════════════════════════════
//  INVITACIONES: silklybot.com/r/<canal>. Quien se registra con el link gana REF_DAYS de Pro (como prueba)
//  y quien invitó también (hasta REF_MAX_REWARDS veces). Se anota en feature_flags.referred_by / .referrals
// ══════════════════════════════════════════
const REF_DAYS = 14, REF_MAX_REWARDS = 12, REF_MIN_ACCOUNT_DAYS = 30;
// Los días del invitado quedan guardados (feature_flags.ref_gift) y empiezan cuando mete el bot a su chat (startRefGift).
// Contra cuentas falsas: quien invitó gana los suyos solo cuando
// el invitado hace su PRIMER STREAM con el bot dentro de su chat y encendido, y su cuenta de Twitch tiene al menos REF_MIN_ACCOUNT_DAYS días.
// Estado en el invitado: feature_flags.ref_status = 'pending' (esperando stream) | 'young' (cuenta nueva: no cuenta)
//                        | 'paid' (premio dado) | 'cap' (quien invitó ya llegó al tope)
app.get('/r/:user', async (req, res) => {
  const u = String(req.params.user || '').toLowerCase();
  if (/^[a-z0-9_]{3,25}$/.test(u)) {
    const ok = await sbSelect('streamers', { twitch_username: u, approved: true }, 'twitch_username').catch(() => null);
    if (ok) { req.session.ref = u; return req.session.save(() => res.redirect('/?invitado=' + encodeURIComponent(u))); }
  }
  res.redirect('/');
});
async function applyReferral(newRow, refName, accountCreatedAt) {
  refName = String(refName || '').toLowerCase();
  if (!refName || refName === String(newRow.twitch_username).toLowerCase()) return null;
  const ref = await sbSelect('streamers', { twitch_username: refName }, 'id,twitch_username,role,plan,plan_expires_at,feature_flags,lemon_subscription_id');
  if (!ref || ref.role === 'blocked' || ref.role === 'pending') return null;
  const now = Date.now(), DAY = 86400000;
  const nowIso = new Date(now).toISOString();
  // ¿La cuenta de Twitch del invitado tiene la antigüedad mínima? (si Twitch no dijo la fecha, se deja pasar)
  const ageDays = accountCreatedAt && !isNaN(Date.parse(accountCreatedAt)) ? (now - Date.parse(accountCreatedAt)) / DAY : Infinity;
  const status = ageDays >= REF_MIN_ACCOUNT_DAYS ? 'pending' : 'young';
  // El nuevo: sus días de Pro quedan esperando a que meta el bot a su chat
  await sbUpdate('streamers', { feature_flags: { ...(newRow.feature_flags || {}), referred_by: ref.twitch_username, ref_status: status, ref_ts: nowIso, ref_gift: { days: REF_DAYS } } }, { id: newRow.id });
  // Quien invitó: se anota; sus días llegan con el primer stream del invitado (payReferralRewards)
  const flags = { ...(ref.feature_flags || {}) };
  const list = Array.isArray(flags.referrals) ? flags.referrals : [];
  flags.referrals = [...list, { user: String(newRow.twitch_username).toLowerCase(), ts: nowIso, rewarded: false, status }].slice(-200);
  await sbUpdate('streamers', { feature_flags: flags }, { id: ref.id });
  console.log(`[ref] 🤝 ${newRow.twitch_username} llegó invitado por ${ref.twitch_username} (${status === 'young' ? `cuenta de ${Math.floor(ageDays)} días: no cuenta para el premio` : 'esperando su primer stream'})`);
  return ref.twitch_username;
}
// Al meter el bot a su chat empiezan los días guardados del invitado (cuentan como su prueba, así no la usa dos veces).
// Cambia flags y devuelve lo que hay que guardar. Quien ya paga o tiene Pro sin fecha los conserva para otra ocasión.
function startRefGift(row, flags) {
  const days = Number(flags.ref_gift?.days) || 0;
  if (!days || row.plan === 'admin' || row.lemon_subscription_id || (row.plan === 'pro' && !row.plan_expires_at)) return {};
  const now = Date.now(), from = effectivePlan(row) === 'pro' ? Math.max(now, Date.parse(row.plan_expires_at)) : now;
  const ends = new Date(from + days * 86400000).toISOString();
  delete flags.ref_gift;
  flags.trial = { started_at: new Date(now).toISOString(), ends_at: ends, via: 'ref' };
  return { plan: 'pro', plan_expires_at: ends };
}
// Revisa invitados pendientes: si ya hicieron stream después de registrarse, quien invitó gana sus días
async function payReferralRewards() {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?feature_flags->>ref_status=eq.pending&select=id,twitch_username,feature_flags,live_announcement&limit=200`, { headers: sbHeaders });
    const rows = await r.json().catch(() => []);
    if (!Array.isArray(rows)) return;
    const DAY = 86400000;
    for (const inv of rows) {
      const f = inv.feature_flags || {}, started = inv.live_announcement?.last_seen_started_at;
      if (!started || !f.ref_ts || Date.parse(started) < Date.parse(f.ref_ts)) continue; // todavía no hizo stream desde que llegó
      if (inv.live_announcement?.bot_in_chat !== true) continue; // hizo stream, pero sin el bot en su chat (o apagado): no cuenta
      const name = String(inv.twitch_username).toLowerCase();
      await withServerLock('ref:' + f.referred_by, async () => {
        const ref = await sbSelect('streamers', { twitch_username: f.referred_by }, 'id,twitch_username,role,plan,plan_expires_at,feature_flags');
        let outcome = 'paid';
        if (ref && ref.role !== 'blocked') {
          const rf = { ...(ref.feature_flags || {}) };
          const list = Array.isArray(rf.referrals) ? rf.referrals.map(x => ({ ...x })) : [];
          const upd = {};
          if (list.filter(x => x.rewarded).length >= REF_MAX_REWARDS) outcome = 'cap';
          else if (ref.plan !== 'admin' && !(ref.plan === 'pro' && !ref.plan_expires_at)) {
            const now = Date.now();
            const base = effectivePlan(ref) === 'pro' && ref.plan_expires_at ? Math.max(now, Date.parse(ref.plan_expires_at)) : now;
            upd.plan = 'pro'; upd.plan_expires_at = new Date(base + REF_DAYS * DAY).toISOString();
          }
          const e = list.find(x => x.user === name && !x.rewarded);
          if (e) { e.rewarded = outcome === 'paid'; e.status = outcome; e.paid_at = new Date().toISOString(); }
          rf.referrals = list;
          await sbUpdate('streamers', { ...upd, feature_flags: rf }, { id: ref.id });
          _ttlCache.delete('plan:' + ref.twitch_username);
          console.log(`[ref] ✅ ${name} hizo su primer stream → ${outcome === 'paid' ? `${ref.twitch_username} gana ${REF_DAYS} días de Pro${upd.plan_expires_at ? ' (hasta ' + upd.plan_expires_at + ')' : ' (ya tenía Pro permanente)'}` : `${ref.twitch_username} ya llegó al tope de ${REF_MAX_REWARDS}`}`);
        }
        await sbUpdate('streamers', { feature_flags: { ...f, ref_status: outcome } }, { id: inv.id });
      });
    }
  } catch (e) { console.error('[ref] premios:', e.message); }
}
setTimeout(payReferralRewards, 90 * 1000);
setInterval(payReferralRewards, 10 * 60 * 1000);
app.get('/api/referrals', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,feature_flags');
    const list = Array.isArray(row?.feature_flags?.referrals) ? row.feature_flags.referrals : [];
    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json({ link: `${base}/r/${row?.twitch_username || req.session.user.username}`, days: REF_DAYS, max: REF_MAX_REWARDS,
      count: list.length, rewarded: list.filter(r => r.rewarded).length, min_account_days: REF_MIN_ACCOUNT_DAYS,
      list: list.slice(-20).reverse().map(r => ({ user: r.user, ts: r.ts, rewarded: !!r.rewarded, status: r.status || (r.rewarded ? 'paid' : 'pending') })),
      referred_by: row?.feature_flags?.referred_by || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  VITRINA: "Canales que usan SilklyBot" en la página principal (foto, nombre y si está en vivo)
//  Sale cualquier canal activo, salvo que lo apague en su dashboard (feature_flags.showcase = false)
// ══════════════════════════════════════════
const appTokenCached = () => ttlCache('twitch-app-token', 3 * 3600 * 1000, getTwitchAppToken);
app.get('/api/showcase', async (req, res) => {
  try {
    const data = await ttlCache('showcase', 5 * 60 * 1000, async () => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?approved=eq.true&role=neq.blocked&select=twitch_username,feature_flags,live_announcement&limit=500`, { headers: sbHeaders });
      const rows = (await r.json().catch(() => [])) || [];
      // Solo canales que de verdad hacen stream: el bot los vio empezar un directo en los últimos 45 días
      // (live_announcement.last_seen_started_at lo anota el bot en cada stream nuevo, en todos los planes)
      const cutoff = Date.now() - 45 * 86400000;
      const streamed = (la) => !!(la?.last_seen_started_at && Date.parse(la.last_seen_started_at) > cutoff);
      const logins = (Array.isArray(rows) ? rows : [])
        .filter(s => s.feature_flags?.showcase !== false && streamed(s.live_announcement))
        .map(s => s.twitch_username.toLowerCase()).slice(0, 100);
      if (!logins.length) return { channels: [] };
      const tok = await appTokenCached();
      const H = { Authorization: `Bearer ${tok}`, 'Client-Id': TWITCH_CLIENT_ID };
      const q = logins.map(l => 'login=' + encodeURIComponent(l)).join('&');
      const [users, streams] = await Promise.all([
        fetch(`https://api.twitch.tv/helix/users?${q}`, { headers: H, signal: AbortSignal.timeout(8000) }).then(x => x.json()).catch(() => ({})),
        fetch(`https://api.twitch.tv/helix/streams?${q.replace(/login=/g, 'user_login=')}&first=100`, { headers: H, signal: AbortSignal.timeout(8000) }).then(x => x.json()).catch(() => ({})),
      ]);
      const live = new Set((streams.data || []).map(s => String(s.user_login).toLowerCase()));
      const channels = (users.data || []).map(u => ({ login: u.login, name: u.display_name, avatar: u.profile_image_url, live: live.has(String(u.login).toLowerCase()) }))
        .sort((a, b) => (b.live - a.live) || a.name.localeCompare(b.name));
      return { channels };
    });
    res.set('Cache-Control', 'public, max-age=120');
    res.json(data);
  } catch (e) { res.json({ channels: [] }); }
});
// ══════════════════════════════════════════
//  OPINIONES de streamers. Se guardan en su cuenta (feature_flags.review), así se borran junto con ella.
//  Una por canal, solo quien ya hizo varios directos con el bot. Salen en la página si la persona aceptó y el admin publica.
//  review = { stars, text, public, status: 'pending' | 'published' | 'hidden', at }
// ══════════════════════════════════════════
const OP_DIRECTOS = 3, OP_MIN = 10, OP_MAX = 200, OP_PROMEDIO_DESDE = 5;
async function opDirectos(login) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/stream_summaries?channel=eq.${encodeURIComponent(String(login).toLowerCase())}&ended_at=not.is.null&select=id&limit=${OP_DIRECTOS}`, { headers: sbHeaders });
  const rows = r.ok ? await r.json() : [];
  return Array.isArray(rows) ? rows.length : 0;
}
async function opFilas() {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?feature_flags->review=not.is.null&select=id,twitch_id,twitch_username,approved,role,feature_flags&limit=1000`, { headers: sbHeaders });
  if (!r.ok) throw new Error('opiniones ' + r.status);
  return (await r.json()).filter(s => s.feature_flags?.review);
}
app.get('/api/opinion', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,role,feature_flags');
    if (!row || row.role === 'admin') return res.json({ can: false });
    const review = row.feature_flags?.review || null;
    res.json({ can: !!review || await opDirectos(row.twitch_username) >= OP_DIRECTOS, review, max: OP_MAX });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/opinion', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,role,feature_flags');
    if (!row || row.role === 'admin') return res.status(400).json({ error: 'Quien hace SilklyBot no puede calificarse' });
    const flags = { ...(row.feature_flags || {}) }, antes = flags.review;
    if (req.body?.borrar === true) delete flags.review;
    else {
      const stars = Number(req.body?.stars), text = cleanTipText(req.body?.text, OP_MAX);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: 'Elige cuántas estrellas le das' });
      if (text.length < OP_MIN) return res.status(400).json({ error: `Escribe una frase de al menos ${OP_MIN} letras` });
      if (!antes && await opDirectos(row.twitch_username) < OP_DIRECTOS) return res.status(400).json({ error: `Podrás dejar tu opinión después de ${OP_DIRECTOS} directos con el bot` });
      const igual = antes && antes.stars === stars && antes.text === text; // solo cambió el permiso: no hace falta revisarla otra vez
      flags.review = { stars, text, public: req.body?.public === true, status: igual ? antes.status : 'pending', at: igual ? antes.at : new Date().toISOString() };
    }
    await sbUpdate('streamers', { feature_flags: flags }, { twitch_id: req.session.user.id });
    _ttlCache.delete('opiniones');
    const n = flags.review;
    if (n && n.status === 'pending' && n.at !== antes?.at && process.env.DISCORD_WEBHOOK_URL) {
      discordPost(process.env.DISCORD_WEBHOOK_URL, { allowed_mentions: { parse: [] },
        embeds: [{ title: '⭐ Nueva opinión de SilklyBot', description: `**${row.twitch_username}** dejó su opinión. Revísala en Admin → Opiniones.`, color: 0xf0c060 }] });
    }
    res.json({ success: true, review: n || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/opiniones', async (req, res) => {
  try {
    const data = await ttlCache('opiniones', 5 * 60 * 1000, async () => {
      const rows = (await opFilas()).filter(s => s.approved && s.role !== 'blocked' && s.role !== 'admin' && s.feature_flags.review.public && s.feature_flags.review.status === 'published')
        .sort((a, b) => String(b.feature_flags.review.at).localeCompare(String(a.feature_flags.review.at)));
      const fotos = {};
      if (rows.length) try {
        const tok = await appTokenCached();
        const u = await fetch(`https://api.twitch.tv/helix/users?${rows.slice(0, 100).map(s => 'id=' + encodeURIComponent(s.twitch_id)).join('&')}`, { headers: { Authorization: `Bearer ${tok}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(8000) }).then(x => x.json());
        for (const x of u.data || []) fotos[x.id] = x;
      } catch (e) {} // sin foto también se puede mostrar
      const n = rows.length, suma = rows.reduce((t, s) => t + s.feature_flags.review.stars, 0);
      return { total: n, promedio: n >= OP_PROMEDIO_DESDE ? Math.round(suma / n * 10) / 10 : null, // el promedio cuenta todas, no solo las que se ven
        opiniones: rows.slice(0, 30).map(s => ({ login: s.twitch_username.toLowerCase(), name: fotos[s.twitch_id]?.display_name || s.twitch_username, avatar: fotos[s.twitch_id]?.profile_image_url || null, stars: s.feature_flags.review.stars, text: s.feature_flags.review.text })) };
    });
    res.set('Cache-Control', 'public, max-age=60').json(data);
  } catch (e) { res.json({ total: 0, promedio: null, opiniones: [] }); }
});
app.get('/api/admin/opiniones', requireAdmin, async (req, res) => {
  try {
    const orden = { pending: 0, published: 1, hidden: 2 };
    res.json({ opiniones: (await opFilas()).map(s => ({ id: s.id, login: s.twitch_username, ...s.feature_flags.review }))
      .sort((a, b) => (orden[a.status] - orden[b.status]) || String(b.at).localeCompare(String(a.at))) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/opiniones/:id', requireAdmin, async (req, res) => {
  try {
    const status = req.body?.status;
    if (!['published', 'hidden'].includes(status)) return res.status(400).json({ error: 'Inválido' });
    const row = await sbSelect('streamers', { id: req.params.id }, 'feature_flags'), rv = row?.feature_flags?.review;
    if (!rv) return res.status(404).json({ error: 'Esa opinión ya no existe' });
    if (rv.at !== req.body?.at) return res.status(409).json({ error: 'La acaba de cambiar. Léela otra vez antes de decidir' });
    if (status === 'published' && !rv.public) return res.status(400).json({ error: 'Esta persona no quiso que saliera en la página' });
    const r = await patchStreamerReturning(req.params.id, { feature_flags: { ...row.feature_flags, review: { ...rv, status } } });
    if (!r.ok) return res.status(500).json({ error: 'No se pudo guardar' });
    _ttlCache.delete('opiniones');
    adminLog(req, status === 'published' ? 'publicar opinión' : 'ocultar opinión', r.name, `${rv.stars} estrellas`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Color del dashboard (sección Tema): se guarda en la cuenta para que te siga en cualquier navegador
app.post('/api/dash-theme', requireAuth, async (req, res) => {
  try {
    const color = String(req.body?.color || '');
    if (!/^#[0-9a-f]{6}$/i.test(color)) return res.status(400).json({ error: 'Color inválido' });
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags');
    await sbUpdate('streamers', { feature_flags: { ...(s?.feature_flags || {}), dash_theme: color.toLowerCase() } }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/showcase-optin', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags');
    const flags = { ...(row?.feature_flags || {}), showcase: req.body?.show !== false };
    await sbUpdate('streamers', { feature_flags: flags }, { twitch_id: req.session.user.id });
    _ttlCache.delete('showcase');
    res.json({ success: true, show: flags.showcase });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'login.html'));
});

// Login de respaldo: si entras por la dirección de Render (*.onrender.com), Twitch te devuelve a esa misma dirección
// en vez de a silklybot.com. Sirve cuando el internet de alguien no llega bien a silklybot.com (problemas de DNS).
// Esa dirección tiene que estar en las "OAuth Redirect URLs" de la app en dev.twitch.tv.
function loginRedirectUri(req) {
  const host = String(req.hostname || '').toLowerCase();
  if (/^[a-z0-9-]+\.onrender\.com$/.test(host)) return `https://${host}/auth/twitch/callback`;
  return BASE_URL + '/auth/twitch/callback';
}

// Código de un solo uso que va y vuelve con Twitch/Spotify: confirma que el inicio de sesión lo empezó este mismo navegador
function newOauthState(req, kind) {
  const state = `${kind}.${crypto.randomBytes(16).toString('hex')}`;
  req.session.oauthStates = [...(req.session.oauthStates || []), state].slice(-5); // hasta 5 pestañas a la vez
  return state;
}
function takeOauthState(req, kind) {
  const s = String(req.query.state || ''), list = req.session.oauthStates || [];
  if (!s.startsWith(kind + '.') || !list.includes(s)) return false;
  req.session.oauthStates = list.filter(x => x !== s);
  return true;
}
app.get('/auth/twitch', (req, res) => {
  const redirectUri = loginRedirectUri(req);
  // Si entró por otra dirección (www.), primero pasa a la principal: ahí es donde Twitch lo devuelve
  const home = new URL(redirectUri);
  if (IS_PROD && req.hostname !== home.hostname && !req.query.h) return res.redirect(`${home.origin}/auth/twitch?h=1`);
  const scopes = 'channel:manage:broadcast clips:edit channel:read:redemptions channel:manage:redemptions moderator:read:followers channel:bot';
    const url = `https://id.twitch.tv/oauth2/authorize?client_id=${TWITCH_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${newOauthState(req, 'login')}`;
  req.session.save(() => res.redirect(url));
});

// ── Autorizar la cuenta del bot (ej. MuffetBot_) con ESTA app de Twitch ──
// Es lo que permite que Muffet envíe por la API y muestre la insignia de bot.
// Solo el admin lo inicia; el login normal y la sesión no se tocan. No se guarda ningún token: la autorización queda registrada en Twitch.
function startBotAuth(kind, extraScopes) {
  return (req, res) => {
  const state = require('crypto').randomBytes(16).toString('hex');
  req.session.botAuthState = state;
  req.session.botAuthKind = kind;
  const redirectUri = BASE_URL + '/auth/twitch/callback';
  const scopes = extraScopes || 'user:read:chat user:write:chat user:bot';
  // force_verify: Twitch pregunta con qué cuenta entrar, así puedes elegir la cuenta del bot en vez de la tuya
  const url = `https://id.twitch.tv/oauth2/authorize?client_id=${TWITCH_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${state}${['channelbot', 'discordroles'].includes(kind) ? '' : '&force_verify=true'}`;
  req.session.save(() => res.redirect(url));
  };
}
app.get('/auth/twitch/bot', requireAdmin, startBotAuth('main'));
// Cada streamer con bot propio autoriza la cuenta de SU bot con la app de Muffet (para la insignia de bot)
app.get('/auth/twitch/custom-bot', requireAuth, startBotAuth('custom'));
// El streamer da permiso a Muffet (channel:bot) con SU cuenta: así el bot principal puede enviar con insignia sin ser moderador
app.get('/auth/twitch/channel-bot', requireAuth, startBotAuth('channelbot', 'channel:bot'));
// Leer los VIPs y mods del canal, para ponerles su rol en Discord (ver discord.js)
app.get('/auth/twitch/discord-roles', requireAuth, startBotAuth('discordroles', 'channel:read:vips moderation:read'));
app.get('/api/channel-bot-status', requireAuth, async (req, res) => {
  const g = await getSetting('channel_bot:' + String(req.session.user.username).toLowerCase());
  res.json({ authorized: !!g, at: g?.authorized_at || null });
});

async function handleChannelBotCallback(req, res, code) {
  const page = (ok, title, body) => res.status(ok ? 200 : 400).send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#0e0e12;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0"><div style="max-width:520px;padding:28px;background:#1a1a22;border-radius:14px;border:1px solid ${ok ? '#3ecf8e' : '#e05a7a'}"><h2 style="margin-top:0">${title}</h2>${body}<p><a style="color:#b794ff" href="/dashboard">← Volver al dashboard</a></p></div>`);
  try {
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/twitch/callback' }).toString()
    });
    const t = await tokenRes.json();
    if (!t.access_token) return page(false, 'No se pudo autorizar', '<p>Twitch no aceptó el código. Inténtalo de nuevo desde el dashboard.</p>');
    const v = await (await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${t.access_token}` } })).json();
    if (!(v.scopes || []).includes('channel:bot')) return page(false, 'Faltó el permiso', '<p>No se aceptó el permiso. Vuelve a intentarlo y pulsa Autorizar.</p>');
    if (String(v.user_id) !== String(req.session.user.id)) return page(false, 'Cuenta distinta', `<p>Autorizaste con <b>@${v.login}</b>, pero tu sesión del dashboard es <b>@${req.session.user.username}</b>. Entra a Twitch con tu cuenta de streamer e inténtalo otra vez.</p>`);
    await setSetting('channel_bot:' + String(v.login).toLowerCase(), { login: v.login, user_id: v.user_id, authorized_at: new Date().toISOString() });
    adminLog(req, 'permiso de bot a SilklyBot (channel:bot)', v.login, 'ok');
    return page(true, '✅ SilklyBot autorizado', `<p>Listo, <b>@${v.login}</b>. SilklyBot ya puede mostrar la insignia de bot en tu chat sin que tengas que darle moderador.</p><p style="color:#9a96ad;font-size:13px">Si quieres que modere (borrar mensajes, timeouts), sigue siendo necesario darle moderador: <code>/mod MuffetBot_</code>.</p>`);
  } catch (err) {
    console.error('channel-bot callback:', err.message);
    return page(false, 'Error', '<p>Algo falló al autorizar. Inténtalo de nuevo.</p>');
  }
}
// Enlace firmado (sin depender de la sesión): se puede abrir en una ventana de incógnito, donde Twitch pide
// iniciar sesión directamente con la cuenta del bot, sin cerrar la sesión del streamer. Caduca en 30 min.
function signBotState(ownerId, kind = 'custom') {
  const payload = Buffer.from(JSON.stringify({ k: kind, o: String(ownerId), e: Date.now() + 30 * 60 * 1000, n: require('crypto').randomBytes(6).toString('hex') })).toString('base64url');
  const sig = require('crypto').createHmac('sha256', SESSION_SECRET).update('botauth.' + payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyBotState(st) {
  try {
    const [payload, sig] = String(st || '').split('.');
    if (!payload || !sig) return null;
    const exp = require('crypto').createHmac('sha256', SESSION_SECRET).update('botauth.' + payload).digest('base64url');
    if (sig.length !== exp.length || !require('crypto').timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if ((d.k !== 'custom' && d.k !== 'connect') || !d.o || d.e < Date.now()) return null;
    return d;
  } catch { return null; }
}
app.get('/api/custom-bot-auth-link', requireAuth, (req, res) => {
  const state = signBotState(req.session.user.id);
  const url = `https://id.twitch.tv/oauth2/authorize?client_id=${TWITCH_CLIENT_ID}&redirect_uri=${encodeURIComponent(BASE_URL + '/auth/twitch/callback')}&response_type=code&scope=${encodeURIComponent('user:read:chat user:write:chat user:bot')}&state=${encodeURIComponent(state)}&force_verify=true`;
  res.json({ url });
});

// ── "Conectar mi bot": una sola autorización deja el bot listo (token de chat + insignia) ──
app.get('/api/custom-bot-connect-link', requireAuth, async (req, res) => {
  try {
    const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'plan');
    if (!st || (st.plan !== 'pro' && st.plan !== 'admin')) return res.status(403).json({ error: 'Solo disponible en Plan Pro' });
    const state = signBotState(req.session.user.id, 'connect');
    const scopes = 'chat:read chat:edit moderator:manage:chat_messages moderator:manage:banned_users user:read:chat user:write:chat user:bot';
    const url = `https://id.twitch.tv/oauth2/authorize?client_id=${TWITCH_CLIENT_ID}&redirect_uri=${encodeURIComponent(BASE_URL + '/auth/twitch/callback')}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(state)}&force_verify=true`;
    res.json({ url });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

async function handleBotConnectCallback(req, res, code, ownerId) {
  const page = (ok, title, body) => res.status(ok ? 200 : 400).send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#0e0e12;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0"><div style="max-width:520px;padding:28px;background:#1a1a22;border-radius:14px;border:1px solid ${ok ? '#3ecf8e' : '#e05a7a'}"><h2 style="margin-top:0">${title}</h2>${body}<p><a style="color:#b794ff" href="/dashboard">← Volver al dashboard</a></p></div>`);
  try {
    const owner = await sbSelect('streamers', { twitch_id: ownerId }, 'twitch_username,plan,custom_bot_username');
    if (!owner || (owner.plan !== 'pro' && owner.plan !== 'admin')) return page(false, 'Solo Plan Pro', '<p>El bot personalizado es una función del Plan Pro.</p>');
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/twitch/callback' }).toString()
    });
    const t = await tokenRes.json();
    if (!t.access_token || !t.refresh_token) return page(false, 'No se pudo conectar', '<p>Twitch no aceptó el código. Copia un enlace nuevo desde el dashboard e inténtalo de nuevo.</p>');
    const v = await (await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${t.access_token}` } })).json();
    const scopes = v.scopes || [];
    const missing = ['chat:read', 'chat:edit', 'moderator:manage:chat_messages', 'moderator:manage:banned_users', 'user:write:chat', 'user:bot'].filter(sc => !scopes.includes(sc));
    if (missing.length) return page(false, 'Faltaron permisos', `<p>Faltan: <code>${missing.join(', ')}</code>. Vuelve a intentarlo y acepta todos los permisos.</p>`);
    const login = String(v.login || '').toLowerCase();
    if (login === String(owner.twitch_username).toLowerCase()) {
      return page(false, 'Esa es tu cuenta', `<p>Entraste con <b>@${v.login}</b>, que es tu cuenta de streamer. Tienes que iniciar sesión con la cuenta de tu <b>bot</b> (una cuenta aparte). Copia un enlace nuevo y ábrelo en una ventana de incógnito.</p>`);
    }
    const saved = await sbUpdate('streamers', {
      custom_bot_username: v.login,
      custom_bot_token: 'oauth:' + t.access_token,
      custom_bot_refresh: t.refresh_token,
      custom_bot_expires_at: new Date(Date.now() + (t.expires_in || 3600) * 1000).toISOString(),
    }, { twitch_id: ownerId });
    if (!saved || saved.code || saved.message) {
      console.error('connect-bot save:', JSON.stringify(saved));
      return page(false, 'No se pudo guardar', '<p>La autorización salió bien, pero no se pudo guardar el bot. Avisa al administrador.</p>');
    }
    await setSetting('bot_auth:' + login, { login: v.login, user_id: v.user_id, scopes, authorized_at: new Date().toISOString() });
    _ttlCache.delete('botauth');
    adminLog(req, 'bot conectado con un clic', v.login, 'owner: ' + owner.twitch_username);
    return page(true, '✅ Bot conectado', `<p>La cuenta <b>@${v.login}</b> quedó conectada a tu canal y con permiso para la insignia de bot.</p><p style="color:#9a96ad;font-size:13px">SilklyBot lo conecta en menos de un minuto. Recuerda dar moderador a tu bot en tu chat: <code>/mod ${v.login}</code></p>`);
  } catch (err) {
    console.error('connect bot callback:', err.message);
    return page(false, 'Error', '<p>Algo falló al conectar el bot. Inténtalo de nuevo.</p>');
  }
}

async function handleBotAuthCallback(req, res, code, kind, ownerId) {
  ownerId = ownerId || req.session?.user?.id;
  const backHref = kind === 'custom' ? '/dashboard' : '/admin';
  const backText = kind === 'custom' ? 'Volver al dashboard' : 'Volver al panel';
  const page = (ok, title, body) => res.status(ok ? 200 : 400).send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#0e0e12;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0"><div style="max-width:520px;padding:28px;background:#1a1a22;border-radius:14px;border:1px solid ${ok ? '#3ecf8e' : '#e05a7a'}"><h2 style="margin-top:0">${title}</h2>${body}<p><a style="color:#b794ff" href="${backHref}">← ${backText}</a></p></div>`);
  try {
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/twitch/callback' }).toString()
    });
    const t = await tokenRes.json();
    if (!t.access_token) return page(false, 'No se pudo autorizar', '<p>Twitch no aceptó el código. Intenta de nuevo desde el panel.</p>');
    const v = await (await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${t.access_token}` } })).json();
    const scopes = v.scopes || [];
    const missing = ['user:write:chat', 'user:bot'].filter(sc => !scopes.includes(sc));
    await setSetting('bot_auth:' + String(v.login).toLowerCase(), { login: v.login, user_id: v.user_id, scopes, authorized_at: new Date().toISOString() });
    _ttlCache.delete('botauth');
    adminLog(req, kind === 'custom' ? 'bot propio autorizado en la app' : 'autorizar bot en la app', v.login, missing.length ? `faltan: ${missing.join(', ')}` : 'ok');
    if (kind === 'custom') {
      const owner = await sbSelect('streamers', { twitch_id: ownerId }, 'custom_bot_username,twitch_username');
      const expected = String(owner?.custom_bot_username || '').toLowerCase();
      if (!missing.length && expected && expected !== String(v.login).toLowerCase()) {
        return page(false, 'Cuenta distinta', `<p>Autorizaste con <b>@${v.login}</b>, pero tu bot configurado es <b>@${owner.custom_bot_username}</b>. Vuelve a intentarlo y, cuando Twitch pregunte, entra con la cuenta de tu bot.</p>`);
      }
    }
    // El token recién creado no se guarda ni se usa (lo único que importa es la autorización registrada en Twitch); caduca solo.
    if (missing.length) return page(false, 'Faltaron permisos', `<p>La cuenta <b>@${v.login}</b> autorizó, pero faltan: <code>${missing.join(', ')}</code>.</p>`);
    return page(true, '✅ Bot autorizado', kind === 'custom'
      ? `<p>La cuenta <b>@${v.login}</b> ya autorizó la app de SilklyBot.</p><p style="color:#9a96ad;font-size:13px">Listo. El administrador activa el envío cuando esté todo preparado; tu bot sigue funcionando igual mientras tanto.</p>`
      : `<p>La cuenta <b>@${v.login}</b> ya autorizó la app de SilklyBot.</p><p style="color:#9a96ad;font-size:13px">Siguiente: en Railway agrega <code>HELIX_SEND=test</code> y <code>HELIX_SEND_CHANNELS=elosoking1</code>, y en tu chat escribe <code>!helixcheck</code>.</p>`);
  } catch (err) {
    console.error('bot auth callback:', err.message);
    return page(false, 'Error', '<p>Algo falló al autorizar. Revisa el log del servidor.</p>');
  }
}

app.get('/auth/twitch/callback', async (req, res) => {
  const { code, error } = req.query;
  if ((error || !code) && req.session.user && req.session.botAuthKind === 'discordroles') { delete req.session.botAuthKind; delete req.session.botAuthState; return res.redirect('/dashboard?discord=errortwitch'); }
  if (error || !code) return res.redirect('/?error=auth');
  // ¿Viene del flujo "autorizar al bot"? (el state coincide con el que guardamos en tu sesión de admin)
  if (req.query.state && req.session.botAuthState && req.query.state === req.session.botAuthState) {
    delete req.session.botAuthState;
    const kind = req.session.botAuthKind || 'main'; delete req.session.botAuthKind;
    if (kind === 'viewer') return handleViewerCallback(req, res, code); // login de viewers (notas de voz): no crea cuenta de streamer
    if (kind === 'channelbot') return handleChannelBotCallback(req, res, code);
    if (kind === 'discordroles') {
      const t = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/twitch/callback' }).toString() }).then(r => r.json()).catch(() => null);
      return discord.permisoTwitch(req, res, t);
    }
    return handleBotAuthCallback(req, res, code, kind);
  }
  // Flujo con enlace firmado (ventana de incógnito, sin sesión)
  const signed = req.query.state ? verifyBotState(req.query.state) : null;
  if (signed) return signed.k === 'connect' ? handleBotConnectCallback(req, res, code, signed.o) : handleBotAuthCallback(req, res, code, 'custom', signed.o);
  const okLogin = takeOauthState(req, 'login');
  if (!okLogin && (!req.query.state || String(req.query.state).startsWith('login.'))) return res.redirect('/?error=auth'); // no lo empezó este navegador
  // Si llega un "state" que no reconocemos (enlace caducado o alterado),
  // NO iniciamos sesión ni registramos la cuenta: así una cuenta de bot nunca se crea como streamer por error.
  if (!okLogin) {
    return res.status(400).send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Enlace caducado</title><body style="font-family:system-ui,sans-serif;background:#0e0e12;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0"><div style="max-width:520px;padding:28px;background:#1a1a22;border-radius:14px;border:1px solid #e05a7a"><h2 style="margin-top:0">Enlace caducado</h2><p>Este enlace de autorización ya no es válido (dura 30 minutos). Vuelve a tu dashboard de SilklyBot, copia un enlace nuevo y ábrelo en una ventana de incógnito.</p><p><a style="color:#b794ff" href="/dashboard">← Volver al dashboard</a></p></div>');
  }

  try {
    const redirectUri = loginRedirectUri(req);

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: redirectUri }).toString()
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) { console.error('No token:', tokenData); return res.redirect('/?error=auth'); }

    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: { 'Authorization': `Bearer ${tokenData.access_token}`, 'Client-Id': TWITCH_CLIENT_ID }
    });
    const userData = await userRes.json();
    const twitchUser = userData?.data?.[0];
    if (!twitchUser) { console.error('No user data'); return res.redirect('/?error=auth'); }
    // Si en este login el streamer dio el permiso channel:bot, lo registramos (para mostrar "Muffet autorizada" en su dashboard)
    if ((tokenData.scope || []).includes('channel:bot')) {
      const key = 'channel_bot:' + String(twitchUser.login).toLowerCase();
      getSetting(key).then(g => g || setSetting(key, { login: twitchUser.login, user_id: twitchUser.id, authorized_at: new Date().toISOString(), via: 'login' })).catch(() => {});
    }

    let streamer = await sbSelect('streamers', { twitch_id: twitchUser.id });

    // Tu cuenta es siempre admin y aprobada
    // Una cuenta nueva solo nace admin si tiene ese nombre Y todavía no existe ningún admin:
    // así, si cambias de nombre en Twitch, quien tome el viejo entra como un streamer cualquiera
    let isAdmin = false;
    if (!streamer && twitchUser.login.toLowerCase() === 'elosoking1') {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?role=eq.admin&select=id&limit=1`, { headers: sbHeaders }).catch(() => null);
      const rows = r?.ok ? await r.json() : null;
      isAdmin = Array.isArray(rows) && rows.length === 0;
    }

    if (!streamer) {
      streamer = await sbInsert('streamers', {
        twitch_id: twitchUser.id,
        twitch_username: twitchUser.login,
        bot_prompt: `Eres Muffet, una araña consejera con corona. Eres la consejera y asistente del canal de ${twitchUser.display_name}. Los viewers son "súbditos" o "dearies". Hablas en español, eres coqueta y misteriosa. Usas emojis 🕷️ 👑 ♥. Respuestas cortas (máximo 2 oraciones).`,
        commands: { '!miel': '🍯 ¡Miel fresca para todos! ♥', '!muffet': '🕷️ ¡Soy Muffet, consejera del canal! 👑♥', '!redes': '👑 ¡Síguenos en redes! 🕷️♥' },
        auto_messages: ['👑 ¡Recuerden seguir el canal! 🕷️♥', '🕷️ ¡Usa !ask para preguntarme! ♥'],
        ai_enabled: true, mod_enabled: false, banned_words: [],
        warn_message: '⚠️ Cuidado, dearie~ 🕷️',
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        role: isAdmin ? 'admin' : 'streamer',
        approved: true,
        feature_flags: isAdmin ? {} : { bot_off: true }, // el bot no entra a su chat hasta que toque "Meter el bot a mi chat"
      });

      // ¿Llegó con link de invitación? Los dos ganan días de Pro
      const refBy = !isAdmin && streamer?.id ? await applyReferral(streamer, req.session.ref, twitchUser.created_at).catch(e => { console.error('[ref]', e.message); return null; }) : null;
      delete req.session.ref;

      // Notificar nuevo registro en Discord
      if (!isAdmin && process.env.DISCORD_WEBHOOK_URL) {
        discordPost(process.env.DISCORD_WEBHOOK_URL, {
            embeds: [{
              title: '🕷️ Nuevo streamer registrado',
              description: `**${twitchUser.display_name}** acaba de unirse a SilklyBot`,
              color: 0x9147ff,
              fields: [
                { name: 'Canal', value: `[twitch.tv/${twitchUser.login}](https://twitch.tv/${twitchUser.login})`, inline: true },
                { name: 'Plan', value: refBy ? `🎁 Pro ${REF_DAYS} días al meter el bot (invitado por ${refBy})` : '🆓 Free', inline: true },
              ],
              thumbnail: { url: twitchUser.profile_image_url },
              timestamp: new Date().toISOString(),
              footer: { text: 'SilklyBot Dashboard' }
            }]
        });
      }
    } else {
      const upd = { access_token: tokenData.access_token, refresh_token: tokenData.refresh_token };
      // Ya no hay aprobación manual: las cuentas viejas que quedaron "pendientes" entran directo (las bloqueadas no).
      // Las que se crearon desde el panel de OBS ('dock') se activan aquí. El bot espera fuera de su chat hasta que lo metan.
      if (streamer.role === 'pending' || streamer.role === 'dock') { upd.role = 'streamer'; upd.approved = true; upd.feature_flags = { ...(streamer.feature_flags || {}), bot_off: true }; streamer.role = 'streamer'; streamer.approved = true; }
      await sbUpdate('streamers', upd, { twitch_id: twitchUser.id });
    }

    if (!streamer?.id) { console.error('Streamer null'); return res.redirect('/?error=auth'); }

    // Sesión nueva al entrar (el identificador de antes deja de servir)
    const viewer = req.session.viewer;
    await new Promise((ok, no) => req.session.regenerate(e => e ? no(e) : ok()));
    if (viewer) req.session.viewer = viewer;
    _ttlCache.delete('cuenta:' + twitchUser.id);
    req.session.user = {
      id: twitchUser.id,
      username: twitchUser.login,
      display_name: twitchUser.display_name,
      avatar: twitchUser.profile_image_url,
      streamerId: streamer.id,
      role: streamer.role || 'streamer',
      approved: streamer.approved !== false,
    };

    // Redirigir según rol
    if (!streamer.approved) return res.redirect('/pending');
    if (streamer.role === 'admin') return res.redirect('/admin');
    res.redirect('/dashboard');
  } catch (err) {
    console.error('Auth error:', err.message);
    res.redirect('/?error=auth');
  }
});

// ── Página pública del canal ──
function proOnlyPage(res) {
  res.status(403).send(`<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SilklyBot Pro</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet"><style>*{box-sizing:border-box;margin:0;padding:0;}body{background:#0d0d0f;font-family:'Inter',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;}.card{background:#141416;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:40px;max-width:400px;width:100%;text-align:center;}.icon{font-size:48px;margin-bottom:16px;}h1{font-size:20px;font-weight:700;color:#e8e8f0;margin-bottom:8px;}p{font-size:14px;color:#6b6b80;line-height:1.6;margin-bottom:24px;}a{display:inline-flex;align-items:center;gap:8px;background:#f0c060;color:black;font-weight:700;font-size:14px;padding:12px 24px;border-radius:24px;text-decoration:none;transition:opacity 0.15s;}a:hover{opacity:0.85;}.badge{display:inline-block;background:rgba(240,192,96,0.1);border:1px solid rgba(240,192,96,0.3);color:#f0c060;font-size:11px;font-weight:700;padding:4px 12px;border-radius:20px;margin-bottom:20px;letter-spacing:0.5px;}</style></head><body><div class="card"><div class="icon">🕷️</div><div class="badge">⭐ PLAN PRO</div><h1>Función exclusiva Pro</h1><p>Esta función está disponible para los usuarios del plan Pro de SilklyBot por solo $5/mes.</p><a href="/plans">⭐ Ver planes Pro</a></div></body></html>`);
}

app.get('/canal/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const url = `${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&approved=eq.true&select=plan&limit=1`;
    const streamer = await ttlCache('canalpag:' + username, 15000, async () => (await (await fetch(url, { headers: sbHeaders })).json())?.[0]);
    if (!streamer) return res.status(404).send('Canal no encontrado');
    if (streamer.plan !== 'pro') return proOnlyPage(res);
    res.sendFile(path.join(__dirname, 'canal.html'));
  } catch (err) {
    res.status(500).send('Error');
  }
});

// API pública del canal
app.get('/api/canal/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const url = `${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&approved=eq.true&select=twitch_username,public_name,commands,social_links,youtube_channel_id,points_config,viewer_points,stream_schedule,primerin_config,pokedle_config,dbdle_config&limit=1`;
    const streamer = await ttlCache('canal:' + username, 15000, async () => (await (await fetch(url, { headers: sbHeaders })).json())?.[0]);
    if (!streamer) return res.status(404).json({ error: 'Canal no encontrado' });
    // Solo devolver comandos públicos (everyone)
    const publicCmds = {};
    Object.entries(streamer.commands || {}).forEach(([trigger, val]) => {
      const perms = typeof val === 'object' ? val.perms : ['everyone'];
      if (perms.includes('everyone')) {
        publicCmds[trigger] = typeof val === 'object' ? val.response : val;
      }
    });
    // Top viewers
    const pointsConfig = streamer.points_config || {};
    let topViewers = [];
    if (pointsConfig.enabled !== false && streamer.viewer_points) {
      topViewers = Object.entries(streamer.viewer_points)
        .map(([username, xp]) => ({ username, xp }))
        .sort((a, b) => b.xp - a.xp)
        .slice(0, 5);
    }

    res.json({
      username: streamer.twitch_username,
      public_name: streamer.public_name || null,
      commands: publicCmds,
      social_links: streamer.social_links || {},
      youtube_channel_id: streamer.youtube_channel_id || null,
      points_config: { name: pointsConfig.name || 'puntos', emoji: pointsConfig.emoji || '🏆', enabled: pointsConfig.enabled !== false, levels: pointsConfig.levels || [] },
      top_viewers: topViewers,
      stream_schedule: streamer.stream_schedule || null,
      primerin_config: streamer.primerin_config || null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// API para verificar si fue aprobado
app.get('/api/check-approval', async (req, res) => {
  if (!req.session.user) return res.json({ approved: false });
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (streamer?.approved) {
      req.session.user.approved = true;
      req.session.user.role = streamer.role;
      return res.json({ approved: true, role: streamer.role });
    }
    res.json({ approved: false });
  } catch(err) { res.json({ approved: false }); }
});

// ── Página de espera para pendientes ──
app.get('/pending', (req, res) => {
  if (!req.session.user) return res.redirect('/');
  if (req.session.user.approved) return res.redirect('/dashboard');
  res.sendFile(path.join(__dirname, 'pending.html'));
});

// ── Panel de admin ──
function requireAdmin(req, res, next) {
  if (!req.session.user) return res.redirect('/');
  if (req.session.user.role !== 'admin') return res.redirect('/dashboard');
  next();
}

// ── Historial de acciones del admin (tabla admin_log; si no existe, simplemente no guarda) ──
async function adminLog(req, action, target, detail) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/admin_log`, {
      method: 'POST',
      headers: { ...sbHeaders, 'Prefer': 'return=minimal' },
      body: JSON.stringify({ admin: req.session?.user?.login || req.session?.user?.username || req.session?.user?.display_name || 'admin', action, target: target || null, detail: detail ? String(detail).slice(0, 300) : null })
    });
  } catch (e) { /* el historial nunca debe romper una acción */ }
}
async function patchStreamerReturning(id, body) {
  for (const k of _ttlCache.keys()) if (k.startsWith('cuenta:')) _ttlCache.delete(k); // que un cambio de rol se note ya // PATCH que devuelve el nombre del streamer afectado (para el historial)
  const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { ...sbHeaders, 'Prefer': 'return=representation' }, body: JSON.stringify(body)
  });
  if (r.ok) notifyBotOf(body);
  const rows = await r.json().catch(() => null);
  return { ok: r.ok, name: Array.isArray(rows) ? rows[0]?.twitch_username : null };
}
// ── Ajustes globales (tabla app_settings: key/value) — hoy solo el anuncio para todos los streamers ──
async function getSetting(key) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?key=eq.${encodeURIComponent(key)}&select=value&limit=1`, { headers: sbHeaders });
    if (!r.ok) return null;
    const d = await r.json();
    return d?.[0]?.value || null;
  } catch (e) { return null; }
}
async function setSetting(key, value) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
    method: 'POST', headers: { ...sbHeaders, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key, value, updated_at: new Date().toISOString() })
  });
  return r.ok;
}

app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// API admin — obtener todos los streamers
// Bots propios que ya autorizaron la app de Muffet (para la insignia de bot) — login en minúsculas → true
async function getBotAuthLogins() {
  return ttlCache('botauth', 30000, async () => {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?key=like.bot_auth:*&select=key,value`, { headers: sbHeaders });
      if (!r.ok) return {};
      const rows = await r.json();
      const out = {};
      for (const row of rows || []) {
        const sc = row?.value?.scopes || [];
        if (sc.includes('user:bot') && sc.includes('user:write:chat')) out[String(row.key).replace(/^bot_auth:/, '').toLowerCase()] = true;
      }
      return out;
    } catch (e) { return {}; }
  });
}
app.get('/api/custom-bot-status', requireAuth, async (req, res) => {
  try {
    const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'custom_bot_username');
    const login = String(st?.custom_bot_username || '').toLowerCase();
    if (!login) return res.json({ configured: false });
    const map = await getBotAuthLogins();
    res.json({ configured: true, login: st.custom_bot_username, authorized: !!map[login] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/streamers', requireAdmin, async (req, res) => {
  try {
    const url = `${SUPABASE_URL}/rest/v1/streamers?select=id,twitch_username,twitch_id,role,approved,plan,plan_expires_at,created_at,ai_enabled,mod_enabled,custom_bot_username,commands,auto_messages,viewer_points,command_stats,bot_status,feature_flags,spotify_token,subathon_config,youtube_enabled:youtube_config->enabled&order=created_at.desc`;
    const result = await fetch(url, { headers: sbHeaders });
    const data = await result.json();
    const botAuth = await getBotAuthLogins();
    if (Array.isArray(data)) data.forEach(r => { // los tokens nunca salen del servidor: solo "está conectado o no"
      r.spotify_connected = !!r.spotify_token; delete r.spotify_token;
      r.subathon_on = !!(r.subathon_config && r.subathon_config.enabled); delete r.subathon_config;
      r.youtube_on = r.youtube_enabled === true; delete r.youtube_enabled;
      r.bot_badge = r.custom_bot_username ? !!botAuth[String(r.custom_bot_username).toLowerCase()] : null; // null = usa el bot principal
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API admin — última novedad, leída directo de dashboard.html (una sola fuente)
let _clCache = { mtime: 0, data: null };
app.get('/api/admin/changelog/latest', requireAdmin, (req, res) => {
  try {
    const file = path.join(__dirname, 'dashboard.html');
    const mtime = fs.statSync(file).mtimeMs;
    if (_clCache.data && _clCache.mtime === mtime) return res.json(_clCache.data);
    const html = fs.readFileSync(file, 'utf8');
    const m = html.match(/const update = (\{[\s\S]*?\n\s*\});\s*return/);
    if (!m) return res.status(404).json({ error: 'No se encontró la novedad en dashboard.html' });
    const u = require('vm').runInNewContext('(' + m[1] + ')', {}, { timeout: 200 });
    const data = { version: String(u.version), date: String(u.date), items: (u.items || []).map(String) };
    _clCache = { mtime, data };
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// API admin — publicar novedades en Discord
app.post('/api/admin/changelog', requireAdmin, async (req, res) => {
  try {
    const webhookUrl = process.env.DISCORD_CHANGELOG_WEBHOOK;
    if (!webhookUrl) return res.status(400).json({ error: 'Webhook no configurado' });
    const { version, date, items } = req.body;
    const fields = items.map(item => ({ name: item, value: '​', inline: false }));
    const payload = {
      embeds: [{
        title: `🕷️ SilklyBot ${version} — Novedades`,
        description: `Nueva actualización disponible — ${date}`,
        color: 9519103,
        fields: items.map(item => ({ name: item, value: '​', inline: false })),
        footer: { text: `SilklyBot • ${date}` }
      }]
    };
    const r = await discordPost(webhookUrl, payload);
    if (r.ok) { adminLog(req, 'publicar novedades', null, version); res.json({ success: true }); }
    else res.status(400).json({ error: r.status === 429 ? 'Discord está frenando los mensajes. Intenta en unos minutos' : 'Discord no aceptó el mensaje (' + r.status + ')' });
  } catch(err) { console.error('Discord changelog:', err.message); res.status(500).json({ error: err.message }); }
});

// API admin — aprobar streamer
app.post('/api/admin/approve/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const r = await patchStreamerReturning(id, { approved: true, role: 'streamer' });
    adminLog(req, 'aprobar', r.name, null);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API admin — revocar acceso
app.post('/api/admin/revoke/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const target = await sbSelect('streamers', { id }, 'twitch_id');
    if (target && String(target.twitch_id) === String(req.session.user.id)) return res.status(400).json({ error: 'No puedes revocarte a ti mismo: perderías el acceso al panel' });
    const r = await patchStreamerReturning(id, { approved: false, role: 'blocked' });
    adminLog(req, 'revocar', r.name, null);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API admin — ELIMINAR una cuenta de streamer (borra fila, ajustes sueltos y archivos; devuelve un respaldo sin secretos)
app.post('/api/admin/delete/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const rows = await fetch(`${SUPABASE_URL}/rest/v1/streamers?id=eq.${encodeURIComponent(id)}&select=*&limit=1`, { headers: sbHeaders }).then(r => r.json()).catch(() => null);
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return res.status(404).json({ error: 'Cuenta no encontrada' });
    if (String(row.twitch_id) === String(req.session.user.id)) return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta' });
    if (row.role === 'admin') return res.status(400).json({ error: 'No se puede eliminar una cuenta admin. Cámbiale el rol primero' });
    const login = String(row.twitch_username || '').toLowerCase();
    const typed = String(req.body?.confirm || '').trim().toLowerCase().replace(/^@/, '');
    if (!login || typed !== login) return res.status(400).json({ error: 'Escribe el nombre del canal exactamente para confirmar' });

    // Respaldo: toda la fila, pero sin tokens ni secretos
    const backup = {};
    for (const [k, v] of Object.entries(row)) backup[k] = /token|secret|refresh|password/i.test(k) ? '[oculto]' : v;

    // 1) Borrar la fila principal (si falla, no se toca nada más)
    const del = await fetch(`${SUPABASE_URL}/rest/v1/streamers?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', headers: { ...sbHeaders, 'Prefer': 'return=minimal' } });
    if (!del.ok) return res.status(500).json({ error: 'No se pudo borrar la cuenta en la base de datos' });

    _ttlCache.delete('cuenta:' + row.twitch_id); // su sesión abierta se cierra ya
    notifyBotOf({ approved: false }); // y el bot sale de su chat
    // 2) Ajustes sueltos y archivos: mejor esfuerzo (nunca rompen la respuesta)
    for (const t of ['missions_config', 'viewer_missions']) await fetch(`${SUPABASE_URL}/rest/v1/${t}?channel=eq.${encodeURIComponent(login)}`, { method: 'DELETE', headers: { ...sbHeaders, 'Prefer': 'return=minimal' } }).catch(() => {});
    try { await fetch(`${SUPABASE_URL}/rest/v1/stream_summaries?channel=eq.${encodeURIComponent(login)}`, { method: 'DELETE', headers: { ...sbHeaders, 'Prefer': 'return=minimal' } }); } catch (e) {}
    await discord.soltarTikTok(String(row.twitch_id)).catch(e => console.error('[eliminar cuenta] TikTok', e.message)); // antes de borrar su fila de discord_guilds
    // Propinas, notas de voz y sesiones de los paneles (la política de privacidad promete borrarlas)
    for (const q of [`tips?streamer=eq.${encodeURIComponent(login)}`, `voice_notes?streamer=eq.${encodeURIComponent(login)}`, `dock_sessions?twitch_id=eq.${encodeURIComponent(row.twitch_id)}`, `discord_guilds?twitch_id=eq.${encodeURIComponent(row.twitch_id)}`, `discord_links?twitch_user_id=eq.${encodeURIComponent(row.twitch_id)}`, `discord_role_grants?twitch_id=eq.${encodeURIComponent(row.twitch_id)}`, `discord_sent?twitch_id=eq.${encodeURIComponent(row.twitch_id)}`]) {
      await fetch(`${SUPABASE_URL}/rest/v1/${q}`, { method: 'DELETE', headers: { ...sbHeaders, 'Prefer': 'return=minimal' } })
        .then(r => { if (!r.ok) console.error('[eliminar cuenta]', q.split('?')[0], r.status); }).catch(e => console.error('[eliminar cuenta]', e.message));
    }
    for (const [h, c] of dockSessCache) if (String(c.s?.twitch_id) === String(row.twitch_id)) dockSessCache.delete(h);
    const keys = ['channel_bot:' + login];
    if (row.custom_bot_username) keys.push('bot_auth:' + String(row.custom_bot_username).toLowerCase());
    for (const key of keys) {
      try { await fetch(`${SUPABASE_URL}/rest/v1/app_settings?key=eq.${encodeURIComponent(key)}`, { method: 'DELETE', headers: { ...sbHeaders, 'Prefer': 'return=minimal' } }); } catch (e) {}
    }
    _ttlCache.delete('botauth');
    let files = 0;
    try {
      for (const dir of [login, login + '/voz']) {
        for (let vuelta = 0; vuelta < 20; vuelta++) { // de 1000 en 1000, por si hay muchos
          const lr = await fetch(`${SUPABASE_URL}/storage/v1/object/list/alerts`, { method: 'POST', headers: sbHeaders, body: JSON.stringify({ prefix: dir, limit: 1000 }) });
          const list = lr.ok ? await lr.json() : [];
          const paths = (Array.isArray(list) ? list : []).filter(o => o?.name && o.id !== null).map(o => `${dir}/${o.name}`); // id null = subcarpeta
          if (!paths.length) break;
          const dr = await fetch(`${SUPABASE_URL}/storage/v1/object/alerts`, { method: 'DELETE', headers: sbHeaders, body: JSON.stringify({ prefixes: paths }) });
          if (!dr.ok) break;
          files += paths.length;
          if (paths.length < 1000) break;
        }
      }
    } catch (e) {}

    adminLog(req, 'eliminar cuenta', row.twitch_username, files ? `${files} archivos borrados` : null);
    res.json({ success: true, name: row.twitch_username, files, backup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API admin — cambiar rol
app.post('/api/admin/role/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;
    if (!['admin','streamer','pending','blocked'].includes(role)) return res.status(400).json({ error: 'Rol inválido' });
    const r = await patchStreamerReturning(id, { role, approved: role !== 'pending' && role !== 'blocked' });
    adminLog(req, 'cambiar rol', r.name, role);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════
//  RUTAS PROTEGIDAS
// ══════════════════════════════════════════
// Idiomas (español / inglés): diccionario + traductor que usan todas las páginas
const misionesBase = require('./misiones-base'), clipsBase = require('./clips-base');
const pack = require('./pack')(__dirname); // dashboard e idiomas separados y comprimidos
app.get('/i18n.js', pack.i18n);
app.get('/assets/:file', pack.asset);
app.get('/plans', (req, res) => res.sendFile(path.join(__dirname, 'plans.html')));
app.get('/guia', (req, res) => res.sendFile(path.join(__dirname, 'guia.html'))); // guía rápida para streamers nuevos (pública)
app.get('/privacidad', (req, res) => res.sendFile(path.join(__dirname, 'privacidad.html')));
app.get('/terminos', (req, res) => res.sendFile(path.join(__dirname, 'terminos.html')));
app.get(['/privacy', '/terms'], (req, res) => res.redirect(301, req.path === '/privacy' ? '/privacidad' : '/terminos'));
// Para los buscadores: qué pueden mirar y qué páginas hay
app.get('/robots.txt', (req, res) => res.type('text/plain').send(`User-agent: *
Disallow: /api/
Disallow: /auth/
Disallow: /admin
Disallow: /dashboard
Disallow: /overlay/
Disallow: /dock
Disallow: /panel/

Sitemap: https://silklybot.com/sitemap.xml
`));
app.get('/sitemap.xml', (req, res) => res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  + ['/', '/plans', '/guia', '/privacidad', '/terminos'].map(u => `<url><loc>https://silklybot.com${u}</loc></url>`).join('\n') + '\n</urlset>\n'));
app.get('/dashboard', requireAuth, pack.dashboard);

// API admin — activar plan pro
app.post('/api/admin/plan/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { plan, expires_at } = req.body;
    if (!['free','pro'].includes(plan)) return res.status(400).json({ error: 'Plan inválido' });
    const update = { plan };
    if (plan === 'pro' && expires_at) update.plan_expires_at = expires_at;
    if (plan === 'free') { update.plan_expires_at = null; update.lemon_subscription_id = null; }
    const r = await patchStreamerReturning(id, update);
    if (r?.name) _ttlCache.delete('plan:' + String(r.name).toLowerCase());
    adminLog(req, plan === 'pro' ? 'activar Pro' : 'bajar a Free', r.name, plan === 'pro' && expires_at ? `hasta ${String(expires_at).slice(0, 10)}` : null);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API admin — interruptores de funciones por canal (feature_flags)
const FLAG_THEMES = ['wolf', 'oso', 'ciudad']; // estilos exclusivos que se pueden dar a un canal
app.post('/api/admin/flags/:id', requireAdmin, async (req, res) => {
  try {
    const f = req.body?.flags;
    if (!f || typeof f !== 'object') return res.status(400).json({ error: 'Inválido' });
    const prevFlags = (await sbSelect('streamers', { id: req.params.id }, 'feature_flags').catch(() => null))?.feature_flags || {};
    const flags = {
      ...prevFlags, // prueba, invitaciones, vitrina… no se tocan desde aquí
      dbdle: f.dbdle !== false,
      themes: Array.isArray(f.themes) ? f.themes.filter(t => FLAG_THEMES.includes(t)) : []
    };
    const r = await patchStreamerReturning(req.params.id, { feature_flags: flags });
    if (!r.ok) return res.status(400).json({ error: 'No se pudo guardar (¿falta la columna feature_flags? corre admin_mejoras.sql)' });
    adminLog(req, 'funciones del canal', r.name, `dbdle ${flags.dbdle ? 'sí' : 'no'} · estilos: ${flags.themes.join(',') || 'ninguno'}`);
    res.json({ success: true, flags });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// API admin — historial de acciones
// ¿Están puestas las claves? Solo dice si faltan, nunca su valor
app.get('/api/admin/claves', requireAdmin, async (req, res) => {
  const missing = ['BOT_SECRET', 'SESSION_SECRET'].filter(k => !process.env[k]);
  const ask = async (secret) => { try { return (await fetch(`${BOT_BASE}/missions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6000), body: JSON.stringify({ secret, channel: '-' }) })).status; } catch (e) { return 0; } };
  const [pub, mine] = await Promise.all([ask('muffetbot-internal-2026'), ask(BOT_SECRET)]);
  res.set('Cache-Control', 'no-store');
  res.json({ missing, eventsub: { old: oldSubs ? oldSubs.size : null, failed: oldSubsFailed }, bot: !mine ? 'sin-respuesta' : pub === 200 ? 'publica' : mine === 200 ? 'bien' : 'distinta', limites: !IS_PROD || !!req.headers['cf-connecting-ip'], frenos: [...frenos.values()].filter(t => Date.now() - t < 864e5).length });
});
// Prueba de los avisos de fallas: uno desde la página y otro desde el bot
app.post('/api/admin/avisos/probar', requireAdmin, async (req, res) => {
  if (!avisos.on) return res.status(400).json({ error: 'Falta DISCORD_ALERT_WEBHOOK en Render' });
  botEvent('aviso.prueba', {});
  const ok = await avisos.probar();
  res.status(ok ? 200 : 502).json(ok ? { success: true } : { error: 'Discord no aceptó el mensaje: revisa el link del webhook' });
});
// El bot manda por aquí sus avisos si no tiene su propio webhook
app.post('/api/internal/aviso', async (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  if (!ALERTAS || !d.embed?.title) return res.json({ ok: false });
  const e = d.embed, r = await discordPost(ALERTAS,
    { username: 'SilklyBot · Avisos', allowed_mentions: { parse: [] }, embeds: [{ title: String(e.title).slice(0, 250), description: String(e.description || '').slice(0, 600) || undefined, color: Number(e.color) || undefined, footer: { text: 'Bot de Twitch' }, timestamp: new Date().toISOString() }] });
  res.json({ ok: r.ok });
});
app.get('/api/admin/log', requireAdmin, async (req, res) => {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/admin_log?select=ts,admin,action,target,detail&order=ts.desc&limit=100`, { headers: sbHeaders });
    if (!r.ok) return res.json({ missing: true, rows: [] });
    res.json({ rows: await r.json() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Anuncio para todos los streamers (se muestra en su dashboard)
app.get('/api/admin/announcement', requireAdmin, async (req, res) => {
  res.json(await getSetting('announcement') || {});
});
app.post('/api/admin/announcement', requireAdmin, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim().slice(0, 300);
    const value = text ? { id: Date.now(), text, ts: new Date().toISOString() } : { id: 0, text: '' };
    if (!(await setSetting('announcement', value))) return res.status(400).json({ error: 'No se pudo guardar (¿falta la tabla app_settings? corre admin_mejoras.sql)' });
    _ttlCache.delete('announcement');
    adminLog(req, text ? 'publicar anuncio' : 'quitar anuncio', null, text);
    res.json({ success: true, announcement: value });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/announcement', requireAuth, async (req, res) => {
  const a = await ttlCache('announcement', 60000, () => getSetting('announcement'));
  res.json(a && a.text ? a : {});
});

app.get('/api/streamer', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer) return res.status(404).json({ error: 'Streamer no encontrado' });
    // Ninguna llave sale al navegador: solo si está puesta o no
    for (const k of Object.keys(streamer)) if (/token|refresh|secret|password/i.test(k)) streamer[k] = !!streamer[k];
    res.json({ streamer, user: { ...req.session.user, role: streamer.role } });
  } catch (err) {
    console.error('GET /api/streamer:', err.message);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

// ── Exportar/Importar configuración (sin tokens ni datos sensibles) ──
const EXPORTABLE_FIELDS = [
  'shoutout_config', 'spotify_config', 'youtube_config', 'primerin_config', 'emojigame_config', 'media_alerts',
  'points_config', 'raffle_settings', 'mod_config', 'personality_prompt',
  'on_message', 'off_message', 'auto_messages', 'auto_message_interval',
  'on_off_ai', 'system_commands', 'welcome_config', 'alert_box'
];

app.get('/api/config/export', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer) return res.status(404).json({ error: 'Streamer no encontrado' });

    const exportData = { _muffetbot_export: true, _version: 1, _exported_at: new Date().toISOString() };
    EXPORTABLE_FIELDS.forEach(field => { if (streamer[field] !== undefined) exportData[field] = streamer[field]; });

    // Limpiar cosas específicas del canal que no deben copiarse a otro streamer
    if (exportData.shoutout_config) {
      exportData.shoutout_config = { ...exportData.shoutout_config };
      delete exportData.shoutout_config.reward_id;
      delete exportData.shoutout_config.reward_name;
    }
    if (exportData.youtube_config) {
      exportData.youtube_config = { ...exportData.youtube_config };
      delete exportData.youtube_config.queue;
      delete exportData.youtube_config.history;
      delete exportData.youtube_config.song_limits;
      delete exportData.youtube_config.player_command;
      delete exportData.youtube_config.player_command_ts;
    }
    if (exportData.primerin_config) {
      exportData.primerin_config = { ...exportData.primerin_config };
      delete exportData.primerin_config.ranking;
      delete exportData.primerin_config.used_today;
      delete exportData.primerin_config.reward_id;
      delete exportData.primerin_config.reward_name;
    }
    if (exportData.raffle_settings) {
      exportData.raffle_settings = { ...exportData.raffle_settings };
      delete exportData.raffle_settings.reward_id;
    }
    if (exportData.points_config) {
      exportData.points_config = { ...exportData.points_config }; // ranking vive aparte en viewer_points, no se exporta
    }

    res.json(exportData);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/config/import', requireAuth, async (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || incoming._muffetbot_export !== true) {
      return res.status(400).json({ error: 'Archivo inválido — no es una configuración de SilklyBot' });
    }
    const updates = {};
    EXPORTABLE_FIELDS.forEach(field => { if (incoming[field] !== undefined) updates[field] = incoming[field]; });
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No hay configuración para importar' });

    await sbUpdate('streamers', updates, { twitch_id: req.session.user.id });
    res.json({ success: true, imported: Object.keys(updates) });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/on-off-ai', requireAuth, async (req, res) => {
  try {
    const { on_off_ai } = req.body;
    if (typeof on_off_ai !== 'boolean') return res.status(400).json({ error: 'Valor inválido' });
    await sbUpdate('streamers', { on_off_ai }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/on-off-messages', requireAuth, async (req, res) => {
  try {
    const { on_message, off_message } = req.body;
    await sbUpdate('streamers', { on_message: on_message || null, off_message: off_message || null }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/prompt', requireAuth, async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!isValidString(prompt, 3000)) return res.status(400).json({ error: 'Prompt inválido' });
    await sbUpdate('streamers', { bot_prompt: prompt }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/prompt:', err.message);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

app.post('/api/commands', requireAuth, async (req, res) => {
  try {
    const { commands } = req.body;
    if (!isValidObject(commands)) return res.status(400).json({ error: 'Comandos inválidos' });
    // Si bajó de Pro con más comandos de los que permite el gratis, puede seguir editándolos, pero no agregar más
    const cur = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'plan,commands');
    const cmdMax = limitsFor(cur?.plan).commands, nNew = Object.keys(commands).length;
    if (nNew > cmdMax && nNew > Object.keys(cur?.commands || {}).length) return res.status(400).json({ error: cmdMax < PLAN_LIMITS.pro.commands ? `El plan gratis permite hasta ${cmdMax} comandos — con Pro tienes hasta ${PLAN_LIMITS.pro.commands}` : `Máximo ${cmdMax} comandos` });
    // Palabras sueltas (sin "!"): solo letras, números, emojis y espacios — así no rompen la página ni chocan con nada
    const PLAIN_TRIGGER = /^[\p{L}\p{N}\p{Extended_Pictographic} _-]{1,30}$/u;
    for (const [key, val] of Object.entries(commands)) {
      if (key.startsWith('!') && !/^![^\s<>"'`\\]{1,40}$/.test(key)) {
        return res.status(400).json({ error: `"${String(key).slice(0, 30)}" no es válido: sin espacios ni comillas ni < > (máx. 40)` });
      }
      if (!key.startsWith('!') && (key !== key.toLowerCase() || !PLAIN_TRIGGER.test(key))) {
        return res.status(400).json({ error: `"${String(key).slice(0, 30)}" no es válido: sin ! solo se permiten letras, números y emojis (máx. 30)` });
      }
      if (val && typeof val === 'object') {
        if (val.cooldown !== undefined && val.cooldown !== null && val.cooldown !== '') {
          const c = Number(val.cooldown);
          if (!Number.isFinite(c) || c < 0 || c > 3600) return res.status(400).json({ error: 'La espera debe estar entre 0 y 3600 segundos' });
          val.cooldown = Math.round(c);
        } else delete val.cooldown;
      }
    }
    await sbUpdate('streamers', { commands }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/commands:', err.message);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

// ══════════════════════════════════════════
//  IMPORTAR comandos y mensajes automáticos desde otros bots (Nightbot, StreamElements, texto)
//  La traducción de variables vive en importer.js; aquí solo se lee, se previsualiza y se guarda ya validado.
// ══════════════════════════════════════════
let importer = null;
try { importer = require('./importer'); } catch (e) { console.error('[import] importer.js no se pudo cargar:', e.message); }
const IMPORT_MAX_CHARS = 200000;
const MAX_COMMANDS = 50, MAX_AUTOMSGS = 20;

function normalizeAutoMsgs(list) {
  return (Array.isArray(list) ? list : []).map(msg => {
    if (typeof msg === 'string') return { text: msg, type: 'fixed', interval: 20 };
    return { text: msg?.text || '', type: msg?.type || 'fixed', interval: Math.max(parseInt(msg?.interval) || 20, 5) };
  }).filter(m => m.text);
}

// ── Importar directo desde Nightbot (OAuth, solo lectura) ──
// El token se usa una sola vez para leer comandos y timers y se revoca enseguida; no se guarda.
const NIGHTBOT_CLIENT_ID = process.env.NIGHTBOT_CLIENT_ID;
const NIGHTBOT_CLIENT_SECRET = process.env.NIGHTBOT_CLIENT_SECRET;
const nightbotData = new Map(); // twitch_id -> { ts, commands, timers }
const NIGHTBOT_TTL = 15 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [k, v] of nightbotData) if (now - v.ts > NIGHTBOT_TTL) nightbotData.delete(k); for (const [k, v] of seData) if (now - v.ts > NIGHTBOT_TTL) seData.delete(k); }, 5 * 60 * 1000).unref?.();

app.get('/auth/nightbot', requireAuth, (req, res) => {
  if (!NIGHTBOT_CLIENT_ID || !NIGHTBOT_CLIENT_SECRET) return res.redirect('/dashboard?nightbot=nocreds');
  const state = require('crypto').randomBytes(16).toString('hex');
  req.session.nbState = state;
  const url = 'https://api.nightbot.tv/oauth2/authorize?response_type=code'
    + '&client_id=' + encodeURIComponent(NIGHTBOT_CLIENT_ID)
    + '&redirect_uri=' + encodeURIComponent(BASE_URL + '/auth/nightbot/callback')
    + '&scope=' + encodeURIComponent('commands timers')
    + '&state=' + state;
  req.session.save(() => res.redirect(url));
});

app.get('/auth/nightbot/callback', requireAuth, async (req, res) => {
  const { code, state, error } = req.query;
  const expected = req.session.nbState;
  req.session.nbState = null;
  if (error || !code || !expected || state !== expected) return res.redirect('/dashboard?nightbot=error');
  let accessToken = null;
  try {
    const tokenRes = await fetch('https://api.nightbot.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: NIGHTBOT_CLIENT_ID, client_secret: NIGHTBOT_CLIENT_SECRET, code: String(code),
        grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/nightbot/callback'
      }).toString()
    });
    const tok = await tokenRes.json();
    accessToken = tok.access_token;
    if (!accessToken) return res.redirect('/dashboard?nightbot=error');
    const headers = { Authorization: 'Bearer ' + accessToken };
    const [cr, tr] = await Promise.all([
      fetch('https://api.nightbot.tv/1/commands', { headers }),
      fetch('https://api.nightbot.tv/1/timers', { headers })
    ]);
    const commands = cr.ok ? JSON.stringify(await cr.json()) : '';
    const timers = tr.ok ? JSON.stringify(await tr.json()) : '';
    if (!commands && !timers) return res.redirect('/dashboard?nightbot=error');
    nightbotData.set(String(req.session.user.id), { ts: Date.now(), commands, timers });
    res.redirect('/dashboard?nightbot=ok');
  } catch (err) {
    console.error('Nightbot callback:', err.message);
    res.redirect('/dashboard?nightbot=error');
  } finally {
    if (accessToken) {
      fetch('https://api.nightbot.tv/oauth2/token/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: accessToken }).toString()
      }).catch(() => {});
    }
  }
});

app.get('/api/import/nightbot/data', requireAuth, (req, res) => {
  const d = nightbotData.get(String(req.session.user.id));
  if (!d || Date.now() - d.ts > NIGHTBOT_TTL) { nightbotData.delete(String(req.session.user.id)); return res.status(404).json({ error: 'sin_datos' }); }
  const kind = req.query.kind === 'timers' ? 'timers' : 'commands';
  const text = d[kind];
  if (!text) return res.status(404).json({ error: 'sin_datos' });
  res.json({ text });
});

// ── Importar directo desde StreamElements (OAuth, solo lectura) ──
const SE_CLIENT_ID = process.env.SE_CLIENT_ID;
const SE_CLIENT_SECRET = process.env.SE_CLIENT_SECRET;
const SE_SCOPES = process.env.SE_SCOPES || 'bot:read';
const seData = new Map(); // twitch_id -> { ts, commands, timers }

app.get('/auth/streamelements', requireAuth, (req, res) => {
  if (!SE_CLIENT_ID || !SE_CLIENT_SECRET) return res.redirect('/dashboard?streamelements=nocreds');
  const state = require('crypto').randomBytes(16).toString('hex');
  req.session.seState = state;
  const url = 'https://api.streamelements.com/oauth2/authorize?response_type=code'
    + '&client_id=' + encodeURIComponent(SE_CLIENT_ID)
    + '&redirect_uri=' + encodeURIComponent(BASE_URL + '/auth/streamelements/callback')
    + '&scope=' + encodeURIComponent(SE_SCOPES)
    + '&state=' + state;
  req.session.save(() => res.redirect(url));
});

app.get('/auth/streamelements/callback', requireAuth, async (req, res) => {
  const { code, state, error } = req.query;
  const expected = req.session.seState;
  req.session.seState = null;
  if (error || !code || !expected || state !== expected) return res.redirect('/dashboard?streamelements=error');
  let accessToken = null;
  try {
    const tokenRes = await fetch('https://api.streamelements.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: SE_CLIENT_ID, client_secret: SE_CLIENT_SECRET, code: String(code),
        grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/streamelements/callback'
      }).toString()
    });
    const tok = await tokenRes.json();
    accessToken = tok.access_token;
    if (!accessToken) { console.error('SE token sin access_token'); return res.redirect('/dashboard?streamelements=error'); }
    const headers = { Authorization: 'oAuth ' + accessToken };
    const vr = await fetch('https://api.streamelements.com/oauth2/validate', { headers });
    const v = await vr.json().catch(() => ({}));
    const channelId = String(v.channel_id || '').replace(/[^a-zA-Z0-9]/g, '');
    if (!channelId) { console.error('SE validate sin channel_id'); return res.redirect('/dashboard?streamelements=error'); }
    const base = 'https://api.streamelements.com/kappa/v2/bot/';
    const [cr, tr] = await Promise.all([
      fetch(base + 'commands/' + channelId, { headers }),
      fetch(base + 'timers/' + channelId, { headers })
    ]);
    if (!cr.ok) console.error('SE commands status', cr.status);
    if (!tr.ok) console.error('SE timers status', tr.status);
    const commands = cr.ok ? JSON.stringify(await cr.json()) : '';
    const timers = tr.ok ? JSON.stringify(await tr.json()) : '';
    if (!commands && !timers) return res.redirect('/dashboard?streamelements=error');
    seData.set(String(req.session.user.id), { ts: Date.now(), commands, timers });
    res.redirect('/dashboard?streamelements=ok');
  } catch (err) {
    console.error('StreamElements callback:', err.message);
    res.redirect('/dashboard?streamelements=error');
  } finally {
    if (accessToken) {
      fetch('https://api.streamelements.com/oauth2/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: SE_CLIENT_ID, client_secret: SE_CLIENT_SECRET, token: accessToken }).toString()
      }).catch(() => {});
    }
  }
});

// Con token personal (JWT): se usa una sola vez y NO se guarda ni se escribe en logs
app.post('/api/import/streamelements/token', requireAuth, async (req, res) => {
  try {
    const jwt = String(req.body?.token || '').trim();
    if (!/^[A-Za-z0-9._-]{20,4000}$/.test(jwt)) return res.status(400).json({ error: 'Ese token no parece válido' });
    const headers = { Authorization: 'Bearer ' + jwt, Accept: 'application/json' };
    const me = await fetch('https://api.streamelements.com/kappa/v2/channels/me', { headers });
    if (me.status === 401 || me.status === 403) return res.status(400).json({ error: 'StreamElements no aceptó el token. Cópialo de nuevo, completo' });
    if (!me.ok) return res.status(502).json({ error: 'StreamElements no respondió. Intenta de nuevo' });
    const channelId = String((await me.json().catch(() => ({})))._id || '').replace(/[^a-zA-Z0-9]/g, '');
    if (!channelId) return res.status(502).json({ error: 'No pude leer tu canal de StreamElements' });
    const base = 'https://api.streamelements.com/kappa/v2/bot/';
    const [cr, tr] = await Promise.all([
      fetch(base + 'commands/' + channelId, { headers }),
      fetch(base + 'timers/' + channelId, { headers })
    ]);
    if (!cr.ok) console.error('SE(token) commands status', cr.status);
    if (!tr.ok) console.error('SE(token) timers status', tr.status);
    const commands = cr.ok ? JSON.stringify(await cr.json()) : '';
    const timers = tr.ok ? JSON.stringify(await tr.json()) : '';
    if (!commands && !timers) return res.status(502).json({ error: 'No pude leer tus comandos ni timers' });
    seData.set(String(req.session.user.id), { ts: Date.now(), commands, timers });
    res.json({ ok: true });
  } catch (err) {
    console.error('SE token import:', err.message);
    res.status(500).json({ error: 'No se pudo conectar con StreamElements' });
  }
});

app.get('/api/import/streamelements/data', requireAuth, (req, res) => {
  const k = String(req.session.user.id);
  const d = seData.get(k);
  if (!d || Date.now() - d.ts > NIGHTBOT_TTL) { seData.delete(k); return res.status(404).json({ error: 'sin_datos' }); }
  const text = d[req.query.kind === 'timers' ? 'timers' : 'commands'];
  if (!text) return res.status(404).json({ error: 'sin_datos' });
  res.json({ text });
});

// Qué se puede traer con un clic, y si ya se cerró la tarjeta de bienvenida "¿De dónde vienes?" (feature_flags.imp)
app.get('/api/import/estado', requireAuth, (req, res) => res.json({ nightbot: !!(NIGHTBOT_CLIENT_ID && NIGHTBOT_CLIENT_SECRET) }));
app.post('/api/import/visto', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags');
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    await sbUpdate('streamers', { feature_flags: { ...(s.feature_flags || {}), imp: req.body?.hecho === true ? 'si' : 'no' } }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/import/preview', requireAuth, async (req, res) => {
  try {
    if (!importer) return res.status(503).json({ error: 'El importador no está disponible (falta subir importer.js al servidor)' });
    const { text, kind } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'Pega primero tu lista' });
    if (text.length > IMPORT_MAX_CHARS) return res.status(400).json({ error: 'El texto es demasiado grande (máx. 200 mil caracteres)' });
    const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'commands,auto_messages');
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada' });
    if (kind === 'timers') {
      const r = importer.parseTimers(text);
      const items = r.items.slice(0, 100).map(it => ({ ...it, selected: (it.status === 'ok' || it.status === 'revisar') && !it.disabledSrc }));
      return res.json({ items, errors: r.errors, truncated: r.items.length > 100, meta: { current: normalizeAutoMsgs(st.auto_messages).length, limit: MAX_AUTOMSGS } });
    }
    const r = importer.parseCommands(text);
    const items = importer.annotateConflicts(r.items.slice(0, 300), st.commands || {});
    res.json({ items, errors: r.errors, truncated: r.items.length > 300, meta: { current: Object.keys(st.commands || {}).length, limit: MAX_COMMANDS } });
  } catch (err) {
    console.error('POST /api/import/preview:', err.message);
    res.status(500).json({ error: 'No se pudo analizar la lista' });
  }
});

app.post('/api/import/apply', requireAuth, async (req, res) => {
  try {
    if (!importer) return res.status(503).json({ error: 'El importador no está disponible (falta subir importer.js al servidor)' });
    const { kind, items } = req.body || {};
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'No hay nada seleccionado' });
    if (items.length > 100) return res.status(400).json({ error: 'Importa como máximo 100 a la vez' });
    const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'commands,auto_messages');
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada' });

    if (kind === 'timers') {
      const current = normalizeAutoMsgs(st.auto_messages);
      const seen = new Set(current.map(m => m.text.toLowerCase()));
      const additions = [], errors = [];
      for (const it of items) {
        const v = importer.sanitizeTimer(it);
        if (!v.ok) { errors.push(v.error); continue; }
        if (seen.has(v.value.text.toLowerCase())) continue; // ya lo tienes
        seen.add(v.value.text.toLowerCase());
        additions.push(v.value);
      }
      if (errors.length) return res.status(400).json({ error: errors[0] + (errors.length > 1 ? ` (y ${errors.length - 1} más)` : ''), errors });
      const merged = current.concat(additions);
      if (merged.length > MAX_AUTOMSGS) return res.status(400).json({ error: `Máximo ${MAX_AUTOMSGS} mensajes automáticos: tienes ${current.length} y quieres añadir ${additions.length}` });
      await sbUpdate('streamers', { auto_messages: merged }, { twitch_id: req.session.user.id });
      return res.json({ success: true, imported: additions.length, skipped: items.length - additions.length, auto_messages: merged });
    }

    const cmds = { ...(st.commands || {}) };
    let imported = 0, replaced = 0, skipped = 0;
    const errors = [];
    for (const it of items) {
      const v = importer.sanitizeCommand(it);
      if (!v.ok) { errors.push(v.error); continue; }
      if (cmds[v.name] !== undefined && !it.replace) { skipped++; continue; }
      if (cmds[v.name] !== undefined) replaced++; else imported++;
      cmds[v.name] = v.value;
    }
    if (errors.length) return res.status(400).json({ error: errors[0] + (errors.length > 1 ? ` (y ${errors.length - 1} más)` : ''), errors });
    if (Object.keys(cmds).length > MAX_COMMANDS) return res.status(400).json({ error: `Máximo ${MAX_COMMANDS} comandos: tienes ${Object.keys(st.commands || {}).length} y al importar tendrías ${Object.keys(cmds).length}. Desmarca algunos.` });
    await sbUpdate('streamers', { commands: cmds }, { twitch_id: req.session.user.id });
    res.json({ success: true, imported, replaced, skipped, total: Object.keys(cmds).length, commands: cmds });
  } catch (err) {
    console.error('POST /api/import/apply:', err.message);
    res.status(500).json({ error: 'No se pudo importar' });
  }
});

app.post('/api/auto-messages', requireAuth, async (req, res) => {
  try {
    const { auto_messages } = req.body;
    if (!isValidArray(auto_messages)) return res.status(400).json({ error: 'Mensajes inválidos' });
    if (auto_messages.length > 20) return res.status(400).json({ error: 'Máximo 20 mensajes' });
    // Migrar formato antiguo (string) a nuevo (objeto)
    const normalized = auto_messages.map(msg => {
      if (typeof msg === 'string') return { text: msg, type: 'fixed', interval: 20 };
      return { text: msg.text || '', type: msg.type || 'fixed', interval: Math.max(parseInt(msg.interval) || 20, 5) };
    }).filter(m => m.text);
    await sbUpdate('streamers', { auto_messages: normalized }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/auto-messages:', err.message);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

// API — guardar bot personalizado (solo Pro)
app.post('/api/custom-bot', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer || (streamer.plan !== 'pro' && streamer.plan !== 'admin')) {
      return res.status(403).json({ error: 'Solo disponible en Plan Pro' });
    }
    const { custom_bot_username, custom_bot_token } = req.body;
    if (!custom_bot_username || !custom_bot_token) return res.status(400).json({ error: 'Faltan datos' });
    if (!/^[a-z0-9_]{2,25}$/i.test(String(custom_bot_username))) return res.status(400).json({ error: 'El nombre del bot no es válido' });
    if (!String(custom_bot_token).startsWith('oauth:')) return res.status(400).json({ error: 'Token inválido' });
    let up = await sbUpdate('streamers', { custom_bot_username, custom_bot_token, custom_bot_refresh: null, custom_bot_expires_at: null }, { twitch_id: req.session.user.id });
    if (up && (up.code || up.message)) up = await sbUpdate('streamers', { custom_bot_username, custom_bot_token }, { twitch_id: req.session.user.id }); // por si aún no se corrió conectar_bot.sql
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API — eliminar bot personalizado
app.delete('/api/custom-bot', requireAuth, async (req, res) => {
  try {
    const up = await sbUpdate('streamers', { custom_bot_username: null, custom_bot_token: null, custom_bot_refresh: null, custom_bot_expires_at: null }, { twitch_id: req.session.user.id });
    if (up && (up.code || up.message)) await sbUpdate('streamers', { custom_bot_username: null, custom_bot_token: null }, { twitch_id: req.session.user.id }); // por si aún no se corrió conectar_bot.sql
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API Stream Manager ──
// ── EventSub de Twitch ──

// Avisos registrados con la clave vieja (estaba en el código): solo valen si su id es uno de los que Twitch dice que tenemos,
// y ese id no lo conoce nadie más. Se van renovando y borrando solos.
const OLD_EVENTSUB_SECRET = 'muffetbot-secret-2026';
let oldSubs = null, oldSubsFailed = 0, oldSubsReady = null; // ids · los que Twitch no dejó renovar · primera lectura
function verifyTwitchSignature(req, secret = EVENTSUB_SECRET) {
  const msgId = req.headers['twitch-eventsub-message-id'];
  const timestamp = req.headers['twitch-eventsub-message-timestamp'];
  const signature = req.headers['twitch-eventsub-message-signature'];
  if (!msgId || !timestamp || !signature) return false;
  const hmac = 'sha256=' + crypto.createHmac('sha256', secret)
    .update(msgId + timestamp + req.body)
    .digest('hex');
  if (!sameText(hmac, signature)) return false;
  return !(Math.abs(Date.now() - Date.parse(timestamp)) > 10 * 60 * 1000); // un aviso viejo no se acepta aunque la firma sea buena
}

app.post('/webhook/twitch', async (req, res) => {
  if (!verifyTwitchSignature(req, OLD_EVENTSUB_SECRET)) return res.status(403).send('Forbidden');
  if (!oldSubs && oldSubsReady) await Promise.race([oldSubsReady, new Promise(r => setTimeout(r, 5000))]);
  if (!oldSubs) return res.status(503).end(); // todavía no se sabe cuáles son nuestros: Twitch lo vuelve a mandar
  let id; try { id = JSON.parse(req.body.toString()).subscription?.id; } catch (e) {}
  if (!oldSubs.has(id)) return res.status(403).send('Forbidden');
  onTwitchNotice(req, res);
});
app.post(EVENTSUB_PATH, (req, res) => verifyTwitchSignature(req) ? onTwitchNotice(req, res) : res.status(403).send('Forbidden'));
const recentNotices = new Map();
function onTwitchNotice(req, res) {
  const body = JSON.parse(req.body.toString());
  const type = req.headers['twitch-eventsub-message-type'];
  if (type === 'webhook_callback_verification') return res.status(200).send(body.challenge);
  if (type === 'revocation') {
    const s = body.subscription || {}, who = s.condition?.broadcaster_user_id || '?';
    console.warn(`[eventsub] Twitch apagó ${s.type} de ${who}: ${s.status}`);
    // 'user_removed' / 'authorization_revoked' son decisión del streamer (se fue o quitó el permiso): se avisa igual, una vez por canal
    if (s.type !== 'user.authorization.revoke') avisos.fallo(`eventsub:${who}:${s.status}`, 'Twitch dejó de avisar cosas de un canal', `Canal con ID ${who} · ${s.type} · motivo: ${s.status}. Se arregla cuando el streamer vuelve a entrar al dashboard y toca Activar en Alertas.`);
    return res.status(204).send();
  }
  if (type === 'notification') {
    const eventType = body.subscription?.type;
    const event = body.event;
    // Twitch puede reenviar el mismo aviso: solo se atiende una vez
    if (seenRecently(recentWebhookIds, String(req.headers['twitch-eventsub-message-id']), 15 * 60 * 1000)) return res.status(204).send();
    // Mientras se renueva un canal hay dos permisos a la vez y Twitch avisa por los dos: cuenta una vez
    const same = event?.id || (event?.followed_at && `${event.user_id}:${event.followed_at}`);
    if (same && seenRecently(recentNotices, `${eventType}:${event.broadcaster_user_id}:${same}`, 15 * 60 * 1000)) return res.status(204).send();

    // Alerta en pantalla de follow (sin repetir: Twitch puede reenviar el mismo aviso, y hay quien sigue/deja de seguir para spamear)
    if (eventType === 'channel.follow' && event?.broadcaster_user_login && event?.user_login
        && !seenRecently(recentFollowAlerts, `${event.broadcaster_user_login}:${event.user_login}`.toLowerCase(), 12 * 3600000)) {
      recordRecent(event.broadcaster_user_login, { event: 'follow', user: event.user_name || event.user_login });
      sendBoxAlert(event.broadcaster_user_login, { event: 'follow', user: event.user_name || event.user_login }).catch(() => {});
    }

    // Manejar canje de puntos para sorteo
    if (eventType === 'channel.channel_points_custom_reward_redemption.add') {
      handleRewardRedemption(event).catch(e => console.error('[redemption]', e.message));
      recordRedeem(event?.broadcaster_user_login, event).catch(() => {});
    }

    // Enviar evento al bot para otros eventos
    botEvent(eventType, event);
  }
  res.status(204).send();
}

// ══════════════════════════════════════════
//  MEDIA ALERTS — audio/video al canjear puntos del canal
//  El server solo empuja el aviso por SSE; el overlay carga el archivo directo desde Supabase Storage (CDN)
// ══════════════════════════════════════════
const alertConnections = {}; // { channelName: Set<res> } — overlays conectados por SSE

function pushMediaAlert(channelName, alert) {
  const conns = alertConnections[channelName];
  if (!conns || !conns.size) { console.log(`[media-alerts] Sin overlays conectados en #${channelName}`); return false; }
  const payload = `data: ${JSON.stringify(alert)}\n\n`;
  conns.forEach(res => { try { res.write(payload); } catch(e) {} });
  console.log(`[media-alerts] Alerta enviada a ${conns.size} overlay(s) de #${channelName}`);
  return true;
}

// SSE — el overlay se conecta aquí y queda escuchando
app.get('/api/media-alerts/events/:username', proteccion.conexion, (req, res) => {
  const channelName = req.params.username?.toLowerCase();
  if (!channelName) return res.status(400).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('data: {"type":"connected"}\n\n');
  if (!alertConnections[channelName]) alertConnections[channelName] = new Set();
  alertConnections[channelName].add(res);
  const keepalive = setInterval(() => { try { res.write(': ping\n\n'); } catch(e) {} }, 25000);
  req.on('close', () => {
    clearInterval(keepalive);
    alertConnections[channelName]?.delete(res);
  });
});

// Subir archivo de audio/video a Supabase Storage (base64, máx 15MB — suficiente para clips de hasta ~40-50s)
const MEDIA_ALERT_TYPES = { 'audio/mpeg':'mp3', 'audio/ogg':'ogg', 'audio/wav':'wav', 'video/mp4':'mp4', 'video/webm':'webm',
  'image/png':'png', 'image/gif':'gif', 'image/webp':'webp', 'image/jpeg':'jpg' }; // imágenes y GIF para la caja de alertas
const MEDIA_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const MEDIA_ALERT_MAX_BYTES = 15 * 1024 * 1024;
const MEDIA_IMPORT_VIDEO_MAX_BYTES = 50 * 1024 * 1024; // videos traídos de StreamElements (allá se permiten más grandes)
let alertsBucketReady = false;

async function ensureAlertsBucket() {
  if (alertsBucketReady) return;
  try {
    const created = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
      method: 'POST', headers: { ...sbHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'alerts', name: 'alerts', public: true, file_size_limit: MEDIA_IMPORT_VIDEO_MAX_BYTES })
    });
    if (!created.ok) {
      // Ya existía (posiblemente con el límite viejo de 5MB) — actualizarlo
      await fetch(`${SUPABASE_URL}/storage/v1/bucket/alerts`, {
        method: 'PUT', headers: { ...sbHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ public: true, file_size_limit: MEDIA_IMPORT_VIDEO_MAX_BYTES })
      }).catch(() => {});
    }
  } catch(e) {}
  alertsBucketReady = true;
}

// ══════════════════════════════════════════
//  PRUEBA DE PRO (7 días, una sola vez por canal) y USO DEL PLAN (tarjeta "Tu plan" del dashboard)
//  La prueba se anota en feature_flags.trial = { started_at, ends_at } y pone plan=pro con plan_expires_at.
//  Al vencer, el bot la baja a gratis (checkExpiredPlans) y effectivePlan ya la trata como gratis antes.
// ══════════════════════════════════════════
const TRIAL_DAYS = 7;
function trialInfo(row) {
  const t = row?.feature_flags?.trial || null;
  const plan = effectivePlan(row);
  const active = !!(t && plan === 'pro' && row.plan_expires_at && Date.parse(row.plan_expires_at) > Date.now() && !row.lemon_subscription_id && String(row.plan_expires_at) === String(t.ends_at));
  return {
    days: TRIAL_DAYS,
    used: !!t,
    active,
    ends_at: active ? t.ends_at : null,
    // Puede probar: plan gratis, nunca la usó y nunca pagó
    gift_days: !t && plan === 'free' && Number(row?.feature_flags?.ref_gift?.days) || 0, // días por invitación que esperan a que meta el bot
    eligible: !t && !row?.feature_flags?.ref_gift && plan === 'free' && row?.plan !== 'admin' && !row?.lemon_customer_id,
  };
}
app.post('/api/trial/start', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,plan,plan_expires_at,feature_flags,lemon_customer_id,lemon_subscription_id,approved');
    if (!row) return res.status(404).json({ error: 'Canal no encontrado' });
    if (!trialInfo(row).eligible) return res.status(400).json({ error: row?.feature_flags?.ref_gift ? 'Tus días de Pro por invitación empiezan cuando metas el bot a tu chat' : row?.feature_flags?.trial ? 'Ya usaste tu prueba gratis de Pro' : 'Tu canal ya tiene Pro' });
    const now = new Date(), ends = new Date(now.getTime() + TRIAL_DAYS * 86400000);
    const flags = { ...(row.feature_flags || {}), trial: { started_at: now.toISOString(), ends_at: ends.toISOString() } };
    const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${req.session.user.id}`, {
      method: 'PATCH', headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ plan: 'pro', plan_expires_at: ends.toISOString(), feature_flags: flags })
    });
    if (!r.ok) return res.status(500).json({ error: 'No se pudo activar la prueba' });
    notifyBotOf({ plan: 1 });
    _ttlCache.delete('plan:' + String(row.twitch_username).toLowerCase());
    console.log(`[trial] 🎁 ${row.twitch_username} empezó su prueba de Pro hasta ${ends.toISOString()}`);
    res.json({ success: true, plan: 'pro', plan_expires_at: ends.toISOString(), trial: flags.trial });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/plan/usage', requireAuth, async (req, res) => {
  try {
    const row = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,plan,plan_expires_at,feature_flags,lemon_customer_id,lemon_subscription_id,commands,media_alerts,tips_config');
    if (!row) return res.status(404).json({});
    const plan = effectivePlan(row);
    const lim = limitsFor(plan);
    const used = await alertsStorageUsed(String(row.twitch_username || '').toLowerCase());
    res.json({
      plan, pro: isProPlan(plan), plan_expires_at: row.plan_expires_at || null,
      trial: trialInfo(row),
      usage: {
        commands: { used: Object.keys(row.commands || {}).length, max: lim.commands },
        media_alerts: { used: (row.media_alerts?.alerts || []).length, max: lim.media_alerts },
        goals: { used: goalsOf(row.tips_config).length, max: lim.goals },
        storage_mb: { used: used === null ? null : Math.round(used / 1048576 * 10) / 10, max: Math.round(lim.storage_bytes / 1048576) },
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cuánto espacio usa un canal en el bucket de alertas (null si no se pudo saber: entonces no se bloquea)
async function alertsStorageUsed(channel) {
  try {
    let total = 0, offset = 0;
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/alerts`, {
        method: 'POST', headers: { ...sbHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: `${channel}/`, limit: 1000, offset }),
      });
      if (!r.ok) return null;
      const items = await r.json();
      if (!Array.isArray(items)) return null;
      for (const it of items) total += Number(it?.metadata?.size) || 0;
      if (items.length < 1000) break;
      offset += 1000;
    }
    return total;
  } catch (e) { return null; }
}

app.post('/api/media-alerts/upload', requireAuth, express.json({ limit: '21mb' }), async (req, res) => {
  try {
    const { filename, mime, data } = req.body;
    if (!filename || !mime || !data) return res.status(400).json({ error: 'Datos incompletos' });
    const ext = MEDIA_ALERT_TYPES[mime];
    if (!ext) return res.status(400).json({ error: 'Formato no soportado — usa MP3, OGG, WAV, MP4, WebM, PNG, GIF, WebP o JPG' });
    const buffer = Buffer.from(data, 'base64');
    const channelName = req.session.user.username?.toLowerCase() || req.session.user.id;
    const pro = await channelIsPro(channelName);
    const lim = PLAN_LIMITS[pro ? 'pro' : 'free'];
    const mb = (b) => Math.round(b / 1024 / 1024);
    if (buffer.length > Math.min(MEDIA_ALERT_MAX_BYTES, lim.upload_bytes)) return res.status(400).json({ error: pro ? `El archivo supera los ${mb(lim.upload_bytes)}MB` : `El plan gratis permite archivos de hasta ${mb(lim.upload_bytes)}MB — con Pro hasta ${mb(PLAN_LIMITS.pro.upload_bytes)}MB` });
    if (mime.startsWith('image/') && buffer.length > MEDIA_IMAGE_MAX_BYTES) return res.status(400).json({ error: 'La imagen supera los 5MB' });

    await ensureAlertsBucket();
    const used = await alertsStorageUsed(channelName);
    if (used !== null && used + buffer.length > lim.storage_bytes) {
      return res.status(400).json({ error: `Te quedaste sin espacio (${mb(used)} de ${mb(lim.storage_bytes)}MB). Borra archivos que no uses${pro ? '' : ` o pásate a Pro para tener ${mb(PLAN_LIMITS.pro.storage_bytes) / 1024}GB`}` });
    }
    const safeName = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`.slice(0, 80);
    const path = `${channelName}/${safeName}`;

    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/alerts/${path}`, {
      method: 'POST', headers: { ...sbHeaders, 'Content-Type': mime, 'x-upsert': 'true' },
      body: buffer
    });
    if (!up.ok) {
      const err = await up.text();
      console.error('[media-alerts] Upload error:', up.status, err.slice(0, 200));
      return res.status(500).json({ error: 'Error al subir el archivo' });
    }
    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/alerts/${path}`;
    res.json({ success: true, url: publicUrl, type: mime.startsWith('video') ? 'video' : mime.startsWith('image') ? 'image' : 'audio' });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Guardar configuración de media alerts
app.post('/api/media-alerts', requireAuth, async (req, res) => {
  try {
    const { media_alerts } = req.body;
    if (!isValidObject(media_alerts)) return res.status(400).json({ error: 'Inválido' });
    if (Array.isArray(media_alerts.alerts) && media_alerts.alerts.length > 20) {
      return res.status(400).json({ error: 'Máximo 20 alertas por canal' });
    }
    // Plan gratis: hasta 5 (si bajó de Pro con más, puede editarlas pero no agregar; solo suenan las primeras 5)
    const cur = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'plan,media_alerts');
    const maMax = limitsFor(cur?.plan).media_alerts, nNew = (media_alerts.alerts || []).length;
    if (nNew > maMax && nNew > (cur?.media_alerts?.alerts || []).length) {
      return res.status(400).json({ error: `El plan gratis permite ${maMax} alertas multimedia — con Pro tienes hasta ${PLAN_LIMITS.pro.media_alerts}` });
    }
    await sbUpdate('streamers', { media_alerts }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Probar una alerta desde el dashboard
app.post('/api/media-alerts/test', requireAuth, async (req, res) => {
  try {
    const { url, type, volume } = req.body;
    const channelName = req.session.user.username?.toLowerCase();
    pushMediaAlert(channelName, { type: 'alert', media_url: url, media_type: type, volume: volume ?? 80, redeemer: 'Prueba' });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Servir el overlay
app.get('/overlay/alerts/:username', (req, res) => {
  res.sendFile(path.join(__dirname, 'media-alerts-overlay.html'));
});

// ══════════════════════════════════════════
//  ALERTAS EN PANTALLA (caja de alertas, gratis para todos) — follows, subs, resubs, regalos, bits, raids y propinas
//  Config en streamers.alert_box. Usan el MISMO overlay y la misma URL de OBS que las alertas multimedia.
//  Follows: llegan por EventSub aquí mismo. Subs/bits/raids: el bot los lee del chat y avisa a /api/internal/alert.
//  La alerta viaja con su diseño completo dentro del aviso SSE: el overlay no tiene que pedir nada más.
// ══════════════════════════════════════════
const ALERT_EVENTS = ['follow', 'sub', 'resub', 'gift', 'bits', 'raid', 'tip'];
const AB_DEFAULT_TEXT = {
  follow: '¡{usuario} ahora sigue el canal!', sub: '¡{usuario} se suscribió!', resub: '¡{usuario} lleva {meses} meses suscrito!',
  gift: '¡{usuario} regaló {cantidad} subs!', bits: '¡{usuario} donó {cantidad} bits!', raid: '¡{usuario} llegó con {viewers} personas!',
  tip: '¡{usuario} dejó {cantidad}!'
};
const AB_LAYOUTS = ['arriba', 'lado', 'texto'], AB_STYLES = ['tarjeta', 'neon', 'limpio', 'telarana', 'arcade', 'cristal', 'fuego', 'kawaii', 'cyber', 'oro'];
const AB_ANIMS = ['rebote', 'deslizar', 'zoom', 'caer', 'aparecer'], AB_EFFECTS = ['ninguno', 'confeti', 'brillos'];
const AB_FONTS = ['Inter', 'Poppins', 'Fredoka', 'Bangers', 'Luckiest Guy', 'Press Start 2P'];
const AB_SOUNDS = ['campanita', 'ninguno', 'archivo', 'video'];

// Variaciones: alertas distintas según la condición (bits desde 1000, regalo desde 10 subs, sub Tier 3...). Máx 5 por evento.
const AB_TIERS = ['Prime', 'Tier 1', 'Tier 2', 'Tier 3'];
const AB_VAR_EVENTS = ['sub', 'resub', 'gift', 'bits', 'raid', 'tip'];
const AB_DESIGN_KEYS = ['text', 'image', 'image_type', 'sound', 'sound_url', 'volume', 'duration', 'layout', 'style', 'anim', 'effect', 'font', 'color_accent', 'color_text', 'custom', 'html', 'css', 'js'];

function cleanAlertBox(input, channel) {
  const prefix = `${SUPABASE_URL}/storage/v1/object/public/alerts/${channel}/`;
  const url = (u) => typeof u === 'string' && u.startsWith(prefix) && u.length < 400 && !/["'<>\s]/.test(u) ? u : '';
  const num = (v, min, max, def) => { const n = Math.round(Number(v)); return v !== '' && v !== null && v !== undefined && isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
  const hex = (v, def) => /^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v) : def;
  const pick = (v, list, def) => list.includes(v) ? v : def;
  // Lo que se ve y se oye de una alerta (lo comparten la alerta principal y sus variaciones)
  const design = (e, ev) => {
    const image = url(e.image);
    return {
      text: String(e.text ?? AB_DEFAULT_TEXT[ev]).replace(/[\r\n]+/g, ' ').slice(0, 150) || AB_DEFAULT_TEXT[ev],
      image, image_type: image && e.image_type === 'video' ? 'video' : 'image',
      sound: pick(e.sound, AB_SOUNDS, 'campanita'), sound_url: url(e.sound_url),
      volume: num(e.volume, 0, 100, 70), duration: num(e.duration, 3, 60, 7),
      img_w: num(e.img_w, 0, 800, 0), // ancho de la imagen/GIF/video en píxeles (0 = automático, como venga)
      layout: pick(e.layout, AB_LAYOUTS, 'arriba'), style: pick(e.style, AB_STYLES, 'tarjeta'),
      anim: pick(e.anim, AB_ANIMS, 'rebote'), effect: pick(e.effect, AB_EFFECTS, ['gift', 'bits', 'raid', 'tip'].includes(ev) ? 'confeti' : 'ninguno'), font: pick(e.font, AB_FONTS, 'Inter'),
      color_accent: hex(e.color_accent, '#b794ff'), color_text: hex(e.color_text, '#ffffff'),
      // Código propio. Corre en un iframe aislado (sandbox sin allow-same-origin): no puede tocar cuentas ni la API
      custom: e.custom === true,
      html: String(e.html || '').slice(0, 20000), css: String(e.css || '').slice(0, 20000), js: String(e.js || '').slice(0, 20000),
    };
  };
  const out = { enabled: !!input?.enabled, events: {},
    tts: { voice: TTS_VOICES[input?.tts?.voice] ? input.tts.voice : TTS_DEFAULT_VOICE, volume: num(input?.tts?.volume, 0, 100, 80), say_name: input?.tts?.say_name !== false,
      lang: input?.tts?.lang === 'random' || TTS_LANGS[input?.tts?.lang] ? input.tts.lang : 'es' },
    // Opciones del overlay de últimos apoyos (solo para recordar lo que eligió en el dashboard; el overlay las lee de su URL)
    ticker: { estilo: pick(input?.ticker?.estilo, ['rotar', 'barra', 'tarjetas'], 'rotar'), color: hex(input?.ticker?.color, '#b794ff'),
      mostrar: (Array.isArray(input?.ticker?.mostrar) ? input.ticker.mostrar : ['follow', 'sub', 'gift', 'bits', 'tip', 'raid']).filter(k => ['follow', 'sub', 'gift', 'bits', 'tip', 'raid'].includes(k)) } };
  for (const ev of ALERT_EVENTS) {
    const e = (input?.events && typeof input.events[ev] === 'object' && input.events[ev]) || {};
    const variations = AB_VAR_EVENTS.includes(ev) && Array.isArray(e.variations) ? e.variations.filter(v => v && typeof v === 'object').slice(0, 5).map((v, i) => ({
      id: String(v.id || `v${i}`).replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || `v${i}`,
      name: String(v.name || `Variación ${i + 1}`).replace(/[<>\r\n]/g, '').slice(0, 30),
      enabled: v.enabled !== false,
      cond: ev === 'sub' ? pick(v.cond, AB_TIERS, 'Tier 3') : num(v.cond, 1, 1000000, 1),
      ...design(v, ev),
    })) : [];
    out.events[ev] = {
      enabled: e.enabled === true, // empiezan apagadas: cada streamer elige cuáles quiere (así no salen dobles con otro programa)
      ...design(e, ev),
      show_message: e.show_message !== false, show_subathon: e.show_subathon !== false, show_goal: e.show_goal !== false,
      min: Math.max(0, Math.min(1000000, Number(e.min) || 0)),
      // Voz: leer el mensaje del viewer (resub, bits, propina). tts_min = desde cuántos bits / qué monto
      tts: ['resub', 'bits', 'tip'].includes(ev) && e.tts === true, tts_min: Math.max(0, Math.min(1000000, Number(e.tts_min) || 0)),
      variations,
    };
  }
  return out;
}

// ¿Qué variación toca? La que cumple la condición con el número más alto (1500 bits → "desde 1000" gana a "desde 500")
function pickVariation(cfg, d) {
  const vs = (cfg.variations || []).filter(v => v.enabled);
  if (!vs.length) return null;
  if (d.event === 'sub') return vs.find(v => v.cond === (d.tier || 'Tier 1')) || null;
  const val = d.event === 'gift' ? (parseInt(d.count) || 1) : d.event === 'resub' ? (parseInt(d.months) || 0)
    : d.event === 'raid' ? (parseInt(d.viewers) || 0) : (Number(d.amount) || 0);
  return vs.filter(v => val >= v.cond).sort((a, b) => b.cond - a.cond)[0] || null;
}

const alertBoxRow = (channel) => ttlCache('alertbox:' + channel, 20000, async () => {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=alert_box,subathon_config,banned_words&limit=1`, { headers: sbHeaders });
  const rows = await r.json();
  return Array.isArray(rows) ? rows[0] || null : null;
});


// ══════════════════════════════════════════
//  VOZ (TTS) — lee en voz alta el mensaje de propinas, bits y resubs
//  1º Microsoft Azure Speech (servicio OFICIAL, voces neuronales en español, incluso dominicanas) si en Render están
//     AZURE_SPEECH_KEY y AZURE_SPEECH_REGION. Tiene una capa gratis mensual.
//  2º si no hay clave (o falla): la voz de Google Traductor (una sola voz). El audio se guarda unos minutos en memoria
//     y el overlay lo pide por /api/tts/:id
// ══════════════════════════════════════════
const TTS_VOICES = {
  'es-DO-RamonaNeural': 'Ramona (Rep. Dominicana)', 'es-DO-EmilioNeural': 'Emilio (Rep. Dominicana)',
  'es-MX-DaliaNeural': 'Dalia (México)', 'es-MX-JorgeNeural': 'Jorge (México)',
  'es-ES-ElviraNeural': 'Elvira (España)', 'es-ES-AlvaroNeural': 'Álvaro (España)',
  'es-AR-ElenaNeural': 'Elena (Argentina)', 'es-AR-TomasNeural': 'Tomás (Argentina)',
  'es-CO-SalomeNeural': 'Salomé (Colombia)', 'es-CO-GonzaloNeural': 'Gonzalo (Colombia)',
  'es-US-PalomaNeural': 'Paloma (EE.UU. latino)', 'es-US-AlonsoNeural': 'Alonso (EE.UU. latino)',
  'en-US-AriaNeural': 'Aria (inglés)', 'en-US-GuyNeural': 'Guy (inglés)',
};
const TTS_DEFAULT_VOICE = 'es-MX-DaliaNeural';
// Voz básica (Google Traductor): se puede elegir el idioma de la voz. Con texto en español y voz japonesa sale el "japonés intentando hablar español" 😂
const TTS_LANGS = { es: 'Español', en: 'Inglés', ja: 'Japonés', ko: 'Coreano', 'zh-CN': 'Chino', ru: 'Ruso', de: 'Alemán', fr: 'Francés', it: 'Italiano',
  pt: 'Portugués', ar: 'Árabe', hi: 'Hindi', tr: 'Turco', nl: 'Holandés', pl: 'Polaco', sv: 'Sueco', el: 'Griego', th: 'Tailandés', vi: 'Vietnamita', id: 'Indonesio' };
const pickLang = (l) => l === 'random' ? Object.keys(TTS_LANGS)[Math.floor(Math.random() * Object.keys(TTS_LANGS).length)] : (TTS_LANGS[l] ? l : 'es');
const AZURE_KEY = process.env.AZURE_SPEECH_KEY || '', AZURE_REGION = (process.env.AZURE_SPEECH_REGION || '').replace(/[^a-z0-9]/gi, '');
const azureReady = () => !!(AZURE_KEY && AZURE_REGION);
const xmlEsc = (t) => String(t).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
async function azureTTS(text, voice) {
  const lang = voice.split('-').slice(0, 2).join('-');
  const r = await fetch(`https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: { 'Ocp-Apim-Subscription-Key': AZURE_KEY, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'SilklyBot' },
    body: `<speak version='1.0' xml:lang='${lang}'><voice name='${voice}'>${xmlEsc(text)}</voice></speak>`,
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error('Azure ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length < 500) throw new Error('Azure no devolvió audio');
  return b;
}
async function googleTTS(text, lang) {
  const tl = pickLang(lang);
  const r = await fetch(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${tl}&q=${encodeURIComponent(text.slice(0, 200))}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('Google TTS ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length < 500) throw new Error('Google no devolvió audio');
  return b;
}
let lastAzureError = '';
// voice = voz de Azure (si está configurado); lang = idioma de la voz básica (o 'random' = uno distinto cada vez)
async function makeTTS(text, voice, lang, { premium = true } = {}) {
  voice = TTS_VOICES[voice] ? voice : TTS_DEFAULT_VOICE;
  if (premium && azureReady() && lang !== 'random' && (!lang || lang === 'es')) {
    try { return { audio: await azureTTS(text, voice), engine: 'azure' }; }
    catch (e) { console.error('[tts] Azure falló, uso Google:', e.message); lastAzureError = e.message; }
  }
  return { audio: await googleTTS(text, lang || 'es'), engine: 'google' };
}
const ttsStore = new Map(); // id -> { audio, ts }
function storeTTS(audio) {
  const now = Date.now();
  for (const [k, v] of ttsStore) if (now - v.ts > 15 * 60000 || ttsStore.size > 200) ttsStore.delete(k);
  const id = crypto.randomBytes(12).toString('hex');
  ttsStore.set(id, { audio, ts: now });
  return id;
}
app.get('/api/tts/:id', (req, res) => {
  const it = ttsStore.get(String(req.params.id));
  if (!it) return res.status(404).end();
  res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
  res.send(it.audio);
});
// Limpia el mensaje antes de leerlo: sin links, sin letras repetidas, sin las palabras prohibidas del canal
function cleanTTSText(msg, bannedWords) {
  let t = String(msg || '').replace(/https?:\/\/\S+|www\.\S+/gi, ' ').replace(/(.)\1{3,}/g, '$1$1$1').replace(/\s+/g, ' ').trim();
  for (const w of (Array.isArray(bannedWords) ? bannedWords : []).slice(0, 300)) {
    const word = String(w || '').trim(); if (word.length < 2) continue;
    t = t.replace(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'piii');
  }
  return t.slice(0, 200);
}
// Probar voz desde el dashboard
const ttsTestLimit = new Map();
app.post('/api/tts/preview', requireAuth, async (req, res) => {
  try {
    const uid = req.session.user.id;
    if (Date.now() - (ttsTestLimit.get(uid) || 0) < 2500) return res.status(429).json({ error: 'Espera un segundo…' });
    ttsTestLimit.set(uid, Date.now());
    const text = cleanTTSText(req.body?.text || '¡Hola! Así sueno cuando leo los mensajes de tu chat.', []) || 'Hola';
    const premium = await channelIsPro(req.session.user.username);
    const { audio, engine } = await makeTTS(text, req.body?.voice, req.body?.lang, { premium });
    res.set({ 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': engine, 'X-TTS-Error': engine === 'google' && azureReady() && premium ? encodeURIComponent(lastAzureError.slice(0, 120)) : '', 'Cache-Control': 'no-store' });
    res.send(audio);
  } catch (e) { res.status(502).json({ error: 'No se pudo generar la voz ahora. Intenta en un rato.' }); }
});
app.get('/api/tts-voices', (req, res) => res.json({ voices: TTS_VOICES, default: TTS_DEFAULT_VOICE, voices_available: azureReady(), langs: TTS_LANGS }));

// "+90 s" / "+5 min" / "+1 h 20 min"
function fmtSubathonChip(min) {
  if (!(min > 0)) return null;
  if (min < 1) return `+${Math.round(min * 60)} s al subatón`;
  const m = Math.round(min), h = Math.floor(m / 60);
  return `+${h ? h + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '') : m + ' min'} al subatón`;
}
const goalChip = (title, cur, target, done) => target > 0
  ? (done || cur >= target ? `🎯 ¡${String(title || 'Meta').slice(0, 30)} cumplida!` : `🎯 ${String(title || 'Meta').slice(0, 30)}: ${Math.min(99, Math.floor(cur / target * 100))}%`) : null;

// Recientes: Twitch a veces reenvía el mismo follow, y hay quien sigue/deja de seguir para spamear la alerta
const recentFollowAlerts = new Map(); // 'canal:usuario' -> ts
const recentWebhookIds = new Map();   // message-id de EventSub -> ts
function seenRecently(map, key, ms) {
  const now = Date.now();
  if (map.size > 5000) for (const [k, t] of map) if (now - t > ms) map.delete(k);
  if (map.has(key) && now - map.get(key) < ms) return true;
  map.set(key, now); return false;
}

// Devuelve null si el canal no tiene la caja de alertas activada (así la propina usa su tarjeta clásica);
// true/false = se mandó o no al overlay.
async function sendBoxAlert(channel, d, { force = false, variation = null } = {}) {
  channel = String(channel || '').toLowerCase();
  if (!channel || !ALERT_EVENTS.includes(d.event)) return false;
  const row = await alertBoxRow(channel).catch(() => null);
  const box = row?.alert_box;
  if (!force && !box?.enabled) return null;
  const base = cleanAlertBox(box || { enabled: true }, channel).events[d.event];
  if (!force && !base.enabled) return null; // propina sin marcar: sale la tarjeta clásica de propina
  // Plan gratis: 2 variaciones por alerta y los estilos básicos (lo demás queda guardado para cuando sea Pro)
  const pro = await channelIsPro(channel);
  if (!pro) base.variations = (base.variations || []).slice(0, PLAN_LIMITS.free.ab_variations);
  // La variación reemplaza solo el diseño (texto, imagen, sonido...); mínimos y avisos son de la alerta principal
  const v = variation !== null ? (base.variations || [])[variation] || null : pickVariation(base, d);
  const cfg = { ...base, variations: undefined };
  if (v) for (const k of AB_DESIGN_KEYS) cfg[k] = v[k];
  if (!pro && !AB_FREE_STYLES.includes(cfg.style)) cfg.style = 'tarjeta';
  const amount = Number(d.amount) || 0, viewers = parseInt(d.viewers) || 0;
  if (!force && cfg.min > 0 && ((d.event === 'bits' && amount < cfg.min) || (d.event === 'tip' && amount < cfg.min) || (d.event === 'raid' && viewers < cfg.min))) return false;

  // Lo que nadie más tiene: la alerta dice cuánto sumó al subatón y cómo va la meta
  const chips = [];
  if (cfg.show_subathon && row?.subathon_config?.enabled) chips.push(fmtSubathonChip(Number(d.subathon_min) || 0));
  if (cfg.show_goal) {
    if (d.goal && Number(d.goal.target) > 0) chips.push(goalChip(d.goal.title, Number(d.goal.after), Number(d.goal.target)));
    else if (d.event === 'tip') {
      invalidateGoal(channel);
      const st = await goalOfType(channel, 'money');
      if (st) chips.push(goalChip(st.title, st.current, st.target, st.done));
    }
  }
  const clip = (s, n) => String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);
  // Voz: solo si hay mensaje, la alerta la tiene prendida y se llega al mínimo (bits/propina)
  let tts_url = null, tts_volume = 80;
  const ttsCfg = cleanAlertBox(box || {}, channel).tts;
  const ttsText = cleanTTSText(d.message, row?.banned_words);
  const ttsAmountOk = !(base.tts_min > 0) || d.event === 'resub' || amount >= base.tts_min;
  if (base.tts && ttsText && ttsAmountOk) {
    try {
      const say = ttsCfg.say_name && d.user ? `${clip(d.user, 30)} dice: ${ttsText}` : ttsText;
      const { audio } = await Promise.race([makeTTS(say, ttsCfg.voice, ttsCfg.lang, { premium: pro }), new Promise((_, rej) => setTimeout(() => rej(new Error('lento')), 12000))]);
      tts_url = `/api/tts/${storeTTS(audio)}`; tts_volume = ttsCfg.volume;
    } catch (e) { console.error('[tts]', e.message); } // sin voz, la alerta sale igual
  }
  return pushMediaAlert(channel, {
    type: 'box', event: d.event, cfg, variation: v ? v.name : null, tts_url, tts_volume,
    user: clip(d.user || 'Anónimo', 30), amount, currency: clip(d.currency, 3), viewers,
    months: parseInt(d.months) || 0, count: parseInt(d.count) || 0, tier: clip(d.tier, 10), recipient: clip(d.recipient, 30),
    message: cfg.show_message ? clip(d.message, 200) : '',
    chips: chips.filter(Boolean), brand: !pro,
  });
}

// Propinas: si el canal activó la caja de alertas, sale con su diseño; si no, la tarjeta clásica de propina
async function tipAlertFor(channel, tip, { test = false } = {}) {
  channel = String(channel || '').toLowerCase();
  if (!test) recordRecent(channel, { event: 'tip', user: tip.name, amount: tip.amount, currency: tip.currency, message: tip.message });
  const row = await alertBoxRow(channel).catch(() => null);
  let subathon_min = 0;
  const sc = row?.subathon_config;
  if (sc?.enabled) { const unit = Number(sc.tip_unit) > 0 ? Number(sc.tip_unit) : 1; subathon_min = Math.floor(Number(tip.amount) / unit) * (Number(sc.minutes_per_tip_unit ?? 1) || 0); }
  const sent = await sendBoxAlert(channel, { event: 'tip', user: tip.name, amount: tip.amount, currency: tip.currency, message: tip.message, subathon_min }).catch(() => null);
  if (sent !== null) return sent;
  return pushMediaAlert(channel, { type: 'tip', name: tip.name, amount: tip.amount, currency: tip.currency, message: tip.message, brand: !(await channelIsPro(channel)) });
}


// ══════════════════════════════════════════
//  ÚLTIMOS APOYOS (ticker para OBS): último follow, sub, regalo, bits, propina y raid de cada canal
//  Se guarda en streamers.alert_recent (ticker.sql). Se anota aunque la caja de alertas esté apagada.
// ══════════════════════════════════════════
const recentMem = new Map(); // canal -> objeto ya cargado
// Historial de alertas (para repetirlas desde el dashboard): alert_recent._history, las últimas 25
const ALERT_HISTORY_MAX = 25;
function historyItem(d) {
  const clip = (x, n) => String(x ?? '').replace(/[\r\n<>]+/g, ' ').slice(0, n);
  const data = { user: clip(d.user || 'Anónimo', 30) };
  for (const k of ['amount', 'count', 'months', 'viewers']) if (d[k] != null && d[k] !== '') data[k] = Number(d[k]) || 0;
  for (const [k, n] of [['currency', 3], ['tier', 10], ['recipient', 30], ['message', 200]]) if (d[k]) data[k] = clip(d[k], n);
  return { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ts: new Date().toISOString(), event: d.event, data };
}
async function recordRecent(channel, d) {
  channel = String(channel || '').toLowerCase();
  if (!channel || !ALERT_EVENTS.includes(d.event)) return;
  const key = d.event === 'resub' ? 'sub' : d.event; // un resub cuenta como "última sub"
  const clip = (x, n) => String(x ?? '').replace(/[\r\n<>]+/g, ' ').slice(0, n);
  const item = { user: clip(d.user || 'Anónimo', 30), ts: new Date().toISOString() };
  if (key === 'sub') { item.tier = clip(d.tier, 10); if (d.months) item.months = parseInt(d.months) || 0; }
  if (key === 'gift') item.count = parseInt(d.count) || 1;
  if (key === 'bits') item.amount = Number(d.amount) || 0;
  if (key === 'tip') { item.amount = Number(d.amount) || 0; item.currency = clip(d.currency, 3); }
  if (key === 'raid') item.viewers = parseInt(d.viewers) || 0;
  return withServerLock('recent:' + channel, async () => {
    let cur = recentMem.get(channel);
    if (!cur) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=alert_recent&limit=1`, { headers: sbHeaders });
      const rows = await r.json().catch(() => []);
      if (!Array.isArray(rows) || !rows[0]) return; // canal desconocido (o la columna aún no existe)
      cur = rows[0].alert_recent || {};
    }
    const hist = [historyItem(d), ...(Array.isArray(cur._history) ? cur._history : [])].slice(0, ALERT_HISTORY_MAX);
    cur = { ...cur, [key]: item, _history: hist };
    recentMem.set(channel, cur);
    _ttlCache.delete('recent:' + channel);
    await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}`, {
      method: 'PATCH', headers: { ...sbHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ alert_recent: cur })
    }).catch(() => {});
  }).catch(e => console.error('[recent]', e.message));
}
// Canjes de puntos del canal: se anotan en alert_recent._redeems (los últimos 30) para los paneles de OBS
// (actividad y chat). No son alertas: no cuentan para "últimos apoyos" ni se pueden repetir.
const REDEEM_MAX = 30;
async function recordRedeem(channel, ev) {
  channel = String(channel || '').toLowerCase();
  if (!channel || !ev) return;
  const clip = (x, n) => String(x ?? '').replace(/[\r\n<>]+/g, ' ').trim().slice(0, n);
  const item = { id: 'r' + clip(ev.id || Date.now(), 40).replace(/[^a-zA-Z0-9-]/g, ''), ts: ev.redeemed_at || new Date().toISOString(),
    user: clip(ev.user_name || ev.user_login || 'Alguien', 30), reward: clip(ev.reward?.title, 60), cost: parseInt(ev.reward?.cost) || 0, input: clip(ev.user_input, 200) };
  return withServerLock('recent:' + channel, async () => {
    let cur = recentMem.get(channel);
    if (!cur) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=alert_recent&limit=1`, { headers: sbHeaders });
      const rows = await r.json().catch(() => []);
      if (!Array.isArray(rows) || !rows[0]) return;
      cur = rows[0].alert_recent || {};
    }
    const old = Array.isArray(cur._redeems) ? cur._redeems : [];
    if (old.some(x => x.id === item.id)) return; // Twitch reenvió el mismo aviso
    cur = { ...cur, _redeems: [item, ...old].slice(0, REDEEM_MAX) };
    recentMem.set(channel, cur);
    _ttlCache.delete('recent:' + channel);
    await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}`, {
      method: 'PATCH', headers: { ...sbHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ alert_recent: cur })
    }).catch(() => {});
  }).catch(e => console.error('[redeem]', e.message));
}
async function redeemsOf(u) {
  if (recentMem.has(u)) return recentMem.get(u)._redeems || [];
  return (await liveRow(u, 'recent').catch(() => null))?.alert_recent?._redeems || [];
}
const _serverLocks = {};
function withServerLock(k, fn) { const prev = _serverLocks[k] || Promise.resolve(); const next = prev.then(fn, fn); _serverLocks[k] = next.catch(() => {}); return next; }

// Último follow desde Twitch (para canales que todavía no tienen uno anotado). Se intenta como mucho 1 vez por hora por canal.
const followBackfillTried = new Map();
async function backfillFollow(u, rec) {
  if (Date.now() - (followBackfillTried.get(u) || 0) < 3600000) return;
  followBackfillTried.set(u, Date.now());
  try {
    const st = (await (await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${u}&select=twitch_id,access_token,refresh_token&limit=1`, { headers: sbHeaders })).json())?.[0];
    const token = await getFreshTwitchToken(st);
    if (!token) return;
    const r = await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${st.twitch_id}&first=1`, { headers: { 'Authorization': `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(6000) });
    const f = (await r.json().catch(() => ({})))?.data?.[0];
    if (!f) return;
    rec.follow = { user: String(f.user_name || f.user_login).slice(0, 30), ts: f.followed_at };
    await withServerLock('recent:' + u, async () => {
      const cur = recentMem.get(u) || (await (await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${u}&select=alert_recent&limit=1`, { headers: sbHeaders })).json())?.[0]?.alert_recent || {};
      if (cur.follow) return; // mientras tanto llegó uno nuevo por EventSub: ese gana
      const next = { ...cur, follow: rec.follow };
      recentMem.set(u, next);
      await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${u}`, { method: 'PATCH', headers: { ...sbHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ alert_recent: next }) });
    });
  } catch (e) { console.error('[recent] follow de Twitch:', e.message); }
}

app.get('/api/recent/:username', async (req, res) => {
  try {
    const u = String(req.params.username || '').toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(u)) return res.status(400).json({});
    const data = await ttlCache('recent:' + u, 3000, async () => {
      if (recentMem.has(u)) { const m = { ...recentMem.get(u) }; if (!m.follow) await backfillFollow(u, m); return m; }
      const rec = { ...((await liveRow(u, 'recent'))?.alert_recent || {}) };
      // Las propinas sí tienen historial (tabla tips): si todavía no hay "última propina" anotada, se toma de ahí
      if (!rec.tip) {
        const t = await ttlCache('lasttip:' + u, 60000, () => fetch(`${SUPABASE_URL}/rest/v1/tips?streamer=eq.${u}&status=eq.completed&order=created_at.desc&limit=1&select=name,amount,currency,created_at`, { headers: sbHeaders }).then(x => x.json()).catch(() => []));
        if (Array.isArray(t) && t[0]) rec.tip = { user: String(t[0].name || 'Anónimo').slice(0, 30), amount: Number(t[0].amount) || 0, currency: t[0].currency || '', ts: t[0].created_at };
      }
      if (!rec.follow) await backfillFollow(u, rec);
      return rec;
    });
    // La configuración del ticker (estilo, qué mostrar, color) viaja aquí también: así el overlay se actualiza solo al cambiarla en el dashboard
    const tcfg = (await liveRow(u, 'box').catch(() => null))?.alert_box?.ticker || null;
    res.set('Cache-Control', 'no-store');
    const { _history, _redeems, ...pub } = data || {};
    res.json(tcfg ? { ...pub, _cfg: tcfg } : pub);
  } catch (e) { res.json({}); }
});

// Historial de alertas del canal y botón de repetir
async function alertHistoryOf(u) {
  if (recentMem.has(u)) return recentMem.get(u)._history || [];
  return (await liveRow(u, 'recent').catch(() => null))?.alert_recent?._history || [];
}
app.get('/api/alert-history', requireAuth, async (req, res) => {
  try {
    const u = String(req.session.user.username || '').toLowerCase();
    res.set('Cache-Control', 'no-store');
    res.json({ history: await alertHistoryOf(u) });
  } catch (e) { res.json({ history: [] }); }
});
app.post('/api/alert-history/replay', requireAuth, async (req, res) => {
  try {
    const u = String(req.session.user.username || '').toLowerCase();
    const item = (await alertHistoryOf(u)).find(h => h.id === String(req.body?.id || ''));
    if (!item) return res.status(404).json({ error: 'Esa alerta ya no está en el historial' });
    const d = { ...item.data, event: item.event };
    // Repetir no vuelve a sumar al subatón, a las metas ni a "últimos apoyos": solo la muestra otra vez
    let sent = await sendBoxAlert(u, d, { force: true }).catch(() => null);
    if (sent === null && item.event === 'tip') sent = await pushMediaAlert(u, { type: 'tip', name: d.user, amount: d.amount, currency: d.currency, message: d.message, brand: !(await channelIsPro(u)) });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/overlay/ultimos/:username', (req, res) => res.sendFile(path.join(__dirname, 'ticker-overlay.html')));
// ══════════════════════════════════════════
//  PANEL DE ACTIVIDAD PARA OBS (dock): follows, subs, regalos, bits, propinas, raids y notas de voz en vivo,
//  con repetir alerta y "ya agradecí". Se abre en OBS (Docks → Custom Browser Docks) con un link con clave secreta,
//  porque ahí no hay sesión del dashboard. feature_flags.act_key = clave · feature_flags.act_thanks = ids agradecidos
// ══════════════════════════════════════════
const ACT_THANKS_MAX = 80;
async function actAuth(user, key) {
  const u = String(user || '').toLowerCase();
  if (!/^[a-z0-9_]{3,25}$/.test(u) || !/^[a-f0-9]{24}$/.test(String(key || ''))) return null;
  const s = await liveRow(u);
  const real = s?.feature_flags?.act_key;
  if (!real || real.length !== key.length || !crypto.timingSafeEqual(Buffer.from(real), Buffer.from(key))) return null;
  return s;
}
// ¿Twitch le sigue avisando a SilklyBot de los follows de este canal? Se revisa como mucho cada 30 min por canal
// (cuando está abierto el panel de actividad) y, si la suscripción no está activa, se intenta reactivar sola.
// 'broken' = Twitch no la acepta (normalmente falta reconectar la cuenta de Twitch en el dashboard).
const followWatch = new Map();
async function ensureFollowSub(twitchId, login) {
  if (!/^\d{1,20}$/.test(String(twitchId || ''))) return 'ok';
  const c = followWatch.get(twitchId);
  if (c && Date.now() - c.at < 30 * 60e3) return c.status;
  const rec = { at: Date.now(), status: c?.status || 'ok' };
  followWatch.set(twitchId, rec);
  try {
    const appToken = await getTwitchAppToken();
    if (!appToken) return rec.status;
    let ok = false, cursor = '';
    for (let page = 0; page < 5 && !ok; page++) {
      const r = await fetch(`https://api.twitch.tv/helix/eventsub/subscriptions?user_id=${twitchId}${cursor ? '&after=' + cursor : ''}`, {
        headers: { 'Authorization': `Bearer ${appToken}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return rec.status;
      const j = await r.json();
      ok = (j.data || []).some(x => x.type === 'channel.follow' && x.status === 'enabled' && isOurHook(x));
      cursor = j.pagination?.cursor; if (!cursor) break;
    }
    if (ok) { rec.status = 'ok'; return rec.status; }
    const res = await registerEventSub(twitchId, appToken);
    const f = res.find(x => x.type === 'channel.follow');
    _ttlCache.delete('eventsub-status:' + twitchId);
    rec.status = f && f.status === 'failed' ? 'broken' : 'ok';
    console.log(`[follows] ${login || twitchId}: la suscripción de follows no estaba activa → ${rec.status === 'ok' ? 'reactivada' : 'Twitch no la aceptó: ' + (f?.message || '?')}`);
  } catch (e) { console.error('[follows]', e.message); }
  return rec.status;
}
// Notas de voz del último día, en memoria: los paneles preguntan cada pocos segundos. vozRest las olvida cuando algo cambia.
function voiceRows(u) {
  return ttlCache('voz24:' + u, 60000, () => vozRest('GET', `streamer=eq.${u}&status=in.(pending,approved)&created_at=gte.${encodeURIComponent(new Date(Date.now() - 24 * 3600e3).toISOString())}&order=created_at.desc&limit=15`));
}
async function actVoiceItems(u) {
  try {
    const rows = await voiceRows(u);
    return (rows || []).map(n => ({ id: 'v' + n.id, ts: n.decided_at || n.created_at, event: 'voice', status: n.status,
      data: { user: n.viewer_name || n.viewer_login, seconds: n.duration || null, message: n.text || null, can_replay: n.status === 'approved' && !!n.audio_path } }));
  } catch (e) { return []; }
}
app.get('/actividad/:username', (req, res) => res.sendFile(path.join(__dirname, 'actividad-dock.html')));
app.get('/api/actividad/:username', async (req, res) => {
  try {
    const s = await actAuth(req.params.username, req.query.k);
    if (!s) return res.status(403).json({ error: 'Link inválido: cópialo otra vez desde el dashboard' });
    const u = String(s.twitch_username).toLowerCase();
    const thanks = new Set(s.feature_flags?.act_thanks || []);
    const hist = (await alertHistoryOf(u)).map(h => ({ id: h.id, ts: h.ts, event: h.event === 'resub' ? 'sub' : h.event, data: { ...h.data, can_replay: true } }));
    const reds = (await redeemsOf(u).catch(() => [])).map(r => ({ id: r.id, ts: r.ts, event: 'redeem', data: { user: r.user, reward: r.reward, cost: r.cost, message: r.input || null, can_replay: false } }));
    const items = [...hist, ...(await actVoiceItems(u)), ...reds].sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, 40)
      .map(i => ({ ...i, thanked: thanks.has(i.id) }));
    const follows = followWatch.get(String(s.twitch_id))?.status || 'ok';
    ensureFollowSub(String(s.twitch_id), u).catch(() => {});
    res.set('Cache-Control', 'no-cache'); // si no cambió nada se contesta sin contenido (304)
    res.json({ channel: u, items, follows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/actividad/:username/replay', async (req, res) => {
  try {
    const s = await actAuth(req.params.username, req.body?.k);
    if (!s) return res.status(403).json({ error: 'Link inválido' });
    const u = String(s.twitch_username).toLowerCase(), id = String(req.body?.id || '');
    if (id.startsWith('v')) {
      const n = (await vozRest('GET', `id=eq.${encodeURIComponent(id.slice(1))}&streamer=eq.${u}&limit=1`))?.[0];
      if (!n || n.status !== 'approved' || !n.audio_path) return res.status(400).json({ error: 'Esa nota no se puede repetir' });
      const st = await vozStreamer(u);
      const sent = pushMediaAlert(u, { type: 'voice', url: vozPublicUrl(n.audio_path), name: n.viewer_name || n.viewer_login, text: n.text || '', kind: n.kind, volume: vozDefaults(st?.voice_config).volume ?? 90, brand: !isProPlan(effectivePlan(st)) });
      return res.json({ success: true, sent: !!sent });
    }
    const item = (await alertHistoryOf(u)).find(h => h.id === id);
    if (!item) return res.status(404).json({ error: 'Esa alerta ya no está en el historial' });
    const d = { ...item.data, event: item.event };
    // Igual que el historial del dashboard: repetir solo la muestra otra vez (no suma al subatón ni a las metas)
    let sent = await sendBoxAlert(u, d, { force: true }).catch(() => null);
    if (sent === null && item.event === 'tip') sent = await pushMediaAlert(u, { type: 'tip', name: d.user, amount: d.amount, currency: d.currency, message: d.message, brand: !(await channelIsPro(u)) });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/actividad/:username/thanks', async (req, res) => {
  try {
    const s = await actAuth(req.params.username, req.body?.k);
    if (!s) return res.status(403).json({ error: 'Link inválido' });
    const id = String(req.body?.id || '').slice(0, 60);
    let list = (s.feature_flags?.act_thanks || []).filter(x => x !== id);
    if (req.body?.on) list = [id, ...list].slice(0, ACT_THANKS_MAX);
    await sbUpdate('streamers', { feature_flags: { ...(s.feature_flags || {}), act_thanks: list } }, { twitch_username: s.twitch_username });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Link del panel para el dashboard (crea la clave la primera vez) y para cambiarla si se filtró
app.get('/api/actividad-link', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,feature_flags');
    let key = s?.feature_flags?.act_key;
    if (!key || !/^[a-f0-9]{24}$/.test(key)) {
      key = crypto.randomBytes(12).toString('hex');
      await sbUpdate('streamers', { feature_flags: { ...(s?.feature_flags || {}), act_key: key } }, { twitch_id: req.session.user.id });
    }
    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json({ url: `${base}/actividad/${String(s.twitch_username).toLowerCase()}?k=${key}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/actividad-link/reset', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,feature_flags');
    const key = crypto.randomBytes(12).toString('hex');
    await sbUpdate('streamers', { feature_flags: { ...(s?.feature_flags || {}), act_key: key } }, { twitch_id: req.session.user.id });
    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json({ url: `${base}/actividad/${String(s.twitch_username).toLowerCase()}?k=${key}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ══════════════════════════════════════════
//  PANELES PARA OBS (chat y más): el streamer entra con Twitch desde el mismo panel con un código
//  (twitch.tv/activate), sin links secretos ni sesión del dashboard. Si no tenía cuenta de SilklyBot se le crea una
//  gratis con role 'dock' (approved=false → el bot NO entra a su chat hasta que entre al dashboard).
//  Cada panel conectado guarda su propio token de Twitch en la tabla dock_sessions (ver panel.sql).
//  Recomendado: app de Twitch aparte tipo "Pública" → TWITCH_DOCK_CLIENT_ID (no usa secreto).
// ══════════════════════════════════════════
const DOCK_CLIENT_ID = process.env.TWITCH_DOCK_CLIENT_ID || TWITCH_CLIENT_ID;
const DOCK_PUBLIC = !!process.env.TWITCH_DOCK_CLIENT_ID;
const TW_ID = process.env.TWITCH_ID_BASE || 'https://id.twitch.tv';
const TW_API = process.env.TWITCH_API_BASE || 'https://api.twitch.tv';
const DOCK_SCOPES = 'user:write:chat moderator:manage:chat_messages moderator:manage:banned_users moderator:read:followers moderator:manage:shoutouts clips:edit channel:manage:broadcast channel:manage:raids channel:manage:polls channel:manage:predictions user:read:emotes moderator:read:chatters moderator:manage:announcements moderator:manage:chat_settings user:read:follows';
// Si una sesión vieja no tiene alguno de estos, el panel le pide volver a entrar una vez
const DOCK_NEEDED = ['user:read:emotes', 'moderator:read:chatters', 'moderator:manage:announcements', 'moderator:manage:chat_settings'];
const DOCK_BOTS = ['muffetbot_', 'silklybot', 'silklybot_', 'nightbot', 'streamelements', 'moobot', 'fossabot', 'streamlabs', 'sery_bot', 'wizebot', 'soundalerts', 'kofistreambot'];
const dockPending = new Map();   // id → { device_code, exp, interval, last }
const dockStartHits = new Map(); // ip → [timestamps]
const dockSessCache = new Map(); // hash → { s, at }
const dockBadgeCache = new Map();
const dockHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const twForm = (o) => new URLSearchParams({ client_id: DOCK_CLIENT_ID, ...(DOCK_PUBLIC ? {} : { client_secret: TWITCH_SECRET }), ...o }).toString();

async function dockRest(method, qs, body, prefer) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/dock_sessions${qs ? '?' + qs : ''}`, {
    method, headers: { ...sbHeaders, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`dock_sessions ${r.status}: ${t.slice(0, 160)}`);
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
}

async function panelAuth(req, res, next) {
  try {
    const tok = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!/^[a-f0-9]{64}$/.test(tok)) return res.status(401).json({ error: 'login', message: 'Entra con Twitch otra vez' });
    const h = dockHash(tok);
    let c = dockSessCache.get(h);
    if (!c || Date.now() - c.at > 60e3) {
      const s = (await dockRest('GET', `token_hash=eq.${h}&limit=1`))?.[0];
      if (!s) { dockSessCache.delete(h); return res.status(401).json({ error: 'login', message: 'Tu sesión del panel se cerró. Entra con Twitch otra vez' }); }
      c = { s, at: Date.now() }; dockSessCache.set(h, c);
      if (!s.last_seen || Date.now() - new Date(s.last_seen).getTime() > 3600e3) dockRest('PATCH', `token_hash=eq.${h}`, { last_seen: new Date().toISOString() }).catch(() => {});
    }
    req.dock = c.s; req.dockHash = h;
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// Token de Twitch del panel, refrescado si venció (duran 4 h; el refresh de Twitch es de UN solo uso).
// Varias peticiones del mismo panel llegan a la vez: si todas refrescaban, la primera gastaba el refresh y las demás
// fallaban → el panel creía que lo habían sacado y pedía entrar otra vez. Ahora hay un solo refresh por sesión a la vez,
// y si Twitch dice que el refresh ya se usó, se relee la sesión de la base por si otro lo renovó primero.
const dockRefreshing = new Map(); // token_hash → promesa del refresh en curso
async function dockToken(req, force) {
  const s = req.dock;
  if (!force && s.access_token && s.expires_at && new Date(s.expires_at).getTime() - Date.now() > 120e3) return s.access_token;
  if (dockRefreshing.has(req.dockHash)) return dockRefreshing.get(req.dockHash);
  const p = (async () => {
    // ¿Otra petición ya lo renovó mientras tanto? (la caché pudo quedar vieja)
    const fresh = (await dockRest('GET', `token_hash=eq.${req.dockHash}&limit=1`).catch(() => null))?.[0];
    if (fresh && fresh.refresh_token !== s.refresh_token) {
      Object.assign(s, { access_token: fresh.access_token, refresh_token: fresh.refresh_token, expires_at: fresh.expires_at });
      if (!force && new Date(fresh.expires_at).getTime() - Date.now() > 120e3) return s.access_token;
    }
    if (!s.refresh_token) return null;
    let r, d;
    try {
      r = await fetch(`${TW_ID}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: twForm({ grant_type: 'refresh_token', refresh_token: s.refresh_token }), signal: AbortSignal.timeout(10000) });
      d = await r.json().catch(() => ({}));
    } catch (e) { return 'temp'; } // Twitch no respondió: no es motivo para sacar al usuario
    if (!d.access_token) {
      if (r.status >= 500 || r.status === 429) return 'temp';
      console.error('[panel] no se pudo refrescar:', d.message || r.status);
      return null;
    }
    const upd = { access_token: d.access_token, refresh_token: d.refresh_token || s.refresh_token, expires_at: new Date(Date.now() + (d.expires_in || 14000) * 1000).toISOString() };
    Object.assign(s, upd);
    dockSessCache.set(req.dockHash, { s, at: Date.now() });
    await dockRest('PATCH', `token_hash=eq.${req.dockHash}`, upd).catch(e => console.error('[panel]', e.message));
    return s.access_token;
  })().finally(() => dockRefreshing.delete(req.dockHash));
  dockRefreshing.set(req.dockHash, p);
  return p;
}

async function dockHelix(req, method, pathQs, body) {
  for (let i = 0; i < 2; i++) {
    const tok = await dockToken(req, i === 1);
    if (tok === 'temp') return { status: 503, data: { message: 'Twitch no respondió, intenta en unos segundos' } };
    if (!tok) return { status: 401, data: { message: 'Twitch cerró la sesión del panel. Entra otra vez.' }, relogin: true };
    const r = await fetch(`${TW_API}/helix/${pathQs}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Client-Id': DOCK_CLIENT_ID, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    if (r.status === 401 && i === 0) continue;
    if (method !== 'GET' && /^(channels|polls|predictions)/.test(pathQs)) _ttlCache.delete('estado:' + req.dock.twitch_id);
    const t = await r.text();
    let data = null; try { data = t ? JSON.parse(t) : null; } catch (e) {}
    return { status: r.status, data };
  }
}
const helixMsg = (x) => {
  const m = String(x?.data?.message || '');
  if (x.status === 401) return 'Twitch cerró la sesión del panel. Entra otra vez.';
  if (x.status === 403) return 'Falta un permiso de Twitch. Cierra sesión en el panel y entra otra vez.';
  if (x.status === 429) return 'Vas muy rápido, espera unos segundos.';
  return m || `Twitch respondió ${x.status}`;
};

// Crear la cuenta gratis si entra al panel sin haber usado SilklyBot nunca (sin bot en el chat hasta que entre al dashboard)
async function dockEnsureStreamer(u) {
  let st = await sbSelect('streamers', { twitch_id: u.id }, 'id,twitch_id,twitch_username,role');
  if (st) {
    if (st.twitch_username !== u.login) await sbUpdate('streamers', { twitch_username: u.login }, { twitch_id: u.id }).catch(() => {});
    return st;
  }
  st = await sbInsert('streamers', {
    twitch_id: u.id, twitch_username: u.login,
    bot_prompt: `Eres Muffet, una araña consejera con corona. Eres la consejera y asistente del canal de ${u.display_name}. Los viewers son "súbditos" o "dearies". Hablas en español, eres coqueta y misteriosa. Usas emojis 🕷️ 👑 ♥. Respuestas cortas (máximo 2 oraciones).`,
    commands: { '!miel': '🍯 ¡Miel fresca para todos! ♥', '!muffet': '🕷️ ¡Soy Muffet, consejera del canal! 👑♥', '!redes': '👑 ¡Síguenos en redes! 🕷️♥' },
    auto_messages: ['👑 ¡Recuerden seguir el canal! 🕷️♥', '🕷️ ¡Usa !ask para preguntarme! ♥'],
    ai_enabled: true, mod_enabled: false, banned_words: [], warn_message: '⚠️ Cuidado, dearie~ 🕷️',
    role: 'dock', approved: false,
  });
  if (process.env.DISCORD_WEBHOOK_URL) {
    discordPost(process.env.DISCORD_WEBHOOK_URL, { embeds: [{
      title: '🧩 Nuevo usuario del panel de OBS', description: `**${u.display_name}** entró al panel de chat (todavía sin el bot en su chat)`, color: 0x8b5cf6,
      fields: [{ name: 'Canal', value: `[twitch.tv/${u.login}](https://twitch.tv/${u.login})`, inline: true }], timestamp: new Date().toISOString() }] });
  }
  return st;
}

app.get('/panel/chat', (req, res) => res.sendFile(path.join(__dirname, 'chat-dock.html')));

app.post('/api/panel/login/start', async (req, res) => {
  try {
    const ip = proteccion.quien(req), now = Date.now();
    const hits = (dockStartHits.get(ip) || []).filter(t => now - t < 600e3);
    if (hits.length >= 10) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
    hits.push(now); dockStartHits.set(ip, hits);
    for (const [k, v] of dockPending) if (v.exp < now) dockPending.delete(k);
    if (dockPending.size > 500) return res.status(503).json({ error: 'Muchos logins a la vez, intenta en un minuto' });
    const r = await fetch(`${TW_ID}/oauth2/device`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: DOCK_CLIENT_ID, scopes: DOCK_SCOPES }).toString(), signal: AbortSignal.timeout(10000) });
    const d = await r.json().catch(() => ({}));
    if (!d.device_code) { console.error('[panel] device:', r.status, d.message); return res.status(502).json({ error: 'Twitch no respondió. Intenta de nuevo.' }); }
    const id = crypto.randomBytes(16).toString('hex');
    dockPending.set(id, { device_code: d.device_code, exp: now + (d.expires_in || 1800) * 1000, interval: Math.max(5, d.interval || 5), last: 0 });
    res.json({ id, code: d.user_code, uri: d.verification_uri || 'https://www.twitch.tv/activate', expires_in: d.expires_in || 1800, interval: Math.max(5, d.interval || 5) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/login/poll', async (req, res) => {
  try {
    const p = dockPending.get(String(req.body?.id || ''));
    if (!p || p.exp < Date.now()) return res.status(410).json({ error: 'El código venció. Pide uno nuevo.' });
    if (Date.now() - p.last < (p.interval - 1) * 1000) return res.json({ pending: true });
    p.last = Date.now();
    const r = await fetch(`${TW_ID}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: twForm({ scopes: DOCK_SCOPES, device_code: p.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), signal: AbortSignal.timeout(10000) });
    const d = await r.json().catch(() => ({}));
    if (!d.access_token) {
      const m = String(d.message || '');
      if (/pending/i.test(m)) return res.json({ pending: true });
      if (/slow/i.test(m)) { p.interval += 5; return res.json({ pending: true }); }
      dockPending.delete(req.body.id);
      return res.status(400).json({ error: /denied/i.test(m) ? 'Cancelaste el permiso en Twitch.' : 'El código ya no sirve. Pide uno nuevo.' });
    }
    dockPending.delete(req.body.id);
    const ur = await fetch(`${TW_API}/helix/users`, { headers: { Authorization: `Bearer ${d.access_token}`, 'Client-Id': DOCK_CLIENT_ID }, signal: AbortSignal.timeout(10000) });
    const u = (await ur.json().catch(() => ({})))?.data?.[0];
    if (!u) return res.status(502).json({ error: 'Twitch no devolvió tu cuenta. Intenta de nuevo.' });
    const st = await dockEnsureStreamer(u);
    if (st?.role === 'blocked') return res.status(403).json({ error: 'Esta cuenta no puede usar SilklyBot.' });
    const token = crypto.randomBytes(32).toString('hex');
    await dockRest('POST', '', { token_hash: dockHash(token), twitch_id: u.id, twitch_login: u.login, display_name: u.display_name, avatar: u.profile_image_url,
      access_token: d.access_token, refresh_token: d.refresh_token, expires_at: new Date(Date.now() + (d.expires_in || 14000) * 1000).toISOString(),
      scopes: (Array.isArray(d.scope) ? d.scope : String(d.scope || '').split(' ')).join(' '), last_seen: new Date().toISOString() });
    res.json({ token, user: { login: u.login, display: u.display_name, avatar: u.profile_image_url } });
  } catch (e) { console.error('[panel] poll:', e.message); res.status(500).json({ error: 'Error del servidor, intenta de nuevo' }); }
});

app.post('/api/panel/logout', panelAuth, async (req, res) => {
  try {
    const tok = req.dock.access_token;
    await dockRest('DELETE', `token_hash=eq.${req.dockHash}`);
    dockSessCache.delete(req.dockHash);
    if (tok) fetch(`${TW_ID}/oauth2/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: DOCK_CLIENT_ID, token: tok }).toString() }).catch(() => {});
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const botIn = (st) => !!st?.approved && st.feature_flags?.bot_off !== true; // ¿tiene el bot en su chat?
app.get('/api/panel/me', panelAuth, async (req, res) => {
  try {
    const st = await sbSelect('streamers', { twitch_id: req.dock.twitch_id }, 'twitch_username,approved,role,feature_flags,plan,plan_expires_at,custom_bot_username');
    const bots = [...DOCK_BOTS]; if (st?.custom_bot_username) bots.push(String(st.custom_bot_username).toLowerCase());
    if (process.env.MAIN_BOT_LOGIN) bots.push(String(process.env.MAIN_BOT_LOGIN).toLowerCase());
    res.set('Cache-Control', 'no-store');
    const have = String(req.dock.scopes || '').split(' ');
    res.json({ id: req.dock.twitch_id, login: req.dock.twitch_login, display: req.dock.display_name, avatar: req.dock.avatar,
      need_relogin: DOCK_NEEDED.some(x => !have.includes(x)),
      bot_active: botIn(st), pro: isProPlan(effectivePlan(st)), bots: [...new Set(bots)],
      shortcuts: Array.isArray(st?.feature_flags?.dock_shortcuts) ? st.feature_flags.dock_shortcuts : ['!discord', '!redes'] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/chat/send', panelAuth, async (req, res) => {
  try {
    const text = String(req.body?.text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'Escribe algo primero' });
    const body = { broadcaster_id: req.dock.twitch_id, sender_id: req.dock.twitch_id, message: text };
    if (/^[a-f0-9-]{36}$/.test(String(req.body?.reply_to || ''))) body.reply_parent_message_id = req.body.reply_to;
    const x = await dockHelix(req, 'POST', 'chat/messages', body);
    if (x.status >= 300) return res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
    const m = x.data?.data?.[0];
    if (m && m.is_sent === false) return res.status(400).json({ error: m.drop_reason?.message || 'Twitch no envió el mensaje' });
    res.json({ success: true, id: m?.message_id || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/mod', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, a = String(req.body?.action || '');
    let uid = String(req.body?.user_id || ''), mid = String(req.body?.message_id || '');
    // Comandos escritos en el chat (/ban usuario...) mandan el nombre en vez del id
    if (!uid && req.body?.login) {
      const u = await accUserId(req, req.body.login);
      if (!u) return res.status(400).json({ error: `No encontré a "${String(req.body.login).replace(/^@/, '').slice(0, 25)}" en Twitch` });
      uid = u.id;
    }
    if (uid && !/^\d{1,20}$/.test(uid)) return res.status(400).json({ error: 'Usuario inválido' });
    if (uid === me) return res.status(400).json({ error: 'No te puedes moderar a ti mismo' });
    let x;
    if (a === 'clear') {
      x = await dockHelix(req, 'DELETE', `moderation/chat?broadcaster_id=${me}&moderator_id=${me}`);
    } else if (a === 'delete') {
      if (!/^[a-f0-9-]{36}$/.test(mid)) return res.status(400).json({ error: 'Mensaje inválido' });
      x = await dockHelix(req, 'DELETE', `moderation/chat?broadcaster_id=${me}&moderator_id=${me}&message_id=${mid}`);
    } else if (a === 'timeout' || a === 'ban') {
      if (!uid) return res.status(400).json({ error: 'Falta el usuario' });
      const data = { user_id: uid, reason: String(req.body?.reason || 'Panel de SilklyBot').slice(0, 200) };
      if (a === 'timeout') data.duration = Math.min(1209600, Math.max(1, parseInt(req.body?.duration, 10) || 600));
      x = await dockHelix(req, 'POST', `moderation/bans?broadcaster_id=${me}&moderator_id=${me}`, { data });
    } else if (a === 'unban') {
      if (!uid) return res.status(400).json({ error: 'Falta el usuario' });
      x = await dockHelix(req, 'DELETE', `moderation/bans?broadcaster_id=${me}&moderator_id=${me}&user_id=${uid}`);
    } else if (a === 'shoutout') {
      if (!uid) return res.status(400).json({ error: 'Falta el usuario' });
      x = await dockHelix(req, 'POST', `chat/shoutouts?from_broadcaster_id=${me}&to_broadcaster_id=${uid}&moderator_id=${me}`);
    } else return res.status(400).json({ error: 'Acción desconocida' });
    if (x.status >= 300) return res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fotos de perfil (y fecha de creación de la cuenta) de quienes escriben, para el chat y la tarjeta. Caché de 6 h.
const dockUserCache = new Map();
async function dockUsers(req, logins) {
  const out = {}, miss = [];
  for (const l of logins) { const c = dockUserCache.get(l); if (c && Date.now() - c.at < 6 * 3600e3) out[l] = c.u; else miss.push(l); }
  for (let i = 0; i < miss.length; i += 100) {
    const part = miss.slice(i, i + 100);
    const x = await dockHelix(req, 'GET', 'users?' + part.map(l => 'login=' + encodeURIComponent(l)).join('&'));
    (x?.data?.data || []).forEach(u => {
      // Foto chica (70x70): Twitch la da en 300x300 y el panel la muestra a 18-38 px; 300x300 decodificada ocupa ~360 KB por persona
      const v = { avatar: u.profile_image_url ? String(u.profile_image_url).replace(/-profile_image-\d+x\d+\./, '-profile_image-70x70.') : null, display: u.display_name, created_at: u.created_at || null };
      dockUserCache.set(u.login, { at: Date.now(), u: v }); out[u.login] = v;
    });
  }
  if (dockUserCache.size > 20000) dockUserCache.clear();
  return out;
}
app.get('/api/panel/users', panelAuth, async (req, res) => {
  try {
    const logins = [...new Set(String(req.query.logins || '').toLowerCase().split(',').filter(l => /^[a-z0-9_]{1,25}$/.test(l)))].slice(0, 100);
    res.json(logins.length ? await dockUsers(req, logins) : {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Tarjeta del viewer: puntos de SilklyBot, desde cuándo sigue y notas de voz
app.get('/api/panel/viewer', panelAuth, async (req, res) => {
  try {
    const login = String(req.query.login || '').toLowerCase(), uid = String(req.query.id || '');
    if (!/^[a-z0-9_]{1,25}$/.test(login)) return res.status(400).json({ error: 'Usuario inválido' });
    const ch = String(req.dock.twitch_login).toLowerCase();
    const st = await sbSelect('streamers', { twitch_id: req.dock.twitch_id }, 'approved,feature_flags,viewer_points');
    const out = { login, bot_active: botIn(st), points: null, follow_since: null, voice_notes: 0 };
    const jobs = [];
    if (botIn(st)) jobs.push(vozBotPoints(ch, login, 0, 'panel').then(r => { out.points = r?.ok ? r.balance : (Number(st?.viewer_points?.[login]) || 0); out.points_name = r?.name || 'puntos'; }));
    if (/^\d{1,20}$/.test(uid)) jobs.push(dockHelix(req, 'GET', `channels/followers?broadcaster_id=${req.dock.twitch_id}&user_id=${uid}`)
      .then(x => { out.follow_since = x.data?.data?.[0]?.followed_at || null; out.follows = x.status < 300 ? !!out.follow_since : null; }).catch(() => {}));
    jobs.push(vozRest('GET', `streamer=eq.${ch}&viewer_login=eq.${login}&status=in.(pending,approved)&select=id&limit=200`)
      .then(r => { out.voice_notes = (r || []).length; }).catch(() => {}));
    jobs.push(dockUsers(req, [login]).then(m => { out.avatar = m[login]?.avatar || null; out.created_at = m[login]?.created_at || null; }).catch(() => {}));
    await Promise.all(jobs);
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/points', panelAuth, async (req, res) => {
  try {
    const login = String(req.body?.login || '').toLowerCase(), delta = parseInt(req.body?.delta, 10);
    if (!/^[a-z0-9_]{1,25}$/.test(login) || !Number.isFinite(delta) || !delta || Math.abs(delta) > 1e6) return res.status(400).json({ error: 'Cantidad inválida' });
    const st = await sbSelect('streamers', { twitch_id: req.dock.twitch_id }, 'approved,feature_flags');
    if (!botIn(st)) return res.status(400).json({ error: 'Activa el bot en el dashboard para usar los puntos' });
    const r = await vozBotPoints(String(req.dock.twitch_login).toLowerCase(), login, delta, 'panel');
    if (!r?.ok) return res.status(400).json({ error: r?.error === 'insufficient' ? `Solo tiene ${r.balance} puntos` : r?.error === 'disabled' ? 'Los puntos están apagados en tu dashboard' : 'El bot no respondió, intenta en un momento' });
    res.json({ success: true, balance: r.balance ?? null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Eventos que no llegan por el chat de Twitch: follows, propinas y notas de voz (los subs, bits y raids salen del chat mismo)
app.get('/api/panel/eventos', panelAuth, async (req, res) => {
  try {
    const u = String(req.dock.twitch_login).toLowerCase();
    const hist = (await alertHistoryOf(u).catch(() => [])).filter(h => ['follow', 'tip'].includes(h.event))
      .map(h => ({ id: h.id, ts: h.ts, event: h.event, data: { user: h.data?.user, amount: h.data?.amount, currency: h.data?.currency, message: h.data?.message } }));
    const voice = (await actVoiceItems(u)).map(v => ({ ...v, data: { ...v.data } }));
    const notes = voice.length ? await voiceRows(u).catch(() => []) : [];
    for (const v of voice) { const n = (notes || []).find(x => 'v' + x.id === v.id); v.data.audio = n?.status === 'approved' ? vozPublicUrl(n.audio_path) : null; }
    res.set('Cache-Control', 'no-cache');
    const reds = (await redeemsOf(u).catch(() => [])).map(r => ({ id: r.id, ts: r.ts, event: 'redeem', data: { user: r.user, reward: r.reward, cost: r.cost, message: r.input || null } }));
    res.json({ items: [...hist, ...voice, ...reds].sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, 30) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/shortcuts', panelAuth, async (req, res) => {
  try {
    const list = (Array.isArray(req.body?.list) ? req.body.list : []).map(x => String(x || '').replace(/[\r\n<>]/g, '').trim().slice(0, 200)).filter(Boolean).slice(0, 12);
    const st = await sbSelect('streamers', { twitch_id: req.dock.twitch_id }, 'feature_flags');
    await sbUpdate('streamers', { feature_flags: { ...(st?.feature_flags || {}), dock_shortcuts: list } }, { twitch_id: req.dock.twitch_id });
    res.json({ success: true, list });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Emotes para el selector y para dibujarlos en el chat: los de Twitch que puede usar el streamer
// (su canal, globales y los de canales donde es sub; esto último necesita el permiso user:read:emotes)
// y los de 7TV, BTTV y FFZ del canal + globales. Caché de 10 min por canal.
const EMO_7TV = process.env.EMOTES_7TV_BASE || 'https://7tv.io';
const EMO_BTTV = process.env.EMOTES_BTTV_BASE || 'https://api.betterttv.net';
const EMO_FFZ = process.env.EMOTES_FFZ_BASE || 'https://api.frankerfacez.com';
const dockEmoteCache = new Map();
const twEmoteUrl = (e) => `https://static-cdn.jtvnw.net/emoticons/v2/${e.id}/${(e.format || []).includes('animated') ? 'animated' : 'static'}/dark/1.0`;
// Listas de emotes: si un servicio falla se usa la última que respondió. miss.n cuenta las que faltan de verdad (un 404 es "este canal no lo usa")
const emoLastGood = new Map();
async function getJson(url, miss) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) { const d = await r.json(); emoLastGood.set(url, d); if (emoLastGood.size > 300) emoLastGood.delete(emoLastGood.keys().next().value); return d; }
      if (r.status === 404) return null;
    } catch (e) {}
  }
  if (emoLastGood.has(url)) return emoLastGood.get(url);
  if (miss) miss.n++;
  return null;
}
async function thirdPartyEmotes(twitchId, miss) {
  const out = [], add = (src, name, url) => { if (name && url && !out.some(x => x.name === name)) out.push({ src, name: String(name).slice(0, 60), url }); };
  const [s7, s7g, bt, btg, ff, ffg] = await Promise.all([
    getJson(`${EMO_7TV}/v3/users/twitch/${twitchId}`, miss), getJson(`${EMO_7TV}/v3/emote-sets/global`, miss),
    getJson(`${EMO_BTTV}/3/cached/users/twitch/${twitchId}`, miss), getJson(`${EMO_BTTV}/3/cached/emotes/global`, miss),
    getJson(`${EMO_FFZ}/v1/room/id/${twitchId}`, miss), getJson(`${EMO_FFZ}/v1/set/global`, miss),
  ]);
  const s7add = (list, g) => (list || []).forEach(e => { const host = e?.data?.host?.url; if (host) add('7tv' + g, e.name, `https:${host}/1x.webp`); });
  s7add(s7?.emote_set?.emotes, ''); s7add(s7g?.emotes, 'g');
  [...(bt?.channelEmotes || []), ...(bt?.sharedEmotes || [])].forEach(e => add('bttv', e.code, `https://cdn.betterttv.net/emote/${e.id}/1x`));
  (Array.isArray(btg) ? btg : []).forEach(e => add('bttvg', e.code, `https://cdn.betterttv.net/emote/${e.id}/1x`));
  const ffAdd = (sets, g) => Object.values(sets || {}).forEach(set => (set.emoticons || []).forEach(e => { const u = e.urls?.['1']; if (u) add('ffz' + g, e.name, u.startsWith('//') ? 'https:' + u : u); }));
  ffAdd(ff?.sets, '');
  if (ffg) ffAdd(Object.fromEntries(Object.entries(ffg.sets || {}).filter(([k]) => (ffg.default_sets || []).map(String).includes(String(k)))), 'g');
  return out;
}
app.get('/api/panel/emotes', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, hasScope = String(req.dock.scopes || '').split(' ').includes('user:read:emotes');
    const key = me + (hasScope ? ':u' : ':c'), c = dockEmoteCache.get(key);
    if (c && Date.now() - c.at < 600e3 && !req.query.fresh) return res.json(c.data);
    const twitch = [];
    const push = (e, group) => { if (e?.id && e?.name && !twitch.some(x => x.name === e.name)) twitch.push({ name: e.name, url: twEmoteUrl(e), group }); };
    if (hasScope) {
      let after = '', pages = 0;
      do {
        const x = await dockHelix(req, 'GET', `chat/emotes/user?user_id=${me}${after ? '&after=' + encodeURIComponent(after) : ''}`);
        if (x.status >= 300) break;
        (x.data?.data || []).forEach(e => push(e, e.owner_id === me ? 'canal' : /^(globals|smilies|hypetrain|limitedtime|rewards|twofactor|prime|turbo)$/.test(e.emote_type) || e.owner_id === '0' ? 'twitch' : 'subs'));
        after = x.data?.pagination?.cursor || '';
      } while (after && ++pages < 15);
    }
    if (!twitch.length) {
      const [ch, gl] = await Promise.all([dockHelix(req, 'GET', `chat/emotes?broadcaster_id=${me}`), dockHelix(req, 'GET', 'chat/emotes/global')]);
      (ch.data?.data || []).forEach(e => push(e, 'canal')); (gl.data?.data || []).forEach(e => push(e, 'twitch'));
    }
    const miss = { n: 0 }, third = await thirdPartyEmotes(me, miss);
    const data = { twitch, third, need_relogin: !hasScope, partial: miss.n > 0 };
    dockEmoteCache.set(key, { at: miss.n ? Date.now() - 585e3 : Date.now(), data }); // incompleta: vale solo 15 s
    res.set('Cache-Control', 'no-store');
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Mensaje fijado (Twitch: PUT/GET/DELETE chat/pins; usa moderator:manage:chat_messages, que el panel ya tenía) ──
app.get('/api/panel/pin', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    const x = await dockHelix(req, 'GET', `chat/pins?broadcaster_id=${me}&moderator_id=${me}`);
    if (x.status >= 300) return res.json({ pin: null });
    const p = x.data?.data?.[0];
    res.set('Cache-Control', 'no-store');
    res.json({ pin: p ? { message_id: p.message_id, user: p.sender_user_name || p.sender_user_login, login: p.sender_user_login, text: p.message?.text || '', ends_at: p.ends_at || null } : null });
  } catch (e) { res.json({ pin: null }); }
});
app.post('/api/panel/pin', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, mid = String(req.body?.message_id || '');
    if (!/^[a-f0-9-]{36}$/.test(mid)) return res.status(400).json({ error: 'Mensaje inválido' });
    let x;
    if (req.body?.unpin) x = await dockHelix(req, 'DELETE', `chat/pins?broadcaster_id=${me}&moderator_id=${me}&message_id=${mid}`);
    else {
      const d = parseInt(req.body?.duration, 10);
      const dur = d > 0 ? `&duration_seconds=${Math.min(1800, Math.max(30, d))}` : '';
      x = await dockHelix(req, 'PUT', `chat/pins?broadcaster_id=${me}&moderator_id=${me}&message_id=${mid}${dur}`);
    }
    if (x.status >= 300) return res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Quién está en el chat (Twitch: chat/chatters, permiso moderator:read:chatters). Caché de 30 s por canal ──
const dockChattersCache = new Map();
app.get('/api/panel/chatters', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, c = dockChattersCache.get(me);
    res.set('Cache-Control', 'no-store');
    if (c && Date.now() - c.at < 30e3) return res.json(c.data);
    const list = []; let after = '', total = 0;
    for (let page = 0; page < 5; page++) {
      const x = await dockHelix(req, 'GET', `chat/chatters?broadcaster_id=${me}&moderator_id=${me}&first=1000${after ? '&after=' + encodeURIComponent(after) : ''}`);
      if (x.status === 401 || x.status === 403) return res.json({ need_relogin: true, total: 0, list: [] });
      if (x.status >= 300) break;
      total = x.data?.total ?? total;
      (x.data?.data || []).forEach(u => list.push({ id: u.user_id, login: u.user_login, name: u.user_name }));
      after = x.data?.pagination?.cursor || ''; if (!after) break;
    }
    const data = { total: total || list.length, list };
    dockChattersCache.set(me, { at: Date.now(), data });
    if (dockChattersCache.size > 2000) dockChattersCache.clear();
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Anuncio de color (Twitch: chat/announcements, permiso moderator:manage:announcements) ──
app.post('/api/panel/anuncio', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    const message = String(req.body?.message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
    if (!message) return res.status(400).json({ error: 'Escribe el anuncio primero' });
    const color = ['blue', 'green', 'orange', 'purple', 'primary'].includes(req.body?.color) ? req.body.color : 'primary';
    const x = await dockHelix(req, 'POST', `chat/announcements?broadcaster_id=${me}&moderator_id=${me}`, { message, color });
    if (x.status >= 300) return res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Modos del chat: lento, solo seguidores, solo subs, solo emotes (Twitch: chat/settings, permiso moderator:manage:chat_settings) ──
app.get('/api/panel/modos', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    const x = await dockHelix(req, 'GET', `chat/settings?broadcaster_id=${me}`);
    const d = x.data?.data?.[0] || {};
    res.set('Cache-Control', 'no-store');
    res.json({ slow: !!d.slow_mode, slow_wait: d.slow_mode_wait_time || 0, followers: !!d.follower_mode, followers_min: d.follower_mode_duration ?? 0, subs: !!d.subscriber_mode, emotes: !!d.emote_mode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/panel/modos', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, b = req.body || {}, body = {};
    if (b.slow != null) { body.slow_mode = !!b.slow; if (b.slow) body.slow_mode_wait_time = Math.min(120, Math.max(3, parseInt(b.slow_wait, 10) || 30)); }
    if (b.followers != null) { body.follower_mode = !!b.followers; if (b.followers) body.follower_mode_duration = Math.min(129600, Math.max(0, parseInt(b.followers_min, 10) || 10)); }
    if (b.subs != null) body.subscriber_mode = !!b.subs;
    if (b.emotes != null) body.emote_mode = !!b.emotes;
    if (!Object.keys(body).length) return res.status(400).json({ error: 'Nada que cambiar' });
    const x = await dockHelix(req, 'PATCH', `chat/settings?broadcaster_id=${me}&moderator_id=${me}`, body);
    if (x.status >= 300) return res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Insignias (sub, mod, VIP...) del canal y globales, para dibujarlas en el chat. Caché de 6 h por canal.
app.get('/api/panel/badges', panelAuth, async (req, res) => {
  try {
    const key = req.dock.twitch_id, c = dockBadgeCache.get(key);
    if (c && Date.now() - c.at < 6 * 3600e3) return res.json(c.map);
    const map = {};
    const add = (x) => (x?.data?.data || []).forEach(set => (set.versions || []).forEach(v => { map[`${set.set_id}/${v.id}`] = v.image_url_1x; }));
    add(await dockHelix(req, 'GET', 'chat/badges/global'));
    add(await dockHelix(req, 'GET', `chat/badges?broadcaster_id=${key}`));
    if (Object.keys(map).length) dockBadgeCache.set(key, { at: Date.now(), map });
    res.json(map);
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ══════════════════════════════════════════
//  PANEL DE ACCIONES RÁPIDAS (/panel/acciones): clip, marcador, título y categoría (con atajos por juego),
//  shoutout, raid, encuestas y predicciones. Usa la misma sesión que el panel de chat (dock_sessions).
//  El bitrate y los frames perdidos los lee la página directo de OBS (obs-websocket), no pasan por aquí.
// ══════════════════════════════════════════
app.get('/panel/acciones', (req, res) => res.sendFile(path.join(__dirname, 'acciones-dock.html')));
const accFail = (res, x) => res.status(x.relogin ? 401 : 400).json({ error: helixMsg(x), relogin: !!x.relogin });
const accClean = (v, max) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
async function accUserId(req, login) {
  const l = String(login || '').replace(/^@/, '').toLowerCase().trim();
  if (!/^[a-z0-9_]{1,25}$/.test(l)) return null;
  const x = await dockHelix(req, 'GET', `users?login=${l}`);
  const u = x.data?.data?.[0];
  return u ? { id: u.id, login: u.login, display: u.display_name } : null;
}

app.get('/api/panel/acciones/estado', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    // El panel del chat y el de acciones preguntan lo mismo a la vez: se comparte la respuesta de Twitch unos segundos
    const [st, ch, po, pr] = await ttlCache('estado:' + me, 5000, () => Promise.all([
      dockHelix(req, 'GET', `streams?user_id=${me}`),
      dockHelix(req, 'GET', `channels?broadcaster_id=${me}`),
      dockHelix(req, 'GET', `polls?broadcaster_id=${me}&first=1`),
      dockHelix(req, 'GET', `predictions?broadcaster_id=${me}&first=1`),
    ]));
    if (ch.relogin) { _ttlCache.delete('estado:' + me); return accFail(res, ch); }
    const row = await liveRow(req.dock.twitch_login).catch(() => null);
    const s = st.data?.data?.[0], c = ch.data?.data?.[0];
    const poll = po.data?.data?.[0], pred = pr.data?.data?.[0];
    res.set('Cache-Control', 'no-store');
    res.json({
      live: !!s, started_at: s?.started_at || null, viewers: s?.viewer_count ?? null,
      title: c?.title || '', game_id: c?.game_id || '', game_name: c?.game_name || '',
      poll: poll && poll.status === 'ACTIVE' ? { id: poll.id, title: poll.title, ends: new Date(new Date(poll.started_at).getTime() + poll.duration * 1000).toISOString(),
        choices: (poll.choices || []).map(x => ({ title: x.title, votes: x.votes || 0 })) } : null,
      polls_ok: po.status < 300,
      prediction: pred && ['ACTIVE', 'LOCKED'].includes(pred.status) ? { id: pred.id, title: pred.title, status: pred.status,
        locks: new Date(new Date(pred.created_at).getTime() + pred.prediction_window * 1000).toISOString(),
        outcomes: (pred.outcomes || []).map(o => ({ id: o.id, title: o.title, color: o.color, users: o.users || 0, points: o.channel_points || 0 })) } : null,
      predictions_ok: pr.status < 300,
      presets: Array.isArray(row?.feature_flags?.dock_presets) ? row.feature_flags.dock_presets : [],
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/clip', panelAuth, async (req, res) => {
  try {
    const x = await dockHelix(req, 'POST', `clips?broadcaster_id=${req.dock.twitch_id}`);
    if (x.status === 404) return res.status(400).json({ error: 'Solo se pueden hacer clips cuando estás en vivo' });
    if (x.status >= 300) return accFail(res, x);
    const id = x.data?.data?.[0]?.id;
    res.json({ success: true, url: id ? `https://clips.twitch.tv/${id}` : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/marcador', panelAuth, async (req, res) => {
  try {
    const x = await dockHelix(req, 'POST', 'streams/markers', { user_id: req.dock.twitch_id, description: accClean(req.body?.description, 140) || 'Marcador del panel de SilklyBot' });
    if (x.status === 404) return res.status(400).json({ error: 'Los marcadores solo funcionan en vivo' });
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true, at: x.data?.data?.[0]?.position_seconds ?? null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/panel/acciones/categorias', panelAuth, async (req, res) => {
  try {
    const q = accClean(req.query.q, 60);
    if (!q) return res.json([]);
    const x = await dockHelix(req, 'GET', `search/categories?query=${encodeURIComponent(q)}&first=8`);
    res.json((x.data?.data || []).map(g => ({ id: g.id, name: g.name, art: String(g.box_art_url || '').replace('{width}', '36').replace('{height}', '48').replace(/-\d+x\d+\./, '-36x48.') })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/canal', panelAuth, async (req, res) => {
  try {
    const body = {};
    if (req.body?.title != null) { body.title = accClean(req.body.title, 140); if (!body.title) return res.status(400).json({ error: 'El título no puede quedar vacío' }); }
    if (req.body?.game_id != null) { if (!/^\d{0,20}$/.test(String(req.body.game_id))) return res.status(400).json({ error: 'Categoría inválida' }); body.game_id = String(req.body.game_id); }
    if (!Object.keys(body).length) return res.status(400).json({ error: 'Nada que guardar' });
    const x = await dockHelix(req, 'PATCH', `channels?broadcaster_id=${req.dock.twitch_id}`, body);
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/presets', panelAuth, async (req, res) => {
  try {
    const list = (Array.isArray(req.body?.list) ? req.body.list : []).slice(0, 12).map(p => ({
      name: accClean(p?.name, 30), title: accClean(p?.title, 140), game_id: /^\d{0,20}$/.test(String(p?.game_id || '')) ? String(p?.game_id || '') : '', game_name: accClean(p?.game_name, 80),
    })).filter(p => p.name && (p.title || p.game_id));
    const st = await sbSelect('streamers', { twitch_id: req.dock.twitch_id }, 'feature_flags');
    await sbUpdate('streamers', { feature_flags: { ...(st?.feature_flags || {}), dock_presets: list } }, { twitch_id: req.dock.twitch_id });
    res.json({ success: true, list });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/shoutout', panelAuth, async (req, res) => {
  try {
    const u = await accUserId(req, req.body?.login);
    if (!u) return res.status(400).json({ error: 'No encontré ese usuario en Twitch' });
    if (u.id === req.dock.twitch_id) return res.status(400).json({ error: 'No te puedes dar shoutout a ti mismo' });
    const me = req.dock.twitch_id;
    const x = await dockHelix(req, 'POST', `chat/shoutouts?from_broadcaster_id=${me}&to_broadcaster_id=${u.id}&moderator_id=${me}`);
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true, display: u.display });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/raid', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    if (req.body?.cancel) {
      const x = await dockHelix(req, 'DELETE', `raids?broadcaster_id=${me}`);
      if (x.status >= 300) return accFail(res, x);
      return res.json({ success: true });
    }
    const u = await accUserId(req, req.body?.login);
    if (!u) return res.status(400).json({ error: 'No encontré ese canal en Twitch' });
    const x = await dockHelix(req, 'POST', `raids?from_broadcaster_id=${me}&to_broadcaster_id=${u.id}`);
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true, display: u.display, from: req.dock.twitch_login });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A quién mandarle raid: canales EN VIVO ahora entre los que te hicieron raid, los que sigues y los que usan SilklyBot
app.get('/api/panel/raid/canales', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, u = String(req.dock.twitch_login).toLowerCase();
    const hasFollows = String(req.dock.scopes || '').split(' ').includes('user:read:follows');
    const data = await ttlCache(`raidlist:${me}:${hasFollows ? 1 : 0}`, 30000, async () => {
      const ok = l => /^[a-z0-9_]{2,25}$/.test(l) && l !== u;
      const raiders = [...new Set((await alertHistoryOf(u).catch(() => [])).filter(h => h.event === 'raid').map(h => String(h.data?.user || '').toLowerCase()).filter(ok))].slice(0, 40);
      const community = (await ttlCache('raid:comunidad', 10 * 60000, async () => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?approved=eq.true&select=twitch_username&limit=500`, { headers: sbHeaders });
        if (!r.ok) throw new Error('lista'); return (await r.json()).map(x => String(x.twitch_username || '').toLowerCase());
      }).catch(() => [])).filter(ok);
      const out = new Map(), add = (s, group) => { const l = String(s.user_login || '').toLowerCase(); if (ok(l) && !out.has(l)) out.set(l, { login: l, display: s.user_name || l, game: s.game_name || '', title: String(s.title || '').slice(0, 140), viewers: s.viewer_count || 0, group }); };
      const names = [...new Set([...raiders, ...community])], byName = [];
      for (let i = 0; i < names.length; i += 100) {
        const x = await dockHelix(req, 'GET', 'streams?first=100&' + names.slice(i, i + 100).map(l => 'user_login=' + l).join('&'));
        if (x.relogin) throw Object.assign(new Error(helixMsg(x)), { relogin: true });
        byName.push(...(x.data?.data || []));
      }
      byName.filter(s => raiders.includes(String(s.user_login).toLowerCase())).forEach(s => add(s, 'raid'));
      if (hasFollows) ((await dockHelix(req, 'GET', `streams/followed?user_id=${me}&first=100`)).data?.data || []).forEach(s => add(s, 'sigues'));
      byName.forEach(s => add(s, 'silkly'));
      const list = [...out.values()].slice(0, 80);
      const pics = await dockUsers(req, list.map(x => x.login)).catch(() => ({}));
      return list.map(x => ({ ...x, avatar: pics[x.login]?.avatar || null }));
    });
    res.set('Cache-Control', 'no-store');
    res.json({ channels: data, need_follows: !hasFollows });
  } catch (e) { res.status(e.relogin ? 401 : 500).json({ error: e.message, relogin: !!e.relogin }); }
});

app.post('/api/panel/acciones/encuesta', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id;
    if (req.body?.end) {
      const status = req.body.end === 'cancel' ? 'ARCHIVED' : 'TERMINATED';
      const x = await dockHelix(req, 'PATCH', 'polls', { broadcaster_id: me, id: String(req.body.id || ''), status });
      if (x.status >= 300) return accFail(res, x);
      return res.json({ success: true });
    }
    const title = accClean(req.body?.title, 60);
    const choices = (Array.isArray(req.body?.choices) ? req.body.choices : []).map(c => accClean(c, 25)).filter(Boolean).slice(0, 5);
    const duration = Math.min(1800, Math.max(15, parseInt(req.body?.duration, 10) || 120));
    if (!title || choices.length < 2) return res.status(400).json({ error: 'Pon una pregunta y al menos 2 opciones' });
    const x = await dockHelix(req, 'POST', 'polls', { broadcaster_id: me, title, choices: choices.map(t => ({ title: t })), duration });
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/panel/acciones/prediccion', panelAuth, async (req, res) => {
  try {
    const me = req.dock.twitch_id, a = String(req.body?.action || 'new');
    if (a !== 'new') {
      const body = { broadcaster_id: me, id: String(req.body.id || '') };
      if (a === 'lock') body.status = 'LOCKED';
      else if (a === 'cancel') body.status = 'CANCELED';
      else if (a === 'resolve') { body.status = 'RESOLVED'; body.winning_outcome_id = String(req.body.winner || ''); }
      else return res.status(400).json({ error: 'Acción desconocida' });
      const x = await dockHelix(req, 'PATCH', 'predictions', body);
      if (x.status >= 300) return accFail(res, x);
      return res.json({ success: true });
    }
    const title = accClean(req.body?.title, 45);
    const outcomes = (Array.isArray(req.body?.outcomes) ? req.body.outcomes : []).map(c => accClean(c, 25)).filter(Boolean).slice(0, 10);
    const win = Math.min(1800, Math.max(30, parseInt(req.body?.window, 10) || 120));
    if (!title || outcomes.length < 2) return res.status(400).json({ error: 'Pon una pregunta y 2 respuestas' });
    const x = await dockHelix(req, 'POST', 'predictions', { broadcaster_id: me, title, outcomes: outcomes.map(t => ({ title: t })), prediction_window: win });
    if (x.status >= 300) return accFail(res, x);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ══════════════════════════════════════════
//  ESCENAS: todos los overlays en UN solo link de OBS. El streamer acomoda cada uno en una pantalla de 1920x1080
//  desde el dashboard. Los links sueltos de siempre siguen funcionando igual.
//  streamers.overlay_scenes = [{ id, name, items:[{ id, type, src, x, y, w, h, zoom, vol, on }] }]
//  Plan gratis: 1 escena · Pro: 3 (si un Pro vence, se guardan todas pero solo carga la primera)
// ══════════════════════════════════════════
const SCENE_TYPES = ['alerts', 'spotify', 'youtube', 'goal', 'ultimos', 'shoutout', 'subathon', 'counter', 'sorteo'];
const SCENE_MAX_ITEMS = 20;
const sceneId = (v) => String(v || '').replace(/[^a-z0-9]/gi, '').slice(0, 12);
const sceneNum = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.min(max, Math.max(min, n))) : def; };
function cleanScenes(input, username) {
  const user = String(username || '').toLowerCase();
  const srcRe = new RegExp(`^/overlay/(${SCENE_TYPES.join('|')})/${user}(\\?[A-Za-z0-9_\\-.,%=&]*)?$`);
  return (Array.isArray(input) ? input : []).slice(0, 10).map((sc, i) => ({
    id: sceneId(sc?.id) || ('e' + Date.now().toString(36) + i),
    name: String(sc?.name || 'Escena').replace(/[<>]/g, '').trim().slice(0, 30) || 'Escena',
    items: (Array.isArray(sc?.items) ? sc.items : []).slice(0, SCENE_MAX_ITEMS).map((it, j) => {
      const base = { id: sceneId(it?.id) || ('i' + j), x: sceneNum(it?.x, -1920, 3840, 0), y: sceneNum(it?.y, -1080, 2160, 0),
        w: sceneNum(it?.w, 20, 3840, 400), h: sceneNum(it?.h, 20, 2160, 200), zoom: 100, vol: 100, on: it?.on !== false,
        label: String(it?.label || '').replace(/[<>"]/g, '').slice(0, 40) };
      // Elementos propios: imagen/logo (o video corto en bucle) y texto que va rotando
      if (it?.type === 'image') {
        const img = String(it.img || '');
        if (!/^https:\/\/[^\s"'<>()]{5,500}$/.test(img)) return null;
        return { ...base, type: 'image', src: '', img, opacity: sceneNum(it.opacity, 10, 100, 100) };
      }
      if (it?.type === 'text') {
        const lines = (Array.isArray(it.lines) ? it.lines : []).map(l => String(l || '').replace(/[<>]/g, '').trim().slice(0, 140)).filter(Boolean).slice(0, 10);
        return { ...base, type: 'text', src: '', lines: lines.length ? lines : ['💜'], every: sceneNum(it.every, 3, 120, 8),
          size: sceneNum(it.size, 12, 200, 42), color: /^#[0-9a-f]{6}$/i.test(it.color) ? it.color : '#ffffff',
          bg: ['none', 'dark', 'card', 'neon'].includes(it.bg) ? it.bg : 'card', align: ['left', 'center', 'right'].includes(it.align) ? it.align : 'center' };
      }
      const src = String(it?.src || '');
      const m = src.match(srcRe);
      if (!m) return null;
      return {
        id: sceneId(it.id) || ('i' + j), type: m[1], src,
        x: sceneNum(it.x, -1920, 3840, 0), y: sceneNum(it.y, -1080, 2160, 0),
        w: sceneNum(it.w, 40, 3840, 400), h: sceneNum(it.h, 30, 2160, 200),
        zoom: sceneNum(it.zoom, 20, 300, 100), vol: sceneNum(it.vol, 0, 100, 100), on: it.on !== false,
        label: String(it.label || '').replace(/[<>"]/g, '').slice(0, 40),
      };
    }).filter(Boolean),
  }));
}
app.get('/api/scenes', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,plan,plan_expires_at,overlay_scenes,feature_flags');
    res.json({ scenes: Array.isArray(s?.overlay_scenes) ? s.overlay_scenes : [], max: limitsFor(effectivePlan(s)).scenes, username: s?.twitch_username, active: s?.feature_flags?.scene_active || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/scenes', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,plan,plan_expires_at,overlay_scenes');
    if (!s) return res.status(404).json({ error: 'Streamer no encontrado' });
    const scenes = cleanScenes(req.body?.scenes, s.twitch_username);
    const max = limitsFor(effectivePlan(s)).scenes;
    const before = Array.isArray(s.overlay_scenes) ? s.overlay_scenes.length : 0;
    // Un plan gratis no puede crear más escenas (pero no pierde las que ya tenía de cuando era Pro)
    if (scenes.length > max && scenes.length > before) return res.status(403).json({ error: `Tu plan permite ${max} escena${max > 1 ? 's' : ''}. Con Pro puedes tener hasta ${PLAN_LIMITS.pro.scenes}.` });
    await sbUpdate('streamers', { overlay_scenes: scenes }, { twitch_id: req.session.user.id });
    _ttlCache.delete('scenes:' + String(s.twitch_username).toLowerCase());
    res.json({ success: true, scenes });
  } catch (e) { res.status(500).json({ error: /overlay_scenes/.test(e.message) ? 'Falta correr el SQL de escenas en Supabase' : e.message }); }
});
// Lo que carga el overlay de escena (público, como los demás overlays)
app.get('/api/scene/:username', async (req, res) => {
  try {
    const u = String(req.params.username || '').toLowerCase();
    if (!/^[a-z0-9_]{3,25}$/.test(u)) return res.status(404).json({ items: [] });
    const row = await liveRow(u);
    const all = { scenes: Array.isArray(row?.overlay_scenes) ? row.overlay_scenes : [], max: limitsFor(effectivePlan(row)).scenes, active: row?.feature_flags?.scene_active || null };
    const usable = all.scenes.slice(0, all.max);
    const want = sceneId(req.query.s);
    // Con ?s= siempre la misma escena; el link sin ?s= muestra la escena activa (la que se cambia con !escena)
    const sc = (want && usable.find(x => x.id === want)) || (!want && all.active && usable.find(x => x.id === all.active)) || usable[0];
    res.set('Cache-Control', 'no-cache'); // el navegador pregunta igual, pero si no cambió se contesta sin contenido (304)
    if (!sc) return res.json({ items: [], missing: true });
    res.json({ id: sc.id, name: sc.name, items: sc.items.filter(i => i.on), locked: !!want && !usable.some(x => x.id === want) });
  } catch (e) { res.status(503).json({ error: 'temporal' }); } // nunca "sin elementos": eso borraría la escena en pleno directo
});
app.get('/overlay/escena/:username', (req, res) => res.sendFile(path.join(__dirname, 'escena.html')));
// !followage: el bot pregunta desde cuándo alguien sigue el canal (con el permiso de seguidores que dio el streamer al entrar)
app.post('/api/internal/followage', async (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  try {
    const ch = String(d.channel || '').toLowerCase(), who = String(d.user || '').toLowerCase();
    if (!/^[a-z0-9_]{2,25}$/.test(ch) || !/^[a-z0-9_]{1,25}$/.test(who)) return res.json({ ok: false, error: 'nouser' });
    const st = await sbSelect('streamers', { twitch_username: ch }, 'twitch_id,access_token,refresh_token');
    if (!st) return res.json({ ok: false, error: 'none' });
    const token = await getFreshTwitchToken(st);
    if (!token) return res.json({ ok: false, error: 'token' });
    const h = { 'Authorization': `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID };
    const u = (await (await fetch(`https://api.twitch.tv/helix/users?login=${who}`, { headers: h, signal: AbortSignal.timeout(8000) })).json().catch(() => ({})))?.data?.[0];
    if (!u) return res.json({ ok: false, error: 'nouser' });
    if (u.id === String(st.twitch_id)) return res.json({ ok: true, self: true, display: u.display_name });
    const r = await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${st.twitch_id}&user_id=${u.id}`, { headers: h, signal: AbortSignal.timeout(8000) });
    if (r.status === 401 || r.status === 403) return res.json({ ok: false, error: 'token' });
    const f = (await r.json().catch(() => ({})))?.data?.[0];
    res.json({ ok: true, display: u.display_name, followed_at: f?.followed_at || null });
  } catch (e) { res.json({ ok: false, error: 'err' }); }
});
// El bot cambió algo que los overlays tienen en memoria (contadores, metas, subatón, sorteo, cola de música…)
app.post('/api/internal/changed', (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  const u = String(d.channel || '').toLowerCase();
  if (/^[a-z0-9_]{1,30}$/.test(u)) liveForget({ u }, Array.isArray(d.cols) ? d.cols.map(String) : null);
  res.json({ ok: true });
});
// !escena <nombre> desde el chat (lo llama el bot): cambia lo que muestra el link principal de la escena
app.post('/api/internal/scene', async (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  try {
    const u = String(d.channel || '').toLowerCase();
    const s = await sbSelect('streamers', { twitch_username: u }, 'overlay_scenes,plan,plan_expires_at,feature_flags');
    if (!s) return res.json({ ok: false, error: 'none' });
    const usable = (Array.isArray(s.overlay_scenes) ? s.overlay_scenes : []).slice(0, limitsFor(effectivePlan(s)).scenes);
    const activeId = s.feature_flags?.scene_active;
    const active = usable.find(x => x.id === activeId) || usable[0];
    const list = usable.map(x => x.name);
    const norm = v => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const want = norm(d.name);
    if (!want) return res.json({ ok: true, list, active: active?.name || null });
    if (usable.length < 2) return res.json({ ok: false, error: 'one', list, pro: isProPlan(effectivePlan(s)) });
    const sc = usable.find(x => norm(x.name) === want) || usable.find(x => norm(x.name).startsWith(want)) || usable.find(x => norm(x.name).includes(want));
    if (!sc) return res.json({ ok: false, error: 'notfound', list });
    await sbUpdate('streamers', { feature_flags: { ...(s.feature_flags || {}), scene_active: sc.id } }, { twitch_username: u });
    _ttlCache.delete('scenes:' + u);
    console.log(`[escena] #${u} cambió a "${sc.name}" (${d.by || 'chat'})`);
    res.json({ ok: true, scene: sc.name, list });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Botón "Probar" del editor de escenas: lanza una alerta o una nota de voz de ejemplo (sale en OBS también, como las otras pruebas)
let _vozPrueba = null;
app.get('/api/voz-prueba.mp3', async (req, res) => {
  try {
    if (!_vozPrueba) _vozPrueba = (await makeTTS('¡Hola! Esta es una nota de voz de prueba de SilklyBot.', null, 'es', { premium: false })).audio;
    res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400' });
    res.send(_vozPrueba);
  } catch (e) { res.status(500).end(); }
});
app.post('/api/scenes/test', requireAuth, async (req, res) => {
  try {
    const channel = String(req.session.user.username || '').toLowerCase();
    const what = String(req.body?.what || '');
    if (what === 'voice') {
      const sent = pushMediaAlert(channel, { type: 'voice', url: '/api/voz-prueba.mp3', name: 'SilklyBot', text: '¡Hola! Esta es una nota de voz de prueba de SilklyBot.', kind: 'tts', volume: 90, brand: false });
      return res.json({ success: true, sent: !!sent });
    }
    if (!['follow', 'sub', 'tip', 'raid'].includes(what) || !ALERT_EVENTS.includes(what)) return res.status(400).json({ error: 'Prueba inválida' });
    _ttlCache.delete('alertbox:' + channel);
    const sent = await sendBoxAlert(channel, { event: what, ...AB_SAMPLES[what] }, { force: true });
    res.json({ success: true, sent: !!sent });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// Marca "SilklyBot" en los overlays del plan gratis (brand.js la pone; Pro no la lleva)
app.get('/api/brand/:username', async (req, res) => {
  const u = String(req.params.username || '').toLowerCase();
  if (!/^[a-z0-9_]{3,25}$/.test(u)) return res.json({ brand: false, pro: false });
  const pro = await channelIsPro(u);
  res.set('Cache-Control', 'no-store');
  res.json({ brand: !pro, pro });
});
app.get('/brand.js', (req, res) => { res.set('Cache-Control', 'public, max-age=300'); res.sendFile(path.join(__dirname, 'brand.js')); });

// El bot avisa aquí de subs, resubs, regalos, bits y raids (ya filtró el chat compartido)
app.post('/api/internal/alert', (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  res.status(204).end();
  recordRecent(d.channel, d);
  sendBoxAlert(d.channel, d).catch(e => console.error('[alert-box]', e.message));
});

app.post('/api/alert-box', requireAuth, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    if (!isValidObject(req.body?.alert_box)) return res.status(400).json({ error: 'Inválido' });
    const channel = String(req.session.user.username || '').toLowerCase();
    const alert_box = cleanAlertBox(req.body.alert_box, channel);
    await sbUpdate('streamers', { alert_box }, { twitch_id: req.session.user.id });
    _ttlCache.delete('alertbox:' + channel);
    res.json({ success: true, alert_box });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Probar desde el dashboard: sale aunque la caja esté apagada, con datos de ejemplo
const AB_SAMPLES = {
  follow: { user: 'Silkly_Fan' }, sub: { user: 'Silkly_Fan', tier: 'Tier 1', subathon_min: 5 },
  resub: { user: 'Silkly_Fan', months: 7, message: '¡7 meses ya! Me encanta este canal 🕷️', subathon_min: 5 },
  gift: { user: 'Silkly_Fan', count: 1, recipient: 'Viewer_Suertudo', subathon_min: 5 }, bits: { user: 'Silkly_Fan', amount: 500, message: '¡Toma bits! 💎', subathon_min: 5 },
  raid: { user: 'Silkly_Fan', viewers: 42, subathon_min: 4 }, tip: { user: 'Silkly_Fan', amount: 5, currency: 'USD', message: '¡Una propina de prueba! 💸', subathon_min: 5 },
};
app.post('/api/alert-box/test', requireAuth, async (req, res) => {
  try {
    const ev = String(req.body?.event || '');
    if (!ALERT_EVENTS.includes(ev)) return res.status(400).json({ error: 'Evento inválido' });
    const channel = String(req.session.user.username || '').toLowerCase();
    _ttlCache.delete('alertbox:' + channel);
    const sample = { event: ev, ...AB_SAMPLES[ev] };
    const vi = Number.isInteger(req.body?.variation) ? req.body.variation : null;
    if (vi !== null) {
      const row = await alertBoxRow(channel).catch(() => null);
      const vv = cleanAlertBox(row?.alert_box || {}, channel).events[ev].variations[vi];
      if (vv) {
        if (ev === 'sub') sample.tier = vv.cond; else if (ev === 'gift') sample.count = vv.cond; else if (ev === 'resub') sample.months = vv.cond;
        else if (ev === 'raid') sample.viewers = vv.cond; else sample.amount = vv.cond;
      }
    }
    if (ev === 'sub' || ev === 'resub' || ev === 'gift' || ev === 'bits') {
      const kind = ev === 'bits' ? 'bits' : 'subs';
      const st = await goalOfType(channel, kind);
      if (st) sample.goal = { title: st.title, target: st.target, after: st.current + (ev === 'bits' ? 500 : ev === 'gift' ? 5 : 1) };
    }
    const sent = await sendBoxAlert(channel, sample, { force: true, variation: vi });
    res.json({ success: true, sent: !!sent });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════
//  IMPORTAR ALERTAS DESDE STREAMELEMENTS (token JWT del streamer: solo lectura, se usa una vez y NO se guarda)
//  1) /preview lee los overlays del streamer, busca sus AlertBox y los traduce a las alertas de Muffet (sin guardar nada)
//  2) /apply copia las imágenes, GIF, videos y sonidos a nuestro almacenamiento y guarda las alertas
//  StreamElements no publica cómo guarda cada opción por dentro, así que la lectura es "a prueba de cambios":
//  busca en todo el objeto de cada alerta los links de archivos, el texto con {name}, la duración y el volumen.
// ══════════════════════════════════════════
const SE_EVENT_MAP = { follower: 'follow', subscriber: 'sub', cheer: 'bits', raid: 'raid', tip: 'tip' };
const SE_MEDIA_EXT = { png: 'image', gif: 'image', webp: 'image', jpg: 'image', jpeg: 'image', webm: 'video', mp4: 'video', mp3: 'audio', ogg: 'audio', wav: 'audio' };
const SE_MEDIA_HOST = /(^|\.)(streamelements\.com|giphy\.com|tenor\.com)$/i; // de dónde dejamos copiar archivos (nada de links internos)

async function seApi(path, jwt) {
  const r = await fetch('https://api.streamelements.com/kappa/v2/' + path, { headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (r.status === 401 || r.status === 403) { const e = new Error('token'); e.code = 'token'; throw e; }
  if (!r.ok) { const e = new Error('SE ' + r.status); e.code = 'se'; throw e; }
  return r.json();
}

// Recorre el objeto y junta links, textos con variables y números, con la "ruta" de cada uno (ej: graphics.src)
function seWalk(obj, path = '', out = { urls: [], texts: [], nums: [] }, depth = 0) {
  if (obj === null || obj === undefined || depth > 8) return out;
  if (typeof obj === 'string') {
    const s = obj.trim();
    if (/^https?:\/\/\S+$/i.test(s)) out.urls.push({ url: s, path });
    else if (/\{[a-z]+\}/i.test(s) && s.length < 300) out.texts.push({ s, path });
    return out;
  }
  if (typeof obj === 'number') { out.nums.push({ n: obj, path }); return out; }
  if (Array.isArray(obj)) { obj.forEach((v, i) => { if (!/variations?$/i.test(path)) seWalk(v, path + '.' + i, out, depth + 1); }); return out; }
  if (typeof obj === 'object') for (const k of Object.keys(obj)) { if (/^variations?$/i.test(k)) continue; seWalk(obj[k], path ? path + '.' + k : k, out, depth + 1); }
  return out;
}
const seExt = (u) => (String(u).split('?')[0].match(/\.([a-z0-9]{2,5})$/i) || [])[1]?.toLowerCase() || '';

// {name} → {usuario}, etc. El significado de {amount} depende de la alerta
function seText(text, ev) {
  if (!text) return '';
  const amount = { bits: '{cantidad}', tip: '{cantidad}', gift: '{cantidad}', resub: '{meses}', raid: '{viewers}', sub: '', follow: '' }[ev] ?? '';
  let t = String(text)
    .replace(/\{currency\}\s*/gi, '')                       // la cantidad de Muffet ya trae el símbolo de la moneda
    .replace(/[:\-–—]?\s*\{message\}/gi, '')                // el mensaje del viewer Muffet lo muestra aparte
    .replace(/\{sender\}/gi, '{usuario}')
    .replace(/\{(name|username|user|displayname)\}/gi, ev === 'gift' && /\{sender\}/i.test(text) ? '{destinatario}' : '{usuario}')
    .replace(/\{amount\}/gi, amount)
    .replace(/\{(count|gifts|giftcount)\}/gi, '{cantidad}')
    .replace(/\{months\}/gi, '{meses}')
    .replace(/\{tier\}/gi, '{nivel}')
    .replace(/\{(viewers|raiders)\}/gi, '{viewers}');
  const unknown = (t.match(/\{(?!usuario\}|cantidad\}|meses\}|viewers\}|nivel\}|destinatario\})[a-z_]+\}/gi) || []);
  t = t.replace(/\{(?!usuario\}|cantidad\}|meses\}|viewers\}|nivel\}|destinatario\})[a-z_]+\}/gi, '').replace(/\s{2,}/g, ' ').trim();
  return { text: t.slice(0, 150), unknown };
}

// Variables del código propio de StreamElements ({{name}}, {{amount}}…) → las de SilklyBot ({usuario}, {cantidad}…).
// Los valores de los Fields ({{someColor}}…) se ponen directo, porque SilklyBot no tiene Fields.
function seCodeConvert(src, ev) {
  const fields = (src.fieldData && typeof src.fieldData === 'object') ? src.fieldData : {};
  const amountVar = { bits: '{cantidad}', tip: '{cantidad}', gift: '{cantidad}', resub: '{meses}', raid: '{viewers}', sub: '{meses}', follow: '' }[ev] ?? '';
  const evVars = { name: ev === 'gift' ? '{destinatario}' : '{usuario}', username: '{usuario}', sender: '{usuario}', amount: amountVar, count: '{cantidad}',
    message: '{mensaje}', image: '{imagen}', video: '{imagen}', months: '{meses}', tier: '{nivel}', currency: '' };
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const unknown = new Set();
  const conv = (str, isHtml) => String(str || '')
    .replace(/\{\{\s*currency\s*\}\}\s*\{\{\s*amount\s*\}\}/gi, isHtml ? '{cantidad}' : '$&')
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, k) => {
      if (Object.prototype.hasOwnProperty.call(fields, k)) return isHtml ? esc(fields[k]) : String(fields[k]);
      if (isHtml && Object.prototype.hasOwnProperty.call(evVars, k.toLowerCase())) return evVars[k.toLowerCase()];
      if (isHtml) unknown.add(k);
      return m;
    });
  return { html: conv(src.html, true).slice(0, 20000), css: conv(src.css, false).slice(0, 20000), js: conv(src.js, false).slice(0, 20000), unknown: [...unknown] };
}

// Una alerta de StreamElements (o una variación) → diseño de SilklyBot
// Forma conocida: { duration, text:{message}, graphics:{src,type,volume}, audio:{src,volume}, enableCustomCss, html, css, js, fieldData }
// Si algo no está ahí, se busca en todo el objeto (por si StreamElements cambia cómo lo guarda).
function seMapOne(a0, ev) {
  const a = (a0 && typeof a0.settings === 'object') ? a0.settings : (a0 || {});
  const w = seWalk(a);
  const notes = [];
  const isAudio = (x) => SE_MEDIA_EXT[seExt(x.url)] === 'audio' || (/(sound|audio)/i.test(x.path) && !SE_MEDIA_EXT[seExt(x.url)]);
  const isVisual = (x) => ['image', 'video'].includes(SE_MEDIA_EXT[seExt(x.url)]) || (/(image|graphic|video|gif|media|animation)/i.test(x.path) && !/(sound|audio|font|css)/i.test(x.path) && !seExt(x.url).match(/^(woff2?|ttf|css|js)$/));
  const visualUrl = (typeof a.graphics?.src === 'string' && a.graphics.src) || w.urls.find(isVisual)?.url || '';
  let soundUrl = (typeof a.audio?.src === 'string' && a.audio.src) || (a.audio ? '' : (w.urls.find(isAudio)?.url || ''));
  const soundDefault = /\/static\/alertbox\/default\./i.test(soundUrl); // el sonido de fábrica de StreamElements
  if (soundDefault) soundUrl = '';
  const num = (re) => { const x = w.nums.find(n => re.test(n.path)); return x ? x.n : null; };
  let volume = typeof a.audio?.volume === 'number' ? a.audio.volume : num(/volume/i);
  if (volume !== null) volume = volume <= 1 ? Math.round(volume * 100) : Math.round(volume);
  let duration = typeof a.duration === 'number' ? a.duration : num(/(^|\.)(duration|alertDuration|alert_duration)$/i);
  if (duration !== null && duration > 120) duration = duration / 1000;
  const msg = typeof a.text?.message === 'string' ? a.text.message : (w.texts.find(x => /(message|text|title|template)/i.test(x.path) && /\{(name|username|sender)\}/i.test(x.s)) || w.texts[0])?.s || '';
  const conv = msg ? seText(msg, ev) : null;
  if (conv?.unknown?.length) notes.push('Variables que SilklyBot no tiene (se quitaron): ' + conv.unknown.join(' '));
  const vType = visualUrl ? ((a.graphics?.type === 'video' || SE_MEDIA_EXT[seExt(visualUrl)] === 'video') ? 'video' : 'image') : 'image';
  try { if (visualUrl && !SE_MEDIA_HOST.test(new URL(visualUrl).hostname)) notes.push('La imagen está en otra página y no se puede copiar'); } catch (e) {}
  try { if (soundUrl && !SE_MEDIA_HOST.test(new URL(soundUrl).hostname)) notes.push('El sonido está en otra página y no se puede copiar'); } catch (e) {}
  // Sonido: el propio; si no hay, el del video (si suena) o nada si en StreamElements estaba mudo
  const videoVol = typeof a.graphics?.volume === 'number' ? a.graphics.volume : 0;
  let sound = soundUrl ? 'archivo' : (vType === 'video' && visualUrl && videoVol > 0 ? 'video' : (soundDefault && !(a.audio?.volume > 0) ? 'ninguno' : 'campanita'));
  if (sound === 'video') volume = Math.round(videoVol <= 1 ? videoVol * 100 : videoVol); // el volumen que cuenta es el del video
  const out = {
    enabled: a.enabled !== false && a0?.enabled !== false && a.active !== false,
    text_se: msg, text: conv?.text || '',
    image: visualUrl, image_type: vType, sound_url: soundUrl, sound,
    volume: volume ?? null, duration: duration ? Math.max(3, Math.min(60, Math.round(duration))) : null,
    custom: false, notes,
  };
  const hasCode = a.enableCustomCss === true && [a.html, a.css, a.js].some(x => typeof x === 'string' && x.trim());
  if (hasCode) {
    const c = seCodeConvert(a, ev);
    Object.assign(out, { custom: true, html: c.html, css: c.css, js: c.js });
    if (c.unknown.length) notes.push('Su código usa variables que SilklyBot no tiene: ' + c.unknown.map(k => '{{' + k + '}}').join(' '));
  }
  return out;
}

// Condición de una variación de StreamElements: { type: 'amount'|'gift'|'communityGift'|'tier'…, condition: 'ATLEAST'|'EXACT', requirement }
function seVarCond(v, seKey) {
  const type = String(v?.type || '').toLowerCase();
  const req = Number(v?.requirement);
  const name = String(v?.name || '').slice(0, 30);
  if (seKey === 'subscriber') {
    if (type === 'communitygift') return { kind: 'gift', min: Math.max(2, req || 0), name, community: true };
    if (type === 'gift') return { kind: 'gift', min: null, name, single: true };
    if (type === 'amount') return { kind: 'resub', min: req > 2 ? req : null, name };           // meses
    if (type === 'tier' || /prime|tier/.test(type)) {
      const t = String(v?.requirement ?? v?.tier ?? '').toLowerCase();
      return { kind: 'sub', tier: /prime/.test(t + type) ? 'Prime' : /3000|3/.test(t) ? 'Tier 3' : /2000|2/.test(t) ? 'Tier 2' : 'Tier 1', name };
    }
  }
  if (type === 'amount') return { kind: SE_EVENT_MAP[seKey], min: req > 0 ? req : null, name };
  // Forma desconocida: se intenta adivinar
  const w = seWalk(v);
  const n = w.nums.find(x => /(amount|requirement|min|value|count|threshold)/i.test(x.path) && !/(volume|duration|delay|size|width|height|opacity|chance)/i.test(x.path));
  return { kind: SE_EVENT_MAP[seKey], min: n ? n.n : null, name, guess: true };
}

function seMapAlertBox(widget) {
  const vars = widget.variables || widget.settings || {};
  const listeners = widget.listeners || {};
  const events = {}, skipped = [];
  for (const [seKey, ev] of Object.entries(SE_EVENT_MAP)) {
    const a = vars[seKey]; if (!a || typeof a !== 'object') continue;
    const main = seMapOne(a, ev);
    if (listeners[seKey + '-latest'] === false) main.enabled = false;
    events[ev] = { ...main, variations: [] };
    const vlist = Array.isArray(a.variations) ? a.variations : [];
    for (const v of vlist.slice(0, 12)) {
      const c = seVarCond(v, seKey);
      const m = seMapOne(v, c.kind || ev);
      m.enabled = v?.enabled !== false; // las que estaban apagadas en StreamElements se traen apagadas (las prendes cuando quieras)
      if (c.kind === 'resub' && !c.min) { events.resub = { ...m, variations: events.resub?.variations || [] }; continue; }          // resub general
      if (c.kind === 'gift' && c.single) { events.gift = { ...m, variations: events.gift?.variations || [] }; continue; }         // regalo de 1 sub
      if (c.kind === 'sub' && c.tier) { events.sub.variations.push({ name: c.name || c.tier, cond: c.tier, ...m }); continue; }
      if (c.min > 0 && ['bits', 'tip', 'raid', 'gift', 'resub'].includes(c.kind)) {
        if (!events[c.kind]) events[c.kind] = { ...(c.kind === 'gift' || c.kind === 'resub' ? events.sub : main), text: '', variations: [] };
        events[c.kind].variations.push({ name: c.name || `Desde ${c.min}`, cond: Math.round(c.min), ...m });
        continue;
      }
      skipped.push(`${seKey}: variación "${c.name || 'sin nombre'}" (condición que SilklyBot no entiende)`);
    }
  }
  // Si en StreamElements la sub no tenía variación de resub/regalo, se usa la misma alerta de sub
  if (events.sub && !events.resub) events.resub = { ...events.sub, text: seText(events.sub.text_se, 'resub').text || '', variations: [] };
  if (events.sub && !events.gift) events.gift = { ...events.sub, text: '', variations: [] };
  // La sub nueva no tiene meses: si el texto tenía {amount} (meses) queda raro, mejor el texto de SilklyBot
  if (events.sub && /\{amount\}/i.test(events.sub.text_se)) events.sub.text = '';
  for (const ev of Object.keys(events)) events[ev].variations = (events[ev].variations || []).slice(0, 5);
  return { events, skipped };
}

// Un resumen chiquito de lo que leímos (para mejorar el traductor si algo no sale bien)
const seRawSummary = (widget) => { try { return JSON.stringify(widget.variables || widget.settings || {}).slice(0, 150000); } catch (e) { return ''; } };

const seImportLimit = new Map();
app.post('/api/alert-box/import/se/preview', requireAuth, async (req, res) => {
  try {
    const uid = String(req.session.user.id);
    if (Date.now() - (seImportLimit.get(uid) || 0) < 5000) return res.status(429).json({ error: 'Espera unos segundos…' });
    seImportLimit.set(uid, Date.now());
    const jwt = String(req.body?.token || '').trim();
    if (!/^[A-Za-z0-9._-]{20,4000}$/.test(jwt)) return res.status(400).json({ error: 'Ese token no parece válido' });
    const me = await seApi('channels/me', jwt);
    const channelId = String(me?._id || '').replace(/[^a-zA-Z0-9]/g, '');
    if (!channelId) return res.status(502).json({ error: 'No pude leer tu canal de StreamElements' });
    const list = await seApi(`overlays/${channelId}?limit=100`, jwt);
    const overlays = (Array.isArray(list) ? list : list?.docs || list?.overlays || list?.data || []).slice(0, 30);
    const boxes = [];
    for (const ov of overlays) {
      const oid = String(ov?._id || ov?.id || '').replace(/[^a-zA-Z0-9]/g, ''); if (!oid) continue;
      let full = ov;
      if (!Array.isArray(ov.widgets)) { try { full = await seApi(`overlays/${channelId}/${oid}`, jwt); } catch (e) { continue; } }
      for (const wdg of full?.widgets || []) {
        if (!/alert-?box/i.test(String(wdg?.type || ''))) continue;
        const mapped = seMapAlertBox(wdg);
        if (!Object.keys(mapped.events).length) continue;
        boxes.push({ overlay: String(full.name || ov.name || 'Overlay').slice(0, 60), overlay_id: oid, widget_id: String(wdg.id ?? ''), ...mapped, raw: seRawSummary(wdg) });
      }
    }
    if (!boxes.length) return res.json({ ok: true, boxes: [], message: 'No encontré ningún AlertBox en tus overlays de StreamElements' });
    res.json({ ok: true, boxes });
  } catch (err) {
    if (err.code === 'token') return res.status(400).json({ error: 'StreamElements no aceptó el token. Cópialo de nuevo, completo' });
    console.error('[se-alerts] preview:', err.message);
    res.status(502).json({ error: 'No se pudo leer de StreamElements ahora. Intenta de nuevo' });
  }
});

// Descarga un archivo de StreamElements (o Giphy/Tenor) y lo sube a nuestro almacenamiento. Devuelve la URL nueva o null.
async function copySEMedia(url, channel) {
  try {
    let u = new URL(url);
    if (u.protocol !== 'https:' || !SE_MEDIA_HOST.test(u.hostname)) return null;
    let r;
    for (let hop = 0; hop < 3; hop++) { // seguir redirecciones solo hacia sitios permitidos
      r = await fetch(u.href, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        u = new URL(r.headers.get('location'), u);
        if (u.protocol !== 'https:' || !SE_MEDIA_HOST.test(u.hostname)) return null;
        continue;
      }
      break;
    }
    if (!r || !r.ok) return null;
    if (Number(r.headers.get('content-length') || 0) > MEDIA_IMPORT_VIDEO_MAX_BYTES) return null;
    let mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!MEDIA_ALERT_TYPES[mime]) {
      const byExt = { png: 'image/png', gif: 'image/gif', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg', webm: 'video/webm', mp4: 'video/mp4', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav' }[seExt(u.pathname)];
      if (!byExt) return null; mime = byExt;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const maxFor = mime.startsWith('video/') ? MEDIA_IMPORT_VIDEO_MAX_BYTES : mime.startsWith('image/') ? MEDIA_IMAGE_MAX_BYTES * 2 : MEDIA_ALERT_MAX_BYTES;
    if (buf.length > maxFor) { console.error(`[se-alerts] archivo muy grande (${Math.round(buf.length / 1048576)} MB): ${u.pathname}`); return null; }
    await ensureAlertsBucket();
    const name = (u.pathname.split('/').pop() || 'archivo').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 50);
    const path = `${channel}/${Date.now()}_se_${name.includes('.') ? name : name + '.' + MEDIA_ALERT_TYPES[mime]}`;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/alerts/${path}`, { method: 'POST', headers: { ...sbHeaders, 'Content-Type': mime, 'x-upsert': 'true' }, body: buf });
    if (!up.ok) { console.error('[se-alerts] subida falló', up.status); return null; }
    return { url: `${SUPABASE_URL}/storage/v1/object/public/alerts/${path}`, type: mime.startsWith('video') ? 'video' : mime.startsWith('image') ? 'image' : 'audio' };
  } catch (e) { return null; }
}

app.post('/api/alert-box/import/se/apply', requireAuth, express.json({ limit: '300kb' }), async (req, res) => {
  try {
    const channel = String(req.session.user.username || '').toLowerCase();
    const incoming = req.body?.events;
    if (!isValidObject(incoming)) return res.status(400).json({ error: 'Nada para importar' });
    const row = await alertBoxRow(channel).catch(() => null);
    const box = JSON.parse(JSON.stringify(row?.alert_box || { enabled: true, events: {} }));
    box.events = box.events || {};
    const report = [];
    const copied = new Map(); // el mismo archivo usado en varias alertas se copia una sola vez
    const copy = async (u) => { if (!u) return null; if (!copied.has(u)) copied.set(u, await copySEMedia(u, channel)); return copied.get(u); };
    // Diseño importado encima de lo que ya había (estilo, letra y colores de Muffet se conservan)
    const applyDesign = async (target, src, label) => {
      if (src.text) target.text = String(src.text).slice(0, 150);
      if (src.duration) target.duration = src.duration;
      if (src.volume !== null && src.volume !== undefined) target.volume = Math.max(0, Math.min(100, Number(src.volume) || 0));
      if (src.image) {
        const m = await copy(src.image);
        if (m && m.type !== 'audio') { target.image = m.url; target.image_type = m.type; } else report.push(`${label}: no se pudo copiar la imagen`);
      }
      if (src.sound_url) {
        const m = await copy(src.sound_url);
        if (m && m.type === 'audio') { target.sound_url = m.url; target.sound = 'archivo'; } else report.push(`${label}: no se pudo copiar el sonido`);
      } else if (src.sound === 'video' && target.image_type === 'video') target.sound = 'video';
      else if (src.sound === 'ninguno') target.sound = 'ninguno';
      if (src.custom) { target.custom = true; target.html = String(src.html || ''); target.css = String(src.css || ''); target.js = String(src.js || ''); }
      else if (src.custom === false && target.custom) target.custom = false;
    };
    let n = 0;
    for (const ev of ALERT_EVENTS) {
      const src = incoming[ev]; if (!src || typeof src !== 'object') continue;
      const target = box.events[ev] = { ...(box.events[ev] || {}) };
      target.enabled = src.enabled !== false;
      await applyDesign(target, src, ev);
      if (Array.isArray(src.variations) && src.variations.length) {
        target.variations = [];
        for (const v of src.variations.slice(0, 5)) {
          const nv = { id: 'se' + Math.random().toString(36).slice(2, 8), name: String(v.name || 'Variación').slice(0, 30), enabled: v.enabled !== false, cond: v.cond,
            style: target.style, font: target.font, layout: target.layout, anim: target.anim, color_accent: target.color_accent, color_text: target.color_text, effect: 'confeti', text: target.text };
          await applyDesign(nv, v, `${ev} / ${nv.name}`);
          target.variations.push(nv);
        }
      }
      n++;
    }
    box.enabled = true;
    const alert_box = cleanAlertBox(box, channel);
    await sbUpdate('streamers', { alert_box }, { twitch_id: req.session.user.id });
    _ttlCache.delete('alertbox:' + channel);
    console.log(`[se-alerts] ${channel} importó ${n} alertas de StreamElements (${copied.size} archivos)`);
    res.json({ success: true, alert_box, imported: n, files: [...copied.values()].filter(Boolean).length, report });
  } catch (err) { console.error('[se-alerts] apply:', err.message); res.status(500).json({ error: 'No se pudo importar' }); }
});


// ══════════════════════════════════════════
//  PROPINAS CON PAYPAL
//  El dinero va DIRECTO a la cuenta PayPal del streamer (payee = su correo). SilklyBot no toca el dinero:
//  solo crea la orden, confirma con PayPal que se pagó y dispara alerta, mensaje en el chat y tiempo al subatón.
//  Variables en Render: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET y PAYPAL_MODE ('live' o 'sandbox' para pruebas).
// ══════════════════════════════════════════
const PAYPAL_MODE = (process.env.PAYPAL_MODE || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox';
const PAYPAL_API = PAYPAL_MODE === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
const TIP_CURRENCIES = ['USD', 'EUR', 'MXN', 'CAD', 'GBP'];
const TIP_MAX_AMOUNT = 500;
const paypalReady = () => !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);

let _ppToken = null; // { token, exp }
async function paypalToken() {
  if (_ppToken && _ppToken.exp > Date.now() + 60000) return _ppToken.token;
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials', signal: AbortSignal.timeout(15000)
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('PayPal no dio token (revisa PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET / PAYPAL_MODE)');
  _ppToken = { token: d.access_token, exp: Date.now() + (d.expires_in || 3000) * 1000 };
  return _ppToken.token;
}
async function paypalApi(method, pathUrl, body) {
  const r = await fetch(`${PAYPAL_API}${pathUrl}`, {
    method, signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${await paypalToken()}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = {}; try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

const cleanTipText = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
// Link de cobro de Mercado Pago (mpago.la, mpago.li, link.mercadopago.com.xx, www.mercadopago.com.xx)
const validMpLink = (u) => /^https:\/\/([a-z0-9-]+\.)*(mercadopago\.com(\.[a-z]{2})?|mpago\.la|mpago\.li)(\/[^\s<>"']*)?$/i.test(String(u || '')) && String(u).length <= 300;
const validPaypalEmail = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(String(e || ''));

// Config pública (sin el correo) + datos internos
async function getTipStreamer(username) {
  const u = String(username || '').toLowerCase();
  if (!/^[a-z0-9_]{3,25}$/.test(u)) return null;
  const s = await sbSelect('streamers', { twitch_username: u, approved: true }, 'twitch_username,public_name,tips_config,subathon_config');
  if (!s) return null;
  const t = s.tips_config || {};
  const paypalOk = !!t.enabled && validPaypalEmail(t.paypal_email);
  const mpLink = t.enabled && validMpLink(t.mp_link) ? t.mp_link : '';
  return {
    username: u, display: s.public_name || u,
    enabled: paypalOk, // PayPal (pago automático)
    mpLink,            // Mercado Pago (link externo, el streamer confirma a mano)
    email: t.paypal_email, currency: TIP_CURRENCIES.includes(t.currency) ? t.currency : 'USD',
    min: Math.max(1, Math.min(100, Number(t.min_amount) || 1)),
    subathon: s.subathon_config || {}
  };
}

// Órdenes creadas y aún no pagadas (nombre y mensaje). Si Render se reinicia en medio, se usa el nombre de PayPal.
const pendingTips = new Map(); // orderId -> { username, name, message, created }
const tipRate = new Map(); // ip -> [timestamps]
function tipRateOk(ip) {
  const now = Date.now(), arr = (tipRate.get(ip) || []).filter(t => now - t < 10 * 60000);
  if (arr.length >= 15) return false;
  arr.push(now); tipRate.set(ip, arr);
  if (tipRate.size > 2000) tipRate.clear();
  return true;
}

// Token "browser-safe" para el SDK v6 de PayPal (las apps nuevas de PayPal usan v6). Dura 15 min; lo guardamos 10 por dominio.
const _ppClientTokens = new Map(); // rootDomain -> { token, exp }
const rootDomainOf = (host) => { const parts = String(host || '').toLowerCase().split(':')[0].split('.').filter(Boolean); return parts.length >= 2 ? parts.slice(-2).join('.') : ''; };
app.get('/api/tip/client-token', async (req, res) => {
  try {
    if (!paypalReady()) return res.status(503).json({ error: 'PayPal no está configurado' });
    const domains = [...new Set([rootDomainOf(req.hostname), rootDomainOf(new URL(BASE_URL).hostname)].filter(Boolean))];
    const key = domains.join(',');
    const c = _ppClientTokens.get(key);
    if (c && c.exp > Date.now()) return res.json({ accessToken: c.token });
    const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
    const body = new URLSearchParams({ grant_type: 'client_credentials', response_type: 'client_token' });
    body.append('domains[]', domains.join(','));
    const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, { method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => ({}));
    if (!d.access_token) { console.error('[tips] client token:', r.status, JSON.stringify(d).slice(0, 300)); return res.status(502).json({ error: 'PayPal no dio el token' }); }
    _ppClientTokens.set(key, { token: d.access_token, exp: Date.now() + 10 * 60000 });
    res.json({ accessToken: d.access_token });
  } catch (e) { console.error('[tips] client token:', e.message); res.status(500).json({ error: 'Error del servidor' }); }
});

app.get('/tip/:username', (req, res) => res.sendFile(path.join(__dirname, 'tip.html')));
app.get('/propina/:username', (req, res) => res.redirect('/tip/' + encodeURIComponent(req.params.username)));

// Foto y portada de Twitch para la página de propinas (se guardan 6 horas para no preguntarle a Twitch en cada visita)
function twitchProfileFor(login) {
  return ttlCache('tipprofile:' + login, 6 * 3600000, async () => {
    const token = await ttlCache('twitch-app-token', 3 * 3600000, async () => { const t = await getTwitchAppToken(); if (!t) throw new Error('sin token de Twitch'); return t; });
    if (!token) return {};
    const r = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers: { Authorization: `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(8000) });
    const u = (await r.json())?.data?.[0] || {};
    return { avatar: u.profile_image_url || null, banner: u.offline_image_url || null, display_name: u.display_name || null };
  }).catch(() => ({}));
}
// Últimos que apoyaron (solo nombre y monto, nada de mensajes)
function recentTipsFor(login) {
  return ttlCache('tiprecent:' + login, 60000, async () => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/tips?streamer=eq.${encodeURIComponent(login)}&status=eq.completed&select=name,amount,currency&order=created_at.desc&limit=6`, { headers: sbHeaders, signal: AbortSignal.timeout(8000) });
    const list = await r.json();
    return Array.isArray(list) ? list : [];
  }).catch(() => []);
}

app.get('/api/tip/:username/info', async (req, res) => {
  try {
    const s = await getTipStreamer(req.params.username);
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const paypalOn = s.enabled && paypalReady();
    const [prof, recent, goal] = await Promise.all([twitchProfileFor(s.username), (paypalOn || s.mpLink) ? recentTipsFor(s.username) : [], goalOfType(s.username, 'money')]);
    const display = s.display === s.username && prof.display_name ? prof.display_name : s.display;
    if (!paypalOn && !s.mpLink) return res.json({ enabled: false, display, avatar: prof.avatar || null, banner: prof.banner || null });
    const out = { enabled: true, paypal: paypalOn, mp_link: s.mpLink || null, display, username: s.username, currency: s.currency, min: s.min, max: TIP_MAX_AMOUNT,
      avatar: prof.avatar || null, banner: prof.banner || null, recent, goal: goal || null };
    // merchant: el SDK de PayPal necesita saber a quién se le paga (es el mismo correo que verá quien paga en PayPal)
    if (paypalOn) Object.assign(out, { client_id: process.env.PAYPAL_CLIENT_ID, merchant: s.email, sandbox: PAYPAL_MODE !== 'live' });
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'Error del servidor' }); }
});

app.post('/api/tip/:username/order', async (req, res) => {
  try {
    if (!paypalReady()) return res.status(503).json({ error: 'Las propinas no están disponibles ahora' });
    if (!tipRateOk(proteccion.quien(req))) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
    const s = await getTipStreamer(req.params.username);
    if (!s || !s.enabled) return res.status(404).json({ error: 'Este canal no recibe propinas' });
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    if (!isFinite(amount) || amount < s.min || amount > TIP_MAX_AMOUNT) return res.status(400).json({ error: `El monto debe estar entre ${s.min} y ${TIP_MAX_AMOUNT} ${s.currency}` });
    const name = cleanTipText(req.body?.name, 25) || 'Anónimo';
    const message = cleanTipText(req.body?.message, 200);
    const value = (s.currency === 'JPY' ? Math.round(amount) : amount).toFixed(2);
    const r = await paypalApi('POST', '/v2/checkout/orders', {
      intent: 'CAPTURE',
      purchase_units: [{
        amount: { currency_code: s.currency, value },
        payee: { email_address: s.email },
        description: `Propina para ${s.display} (SilklyBot)`.slice(0, 127),
        custom_id: s.username
      }],
      application_context: { brand_name: `SilklyBot · ${s.display}`.slice(0, 127), shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW' }
    });
    if (r.status >= 300 || !r.data.id) { console.error('[tips] crear orden:', r.status, JSON.stringify(r.data).slice(0, 300)); return res.status(502).json({ error: 'PayPal no aceptó la orden. Inténtalo de nuevo.' }); }
    pendingTips.set(r.data.id, { username: s.username, name, message, created: Date.now() });
    for (const [k, v] of pendingTips) if (Date.now() - v.created > 3 * 3600000) pendingTips.delete(k);
    res.json({ id: r.data.id });
  } catch (e) { console.error('[tips] order:', e.message); res.status(500).json({ error: 'Error del servidor' }); }
});

app.post('/api/tip/:username/capture', async (req, res) => {
  try {
    const orderId = String(req.body?.orderID || '');
    if (!/^[A-Z0-9]{10,30}$/.test(orderId)) return res.status(400).json({ error: 'Orden inválida' });
    const s = await getTipStreamer(req.params.username);
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    let r = await paypalApi('POST', `/v2/checkout/orders/${orderId}/capture`, {});
    // Si ya estaba capturada (doble clic, reintento), leemos la orden tal cual está
    if (r.status === 422 && JSON.stringify(r.data).includes('ORDER_ALREADY_CAPTURED')) r = await paypalApi('GET', `/v2/checkout/orders/${orderId}`);
    if (r.status >= 300) { console.error('[tips] capturar:', r.status, JSON.stringify(r.data).slice(0, 300)); return res.status(502).json({ error: 'PayPal no completó el pago. No se te cobró.' }); }
    const pu = r.data.purchase_units?.[0] || {};
    const cap = pu.payments?.captures?.[0];
    // Comprobaciones: la orden es de ESTE canal y el dinero fue a SU correo
    const payeeOk = String(pu.payee?.email_address || '').toLowerCase() === String(s.email || '').toLowerCase();
    if (pu.custom_id !== s.username || !payeeOk || !cap) { console.error('[tips] orden no coincide', orderId, pu.custom_id, s.username); return res.status(400).json({ error: 'La orden no corresponde a este canal' }); }
    const status = cap.status === 'COMPLETED' ? 'completed' : cap.status === 'PENDING' ? 'pending' : null;
    if (!status) return res.status(400).json({ error: 'El pago no se completó' });
    const pend = pendingTips.get(orderId) || {};
    const payerName = [r.data.payer?.name?.given_name].filter(Boolean).join(' ');
    const tip = {
      streamer: s.username, paypal_order_id: orderId, paypal_capture_id: cap.id,
      name: pend.name || cleanTipText(payerName, 25) || 'Anónimo', message: pend.message || '',
      amount: Number(cap.amount?.value), currency: cap.amount?.currency_code || s.currency, status
    };
    const ins = await sbInsert('tips', tip);
    const firstTime = ins && ins.id; // si ya existía (código 23505), no se repiten alerta ni tiempo
    pendingTips.delete(orderId);
    if (firstTime && status === 'completed') {
      console.log(`[tips] ✅ ${tip.name} → #${s.username}: ${tip.amount} ${tip.currency}`);
      checkGoalReached(s.username, tip.amount, tip.currency);
      tipAlertFor(s.username, tip);
      botEvent('tip.received', { channel: s.username, name: tip.name, amount: tip.amount, currency: tip.currency });
    } else if (!firstTime && !(ins && ins.code === '23505')) {
      console.error('[tips] no se pudo guardar la propina', orderId, JSON.stringify(ins).slice(0, 200));
    }
    res.json({ ok: true, status, amount: tip.amount, currency: tip.currency });
  } catch (e) { console.error('[tips] capture:', e.message); res.status(500).json({ error: 'Error del servidor. Si se te cobró, el streamer igual lo recibió.' }); }
});


// ══════════════════════════════════════════
//  METAS  (tips_config.goals = [{ id, enabled, type, title, target, reward, ends_at, theme, started_at }])
//  Plan gratis: 1 meta · Pro: hasta 3. tips_config.goal (la vieja, una sola) se lee como la primera y se
//  sigue guardando igual a goals[0] para que nada viejo se rompa.
//  Propinas: se cuentan las completadas en la moneda del streamer desde started_at.
//  Subs/bits: los suma el bot en streamers.goal_progress = { counts: { <started_at>: n } }
//  (formato viejo { goal_id, count } también se entiende).
// ══════════════════════════════════════════
const GOAL_TYPES = ['money', 'subs', 'bits'];
function goalsOf(tc) {
  tc = tc || {};
  const list = Array.isArray(tc.goals) ? tc.goals : (tc.goal && (tc.goal.target || tc.goal.enabled) ? [{ id: 'g1', ...tc.goal }] : []);
  return list.filter(g => g && typeof g === 'object').map((g, i) => ({ ...g, id: String(g.id || 'g' + (i + 1)).slice(0, 12) }));
}
function goalCountFromProgress(gp, startedAt) {
  gp = gp || {};
  if (gp.counts && typeof gp.counts === 'object' && gp.counts[startedAt] != null) return Number(gp.counts[startedAt]) || 0;
  return gp.goal_id === startedAt ? Number(gp.count) || 0 : 0;
}
async function goalStateOne(u, tc, gp, g) {
  if (!g?.enabled || !(Number(g.target) > 0)) return { id: g?.id, enabled: false };
  const type = GOAL_TYPES.includes(g.type) ? g.type : 'money';
  const currency = TIP_CURRENCIES.includes(tc.currency) ? tc.currency : 'USD';
  const since = g.started_at || '1970-01-01T00:00:00Z';
  const endsAt = g.ends_at && !isNaN(Date.parse(g.ends_at)) ? new Date(g.ends_at).toISOString() : null;
  let current = 0;
  if (type === 'money') {
    const until = endsAt ? `&created_at=lte.${encodeURIComponent(endsAt)}` : '';
    const r = await fetch(`${SUPABASE_URL}/rest/v1/tips?streamer=eq.${u}&status=eq.completed&currency=eq.${currency}&created_at=gte.${encodeURIComponent(since)}${until}&select=amount&limit=10000`, { headers: sbHeaders, signal: AbortSignal.timeout(8000) });
    const rows = await r.json().catch(() => []);
    current = Math.round((Array.isArray(rows) ? rows : []).reduce((a, t) => a + (Number(t.amount) || 0), 0) * 100) / 100;
  } else {
    current = goalCountFromProgress(gp, since);
  }
  const target = Math.round(Number(g.target) * 100) / 100;
  const done = current >= target;
  return {
    id: g.id, enabled: true, type, title: g.title || 'Meta', reward: g.reward || '', target, current,
    currency: type === 'money' ? currency : null, unit: type === 'subs' ? 'subs' : type === 'bits' ? 'bits' : null,
    percent: Math.min(100, Math.floor(current / target * 100)), done,
    ends_at: endsAt, expired: !!(endsAt && Date.now() > Date.parse(endsAt) && !done),
    theme: g.theme || 'clasico'
  };
}
// Estado de todas las metas del canal (solo las que valen según el plan)
async function computeGoalsState(username) {
  const u = String(username || '').toLowerCase();
  if (!/^[a-z0-9_]{3,25}$/.test(u)) return null;
  const s = await liveRow(u);
  if (!s) return null;
  const tc = s.tips_config || {};
  const goals = goalsOf(tc).slice(0, limitsFor(s.plan).goals);
  return Promise.all(goals.map(g => goalStateOne(u, tc, s.goal_progress, g)));
}
const goalsStateCached = (u) => ttlCache('goal:' + String(u).toLowerCase(), 15000, () => computeGoalsState(u));
function invalidateGoal(u) { _ttlCache.delete('goal:' + String(u).toLowerCase()); }
// Una meta: por id, o la primera activa (lo que pedían los overlays y páginas de antes)
async function goalStateCached(u, id) {
  const all = await goalsStateCached(u);
  if (!all) return null;
  if (id) return all.find(g => g.id === id) || { enabled: false };
  return all.find(g => g.enabled) || { enabled: false };
}
// La primera meta activa de un tipo (para las alertas y la página de propinas)
async function goalOfType(u, type) {
  const all = await goalsStateCached(u).catch(() => null);
  return (all || []).find(g => g.enabled && g.type === type && !g.expired) || null;
}
function computeGoalState(u, id) { invalidateGoal(u); return goalStateCached(u, id); }

// Después de registrar una propina: avisar al bot si una meta de dinero pasó el 90% o se cumplió
async function checkGoalReached(username, amountAdded, currency) {
  try {
    invalidateGoal(username);
    const all = await goalsStateCached(username);
    for (const st of all || []) {
      if (!st?.enabled || st.type !== 'money' || st.currency !== currency || st.expired) continue;
      const before = st.current - amountAdded;
      const ev = { channel: String(username).toLowerCase(), id: st.id, title: st.title, target: st.target, current: st.current, currency: st.currency, reward: st.reward, unit: st.currency };
      if (st.current >= st.target && before < st.target) {
        console.log(`[tips] 🎯 meta cumplida en #${username}: ${st.title}`);
        botEvent('goal.reached', ev);
      } else if (st.current >= st.target * 0.9 && before < st.target * 0.9) {
        botEvent('goal.near', ev);
      }
    }
  } catch (e) { console.error('[tips] meta:', e.message); }
}

app.get('/overlay/goal/:username', (req, res) => res.sendFile(path.join(__dirname, 'goal-overlay.html')));
// ?meta=<id> para una meta concreta; sin nada, la primera activa (como antes)
app.get('/api/goal/state/:username', async (req, res) => {
  try {
    const st = await goalStateCached(req.params.username, req.query.meta ? String(req.query.meta).slice(0, 12) : null);
    if (!st) return res.status(404).json({ enabled: false });
    res.set('Cache-Control', 'no-store');
    res.json(st);
  } catch (e) { res.status(500).json({ enabled: false }); }
});
app.get('/api/goals/state/:username', async (req, res) => {
  try {
    const all = await goalsStateCached(req.params.username);
    if (!all) return res.status(404).json({ goals: [] });
    res.set('Cache-Control', 'no-store');
    res.json({ goals: all });
  } catch (e) { res.status(500).json({ goals: [] }); }
});
// Crear / editar / borrar una meta. body: { goal: {...id?}, reset?, remove?: id }
app.post('/api/tips-goal', requireAuth, async (req, res) => {
  try {
    const prev = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'tips_config,twitch_username,plan');
    const tc = prev?.tips_config || {};
    const uname = prev?.twitch_username || req.session.user.username;
    let goals = goalsOf(tc);
    const save = async () => {
      const first = goals[0] ? { ...goals[0] } : { enabled: false };
      delete first.id;
      await sbUpdate('streamers', { tips_config: { ...tc, goals, goal: first } }, { twitch_id: req.session.user.id });
      invalidateGoal(uname);
    };
    if (req.body?.remove) {
      goals = goals.filter(g => g.id !== String(req.body.remove));
      await save();
      return res.json({ success: true, goals, states: await computeGoalsState(uname) });
    }
    const g = req.body?.goal;
    if (!isValidObject(g)) return res.status(400).json({ error: 'Inválido' });
    const target = Math.round(Number(g.target) * 100) / 100;
    if (g.enabled && !(target > 0 && target <= 10000000)) return res.status(400).json({ error: 'Pon el monto de la meta' });
    // Sin id = meta nueva (si viene de la versión vieja del dashboard, edita la primera)
    let idx = g.id ? goals.findIndex(x => x.id === String(g.id)) : (req.body?.add ? -1 : (goals.length ? 0 : -1));
    if (idx < 0) {
      const max = limitsFor(prev?.plan).goals;
      if (goals.length >= max) return res.status(400).json({ error: max < PLAN_LIMITS.pro.goals ? `El plan gratis tiene ${max} meta — con Pro puedes tener ${PLAN_LIMITS.pro.goals} a la vez` : `Máximo ${max} metas` });
    }
    const old = idx >= 0 ? goals[idx] : {};
    let endsAt = null;
    if (g.ends_at) {
      const t = Date.parse(g.ends_at);
      if (isNaN(t)) return res.status(400).json({ error: 'Fecha límite inválida' });
      if (t < Date.now() - 60000 && (req.body?.reset || String(g.ends_at) !== String(old.ends_at))) return res.status(400).json({ error: 'La fecha límite ya pasó' });
      endsAt = new Date(t).toISOString();
    }
    const type = GOAL_TYPES.includes(g.type) ? g.type : 'money';
    const id = old.id || ('g' + Date.now().toString(36).slice(-6));
    const goal = {
      id,
      enabled: !!g.enabled,
      type,
      reward: cleanTipText(g.reward, 80),
      ends_at: endsAt,
      title: cleanTipText(g.title, 40) || 'Meta',
      target: target > 0 ? target : (old.target || 0),
      theme: ['clasico', 'neon', 'minimal'].includes(g.theme) ? g.theme : (old.theme || 'clasico'),
      // Empieza a contar desde ahora si es nueva, si pidieron reiniciarla o si cambió el tipo
      started_at: (req.body?.reset || !old.started_at || (old.type || 'money') !== type) ? new Date().toISOString() : old.started_at
    };
    if (idx >= 0) goals[idx] = goal; else goals.push(goal);
    await save();
    res.json({ success: true, goal, goals, state: await computeGoalState(uname, id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Dashboard: config y lista de propinas del streamer ──
app.post('/api/tips-config', requireAuth, async (req, res) => {
  try {
    const t = req.body?.tips_config;
    if (!isValidObject(t)) return res.status(400).json({ error: 'Inválido' });
    const email = String(t.paypal_email || '').trim();
    const mp = String(t.mp_link || '').trim();
    if (email && !validPaypalEmail(email)) return res.status(400).json({ error: 'Ese correo de PayPal no es válido' });
    if (mp && !validMpLink(mp)) return res.status(400).json({ error: 'Ese link de Mercado Pago no es válido (debe empezar con https:// y ser de mercadopago o mpago.la)' });
    if (t.enabled && !email && !mp) return res.status(400).json({ error: 'Pon tu correo de PayPal o tu link de Mercado Pago para activar las propinas' });
    const clean = {
      enabled: !!t.enabled, paypal_email: email, mp_link: mp,
      currency: TIP_CURRENCIES.includes(t.currency) ? t.currency : 'USD',
      min_amount: Math.max(1, Math.min(100, Math.round(Number(t.min_amount) || 1))),
      chat_thanks: t.chat_thanks !== false
    };
    const prev = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'tips_config');
    if (prev?.tips_config?.goal) clean.goal = prev.tips_config.goal; // las metas se guardan aparte; no se pierden
    if (prev?.tips_config?.goals) clean.goals = prev.tips_config.goals;
    await sbUpdate('streamers', { tips_config: clean }, { twitch_id: req.session.user.id });
    res.json({ success: true, tips_config: clean });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/tips', requireAuth, async (req, res) => {
  try {
    const u = String(req.session.user.username || '').toLowerCase();
    const r = await fetch(`${SUPABASE_URL}/rest/v1/tips?streamer=eq.${encodeURIComponent(u)}&select=id,paypal_order_id,created_at,name,amount,currency,message,status&order=created_at.desc&limit=50`, { headers: sbHeaders });
    const list = await r.json();
    res.json({ tips: Array.isArray(list) ? list : [], paypal_ready: paypalReady(), sandbox: PAYPAL_MODE !== 'live' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Registrar a mano una propina que llegó por fuera (Mercado Pago, etc.): sale la alerta, Muffet agradece y suma al subatón
app.post('/api/tips/manual', requireAuth, async (req, res) => {
  try {
    const u = String(req.session.user.username || '').toLowerCase();
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    if (!isFinite(amount) || amount <= 0 || amount > 100000) return res.status(400).json({ error: 'Monto inválido' });
    const currency = String(req.body?.currency || 'USD').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) || 'USD';
    const tip = {
      streamer: u, paypal_order_id: 'MANUAL-' + require('crypto').randomBytes(9).toString('hex').toUpperCase(),
      name: cleanTipText(req.body?.name, 25) || 'Anónimo', message: cleanTipText(req.body?.message, 200),
      amount, currency, status: 'completed'
    };
    const ins = await sbInsert('tips', tip);
    if (!ins || !ins.id) return res.status(500).json({ error: 'No se pudo guardar' });
    checkGoalReached(u, tip.amount, tip.currency);
    tipAlertFor(u, tip);
    botEvent('tip.received', { channel: u, name: tip.name, amount: tip.amount, currency: tip.currency });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Borrar una propina del historial (solo la quita de la lista: el dinero en PayPal no se toca)
app.delete('/api/tips/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Inválido' });
    const u = String(req.session.user.username || '').toLowerCase();
    // El filtro streamer=eq.<usuario> asegura que solo puedes borrar TUS propinas
    const r = await fetch(`${SUPABASE_URL}/rest/v1/tips?id=eq.${id}&streamer=eq.${encodeURIComponent(u)}`, { method: 'DELETE', headers: { ...sbHeaders, Prefer: 'return=representation' } });
    const del = await r.json().catch(() => []);
    if (!Array.isArray(del) || !del.length) return res.status(404).json({ error: 'No encontrada' });
    invalidateGoal(u);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/tips/test', requireAuth, async (req, res) => {
  const u = String(req.session.user.username || '').toLowerCase();
  const sent = await tipAlertFor(u, { name: 'Prueba', amount: 5, currency: 'USD', message: '¡Esto es una propina de prueba! 💸' }, { test: true });
  res.json({ success: true, sent });
});

// ══════════════════════════════════════════
//  RECOMPENSAS DE PUNTOS DE CANAL — crearlas desde Muffet y resolver sus canjes
//  Twitch solo deja que una app administre las recompensas que ELLA misma creó (mismo Client-Id).
//  Por eso solo las recompensas creadas por Muffet se pueden cumplir/reembolsar automáticamente.
// ══════════════════════════════════════════

// Una recompensa está "administrada por Muffet" si es la misma que Muffet creó para esa función
function isManagedReward(cfg) {
  return !!(cfg && cfg.reward_id && cfg.reward_id === cfg.managed_reward_id);
}

async function createTwitchReward(streamer, { title, cost, cooldownSec = 0, maxPerStream = 0, prompt = '' }) {
  const token = await getFreshTwitchToken(streamer);
  if (!token) return { ok: false, status: 401, message: 'sin token' };
  const body = {
    title, cost,
    is_enabled: true,
    background_color: '#8B5CF6',
    // Deben quedar pendientes para que Muffet los pueda cumplir o reembolsar él mismo
    should_redemptions_skip_request_queue: false,
  };
  if (prompt) body.prompt = String(prompt).slice(0, 200); // descripción que ve el viewer al canjear (Twitch permite 200 letras)
  if (cooldownSec > 0) { body.is_global_cooldown_enabled = true; body.global_cooldown_seconds = cooldownSec; }
  if (maxPerStream > 0) { body.is_max_per_stream_enabled = true; body.max_per_stream = maxPerStream; }
  const r = await fetch(`https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${streamer.twitch_id}`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, status: r.status, message: data.message || data.error || '' };
  const reward = data.data?.[0];
  if (!reward) return { ok: false, status: 502, message: 'Twitch no devolvió la recompensa' };
  return { ok: true, reward: { id: reward.id, title: reward.title, cost: reward.cost, image: reward.image?.url_1x || reward.default_image?.url_1x || '' } };
}

function friendlyRewardError(status, message) {
  const msg = String(message || '');
  if (status === 401) return 'Tu sesión de Twitch no tiene permiso para crear recompensas — cierra sesión y vuelve a entrar con Twitch.';
  if (status === 403) return 'Tu canal necesita ser afiliado o partner de Twitch para tener recompensas de puntos.';
  if (/DUPLICATE/i.test(msg)) return 'Ya tienes una recompensa con ese nombre — elige otro.';
  if (/TOO_MANY|maximum/i.test(msg)) return 'Llegaste al máximo de recompensas de Twitch (50) — borra alguna que no uses.';
  return `Twitch no pudo crear la recompensa${msg ? `: ${msg}` : ''}`;
}

// Cumple (FULFILLED) o cancela (CANCELED → Twitch devuelve los puntos al viewer) un canje pendiente.
// Si la recompensa no la creó Muffet, Twitch responde 403 y simplemente no se hace nada.
async function settleRedemption(streamer, rewardId, redemptionId, status) {
  if (!redemptionId) return false;
  try {
    const token = await getFreshTwitchToken(streamer);
    if (!token) return false;
    const r = await fetch(`https://api.twitch.tv/helix/channel_points/custom_rewards/redemptions?id=${redemptionId}&broadcaster_id=${streamer.twitch_id}&reward_id=${rewardId}`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (!r.ok) { console.error(`[redemption] No se pudo marcar ${status} (${r.status}):`, (await r.text()).slice(0, 200)); return false; }
    console.log(`[redemption] Canje ${redemptionId} → ${status}`);
    return true;
  } catch(e) { console.error('[redemption] settleRedemption error:', e.message); return false; }
}

app.post('/api/rewards/create', requireAuth, async (req, res) => {
  try {
    const { purpose, title, cost, cooldown_sec } = req.body || {};
    if (!['raffle', 'primerin', 'media'].includes(purpose)) return res.status(400).json({ error: 'Propósito inválido' });
    const cleanTitle = String(title || '').trim();
    const cleanCost = parseInt(cost);
    const cooldown = Math.max(0, parseInt(cooldown_sec) || 0);
    if (!cleanTitle || cleanTitle.length > 45) return res.status(400).json({ error: 'El nombre debe tener entre 1 y 45 caracteres.' });
    if (!Number.isInteger(cleanCost) || cleanCost < 1 || cleanCost > 1000000) return res.status(400).json({ error: 'El costo debe ser de 1 punto o más.' });
    if (cooldown > 604800) return res.status(400).json({ error: 'El enfriamiento no puede pasar de 7 días.' });

    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer) return res.status(404).json({ error: 'Streamer no encontrado' });

    // Primerin: límite de 1 canje por stream, así solo gana el primero (Muffet confía en ese límite de Twitch)
    const result = await createTwitchReward(streamer, {
      title: cleanTitle, cost: cleanCost, cooldownSec: cooldown,
      maxPerStream: purpose === 'primerin' ? 1 : 0,
    });
    if (!result.ok) {
      console.error(`[rewards] No se pudo crear la recompensa para ${streamer.twitch_username}: ${result.status} ${result.message}`);
      return res.status(result.status === 401 || result.status === 403 ? result.status : 400).json({ error: friendlyRewardError(result.status, result.message) });
    }
    console.log(`[rewards] ${streamer.twitch_username} creó la recompensa "${result.reward.title}" (${purpose})`);
    res.json({ success: true, reward: result.reward });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════
//  NOTAS DE VOZ — el viewer graba (o escribe para la voz TTS) en /voz/<canal>, canjea "🎙️ Nota de voz"
//  con sus puntos de Twitch y un mod la aprueba: suena en el overlay de alertas. Si la borran, Twitch
//  le devuelve los puntos. Se unen por la cuenta de Twitch (quien inició sesión = quien canjeó).
//  Tabla voice_notes (voz.sql) · streamers.voice_config = { enabled, cost, reward_id, managed_reward_id, allow_tts, volume, bans:[{id,login,ts,by}] }
//  Estados: awaiting_redemption (audio sin canje) · awaiting_audio (canje sin audio) · pending · approved · deleted · banned · expired
// ══════════════════════════════════════════
const VOZ_OPEN = ['awaiting_redemption', 'awaiting_audio', 'pending'];
const VOZ_WAIT_MIN = 30;           // minutos para completar la otra mitad (audio o canje)
const VOZ_KEEP_DAYS = 7;           // los audios se borran a los 7 días (menos los favoritos)
const VOZ_FREE_PER_STREAM = 10;    // plan gratis: notas aprobadas por stream
const VOZ_MAX_WAV_BYTES = 2.5 * 1024 * 1024;
const vozDefaults = (c) => ({ enabled: false, cost: 5000, pay: 'twitch', points_cost: 500, allow_tts: true, volume: 90, bans: [], reward_id: null, managed_reward_id: null, ...(c || {}) });
// Cómo se paga: 'twitch' = canjeando la recompensa con puntos del canal · 'silkly' = con los puntos de SilklyBot (!puntos), en la misma página
// Las dos formas se pueden tener prendidas a la vez (el viewer elige). Los canales de antes solo tenían "pay".
const vozPay = (cfg) => ({
  twitch: (cfg.pay_twitch ?? (cfg.pay !== 'silkly')) && !!cfg.reward_id,
  silkly: !!(cfg.pay_silkly ?? (cfg.pay === 'silkly')),
});
const vozIsOpen = (cfg) => { const p = vozPay(cfg); return !!cfg.enabled && (p.twitch || p.silkly); };
// Cobrar o devolver puntos de SilklyBot: lo hace el bot, que tiene los puntos al día en memoria
async function vozBotPoints(channel, user, delta, reason) {
  try {
    const url = `${BOT_BASE}/points`;
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6000),
      body: JSON.stringify({ secret: BOT_SECRET, channel, user, delta, reason }) });
    return await r.json().catch(() => ({ ok: false, error: 'bot' }));
  } catch (e) { return { ok: false, error: 'bot' }; }
}
const vozPaidPoints = (n) => n?.reward_id === 'silkly' ? (parseInt(String(n.redemption_id || '').replace('pts:', '')) || 0) : 0;
// Descripción de la recompensa en Twitch: le explica al viewer a dónde ir (máx. 200 letras)
const vozRewardPrompt = (canal) => {
  const host = (process.env.BASE_URL || 'https://silklybot.com').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `🎙️ Graba tu nota (máx. 15 s) en ${host}/voz/${canal} — antes o después de canjear. Si un mod la aprueba, suena en el stream. Si no, te devuelven los puntos.`.slice(0, 200);
};
const vozCanal = (v) => { const u = String(v || '').toLowerCase(); return /^[a-z0-9_]{3,25}$/.test(u) ? u : null; };
async function vozRest(method, qs, body, prefer) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/voice_notes${qs ? '?' + qs : ''}`, {
    method, headers: { ...sbHeaders, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000),
  });
  if (method !== 'GET') for (const k of _ttlCache.keys()) if (k.startsWith('voz24:')) _ttlCache.delete(k);
  const t = await r.text();
  if (!r.ok) throw new Error(`voice_notes ${r.status}: ${t.slice(0, 160)}`);
  try { return t ? JSON.parse(t) : null; } catch (e) { return null; }
}
const vozPatch = (id, data) => vozRest('PATCH', `id=eq.${encodeURIComponent(id)}`, data, 'return=representation').then(r => r?.[0] || null);
const vozPublicUrl = (path) => path ? `${SUPABASE_URL}/storage/v1/object/public/alerts/${path}` : null;
async function vozDeleteFile(path) {
  if (!path) return;
  await fetch(`${SUPABASE_URL}/storage/v1/object/alerts`, { method: 'DELETE', headers: { ...sbHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [path] }) }).catch(() => {});
}
async function vozStreamer(canal) {
  return sbSelect('streamers', { twitch_username: canal }, 'id,twitch_id,twitch_username,plan,plan_expires_at,voice_config,banned_words,live_announcement,access_token,refresh_token');
}
function vozBanned(cfg, viewerId, login) {
  return (cfg.bans || []).some(b => (viewerId && b.id === String(viewerId)) || (login && b.login === String(login).toLowerCase()));
}
// Notas aprobadas en este stream (o en las últimas 12 h si no se sabe cuándo empezó)
async function vozApprovedThisStream(streamer) {
  const started = streamer.live_announcement?.last_seen_started_at;
  const since = started && Date.now() - Date.parse(started) < 24 * 3600e3 ? started : new Date(Date.now() - 12 * 3600e3).toISOString();
  const rows = await vozRest('GET', `streamer=eq.${streamer.twitch_username}&status=eq.approved&decided_at=gte.${encodeURIComponent(since)}&select=id&limit=200`).catch(() => []);
  return (rows || []).length;
}
async function vozLimitReached(streamer) {
  if (isProPlan(effectivePlan(streamer))) return false;
  return (await vozApprovedThisStream(streamer)) >= VOZ_FREE_PER_STREAM;
}
function vozHasBannedWord(text, words) {
  const t = String(text || '').toLowerCase();
  return (Array.isArray(words) ? words : []).some(w => { w = String(w || '').trim().toLowerCase(); return w.length >= 2 && t.includes(w); });
}
// WAV PCM limpio (la página lo rehace así antes de mandarlo): devuelve la duración en segundos o null
function vozWavDuration(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12, fmt = null, dataLen = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), len = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), byteRate: buf.readUInt32LE(off + 16), bits: buf.readUInt16LE(off + 22) };
    if (id === 'data') { dataLen = Math.min(len, buf.length - off - 8); break; }
    off += 8 + len + (len % 2);
  }
  if (!fmt || dataLen === null || fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1 || fmt.channels > 2 || fmt.rate < 8000 || fmt.rate > 48000 || !fmt.byteRate) return null;
  return dataLen / fmt.byteRate;
}
// Transcripción con Whisper de Groq (si hay GROQ_API_KEY en el servidor). Si falla, la nota queda sin texto.
async function vozTranscribe(buf, filename) {
  if (!process.env.GROQ_API_KEY) return null;
  try {
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), filename || 'nota.wav');
    fd.append('model', 'whisper-large-v3-turbo');
    fd.append('response_format', 'json');
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` }, body: fd, signal: AbortSignal.timeout(20000) });
    if (!r.ok) { console.error('[voz] transcripción', r.status, (await r.text()).slice(0, 120)); return null; }
    return String((await r.json()).text || '').trim().slice(0, 400) || null;
  } catch (e) { console.error('[voz] transcripción:', e.message); return null; }
}
function vozPublicNote(n) {
  return { id: n.id, status: n.status, kind: n.kind, viewer: n.viewer_name || n.viewer_login, viewer_login: n.viewer_login, text: n.text || null, flagged: !!n.flagged,
    duration: n.duration, url: vozPublicUrl(n.audio_path), favorite: !!n.favorite, paid_silkly: n.reward_id === 'silkly', created_at: n.created_at, decided_at: n.decided_at, decided_by: n.decided_by, has_redemption: !!n.redemption_id };
}
function vozNotifyBot(canal, note) {
  botEvent('voice.new', { channel: canal, user: note.viewer_name || note.viewer_login });
}

// ── Login de viewers (para mandar notas o moderarlas). Usa el mismo regreso de Twitch: no hay que tocar la app ──
app.get('/auth/viewer', (req, res) => {
  const next = String(req.query.next || '/');
  const safeNext = /^\/(voz\/[a-z0-9_]{3,25}(\/mods)?|misiones\/[a-z0-9_]{3,25}|vincular)$/i.test(next) ? next : '/';
  const state = require('crypto').randomBytes(16).toString('hex');
  req.session.botAuthState = state;
  req.session.botAuthKind = 'viewer';
  req.session.viewerNext = safeNext;
  const otra = safeNext === '/vincular' && req.query.otra === '1' ? '&force_verify=true' : ''; // para poder cambiar de cuenta
  const mods = /\/mods$/.test(safeNext);
  const scopes = mods ? 'user:read:moderated_channels' : '';
  const url = `https://id.twitch.tv/oauth2/authorize?client_id=${TWITCH_CLIENT_ID}&redirect_uri=${encodeURIComponent(BASE_URL + '/auth/twitch/callback')}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${state}${otra}`;
  req.session.save(() => res.redirect(url));
});
app.get('/auth/viewer/logout', (req, res) => {
  const next = /^\/(voz\/[a-z0-9_]{3,25}(\/mods)?|misiones\/[a-z0-9_]{3,25}|vincular)$/i.test(String(req.query.next || '')) ? req.query.next : '/';
  delete req.session.viewer;
  req.session.save(() => res.redirect(next));
});
async function handleViewerCallback(req, res, code) {
  const next = req.session.viewerNext || '/'; delete req.session.viewerNext;
  try {
    const tr = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET, code, grant_type: 'authorization_code', redirect_uri: BASE_URL + '/auth/twitch/callback' }) });
    const tok = await tr.json();
    if (!tok.access_token) throw new Error('sin token');
    const H = { Authorization: `Bearer ${tok.access_token}`, 'Client-Id': TWITCH_CLIENT_ID };
    const u = (await (await fetch('https://api.twitch.tv/helix/users', { headers: H })).json())?.data?.[0];
    if (!u) throw new Error('sin usuario');
    const viewer = { id: u.id, login: u.login.toLowerCase(), name: u.display_name || u.login, avatar: u.profile_image_url || '', mod_of: [] };
    // ¿De qué canales es moderador? (solo si entró por la página de mods)
    if (String(tok.scope || '').includes('user:read:moderated_channels') || (Array.isArray(tok.scope) && tok.scope.includes('user:read:moderated_channels'))) {
      let cursor = '';
      for (let i = 0; i < 5; i++) {
        const d = await (await fetch(`https://api.twitch.tv/helix/moderation/channels?user_id=${u.id}&first=100${cursor ? '&after=' + cursor : ''}`, { headers: H })).json().catch(() => ({}));
        for (const c of d.data || []) viewer.mod_of.push(String(c.broadcaster_login).toLowerCase());
        cursor = d.pagination?.cursor; if (!cursor) break;
      }
    }
    // El token del viewer no se guarda: solo quién es
    req.session.viewer = viewer;
    req.session.save(() => res.redirect(next));
  } catch (e) {
    console.error('[voz] login viewer:', e.message);
    res.redirect(next + (next.includes('?') ? '&' : '?') + 'error=login');
  }
}
// ¿Puede moderar las notas de este canal? (el dueño con su sesión del dashboard, o un mod verificado con Twitch)
function vozCanModerate(req, canal) {
  if (req.session?.user && String(req.session.user.username || '').toLowerCase() === canal) return String(req.session.user.username).toLowerCase();
  const v = req.session?.viewer;
  if (v && (v.login === canal || (v.mod_of || []).includes(canal))) return v.login;
  return null;
}

// ══════════════════════════════════════════
//  MISIONES Y LOGROS. El bot lleva la cuenta (misiones.js); aquí están los ajustes del streamer y la página del viewer.
//  Gratis: 3 misiones fijas. Pro: las suyas. Los logros son iguales para todos.
// ══════════════════════════════════════════
async function misionesDb(method, qs, body) {
  return fetch(`${SUPABASE_URL}/rest/v1/missions_config?${qs}`, { method, headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' }, body: body ? JSON.stringify(body) : undefined });
}
app.get('/api/misiones', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const ch = String(req.session.user.username || '').toLowerCase();
    const r = await misionesDb('GET', `channel=eq.${encodeURIComponent(ch)}&select=config&limit=1`);
    if (r.status !== 404 && !r.ok) throw new Error('No se pudieron leer las misiones');
    const rows = r.ok ? await r.json() : [];
    res.json({ config: misionesBase.cleanConfig(rows[0]?.config), pro: await channelIsPro(ch), types: misionesBase.TYPES, free: misionesBase.FREE_LIST, achievements: misionesBase.ACHIEVEMENTS.map(a => ({ ...a, text: misionesBase.ACH_DESC[a.type].replace('{n}', a.goal) })), max: misionesBase.MAX_LIST, pending: r.status === 404 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/misiones', requireAuth, async (req, res) => {
  try {
    const ch = String(req.session.user.username || '').toLowerCase();
    const config = misionesBase.cleanConfig(req.body?.config);
    if (!(await channelIsPro(ch))) { // en gratis se guardan los interruptores, sin tocar las misiones que hizo cuando era Pro
      const r = await misionesDb('GET', `channel=eq.${encodeURIComponent(ch)}&select=config&limit=1`);
      if (r.status === 404) return res.status(503).json({ error: 'Las misiones todavía no están disponibles' });
      if (!r.ok) throw new Error('No se pudo guardar');
      const old = misionesBase.cleanConfig((await r.json())[0]?.config);
      config.list = old.list; config.per_day = old.per_day;
    }
    const up = await misionesDb('POST', 'on_conflict=channel', { channel: ch, config });
    if (up.status === 404) return res.status(503).json({ error: 'Las misiones todavía no están disponibles' });
    if (!up.ok) throw new Error('No se pudo guardar');
    botEvent('missions.changed', { channel: ch });
    res.json({ success: true, config });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Un logro en pantalla: sale en el mismo overlay de las alertas (no hay que agregar nada a OBS)
function pushLogro(ch, d, brand) {
  const clip = (s, n) => String(s ?? '').replace(/[\r\n<>]+/g, ' ').slice(0, n);
  return pushMediaAlert(ch, { type: 'logro', user: clip(d.user, 30), icon: clip(d.icon, 8), title: clip(d.title, 40), text: clip(d.text, 80), brand });
}
app.post('/api/misiones/probar', requireAuth, async (req, res) => {
  const ch = String(req.session.user.username || '').toLowerCase();
  const sent = pushLogro(ch, { user: 'Silkly_Fan', icon: '🛡️', title: 'Rey del duelo', text: 'Gana 50 duelos' }, !(await channelIsPro(ch)));
  res.json({ success: true, sent });
});
app.post('/api/internal/logro', async (req, res) => {
  const d = req.body || {};
  if (!sameText(d.secret, BOT_SECRET)) return res.status(403).end();
  res.status(204).end();
  const ch = String(d.channel || '').toLowerCase();
  pushLogro(ch, d, !(await channelIsPro(ch)));
});
app.get('/api/misiones/ver/:canal', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ch = vozCanal(req.params.canal);
  if (!ch) return res.status(404).json({ error: 'Canal no encontrado' });
  const v = req.session?.viewer;
  try {
    const r = await fetch(`${BOT_BASE}/missions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ secret: BOT_SECRET, channel: ch, user: v?.login }) });
    if (!r.ok) throw new Error('bot');
    res.json({ ...(await r.json()), viewer: v ? { name: v.name, avatar: v.avatar, owner: v.login === ch } : null });
  } catch (e) { res.status(503).json({ error: 'El bot no responde ahora mismo. Prueba en un minuto.' }); }
});
app.get('/misiones/:canal', (req, res) => res.sendFile(path.join(__dirname, 'misiones.html')));

// ── Páginas ──
app.get('/voz/:canal', (req, res) => res.sendFile(path.join(__dirname, 'voz.html')));
app.get('/voz/:canal/mods', (req, res) => res.sendFile(path.join(__dirname, 'voz-mods.html')));

// ── Viewer: info de la página y su nota ──
app.get('/api/voz/:canal/info', async (req, res) => {
  try {
    const canal = vozCanal(req.params.canal); if (!canal) return res.status(404).json({ error: 'Canal no encontrado' });
    const s = await vozStreamer(canal); if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const cfg = vozDefaults(s.voice_config), v = req.session?.viewer || null;
    let my = null;
    if (v) {
      const rows = await vozRest('GET', `streamer=eq.${canal}&viewer_id=eq.${v.id}&order=created_at.desc&limit=1`).catch(() => []);
      if (rows?.[0]) my = vozPublicNote(rows[0]);
    }
    let wallet = null;
    const pm = vozPay(cfg);
    if (v && pm.silkly) wallet = await vozBotPoints(canal, v.login, 0, 'saldo');
    res.set('Cache-Control', 'no-store');
    res.json({
      canal, enabled: vozIsOpen(cfg), cost: cfg.cost, pay_twitch: pm.twitch, pay_silkly: pm.silkly, points_cost: cfg.points_cost,
      balance: wallet?.ok ? wallet.balance : null, points_name: wallet?.name || 'puntos', points_emoji: wallet?.emoji || '🏆', points_off: wallet?.error === 'disabled',
      effects: isProPlan(effectivePlan(s)),
      allow_tts: cfg.allow_tts !== false, tts_langs: TTS_LANGS,
      viewer: v ? { login: v.login, name: v.name, avatar: v.avatar } : null, banned: v ? vozBanned(cfg, v.id, v.login) : false,
      my_note: my, wait_min: VOZ_WAIT_MIN, twitch_url: `https://www.twitch.tv/${canal}`,
      can_moderate: !!vozCanModerate(req, canal),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// ── Viewer: mandar la nota (audio WAV o texto para la voz) ──
const vozUploadLimit = new Map();
app.post('/api/voz/:canal/note', express.json({ limit: '4mb' }), async (req, res) => {
  try {
    const canal = vozCanal(req.params.canal); if (!canal) return res.status(404).json({ error: 'Canal no encontrado' });
    const v = req.session?.viewer; if (!v) return res.status(401).json({ error: 'Inicia sesión con Twitch primero' });
    if (Date.now() - (vozUploadLimit.get(v.id) || 0) < 5000) return res.status(429).json({ error: 'Espera unos segundos…' });
    vozUploadLimit.set(v.id, Date.now());
    const s = await vozStreamer(canal); if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const cfg = vozDefaults(s.voice_config);
    if (!vozIsOpen(cfg)) return res.status(400).json({ error: 'Este canal no está recibiendo notas de voz ahora' });
    const pm = vozPay(cfg);
    if (vozBanned(cfg, v.id, v.login)) return res.status(403).json({ error: 'No puedes mandar notas de voz en este canal' });
    if (await vozLimitReached(s)) return res.status(400).json({ error: `Este canal ya llegó al límite de ${VOZ_FREE_PER_STREAM} notas en este stream` });
    const open = await vozRest('GET', `streamer=eq.${canal}&viewer_id=eq.${v.id}&status=in.(${VOZ_OPEN.join(',')})&order=created_at.desc&limit=5`);
    // Si ya canjeó en Twitch y solo falta el audio, se usa ese canje; si no, paga como eligió en la página
    const waitingAudio = pm.twitch ? (open || []).find(n => n.status === 'awaiting_audio') : null;
    const paySilkly = !waitingAudio && pm.silkly && (req.body?.pay === 'silkly' || !pm.twitch);
    if (!waitingAudio && !paySilkly && !pm.twitch) return res.status(400).json({ error: 'Este canal no está recibiendo notas de voz ahora' });
    if (!waitingAudio && (open || []).length) return res.status(400).json({ error: 'Ya tienes una nota esperando. Cuando la revisen podrás mandar otra.' });

    const kind = req.body?.kind === 'tts' ? 'tts' : 'audio';
    let buf, ext, mime, duration = null, text = null, ttsLang = null;
    if (kind === 'tts') {
      if (cfg.allow_tts === false) return res.status(400).json({ error: 'Este canal solo acepta notas grabadas' });
      text = cleanTTSText(String(req.body?.text || ''), s.banned_words);
      if (text.length < 2) return res.status(400).json({ error: 'Escribe tu mensaje' });
      ttsLang = TTS_LANGS[req.body?.lang] ? req.body.lang : 'es';
      const lang = ttsLang === 'random' ? pickLang('random') : ttsLang;
      buf = (await makeTTS(text, null, lang, { premium: false })).audio;
      ext = 'mp3'; mime = 'audio/mpeg';
    } else {
      const b64 = String(req.body?.data || '').replace(/^data:[^,]+,/, '');
      buf = Buffer.from(b64, 'base64');
      if (!buf.length || buf.length > VOZ_MAX_WAV_BYTES) return res.status(400).json({ error: 'El audio es muy grande' });
      duration = vozWavDuration(buf);
      if (duration === null) return res.status(400).json({ error: 'Ese archivo no es un audio válido' });
      if (duration < 0.8 || duration > 15.5) return res.status(400).json({ error: 'La nota tiene que durar entre 1 y 15 segundos' });
      ext = 'wav'; mime = 'audio/wav';
    }
    // Con puntos de SilklyBot: se cobran aquí mismo (si algo falla después, se devuelven)
    let charged = 0;
    if (paySilkly) {
      const cost = Math.max(1, parseInt(cfg.points_cost) || 500);
      const pay = await vozBotPoints(canal, v.login, -cost, 'nota de voz');
      if (!pay.ok) {
        if (pay.error === 'insufficient') return res.status(400).json({ error: `Te faltan puntos: la nota cuesta ${cost} y tienes ${pay.balance}. Junta más en el chat 😉`, balance: pay.balance });
        if (pay.error === 'disabled') return res.status(400).json({ error: 'Los puntos de este canal están apagados' });
        return res.status(503).json({ error: 'El bot no responde ahora, intenta en un momento' });
      }
      charged = cost;
    }
    await ensureAlertsBucket();
    const fileId = crypto.randomBytes(12).toString('hex');
    const pathKey = `${canal}/voz/${fileId}.${ext}`;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/alerts/${pathKey}`, { method: 'POST', headers: { ...sbHeaders, 'Content-Type': mime, 'x-upsert': 'true' }, body: buf });
    if (!up.ok) { if (charged) await vozBotPoints(canal, v.login, charged, 'devolución (error)'); return res.status(500).json({ error: 'No se pudo guardar el audio' }); }
    const base = { kind, audio_path: pathKey, duration: duration ? Math.round(duration * 10) / 10 : null, text, tts_lang: ttsLang,
      flagged: kind === 'tts' ? false : false, viewer_name: v.name };
    let note;
    if (paySilkly) {
      note = (await vozRest('POST', '', { streamer: canal, viewer_id: v.id, viewer_login: v.login, ...base, status: 'pending', reward_id: 'silkly', redemption_id: 'pts:' + charged }, 'return=representation'))?.[0];
      vozNotifyBot(canal, note);
    } else if (waitingAudio) {
      note = await vozPatch(waitingAudio.id, { ...base, status: 'pending' });
      vozNotifyBot(canal, note);
    } else {
      note = (await vozRest('POST', '', { streamer: canal, viewer_id: v.id, viewer_login: v.login, ...base, status: 'awaiting_redemption' }, 'return=representation'))?.[0];
    }
    console.log(`[voz] ${v.login} mandó una nota (${kind}) a #${canal} → ${note?.status}`);
    res.json({ success: true, note: vozPublicNote(note) });
    // Transcribir sin hacer esperar al viewer
    if (kind === 'audio' && note) {
      const t = await vozTranscribe(buf, `${fileId}.wav`);
      if (t) await vozPatch(note.id, { text: t, flagged: vozHasBannedWord(t, s.banned_words) }).catch(() => {});
    }
  } catch (e) { console.error('[voz] subir:', e.message); if (!res.headersSent) res.status(500).json({ error: 'Error al mandar la nota' }); }
});
// ── Viewer: cancelar su nota que todavía espera el canje ──
app.post('/api/voz/:canal/cancel', async (req, res) => {
  try {
    const canal = vozCanal(req.params.canal), v = req.session?.viewer;
    if (!canal || !v) return res.status(401).json({ error: 'Inicia sesión' });
    const rows = await vozRest('GET', `streamer=eq.${canal}&viewer_id=eq.${v.id}&status=eq.awaiting_redemption&limit=5`);
    for (const n of rows || []) { await vozPatch(n.id, { status: 'expired' }); vozDeleteFile(n.audio_path); }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Canje de "🎙️ Nota de voz" (lo llama handleRewardRedemption) ──
async function handleVoiceRedemption(streamer, event) {
  const canal = String(streamer.twitch_username).toLowerCase();
  const cfg = vozDefaults(streamer.voice_config);
  const viewerId = String(event.user_id || ''), login = String(event.user_login || event.user_name || '').toLowerCase();
  const rewardId = event.reward?.id, redemptionId = event.id;
  const refund = () => isManagedReward(cfg) ? settleRedemption(streamer, rewardId, redemptionId, 'CANCELED') : null;
  if (!cfg.enabled || !vozPay(cfg).twitch || vozBanned(cfg, viewerId, login)) { await refund(); return; }
  if (await vozLimitReached(streamer)) { await refund(); botEvent('voice.limit', { channel: canal, user: event.user_name || login }); return; }
  const open = await vozRest('GET', `streamer=eq.${canal}&viewer_id=eq.${viewerId}&status=in.(${VOZ_OPEN.join(',')})&order=created_at.desc&limit=5`).catch(() => []);
  const waiting = (open || []).find(n => n.status === 'awaiting_redemption');
  if (waiting) {
    const note = await vozPatch(waiting.id, { status: 'pending', redemption_id: redemptionId, reward_id: rewardId });
    console.log(`[voz] canje de ${login} unido a su nota en #${canal}`);
    vozNotifyBot(canal, note);
    return;
  }
  if ((open || []).length) { await refund(); return; } // ya tiene una nota en revisión: se le devuelven los puntos de este canje
  await vozRest('POST', '', { streamer: canal, viewer_id: viewerId, viewer_login: login, viewer_name: event.user_name || login, status: 'awaiting_audio', redemption_id: redemptionId, reward_id: rewardId, kind: 'audio' });
  console.log(`[voz] ${login} canjeó en #${canal}; esperando que suba su audio`);
}

// ── Mods: cola, decisiones y favoritas ──
app.get('/api/voz/:canal/queue', async (req, res) => {
  try {
    const canal = vozCanal(req.params.canal); if (!canal) return res.status(404).json({ error: 'Canal no encontrado' });
    const who = vozCanModerate(req, canal); if (!who) return res.status(403).json({ error: 'Solo los mods del canal' });
    const tab = String(req.query.tab || 'pending');
    const qs = tab === 'favorites' ? `streamer=eq.${canal}&favorite=eq.true&order=decided_at.desc&limit=60`
      : tab === 'history' ? `streamer=eq.${canal}&status=in.(approved,deleted,banned)&order=decided_at.desc&limit=60`
      : `streamer=eq.${canal}&status=in.(pending,awaiting_audio)&order=created_at.asc&limit=60`;
    const rows = await vozRest('GET', qs);
    const s = await vozStreamer(canal);
    const cfg = vozDefaults(s?.voice_config);
    res.set('Cache-Control', 'no-store');
    res.json({ notes: (rows || []).map(vozPublicNote), bans: cfg.bans || [], me: who, enabled: !!cfg.enabled,
      limit: isProPlan(effectivePlan(s)) ? null : { used: await vozApprovedThisStream(s), max: VOZ_FREE_PER_STREAM } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/voz/:canal/decide', async (req, res) => {
  try {
    const canal = vozCanal(req.params.canal); if (!canal) return res.status(404).json({ error: 'Canal no encontrado' });
    const who = vozCanModerate(req, canal); if (!who) return res.status(403).json({ error: 'Solo los mods del canal' });
    const action = String(req.body?.action || '');
    const s = await vozStreamer(canal); if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const cfg = vozDefaults(s.voice_config);
    if (action === 'unban') {
      const login = String(req.body?.login || '').toLowerCase();
      cfg.bans = (cfg.bans || []).filter(b => b.login !== login);
      await sbUpdate('streamers', { voice_config: cfg }, { twitch_username: canal });
      return res.json({ success: true });
    }
    const id = String(req.body?.id || '');
    const n = (await vozRest('GET', `id=eq.${encodeURIComponent(id)}&streamer=eq.${canal}&limit=1`))?.[0];
    if (!n) return res.status(404).json({ error: 'Esa nota ya no existe' });
    const now = new Date().toISOString();
    const settle = (status) => {
      if (n.reward_id === 'silkly') return status === 'CANCELED' && vozPaidPoints(n) ? vozBotPoints(canal, n.viewer_login, vozPaidPoints(n), 'devolución nota de voz') : null;
      return n.redemption_id && isManagedReward({ reward_id: n.reward_id, managed_reward_id: cfg.managed_reward_id }) ? settleRedemption(s, n.reward_id, n.redemption_id, status) : null;
    };
    const play = async () => pushMediaAlert(canal, { type: 'voice', url: vozPublicUrl(n.audio_path), name: n.viewer_name || n.viewer_login, text: n.text || '', kind: n.kind,
      volume: cfg.volume ?? 90, brand: !isProPlan(effectivePlan(s)) });
    if (action === 'approve') {
      if (n.status !== 'pending') return res.status(400).json({ error: n.status === 'awaiting_audio' ? 'Todavía no subió su audio' : 'Esa nota ya fue revisada' });
      if (await vozLimitReached(s)) return res.status(400).json({ error: `Llegaste al límite de ${VOZ_FREE_PER_STREAM} notas en este stream del plan gratis` });
      await vozPatch(n.id, { status: 'approved', decided_by: who, decided_at: now });
      await settle('FULFILLED');
      const sent = await play();
      console.log(`[voz] ${who} aprobó la nota de ${n.viewer_login} en #${canal}`);
      return res.json({ success: true, played: !!sent });
    }
    if (action === 'delete' || action === 'ban') {
      if (!['pending', 'awaiting_audio'].includes(n.status)) return res.status(400).json({ error: 'Esa nota ya fue revisada' });
      await vozPatch(n.id, { status: action === 'ban' ? 'banned' : 'deleted', decided_by: who, decided_at: now });
      await settle('CANCELED'); // Twitch le devuelve los puntos
      if (action === 'ban' && !vozBanned(cfg, n.viewer_id, n.viewer_login)) {
        cfg.bans = [...(cfg.bans || []), { id: n.viewer_id, login: n.viewer_login, ts: now, by: who }].slice(-500);
        await sbUpdate('streamers', { voice_config: cfg }, { twitch_username: canal });
      }
      console.log(`[voz] ${who} ${action === 'ban' ? 'baneó a' : 'borró la nota de'} ${n.viewer_login} en #${canal}`);
      return res.json({ success: true });
    }
    if (action === 'favorite' || action === 'unfavorite') {
      await vozPatch(n.id, { favorite: action === 'favorite' });
      return res.json({ success: true });
    }
    if (action === 'replay') {
      if (n.status !== 'approved' || !n.audio_path) return res.status(400).json({ error: 'Solo se pueden repetir notas aprobadas' });
      const sent = await play();
      return res.json({ success: true, played: !!sent });
    }
    res.status(400).json({ error: 'Acción inválida' });
  } catch (e) { console.error('[voz] decidir:', e.message); res.status(500).json({ error: 'Error' }); }
});

// ── Dueño del canal: ajustes y recompensa ──
app.get('/api/voz-config', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,plan,plan_expires_at,voice_config');
    const cfg = vozDefaults(s?.voice_config);
    const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json({ config: { ...cfg, bans: undefined }, bans: cfg.bans || [], link: `${base}/voz/${s.twitch_username}`, mods_link: `${base}/voz/${s.twitch_username}/mods`,
      pro: isProPlan(effectivePlan(s)), free_per_stream: VOZ_FREE_PER_STREAM });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/voz-config', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'id,twitch_id,twitch_username,voice_config,access_token,refresh_token');
    const cfg = vozDefaults(s?.voice_config), b = req.body || {};
    if (typeof b.enabled === 'boolean') cfg.enabled = b.enabled;
    if (typeof b.allow_tts === 'boolean') cfg.allow_tts = b.allow_tts;
    const twitchBefore = vozPay(cfg).twitch;
    if (typeof b.pay_twitch === 'boolean') cfg.pay_twitch = b.pay_twitch;
    if (typeof b.pay_silkly === 'boolean') cfg.pay_silkly = b.pay_silkly;
    if (cfg.pay_twitch === undefined) cfg.pay_twitch = cfg.pay !== 'silkly';
    if (cfg.pay_silkly === undefined) cfg.pay_silkly = cfg.pay === 'silkly';
    delete cfg.pay;
    if (b.points_cost != null) {
      const pc = parseInt(b.points_cost);
      if (!Number.isInteger(pc) || pc < 1 || pc > 10000000) return res.status(400).json({ error: 'El precio debe ser de 1 punto o más' });
      cfg.points_cost = pc;
    }
    if (b.volume != null) cfg.volume = Math.max(0, Math.min(100, parseInt(b.volume) || 0));
    let rewardMsg = null;
    if (b.cost != null) {
      const cost = parseInt(b.cost);
      if (!Number.isInteger(cost) || cost < 1 || cost > 1000000) return res.status(400).json({ error: 'El precio debe ser de 1 punto o más' });
      if (cost !== cfg.cost && isManagedReward(cfg)) {
        const tok = await getFreshTwitchToken(s);
        const r = await fetch(`https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${s.twitch_id}&id=${cfg.reward_id}`, {
          method: 'PATCH', headers: { Authorization: `Bearer ${tok}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' }, body: JSON.stringify({ cost, prompt: vozRewardPrompt(String(s.twitch_username).toLowerCase()) }) });
        if (!r.ok) rewardMsg = 'No se pudo cambiar el precio en Twitch';
      }
      cfg.cost = cost;
    }
    // Pausar/activar la recompensa en Twitch junto con el interruptor (y pausarla si ahora se paga con puntos de SilklyBot)
    if ((typeof b.enabled === 'boolean' || vozPay(cfg).twitch !== twitchBefore) && isManagedReward(cfg)) {
      const tok = await getFreshTwitchToken(s);
      await fetch(`https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${s.twitch_id}&id=${cfg.reward_id}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${tok}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' }, body: JSON.stringify({ is_paused: !cfg.enabled || !vozPay(cfg).twitch, prompt: vozRewardPrompt(String(s.twitch_username).toLowerCase()) }) }).catch(() => {});
    }
    await sbUpdate('streamers', { voice_config: cfg }, { twitch_id: req.session.user.id });
    res.json({ success: true, config: { ...cfg, bans: undefined }, warning: rewardMsg });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/voz-config/reward', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const cfg = vozDefaults(s?.voice_config);
    const result = await createTwitchReward(s, { title: '🎙️ Nota de voz', cost: cfg.cost || 5000, prompt: vozRewardPrompt(String(s.twitch_username).toLowerCase()) });
    if (!result.ok) return res.status(result.status === 401 || result.status === 403 ? result.status : 400).json({ error: friendlyRewardError(result.status, result.message) });
    cfg.reward_id = result.reward.id; cfg.managed_reward_id = result.reward.id; cfg.enabled = true; cfg.pay_twitch = true;
    await sbUpdate('streamers', { voice_config: cfg }, { twitch_id: req.session.user.id });
    console.log(`[voz] ${s.twitch_username} creó la recompensa de notas de voz`);
    res.json({ success: true, config: { ...cfg, bans: undefined } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Limpieza: notas a medias que vencen (se devuelven los puntos) y audios viejos ──
async function vozCleanup() {
  try {
    const cut = new Date(Date.now() - VOZ_WAIT_MIN * 60000).toISOString();
    for (const n of await vozRest('GET', `status=eq.awaiting_redemption&created_at=lt.${encodeURIComponent(cut)}&limit=200`) || []) {
      await vozPatch(n.id, { status: 'expired' }); vozDeleteFile(n.audio_path);
    }
    for (const n of await vozRest('GET', `status=eq.awaiting_audio&created_at=lt.${encodeURIComponent(cut)}&limit=200`) || []) {
      await vozPatch(n.id, { status: 'expired' });
      const s = await vozStreamer(n.streamer).catch(() => null);
      if (s && n.redemption_id && isManagedReward({ reward_id: n.reward_id, managed_reward_id: vozDefaults(s.voice_config).managed_reward_id })) await settleRedemption(s, n.reward_id, n.redemption_id, 'CANCELED');
    }
    const old = new Date(Date.now() - VOZ_KEEP_DAYS * 86400000).toISOString();
    for (const n of await vozRest('GET', `favorite=eq.false&audio_path=not.is.null&status=in.(approved,deleted,banned,expired)&created_at=lt.${encodeURIComponent(old)}&limit=200`) || []) {
      await vozDeleteFile(n.audio_path); await vozPatch(n.id, { audio_path: null });
    }
  } catch (e) { if (!/voice_notes 404|relation .*voice_notes/i.test(e.message)) console.error('[voz] limpieza:', e.message); }
}
setTimeout(vozCleanup, 2 * 60 * 1000);
setInterval(vozCleanup, 10 * 60 * 1000);

async function handleRewardRedemption(event) {
  const broadcasterId = event.broadcaster_user_id;
  const rewardId = event.reward?.id;
  const username = event.user_name;
  const redemptionId = event.id; // id del canje (para cumplirlo o reembolsarlo)
  if (!broadcasterId || !rewardId || !username) return;

  // Buscar el streamer por twitch_id
  const res = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${broadcasterId}&limit=1`, { headers: sbHeaders });
  const data = await res.json();
  const streamer = data?.[0];
  if (!streamer) return;

  const channelName = streamer.twitch_username?.toLowerCase();

  // ── Nota de voz ──
  if (streamer.voice_config?.reward_id && streamer.voice_config.reward_id === rewardId) {
    await handleVoiceRedemption(streamer, event).catch(e => console.error('[voz] canje:', e.message));
    return;
  }

  // ── Media Alert (audio/video en overlay) ──
  const mediaAlerts = streamer.media_alerts || {};
  if (mediaAlerts.enabled !== false && Array.isArray(mediaAlerts.alerts)) {
    const matched = mediaAlerts.alerts.find(a => a.reward_id === rewardId && a.media_url);
    if (matched) {
      // Plan gratis: suenan las primeras 5 alertas de la lista; las demás son de Pro
      const allowedMedia = isProPlan(streamer.plan) || mediaAlerts.alerts.indexOf(matched) < PLAN_LIMITS.free.media_alerts;
      let delivered = false;
      if (allowedMedia) {
        delivered = pushMediaAlert(channelName, { type: 'alert', media_url: matched.media_url, media_type: matched.media_type || 'audio', volume: matched.volume ?? 80, redeemer: username });
        console.log(`[media-alerts] ${username} disparó "${matched.name || 'alerta'}" en #${channelName}`);
      }
      // Recompensa creada por Muffet: se cumple si la alerta llegó a un overlay; si no, se reembolsa
      if (isManagedReward({ reward_id: matched.reward_id, managed_reward_id: matched.managed_reward_id })) {
        await settleRedemption(streamer, rewardId, redemptionId, delivered ? 'FULFILLED' : 'CANCELED');
      }
      return;
    }
  } else if (Array.isArray(mediaAlerts.alerts)) {
    // Alertas desactivadas: si la recompensa la administra Muffet, se reembolsa en vez de quitarle los puntos al viewer
    const offAlert = mediaAlerts.alerts.find(a => a.reward_id === rewardId && isManagedReward({ reward_id: a.reward_id, managed_reward_id: a.managed_reward_id }));
    if (offAlert) { await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED'); return; }
  }

  const configuredRaffleReward = streamer.raffle_settings?.reward_id;
  const primerinConfig = streamer.primerin_config || {};
  const configuredPrimerinReward = primerinConfig.mode === 'reward' ? primerinConfig.reward_id : null;
  const primerinManaged = isManagedReward(primerinConfig);
  const raffleManaged = isManagedReward(streamer.raffle_settings);

  console.log(`[redemption] ${username} canjeó ${rewardId} en #${channelName} | sorteo: ${configuredRaffleReward||'ninguno'} | primerin: ${configuredPrimerinReward||'ninguno'}`);

  // ── Canje de Primerin ──
  if (configuredPrimerinReward && rewardId === configuredPrimerinReward) {
    const isPro = streamer.plan === 'pro' || streamer.plan === 'admin';
    if (!isPro) {
      console.log(`[redemption] #${channelName} no es Pro — Primerin ignorado`);
      if (primerinManaged) await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED');
      return;
    }

    const today = new Date().toISOString().split('T')[0];
    const usedToday = primerinConfig.used_today || {};
    // En modo canje confiamos en el límite de Twitch (Max redemptions per stream)
    const ranking = primerinConfig.ranking || {};
    ranking[username.toLowerCase()] = (ranking[username.toLowerCase()] || 0) + 1;
    const newConfig = { ...primerinConfig, ranking, used_today: { date: today, winner: username } };

    await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${broadcasterId}`, {
      method: 'PATCH', headers: { ...sbHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ primerin_config: newConfig })
    });
    notifyBotOf({ primerin_config: 1 });

    console.log(`[redemption] ✅ ${username} ganó Primerin en #${channelName} (${ranking[username.toLowerCase()]} victorias)`);

    botEvent('primerin.redemption', { channel: channelName, username, wins: ranking[username.toLowerCase()], message: primerinConfig.message || '' });
    if (primerinManaged) await settleRedemption(streamer, rewardId, redemptionId, 'FULFILLED');
    return;
  }

  // Primerin en modo comando pero con su recompensa todavía activa en Twitch: si la administra Muffet, se reembolsa
  if (primerinConfig.reward_id && rewardId === primerinConfig.reward_id && rewardId !== configuredRaffleReward && primerinConfig.mode !== 'reward') {
    console.log(`[redemption] Primerin de #${channelName} está en modo comando — canje de ${username} ignorado`);
    if (primerinManaged) await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED');
    return;
  }

  if (!configuredRaffleReward || rewardId !== configuredRaffleReward) return;

  // Si el sorteo está configurado para entrar solo por comando, los canjes no cuentan
  if (streamer.raffle_settings?.entry_mode === 'command') {
    console.log(`[redemption] Sorteo de #${channelName} está en modo comando — canje de ${username} ignorado`);
    if (raffleManaged) await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED');
    return;
  }

  // Verificar que hay sorteo activo
  const raffle = streamer.raffle_active || {};
  if (!raffle.active) {
    console.log(`[redemption] Sorteo no activo en #${channelName}`);
    if (raffleManaged) await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED');
    return;
  }

  const participants = raffle.participants || [];
  if (participants.includes(username)) {
    console.log(`[redemption] ${username} ya está en el sorteo`);
    if (raffleManaged) await settleRedemption(streamer, rewardId, redemptionId, 'CANCELED');
    return;
  }

  participants.push(username);
  await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${broadcasterId}`, {
    method: 'PATCH',
    headers: { ...sbHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raffle_active: { ...raffle, participants } })
  });

  console.log(`[redemption] ✅ ${username} agregado al sorteo de #${channelName} (${participants.length} participantes)`);
  if (raffleManaged) await settleRedemption(streamer, rewardId, redemptionId, 'FULFILLED');

  // Notificar en el chat via bot
  botEvent('raffle.redemption', { channel: channelName, username, count: participants.length });
}

async function getTwitchAppToken() {
  const res = await fetch(`${TW_ID}/oauth2/token?client_id=${TWITCH_CLIENT_ID}&client_secret=${TWITCH_SECRET}&grant_type=client_credentials`, { method: 'POST' });
  const data = await res.json();
  return data.access_token;
}

// Solo se registran por EventSub las alertas que el bot realmente usa por ese camino.
// Subs, regalos de subs y bits el bot los recibe directo del chat (tmi.js), no por EventSub —
// registrarlos aquí exigiría permisos extra (channel:read:subscriptions, bits:read) y no aportaría nada.
const EVENTSUB_LABELS = {
  'channel.follow': 'Seguidores',
  'channel.channel_points_custom_reward_redemption.add': 'Canjes de puntos',
};

// Registra las alertas en Twitch y devuelve qué pasó con cada una (ok / ya estaba activa / falló)
async function registerEventSub(broadcasterId, appToken) {
  const webhookUrl = BASE_URL + EVENTSUB_PATH;
  const subs = [
    { type: 'channel.follow', version: '2', condition: { broadcaster_user_id: broadcasterId, moderator_user_id: broadcasterId } },
    { type: 'channel.channel_points_custom_reward_redemption.add', version: '1', condition: { broadcaster_user_id: broadcasterId } },
  ];
  const results = [];
  for (const sub of subs) {
    const label = EVENTSUB_LABELS[sub.type] || sub.type;
    try {
      const r = await fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${appToken}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...sub, transport: { method: 'webhook', callback: webhookUrl, secret: EVENTSUB_SECRET } })
      });
      if (r.status === 202 || r.ok) { results.push({ type: sub.type, label, status: 'ok' }); continue; }
      if (r.status === 409) { results.push({ type: sub.type, label, status: 'exists' }); continue; } // ya estaba registrada
      const data = await r.json().catch(() => ({}));
      const message = data.message || data.error || `HTTP ${r.status}`;
      console.error(`[eventsub] ${sub.type} rechazada por Twitch (${r.status}): ${message}`);
      results.push({ type: sub.type, label, status: 'failed', message });
    } catch(e) {
      console.error(`[eventsub] ${sub.type} error de red: ${e.message}`);
      results.push({ type: sub.type, label, status: 'failed', message: e.message });
    }
  }
  return results;
}

// Renueva los avisos que se registraron con otra clave: crea el nuevo y borra el viejo SOLO cuando el nuevo ya está activo.
// Así nadie se queda sin alertas en el cambio. Corre al arrancar y cada 6 horas; si no hay viejos, no hace nada.
const isOurHook = (s) => /\/webhook\/twitch(\/[a-f0-9]{12})?$/.test(String(s.transport?.callback || ''));
const isCurrentHook = (s) => s.transport?.callback === BASE_URL + EVENTSUB_PATH;
async function listEventSubs(token) {
  const all = []; let cursor = '';
  for (let page = 0; page < 50; page++) {
    const r = await fetch(`${TW_API}/helix/eventsub/subscriptions${cursor ? '?after=' + encodeURIComponent(cursor) : ''}`, { headers: { Authorization: `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('Twitch ' + r.status);
    const j = await r.json(); all.push(...(j.data || []).filter(isOurHook));
    cursor = j.pagination?.cursor; if (!cursor) return all;
  }
  throw new Error('demasiadas páginas');
}
const subKey = (s) => s.type + JSON.stringify(Object.entries(s.condition || {}).filter(([, v]) => v).sort());
let renewing = false;
async function renewEventSubs(tries = 0) {
  if (renewing) return; renewing = true;
  let again = 0;
  try {
    const token = await getTwitchAppToken(); if (!token) throw new Error('sin token de app');
    const all = await listEventSubs(token), old = all.filter(s => !isCurrentHook(s));
    oldSubs = new Set(old.map(s => s.id)); oldSubsFailed = 0;
    if (!old.length) return;
    const H = { Authorization: `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' };
    const now = new Map(all.filter(isCurrentHook).map(s => [subKey(s), s.status]));
    let made = 0, gone = 0, waiting = 0;
    for (const s of old) {
      const st = now.get(subKey(s));
      if (st === 'enabled' || s.status !== 'enabled') { // el nuevo ya funciona, o el viejo ya no servía
        const d = await fetch(`${TW_API}/helix/eventsub/subscriptions?id=${encodeURIComponent(s.id)}`, { method: 'DELETE', headers: H, signal: AbortSignal.timeout(10000) });
        if (d.ok || d.status === 404) { oldSubs.delete(s.id); gone++; }
        continue;
      }
      if (st && String(st).includes('pending')) { waiting++; continue; }
      const r = await fetch(`${TW_API}/helix/eventsub/subscriptions`, { method: 'POST', headers: H, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ type: s.type, version: s.version, condition: Object.fromEntries(Object.entries(s.condition || {}).filter(([, v]) => v)), transport: { method: 'webhook', callback: BASE_URL + EVENTSUB_PATH, secret: EVENTSUB_SECRET } }) });
      if (r.ok) { made++; now.set(subKey(s), 'pending'); }
      else { oldSubsFailed++; console.error(`[eventsub] no se pudo renovar ${s.type} de ${s.condition?.broadcaster_user_id}: ${r.status} ${(await r.text()).slice(0, 160)}`); }
      await new Promise(ok => setTimeout(ok, 120)); // sin prisa, para no pasarse del límite de Twitch
    }
    console.log(`[eventsub] renovación: ${made} creados, ${waiting} esperando, ${gone} viejos borrados, ${oldSubsFailed} con error, quedan ${oldSubs.size}`);
    if (made || waiting) again = 20000;
  } catch (e) { console.error('[eventsub] renovación:', e.message); again = 60000; }
  finally {
    renewing = false;
    if (again && tries < 15) setTimeout(() => renewEventSubs(tries + 1), process.env.EVENTSUB_RENEW_TEST ? 200 : again).unref();
  }
}
if (/^https:/.test(BASE_URL) || process.env.EVENTSUB_RENEW_TEST) {
  oldSubsReady = new Promise(ok => setTimeout(() => renewEventSubs().then(ok), process.env.EVENTSUB_RENEW_TEST ? 0 : 3000));
  setInterval(() => renewEventSubs(), 6 * 60 * 60 * 1000).unref();
}

// ¿Twitch le avisa a Muffet de los follows y canjes de este canal? (para avisar en el dashboard si falta activarlo)
// ok = activa · pending = Twitch la está verificando · missing = nunca se activó · broken = Twitch la cortó (permiso revocado, etc.)
app.get('/api/eventsub/status', requireAuth, async (req, res) => {
  try {
    const uid = String(req.session.user.id);
    const data = await ttlCache('eventsub-status:' + uid, 60000, async () => {
      const appToken = await getTwitchAppToken();
      if (!appToken) throw new Error('sin token de app');
      const found = {};
      let cursor = '';
      for (let page = 0; page < 5; page++) {
        const r = await fetch(`https://api.twitch.tv/helix/eventsub/subscriptions?user_id=${uid}${cursor ? '&after=' + cursor : ''}`, {
          headers: { 'Authorization': `Bearer ${appToken}`, 'Client-Id': TWITCH_CLIENT_ID }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error('Twitch ' + r.status);
        const j = await r.json();
        for (const sub of j.data || []) {
          if (!EVENTSUB_LABELS[sub.type] || !isOurHook(sub)) continue;
          const st = sub.status === 'enabled' ? 'ok' : String(sub.status).includes('pending') ? 'pending' : 'broken';
          // Si hay varias (dominios viejos y nuevos), gana la mejor
          const rank = { ok: 3, pending: 2, broken: 1 };
          if (!found[sub.type] || rank[st] > rank[found[sub.type].status]) found[sub.type] = { status: st, twitch_status: sub.status };
        }
        cursor = j.pagination?.cursor; if (!cursor) break;
      }
      return Object.keys(EVENTSUB_LABELS).map(type => ({ type, label: EVENTSUB_LABELS[type], status: found[type]?.status || 'missing', twitch_status: found[type]?.twitch_status || null }));
    });
    res.json({ success: true, subs: data });
  } catch (err) { res.status(502).json({ error: 'No se pudo revisar con Twitch ahora' }); }
});

app.post('/api/eventsub/register', requireAuth, async (req, res) => {
  try {
    const appToken = await getTwitchAppToken();
    if (!appToken) return res.status(502).json({ error: 'No se pudo conectar con Twitch' });
    _ttlCache.delete('eventsub-status:' + String(req.session.user.id));
    const results = await registerEventSub(req.session.user.id, appToken);
    const failed = results.filter(r => r.status === 'failed');
    res.json({ success: failed.length === 0, results, failed: failed.length });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── API Horario ──
app.post('/api/schedule', requireAuth, async (req, res) => {
  try {
    const { stream_schedule } = req.body;
    await sbUpdate('streamers', { stream_schedule }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── Refrescar/obtener un access_token de Twitch válido para un streamer ──
async function refreshTwitchToken(twitchId, refreshToken) {
  try {
    const res = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: refreshToken,
        client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_SECRET,
      }).toString()
    });
    const data = await res.json();
    if (!data.access_token) { console.error('[twitch-refresh] Sin access_token:', JSON.stringify(data)); return null; }
    await sbUpdate('streamers', { access_token: data.access_token, refresh_token: data.refresh_token || refreshToken }, { twitch_id: twitchId });
    return data.access_token;
  } catch(e) { console.error('[twitch-refresh] error:', e.message); return null; }
}

async function getFreshTwitchToken(streamer) {
  if (!streamer?.access_token) return null;
  const check = await fetch('https://id.twitch.tv/oauth2/validate', { headers: { 'Authorization': `Bearer ${streamer.access_token}` } });
  if (check.ok) return streamer.access_token;
  if (!streamer.refresh_token) return null;
  return refreshTwitchToken(streamer.twitch_id, streamer.refresh_token);
}

// ── API Último clip ──
// ══════════════════════════════════════════
//  RESUMEN DEL STREAM. Los números los junta el bot (resumen.js → tabla stream_summaries); aquí se les suman
//  propinas y clips la primera vez que alguien abre el resumen. Gratis: el último stream. Pro: los últimos 30 y la comparación.
// ══════════════════════════════════════════
async function resumenRows(qs) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/stream_summaries?${qs}`, { headers: sbHeaders });
  if (r.status === 404) return null; // falta la tabla
  if (!r.ok) throw new Error('No se pudo leer el resumen');
  return r.json();
}
async function resumenExtra(row, user) {
  const from = new Date(row.started_at), to = new Date(Date.parse(row.ended_at) + 10 * 60 * 1000); // los clips del final se crean un poco después
  const range = `created_at=gte.${encodeURIComponent(from.toISOString())}&created_at=lte.${encodeURIComponent(to.toISOString())}`;
  const tr = await fetch(`${SUPABASE_URL}/rest/v1/tips?streamer=eq.${encodeURIComponent(row.channel)}&status=eq.completed&${range}&select=name,amount,currency&order=amount.desc&limit=500`, { headers: sbHeaders });
  const list = tr.ok ? await tr.json() : null;
  const totals = {};
  for (const t of list || []) totals[t.currency] = Math.round(((totals[t.currency] || 0) + Number(t.amount)) * 100) / 100;
  let clips = null;
  try {
    const st = await sbSelect('streamers', { twitch_id: user.id }, 'twitch_id,access_token,refresh_token');
    const token = await getFreshTwitchToken(st);
    if (token) {
      const cr = await fetch(`${TW_API}/helix/clips?broadcaster_id=${st.twitch_id}&first=6&started_at=${encodeURIComponent(from.toISOString())}&ended_at=${encodeURIComponent(to.toISOString())}`, { headers: { Authorization: `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID } });
      if (cr.ok) clips = ((await cr.json()).data || []).map(c => ({ title: c.title, url: c.url, thumb: c.thumbnail_url, views: c.view_count, by: c.creator_name }));
    }
  } catch (e) {}
  const extra = { tips: totals, tips_count: (list || []).length, top_tips: (list || []).slice(0, 5).map(t => ({ user: t.name || 'Anónimo', amount: Number(t.amount), currency: t.currency })), clips };
  // Se guarda cuando está completo y ya no van a aparecer clips nuevos; si no, la próxima vez se vuelve a pedir
  if (list && clips && Date.now() > to.getTime()) {
    await fetch(`${SUPABASE_URL}/rest/v1/stream_summaries?id=eq.${row.id}`, { method: 'PATCH', headers: { ...sbHeaders, Prefer: 'return=minimal' }, body: JSON.stringify({ extra }) }).catch(() => {});
  }
  return extra;
}
app.get('/api/resumenes', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const u = String(req.session.user.username || '').toLowerCase();
    const pro = await channelIsPro(u);
    const rows = await resumenRows(`channel=eq.${encodeURIComponent(u)}&order=started_at.desc&limit=31&select=id,started_at,ended_at,title:data->title,mins:data->mins,avg:data->avg,peak:data->peak,follows:data->follows,chatters:data->chatters,msgs:data->msgs`);
    if (!rows) return res.json({ pro, streams: [], pending: true });
    const live = rows.filter(r => !r.ended_at).slice(0, 1), done = rows.filter(r => r.ended_at);
    res.json({ pro, streams: [...live, ...(pro ? done.slice(0, 30) : done.slice(0, 1))], locked: pro ? 0 : Math.max(0, done.length - 1) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/resumenes/:id', requireAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ error: 'Inválido' });
    const u = String(req.session.user.username || '').toLowerCase(), chan = `channel=eq.${encodeURIComponent(u)}`;
    const row = (await resumenRows(`id=eq.${req.params.id}&${chan}&select=id,channel,started_at,ended_at,data,extra&limit=1`))?.[0];
    if (!row) return res.status(404).json({ error: 'No encontrado' });
    if (row.ended_at && !(await channelIsPro(u))) { // en el plan gratis solo se abre el último terminado
      const last = (await resumenRows(`${chan}&ended_at=not.is.null&order=started_at.desc&limit=1&select=id`))?.[0];
      if (String(last?.id) !== String(row.id)) return res.status(403).json({ error: 'El historial es de Pro' });
    }
    if (row.ended_at && !row.extra) row.extra = await resumenExtra(row, req.session.user);
    res.json({ id: row.id, started_at: row.started_at, ended_at: row.ended_at, data: row.data, extra: row.extra || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/clips/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    res.json(await ttlCache('clips:' + username, 60000, async () => {
    const url = `${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&approved=eq.true&select=twitch_id,access_token,refresh_token&limit=1`;
    const result = await fetch(url, { headers: sbHeaders });
    const data = await result.json();
    const streamer = data?.[0];
    const token = streamer && await getFreshTwitchToken(streamer);
    if (!token) return [];

    const r = await fetch(`https://api.twitch.tv/helix/clips?broadcaster_id=${streamer.twitch_id}&first=4`, {
      headers: { 'Authorization': `Bearer ${token}`, 'Client-Id': TWITCH_CLIENT_ID }
    });
    const clipData = await r.json();
    const clips = (clipData.data || []).map(c => ({
      id: c.id, title: c.title,
      url: c.url, thumbnail: c.thumbnail_url,
      views: c.view_count, created: c.created_at,
      duration: Math.round(c.duration)
    }));
    return clips;
    }));
  } catch(err) { res.json([]); }
});
app.get('/overlay/spotify/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const plan = await ttlCache('spotifyplan:' + username, 60000, async () => {
      const url = `${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&approved=eq.true&select=plan&limit=1`;
      const result = await fetch(url, { headers: sbHeaders });
      const data = await result.json();
      return data?.[0]?.plan || null;
    });
    if (!plan) return res.status(404).send('Canal no encontrado');
    res.sendFile(path.join(__dirname, 'spotify-overlay.html'));
  } catch(err) { res.status(500).send('Error'); }
});

app.get('/api/overlay/spotify/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    // Varios overlays/pestañas abiertos comparten una consulta cada 4 s (cuida a Supabase y los límites de Spotify)
    const { payload, ts } = await ttlCache('spotify:' + username, 4000, async () => {
      const streamer = await liveRow(username);
      if (!streamer?.spotify_token) return { payload: { playing: false }, ts: Date.now() };

      let token = streamer.spotify_token;
      let r = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (r.status === 401 && streamer.spotify_refresh) {
        token = await refreshSpotifyToken(streamer.spotify_refresh, streamer.spotify_client_id, streamer.spotify_client_secret);
        if (token) {
          await sbUpdate('streamers', { spotify_token: token }, { twitch_username: username });
          r = await fetch('https://api.spotify.com/v1/me/player/currently-playing', { headers: { 'Authorization': `Bearer ${token}` } });
        }
      }
      if (r.status === 204 || !r.ok) return { payload: { playing: false }, ts: Date.now() };
      const data = await r.json();
      if (!data.item) return { payload: { playing: false }, ts: Date.now() };
      return {
        ts: Date.now(),
        payload: {
          playing: true,
          track: data.item.name,
          artist: data.item.artists.map(a => a.name).join(', '),
          album: data.item.album.name,
          image: data.item.album.images?.[1]?.url || data.item.album.images?.[0]?.url || '',
          progress_ms: data.progress_ms,
          duration_ms: data.item.duration_ms,
          is_playing: data.is_playing,
          overlay_opacity: streamer.spotify_config?.overlay_opacity ?? 100,
          bg_opacity: streamer.spotify_config?.bg_opacity ?? 75,
          theme: streamer.spotify_config?.theme || 'classic',
          layout: streamer.spotify_config?.layout === 'vertical' ? 'vertical' : 'horizontal',
          cover: streamer.spotify_config?.cover === 'disc' ? 'disc' : 'square',
          lite: streamer.spotify_config?.lite === 'on' || streamer.spotify_config?.lite === true
        }
      };
    });
    // Si la respuesta viene de la caché, el progreso se adelanta lo que pasó desde que se leyó
    if (payload.playing && payload.is_playing) {
      const elapsed = Date.now() - ts;
      const progress = Math.min((payload.progress_ms || 0) + elapsed, payload.duration_ms || Infinity);
      const remaining = Math.max((payload.duration_ms || 0) - progress, 0);
      const nextMs = Math.min(Math.max(remaining + 600, 1500), 10000); // al final de la canción, consulta justo después
      return res.json({ ...payload, progress_ms: progress, next_ms: nextMs });
    }
    res.json({ ...payload, next_ms: 10000 });
  } catch(err) { res.json({ playing: false }); }
});

app.post('/api/youtube-music', requireAuth, async (req, res) => {
  try {
    const { youtube_music_config } = req.body;
    if (!isValidObject(youtube_music_config)) return res.status(400).json({ error: 'Inválido' });
    await sbUpdate('streamers', { youtube_music_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── LEMON SQUEEZY CHECKOUT ──
app.post('/api/checkout', requireAuth, async (req, res) => {
  try {
    const { variant_id } = req.body;
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer) return res.status(404).json({ error: 'Streamer no encontrado' });

    const validVariants = [
      process.env.LEMONSQUEEZY_VARIANT_MONTHLY,
      process.env.LEMONSQUEEZY_VARIANT_QUARTERLY,
      process.env.LEMONSQUEEZY_VARIANT_BIANNUAL,
      process.env.LEMONSQUEEZY_VARIANT_ANNUAL,
    ];
    if (!validVariants.includes(String(variant_id))) return res.status(400).json({ error: 'Plan inválido' });

    const checkoutRes = await fetch('https://api.lemonsqueezy.com/v1/checkouts', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.LEMONSQUEEZY_API_KEY}`,
        'Content-Type': 'application/vnd.api+json',
        'Accept': 'application/vnd.api+json',
      },
      body: JSON.stringify({
        data: {
          type: 'checkouts',
          attributes: {
            checkout_data: {
              custom: { twitch_id: String(req.session.user.id) },
            },
            product_options: {
              redirect_url: `${/^((www\.)?silklybot\.com|[a-z0-9-]+\.onrender\.com)$/.test(req.get('host')) ? 'https://' + req.get('host') : BASE_URL}/dashboard?upgraded=1`, // vuelve a la misma dirección donde inició sesión
            },
          },
          relationships: {
            store: { data: { type: 'stores', id: String(process.env.LEMONSQUEEZY_STORE_ID) } },
            variant: { data: { type: 'variants', id: String(variant_id) } },
          },
        },
      }),
    });

    const checkoutData = await checkoutRes.json();
    if (!checkoutRes.ok) console.error('[LS Checkout]', checkoutRes.status, JSON.stringify(checkoutData.errors || '').slice(0, 300));
    const url = checkoutData.data?.attributes?.url;
    if (!url) return res.status(500).json({ error: 'No se pudo crear el checkout' });
    res.json({ url });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/cancel-subscription', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer?.lemon_subscription_id) return res.status(400).json({ error: 'No tienes suscripción activa' });

    await fetch(`https://api.lemonsqueezy.com/v1/subscriptions/${streamer.lemon_subscription_id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${process.env.LEMONSQUEEZY_API_KEY}`, 'Accept': 'application/vnd.api+json' },
    });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/mod-config', requireAuth, async (req, res) => {
  try {
    const { mod_config } = req.body;
    await sbUpdate('streamers', { mod_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/live-announcement', requireAuth, async (req, res) => {
  try {
    const { live_announcement } = req.body;
    if (!isValidObject(live_announcement)) return res.status(400).json({ error: 'Inválido' });
    await sbUpdate('streamers', { live_announcement }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/reset-command-stats', requireAuth, async (req, res) => {
  try {
    await sbUpdate('streamers', { command_stats: {} }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/points-clean-broadcaster', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username.toLowerCase();
    const result = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${req.session.user.id}&select=viewer_points`, { headers: sbHeaders });
    const data = await result.json();
    const viewer_points = data?.[0]?.viewer_points || {};
    delete viewer_points[username];
    await sbUpdate('streamers', { viewer_points }, { twitch_id: req.session.user.id });
    botEvent('points.remove', { channel: username, user: username }); // el bot tiene los puntos en memoria: que lo quite también
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/primerin', requireAuth, async (req, res) => {
  try {
    const { primerin_config } = req.body;
    if (!isValidObject(primerin_config)) return res.status(400).json({ error: 'Inválido' });
    await sbUpdate('streamers', { primerin_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/emojigame', requireAuth, async (req, res) => {
  try {
    const { emojigame_config } = req.body;
    if (!isValidObject(emojigame_config)) return res.status(400).json({ error: 'Inválido' });
    await sbUpdate('streamers', { emojigame_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── Subatón ──
// Estilos del overlay del subatón. wolf/oso son exclusivos (se pueden habilitar a otros canales desde el panel admin con feature_flags.themes)
const SUBATHON_THEMES = ['clasico', 'solo', 'neon', 'cyber', 'glass', 'arcade', 'fuego', 'wolf', 'oso'];
function subathonThemeAllowed(theme, streamer) {
  if (!SUBATHON_THEMES.includes(theme)) return false;
  const u = String(streamer?.twitch_username || '').toLowerCase();
  const flags = streamer?.feature_flags?.themes || [];
  if (theme === 'wolf') return ['lordlonelywolf', 'elosoking1'].includes(u) || flags.includes('wolf');
  if (theme === 'oso') return u === 'elosoking1' || flags.includes('oso');
  return true;
}

app.post('/api/subathon-config', requireAuth, async (req, res) => {
  try {
    const { subathon_config } = req.body;
    if (!isValidObject(subathon_config)) return res.status(400).json({ error: 'Inválido' });
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (streamer?.plan !== 'pro' && streamer?.plan !== 'admin') return res.status(403).json({ error: 'Función exclusiva de Pro' });
    if (subathon_config.theme !== undefined && !subathonThemeAllowed(subathon_config.theme, streamer)) return res.status(400).json({ error: 'Ese estilo no está disponible para tu canal' });
    if (subathon_config.linked_channels !== undefined) {
      const own = String(streamer?.twitch_username || '').toLowerCase();
      const raw = Array.isArray(subathon_config.linked_channels) ? subathon_config.linked_channels : [];
      const clean = [...new Set(raw.map(c => String(c || '').toLowerCase().replace(/^[#@]+/, '').replace(/^https?:\/\/(www\.)?twitch\.tv\//, '').trim()).filter(c => /^[a-z0-9_]{3,25}$/.test(c) && c !== own))];
      if (clean.length > 5) return res.status(400).json({ error: 'Máximo 5 canales vinculados' });
      subathon_config.linked_channels = clean;
    }
    const current = streamer?.subathon_config || {};
    // Solo actualizar los campos de configuración — nunca pisar running/target_end_time/remaining_seconds desde aquí
    const merged = { ...current, ...subathon_config };
    await sbUpdate('streamers', { subathon_config: merged }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/subathon/control', requireAuth, async (req, res) => {
  try {
    const { action, minutes } = req.body;
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (streamer?.plan !== 'pro' && streamer?.plan !== 'admin') return res.status(403).json({ error: 'Función exclusiva de Pro' });
    const cfg = streamer?.subathon_config || {};
    let updated = { ...cfg };

    if (action === 'start') {
      const startSeconds = Math.max(0, (parseFloat(minutes) || 0) * 60);
      updated = { ...cfg, running: true, target_end_time: new Date(Date.now() + startSeconds * 1000).toISOString(), remaining_seconds: 0, contributors: {} };
    } else if (action === 'pause') {
      if (cfg.running && cfg.target_end_time) {
        const secondsLeft = Math.max(0, Math.floor((new Date(cfg.target_end_time).getTime() - Date.now()) / 1000));
        updated = { ...cfg, running: false, remaining_seconds: secondsLeft };
      }
    } else if (action === 'resume') {
      const secondsLeft = cfg.remaining_seconds || 0;
      updated = { ...cfg, running: true, target_end_time: new Date(Date.now() + secondsLeft * 1000).toISOString() };
    } else if (action === 'adjust') {
      const deltaSeconds = (parseFloat(minutes) || 0) * 60;
      if (cfg.running && cfg.target_end_time) {
        const currentEnd = new Date(cfg.target_end_time).getTime();
        const newEnd = Math.max(Date.now(), currentEnd + deltaSeconds * 1000);
        updated = { ...cfg, target_end_time: new Date(newEnd).toISOString() };
      } else {
        updated = { ...cfg, remaining_seconds: Math.max(0, (cfg.remaining_seconds || 0) + deltaSeconds) };
      }
    } else if (action === 'stop') {
      updated = { ...cfg, running: false, remaining_seconds: 0, target_end_time: null };
    } else {
      return res.status(400).json({ error: 'Acción inválida' });
    }

    await sbUpdate('streamers', { subathon_config: updated }, { twitch_id: req.session.user.id });
    res.json({ success: true, subathon_config: updated });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Estado público — usado por el overlay y el panel del dashboard (polling, sin auth para que el overlay de OBS pueda leerlo)
app.get('/api/subathon/state/:username', async (req, res) => {
  try {
    const u = req.params.username.toLowerCase();
    const streamer = await liveRow(u);
    const cfg = streamer?.subathon_config || {};
    res.json({
      enabled: !!cfg.enabled,
      theme: subathonThemeAllowed(cfg.theme, streamer) ? cfg.theme : 'clasico',
      running: !!cfg.running,
      target_end_time: cfg.target_end_time || null,
      remaining_seconds: cfg.remaining_seconds || 0,
    });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.get('/overlay/subathon/:username', (req, res) => {
  res.sendFile(path.join(__dirname, 'subathon-overlay.html'));
});

app.get('/api/counters/state/:username', async (req, res) => {
  try {
    const name = (req.query.name || '').toLowerCase().trim();
    if (!name) return res.status(400).json({ error: 'Falta el nombre del contador' });
    const u = req.params.username.toLowerCase();
    const streamer = await liveRow(u);
    const counters = streamer?.counters || {};
    const theme = subathonThemeAllowed(String(req.query.theme || ''), streamer) ? String(req.query.theme) : 'clasico'; // mismos estilos que el subatón; los exclusivos se validan aquí
    if (counters[name] === undefined) return res.json({ exists: false, value: null, name, theme });
    res.json({ exists: true, value: counters[name], name, theme });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.get('/overlay/counter/:username', (req, res) => {
  res.sendFile(path.join(__dirname, 'counter-overlay.html'));
});


// Operaciones atómicas sobre UN contador: lee los datos frescos de la BD y cambia solo esa clave
// (así el dashboard nunca pisa lo que el chat acaba de sumar)
const COUNTER_NAME_RE = /^[a-z0-9_]{1,20}$/;
const COUNTER_MAX = 999999999;
const _counterOpLocks = new Map();
function withCounterOpLock(key, fn) {
  const prev = _counterOpLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _counterOpLocks.set(key, next);
  next.finally(() => { if (_counterOpLocks.get(key) === next) _counterOpLocks.delete(key); }).catch(() => {});
  return next;
}
app.get('/api/counters', requireAuth, async (req, res) => {
  try {
    const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'counters');
    res.json({ counters: st?.counters || {} });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/counters/op', requireAuth, async (req, res) => {
  try {
    const { name, op } = req.body || {};
    const n = Number.isFinite(Number(req.body?.value)) ? Math.trunc(Number(req.body.value)) : 0;
    const key = String(name || '').toLowerCase();
    if (!COUNTER_NAME_RE.test(key)) return res.status(400).json({ error: 'Nombre inválido (solo letras, números y guion bajo, máx. 20)' });
    if (!['create', 'add', 'set', 'reset', 'delete'].includes(op)) return res.status(400).json({ error: 'Operación inválida' });
    const out = await withCounterOpLock('op:' + req.session.user.id, async () => {
      const st = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'counters,twitch_username');
      if (!st) return { status: 404, body: { error: 'Streamer no encontrado' } };
      const counters = { ...(st.counters || {}) };
      if (op === 'create') {
        if (counters[key] !== undefined) return { status: 409, body: { error: 'Ese contador ya existe' } };
        if (Object.keys(counters).length >= 50) return { status: 400, body: { error: 'Máximo 50 contadores' } };
        counters[key] = 0;
      } else if (counters[key] === undefined) {
        return { status: 404, body: { error: 'Ese contador ya no existe (¿lo borraron desde el chat?)', counters } };
      } else if (op === 'delete') delete counters[key];
      else if (op === 'reset') counters[key] = 0;
      else if (op === 'add') counters[key] = Math.min(COUNTER_MAX, Math.max(0, (Number(counters[key]) || 0) + n));
      else if (op === 'set') counters[key] = Math.min(COUNTER_MAX, Math.max(0, n));
      await sbUpdate('streamers', { counters }, { twitch_id: req.session.user.id });
      _ttlCache.delete('counters:' + String(st.twitch_username || '').toLowerCase());
      return { status: 200, body: { success: true, counters } };
    });
    res.status(out.status).json(out.body);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/counters', requireAuth, async (req, res) => {
  try {
    const { counters } = req.body;
    if (!isValidObject(counters)) return res.status(400).json({ error: 'Inválido' });
    const entries = Object.entries(counters);
    if (entries.length > 50 || entries.some(([k, v]) => !COUNTER_NAME_RE.test(k) || !Number.isInteger(v) || v < 0 || v > COUNTER_MAX)) return res.status(400).json({ error: 'Contadores inválidos' });
    await sbUpdate('streamers', { counters }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/counters-permission', requireAuth, async (req, res) => {
  try {
    const { counters_permission } = req.body;
    const valid = ['everyone', 'sub', 'vip', 'mod'];
    if (!Array.isArray(counters_permission) || !counters_permission.every(p => valid.includes(p))) {
      return res.status(400).json({ error: 'Inválido' });
    }
    await sbUpdate('streamers', { counters_permission }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── Clips automáticos: los ajustes viven en feature_flags.clips y los usa el bot (clips.js). En gratis sale 1 por stream ──
app.get('/api/clips-auto', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags,plan,plan_expires_at');
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    res.set('Cache-Control', 'no-store');
    res.json({ config: clipsBase.cleanConfig(s.feature_flags?.clips), pro: isProPlan(effectivePlan(s)), free: clipsBase.GRATIS, top: clipsBase.TOPE, durs: clipsBase.DURACIONES });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/clips-auto', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags');
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const config = clipsBase.cleanConfig(req.body?.config);
    const r = await sbUpdate('streamers', { feature_flags: { ...(s.feature_flags || {}), clips: config } }, { twitch_id: req.session.user.id });
    if (!r?.feature_flags?.clips) throw new Error('No se pudo guardar');
    res.json({ success: true, config });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const discord = require('./discord')({ app, requireAuth, newOauthState, takeOauthState, BASE_URL, BOT_SECRET, SUPABASE_URL, sbHeaders }); // sección Discord

// ── Meter o sacar el bot del chat (feature_flags.bot_off). Sin esa marca, el bot está dentro: así siguen los canales de siempre ──
app.get('/api/bot/chat', requireAuth, async (req, res) => {
  try {
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'feature_flags,bot_status');
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const b = s.bot_status || {};
    res.set('Cache-Control', 'no-store');
    res.json({ on: s.feature_flags?.bot_off !== true, since: s.feature_flags?.bot_on_at || null, in_chat: b.in_chat === true, banned: b.banned === true, mod: b.mod ?? null, updated_at: b.updated_at || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/bot/chat', requireAuth, async (req, res) => {
  try {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'Inválido' });
    const s = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'twitch_username,feature_flags,system_commands,plan,plan_expires_at,lemon_subscription_id');
    if (!s) return res.status(404).json({ error: 'Canal no encontrado' });
    const on = req.body.on, flags = { ...(s.feature_flags || {}), bot_off: !on };
    if (on) { flags.bot_on_at = new Date().toISOString(); flags.bot_hi = req.body.hi === true; }
    const gift = on ? startRefGift(s, flags) : {};
    const upd = { feature_flags: flags, ...gift };
    if (on && s.system_commands?.muffet === false) upd.system_commands = { ...s.system_commands, muffet: true }; // que no entre dormido
    const r = await sbUpdate('streamers', upd, { twitch_id: req.session.user.id });
    if (r?.feature_flags?.bot_off !== !on) throw new Error('No se pudo guardar');
    if (gift.plan) { _ttlCache.delete('plan:' + String(s.twitch_username).toLowerCase()); console.log(`[ref] 🎁 ${s.twitch_username} metió el bot: Pro hasta ${gift.plan_expires_at}`); }
    res.json({ success: true, feature_flags: r.feature_flags, system_commands: r.system_commands, gift: !!gift.plan, plan: r.plan, plan_expires_at: r.plan_expires_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/system-commands', requireAuth, async (req, res) => {
  try {
    const { system_commands } = req.body;
    if (!isValidObject(system_commands)) return res.status(400).json({ error: 'Inválido' });
    await sbUpdate('streamers', { system_commands }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── APIs de Premios y Canjes ──
app.get('/api/redeem-requests', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    res.json(streamer?.redeem_requests || []);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/redeem-requests/complete', requireAuth, async (req, res) => {
  try {
    const { id } = req.body;
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const requests = (streamer?.redeem_requests || []).map(r => r.id === id ? { ...r, status: 'completed' } : r);
    await sbUpdate('streamers', { redeem_requests: requests }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/redeem-requests/delete', requireAuth, async (req, res) => {
  try {
    const { id } = req.body;
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const requests = (streamer?.redeem_requests || []).filter(r => r.id !== id);
    await sbUpdate('streamers', { redeem_requests: requests }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/points-config', requireAuth, async (req, res) => {
  try {
    const { points_config } = req.body;
    if (!isValidObject(points_config)) return res.status(400).json({ error: 'Config inválida' });
    await sbUpdate('streamers', { points_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/points-ranking', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const points = streamer?.viewer_points || {};
    const ranking = Object.entries(points)
      .map(([username, xp]) => ({ username, xp }))
      .sort((a, b) => b.xp - a.xp);
    res.json(ranking);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// API — guardar credenciales de Spotify
app.post('/api/spotify/credentials', requireAuth, async (req, res) => {
  try {
    const spotify_client_id = req.body.spotify_client_id; let spotify_client_secret = req.body.spotify_client_secret;
    if (spotify_client_id && !spotify_client_secret) { // la clave guardada no se manda al navegador: vacía significa "deja la que está"
      const cur = await sbSelect('streamers', { twitch_id: req.session.user.id }, 'spotify_client_id,spotify_client_secret');
      if (cur?.spotify_client_id === spotify_client_id) spotify_client_secret = cur.spotify_client_secret;
    }
    if (!spotify_client_id || !spotify_client_secret) return res.status(400).json({ error: 'Faltan credenciales' });
    await sbUpdate('streamers', { spotify_client_id, spotify_client_secret }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── Spotify OAuth ──
app.get('/auth/spotify', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const clientId = streamer?.spotify_client_id;
    if (!clientId) return res.redirect('/dashboard?spotify=nocreds');
    const url = `https://accounts.spotify.com/authorize?client_id=${encodeURIComponent(clientId)}&response_type=code&redirect_uri=${encodeURIComponent(BASE_URL+'/auth/spotify/callback')}&scope=${encodeURIComponent(SPOTIFY_SCOPES)}&state=${newOauthState(req, 'spotify')}`;
    req.session.save(() => res.redirect(url));
  } catch(err) { res.redirect('/dashboard?spotify=error'); }
});

app.get('/auth/spotify/callback', requireAuth, async (req, res) => {
  const { code, error } = req.query;
  if (error || !code || !takeOauthState(req, 'spotify')) return res.redirect('/dashboard?section=settings&spotify=error');
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const clientId = streamer?.spotify_client_id;
    const clientSecret = streamer?.spotify_client_secret;
    if (!clientId || !clientSecret) return res.redirect('/dashboard?spotify=nocreds');
    const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: BASE_URL+'/auth/spotify/callback' }).toString()
    });
    const data = await tokenRes.json();
    if (!data.access_token) return res.redirect('/dashboard?spotify=error');
    await sbUpdate('streamers', { spotify_token: data.access_token, spotify_refresh: data.refresh_token }, { twitch_id: req.session.user.id });
    res.redirect('/dashboard?spotify=success');
  } catch(err) { res.redirect('/dashboard?spotify=error'); }
});

// Refresh Spotify token
async function refreshSpotifyToken(refreshToken, clientId, clientSecret) {
  if (!clientId || !clientSecret) return null;
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString()
  });
  const data = await res.json();
  return data.access_token || null;
}

// API — canción actual
app.get('/api/spotify/current', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    let token = streamer?.spotify_token;
    if (!token) return res.json({ connected: false });

    // Refrescar token si expiró
    let r = await fetch('https://api.spotify.com/v1/me/player/currently-playing', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (r.status === 401 && streamer.spotify_refresh) {
      token = await refreshSpotifyToken(streamer.spotify_refresh, streamer.spotify_client_id, streamer.spotify_client_secret);
      if (token) {
        await sbUpdate('streamers', { spotify_token: token }, { twitch_id: req.session.user.id });
        r = await fetch('https://api.spotify.com/v1/me/player/currently-playing', { headers: { 'Authorization': `Bearer ${token}` } });
      }
    }
    if (r.status === 204) return res.json({ connected: true, playing: false, queue: [] });
    const data = await r.json();

    // Obtener cola
    let queue = [];
    try {
      const qr = await fetch('https://api.spotify.com/v1/me/player/queue', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (qr.ok) {
        const qd = await qr.json();
        queue = (qd.queue || []).slice(0, 8).map(t => ({
          name: t.name,
          artist: t.artists?.[0]?.name || '',
          image: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || ''
        }));
      }
    } catch(e) {}

    res.json({
      connected: true,
      playing: true,
      track: data.item?.name,
      artist: data.item?.artists?.[0]?.name,
      album_art: data.item?.album?.images?.[0]?.url,
      progress_ms: data.progress_ms,
      duration_ms: data.item?.duration_ms,
      queue
    });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// API — listar recompensas de puntos del canal
app.get('/api/raffle/rewards', requireAuth, async (req, res) => {
  try {
    const data = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_id=eq.${req.session.user.id}&limit=1`, { headers: sbHeaders });
    const streamer = (await data.json())?.[0];
    const token = await getFreshTwitchToken(streamer);
    if (!token) return res.status(400).json({ error: 'Sin token de Twitch — reconecta tu cuenta' });
    const r = await fetch(`https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${streamer.twitch_id}&only_manageable_rewards=false`, {
      headers: { 'Authorization': `Bearer ${token}`, 'Client-Id': process.env.TWITCH_CLIENT_ID }
    });
    if (!r.ok) {
      const err = await r.json();
      console.error('[rewards] Twitch error:', r.status, JSON.stringify(err));
      return res.status(400).json({ error: err.message || `Error Twitch ${r.status}`, details: err });
    }
    const rewards = await r.json();
    res.json({ rewards: rewards.data || [] });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// API — config de Spotify
app.post('/api/spotify/config', requireAuth, async (req, res) => {
  try {
    const { spotify_config } = req.body;
    await sbUpdate('streamers', { spotify_config }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// API — desconectar Spotify
app.post('/api/spotify/disconnect', requireAuth, async (req, res) => {
  try {
    await sbUpdate('streamers', { spotify_token: null, spotify_refresh: null }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/youtube-videos/:channelId', async (req, res) => {
  try {
    const { channelId } = req.params;
    if (!/^[\w-]{1,64}$/.test(channelId)) return res.json([]);
    res.json(await ttlCache('ytvideos:' + channelId, 5 * 60000, async () => {
    const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
    const response = await fetch(rssUrl);
    if (!response.ok) return [];
    const xml = await response.text();
    const videos = [];
    const entries = xml.split('<entry>').slice(1);
    for (const entry of entries.slice(0, 4)) {
      const videoId = entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)?.[1];
      const title = entry.match(/<title>(.*?)<\/title>/)?.[1]?.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
      const published = entry.match(/<published>(.*?)<\/published>/)?.[1];
      if (videoId && title) {
        videos.push({
          videoId, title,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          thumb: `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
          date: published ? new Date(published).toLocaleDateString('es-DO',{day:'numeric',month:'short',year:'numeric'}) : ''
        });
      }
    }
    return videos;
    }));
  } catch(err) { res.json([]); }
});

app.get('/overlay/sorteo/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const url = `${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&approved=eq.true&select=plan&limit=1`;
    const data = await ttlCache('sorteopag:' + username, 15000, async () => (await fetch(url, { headers: sbHeaders })).json());
    if (!data?.[0] || (data[0].plan !== 'pro' && data[0].plan !== 'admin')) return proOnlyPage(res);
    res.sendFile(path.join(__dirname, 'raffle-overlay.html'));
  } catch(err) { res.status(500).send('Error'); }
});

app.get('/api/raffle/overlay/:username', async (req, res) => {
  try {
    const username = req.params.username.toLowerCase();
    const row = await liveRow(username, 'raffle');
    const streamer = row?.approved ? row : null;
    if (!streamer) return res.status(404).json({ error: 'Canal no encontrado' });
    const raffle = streamer.raffle_active || {};
    const join_cmd = streamer.raffle_settings?.join_cmd || '!entrar';
    res.json({ active: !!raffle.active, prize: raffle.prize || '', participants: raffle.participants || [], winner: raffle.winner || null, join_cmd, entry_mode: streamer.raffle_settings?.entry_mode || null, reward_name: streamer.raffle_settings?.reward_name || '', overlay_opacity: streamer.raffle_settings?.overlay_opacity ?? 100, bg_opacity: streamer.raffle_settings?.bg_opacity ?? 75, spin_style: streamer.raffle_settings?.spin_style || 'ruleta', card_size: streamer.raffle_settings?.card_size || 'medium' });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/raffle/add-participant', requireAuth, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username?.trim()) return res.status(400).json({ error: 'Nombre inválido' });
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    if (!streamer) return res.status(404).json({ error: 'Streamer no encontrado' });
    const raffle = streamer.raffle_active || {};
    if (!raffle.active) return res.status(400).json({ error: 'No hay sorteo activo' });
    const participants = raffle.participants || [];
    participants.push(username.trim());
    await sbUpdate('streamers', { raffle_active: { ...raffle, participants } }, { twitch_id: req.session.user.id });
    res.json({ ok: true, count: participants.length });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/raffle/settings', requireAuth, async (req, res) => {
  try {
    const { raffle_settings } = req.body;
    await sbUpdate('streamers', { raffle_settings }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/raffle/status', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const raffle = streamer?.raffle_active || {};
    res.json({ active: !!raffle.active, prize: raffle.prize || '', participants: raffle.participants || [] });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/raffle/start', requireAuth, async (req, res) => {
  try {
    const { prize } = req.body;
    const raffle_active = { active: true, prize: prize || 'Sorpresa', participants: [], started_at: new Date().toISOString() };
    await sbUpdate('streamers', { raffle_active }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/raffle/end', requireAuth, async (req, res) => {
  try {
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const raffle = streamer?.raffle_active || {};
    const participants = raffle.participants || [];
    if (!participants.length) return res.json({ success: true, winner: null });
    const winner = participants[Math.floor(Math.random() * participants.length)];
    await sbUpdate('streamers', { raffle_active: { active: false, prize: raffle.prize, winner, participants: [], ended_at: new Date().toISOString() } }, { twitch_id: req.session.user.id });

    // Notificar al bot para que anuncie el ganador en el chat
    botEvent('raffle.winner', { broadcaster_user_login: streamer.twitch_username, winner, prize: raffle.prize });

    res.json({ success: true, winner, prize: raffle.prize });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/raffle/cancel', requireAuth, async (req, res) => {
  try {
    await sbUpdate('streamers', { raffle_active: { active: false } }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/raffle/remove', requireAuth, async (req, res) => {
  try {
    const { username } = req.body;
    const streamer = await sbSelect('streamers', { twitch_id: req.session.user.id });
    const raffle = streamer?.raffle_active || {};
    const participants = (raffle.participants || []).filter(p => p !== username);
    await sbUpdate('streamers', { raffle_active: { ...raffle, participants } }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/socials', requireAuth, async (req, res) => {
  try {
    const { social_links, youtube_channel_id, public_name } = req.body;
    if (!isValidObject(social_links)) return res.status(400).json({ error: 'Links inválidos' });
    const update = { social_links };
    if (youtube_channel_id !== undefined) update.youtube_channel_id = String(youtube_channel_id || '').trim().slice(0, 100) || null;
    if (public_name !== undefined) update.public_name = String(public_name || '').replace(/[<>]/g, '').trim().slice(0, 60) || null;
    await sbUpdate('streamers', update, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al guardar' });
  }
});

app.post('/api/ai-toggle', requireAuth, async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Valor inválido' });
    await sbUpdate('streamers', { ai_enabled: enabled }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/ai-toggle:', err.message);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

app.post('/api/moderation', requireAuth, async (req, res) => {
  try {
    const { mod_enabled, banned_words, warn_message } = req.body;
    if (typeof mod_enabled !== 'boolean') return res.status(400).json({ error: 'mod_enabled inválido' });
    if (!isValidArray(banned_words)) return res.status(400).json({ error: 'banned_words inválido' });
    if (!isValidString(warn_message, 500)) return res.status(400).json({ error: 'warn_message inválido' });
    await sbUpdate('streamers', { mod_enabled, banned_words, warn_message }, { twitch_id: req.session.user.id });
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/moderation:', err.message);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

// ── CLIPS PARA SHOUTOUT OVERLAY ──
app.get('/api/shoutout-clips/:username', async (req, res) => {
  const target = req.params.username.toLowerCase();
  try {
    const appToken = await getCachedTwitchAppToken();
    if (!appToken) return res.status(500).json({ error: 'Sin token' });

    const userRes = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(target)}`,
      { headers: { 'Authorization': `Bearer ${appToken}`, 'Client-Id': process.env.TWITCH_CLIENT_ID } });
    const userData = await userRes.json();
    const user = userData?.data?.[0];
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Obtener config del canal que hace el shoutout (no del target)
    const configChannel = (req.query.channel || target).toLowerCase();
    const configRes = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(configChannel)}&select=shoutout_config&limit=1`, { headers: sbHeaders });
    const configData = await configRes.json();
    const sConfig = configData?.[0]?.shoutout_config || {};
    const selectionMode = sConfig.selection_mode || 'random';
    const timeFrame = sConfig.time_frame || 'all';
    const minDuration = sConfig.min_duration || 0;
    const maxDuration = sConfig.max_duration || 60;
    const quality = sConfig.quality || '1080';

    // Parámetros de búsqueda según marco de tiempo
    let clipsUrl = `https://api.twitch.tv/helix/clips?broadcaster_id=${user.id}&first=50`;
    if (timeFrame === 'week') {
      const d = new Date(); d.setDate(d.getDate() - 7);
      clipsUrl += `&started_at=${d.toISOString()}`;
    } else if (timeFrame === 'month') {
      const d = new Date(); d.setMonth(d.getMonth() - 1);
      clipsUrl += `&started_at=${d.toISOString()}`;
    } else if (timeFrame === 'year') {
      const d = new Date(); d.setFullYear(d.getFullYear() - 1);
      clipsUrl += `&started_at=${d.toISOString()}`;
    }
    // Más popular = ordenar por views (API ya los devuelve así por defecto)

    const clipsRes = await fetch(clipsUrl,
      { headers: { 'Authorization': `Bearer ${appToken}`, 'Client-Id': process.env.TWITCH_CLIENT_ID } });
    const clipsData = await clipsRes.json();
    let clips = clipsData?.data || [];

    // Filtrar por duración mínima y máxima
    if (minDuration > 0) clips = clips.filter(c => c.duration >= minDuration);
    clips = clips.filter(c => c.duration <= maxDuration);

    if (!clips.length) return res.json({ user, clip: null, mp4Url: null, fallback: sConfig.fallback_profile || false });

    // Selección: aleatorio o más popular (ya viene ordenado por views)
    const clip = selectionMode === 'random'
      ? clips[Math.floor(Math.random() * clips.length)]
      : clips[0];

    // Obtener URL autenticada del clip via GQL (método yt-dlp)
    let mp4Url = null;
    try {
      const streamerRes = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(target)}&select=access_token&limit=1`, { headers: sbHeaders });
      const streamerData = await streamerRes.json();
      const userToken = streamerData?.[0]?.access_token;

      const gqlHeaders = {
        'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        'Content-Type': 'application/json'
      };
      // Sin autenticación primero — el token del usuario puede estar expirado

      const gqlRes = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: gqlHeaders,
        body: JSON.stringify([{
          query: `{
            clip(slug: "${clip.id}") {
              videoQualities { quality frameRate sourceURL }
              playbackAccessToken(params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) {
                signature value
              }
            }
          }`
        }])
      });
      const gqlData = await gqlRes.json();
      const clipData = gqlData?.[0]?.data?.clip;
      const token = clipData?.playbackAccessToken;
      const qualities = clipData?.videoQualities || [];

      if (token && qualities.length) {
        // Construir URL autenticada: sourceURL + sig + token (método yt-dlp)
        const best = qualities.find(q => q.quality === quality) || qualities.find(q => q.quality === '720') || qualities[0];
        if (best?.sourceURL) {
          mp4Url = `${best.sourceURL}?sig=${token.signature}&token=${encodeURIComponent(token.value)}`;
        }
      }
    } catch(e) { console.error('[GQL]', e.message); }

    res.json({ user, clip, mp4Url, config: sConfig, overlay_opacity: sConfig.overlay_opacity ?? 100 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── SHOUTOUT CONFIG ──
app.post('/api/shoutout-config', requireAuth, async (req, res) => {
  const { shoutout_config } = req.body;
  if (!isValidObject(shoutout_config)) return res.status(400).json({ error: 'Inválido' });
  await sbUpdate('streamers', { shoutout_config }, { twitch_id: req.session.user.id });
  res.json({ ok: true });
});

// ── SHOUTOUT CONFIG PÚBLICA (para el overlay) ──
app.get('/api/shoutout-config-public/:username', async (req, res) => {
  const username = req.params.username.toLowerCase();
  try {
    const data = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&select=shoutout_config&limit=1`, { headers: sbHeaders });
    const rows = await data.json();
    res.json({ config: rows?.[0]?.shoutout_config || {} });
  } catch(e) { res.json({ config: {} }); }
});

// ── FOLLOWERS PARA OVERLAY ──
// Token de app de Twitch: se reutiliza hasta que esté por vencer (antes se pedía uno nuevo en cada consulta)
let _twitchAppTokenCache = { token: null, exp: 0 };
async function getCachedTwitchAppToken() {
  if (_twitchAppTokenCache.token && Date.now() < _twitchAppTokenCache.exp) return _twitchAppTokenCache.token;
  const tokenRes = await fetch(`https://id.twitch.tv/oauth2/token?client_id=${process.env.TWITCH_CLIENT_ID}&client_secret=${process.env.TWITCH_CLIENT_SECRET}&grant_type=client_credentials`, { method: 'POST' });
  const tokenData = await tokenRes.json();
  if (!tokenData.access_token) return null;
  _twitchAppTokenCache = { token: tokenData.access_token, exp: Date.now() + Math.max(60, (tokenData.expires_in || 3600) - 300) * 1000 };
  return _twitchAppTokenCache.token;
}
app.get('/api/shoutout-followers/:username', async (req, res) => {
  try {
    const login = String(req.params.username || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 30);
    if (!login) return res.json({ followers: null });
    const followers = await ttlCache('followers:' + login, 60000, async () => {
      const appToken = await getCachedTwitchAppToken();
      if (!appToken) return null;
      const h = { 'Authorization': `Bearer ${appToken}`, 'Client-Id': process.env.TWITCH_CLIENT_ID };
      const userData = await (await fetch(`https://api.twitch.tv/helix/users?login=${login}`, { headers: h })).json();
      const userId = userData?.data?.[0]?.id;
      if (!userId) return null;
      const followData = await (await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${userId}`, { headers: h })).json();
      return followData?.total ?? null;
    });
    res.json({ followers });
  } catch(e) { res.json({ followers: null }); }
});

// ── SHOUTOUT OVERLAY ──
// ── YouTube Player Overlay ──
// Clave del overlay: firma del usuario. Va en el link de OBS (?key=...) y protege los endpoints que modifican la cola.
// Los links viejos (sin key) ya no pueden cambiar la cola. Si hiciera falta volver atrás: YT_OVERLAY_ENFORCE=0.
const YT_CLAVE = process.env.YT_OVERLAY_ENFORCE !== '0';
const YT_OVERLAY_SECRET = process.env.OVERLAY_SECRET || SESSION_SECRET || EVENTSUB_SECRET;
function ytOverlayKey(username) {
  return crypto.createHmac('sha256', YT_OVERLAY_SECRET).update('yt-overlay:' + String(username || '').toLowerCase()).digest('hex').slice(0, 24);
}
function ytOverlayKeyOk(channel, key) {
  if (key) {
    const a = Buffer.from(String(key)), b = Buffer.from(ytOverlayKey(channel));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return !YT_CLAVE;
}

// Escritura segura de youtube_config (compare-and-swap con el campo "rev") — evita que dos cambios simultáneos se pisen
async function ytMutate(channel, mutator, tries = 6) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=youtube_config&limit=1`, { headers: sbHeaders });
    const d = await r.json();
    if (!Array.isArray(d) || !d.length) return { ok: false, error: 'nochannel' };
    const cur = d[0].youtube_config || {};
    const draft = JSON.parse(JSON.stringify(cur));
    const out = (await mutator(draft)) || {};
    if (out.abort) return { ok: false, aborted: true, ...out };
    draft.rev = (Number(cur.rev) || 0) + 1;
    const filter = cur.rev == null ? 'youtube_config->>rev=is.null' : `youtube_config->>rev=eq.${encodeURIComponent(cur.rev)}`;
    const pr = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&${filter}`, {
      method: 'PATCH', headers: { ...sbHeaders, 'Prefer': 'return=representation' },
      body: JSON.stringify({ youtube_config: draft })
    });
    const pd = await pr.json().catch(() => null);
    if (Array.isArray(pd) && pd.length) { delete ytCfgCache[channel]; return { ok: true, config: draft, ...out }; }
    if (!pr.ok) throw new Error('supabase ' + pr.status);
    await new Promise(res => setTimeout(res, 40 + Math.random() * 120));
  }
  return { ok: false, error: 'conflict' };
}

// Quita el primer elemento de la cola (o el indicado), lo manda al historial y libera el límite del usuario
function ytRemoveFromQueue(cfg, index) {
  const queue = Array.isArray(cfg.queue) ? cfg.queue : [];
  if (index < 0 || index >= queue.length) return null;
  const [removed] = queue.splice(index, 1);
  cfg.queue = queue;
  const limits = cfg.song_limits || {};
  const who = removed.requestedBy;
  if (who && Array.isArray(limits[who])) {
    const i = limits[who].findIndex(s => s.uri === removed.videoId);
    if (i >= 0) limits[who].splice(i, 1);
    if (limits[who].length === 0) delete limits[who];
  }
  cfg.song_limits = limits;
  return removed;
}

// Campos que el dashboard SÍ puede cambiar desde "Guardar" (nunca la cola, el historial ni los límites)
const YT_SETTINGS_KEYS = ['enabled','max_per_user','max_duration_min','volume','card_width','card_height','card_position','accent_color','show_title','allowed','playlist_url','blacklist','playlist_shuffle','playlist_loop','display_mode','theme','layout','cover'];
const YT_THEMES = ['classic','glass','pill','macos','minimal','line','synthwave','neoncity','cyber','glitch','retro','muffet','osoking','undertale','wolf','oso'];
function ytSanitizeSettings(src) {
  const out = {};
  if (!isValidObject(src)) return out;
  for (const k of YT_SETTINGS_KEYS) {
    if (!(k in src)) continue;
    const v = src[k];
    switch (k) {
      case 'enabled': case 'show_title': case 'playlist_shuffle': case 'playlist_loop': out[k] = !!v; break;
      case 'display_mode': out[k] = v === 'card' ? 'card' : 'video'; break;
      case 'theme': out[k] = YT_THEMES.includes(v) ? v : 'classic'; break;
      case 'layout': out[k] = v === 'vertical' ? 'vertical' : 'horizontal'; break;
      case 'cover': out[k] = v === 'disc' ? 'disc' : 'square'; break;
      case 'max_per_user': out[k] = Math.max(1, Math.min(20, parseInt(v) || 3)); break;
      case 'max_duration_min': out[k] = Math.max(1, Math.min(180, parseInt(v) || 10)); break;
      case 'volume': out[k] = Math.max(0, Math.min(100, parseInt(v))); if (isNaN(out[k])) delete out[k]; break;
      case 'card_width': out[k] = Math.max(200, Math.min(1920, parseInt(v) || 480)); break;
      case 'card_height': out[k] = Math.max(120, Math.min(1080, parseInt(v) || 300)); break;
      case 'card_position': if (isValidString(v, 30)) out[k] = v; break;
      case 'accent_color': if (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v)) out[k] = v; break;
      case 'allowed': if (isValidArray(v)) out[k] = v.filter(x => ['everyone','sub','vip','mod'].includes(x)).slice(0, 4); break;
      case 'playlist_url': if (v === '' || v === null) out[k] = ''; else if (isValidString(v, 300) && !/[?&]list=(RDMM|LM|WL)/.test(v)) out[k] = v.trim(); break; // los mixes (RD), "me gusta" (LM) y "ver más tarde" (WL) no se pueden embeber
      case 'blacklist': if (isValidArray(v)) out[k] = v.filter(x => isValidString(x, 200) && x.trim()).map(x => x.trim()).slice(0, 200); break;
    }
  }
  return out;
}

// ── Playlist base leída desde el servidor (solo trae lo que está en la playlist; el overlay la reproduce video por video) ──
const ytPlaylistCache = {};  // listId -> { ts, items, total, skipped }
const ytPlaylistInfo = {};   // canal -> { ts, ok, error, total, skipped } (lo muestra el dashboard)
const YT_PLAYLIST_TTL = 15 * 60 * 1000;
function ytIsoSeconds(iso) {
  const m = String(iso || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  return m ? (parseInt(m[1] || 0) * 3600) + (parseInt(m[2] || 0) * 60) + parseInt(m[3] || 0) : 0;
}
async function ytFetchPlaylist(listId, apiKey) {
  const base = 'https://www.googleapis.com/youtube/v3';
  const ids = []; let pageToken = '', pages = 0, total = 0;
  do {
    const r = await fetch(`${base}/playlistItems?part=snippet,contentDetails,status&maxResults=50&playlistId=${encodeURIComponent(listId)}${pageToken ? '&pageToken=' + pageToken : ''}&key=${apiKey}`);
    const d = await r.json();
    if (d.error) return { error: d.error.errors?.[0]?.reason || d.error.status || 'api' };
    for (const it of (d.items || [])) {
      total++;
      const vid = it.contentDetails?.videoId;
      const t = it.snippet?.title;
      if (!vid || t === 'Private video' || t === 'Deleted video' || it.status?.privacyStatus === 'private') continue;
      ids.push(vid);
    }
    pageToken = d.nextPageToken || ''; pages++;
  } while (pageToken && pages < 6);
  const items = await ytVideoDetails(ids, apiKey);
  if (items.error) return items;
  return { items, total, skipped: total - items.length };
}
// Detalles de una lista de videos (solo los reproducibles en un overlay), en el orden recibido
async function ytVideoDetails(ids, apiKey) {
  const base = 'https://www.googleapis.com/youtube/v3';
  const items = [];
  for (let i = 0; i < ids.length; i += 50) {
    const r = await fetch(`${base}/videos?part=snippet,contentDetails,status&id=${ids.slice(i, i + 50).join(',')}&key=${apiKey}`);
    const d = await r.json();
    if (d.error) return { error: d.error.errors?.[0]?.reason || d.error.status || 'api' };
    for (const v of (d.items || [])) {
      const sec = ytIsoSeconds(v.contentDetails?.duration);
      const live = v.snippet?.liveBroadcastContent;
      if (v.status?.embeddable === false) continue;
      if (v.status?.privacyStatus && !['public', 'unlisted'].includes(v.status.privacyStatus)) continue;
      if ((live && live !== 'none') || sec === 0) continue;
      items.push({ videoId: v.id, title: v.snippet?.title || '', channelTitle: v.snippet?.channelTitle || '', durationSec: sec });
    }
  }
  const pos = {}; ids.forEach((id, i) => pos[id] = i);
  items.sort((a, b) => pos[a.videoId] - pos[b.videoId]);
  return items;
}
app.get('/api/youtube/playlist', async (req, res) => {
  const channel = String(req.query.channel || '').toLowerCase();
  if (!channel) return res.json({ ok: false, error: 'canal' });
  const note = (o) => { ytPlaylistInfo[channel] = { ts: Date.now(), ...o }; return res.json(o); };
  try {
    const apiKey = process.env.YOUTUBE_API_KEY;
    if (!apiKey) return note({ ok: false, error: 'nokey' });
    const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=youtube_config&limit=1`, { headers: sbHeaders });
    const d = await r.json();
    const ycfg = d?.[0]?.youtube_config || {};
    const url = ycfg.playlist_url || '';
    const m = url.match(/[?&]list=([A-Za-z0-9_-]+)/);
    if (!m) return note({ ok: false, error: 'sinplaylist' });
    if (!(await channelIsPro(channel))) return note({ ok: false, error: 'pro' }); // la playlist base es de Pro
    const listId = m[1];
    if (/^(RDMM|LM|WL)/.test(listId)) return note({ ok: false, error: 'mix' });
    if (/^RD/.test(listId)) {
      // Mix de una canción: si el streamer lo "fijó" desde su navegador (con su sesión), se reproduce esa lista exacta; si no, lo arma YouTube
      const snap = ycfg.mix_snapshot;
      if (!(snap && snap.listId === listId && Array.isArray(snap.ids) && snap.ids.length)) return note({ ok: true, mix: true, listId });
      const key = 'snap:' + listId + ':' + snap.ts;
      let cs = ytPlaylistCache[key];
      if (!cs) {
        const items = await ytVideoDetails(snap.ids, apiKey);
        if (items.error) return note({ ok: false, error: items.error });
        cs = ytPlaylistCache[key] = { ts: Date.now(), items, total: snap.ids.length, skipped: snap.ids.length - items.length };
      }
      if (!cs.items.length) return note({ ok: false, error: 'vacia', total: cs.total, skipped: cs.skipped });
      return note({ ok: true, listId, items: cs.items, total: cs.total, skipped: cs.skipped, fixed: true });
    }
    let c = ytPlaylistCache[listId];
    if (!c || Date.now() - c.ts > YT_PLAYLIST_TTL) {
      const f = await ytFetchPlaylist(listId, apiKey);
      if (f.error) return note({ ok: false, error: f.error });
      c = ytPlaylistCache[listId] = { ts: Date.now(), ...f };
      const keys = Object.keys(ytPlaylistCache);
      if (keys.length > 50) { keys.sort((x, y) => ytPlaylistCache[x].ts - ytPlaylistCache[y].ts).slice(0, keys.length - 50).forEach(k => delete ytPlaylistCache[k]); }
    }
    if (!c.items.length) return note({ ok: false, error: 'vacia', total: c.total, skipped: c.skipped });
    note({ ok: true, listId, items: c.items, total: c.total, skipped: c.skipped });
  } catch (e) { note({ ok: false, error: 'red' }); }
});

// Lectura de la config con caché corto (1.5 s): el overlay y el dashboard la piden cada pocos segundos y así no se golpea Supabase por cada petición
const ytCfgCache = {}; // canal -> { ts, cfg }
async function ytReadConfig(channel) {
  const c = ytCfgCache[channel];
  if (c && Date.now() - c.ts < 1500) return c.cfg;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(channel)}&select=youtube_config&limit=1`, { headers: sbHeaders });
  const d = await r.json();
  const cfg = (Array.isArray(d) && d[0]?.youtube_config) || {};
  ytCfgCache[channel] = { ts: Date.now(), cfg };
  return cfg;
}

// Estado en vivo del reproductor (lo manda el overlay cada pocos segundos; vive en memoria)
const ytLiveStatus = {}; // { canal: { ...estado, ts } }
setInterval(() => { const lim = Date.now() - 10 * 60 * 1000; for (const k of Object.keys(ytLiveStatus)) if (ytLiveStatus[k].ts < lim) delete ytLiveStatus[k]; for (const k of Object.keys(ytCfgCache)) if (ytCfgCache[k].ts < lim) delete ytCfgCache[k]; }, 10 * 60 * 1000).unref();

app.get('/overlay/youtube/:username', (req, res) => {
  res.sendFile(path.join(__dirname, 'youtube-overlay.html'));
});

app.get('/api/youtube/config', async (req, res) => {
  const channel = req.query.channel?.toLowerCase();
  if (!channel) return res.json({ config: {} });
  try {
    const config = { ...(await ytReadConfig(channel)) };
    if (!(await channelIsPro(channel))) config.playlist_url = ''; // la playlist base es de Pro
    res.json({ config });
  } catch(e) { res.json({ config: {} }); }
});

app.get('/api/youtube/queue', async (req, res) => {
  const channel = req.query.channel?.toLowerCase();
  if (!channel) return res.json({ queue: [], config: {} });
  try {
    const cfg = (await liveRow(channel, 'yt'))?.youtube_config || {};
    // ?lite=1 (overlay): sin historial, límites ni lista negra, que el overlay no usa
    if (req.query.lite === '1') {
      const { history, song_limits, blacklist, mix_snapshot, ...lite } = cfg;
      lite.mix_ts = mix_snapshot?.ts || 0; // el overlay solo necesita saber si el mix fijado cambió
      return res.json({ queue: cfg.queue || [], config: lite });
    }
    res.json({ queue: cfg.queue || [], config: cfg });
  } catch(e) { res.json({ queue: [], config: {} }); }
});

// El overlay avisa que terminó (o se saltó) la canción
app.post('/api/youtube/queue/next', async (req, res) => {
  const channel = String(req.body?.channel || '').toLowerCase();
  const { videoId } = req.body || {};
  if (!channel) return res.json({ ok: false });
  if (!ytOverlayKeyOk(channel, req.body?.key || req.query.key)) return res.status(403).json({ ok: false, error: 'key' });
  try {
    const r = await ytMutate(channel, (cfg) => {
      const queue = cfg.queue || [];
      if (!queue.length || queue[0].videoId !== videoId) return { abort: true, reason: 'nohead' };
      const removed = ytRemoveFromQueue(cfg, 0);
      const history = Array.isArray(cfg.history) ? cfg.history : [];
      history.unshift({ ...removed, playedAt: new Date().toISOString() });
      cfg.history = history.slice(0, 30);
      return { remaining: (cfg.queue || []).length };
    });
    // Si ya no era la primera de la cola no es un error: otro proceso ya la quitó
    res.json({ ok: r.ok || r.reason === 'nohead', remaining: r.remaining ?? null });
  } catch(e) { res.json({ ok: false }); }
});

// Limpiar flag force_next
app.post('/api/youtube/queue/clearforce', async (req, res) => {
  const channel = String(req.query.channel || req.body?.channel || '').toLowerCase();
  if (!channel) return res.json({ ok: false });
  if (!ytOverlayKeyOk(channel, req.query.key || req.body?.key)) return res.status(403).json({ ok: false, error: 'key' });
  try {
    const r = await ytMutate(channel, (cfg) => { if (!cfg.force_next) return { abort: true }; delete cfg.force_next; });
    res.json({ ok: r.ok || !!r.aborted });
  } catch(e) { res.json({ ok: false }); }
});

// El overlay manda su estado real (qué suena, tiempo, pausa) para mostrarlo en el dashboard
app.post('/api/youtube/status', (req, res) => {
  const channel = String(req.body?.channel || '').toLowerCase();
  if (!channel) return res.json({ ok: false });
  if (!ytOverlayKeyOk(channel, req.body?.key || req.query.key)) return res.status(403).json({ ok: false });
  const b = req.body || {};
  ytLiveStatus[channel] = {
    ts: Date.now(),
    state: ['playing','paused','buffering','idle'].includes(b.state) ? b.state : 'idle',
    source: b.source === 'playlist' ? 'playlist' : (b.source === 'viewer' ? 'viewer' : null),
    videoId: isValidString(b.videoId, 20) ? b.videoId : null,
    title: isValidString(b.title, 300) ? b.title : null,
    author: isValidString(b.author, 200) ? b.author : null,
    current: Math.max(0, Number(b.current) || 0),
    duration: Math.max(0, Number(b.duration) || 0),
    volume: Math.max(0, Math.min(100, Number(b.volume) || 0)),
  };
  res.json({ ok: true });
});

app.get('/api/youtube/status', (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const st = ytLiveStatus[username.toLowerCase()];
  const online = !!st && Date.now() - st.ts < 12000;
  const pl = ytPlaylistInfo[username.toLowerCase()] || null;
  res.json({ online, status: online ? st : null, lastSeen: st?.ts || null, playlist: pl ? { ok: pl.ok, mix: !!pl.mix, fixed: !!pl.fixed, error: pl.error || null, total: pl.total ?? null, skipped: pl.skipped ?? null } : null });
});

// Link del overlay con su clave (para copiar a OBS)
app.get('/api/youtube/overlay-url', (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const u = username.toLowerCase();
  res.json({ url: `${BASE_URL}/overlay/youtube/${u}?channel=${u}&key=${ytOverlayKey(u)}`, enforced: YT_CLAVE });
});

// Control de reproducción: pausar/reanudar/saltar/volumen
app.post('/api/youtube/control', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const { action, value } = req.body || {};
  if (!['pause','play','skip','volume'].includes(action)) return res.json({ ok: false, error: 'accion' });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => {
      if (action === 'volume') {
        const v = parseInt(value);
        cfg.volume = Math.max(0, Math.min(100, isNaN(v) ? 0 : v));
        // OJO: el volumen NO toca player_command_ts; si no, el overlay repetiría el último comando (ej. "saltar") y el video desaparece
      } else {
        cfg.player_command = action;
        cfg.player_command_ts = Date.now();
      }
    });
    res.json({ ok: r.ok });
  } catch(e) { res.json({ ok: false }); }
});

// ── Spotify desde el dock: llamadas a la API del streamer (refresca el token si caducó) ──
async function spotifyApi(username, method, urlPath, body) {
  const st = await liveRow(username);
  if (!st?.spotify_token) return { notConnected: true };
  const call = (tok) => fetch('https://api.spotify.com/v1' + urlPath, { method, headers: body ? { 'Authorization': `Bearer ${tok}`, 'Content-Type': 'application/json' } : { 'Authorization': `Bearer ${tok}` }, body: body ? JSON.stringify(body) : undefined });
  let r = await call(st.spotify_token);
  if (r.status === 401 && st.spotify_refresh) {
    const tok = await refreshSpotifyToken(st.spotify_refresh, st.spotify_client_id, st.spotify_client_secret);
    if (tok) { await sbUpdate('streamers', { spotify_token: tok }, { twitch_username: username }); r = await call(tok); }
  }
  return { r };
}
function spotifyConnected(channel) { // ¿tiene Spotify conectado? (cacheado 30 s)
  return ttlCache('spotifyconn:' + channel, 30000, async () => {
    const st = await sbSelect('streamers', { twitch_username: channel }, 'spotify_token');
    return !!st?.spotify_token;
  });
}
function spotifyDockState(channel) { // lo que suena en Spotify (cacheado 2.5 s; varios docks comparten la consulta)
  return ttlCache('spotifydock:' + channel, 2500, async () => {
    const x = await spotifyApi(channel, 'GET', '/me/player');
    if (x.notConnected) return { connected: false };
    const r = x.r;
    if (r.status === 204) return { connected: true, active: false };
    if (r.status === 401 || r.status === 403) return { connected: true, error: 'reconnect' };
    if (!r.ok) return { connected: true, error: 'fail' };
    const d = await r.json().catch(() => null);
    if (!d) return { connected: true, active: false };
    const it = d.item;
    return {
      connected: true, active: !!d.device, playing: !!d.is_playing,
      track: it?.name || null, artist: it?.artists?.map(a => a.name).join(', ') || null,
      image: it?.album?.images?.[1]?.url || it?.album?.images?.[0]?.url || '',
      progress_ms: d.progress_ms || 0, duration_ms: it?.duration_ms || 0, ts: Date.now(),
      repeat: d.repeat_state || 'off', volume: d.device?.volume_percent ?? null, volume_ok: d.device?.supports_volume !== false, device: d.device?.name || null
    };
  });
}
const SPOTIFY_DOCK_ACTIONS = { spotify_pause: ['PUT', '/me/player/pause'], spotify_play: ['PUT', '/me/player/play'], spotify_next: ['POST', '/me/player/next'], spotify_prev: ['POST', '/me/player/previous'] };
// Tras un rato en pausa Spotify marca el dispositivo como inactivo (404): lo despertamos transfiriendo la reproducción al último dispositivo visible
async function spotifyWake(channel) {
  const x = await spotifyApi(channel, 'GET', '/me/player/devices');
  if (x.notConnected || !x.r?.ok) return false;
  const j = await x.r.json().catch(() => null);
  const devs = (j?.devices || []).filter(d => d.id && !d.is_restricted);
  const dev = devs.find(d => d.is_active) || devs.find(d => d.type === 'Computer') || devs[0];
  if (!dev) return false;
  const t = await spotifyApi(channel, 'PUT', '/me/player', { device_ids: [dev.id], play: true });
  return !!t.r && (t.r.ok || t.r.status === 204);
}
async function spotifyDockControl(channel, action, value) {
  let m = SPOTIFY_DOCK_ACTIONS[action];
  if (action === 'spotify_restart') m = ['PUT', '/me/player/seek?position_ms=0'];
  if (action === 'spotify_volume') {
    const v = parseInt(value);
    m = ['PUT', `/me/player/volume?volume_percent=${Math.max(0, Math.min(100, isNaN(v) ? 0 : v))}`];
  }
  if (!m) return { ok: false, error: 'accion' };
  const x = await spotifyApi(channel, m[0], m[1]);
  if (x.notConnected) return { ok: false, error: 'notconnected' };
  let r = x.r;
  if (r.status === 404 && (action === 'spotify_play' || action === 'spotify_next' || action === 'spotify_prev')) {
    if (await spotifyWake(channel)) { _ttlCache.delete('spotifydock:' + channel); return { ok: true, woke: true }; }
  }
  if (action === 'spotify_restart' && (r.ok || r.status === 204)) await spotifyApi(channel, 'PUT', '/me/player/play'); // si estaba en pausa, que suene de nuevo
  if (r.ok || r.status === 204) { _ttlCache.delete('spotifydock:' + channel); return { ok: true }; }
  const body = await r.json().catch(() => null);
  const reason = body?.error?.reason, msg = String(body?.error?.message || '');
  if (r.status === 404) return { ok: false, error: 'nodevice' };
  if (r.status === 401) return { ok: false, error: 'reconnect' };
  if (r.status === 429) return { ok: false, error: 'rate' };
  if (r.status === 403) return { ok: false, error: reason === 'PREMIUM_REQUIRED' ? 'premium' : (/scope/i.test(msg) ? 'scope' : 'forbidden') };
  return { ok: false, error: 'fail' };
}

// ── Dock de OBS: panel de control para "Docks → Docks de navegador personalizados" ──
// Su propia clave (distinta a la del overlay) va en el link del dock; se puede regenerar (dock_rev) si se filtra.
function dockKey(channel, rev) {
  return crypto.createHmac('sha256', YT_OVERLAY_SECRET).update(`dock:${String(channel || '').toLowerCase()}:${Number(rev) || 0}`).digest('hex').slice(0, 32);
}
async function dockAuth(channel, key) {
  if (!channel || !isValidString(key, 80)) return null;
  const cfg = await ytReadConfig(channel);
  const a = Buffer.from(String(key)), b = Buffer.from(dockKey(channel, cfg.dock_rev));
  return (a.length === b.length && crypto.timingSafeEqual(a, b)) ? cfg : null;
}
const _dockHits = {};
function dockRateOk(channel) { // tope por canal: 40 acciones cada 10 s
  const now = Date.now(), arr = (_dockHits[channel] || []).filter(t => now - t < 10000);
  if (arr.length >= 40) { _dockHits[channel] = arr; return false; }
  arr.push(now); _dockHits[channel] = arr; return true;
}
app.get('/dock/:channel', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
  res.sendFile(path.join(__dirname, 'dock.html'));
});
app.get('/api/dock/url', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const u = username.toLowerCase();
  try {
    const cfg = await ytReadConfig(u);
    res.json({ ok: true, url: `${BASE_URL}/dock/${u}?key=${dockKey(u, cfg.dock_rev)}` });
  } catch (e) { res.json({ ok: false }); }
});
app.post('/api/dock/regenerate', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const u = username.toLowerCase();
  try {
    const r = await ytMutate(u, (cfg) => { cfg.dock_rev = (Number(cfg.dock_rev) || 0) + 1; });
    if (!r.ok) return res.json({ ok: false });
    res.json({ ok: true, url: `${BASE_URL}/dock/${u}?key=${dockKey(u, r.config.dock_rev)}` });
  } catch (e) { res.json({ ok: false }); }
});
app.get('/api/dock/:channel/state', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const channel = String(req.params.channel || '').toLowerCase();
  try {
    const cfg = await dockAuth(channel, req.query.key);
    if (!cfg) return res.status(403).json({ ok: false, error: 'key' });
    const st = ytLiveStatus[channel];
    const online = !!st && Date.now() - st.ts < 12000;
    const queue = (Array.isArray(cfg.queue) ? cfg.queue : []).slice(0, 25).map(q => ({
      videoId: q.videoId, title: String(q.title || '').slice(0, 200), requestedBy: q.requestedBy || null, durationSec: q.durationSec || null
    }));
    let spotify = { connected: false };
    try {
      spotify = req.query.spotify === '1' ? await spotifyDockState(channel) : { connected: await spotifyConnected(channel) };
    } catch (e) { spotify = { connected: true, error: 'fail' }; }
    res.json({
      ok: true, now: Date.now(), online, status: online ? st : null,
      queue, total: (cfg.queue || []).length, volume: cfg.volume ?? 100,
      shuffle: !!cfg.playlist_shuffle, loop: cfg.playlist_loop !== false, spotify
    });
  } catch (e) { res.status(500).json({ ok: false }); }
});
app.post('/api/dock/:channel/control', async (req, res) => {
  const channel = String(req.params.channel || '').toLowerCase();
  try {
    const cfg0 = await dockAuth(channel, req.body?.key || req.query.key);
    if (!cfg0) return res.status(403).json({ ok: false, error: 'key' });
    if (!dockRateOk(channel)) return res.status(429).json({ ok: false, error: 'rate' });
    const { action, value, videoId } = req.body || {};
    if (typeof action === 'string' && action.startsWith('spotify_')) return res.json(await spotifyDockControl(channel, action, value));
    if (!['pause', 'play', 'skip', 'volume', 'playnow', 'remove', 'clear'].includes(action)) return res.json({ ok: false, error: 'accion' });
    if (action === 'remove' && !isValidString(videoId, 20)) return res.json({ ok: false, error: 'videoId' });
    const r = await ytMutate(channel, (cfg) => {
      if (action === 'volume') {
        const v = parseInt(value);
        cfg.volume = Math.max(0, Math.min(100, isNaN(v) ? 0 : v)); // el volumen no toca player_command_ts (si no, el overlay repetiría el último comando)
      } else if (action === 'playnow') {
        cfg.force_next = true;
      } else if (action === 'clear') {
        cfg.queue = []; cfg.song_limits = {}; cfg.force_next = false;
        cfg.player_command = 'stop'; cfg.player_command_ts = Date.now();
      } else if (action === 'remove') {
        const idx = (cfg.queue || []).findIndex(q => q.videoId === videoId);
        if (idx < 0) return { abort: true, reason: 'gone' };
        const st = ytLiveStatus[channel];
        const playingNow = idx === 0 && st && Date.now() - st.ts < 12000 && st.source === 'viewer' && st.videoId === videoId;
        if (playingNow) { cfg.player_command = 'skip'; cfg.player_command_ts = Date.now(); return { skipped: true }; }
        ytRemoveFromQueue(cfg, idx);
      } else {
        cfg.player_command = action; cfg.player_command_ts = Date.now();
      }
    });
    res.json({ ok: r.ok || r.reason === 'gone', skipped: !!r.skipped });
  } catch (e) { res.json({ ok: false }); }
});

// Reproducir ya la primera canción de la cola (salta la playlist base)
app.post('/api/youtube/queue/playnow', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => { cfg.force_next = true; });
    res.json({ ok: r.ok });
  } catch(e) { res.json({ ok: false }); }
});

// Quitar una canción concreta de la cola (libera el límite del usuario que la pidió)
app.post('/api/youtube/queue/remove', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const { videoId } = req.body || {};
  if (!isValidString(videoId, 20)) return res.json({ ok: false });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => {
      const idx = (cfg.queue || []).findIndex(q => q.videoId === videoId);
      if (idx < 0) return { abort: true, reason: 'gone' };
      // Si es la que está sonando AHORA en el overlay, se usa "saltar" para que la detenga.
      // Si solo está esperando (suena la playlist o el overlay está cerrado), se quita directo de la cola.
      const st = ytLiveStatus[username.toLowerCase()];
      const playingNow = idx === 0 && st && Date.now() - st.ts < 12000 && st.source === 'viewer' && st.videoId === videoId;
      if (playingNow) { cfg.player_command = 'skip'; cfg.player_command_ts = Date.now(); return { skipped: true }; }
      ytRemoveFromQueue(cfg, idx);
    });
    res.json({ ok: r.ok || r.reason === 'gone', skipped: !!r.skipped });
  } catch(e) { res.json({ ok: false }); }
});

// Vaciar la cola completa (libera todos los límites) — la canción que suena se detiene
app.post('/api/youtube/queue/clear', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => {
      cfg.queue = []; cfg.song_limits = {}; cfg.force_next = false;
      cfg.player_command = 'stop'; cfg.player_command_ts = Date.now();
    });
    res.json({ ok: r.ok });
  } catch(e) { res.json({ ok: false }); }
});

app.post('/api/youtube/history/clear', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => { cfg.history = []; });
    res.json({ ok: r.ok });
  } catch(e) { res.json({ ok: false }); }
});

// Volver a poner en cola una canción del historial (a nombre de quien la pidió, respetando que no esté repetida)
app.post('/api/youtube/history/requeue', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const { videoId } = req.body || {};
  if (!isValidString(videoId, 20)) return res.json({ ok: false });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => {
      const item = (cfg.history || []).find(h => h.videoId === videoId);
      if (!item) return { abort: true, reason: 'gone' };
      const queue = cfg.queue || [];
      if (queue.some(q => q.videoId === videoId)) return { abort: true, reason: 'dup' };
      queue.push({ videoId: item.videoId, title: item.title, channelTitle: item.channelTitle, requestedBy: username.toLowerCase(), addedAt: Date.now(), durationSec: item.durationSec });
      cfg.queue = queue;
      return { position: queue.length };
    });
    res.json({ ok: r.ok, reason: r.reason || null, position: r.position || null });
  } catch(e) { res.json({ ok: false }); }
});

// "Fijar mix": el dashboard lee la lista real del mix en el navegador del streamer (con su sesión de YouTube) y la guarda,
// para que el overlay de OBS reproduzca exactamente esas canciones
app.post('/api/youtube/mix-snapshot', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  const { listId, ids } = req.body || {};
  if (!isValidString(listId, 60) || !/^RD[A-Za-z0-9_-]+$/.test(listId) || !isValidArray(ids)) return res.json({ ok: false, error: 'datos' });
  const clean = [...new Set(ids.filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{11}$/.test(x)))].slice(0, 200);
  if (!clean.length) return res.json({ ok: false, error: 'vacio' });
  try {
    const r = await ytMutate(username.toLowerCase(), (cfg) => { cfg.mix_snapshot = { listId, ids: clean, ts: Date.now() }; });
    if (r.ok) ytPlaylistInfo[username.toLowerCase()] = { ts: Date.now(), ok: true, fixed: true, total: clean.length, skipped: 0 };
    res.json({ ok: r.ok, count: clean.length });
  } catch(e) { res.json({ ok: false }); }
});

// Guardar ajustes — solo los campos permitidos; la cola, el historial y los límites nunca se tocan desde aquí
app.post('/api/youtube/config', async (req, res) => {
  const username = req.session?.user?.username;
  if (!username) return res.status(401).json({ error: 'No autorizado' });
  try {
    const settings = ytSanitizeSettings(req.body?.youtube_config);
    if (!Object.keys(settings).length) return res.json({ ok: false, error: 'vacio' });
    const r = await ytMutate(username.toLowerCase(), (cfg) => {
      Object.assign(cfg, settings);
    });
    res.json({ ok: r.ok });
  } catch(e) { res.json({ ok: false }); }
});

app.get('/overlay/shoutout/:username', async (req, res) => {
  try {
    res.sendFile(path.join(__dirname, 'shoutout-overlay.html'));
  } catch(e) { res.status(500).send('Error'); }
});

app.get('/api/shoutout/:username', async (req, res) => {
  const username = req.params.username.toLowerCase();
  try {
    const data = await fetch(`${SUPABASE_URL}/rest/v1/streamers?twitch_username=eq.${encodeURIComponent(username)}&select=last_shoutout&limit=1`, { headers: sbHeaders });
    const streamer = (await data.json())?.[0];
    res.json(streamer?.last_shoutout || null);
  } catch(e) { res.status(500).json(null); }
});

// ── 404 ──
app.use((req, res) => {
  res.status(404).send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SilklyBot — Página no encontrada</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{background:#0a0a0c;font-family:'Inter',sans-serif;color:#eeeef5;min-height:100vh;
  display:flex;align-items:center;justify-content:center;
  background-image:radial-gradient(ellipse 80% 50% at 50% 0%,rgba(145,71,255,0.08),transparent);}
.card{text-align:center;max-width:420px;padding:48px 32px;}
.spider{font-size:80px;margin-bottom:24px;display:block;animation:swing 3s ease-in-out infinite;}
@keyframes swing{0%,100%{transform:rotate(-8deg);}50%{transform:rotate(8deg);}}
.code{font-size:80px;font-weight:900;letter-spacing:-3px;line-height:1;
  background:linear-gradient(135deg,#fff,#b388ff,#9147ff);
  -webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;}
h1{font-size:22px;font-weight:700;margin:12px 0 10px;}
p{font-size:14px;color:#6b6b82;line-height:1.7;margin-bottom:32px;}
.btns{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;}
a{padding:11px 24px;border-radius:20px;font-size:13px;font-weight:600;text-decoration:none;transition:all 0.15s;}
.btn-primary{background:#9147ff;color:white;box-shadow:0 0 20px rgba(145,71,255,0.3);}
.btn-primary:hover{background:#7d2ff7;}
.btn-ghost{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);color:#6b6b82;}
.btn-ghost:hover{color:#eeeef5;border-color:rgba(255,255,255,0.2);}
</style>
</head>
<body>
<div class="card">
  <span class="spider">🕷️</span>
  <div class="code">404</div>
  <h1>¡Dearie, esta página no existe!</h1>
  <p>Parece que SilklyBot no puede encontrar lo que buscas.<br>Quizás la URL está mal o la página fue movida.</p>
  <div class="btns">
    <a href="/" class="btn-primary">🏠 Ir al inicio</a>
    <a href="/dashboard" class="btn-ghost">🎮 Dashboard</a>
  </div>
</div>
</body>
</html>`);
});

if (process.env.BOT_URL) avisos.vigilar('bot', `${BOT_BASE}/health`, 'El bot no responde', 'Míralo en Railway. Mientras tanto no contesta en ningún chat.');
const server = app.listen(PORT, () => console.log(`🐻🕷️ Dashboard en puerto ${PORT} | Producción: ${IS_PROD}`));

// Al actualizar, Render avisa y espera: se terminan las peticiones en curso antes de cerrar
process.on('SIGTERM', () => {
  console.log('[apagado] cerrando…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
});
