const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');

const KEY = 'sesion', EV = 'eventos', PORT = 24000 + Math.floor(Math.random() * 2000), URL_ = `http://127.0.0.1:${PORT}`;
const db = { streamers: [{ id: 1, twitch_id: '1', twitch_username: 'nee', approved: true, role: 'streamer', plan: 'free', feature_flags: {}, alert_recent: {}, viewer_points: { nee: 5, zark: 40 } }], web_sessions: [] };
let sb, bot, app, botDown = false, sinTabla = false, caida = false, lecturas = 0; const recibidos = [];
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await wait(50); } return false; }
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const cookieDe = (sid) => 'connect.sid=' + encodeURIComponent(`s:${sid}.` + crypto.createHmac('sha256', KEY).update(sid).digest('base64').replace(/=+$/, ''));
const get = (p, cookie) => fetch(URL_ + p, { redirect: 'manual', headers: cookie ? { cookie } : {} });
const archivos = {}, borrados = [], webhook = [];
let ports;
async function start() {
  app = fork(path.join(__dirname, '..', 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, SESSION_SECRET: KEY, LEMONSQUEEZY_WEBHOOK_SECRET: 'ls', DISCORD_CHANGELOG_WEBHOOK: `http://127.0.0.1:${ports.sb}/webhook`, LEMONSQUEEZY_VARIANT_ANNUAL: '12', EVENTSUB_SECRET: EV, BOT_SECRET: 'b', BOT_URL: `http://127.0.0.1:${ports.bot}`, SUPABASE_URL: `http://127.0.0.1:${ports.sb}`, SUPABASE_KEY: 'k', TWITCH_CLIENT_ID: 'x', TWITCH_SECRET: 'x' } });
  app.out = ''; app.stdout.on('data', d => app.out += d); app.stderr.on('data', d => app.out += d);
  assert.ok(await until(() => get('/').then(r => r.ok).catch(() => false)), app.out);
}
const stop = () => new Promise(r => { app.once('exit', r); app.kill('SIGTERM'); });
const aviso = (id, { secret = EV, ts = new Date().toISOString() } = {}) => {
  const body = JSON.stringify({ subscription: { type: 'channel.raid' }, event: { to_broadcaster_user_login: 'nee', from_broadcaster_user_login: 'wolf', viewers: 3, n: id } });
  return fetch(URL_ + '/webhook/twitch/' + crypto.createHash('sha256').update('huella:' + EV).digest('hex').slice(0, 12), { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'twitch-eventsub-message-id': id, 'twitch-eventsub-message-timestamp': ts, 'twitch-eventsub-message-type': 'notification',
    'twitch-eventsub-message-signature': 'sha256=' + crypto.createHmac('sha256', secret).update(id + ts + body).digest('hex') } });
};
const delBot = (id) => recibidos.filter(x => x.event?.n === id);

before(async () => {
  sb = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
    const u = new URL(q.url, 'http://x'), t = u.pathname.split('/').pop();
    const send = (c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
    if (caida) return send(503, { message: 'caido' });
    if (u.pathname.includes('/object/list/')) return send(200, archivos[JSON.parse(b).prefix] || []);
    if (u.pathname.startsWith('/storage/') && q.method === 'DELETE') { borrados.push(...JSON.parse(b).prefixes); return send(200, []); }
    if (t === 'streamers' && q.method === 'GET') lecturas++;
    if (t === 'web_sessions' && sinTabla) return send(404, { code: 'PGRST205' });
    if (t === 'webhook') { webhook.push(b); return webhook.frena ? (r.writeHead(429, { 'Content-Type': 'text/html' }), r.end('<html>')) : (r.writeHead(204), r.end()); }
    const T = db[t] || (db[t] = []);
    const rows = T.filter(x => [...u.searchParams].every(([k, v]) => v.startsWith('eq.') ? String(x[k]) === v.slice(3) : v.startsWith('lt.') ? x[k] < v.slice(3) : true));
    if (q.method === 'POST') { const d = JSON.parse(b), old = d.sid && T.find(x => x.sid === d.sid); old ? Object.assign(old, d) : T.push(d); return send(201, [d]); }
    if (q.method === 'PATCH') { rows.forEach(x => Object.assign(x, JSON.parse(b))); return send(200, rows); }
    if (q.method === 'DELETE') { rows.forEach(x => T.splice(T.indexOf(x), 1)); return send(200, []); }
    send(200, rows);
  }); });
  bot = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { if (botDown) { r.writeHead(503); return r.end(); } recibidos.push(JSON.parse(b)); r.end(q.url === '/discord' ? '{"ok":true,"status":204}' : 'ok'); }); });
  ports = { sb: await listen(sb), bot: await listen(bot) };
  await start();
});
after(() => { app?.kill('SIGKILL'); sb.close(); bot.close(); });

