const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const dir = path.join(__dirname, '..'), pack = require('../pack')(dir);

function pide(fn, params = {}, headers = {}) {
  const h = {}; let body, code = 200, next = false;
  const res = { set(o, v) { typeof o === 'string' ? h[o] = v : Object.assign(h, o); return res; }, status(c) { code = c; return res; }, end(b) { body = b; } };
  fn({ params, headers, get fresh() { return headers['if-none-match'] === h.ETag; } }, res, () => { next = true; });
  return { h, code, next, text: body && String(h['Content-Encoding'] === 'gzip' ? zlib.gunzipSync(body) : body) };
}
test('el dashboard separado contiene exactamente lo mismo que el archivo original', () => {
  const src = fs.readFileSync(path.join(dir, 'dashboard.html'), 'utf8'), page = pide(pack.dashboard, {}, { 'accept-encoding': 'gzip' }).text;
  const css = page.match(/href="\/assets\/(dashboard\.\w+\.css)"/)[1], js = page.match(/<script src="\/assets\/(dashboard\.\w+\.js)"/)[1];
  const C = pide(pack.asset, { file: css }), J = pide(pack.asset, { file: js });
  assert.match(J.h['Cache-Control'], /immutable/);
  const junto = page.replace(/<link rel="stylesheet" href="\/assets[^>]+>\n<link rel="preload"[^>]+>/, () => `<style>${C.text}</style>`).replace(/<script src="\/assets\/dashboard[^>]+>/, () => `<script>${J.text}`);
  assert.ok(junto === src);
});
test('huella vieja: manda la versión actual sin guardarla; nombre desconocido: 404', () => {
  const r = pide(pack.asset, { file: 'dashboard.000000000000.js' });
  assert.ok(r.text.length > 100000); assert.strictEqual(r.h['Cache-Control'], 'no-cache');
  assert.ok(pide(pack.asset, { file: '__proto__.000000000000.js' }).next);
  assert.ok(pide(pack.asset, { file: '../server.js' }).next);
});
test('repetir la visita responde 304', () => {
  const e = pide(pack.dashboard).h.ETag;
  assert.strictEqual(pide(pack.dashboard, {}, { 'if-none-match': e }).code, 304);
});
