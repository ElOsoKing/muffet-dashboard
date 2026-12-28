const { test, before, after } = require('node:test');
const assert = require('node:assert'), http = require('node:http'), path = require('node:path');
const { fork } = require('node:child_process');
const crear = require('../proteccion');
const pide = (p, ruta, ip = '1.1.1.1', o = {}) => { const h = {}; let r = { paso: false };
  const res = { set(a, b) { typeof a === 'string' ? h[a] = b : Object.assign(h, a); return res; }, status(c) { r.code = c; return res; }, json(b) { r.body = b; }, type() { return res; }, send(b) { r.body = b; } };
  p.limite({ path: ruta, method: 'GET', headers: ip ? { 'cf-connecting-ip': ip } : {}, ...o }, res, () => { r.paso = true; }); return { ...r, h }; };

test('una casa con muchos overlays y paneles abiertos todo el directo nunca se frena', () => {
  let t = 0; const p = crear({ prod: true, now: () => t });
  for (let i = 0; i < 40; i++) for (const r of ['/overlay/ultimos/nee', '/api/brand/nee', '/api/recent/nee', '/api/scene/nee', '/overlay/escena/nee', '/logo.png', '/brand.js']) assert.ok(pide(p, r).paso, 'al abrir OBS'); // 40 fuentes a la vez
  const cada = [...Array(8).fill([2, '/api/scene/nee']), ...Array(6).fill([3, '/api/counters/state/nee']), [3, '/api/youtube/queue'], [5, '/api/youtube/status'], ...Array(6).fill([5, '/api/recent/nee']), ...Array(3).fill([8, '/api/goal/state/nee']),
    ...Array(3).fill([4, '/api/actividad/nee']), ...Array(2).fill([8, '/api/panel/live']), [3, '/api/raffle/status'], [4, '/api/youtube/queue'], ...Array(3).fill([2, '/api/dock/nee/state']), [60, '/api/shoutout-clips/x']];
  for (let s = 1; s <= 6 * 3600; s++) { t = s * 1000; for (const [n, r] of cada) if (s % n === 0) assert.ok(pide(p, r).paso, `${r} al segundo ${s}`); }
});
test('quien abusa se frena, los demás no, y se recupera solo', () => {
  let t = 0, avisos = 0; const p = crear({ prod: true, now: () => t, onFreno: () => avisos++ });
  let n = 0; while (pide(p, '/api/recent/x' + n, '6.6.6.6').paso) n++;
  assert.equal(n, 900); assert.equal(avisos, 1);
  const r = pide(p, '/api/recent/x', '6.6.6.6'); assert.equal(r.code, 429); assert.ok(+r.h['Retry-After'] > 0); assert.match(r.body.error, /muy rápido/);
  assert.ok(pide(p, '/api/recent/x', '7.7.7.7').paso);
  const o = pide(p, '/overlay/escena/nee', '6.6.6.6'); assert.equal(o.code, 429); assert.ok(/refresh/.test(o.body) && !/rápido/.test(o.body), 'un overlay no puede mostrar un texto en el directo');
  assert.match(pide(p, '/guia', '6.6.6.6').body, /muy rápido/);
  for (const l of ['/webhook/twitch', '/webhook/twitch/abc', '/webhooks/lemonsqueezy', '/api/internal/alert']) assert.ok(pide(p, l, '6.6.6.6').paso, l);
  t = 2000; assert.ok(pide(p, '/api/recent/x', '6.6.6.6').paso);
  t = 3600e3; p._limpia(); assert.equal(p._saldos.size, 0, 'la memoria no crece');
});
test('lo que cuesta caro tiene un límite más bajo', () => {
  const p = crear({ prod: true, now: () => 0 }); let n = 0;
  while (pide(p, '/api/clips/x' + n).paso) n++; assert.equal(n, 120);
  assert.ok(!pide(p, '/auth/twitch').paso); assert.ok(pide(p, '/dashboard').paso);
});
test('sabe quién es cada uno: Cloudflare en producción, casas con IPv6, y sin dirección no frena a nadie', () => {
  const q = (h, prod = true, ip) => crear.quien({ headers: h, ip }, prod);
  assert.equal(q({ 'x-forwarded-for': '9.9.9.9' }, true, '172.68.1.1'), null);
  assert.equal(q({ 'cf-connecting-ip': '2001:0db8:1:2:aaaa::1' }), q({ 'cf-connecting-ip': '2001:db8:1:2:bbbb:1:2:3' }));
  assert.notEqual(q({ 'cf-connecting-ip': '2001:db8:1:2::1' }), q({ 'cf-connecting-ip': '2001:db8:1:3::1' }));
  assert.equal(q({ 'cf-connecting-ip': '1.2.3.4' }, false, '::ffff:5.5.5.5'), '5.5.5.5');
  const p = crear({ prod: true, now: () => 0 }); for (let i = 0; i < 2000; i++) assert.ok(pide(p, '/api/recent/x', null).paso);
});

let app, sb, U;
before(async () => {
  sb = http.createServer((q, r) => { r.setHeader('Content-Type', 'application/json'); r.end('[]'); }); await new Promise(r => sb.listen(0, '127.0.0.1', r));
  const PORT = 22000 + Math.floor(Math.random() * 1000); U = `http://127.0.0.1:${PORT}`;
  app = fork(path.join(__dirname, '..', 'server.js'), [], { silent: true, env: { PATH: process.env.PATH, PORT, SESSION_SECRET: 'k', BOT_SECRET: 'b', BOT_URL: 'http://127.0.0.1:9', SUPABASE_URL: `http://127.0.0.1:${sb.address().port}`, SUPABASE_KEY: 'k' } });
  for (let i = 0; i < 100; i++) { if (await fetch(U + '/').then(r => r.ok).catch(() => false)) break; await new Promise(r => setTimeout(r, 80)); }
});
after(() => { app?.kill('SIGKILL'); sb.close(); });
test('las páginas llevan sus cabeceras, y los overlays se pueden seguir poniendo en otras herramientas', async () => {
  const h = async (p) => (await fetch(U + p)).headers;
  for (const p of ['/', '/guia', '/panel/chat', '/tip/nee', '/i18n.js', '/logo.png']) { const x = await h(p); assert.equal(x.get('x-frame-options'), 'SAMEORIGIN', p); assert.equal(x.get('x-content-type-options'), 'nosniff'); assert.equal(x.get('x-powered-by'), null); }
  const o = await h('/overlay/escena/nee'); assert.equal(o.get('x-frame-options'), null); assert.equal(o.get('content-security-policy'), null); assert.equal(o.get('x-content-type-options'), 'nosniff');
});
test('conexiones de alertas: hay un tope por persona y al cerrarlas se libera', async () => {
  const abre = () => { const c = new AbortController(); return fetch(U + '/api/media-alerts/events/nee', { signal: c.signal }).then(r => ({ s: r.status, c, r })); }; // se guarda r: si no, Node puede cerrar la conexión solo al limpiar memoria
  const l = await Promise.all(Array.from({ length: 100 }, abre)); assert.ok(l.every(x => x.s === 200));
  assert.equal((await abre()).s, 429);
  l.forEach(x => x.c.abort()); await new Promise(r => setTimeout(r, 400));
  const otra = await abre(); assert.equal(otra.s, 200); otra.c.abort();
});
