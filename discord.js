// ══════════════════════════════════════════
//  DISCORD: conectar el server del streamer y elegir cómo avisa cuando está en vivo.
//  La página guarda los ajustes en la tabla discord_guilds; quien avisa es el bot de Discord (repo silkly-discord).
//  El server sale de la respuesta de Discord, nunca del navegador: solo lo conecta quien puede administrarlo.
// ══════════════════════════════════════════
const ID = process.env.DISCORD_CLIENT_ID, SECRETO = process.env.DISCORD_CLIENT_SECRET;
const BOT = (process.env.DISCORD_BOT_URL || '').replace(/\/$/, '');
const API = process.env.DISCORD_API || 'https://discord.com/api/v10'; // se cambia solo en las pruebas
const PERMISOS = 1024 + 2048 + 16384 + 131072; // ver canales, enviar mensajes, insertar enlaces y mencionar roles
const COLS = 'guild_id,guild_name,live_on,live_channel,live_role,live_message,last_error';

module.exports = function montarDiscord({ app, requireAuth, newOauthState, takeOauthState, BASE_URL, BOT_SECRET, SUPABASE_URL, sbHeaders }) {
  const listo = !!(ID && SECRETO && BOT), VUELTA = BASE_URL + '/discord/callback';
  const yo = (req) => String(req.session.user.id);
  const db = (method, qs, body) => fetch(`${SUPABASE_URL}/rest/v1/discord_guilds?${qs}`, { method, headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=representation' }, body: body ? JSON.stringify(body) : undefined });
  async function fila(id) {
    const r = await db('GET', `twitch_id=eq.${encodeURIComponent(id)}&select=${COLS}&limit=1`);
    if (r.status === 404) return { falta: true }; // la tabla todavía no existe
    if (!r.ok) throw new Error('No se pudo leer la configuración');
    return (await r.json())[0] || null;
  }
  async function bot(ruta, datos) {
    const r = await fetch(BOT + ruta, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify({ secret: BOT_SECRET, ...datos }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error('bot ' + r.status), { codigo: d.codigo });
    return d;
  }
  const ERRORES = { 'sin-bot': 'El bot ya no está en tu server. Conéctalo otra vez.', 'sin-canal': 'Elige un canal para los avisos.', permisos: 'Al bot le faltan permisos en ese canal.' };
  const error = (res, e) => res.status(e.codigo ? 409 : 502).json({ error: ERRORES[e.codigo] || 'El bot de Discord no responde. Intenta en un momento.' });

  // Discord dice qué server autorizó la persona. Si frena a esta página (429: Render comparte su dirección con otras), lo pregunta el bot desde la suya
  async function canjear(code) {
    const r = await fetch(API + '/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${ID}:${SECRETO}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: VUELTA }).toString() }).catch(() => null);
    let status = r?.status, g = (await r?.json().catch(() => null))?.guild;
    if (!r || status === 429) ({ status, guild: g } = await bot('/canjear', { client_id: ID, client_secret: SECRETO, code, redirect_uri: VUELTA }));
    if (status !== 200 || !/^\d{5,25}$/.test(g?.id)) throw new Error('Discord respondió ' + status);
    return g;
  }

  app.get('/auth/discord', requireAuth, (req, res) => {
    if (!listo) return res.redirect('/dashboard?discord=nolisto');
    const q = new URLSearchParams({ client_id: ID, response_type: 'code', redirect_uri: VUELTA, scope: 'bot applications.commands', permissions: String(PERMISOS), state: newOauthState(req, 'discord') });
    req.session.save(() => res.redirect('https://discord.com/oauth2/authorize?' + q));
  });

  app.get('/discord/callback', requireAuth, async (req, res) => {
    const mio = takeOauthState(req, 'discord');
    if (req.query.error === 'access_denied') return res.redirect('/dashboard?discord=cancelado');
    if (!listo || !mio || !req.query.code) return res.redirect('/dashboard?discord=error');
    try {
      const g = await canjear(String(req.query.code));
      const antes = await fila(yo(req));
      if (antes?.falta) throw new Error('falta la tabla discord_guilds');
      const datos = { twitch_id: yo(req), guild_id: g.id, guild_name: String(g.name || '').slice(0, 100), last_error: null };
      if (antes && antes.guild_id !== g.id) Object.assign(datos, { live_on: false, live_channel: null, live_role: null }); // otro server: sus canales son otros
      const up = await db('POST', 'on_conflict=twitch_id', datos);
      if (!up.ok) throw new Error('Supabase ' + up.status);
      res.redirect('/dashboard?discord=ok');
    } catch (e) { console.error('[discord]', e.message); res.redirect('/dashboard?discord=error'); }
  });

  app.get('/api/discord', requireAuth, async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      if (!listo) return res.json({ listo: false });
      const f = await fila(yo(req));
      if (f?.falta) return res.json({ listo: false });
      if (!f) return res.json({ listo: true, conectado: false });
      const servidor = await bot('/servidor', { guild_id: f.guild_id }).catch(() => null); // null = el bot no responde
      res.json({ listo: true, conectado: true, config: f, servidor, error: ERRORES[f.last_error] || null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/discord', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, canal = String(b.live_channel || ''), rol = String(b.live_role || '');
      const c = s.canales.find((x) => x.id === canal);
      if (canal && !c) return res.status(400).json({ error: 'Ese canal no es de tu server' });
      if (rol && rol !== 'everyone' && !s.roles.some((x) => x.id === rol)) return res.status(400).json({ error: 'Ese rol no es de tu server' });
      if (b.live_on === true && !c) return error(res, { codigo: 'sin-canal' });
      const cambios = { live_on: b.live_on === true, live_channel: canal || null, live_role: rol || null, live_message: String(b.live_message || '').trim().slice(0, 500) || null, last_error: null };
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, cambios);
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  const pruebas = new Map(); // una prueba cada 10 segundos por persona
  app.post('/api/discord/probar', requireAuth, async (req, res) => {
    if (!listo) return res.status(503).json({ error: 'Discord todavía no está disponible' });
    if (Date.now() - (pruebas.get(yo(req)) || 0) < 10000) return res.status(429).json({ error: 'Espera unos segundos para probar otra vez' });
    if (pruebas.size > 500) pruebas.clear();
    pruebas.set(yo(req), Date.now());
    try { await bot('/probar', { twitch_id: yo(req) }); res.json({ success: true }); } catch (e) { error(res, e); }
  });

  app.delete('/api/discord', requireAuth, async (req, res) => {
    try {
      const r = await db('DELETE', `twitch_id=eq.${encodeURIComponent(yo(req))}`);
      if (!r.ok) throw new Error('No se pudo desconectar');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
};
