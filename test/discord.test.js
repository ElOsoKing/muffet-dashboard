// Sección Discord: el server solo se conecta con el permiso de Discord, y nadie elige canales de un server ajeno
const { test, before, after } = require('node:test'), assert = require('node:assert');
const http = require('node:http'), path = require('node:path'), crypto = require('node:crypto'), { fork } = require('node:child_process');
const PORT = 26000 + Math.floor(Math.random() * 1000), U = `http://127.0.0.1:${PORT}`, KEY = 'k', sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const cookie = (sid) => 'connect.sid=' + encodeURIComponent(`s:${sid}.` + crypto.createHmac('sha256', KEY).update(sid).digest('base64').replace(/=+$/, ''));
let app, sb, ext, tabla = true, dentro = true, codigo = null; const db = { streamers: [], web_sessions: [], discord_guilds: [] }, pedidos = [];
const pide = (p, sid, metodo = 'GET', b) => fetch(U + p, { method: metodo, redirect: 'manual', headers: { ...(sid ? { cookie: cookie(sid) } : {}), 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
const server = (fn) => new Promise((ok) => { const s = http.createServer((q, r) => { let b = ''; q.on('data', (c) => b += c); q.on('end', () => fn(q, b, (c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); })); }); s.listen(0, '127.0.0.1', () => ok(s)); });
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
    if (o) { const c = o.slice(1, -1).split(',').map((x) => x.split('.eq.')); db[t] = T.filter((x) => !c.some(([k, v]) => String(x[k]) === v)); return manda(200, []); }
    const f = T.filter((x) => [...u.searchParams].every(([k, v]) => !v.startsWith('eq.') || String(x[k]) === v.slice(3)));
    if (q.method === 'POST') { const d = JSON.parse(b), k = t === 'web_sessions' ? 'sid' : 'twitch_id', v = T.find((x) => x[k] === d[k]); v ? Object.assign(v, d) : T.push(d); return manda(201, [v || d]); }
    if (q.method === 'PATCH') f.forEach((x) => Object.assign(x, JSON.parse(b)));
    if (q.method === 'DELETE') f.forEach((x) => T.splice(T.indexOf(x), 1));
    manda(200, f);
  });
  ext = await server((q, b, manda) => { // Discord y el bot de Discord
    pedidos.push([q.url, b, q.headers.authorization]);
    if (q.url === '/api/oauth2/token') return b.includes('code=frenado') ? manda(429, {}) : manda(b.includes('code=bueno') ? 200 : 400, b.includes('code=bueno') ? { access_token: 'x', guild: { id: '55555', name: 'La Cueva' } } : {});
    if (JSON.parse(b).secret !== 'b') return manda(403, {});
    if (q.url === '/canjear') assert.deepEqual(Object.keys(JSON.parse(b)).sort(), ['code', 'redirect_uri', 'secret']); // la clave de Discord no viaja
    if (q.url === '/canjear' && /^yo/.test(JSON.parse(b).code)) return manda(200, JSON.parse(b).code === 'yomal' ? { status: 400, guild: null, usuario: null } : { status: 200, guild: null, usuario: { id: JSON.parse(b).code.slice(2), name: 'dc' + JSON.parse(b).code.slice(2) } });
    if (q.url === '/canjear') return manda(200, JSON.parse(b).code === 'frenado' ? { status: 200, guild: { id: '66666', name: 'Otro' } } : { status: 400, guild: null });
    if (codigo) return manda(409, { codigo });
    manda(200, q.url === '/servidor' ? { dentro, nombre: 'La Cueva', canales: [{ id: 'c1', nombre: 'avisos', grupo: '', falta: [], menciona: true }], ocultos: 0, roles: [{ id: 'r1', nombre: 'Avisos', mencionable: true }] } : { ok: true });
  });
  const X = `http://127.0.0.1:${ext.address().port}`;
  app = fork(path.join(__dirname, '..', 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, SESSION_SECRET: KEY, BOT_SECRET: 'b', BOT_URL: 'http://127.0.0.1:9', SUPABASE_URL: `http://127.0.0.1:${sb.address().port}`, SUPABASE_KEY: 'k', TWITCH_CLIENT_ID: 'id', BASE_URL: U, DISCORD_CLIENT_ID: 'cid', DISCORD_CLIENT_SECRET: 'sec', DISCORD_BOT_URL: X, DISCORD_API: X + '/api' } });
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
