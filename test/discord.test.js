// Sección Discord: el server solo se conecta con el permiso de Discord, y nadie elige canales de un server ajeno
const { test, before, after } = require('node:test'), assert = require('node:assert');
const http = require('node:http'), path = require('node:path'), crypto = require('node:crypto'), { fork } = require('node:child_process');
const PORT = 26000 + Math.floor(Math.random() * 1000), U = `http://127.0.0.1:${PORT}`, KEY = 'k', sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const cookie = (sid) => 'connect.sid=' + encodeURIComponent(`s:${sid}.` + crypto.createHmac('sha256', KEY).update(sid).digest('base64').replace(/=+$/, ''));
let app, sb, ext, tabla = true, dentro = true, codigo = null, tk = 'pruebas'; const UC = 'UC' + 'a'.repeat(22), db = { streamers: [], web_sessions: [], discord_guilds: [] }, pedidos = [];
const pide = (p, sid, metodo = 'GET', b) => fetch(U + p, { method: metodo, redirect: 'manual', headers: { ...(sid ? { cookie: cookie(sid) } : {}), 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
const server = (fn) => new Promise((ok) => { const s = http.createServer((q, r) => { let b = ''; q.on('data', (c) => b += c); q.on('end', () => fn(q, b, (c, o, html) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(html || JSON.stringify(o)); })); }); s.listen(0, '127.0.0.1', () => ok(s)); });
before(async () => {
  for (const [id, n] of [['1', 'nee'], ['2', 'wolf']]) {
    db.streamers.push({ id: +id, twitch_id: id, twitch_username: n, role: 'streamer', approved: true, plan: 'free', feature_flags: {} });
    const f = new Date(Date.now() + 36e5).toISOString(); db.web_sessions.push({ sid: sha(n), expires_at: f, data: { cookie: { expires: f, path: '/' }, user: { id, username: n, role: 'streamer', approved: true } } });
  }
  sb = await server((q, b, manda) => {
    const u = new URL(q.url, 'http://x'), t = u.pathname.split('/').pop(), T = db[t] || (db[t] = []);
    if (t === 'discord_guilds' && !tabla) return manda(404, {});
    if (t === 'discord_links' && !tabla) return manda(404, {});
    if (t === 'discord_links' && q.method === 'POST') { T.push(JSON.parse(b)); return manda(201, [JSON.parse(b)]); }
    const o = u.searchParams.get('or'); // or=(a.eq.1,b.eq.2)
    if (o) { const c = o.slice(1, -1).split(',').map((x) => x.split('.eq.')), sale = (x) => c.some(([k, v]) => String(x[k]) === v); db[t] = T.filter((x) => !sale(x)); return manda(200, T.filter(sale)); }
    const f = T.filter((x) => [...u.searchParams].every(([k, v]) => !v.startsWith('eq.') || String(x[k]) === v.slice(3)));
    if (q.method === 'POST') { const d = JSON.parse(b), k = t === 'web_sessions' ? 'sid' : 'twitch_id', v = T.find((x) => x[k] === d[k]); v ? Object.assign(v, d) : T.push(d); return manda(201, [v || d]); }
    if (q.method === 'PATCH') f.forEach((x) => Object.assign(x, JSON.parse(b)));
    if (q.method === 'DELETE') f.forEach((x) => T.splice(T.indexOf(x), 1));
    manda(200, f);
  });
  ext = await server((q, b, manda) => { // Discord y el bot de Discord
    pedidos.push([q.url, b, q.headers.authorization]);
    if (q.url.startsWith('/yt/')) { const h = new URL(q.url, 'http://x').searchParams.get('forHandle'), id = new URL(q.url, 'http://x').searchParams.get('id'); return h === '@cuota' ? manda(403, {}) : manda(200, { items: h === '@wolf' || id === UC ? [{ id: UC, snippet: { title: 'Wolf', customUrl: '@wolf' } }] : [] }); }
    if (q.url.startsWith('/web/')) return manda(200, null, `<link rel="canonical" href="https://www.youtube.com/channel/${UC}">`);
    if (q.url === '/api/oauth2/token') return b.includes('code=frenado') ? manda(429, {}) : manda(b.includes('code=bueno') ? 200 : 400, b.includes('code=bueno') ? { access_token: 'x', guild: { id: '55555', name: 'La Cueva' } } : {});
    if (JSON.parse(b).secret !== 'b') return manda(403, {});
    if (q.url === '/canjear') assert.deepEqual(Object.keys(JSON.parse(b)).sort(), ['code', 'redirect_uri', 'secret']); // la clave de Discord no viaja
    if (q.url === '/canjear' && /^yo/.test(JSON.parse(b).code)) return manda(200, JSON.parse(b).code === 'yomal' ? { status: 400, guild: null, usuario: null } : { status: 200, guild: null, usuario: { id: JSON.parse(b).code.slice(2), name: 'dc' + JSON.parse(b).code.slice(2) } });
    if (q.url === '/canjear') return manda(200, JSON.parse(b).code === 'frenado' ? { status: 200, guild: { id: '66666', name: 'Otro' } } : { status: 400, guild: null });
    if (codigo) return manda(409, { codigo });
    if (q.url === '/pana') { const l = JSON.parse(b).login; return l === 'nadie' ? manda(409, { codigo: 'sin-pana' }) : manda(200, { id: l === 'nee' ? '1' : 'p' + l, login: l, name: l.toUpperCase(), extra: 'x' }); }
    if (q.url === '/tiktok-clave') return manda(200, { clave: 'pub', estado: tk });
    manda(200, q.url === '/servidor' ? { tiktok: tk, dentro, nombre: 'La Cueva', canales: [{ id: 'c1', nombre: 'avisos', grupo: '', falta: [], menciona: true }], ocultos: 0, puede: { roles: true, canales: true }, roles: [{ id: 'r1', nombre: 'Avisos', mencionable: true }, { id: 'r2', nombre: 'Admin', fuerte: true }, { id: 'r3', nombre: 'Alto', alto: true }] } : { ok: true });
  });
  const X = `http://127.0.0.1:${ext.address().port}`;
  app = fork(path.join(__dirname, '..', 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, SESSION_SECRET: KEY, BOT_SECRET: 'b', BOT_URL: 'http://127.0.0.1:9', SUPABASE_URL: `http://127.0.0.1:${sb.address().port}`, SUPABASE_KEY: 'k', TWITCH_CLIENT_ID: 'id', BASE_URL: U, DISCORD_CLIENT_ID: 'cid', DISCORD_CLIENT_SECRET: 'sec', DISCORD_BOT_URL: X, DISCORD_API: X + '/api', YOUTUBE_API_KEY: 'y', YT_API: X + '/yt', YT_WEB: X + '/web' } });
  for (let i = 0; i < 100; i++) { if (await pide('/').then((r) => r.ok).catch(() => false)) break; await new Promise((r) => setTimeout(r, 80)); }
});
after(() => { app?.kill('SIGKILL'); sb.close(); ext.close(); });
const vuelta = async (sid, code = 'bueno', extra = '') => { const l = new URL((await pide('/auth/discord', sid)).headers.get('location')); return { l, r: await pide(`/discord/callback?code=${code}&state=${l.searchParams.get('state')}${extra}`, sid) }; };

test('sin sesión no se entra', async () => {
  for (const [p, m] of [['/api/discord'], ['/auth/discord'], ['/discord/callback'], ['/api/discord/probar', 'POST'], ['/api/discord', 'DELETE']]) assert.equal((await pide(p, null, m)).status, 302);
});
test('conectar: el server sale de Discord, no del link, y el código de vuelta sirve una vez', async () => {
  assert.equal((await pide('/discord/callback?code=bueno&state=discord.x', 'nee')).headers.get('location'), '/dashboard?discord=error');
  assert.equal((await vuelta('nee', 'malo')).r.headers.get('location'), '/dashboard?discord=error');
  assert.equal(db.discord_guilds.length, 0);
  const { l, r } = await vuelta('nee', 'bueno', '&guild_id=99999');
  assert.equal(l.host, 'discord.com'); assert.equal(l.searchParams.get('scope'), 'bot applications.commands'); assert.equal(l.searchParams.get('permissions'), '150528');
  assert.equal(r.headers.get('location'), '/dashboard?discord=ok');
  assert.equal(db.discord_guilds[0].guild_id, '55555'); assert.equal(db.discord_guilds[0].twitch_id, '1');
  assert.equal((await pide('/discord/callback?code=bueno&state=' + l.searchParams.get('state'), 'nee')).headers.get('location'), '/dashboard?discord=error');
});
test('guardar: solo canales y roles del server conectado', async () => {
  const g = (b, sid = 'nee') => pide('/api/discord', sid, 'POST', b);
  assert.equal((await g({ live_on: true, live_channel: 'ajeno' })).status, 400);
  assert.equal((await g({ live_channel: 'c1', live_role: 'ajeno' })).status, 400);
  assert.equal((await g({ live_on: true })).status, 409);
  assert.equal((await g({ live_channel: 'c1' }, 'wolf')).status, 400);
  assert.equal((await g({ live_on: true, live_channel: 'c1', live_role: 'r1', live_message: ' hola ', guild_id: '9', twitch_id: '2' })).status, 200);
  const f = db.discord_guilds[0]; assert.deepEqual([f.live_on, f.live_channel, f.live_role, f.live_message, f.guild_id, f.twitch_id], [true, 'c1', 'r1', 'hola', '55555', '1']);
  const d = await (await pide('/api/discord', 'nee')).json(); assert.equal(d.servidor.nombre, 'La Cueva'); assert.ok(!JSON.stringify(d).includes('secret'));
  assert.equal((await (await pide('/api/discord', 'wolf')).json()).conectado, false);
});
test('volver a conectar el mismo server no borra los ajustes; con otro, se eligen de nuevo', async () => {
  await vuelta('nee'); assert.equal(db.discord_guilds[0].live_channel, 'c1');
  db.discord_guilds[0].guild_id = '777'; await vuelta('nee');
  assert.deepEqual([db.discord_guilds[0].guild_id, db.discord_guilds[0].live_on, db.discord_guilds[0].live_channel], ['55555', false, null]);
});
test('si Discord frena a la página (429), el bot termina de conectar', async () => {
  assert.equal((await vuelta('wolf', 'frenado')).r.headers.get('location'), '/dashboard?discord=ok');
  assert.equal(db.discord_guilds.find((x) => x.twitch_id === '2').guild_id, '66666'); db.discord_guilds = db.discord_guilds.filter((x) => x.twitch_id !== '2');
});
test('prueba, bot fuera del server, tabla sin crear y desconectar', async () => {
  codigo = 'permisos'; const p = await pide('/api/discord/probar', 'nee', 'POST'); assert.equal(p.status, 409); assert.match((await p.json()).error, /permisos/); codigo = null;
  assert.equal((await pide('/api/discord/probar', 'nee', 'POST')).status, 429);
  dentro = false; assert.equal((await pide('/api/discord', 'nee', 'POST', { live_channel: 'c1' })).status, 409); dentro = true;
  tabla = false; assert.deepEqual(await (await pide('/api/discord', 'nee')).json(), { listo: false }); assert.equal((await vuelta('nee')).r.headers.get('location'), '/dashboard?discord=error'); tabla = true;
  assert.equal((await pide('/api/discord', 'nee', 'DELETE')).status, 200); assert.equal(db.discord_guilds.length, 0);
});

test('vincular: hacen falta las dos cuentas en el mismo navegador, y cada una va con una sola', async () => {
  const ir = async (sid, code, estado) => {
    const r = await pide('/vincular/discord', sid), q = new URL(r.headers.get('location'), U).searchParams;
    if (estado === undefined) { assert.equal(q.get('scope'), 'identify'); assert.equal(q.get('redirect_uri').endsWith('/discord/callback'), true); }
    return (await pide(`/discord/callback?code=${code}&state=${estado ?? q.get('state')}`, sid)).headers.get('location');
  };
  assert.equal((await pide('/vincular')).status, 200);
  assert.deepEqual(await (await pide('/api/vincular')).json(), { listo: true, twitch: null, discord: null });
  assert.equal((await pide('/vincular/discord')).headers.get('location'), '/vincular'); // sin Twitch no empieza
  assert.equal(await ir('nee', 'yo11111'), '/vincular?r=ok');
  assert.deepEqual(db.discord_links.map((x) => [x.twitch_user_id, x.discord_user_id, x.twitch_login]), [['1', '11111', 'nee']]);
  assert.equal((await (await pide('/api/vincular', 'nee')).json()).discord, 'dc11111');
  assert.equal(await ir('wolf', 'yo22222', 'vincular.inventado'), '/vincular?r=error'); // link que no empezó este navegador
  assert.equal(await ir('wolf', 'yomal'), '/vincular?r=error');
  assert.equal(db.discord_links.length, 1);
  assert.equal(await ir('wolf', 'yo11111'), '/vincular?r=ok'); // el mismo Discord pasa a wolf
  assert.deepEqual(db.discord_links.map((x) => x.twitch_user_id), ['2']);
  assert.equal((await pide('/api/vincular', null, 'DELETE')).status, 401);
  assert.equal((await pide('/api/vincular', 'nee', 'DELETE')).status, 200); assert.equal(db.discord_links.length, 1); // no borra lo de otro
  assert.equal((await pide('/api/vincular', 'wolf', 'DELETE')).status, 200); assert.equal(db.discord_links.length, 0);
  tabla = false; assert.deepEqual(await (await pide('/api/vincular', 'nee')).json(), { listo: false }); tabla = true;
  const l = new URL((await pide('/auth/viewer?next=/vincular&otra=1')).headers.get('location')); assert.equal(l.searchParams.get('force_verify'), 'true');
});

test('roles: solo los del server que el bot puede dar, y solo con el permiso de Twitch, que nunca sale de la página', async () => {
  await vuelta('nee'); const f = () => db.discord_guilds.find((x) => x.twitch_id === '1');
  const g = async (b) => (await pide('/api/discord/roles', 'nee', 'POST', b)).status;
  assert.equal(await g({ roles_on: true, vip_role: 'r1' }), 409); // falta Twitch
  f().twitch_refresh = 'LLAVE';
  assert.deepEqual([await g({ roles_on: true }), await g({ vip_role: 'ajeno' }), await g({ mod_role: 'r2' }), await g({ mod_role: 'r3' })], [400, 400, 400, 400]);
  assert.equal(await g({ roles_on: true, vip_role: 'r1', twitch_id: '2' }), 200); assert.deepEqual([f().roles_on, f().vip_role, f().mod_role], [true, 'r1', null]);
  assert.equal(pedidos.at(-1)[0], '/roles');
  const t = await (await pide('/api/discord', 'nee')).text(); assert.ok(!t.includes('LLAVE')); assert.equal(JSON.parse(t).config.twitch, true);
  for (const p of ['/api/discord/roles', '/api/discord/apartado']) assert.equal((await pide(p, null, 'POST', {})).status, 302);
  const n = new URL((await pide('/auth/discord?roles=1', 'nee')).headers.get('location')).searchParams;
  assert.deepEqual([n.get('permissions'), n.get('guild_id')], [String(150528 + 16 + 268435456), '55555']);
  const tw = new URL((await pide('/auth/twitch/discord-roles', 'nee')).headers.get('location')).searchParams; assert.equal(tw.get('scope'), 'channel:read:vips moderation:read');
  assert.equal((await pide('/auth/twitch/callback?error=access_denied', 'nee')).headers.get('location'), '/dashboard?discord=errortwitch');
});
test('apartado: guarda el mensaje y lo pide al bot; al desvincular o cambiar de cuenta se sueltan los roles', async () => {
  assert.equal((await pide('/api/discord/apartado', 'nee', 'POST', { link_text: ' hola ' })).status, 200); assert.equal(db.discord_guilds[0].link_text, 'hola');
  assert.deepEqual([pedidos.at(-1)[0], JSON.parse(pedidos.at(-1)[1]).twitch_id], ['/apartado', '1']);
  assert.equal((await pide('/api/discord/apartado', 'wolf', 'POST', {})).status, 400);
  codigo = 'permisos-canal'; assert.equal((await pide('/api/discord/apartado', 'nee', 'POST', {})).status, 409); codigo = null;
  const une = async (sid, c) => { const q = new URL((await pide('/vincular/discord', sid)).headers.get('location')).searchParams; pedidos.length = 0; await pide(`/discord/callback?code=yo${c}&state=${q.get('state')}`, sid); return pedidos.map(([r, b]) => r + (JSON.parse(b).discord_user_id || '')); };
  assert.deepEqual(await une('nee', '11111'), ['/canjear', '/roles11111']);
  assert.deepEqual(await une('nee', '11111'), ['/canjear', '/roles11111']); // la misma: no se le quita nada
  assert.deepEqual(await une('nee', '22222'), ['/canjear', '/soltar11111', '/roles22222']);
  pedidos.length = 0; await pide('/api/vincular', 'nee', 'DELETE'); assert.deepEqual([pedidos[0][0], JSON.parse(pedidos[0][1]).discord_user_id], ['/soltar', '22222']);
  db.discord_role_grants = [{ twitch_id: '1' }, { twitch_id: '2' }]; await pide('/api/discord', 'nee', 'DELETE'); assert.deepEqual(db.discord_role_grants, [{ twitch_id: '2' }]);
});

test('avisos y resumen: solo canales del server, y al encender se cuenta desde ahora', async () => {
  await vuelta('nee'); const f = () => db.discord_guilds.find((x) => x.twitch_id === '1'), B = { events_channel: 'c1', events: { tips: true, otra: true }, week_on: false, week_day: 0, week_hour: 20, week_tz: 'America/Bogota' };
  const g = async (b) => (await pide('/api/discord/eventos', 'nee', 'POST', { ...B, ...b })).status;
  assert.deepEqual([await g({ events_channel: 'ajeno' }), await g({ events_channel: '' }), await g({ week_on: true }), await g({ week_day: 9 }), await g({ week_hour: 24 })], [400, 409, 409, 400, 400]);
  assert.equal(await g({}), 200); assert.deepEqual(f().events, { tips: true, voice: false, goals: false, subathon: false }); assert.equal(f().week_tz, 'America/Bogota');
  f().events_from = 'antes'; await g({ week_on: true, week_channel: 'c1', week_tz: 'mala' }); assert.equal(f().events_from, 'antes'); assert.ok(f().week_from); assert.equal(f().week_tz, 'America/Santo_Domingo');
  f().week_from = 'antes'; await g({ week_on: true, week_channel: 'c1' }); assert.equal(f().week_from, 'antes'); await g({ week_on: true, week_channel: 'c1', week_hour: 9, events: { tips: true, goals: true } }); assert.notEqual(f().week_from, 'antes'); assert.notEqual(f().events_from, 'antes');
  await pide('/api/discord/probar', 'wolf', 'POST', { que: 'semana' }); assert.deepEqual([pedidos.at(-1)[0], JSON.parse(pedidos.at(-1)[1]).que, JSON.parse(pedidos.at(-1)[1]).twitch_id], ['/probar-evento', 'semana', '2']);
  assert.equal((await pide('/api/discord/eventos', null, 'POST', B)).status, 302);
});

test('videos de YouTube: el canal se comprueba, solo canales y roles del server, y los videos de antes no salen', async () => {
  await vuelta('nee'); const f = () => db.discord_guilds.find((x) => x.twitch_id === '1'), B = { yt_on: true, yt_url: 'https://www.youtube.com/@wolf/videos', yt_channel: 'c1', yt_role: 'r1', yt_message: ' hola ' };
  const g = async (b) => (await pide('/api/discord/videos', 'nee', 'POST', { ...B, ...b })).status;
  assert.deepEqual([await g({ yt_channel: 'ajeno' }), await g({ yt_role: 'ajeno' }), await g({ yt_channel: '' }), await g({ yt_url: '' })], [400, 400, 409, 400]);
  for (const x of ['https://malo.com/@wolf', 'https://www.youtube.com/watch?v=abc', 'youtube.com/@noexiste', 'youtube.com.malo.com/@wolf', '@%E0%A4%A']) assert.equal(await g({ yt_url: x }), 400, x);
  assert.equal(f().yt_on, undefined); assert.equal(await g({ twitch_id: '2' }), 200);
  assert.deepEqual([f().yt_on, f().yt_id, f().yt_name, f().yt_url, f().yt_channel, f().yt_role, f().yt_message], [true, UC, 'Wolf', 'https://www.youtube.com/@wolf', 'c1', 'r1', 'hola']); assert.ok(f().yt_from);
  f().yt_from = 'antes'; pedidos.length = 0; assert.equal(await g({ yt_url: f().yt_url }), 200); assert.equal(f().yt_from, 'antes'); assert.ok(!pedidos.some(([u]) => u.startsWith('/yt/'))); // el mismo canal no se vuelve a preguntar
  await g({ yt_on: false }); await g({}); assert.notEqual(f().yt_from, 'antes');
  assert.equal(await g({ yt_url: 'youtube.com/@cuota' }), 200); assert.deepEqual([f().yt_id, f().yt_url], [UC, 'https://www.youtube.com/@cuota']); // sin cuota, lo saca de la página del canal
  assert.equal(await g({ yt_on: false, yt_url: '' }), 200); assert.equal(f().yt_id, null);
  assert.ok(!(await (await pide('/api/discord', 'nee')).text()).includes('yt_from')); assert.equal((await pide('/api/discord/videos', null, 'POST', B)).status, 302);
  await g({}); f().guild_id = '777'; await vuelta('nee'); assert.deepEqual([f().yt_on, f().yt_channel, f().yt_id], [false, null, UC]);
});

test('TikTok: en pruebas solo lo ve el admin; el permiso lo termina el bot y nunca sale de la página', async () => {
  await vuelta('nee'); const f = () => db.discord_guilds.find((x) => x.twitch_id === '1'), ir = async (p, sid = 'nee') => (await pide(p, sid)).headers.get('location'), ve = async () => (await (await pide('/api/discord', 'nee')).json());
  assert.equal((await ve()).servidor.tiktok, false); assert.equal(await ir('/auth/tiktok'), '/dashboard?discord=errortiktok');
  tk = 'abierto'; assert.equal((await ve()).servidor.tiktok, true); assert.equal(await ir('/auth/tiktok', 'wolf'), '/dashboard?discord=errortiktok'); // sin server conectado
  const l = new URL(await ir('/auth/tiktok')); assert.equal(l.origin + l.pathname, 'https://www.tiktok.com/v2/auth/authorize/'); assert.deepEqual(['client_key', 'scope', 'redirect_uri'].map((k) => l.searchParams.get(k)), ['pub', 'user.info.basic,video.list', U + '/tiktok/callback']);
  assert.equal(await ir('/tiktok/callback?code=x&state=tiktok.falso'), '/dashboard?discord=errortiktok'); const st = l.searchParams.get('state');
  assert.equal(await ir('/tiktok/callback?code=x&state=' + st, 'wolf'), '/dashboard?discord=errortiktok'); // el código de otro no sirve
  assert.equal(await ir('/tiktok/callback?code=x&twitch_id=2&state=' + st), '/dashboard?discord=tiktok'); assert.deepEqual([pedidos.at(-1)[0], JSON.parse(pedidos.at(-1)[1]).twitch_id], ['/tiktok-conectar', '1']);
  assert.equal(await ir('/tiktok/callback?code=x&state=' + st), '/dashboard?discord=errortiktok');
  const g = async (b) => (await pide('/api/discord/tiktok', 'nee', 'POST', { tt_on: true, tt_channel: 'c1', ...b })).status;
  assert.equal(await g(), 400); Object.assign(f(), { tt_open_id: 'o1', tt_name: 'Oso', tt_access: 'LLAVE', tt_refresh: 'LLAVE' });
  assert.deepEqual([await g({ tt_channel: 'ajeno' }), await g({ tt_role: 'ajeno' }), await g({ tt_channel: '' }), await g({ tt_role: 'r1', tt_open_id: 'x' })], [400, 400, 409, 200]); assert.deepEqual([f().tt_on, f().tt_channel, f().tt_role, f().tt_open_id], [true, 'c1', 'r1', 'o1']); assert.ok(f().tt_from);
  f().tt_from = 'antes'; f().tt_error = 'tiktok'; await g(); assert.deepEqual([f().tt_from, f().tt_error], ['antes', 'tiktok']);
  const t = JSON.stringify(await ve()); assert.ok(!t.includes('tt_open_id') && !t.includes('tt_from') && !/select=[^&]*tt_(access|refresh)/.test(t)); assert.equal(JSON.parse(t).config.tiktok, true);
  assert.equal((await pide('/api/discord/tiktok', 'nee', 'DELETE')).status, 200); assert.equal(pedidos.at(-1)[0], '/tiktok-soltar');
  pedidos.length = 0; await pide('/api/discord', 'nee', 'DELETE'); assert.equal(pedidos[0][0], '/tiktok-soltar');
  for (const [p, m] of [['/auth/tiktok'], ['/tiktok/callback'], ['/api/discord/tiktok', 'POST'], ['/api/discord/tiktok', 'DELETE']]) assert.equal((await pide(p, null, m)).status, 302);
});
test('eliminar una cuenta desde Admin también le quita el permiso a TikTok, y si el bot falla se borra igual', async () => {
  db.streamers.push({ id: 70, twitch_id: '70', twitch_username: 'jefa', role: 'admin', approved: true, feature_flags: {} });
  const hasta = new Date(Date.now() + 36e5).toISOString(); db.web_sessions.push({ sid: sha('jefa'), expires_at: hasta, data: { cookie: { expires: hasta, path: '/' }, user: { id: '70', username: 'jefa', role: 'admin', approved: true } } });
  const borra = async (id, tt, falla) => {
    db.streamers.push({ id: +id, twitch_id: id, twitch_username: 'c' + id, role: 'streamer', approved: true, feature_flags: {} }); db.discord_guilds.push({ twitch_id: id, guild_id: '5', tt_open_id: tt });
    pedidos.length = 0; codigo = falla ? 'x' : null; const r = await pide('/api/admin/delete/' + id, 'jefa', 'POST', { confirm: 'c' + id }); codigo = null;
    assert.equal(r.status, 200); assert.ok(!db.discord_guilds.some((x) => x.twitch_id === id) && !db.streamers.some((x) => x.twitch_id === id));
    return pedidos.filter((p) => p[0] === '/tiktok-soltar').map((p) => JSON.parse(p[1]).twitch_id);
  };
  assert.deepEqual(await borra('71', 'tt'), ['71']); assert.deepEqual(await borra('72', null), []); assert.deepEqual(await borra('73', 'tt', true), ['73']);
});
test('amigos en directo: la lista, el canal y el rol son del que entró', async () => {
  if (!db.discord_guilds.some((x) => x.twitch_id === '1')) await vuelta('nee');
  const f = () => db.discord_guilds.find((x) => x.twitch_id === '1'), p = async (b, sid = 'nee') => { const r = await pide('/api/discord/pana', sid, 'POST', b); return [r.status, (await r.json()).pals?.length]; }, g = async (b) => (await pide('/api/discord/panas', 'nee', 'POST', { pals_channel: 'c1', ...b })).status;
  assert.equal(await g({ pals_on: true }), 409); // sin nadie en la lista
  assert.deepEqual(await p({ canal: 'https://www.twitch.tv/YoSoyZark?sr=a' }), [200, 1]); assert.deepEqual(f().pals, [{ id: 'pyosoyzark', login: 'yosoyzark', name: 'YOSOYZARK' }]);
  assert.deepEqual(await p({ canal: '@wolfito' }), [200, 2]);
  for (const canal of ['yosoyzark', 'nee', 'https://otra.com/zark', 'a b', '', 'twitch.tv/']) assert.equal((await p({ canal }))[0] >= 400, true, canal);
  assert.equal((await p({ canal: 'nadie' }))[0], 409); assert.equal(f().pals.length, 2);
  assert.equal(await g({ pals_channel: 'ajeno' }), 400); assert.equal(await g({ pals_role: 'ajeno' }), 400); assert.equal(await g({ pals_on: true, pals_channel: '' }), 409);
  f().pals_error = 'permisos'; assert.equal(await g({ pals_on: true, pals_role: 'r1', pals_message: ' hola ', pals: [], guild_id: '9' }), 200);
  assert.deepEqual([f().pals_on, f().pals_channel, f().pals_role, f().pals_message, f().pals_error, f().pals.length, f().guild_id], [true, 'c1', 'r1', 'hola', null, 2, '55555']);
  f().pals = [...Array(15).keys()].map((i) => ({ id: 'x' + i, login: 'x' + i })); assert.equal((await p({ canal: 'otromas' }))[0], 400);
  f().pals = [{ id: 'x1', login: 'x1' }]; f().guild_id = '777'; await vuelta('nee'); assert.deepEqual([f().pals_on, f().pals_channel, f().pals.length], [false, null, 1]); // otro server
  await g({ pals_on: true }); assert.deepEqual(await p({ quitar: 'x1' }), [200, 0]); assert.equal(f().pals_on, false);
  for (const r of ['/api/discord/panas', '/api/discord/pana']) assert.equal((await pide(r, null, 'POST')).status, 302);
});
