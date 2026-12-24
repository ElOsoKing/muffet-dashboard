// ══════════════════════════════════════════
//  PÁGINAS LIGERAS. Al arrancar, el servidor separa las páginas pesadas en partes y las comprime:
//   - dashboard.html (un solo archivo, se sigue editando igual) → la página, su programa y sus estilos.
//   - i18n.js → la parte que usan todos y el diccionario de inglés, que solo se baja en inglés.
//  El nombre de cada parte lleva la huella de su contenido: el navegador la guarda para siempre y solo baja lo que cambió.
// ══════════════════════════════════════════
const zlib = require('zlib'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const JS = 'text/javascript; charset=utf-8', CSS = 'text/css; charset=utf-8', HTML = 'text/html; charset=utf-8';

function part(text, type) {
  const raw = Buffer.from(text);
  const p = { raw, type, hash: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12), gz: zlib.gzipSync(raw, { level: 6 }), br: null };
  zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }, (e, b) => { if (!e) p.br = b; }); // mientras termina se usa gzip
  return p;
}
function send(req, res, p, cache) {
  const enc = String(req.headers['accept-encoding'] || ''), br = p.br && /\bbr\b/.test(enc), gz = !br && /\bgzip\b/.test(enc);
  res.set({ 'Content-Type': p.type, 'Cache-Control': cache, Vary: 'Accept-Encoding', ETag: `W/"${p.hash}"` });
  if (req.fresh) return res.status(304).end();
  if (br) res.set('Content-Encoding', 'br'); else if (gz) res.set('Content-Encoding', 'gzip');
  res.end(br ? p.br : gz ? p.gz : p.raw);
}

module.exports = function crearPack(dir) {
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8'), parts = {};
  // Diccionario
  const i18n = read('i18n.js'), cut = "  if (lang !== 'en') return;\n", at = i18n.indexOf(cut);
  if (at < 0) throw new Error('i18n.js: no se encontró el corte del idioma');
  parts['i18n-en.js'] = part("(function () {\n  var lang = 'en';\n" + i18n.slice(at + cut.length), JS);
  const i18nPart = part(i18n.slice(0, at) + cut + `  document.write('<script src="/assets/i18n-en.${parts['i18n-en.js'].hash}.js"><\\/script>');\n})();\n`, JS);
  // Dashboard
  const html = read('dashboard.html');
  const c0 = html.indexOf('<style>'), c1 = html.indexOf('</style>', c0), s0 = html.lastIndexOf('<script>'), s1 = html.indexOf('</script>', s0);
  if (c0 < 0 || c1 < 0 || s0 < 0 || s1 < 0 || s1 - s0 < 100000) throw new Error('dashboard.html: no se pudo separar');
  parts['dashboard.css'] = part(html.slice(c0 + 7, c1), CSS);
  parts['dashboard.js'] = part(html.slice(s0 + 8, s1), JS);
  const url = (n) => '/assets/' + n.replace('.', `.${parts[n].hash}.`);
  const shell = part(html.slice(0, c0) + `<link rel="stylesheet" href="${url('dashboard.css')}">\n<link rel="preload" as="script" href="${url('dashboard.js')}">` + html.slice(c1 + 8, s0) + `<script src="${url('dashboard.js')}">` + html.slice(s1), HTML);
  return {
    dashboard: (req, res) => send(req, res, shell, 'private, no-cache'),
    i18n: (req, res) => send(req, res, i18nPart, 'public, max-age=300'),
    asset: (req, res, next) => {
      const m = String(req.params.file).match(/^([a-z0-9-]+)\.([a-f0-9]{12})\.(js|css)$/), p = m && Object.hasOwn(parts, `${m[1]}.${m[3]}`) ? parts[`${m[1]}.${m[3]}`] : null;
      if (!p) return next();
      send(req, res, p, p.hash === m[2] ? 'public, max-age=31536000, immutable' : 'no-cache'); // huella vieja: se manda la actual, sin guardarla
    },
  };
};
