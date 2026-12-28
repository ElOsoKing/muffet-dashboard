// Intenta contra una copia de mentira los trucos que ya se taparon, para que no vuelvan a abrirse.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http'), path = require('node:path'), fs = require('node:fs'), crypto = require('node:crypto');
const { fork } = require('node:child_process');
const DIR = path.join(__dirname, '..'), PORT = 23000 + Math.floor(Math.random() * 1000), U = `http://127.0.0.1:${PORT}`, KEY = 'k';
const cookie = (sid) => 'connect.sid=' + encodeURIComponent(`s:${sid}.` + crypto.createHmac('sha256', KEY).update(sid).digest('base64').replace(/=+$/, ''));
const row = (id, name, role) => ({ id, twitch_id: String(id), twitch_username: name, role, approved: role !== 'blocked', plan: 'pro', feature_flags: {}, commands: {}, access_token: 'SECRETO' });
let db, visto = [], sb, app, caida = false;
const get = (p, sid, o = {}) => fetch(U + p, { redirect: 'manual', ...o, headers: { ...(sid ? { cookie: cookie(sid) } : {}), ...o.headers } });
before(async () => {
  db = { streamers: [row(1, 'nee', 'admin'), row(2, 'wolf', 'streamer')], web_sessions: [] };
  for (const [sid, id, username, role] of [['admin', '1', 'nee', 'admin'], ['wolf', '2', 'wolf', 'streamer']]) db.web_sessions.push({ sid: crypto.createHash('sha256').update(sid).digest('hex'), expires_at: new Date(Date.now() + 3600e3).toISOString(),
    data: { cookie: { expires: new Date(Date.now() + 3600e3).toISOString(), path: '/' }, user: { id, username, role, approved: true } } });
  sb = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
    const u = new URL(q.url, 'http://x'), t = u.pathname.split('/').pop(); visto.push(decodeURIComponent(q.url));
    const send = (c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
    if (caida && t === 'streamers') return send(503, {});
    const T = db[t] || (db[t] = []), rows = T.filter(x => [...u.searchParams].every(([k, v]) => !v.startsWith('eq.') || String(x[k]) === v.slice(3)));
    if (q.method === 'POST') { const d = JSON.parse(b || '{}'), old = d.sid && T.find(x => x.sid === d.sid); old ? Object.assign(old, d) : T.push(d); return send(201, [d]); }
    if (q.method === 'PATCH') { rows.forEach(x => Object.assign(x, JSON.parse(b))); return send(200, rows); }
    send(200, rows);
  }); });
  await new Promise(r => sb.listen(0, '127.0.0.1', r));
  app = fork(path.join(DIR, 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, SESSION_SECRET: KEY, BOT_SECRET: 'b', BOT_URL: 'http://127.0.0.1:9', SUPABASE_URL: `http://127.0.0.1:${sb.address().port}`, SUPABASE_KEY: 'k', TWITCH_CLIENT_ID: 'id' } });
  for (let i = 0; i < 100; i++) { if (await get('/').then(r => r.ok).catch(() => false)) break; await new Promise(r => setTimeout(r, 80)); }
});
after(() => { app?.kill('SIGKILL'); sb.close(); });

