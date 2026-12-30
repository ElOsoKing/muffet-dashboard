// ══════════════════════════════════════════
//  DISCORD: conectar el server del streamer y elegir cómo avisa cuando está en vivo.
//  También los roles de VIP y mod, el canal #vincular, los avisos de propinas, notas, metas y subatón, el resumen semanal y los videos nuevos de YouTube y TikTok.
//  La página guarda los ajustes en la tabla discord_guilds; quien avisa y pone los roles es el bot de Discord (repo silkly-discord).
//  El server sale de la respuesta de Discord, nunca del navegador: solo lo conecta quien puede administrarlo.
// ══════════════════════════════════════════
const ID = process.env.DISCORD_CLIENT_ID, SECRETO = process.env.DISCORD_CLIENT_SECRET;
const BOT = (process.env.DISCORD_BOT_URL || '').replace(/\/$/, '');
const API = process.env.DISCORD_API || 'https://discord.com/api/v10'; // se cambia solo en las pruebas
const PERMISOS = 1024 + 2048 + 16384 + 131072; // ver canales, enviar mensajes, insertar enlaces y mencionar roles
const PERMISOS_ROLES = PERMISOS + 16 + 268435456; // además: crear el canal #vincular y dar roles. Solo se piden si el streamer lo quiere
const COLS = 'guild_id,guild_name,live_on,live_channel,live_role,live_message,last_error,roles_on,vip_role,mod_role,link_channel,link_text,roles_error,twitch_refresh,events_channel,events,events_from,events_error,week_on,week_channel,week_day,week_hour,week_tz,week_from,week_error,yt_on,yt_url,yt_id,yt_name,yt_channel,yt_role,yt_message,yt_from,yt_error,tt_on,tt_open_id,tt_name,tt_channel,tt_role,tt_message,tt_from,tt_error,pals_on,pals,pals_channel,pals_role,pals_message,pals_error';
const EVENTOS = ['tips', 'voice', 'goals', 'subathon'];

const YT_API = process.env.YT_API || 'https://www.googleapis.com/youtube/v3', YT_WEB = process.env.YT_WEB || 'https://www.youtube.com'; // se cambian solo en las pruebas

