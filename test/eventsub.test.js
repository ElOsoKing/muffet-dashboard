// Renovación de los avisos de Twitch: de la clave vieja a la nueva sin perder ninguno y sin aceptar falsos.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http'), path = require('node:path'), crypto = require('node:crypto');
const { fork } = require('node:child_process');
const PORT = 21000 + Math.floor(Math.random() * 1000), U = `http://127.0.0.1:${PORT}`, OLD = 'muffetbot-secret-2026';
const NEW = crypto.createHmac('sha256', 'sesion').update('eventsub').digest('hex'), CB = '/webhook/twitch/' + crypto.createHash('sha256').update('huella:' + NEW).digest('hex').slice(0, 12);
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await wait(40); } return false; }
const sub = (id, type, who, status = 'enabled', cb = '/webhook/twitch') => ({ id, type, version: '1', status, condition: { broadcaster_user_id: who }, transport: { method: 'webhook', callback: U + cb } });
let subs = [sub('v1', 'channel.follow', '1'), sub('v2', 'canje', '1'), sub('v3', 'channel.follow', '2'), sub('v4', 'channel.follow', '3', 'authorization_revoked'), { ...sub('otra', 'x', '9'), transport: { callback: 'https://otra.app/hook' } }];
let activar = false, app, srv, minVivos = 99; const bot = [], secretos = [];
const vivos = (t, who) => subs.filter(s => s.type === t && s.condition.broadcaster_user_id === who && s.status === 'enabled').length;
function manda(ruta, secret, subId, event, id = crypto.randomUUID()) {
  const body = JSON.stringify({ subscription: { id: subId, type: 'canje' }, event }), ts = new Date().toISOString();
  return fetch(U + ruta, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'twitch-eventsub-message-id': id, 'twitch-eventsub-message-timestamp': ts, 'twitch-eventsub-message-type': 'notification', 'twitch-eventsub-message-signature': 'sha256=' + crypto.createHmac('sha256', secret).update(id + ts + body).digest('hex') } }).then(r => r.status);
}
before(async () => {
  srv = http.createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
    const u = new URL(q.url, 'http://x'), send = (c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(o ? JSON.stringify(o) : ''); };
    if (u.pathname.endsWith('/token')) return send(200, { access_token: 't' });
    if (u.pathname === '/event') { bot.push(JSON.parse(b)); return send(200, {}); }
    if (!u.pathname.endsWith('/subscriptions')) return send(200, []);
    if (q.method === 'GET') { if (activar) subs.forEach(s => { if (s.status.includes('pending')) s.status = 'enabled'; }); return send(200, { data: subs, pagination: {} }); }
    if (q.method === 'DELETE') { subs = subs.filter(s => s.id !== u.searchParams.get('id')); minVivos = Math.min(minVivos, vivos('channel.follow', '1'), vivos('canje', '1')); return send(204); }
    const d = JSON.parse(b); secretos.push(d.transport.secret);
    if (d.condition.broadcaster_user_id === '2') return send(403, { message: 'sin permiso' });
    subs.push({ ...d, id: 'n' + subs.length + Math.random(), status: 'webhook_callback_verification_pending', transport: { method: 'webhook', callback: d.transport.callback } }); send(202, {});
  }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const T = `http://127.0.0.1:${srv.address().port}`;
  app = fork(path.join(__dirname, '..', 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, BASE_URL: U, SESSION_SECRET: 'sesion', BOT_SECRET: 'b', BOT_URL: T, SUPABASE_URL: T, SUPABASE_KEY: 'k', TWITCH_CLIENT_ID: 'c', TWITCH_ID_BASE: T, TWITCH_API_BASE: T, EVENTSUB_RENEW_TEST: '1' } });
  app.out = ''; app.stdout.on('data', d => app.out += d); app.stderr.on('data', d => app.out += d);
  assert.ok(await until(() => fetch(U + '/').then(r => r.ok).catch(() => false)), app.out);
});
after(() => { app?.kill('SIGKILL'); srv.close(); });

test('la clave vieja ya no sirve para inventar avisos, pero los permisos viejos siguen llegando', async () => {
  assert.ok(await until(() => subs.some(s => s.transport.callback === U + CB)), app.out);
  assert.equal(await manda('/webhook/twitch', OLD, 'inventado', { id: 'f1' }), 403);
  assert.equal(await manda('/webhook/twitch', NEW, 'v2', { id: 'f1' }), 403);
  assert.equal(await manda(CB, OLD, 'v2', { id: 'f1' }), 403);
  assert.equal(await manda('/webhook/twitch', OLD, 'v2', { id: 'c1', broadcaster_user_id: '1' }), 204);
  assert.equal(await manda(CB, NEW, 'nuevo', { id: 'c1', broadcaster_user_id: '1' }), 204);
  assert.ok(await until(() => bot.length)); await wait(200);
  assert.equal(bot.filter(x => x.event?.id === 'c1').length, 1, 'el mismo canje contó dos veces');
});
test('el viejo se borra solo cuando el nuevo está activo; el que Twitch no deja renovar se conserva', async () => {
  assert.ok(subs.some(s => s.id === 'v1') && subs.some(s => s.id === 'v2'), 'borró antes de tiempo');
  activar = true;
  assert.ok(await until(() => !subs.some(s => ['v1', 'v2'].includes(s.id))), app.out);
  assert.ok(minVivos >= 1, 'un canal se quedó sin avisos'); assert.ok(secretos.every(s => s === NEW));
  assert.ok(subs.some(s => s.id === 'v3')); assert.ok(!subs.some(s => s.id === 'v4')); assert.ok(subs.some(s => s.id === 'otra'), 'tocó algo de otra app');
  assert.equal(await manda('/webhook/twitch', OLD, 'v2', { id: 'c2' }), 403);
  assert.equal(await manda('/webhook/twitch', OLD, 'v3', { id: 'c3' }), 204);
  assert.equal(await manda(CB, NEW, 'x', { id: 'c4' }), 204);
});