test('un nombre de canal no puede meter nada en la consulta a la base', async () => {
  const malo = encodeURIComponent('nee&select=public_name:access_token');
  for (const p of ['/canal/', '/api/canal/', '/api/clips/', '/overlay/sorteo/', '/api/raffle/overlay/', '/api/shoutout/', '/api/shoutout-config-public/', '/api/shoutout-clips/', '/api/recent/', '/api/scene/', '/api/misiones/ver/', '/api/voz/']) {
    visto = []; const r = await get(p + malo + (p === '/api/voz/' ? '/info' : '')), t = await r.text();
    assert.ok(r.status >= 400, `${p} contestó ${r.status}`); assert.ok(!t.includes('SECRETO')); assert.ok(!visto.some(x => x.includes('access_token') && x.includes('public_name:')), p);
  }
  visto = []; await get('/api/shoutout-clips/nee?channel=' + malo); assert.ok(!visto.some(x => /[?&]select=public_name:/.test(x) && !x.includes('eq.nee&select')), visto.join('\n'));
  assert.equal((await get('/api/canal/Nee')).status, 200);
});
test('en el código, ninguna consulta usa un nombre sin codificar', () => {
  const s = fs.readFileSync(path.join(DIR, 'server.js'), 'utf8');
  assert.deepEqual(s.match(/twitch_username=eq\.\$\{(username|target|configChannel|channel|login)\}/g), null);
});
test('bloquear a alguien corta su sesión al momento, y si la base se cae nadie se queda fuera', async () => {
  assert.equal((await get('/api/streamer', 'wolf')).status, 200);
  caida = true; assert.equal((await get('/dashboard', 'wolf')).status, 200); caida = false;
  assert.equal((await get('/api/admin/streamers', 'wolf')).status, 302);
  const r = await get('/api/admin/role/2', 'admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"role":"blocked"}' });
  assert.equal(r.status, 200);
  assert.equal((await get('/api/streamer', 'wolf')).status, 403);
  assert.equal((await get('/dashboard', 'wolf')).headers.get('location'), '/pending');
});
test('el inicio de sesión solo sirve en el navegador que lo empezó', async () => {
  const r = await get('/auth/twitch'), state = new URL(r.headers.get('location')).searchParams.get('state');
  assert.match(state, /^login\.[a-f0-9]{32}$/);
  assert.equal((await get('/auth/twitch/callback?code=x')).headers.get('location'), '/?error=auth');
  assert.equal((await get('/auth/twitch/callback?code=x&state=' + state)).headers.get('location'), '/?error=auth');
  assert.match((await get('/auth/spotify/callback?code=x', 'admin')).headers.get('location'), /spotify=error/);
});
test('las claves del panel de admin: solo el admin, y nunca los valores', async () => {
  assert.equal((await get('/api/admin/claves')).status, 302);
  assert.deepEqual(await (await get('/api/admin/claves', 'admin')).json(), { missing: [], eventsub: { old: null, failed: 0 }, bot: 'sin-respuesta', limites: true, frenos: 0 });
});
test('meter y sacar el bot del chat: se guarda sin tocar lo demás', async () => {
  db.streamers[0].feature_flags = { act_key: 'x', bot_off: true }; db.streamers[0].system_commands = { muffet: false, slots: false };
  const manda = (b) => get('/api/bot/chat', 'admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await (await get('/api/bot/chat', 'admin')).json()).on, false);
  assert.equal((await manda({ on: 'si' })).status, 400);
  assert.equal((await manda({ on: true, hi: true })).status, 200);
  const f = db.streamers[0].feature_flags;
  assert.equal(f.bot_off, false); assert.equal(f.act_key, 'x'); assert.equal(f.bot_hi, true); assert.ok(Date.now() - Date.parse(f.bot_on_at) < 5000);
  assert.deepEqual(db.streamers[0].system_commands, { muffet: true, slots: false });
  assert.equal((await manda({ on: false })).status, 200); assert.equal(db.streamers[0].feature_flags.bot_off, true);
  assert.equal((await fetch(U + '/api/bot/chat', { redirect: 'manual' })).status, 302);
});
test('los días de Pro del invitado empiezan al meter el bot, una sola vez', async () => {
  const yo = db.streamers[0], manda = (on) => get('/api/bot/chat', 'admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) }).then(r => r.json());
  const pon = (o) => Object.assign(yo, { plan: 'free', plan_expires_at: null, lemon_subscription_id: null, feature_flags: { bot_off: true, referred_by: 'wolf', ref_gift: { days: 14 } } }, o);
  const dias = () => Math.round((Date.parse(yo.plan_expires_at) - Date.now()) / 864e5);
  pon();
  const u = await (await get('/api/plan/usage', 'admin')).json(); assert.equal(u.plan, 'free'); assert.equal(u.trial.gift_days, 14); assert.equal(u.trial.eligible, false);
  assert.equal((await get('/api/trial/start', 'admin', { method: 'POST' })).status, 400); assert.equal(yo.plan, 'free');
  assert.equal((await manda(true)).gift, true);
  assert.equal(yo.plan, 'pro'); assert.equal(dias(), 14); assert.equal(yo.feature_flags.ref_gift, undefined); assert.equal(yo.feature_flags.trial.ends_at, yo.plan_expires_at); assert.equal(yo.feature_flags.referred_by, 'wolf');
  const fin = yo.plan_expires_at; await manda(false); assert.equal((await manda(true)).gift, false); assert.equal(yo.plan_expires_at, fin);
  pon({ plan: 'pro', plan_expires_at: new Date(Date.now() + 5 * 864e5).toISOString() }); await manda(true); assert.equal(dias(), 19); // los suma a lo que ya tenía
  for (const o of [{ plan: 'pro' }, { plan: 'pro', plan_expires_at: fin, lemon_subscription_id: 'x' }]) { pon(o); assert.equal((await manda(true)).gift, false); assert.equal(yo.feature_flags.ref_gift.days, 14); assert.equal(yo.plan_expires_at, o.plan_expires_at || null); }
  pon({ feature_flags: { bot_off: true } }); assert.equal((await manda(true)).gift, false); assert.equal(yo.plan, 'free'); // sin invitación no hay regalo
});
test('clips automáticos: se guardan limpios y sin tocar lo demás', async () => {
  const yo = db.streamers[0]; Object.assign(yo, { plan: 'free', plan_expires_at: null, feature_flags: { act_key: 'x', bot_off: false } });
  const a = await (await get('/api/clips-auto', 'admin')).json(); assert.equal(a.config.on, false); assert.equal(a.pro, false); assert.equal(a.free, 1);
  const r = await (await get('/api/clips-auto', 'admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config: { on: true, level: '<b>', max: 9999, bot_off: true } }) })).json();
  assert.deepEqual([r.config.on, r.config.level, r.config.max, r.config.bot_off], [true, 'normal', 20, undefined]);
  assert.deepEqual(yo.feature_flags, { act_key: 'x', bot_off: false, clips: r.config });
  assert.equal((await fetch(U + '/api/clips-auto', { redirect: 'manual' })).status, 302);
});