const path = require('path');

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
  const ERRORES = { 'sin-bot': 'El bot ya no está en tu server. Conéctalo otra vez.', 'sin-canal': 'Elige un canal para los avisos.', permisos: 'Al bot le faltan permisos en ese canal.', 'permisos-canal': 'Al bot le falta permiso para crear el canal o escribir en él.', creando: 'Ya lo estoy haciendo, espera un momento.', 'semana-vacia': 'Todavía no hay directos ni propinas de los últimos 7 días para resumir.', 'sin-videos': 'Ese canal de YouTube todavía no tiene videos públicos.', 'sin-tiktoks': 'Esa cuenta de TikTok todavía no tiene videos públicos.', tiktok: 'El permiso de TikTok venció. Conéctalo otra vez.', 'sin-pana': 'No encontré ese canal en Twitch. Revisa cómo se escribe.', 'sin-panas': 'Agrega primero el canal de un amigo.' };
  const avisaBot = (ruta, datos) => bot(ruta, datos).catch((e) => console.error('[discord]', ruta, e.message)); // si no contesta, el bot lo ve solo en su próxima vuelta
  // Que TikTok también olvide el permiso. Va antes de borrar la fila: ahí lo guarda el bot
  const soltarTikTok = async (id) => { if ((await fila(id))?.tt_open_id) await avisaBot('/tiktok-soltar', { twitch_id: id }); };
  const error = (res, e) => res.status(e.codigo ? 409 : 502).json({ error: ERRORES[e.codigo] || 'El bot de Discord no responde. Intenta en un momento.' });

  // Discord dice qué server autorizó la persona. Si frena a esta página (429: Render comparte su dirección con otras), lo pregunta el bot desde la suya, con su propia clave
  async function canjear(code) {
    const r = await fetch(API + '/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${ID}:${SECRETO}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: VUELTA }).toString() }).catch(() => null);
    let status = r?.status, g = (await r?.json().catch(() => null))?.guild;
    if (!r || status === 429) ({ status, guild: g } = await bot('/canjear', { code, redirect_uri: VUELTA }));
    if (status !== 200 || !/^\d{5,25}$/.test(g?.id)) throw new Error('Discord respondió ' + status);
    return g;
  }

  app.get('/auth/discord', requireAuth, async (req, res) => {
    if (!listo) return res.redirect('/dashboard?discord=nolisto');
    const f = req.query.roles === '1' ? await fila(yo(req)).catch(() => null) : null; // pedir más permisos en el server que ya tiene
    const q = new URLSearchParams({ client_id: ID, response_type: 'code', redirect_uri: VUELTA, scope: 'bot applications.commands', permissions: String(f?.guild_id ? PERMISOS_ROLES : PERMISOS), state: newOauthState(req, 'discord'), ...(f?.guild_id ? { guild_id: f.guild_id, disable_guild_select: 'true' } : {}) });
    req.session.save(() => res.redirect('https://discord.com/oauth2/authorize?' + q));
  });

  // ── Vincular Twitch con Discord (cualquier persona, sin cuenta de SilklyBot) ──
  // Las dos cuentas se confirman en este navegador: con un link que trajera el nombre puesto, alguien podría quedarse con el rol de otra persona
  const twitchDe = (req) => req.session.viewer || (req.session.user && { id: req.session.user.id, login: String(req.session.user.username).toLowerCase(), name: req.session.user.display_name || req.session.user.username, avatar: req.session.user.avatar });
  const links = (method, qs, body) => fetch(`${SUPABASE_URL}/rest/v1/discord_links?${qs}`, { method, headers: { ...sbHeaders, Prefer: 'return=representation' }, body: body ? JSON.stringify(body) : undefined });
  const deTwitch = (id) => `twitch_user_id=eq.${encodeURIComponent(id)}`;

  app.get('/vincular', (req, res) => res.sendFile(path.join(__dirname, 'vincular.html')));
  app.get('/api/vincular', async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      const t = twitchDe(req), r = listo ? await links('GET', t ? `${deTwitch(t.id)}&select=discord_name&limit=1` : 'select=discord_name&limit=0') : null;
      if (!r || r.status === 404) return res.json({ listo: false });
      if (!r.ok) throw new Error('No se pudo leer tu vínculo');
      res.json({ listo: true, twitch: t ? { login: t.login, name: t.name, avatar: t.avatar } : null, discord: (await r.json())[0]?.discord_name || null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.delete('/api/vincular', async (req, res) => {
    const t = twitchDe(req); if (!t) return res.status(401).json({ error: 'Inicia sesión con Twitch primero' });
    const r = await links('DELETE', deTwitch(t.id)).catch(() => null);
    if (!r?.ok) return res.status(500).json({ error: 'No se pudo desvincular' });
    for (const x of await r.json().catch(() => [])) await avisaBot('/soltar', { discord_user_id: x.discord_user_id }); // le quita los roles que puso
    res.json({ success: true });
  });
  app.get('/vincular/discord', (req, res) => {
    if (!listo || !twitchDe(req)) return res.redirect('/vincular');
    const q = new URLSearchParams({ client_id: ID, response_type: 'code', redirect_uri: VUELTA, scope: 'identify', state: newOauthState(req, 'vincular') });
    req.session.save(() => res.redirect('https://discord.com/oauth2/authorize?' + q));
  });
  async function terminarVinculo(req, res) {
    const mio = takeOauthState(req, 'vincular'), t = twitchDe(req);
    if (req.query.error === 'access_denied') return res.redirect('/vincular');
    if (!listo || !mio || !t || !req.query.code) return res.redirect('/vincular?r=error');
    try {
      const { usuario: u, status } = await bot('/canjear', { code: String(req.query.code), redirect_uri: VUELTA });
      if (!/^\d{5,25}$/.test(u?.id)) throw new Error('Discord respondió ' + status);
      // Cada cuenta va con una sola: si alguna ya estaba vinculada con otra, queda esta, que se acaba de confirmar
      const quita = await links('DELETE', `or=(twitch_user_id.eq.${encodeURIComponent(t.id)},discord_user_id.eq.${u.id})`);
      const pon = quita.ok && await links('POST', '', { discord_user_id: u.id, discord_name: String(u.name || '').slice(0, 64), twitch_user_id: String(t.id), twitch_login: t.login, twitch_name: String(t.name || t.login).slice(0, 64) });
      if (!pon || !pon.ok) throw new Error('Supabase ' + (pon || quita).status);
      // Si alguna cuenta estaba vinculada con otra, a esa se le quitan los roles; a esta se le ponen ya
      for (const x of await quita.json().catch(() => [])) if (x.discord_user_id !== u.id || x.twitch_user_id !== String(t.id)) await avisaBot('/soltar', { discord_user_id: x.discord_user_id });
      await avisaBot('/roles', { discord_user_id: u.id });
      res.redirect('/vincular?r=ok');
    } catch (e) { console.error('[vincular]', e.message); res.redirect('/vincular?r=error'); }
  }

  app.get('/discord/callback', (req, res, next) => String(req.query.state || '').startsWith('vincular.') ? terminarVinculo(req, res) : next(), requireAuth, async (req, res) => {
    const mio = takeOauthState(req, 'discord');
    if (req.query.error === 'access_denied') return res.redirect('/dashboard?discord=cancelado');
    if (!listo || !mio || !req.query.code) return res.redirect('/dashboard?discord=error');
    try {
      const g = await canjear(String(req.query.code));
      const antes = await fila(yo(req));
      if (antes?.falta) throw new Error('falta la tabla discord_guilds');
      const datos = { twitch_id: yo(req), guild_id: g.id, guild_name: String(g.name || '').slice(0, 100), last_error: null };
      if (antes && antes.guild_id !== g.id) Object.assign(datos, { live_on: false, live_channel: null, live_role: null, roles_on: false, vip_role: null, mod_role: null, link_channel: null, link_message: null, roles_error: null, events_channel: null, events_error: null, week_on: false, week_channel: null, week_error: null, yt_on: false, yt_channel: null, yt_role: null, yt_error: null, tt_on: false, tt_channel: null, tt_role: null, pals_on: false, pals_channel: null, pals_role: null, pals_error: null }); // otro server: sus canales y roles son otros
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
      const { twitch_refresh, events_from, week_from, yt_from, tt_from, tt_open_id, ...config } = f; // ese permiso nunca sale de aquí
      config.twitch = !!twitch_refresh;
      config.tiktok = !!tt_open_id;
      const servidor = await bot('/servidor', { guild_id: f.guild_id }).catch(() => null); // null = el bot no responde
      if (servidor) servidor.tiktok = !!servidor.tiktok && (servidor.tiktok === 'abierto' || req.session.user.role === 'admin'); // en pruebas, solo lo ve el admin
      res.json({ listo: true, conectado: true, config, servidor, error: ERRORES[f.last_error] || null });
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
    const que = ['aviso', 'semana', 'video', 'tiktok', 'panas'].includes(req.body?.que) ? req.body.que : null; // null = el aviso de directo
    try { await (que ? bot('/probar-evento', { twitch_id: yo(req), que }) : bot('/probar', { twitch_id: yo(req) })); res.json({ success: true }); } catch (e) { error(res, e); }
  });

  app.delete('/api/discord', requireAuth, async (req, res) => {
    try {
      await soltarTikTok(yo(req));
      const r = await db('DELETE', `twitch_id=eq.${encodeURIComponent(yo(req))}`);
      if (!r.ok) throw new Error('No se pudo desconectar');
      await fetch(`${SUPABASE_URL}/rest/v1/discord_role_grants?twitch_id=eq.${encodeURIComponent(yo(req))}`, { method: 'DELETE', headers: sbHeaders }).catch(() => {}); // los roles se quedan puestos, pero ya no son cosa del bot
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── Roles de VIP y mod ──
  app.post('/api/discord/roles', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, on = b.roles_on === true, vip = String(b.vip_role || ''), mod = String(b.mod_role || '');
      for (const id of [vip, mod].filter(Boolean)) {
        const r = s.roles.find((x) => x.id === id);
        if (!r) return res.status(400).json({ error: 'Ese rol no es de tu server' });
        if (r.alto || r.fuerte) return res.status(400).json({ error: 'SilklyBot no puede dar ese rol' });
      }
      if (on && !f.twitch_refresh) return res.status(409).json({ error: 'Primero da el permiso de Twitch' });
      if (on && !s.puede?.roles) return res.status(409).json({ error: 'A SilklyBot le falta el permiso de dar roles en Discord' });
      if (on && !vip && !mod) return res.status(400).json({ error: 'Elige al menos un rol' });
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, { roles_on: on, vip_role: vip || null, mod_role: mod || null });
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      if (on) await avisaBot('/roles', { guild_id: f.guild_id });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── Avisos de SilklyBot (propinas, notas de voz, metas, subatón) y resumen semanal ──
  app.post('/api/discord/eventos', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, canal = String(b.events_channel || ''), semanal = String(b.week_channel || ''), ya = new Date().toISOString();
      if ([canal, semanal].some((c) => c && !s.canales.some((x) => x.id === c))) return res.status(400).json({ error: 'Ese canal no es de tu server' });
      const events = Object.fromEntries(EVENTOS.map((k) => [k, b.events?.[k] === true])), on = b.week_on === true, dia = Number(b.week_day), hora = Number(b.week_hour);
      if ((EVENTOS.some((k) => events[k]) && !canal) || (on && !semanal)) return error(res, { codigo: 'sin-canal' });
      if (![0, 1, 2, 3, 4, 5, 6].includes(dia) || !Number.isInteger(hora) || hora < 0 || hora > 23) return res.status(400).json({ error: 'Inválido' });
      let zona = String(b.week_tz || '').slice(0, 60); try { new Intl.DateTimeFormat('en', { timeZone: zona || 'x' }); } catch (e) { zona = 'America/Santo_Domingo'; }
      const cambios = { events_channel: canal || null, events, events_error: null, week_on: on, week_channel: semanal || null, week_day: dia, week_hour: hora, week_tz: zona, week_error: null };
      // Al encender algo se cuenta desde ahora: no salen de golpe las propinas viejas ni un resumen atrasado
      if (!f.events_from || (canal && !f.events_channel) || EVENTOS.some((k) => events[k] && !f.events?.[k])) cambios.events_from = ya;
      if (on && (!f.week_on || !f.week_from || f.week_day !== dia || f.week_hour !== hora)) cambios.week_from = ya;
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, cambios);
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── Videos nuevos de YouTube ──
  // Del link que pega el streamer al canal de verdad. null = no se reconoce
  async function canalYT(link) {
    const t = String(link || '').trim().slice(0, 200), m = t.match(/^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:channel\/(UC[\w-]{22})|(@[^\/?#\s]{3,60}))(?:[\/?#].*)?$/i) || t.match(/^(?:(UC[\w-]{22})|(@[^\/?#\s]{3,60}))$/);
    if (!m) return null;
    let nombre = m[2] || ''; try { nombre = decodeURIComponent(nombre); } catch (e) { return null; }
    if (process.env.YOUTUBE_API_KEY) {
      const r = await fetch(`${YT_API}/channels?part=snippet&${m[1] ? 'id=' + m[1] : 'forHandle=' + encodeURIComponent(nombre)}&key=${process.env.YOUTUBE_API_KEY}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (r?.ok) {
        const c = (await r.json()).items?.[0]; if (!c) return null;
        return { yt_id: c.id, yt_name: String(c.snippet?.title || '').slice(0, 100), yt_url: 'https://www.youtube.com/' + (c.snippet?.customUrl || 'channel/' + c.id) };
      }
    }
    // Sin la clave de YouTube, o si se acabó la cuota del día: la dirección oficial sale en la página del canal
    const r = await fetch(`${YT_WEB}/${m[1] ? 'channel/' + m[1] : encodeURI(nombre)}`, { headers: { 'Accept-Language': 'es' }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404) return null;
    const h = r.ok ? await r.text() : '', id = h.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1];
    if (!id || (m[1] && m[1] !== id)) throw new Error('YouTube no respondió');
    return { yt_id: id, yt_name: nombre || 'YouTube', yt_url: `https://www.youtube.com/${nombre || 'channel/' + id}` };
  }
  app.post('/api/discord/videos', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, link = String(b.yt_url || '').trim(), canal = String(b.yt_channel || ''), rol = String(b.yt_role || ''), on = b.yt_on === true;
      if (canal && !s.canales.some((x) => x.id === canal)) return res.status(400).json({ error: 'Ese canal no es de tu server' });
      if (rol && rol !== 'everyone' && !s.roles.some((x) => x.id === rol)) return res.status(400).json({ error: 'Ese rol no es de tu server' });
      if (on && !canal) return error(res, { codigo: 'sin-canal' });
      let yt = { yt_id: f.yt_id || null, yt_name: f.yt_name || null, yt_url: f.yt_url || null };
      if (!link) yt = { yt_id: null, yt_name: null, yt_url: null };
      else if (link !== f.yt_url) {
        try { yt = await canalYT(link); } catch (e) { return res.status(502).json({ error: 'YouTube no responde. Intenta en un momento.' }); }
        if (!yt) return res.status(400).json({ error: 'No encontré ese canal de YouTube. Copia el link que lleva @, como youtube.com/@tucanal' });
      }
      if (on && !yt.yt_id) return res.status(400).json({ error: 'Pon el link de tu canal de YouTube' });
      const cambios = { ...yt, yt_on: on, yt_channel: canal || null, yt_role: rol || null, yt_message: String(b.yt_message || '').trim().slice(0, 500) || null, yt_error: null };
      if (on && (!f.yt_on || !f.yt_from || f.yt_id !== yt.yt_id)) cambios.yt_from = new Date().toISOString(); // los videos de antes no salen
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, cambios);
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      res.json({ success: true, yt_name: yt.yt_name, yt_url: yt.yt_url });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── TikTok: la persona da permiso para ver sus videos públicos. El permiso lo termina y lo guarda el bot; aquí no se ve nunca ──
  const VUELTA_TT = BASE_URL + '/tiktok/callback';
  app.get('/auth/tiktok', requireAuth, async (req, res) => {
    try {
      const f = await fila(yo(req)), t = f && !f.falta ? await bot('/tiktok-clave', {}) : null;
      if (!t?.clave || !t.estado || (t.estado !== 'abierto' && req.session.user.role !== 'admin')) return res.redirect('/dashboard?discord=errortiktok');
      const q = new URLSearchParams({ client_key: t.clave, response_type: 'code', scope: 'user.info.basic,video.list', redirect_uri: VUELTA_TT, state: newOauthState(req, 'tiktok'), disable_auto_auth: '1' });
      req.session.save(() => res.redirect('https://www.tiktok.com/v2/auth/authorize/?' + q));
    } catch (e) { console.error('[tiktok]', e.message); res.redirect('/dashboard?discord=errortiktok'); }
  });
  app.get('/tiktok/callback', requireAuth, async (req, res) => {
    const mio = takeOauthState(req, 'tiktok');
    if (req.query.error === 'access_denied') return res.redirect('/dashboard?discord=ver');
    if (!mio || !req.query.code) return res.redirect('/dashboard?discord=errortiktok');
    try { await bot('/tiktok-conectar', { twitch_id: yo(req), code: String(req.query.code), redirect_uri: VUELTA_TT }); res.redirect('/dashboard?discord=tiktok'); }
    catch (e) { console.error('[tiktok]', e.codigo || e.message); res.redirect('/dashboard?discord=' + (e.codigo === 'tiktok-permisos' ? 'tiktokpermisos' : 'errortiktok')); }
  });
  app.post('/api/discord/tiktok', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, canal = String(b.tt_channel || ''), rol = String(b.tt_role || ''), on = b.tt_on === true;
      if (canal && !s.canales.some((x) => x.id === canal)) return res.status(400).json({ error: 'Ese canal no es de tu server' });
      if (rol && rol !== 'everyone' && !s.roles.some((x) => x.id === rol)) return res.status(400).json({ error: 'Ese rol no es de tu server' });
      if (on && !canal) return error(res, { codigo: 'sin-canal' });
      if (on && !f.tt_open_id) return res.status(400).json({ error: 'Primero conecta tu TikTok' });
      const cambios = { tt_on: on, tt_channel: canal || null, tt_role: rol || null, tt_message: String(b.tt_message || '').trim().slice(0, 500) || null };
      if (f.tt_error !== 'tiktok') cambios.tt_error = null; // el permiso vencido solo se arregla conectando otra vez
      if (on && (!f.tt_on || !f.tt_from)) cambios.tt_from = new Date().toISOString(); // los videos de antes no salen
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, cambios);
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.delete('/api/discord/tiktok', requireAuth, async (req, res) => {
    try { await bot('/tiktok-soltar', { twitch_id: yo(req) }); res.json({ success: true }); } catch (e) { error(res, e); }
  });

  // ── Panas: canales de Twitch de sus amigos. El bot de Discord avisa cuando uno prende directo ──
  const TOPE_PANAS = 15, panasDe = (f) => (Array.isArray(f.pals) ? f.pals : []);
  const login = (t) => String(t || '').trim().match(/^(?:(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/|@)?(\w{3,25})\/?(?:[?#].*)?$/i)?.[1].toLowerCase();
  app.post('/api/discord/panas', requireAuth, async (req, res) => {
    let f, s;
    try {
      f = await fila(yo(req));
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      s = await bot('/servidor', { guild_id: f.guild_id });
    } catch (e) { return error(res, e); }
    if (!s.dentro) return error(res, { codigo: 'sin-bot' });
    try {
      const b = req.body || {}, canal = String(b.pals_channel || ''), rol = String(b.pals_role || ''), on = b.pals_on === true;
      if (canal && !s.canales.some((x) => x.id === canal)) return res.status(400).json({ error: 'Ese canal no es de tu server' });
      if (rol && rol !== 'everyone' && !s.roles.some((x) => x.id === rol)) return res.status(400).json({ error: 'Ese rol no es de tu server' });
      if (on && !canal) return error(res, { codigo: 'sin-canal' });
      if (on && !panasDe(f).length) return error(res, { codigo: 'sin-panas' });
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, { pals_on: on, pals_channel: canal || null, pals_role: rol || null, pals_message: String(b.pals_message || '').trim().slice(0, 500) || null, pals_error: null });
      if (!up.ok || !(await up.json()).length) throw new Error('No se pudo guardar');
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Agregar o quitar un amigo de la lista. Devuelve la lista como quedó
  app.post('/api/discord/pana', requireAuth, async (req, res) => {
    try {
      const f = await fila(yo(req)), nombre = login(req.body?.canal), quitar = String(req.body?.quitar || '');
      if (!f || f.falta) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      let pals = panasDe(f);
      if (quitar) pals = pals.filter((p) => p.id !== quitar);
      else {
        if (!nombre) return error(res, { codigo: 'sin-pana' });
        const p = await bot('/pana', { login: nombre });
        if (p.id === yo(req)) return res.status(400).json({ error: 'Ese es tu canal. Tus directos se avisan arriba.' });
        if (pals.some((x) => x.id === p.id)) return res.status(400).json({ error: 'Ese canal ya está en la lista' });
        if (pals.length >= TOPE_PANAS) return res.status(400).json({ error: 'Llegaste al máximo de 15 canales' });
        pals = [...pals, { id: p.id, login: p.login, name: p.name }];
      }
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, { pals, ...(pals.length ? {} : { pals_on: false }) }); // sin nadie en la lista, se apaga
      if (!up.ok || !(await up.json()).length) return res.status(500).json({ error: 'No se pudo guardar' });
      res.json({ success: true, pals });
    } catch (e) { error(res, e); }
  });

  // ── El canal #vincular, con su mensaje y su botón: lo crea o lo actualiza el bot ──
  app.post('/api/discord/apartado', requireAuth, async (req, res) => {
    try {
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(yo(req))}`, { link_text: String(req.body?.link_text || '').trim().slice(0, 1000) || null });
      if (!up.ok) throw new Error('No se pudo guardar');
      if (!(await up.json()).length) return res.status(400).json({ error: 'Primero conecta tu server de Discord' });
      res.json({ success: true, ...(await bot('/apartado', { twitch_id: yo(req) })) });
    } catch (e) { error(res, e); }
  });

  // Regreso de Twitch con el permiso para leer VIPs y mods. Va aparte de la sesión normal: solo lo usa el bot de Discord
  async function permisoTwitch(req, res, t) {
    const u = req.session.user;
    if (!u) return res.redirect('/');
    try {
      if (!t?.refresh_token) throw new Error('Twitch no dio el permiso');
      const v = await (await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${t.access_token}` } })).json();
      if (String(v.user_id) !== String(u.id)) return res.redirect('/dashboard?discord=otracuenta');
      if (!['channel:read:vips', 'moderation:read'].every((x) => (v.scopes || []).includes(x))) throw new Error('faltan permisos');
      const up = await db('PATCH', `twitch_id=eq.${encodeURIComponent(u.id)}`, { twitch_refresh: t.refresh_token, roles_error: null });
      if (!up.ok || !(await up.json()).length) throw new Error('Supabase ' + up.status);
      res.redirect('/dashboard?discord=twitch');
    } catch (e) { console.error('[discord] permiso de Twitch:', e.message); res.redirect('/dashboard?discord=errortwitch'); }
  }
  return { permisoTwitch, soltarTikTok };
};
