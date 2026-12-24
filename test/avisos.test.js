const { test } = require('node:test');
const assert = require('node:assert');
const crear = require('../avisos');

function nuevo() { let t = 1e12; const out = []; const a = crear({ app: 'x', send: async (e) => { out.push(e); return true; }, now: () => t }); return { a, out, pasa: (ms) => { t += ms; } }; }

test('un fallo suelto de la base no avisa; si sigue, avisa una vez y luego dice que se arregló', () => {
  const { a, out, pasa } = nuevo();
  a.base(500); a.base(200); assert.strictEqual(out.length, 0);
  for (let i = 0; i < 30; i++) { a.base(500); pasa(5000); }
  assert.strictEqual(out.length, 1); assert.match(out[0].title, /Supabase no responde/);
  a.base(200); a.base(200);
  assert.strictEqual(out.length, 2); assert.match(out[1].title, /Arreglado/);
});
test('no manda claves ni llena el canal', () => {
  const { a, out } = nuevo();
  a.fallo('a', 'x', 'https://a.co/r?apikey=abc oauth:zzz token=qwe correo a@b.com ' + 'k'.repeat(40));
  for (const s of ['abc', 'zzz', 'qwe', 'a@b.com', 'kkkk']) assert.ok(!out[0].description.includes(s), s);
  for (let i = 0; i < 100; i++) a.fallo('e' + i, 'x', 'y');
  assert.strictEqual(out.length, 12);
});
test('sin webhook no hace nada', () => { const a = crear({ app: 'x' }); a.fallo('a', 'b'); assert.strictEqual(a.on, false); });
