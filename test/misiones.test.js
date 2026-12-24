const { test } = require('node:test');
const assert = require('node:assert');
const base = require('../misiones-base');

test('lo que manda el dashboard se limpia antes de guardarlo', () => {
  const c = base.cleanConfig({ on: 'si', per_day: 99, list: [{ id: 'a', type: 'msg', goal: -5, reward: 1e12, title: '<b>hola</b>\n' + 'x'.repeat(200) }, { id: 'a', type: 'streak', goal: 1, reward: 'x' }, { type: 'constructor' }, null, ...Array(30).fill({ type: 'msg' })] });
  assert.equal(c.on, false); assert.equal(c.per_day, 6); assert.equal(c.list.length, base.MAX_LIST);
  assert.equal(c.list[0].goal, 1); assert.equal(c.list[0].reward, 100000); assert.ok(!/[<>\n]/.test(c.list[0].title) && c.list[0].title.length <= 60);
  assert.equal(c.list[1].goal, 2); assert.equal(new Set(c.list.map(m => m.id)).size, c.list.length);
});
test('los textos de las misiones y los logros tienen su traducción al inglés', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../i18n.js'), 'utf8');
  for (const t of [...Object.values(base.TYPES).flatMap(x => [x.name, x.label]), ...base.ACHIEVEMENTS.map(a => a.name), ...Object.values(base.ACH_DESC)]) assert.ok(src.includes(JSON.stringify(t) + ':'), t);
});