const SID = 'sesion-de-prueba', COOKIE = cookieDe(SID);
test('la sesión sigue viva después de actualizar la página', async () => {
  const r = await get('/r/nee');                                   // esto crea una sesión y debe quedar en la base
  assert.ok(r.headers.get('set-cookie')?.includes('SameSite=Lax'));
  assert.ok(await until(() => db.web_sessions.length === 1), 'no se guardó la sesión');
  assert.ok(!JSON.stringify(db.web_sessions).includes(decodeURIComponent(r.headers.get('set-cookie')).match(/s:([^.]+)\./)[1]), 'el identificador quedó a la vista en la base');
  db.web_sessions.push({ sid: crypto.createHash('sha256').update(SID).digest('hex'), expires_at: new Date(Date.now() + 3600e3).toISOString(),
    data: { cookie: { originalMaxAge: 86400000, expires: new Date(Date.now() + 3600e3).toISOString(), httpOnly: true, path: '/' }, user: { id: '1', username: 'nee', role: 'streamer', approved: true } } });
  assert.equal((await get('/dashboard', COOKIE)).status, 200);
  await stop(); await start();
  assert.equal((await get('/dashboard', COOKIE)).status, 200, 'se perdió la sesión al reiniciar');
  assert.equal((await get('/dashboard')).status, 302, 'sin sesión no se entra');
});

test('eliminar una cuenta borra también propinas, notas de voz, paneles y archivos', async () => {
  const sid = 'sesion-admin', otra = (o) => ({ ...o, otro: true });
  db.streamers.push({ id: 90, twitch_id: '90', twitch_username: 'jefe', approved: true, role: 'admin', plan: 'free', feature_flags: {} }, { id: 91, twitch_id: '91', twitch_username: 'sevaya', approved: true, role: 'streamer', plan: 'free', feature_flags: {} });
  db.web_sessions.push({ sid: crypto.createHash('sha256').update(sid).digest('hex'), expires_at: new Date(Date.now() + 3600e3).toISOString(),
    data: { cookie: { originalMaxAge: 86400000, expires: new Date(Date.now() + 3600e3).toISOString(), httpOnly: true, path: '/' }, user: { id: '90', username: 'jefe', role: 'admin', approved: true } } });
  db.tips = [{ id: 1, streamer: 'sevaya' }, otra({ id: 2, streamer: 'nee' })];
  db.voice_notes = [{ id: 1, streamer: 'sevaya' }, otra({ id: 2, streamer: 'nee' })];
  db.dock_sessions = [{ token_hash: 'a', twitch_id: '91' }, otra({ token_hash: 'b', twitch_id: '1' })];
  archivos['sevaya'] = [{ name: 'voz', id: null }, { name: 'a.png', id: '1' }]; archivos['sevaya/voz'] = [{ name: 'n.webm', id: '2' }]; borrados.length = 0;
  const r = await fetch(URL_ + '/api/admin/delete/91', { method: 'POST', headers: { cookie: cookieDe(sid), 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'sevaya' }) });
  assert.equal(r.status, 200, await r.text());
  for (const t of ['tips', 'voice_notes', 'dock_sessions']) assert.deepEqual(db[t].map(x => !!x.otro), [true], t);
  assert.deepEqual(borrados.sort(), ['sevaya/a.png', 'sevaya/voz/n.webm']);
  assert.ok(!db.streamers.some(x => x.id === 91));
  db.streamers = db.streamers.filter(x => x.id !== 90); db.web_sessions = db.web_sessions.filter(x => x.data?.user?.id !== '90');
});

test('opiniones: solo tras 3 directos, con permiso y publicadas por el admin', async () => {
  const entra = (sid, user) => { db.web_sessions.push({ sid: crypto.createHash('sha256').update(sid).digest('hex'), expires_at: new Date(Date.now() + 3600e3).toISOString(),
    data: { cookie: { originalMaxAge: 86400000, expires: new Date(Date.now() + 3600e3).toISOString(), httpOnly: true, path: '/' }, user: { approved: true, ...user } } }); return cookieDe(sid); };
  const post = (p, cookie, body) => fetch(URL_ + p, { method: 'POST', redirect: 'manual', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const publicas = async () => (await (await get('/api/opiniones')).json()).opiniones;
  db.streamers.push({ id: 80, twitch_id: '80', twitch_username: 'jefa', approved: true, role: 'admin', feature_flags: {} }, { id: 81, twitch_id: '81', twitch_username: 'Luna', approved: true, role: 'streamer', feature_flags: { showcase: false } });
  const luna = entra('s-luna', { id: '81', username: 'luna', role: 'streamer' }), jefa = entra('s-jefa', { id: '80', username: 'jefa', role: 'admin' });
  const sums = db.stream_summaries; db.stream_summaries = [1, 2].map(id => ({ id: 800 + id, channel: 'luna', ended_at: 'x' }));
  const buena = { stars: 4, text: 'Me ahorra mucho <b>trabajo</b>', public: true }, fila = () => db.streamers.find(x => x.id === 81).feature_flags;
  assert.equal((await post('/api/opinion', luna, buena)).status, 400, 'con 2 directos no se puede');
  db.stream_summaries.push({ id: 803, channel: 'luna', ended_at: 'x' });
  for (const mala of [{ stars: 6 }, { stars: 0 }, { stars: 'x' }, { text: 'corta' }]) assert.equal((await post('/api/opinion', luna, { ...buena, ...mala })).status, 400);
  assert.equal((await post('/api/opinion', jefa, buena)).status, 400, 'el admin no se califica');
  assert.equal((await post('/api/opinion', luna, { ...buena, public: false, status: 'published' })).status, 200);
  assert.equal(fila().review.status, 'pending'); assert.equal(fila().showcase, false);
  let at = fila().review.at;
  assert.equal((await post('/api/admin/opiniones/81', jefa, { status: 'published', at })).status, 400, 'sin permiso no se publica');
  assert.equal((await post('/api/admin/opiniones/81', luna, { status: 'published', at })).status, 302, 'solo el admin publica');
  await post('/api/opinion', luna, buena); at = fila().review.at;
  assert.deepEqual(await publicas(), []);
  assert.equal((await post('/api/admin/opiniones/81', jefa, { status: 'published', at: 'viejo' })).status, 409);
  assert.equal((await post('/api/admin/opiniones/81', jefa, { status: 'published', at })).status, 200);
  const [o] = await publicas(); assert.equal(o.login, 'luna'); assert.equal(o.stars, 4); assert.ok(!/[<>]/.test(o.text));
  await post('/api/opinion', luna, { ...buena, text: 'Cambié de idea por completo' }); assert.deepEqual(await publicas(), [], 'al cambiarla se revisa de nuevo');
  await post('/api/opinion', luna, { borrar: true }); assert.equal(fila().review, undefined); assert.equal(fila().showcase, false);
  db.streamers = db.streamers.filter(x => x.id < 80); db.web_sessions = db.web_sessions.filter(x => !['80', '81'].includes(x.data?.user?.id)); if (sums) db.stream_summaries = sums; else delete db.stream_summaries;
});

test('ninguna llave sale al navegador', async () => {
  const yo = db.streamers[0], llaves = { access_token: 'LLAVE1', refresh_token: 'LLAVE2', spotify_token: 'LLAVE3', spotify_refresh: 'LLAVE4', spotify_client_secret: 'LLAVE5', custom_bot_token: 'LLAVE6', custom_bot_refresh: 'LLAVE7', spotify_client_id: 'idpub' };
  Object.assign(yo, llaves);
  const t = await (await get('/api/streamer', COOKIE)).text(), s = JSON.parse(t).streamer;
  assert.ok(!t.includes('LLAVE'), t.match(/.{30}LLAVE\d/)?.[0]); assert.equal(s.spotify_token, true); assert.equal(s.spotify_client_id, 'idpub');
  const guarda = (b) => fetch(URL_ + '/api/spotify/credentials', { method: 'POST', headers: { cookie: COOKIE, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await guarda({ spotify_client_id: 'idpub', spotify_client_secret: '' })).status, 200); assert.equal(yo.spotify_client_secret, 'LLAVE5');
  assert.equal((await guarda({ spotify_client_id: 'otro', spotify_client_secret: '' })).status, 400);
  for (const k of Object.keys(llaves)) delete yo[k];
});

test('avisos de pago: firma, fecha real y suscripciones viejas', async () => {
  const yo = db.streamers[0], antes = { ...yo }, DIA = 864e5;
  const manda = (event_name, id, attrs, firma) => { const body = JSON.stringify({ meta: { event_name, custom_data: { twitch_id: '1' } }, data: { id, attributes: { variant_id: 12, customer_id: 5, ...attrs } } });
    return fetch(URL_ + '/webhooks/lemonsqueezy', { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'x-signature': firma ?? crypto.createHmac('sha256', 'ls').update(body).digest('hex') } }); };
  const activa = (dias) => ({ status: 'active', renews_at: new Date(Date.now() + dias * DIA).toISOString() });
  for (const f of ['', 'falsa', 'a'.repeat(64)]) assert.equal((await manda('subscription_created', '9', activa(365), f)).status, 401);
  assert.equal(yo.plan, 'free');
  assert.equal((await manda('subscription_created', '9', activa(365))).status, 200); assert.equal(yo.plan, 'pro');
  await manda('subscription_updated', '9', activa(20)); // cambió la tarjeta cuando le quedaban 20 días
  assert.ok(Math.abs(Date.parse(yo.plan_expires_at) - Date.now() - 21 * DIA) < 6e4, yo.plan_expires_at);
  await manda('subscription_expired', '8', { status: 'expired' }); assert.equal(yo.plan, 'pro', 'una suscripción vieja quitó el Pro');
  await manda('subscription_expired', '9', { status: 'expired' }); assert.equal(yo.plan, 'free');
  for (const k of Object.keys(yo)) if (!(k in antes)) delete yo[k]; Object.assign(yo, antes);
});

test('el overlay de YouTube no se maneja sin la clave del link', async () => {
  const p = (b) => fetch(URL_ + '/api/youtube/queue/next', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await p({ channel: 'nee' })).status, 403); assert.equal((await p({ channel: 'nee', key: 'x'.repeat(24) })).status, 403);
  const url = new URL((await (await get('/api/youtube/overlay-url', COOKIE)).json()).url);
  assert.notEqual((await p({ channel: 'nee', key: url.searchParams.get('key') })).status, 403);
});

test('novedades: si Discord frena a la página, las manda el bot, una sola vez', async () => {
  const sid = 's-nov'; db.streamers.push({ id: 70, twitch_id: '70', twitch_username: 'jefx', approved: true, role: 'admin', feature_flags: {} });
  db.web_sessions.push({ sid: crypto.createHash('sha256').update(sid).digest('hex'), expires_at: new Date(Date.now() + 3600e3).toISOString(), data: { cookie: { originalMaxAge: 86400000, expires: new Date(Date.now() + 3600e3).toISOString(), httpOnly: true, path: '/' }, user: { id: '70', username: 'jefx', role: 'admin', approved: true } } });
  const pub = () => fetch(URL_ + '/api/admin/changelog', { method: 'POST', headers: { cookie: cookieDe(sid), 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 'v9', date: 'hoy', items: ['algo'] }) });
  const alBot = () => recibidos.filter(x => x.url?.endsWith('/webhook')).length;
  assert.equal((await pub()).status, 200); assert.equal(webhook.length, 1); assert.equal(alBot(), 0);
  webhook.frena = true; assert.equal((await pub()).status, 200); assert.equal(alBot(), 1); assert.ok(recibidos.find(x => x.url?.endsWith('/webhook')).body.embeds[0].title.includes('v9'));
  botDown = true; const r = await pub(); assert.equal(r.status, 400); assert.ok(!(await r.text()).includes('webhook')); botDown = false; webhook.frena = false;
  db.streamers = db.streamers.filter(x => x.id !== 70); db.web_sessions = db.web_sessions.filter(x => x.data?.user?.id !== '70');
});

test('guardar algo en el dashboard avisa al bot', async () => {
  const r = await fetch(URL_ + '/api/primerin', { method: 'POST', headers: { cookie: COOKIE, 'Content-Type': 'application/json' }, body: JSON.stringify({ primerin_config: { enabled: true } }) });
  assert.equal(r.status, 200);
  assert.ok(await until(() => recibidos.some(x => x.type === 'config.changed')));
});

test('quitarse del ranking avisa al bot', async () => {
  await fetch(URL_ + '/api/points-clean-broadcaster', { method: 'POST', headers: { cookie: COOKIE } });
  assert.ok(await until(() => recibidos.some(x => x.type === 'points.remove' && x.event.user === 'nee')));
});

test('si el bot está reiniciando, el aviso se reintenta y llega', async () => {
  botDown = true; assert.equal((await aviso('m1')).status, 204);
  await wait(400); botDown = false;
  assert.ok(await until(() => delBot('m1').length === 1), 'se perdió el aviso');
  assert.ok(delBot('m1')[0].id);
});

test('Twitch repite un aviso: se atiende una vez', async () => {
  await aviso('m2'); await aviso('m2'); await wait(400);
  assert.equal(delBot('m2').length, 1);
});

test('avisos falsos o viejos se rechazan', async () => {
  assert.equal((await aviso('m3', { secret: 'otra' })).status, 403);
  assert.equal((await aviso('m4', { ts: new Date(Date.now() - 3600e3).toISOString() })).status, 403);
});

test('resumen: gratis abre el último, Pro el historial, y nadie ve el de otro canal', async () => {
  const fila = (id, channel, dia) => ({ id, channel, started_at: `2026-12-${dia}T20:00:00Z`, ended_at: `2026-12-${dia}T22:00:00Z`, data: { mins: 120 }, extra: { clips: [] } });
  db.stream_summaries = [fila(3, 'nee', 20), fila(2, 'nee', 18), fila(9, 'wolf', 19)];
  db.stream_summaries[0].extra = null; db.tips = [{ streamer: 'nee', status: 'completed', name: 'Zark', amount: 5, currency: 'USD' }];
  const abrir = (id) => get('/api/resumenes/' + id, COOKIE);
  let l = await (await get('/api/resumenes', COOKIE)).json();
  assert.deepEqual([l.streams.map(x => x.id), l.locked], [[3], 1]);
  assert.deepEqual((await (await abrir(3)).json()).extra.tips, { USD: 5 });
  assert.equal((await abrir(2)).status, 403); assert.equal((await abrir(9)).status, 404);
  assert.equal((await get('/api/resumenes/3')).status, 302, 'sin sesión no se ve');
  db.streamers[0].plan = 'pro'; await stop(); await start();
  l = await (await get('/api/resumenes', COOKIE)).json();
  assert.deepEqual(l.streams.map(x => x.id), [3, 2]); assert.equal((await abrir(2)).status, 200);
});

test('el icono de la pestaña sale también en las páginas del servidor', async () => {
  const r = await get('/favicon.ico'); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
  const p = await get('/no-existe'); assert.equal(p.status, 404); assert.ok(!(await p.text()).includes('MuffetBot'));
});

test('los overlays no consultan la base cada vez, pero ven los cambios al momento', async () => {
  const ver = () => get('/api/counters/state/nee?name=muertes').then(r => r.json()).then(d => d.value);
  db.streamers[0].counters = { muertes: 3 };
  await fetch(URL_ + '/api/internal/changed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'b', channel: 'nee', cols: ['counters'] }) });
  assert.equal(await ver(), 3);
  lecturas = 0; for (let i = 0; i < 10; i++) await ver();
  assert.equal(lecturas, 0);
  db.streamers[0].counters = { muertes: 4 }; // lo cambia el bot (!muertes) y avisa
  assert.equal((await fetch(URL_ + '/api/internal/changed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'mala', channel: 'nee' }) })).status, 403);
  assert.equal(await ver(), 3);
  await fetch(URL_ + '/api/internal/changed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'b', channel: 'nee', cols: ['counters'] }) });
  assert.equal(await ver(), 4);
});

test('si la base se cae en pleno directo, la escena no desaparece', async () => {
  const item = { id: 'a', type: 'alerts', src: '/overlay/alerts/nee', x: 0, y: 0, w: 400, h: 200, zoom: 100, vol: 100, on: true };
  const g = await fetch(URL_ + '/api/scenes', { method: 'POST', headers: { cookie: COOKIE, 'Content-Type': 'application/json' }, body: JSON.stringify({ scenes: [{ id: 's1', name: 'Juego', items: [item] }] }) });
  assert.equal(g.status, 200, await g.text());                       // al guardar en el dashboard se ve sin avisar a nadie
  const escena = () => get('/api/scene/nee');
  assert.equal((await (await escena()).json()).items.length, 1);
  caida = true;
  try {
    await fetch(URL_ + '/api/internal/changed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'b', channel: 'nee' }) });
    const r = await escena(); assert.equal(r.status, 200); assert.equal((await r.json()).items.length, 1);
    assert.equal((await get('/api/scene/otro_canal')).status, 503);  // sin nada en memoria: error, nunca "sin elementos"
  } finally { caida = false; }
});

test('cerrar sesión la borra de la base', async () => {
  await get('/logout', COOKIE);
  assert.equal((await get('/dashboard', COOKIE)).status, 302);
  assert.ok(!db.web_sessions.some(x => x.data.user));
});

test('sin la tabla web_sessions todo sigue funcionando en memoria', async () => {
  sinTabla = true; await stop(); await start();
  const c = (await get('/r/nee')).headers.get('set-cookie').split(';')[0];
  assert.ok((await get('/', c)).ok);
  assert.match(app.out, /se guardan en memoria/);
});
