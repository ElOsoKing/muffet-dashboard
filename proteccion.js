// ══════════════════════════════════════════
//  PROTECCIÓN: cabeceras de seguridad y límite de visitas por persona (por conexión).
//  Cada conexión tiene un "saldo" que se gasta con cada pedido y se recupera solo cada segundo:
//   - general: aguanta abrir OBS con decenas de overlays a la vez y varios paneles abiertos todo el directo.
//   - caro: páginas que preguntan a Twitch, YouTube o PayPal, o que leen mucho de la base.
//  Lo que manda el bot y los avisos de Twitch y de pagos no se limita: van firmados o con clave.
// ══════════════════════════════════════════
const LIMITES = { general: { max: 900, porSeg: 25 }, caro: { max: 120, porSeg: 2 } };
const MAX_CONEXIONES = 100; // overlays de alertas conectados a la vez desde el mismo lugar
const LIBRE = /^\/(webhooks?|api\/internal|assets)\/|^\/(logo|logo-sm|favicon)\.(png|ico)$|^\/(brand|i18n)\.js$/;
const CARO = /^\/(canal|r|auth|api\/(canal|clips|shoutout-clips|youtube-videos|tip|panel\/login))\/|^\/api\/youtube\/playlist$/i;

// En Render las visitas llegan a través de Cloudflare: la dirección de verdad viene en cf-connecting-ip (Cloudflare la pone y nadie puede inventarla).
// Sin ella no se sabe quién es quién, así que se devuelve null y no se limita: peor sería frenar a todos juntos.
function quien(req, prod) {
  let ip = prod ? String(req.headers['cf-connecting-ip'] || '').trim() : (req.ip || req.socket?.remoteAddress || '');
  if (!ip) return null;
  ip = ip.replace(/^::ffff:/i, '').toLowerCase();
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.split('::'), x = a ? a.split(':') : [], y = b ? b.split(':') : []; // IPv6: una casa tiene un bloque /64 entero
  const full = b === undefined ? x : [...x, ...Array(Math.max(0, 8 - x.length - y.length)).fill('0'), ...y];
  return full.slice(0, 4).map(p => p.replace(/^0+(?=.)/, '')).join(':');
}

const pagina = (seg, vacia) => `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="${seg}"><title>SilklyBot</title></head>` +
  (vacia ? '<body style="background:transparent"></body></html>' // en un overlay no se escribe nada: saldría en el directo
    : '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0c;color:#eeeef5;font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box"><div><h1 style="font-size:20px">Vas muy rápido 🕷️</h1><p style="color:#a5a5b8">La página se recarga sola en unos segundos.</p><p lang="en" style="color:#77778a;font-size:14px">Too many requests. This page reloads by itself in a few seconds.</p></div></body></html>');

module.exports = function crearProteccion({ prod = false, limites = LIMITES, maxConexiones = MAX_CONEXIONES, now = Date.now, onFreno = () => {} } = {}) {
  const saldos = new Map(), abiertas = new Map();
  let sinDireccion = false;
  // Devuelve 0 si puede pasar, o cuántos segundos falta
  function gasta(tipo, ip) {
    const L = limites[tipo], k = tipo + ':' + ip, t = now();
    let s = saldos.get(k);
    if (!s) saldos.set(k, s = { n: L.max, t });
    s.n = Math.min(L.max, s.n + Math.max(0, t - s.t) / 1000 * L.porSeg); s.t = t;
    if (s.n >= 1) { s.n--; return 0; }
    return Math.max(1, Math.ceil((1 - s.n) / L.porSeg));
  }
  function limpia() { // quien ya recuperó todo su saldo no ocupa memoria
    const t = now();
    for (const [k, s] of saldos) { const L = limites[k.slice(0, k.indexOf(':'))]; if (s.n + (t - s.t) / 1000 * L.porSeg >= L.max) saldos.delete(k); }
  }
  setInterval(limpia, 60000).unref();

  function limite(req, res, next) {
    if (LIBRE.test(req.path)) return next();
    const ip = quien(req, prod);
    if (!ip) { if (!sinDireccion) { sinDireccion = true; console.warn('[límites] las visitas llegan sin cf-connecting-ip: no se está limitando a nadie'); } return next(); }
    const falta = gasta('general', ip) || (CARO.test(req.path) ? gasta('caro', ip) : 0);
    if (!falta) return next();
    onFreno(req.path, ip);
    const seg = falta + 5;
    res.set({ 'Retry-After': String(seg), 'Cache-Control': 'no-store' }).status(429);
    if (req.path.startsWith('/api/') || req.method !== 'GET') return res.json({ ok: false, error: 'Vas muy rápido, espera unos segundos.' });
    res.type('html').send(pagina(seg, req.path.startsWith('/overlay/')));
  }
  // Conexiones que se quedan abiertas (alertas)
  function conexion(req, res, next) {
    const ip = quien(req, prod); if (!ip) return next();
    const n = abiertas.get(ip) || 0;
    if (n >= maxConexiones) { onFreno(req.path, ip); return res.status(429).end(); }
    abiertas.set(ip, n + 1);
    res.on('close', () => { const m = (abiertas.get(ip) || 1) - 1; if (m > 0) abiertas.set(ip, m); else abiertas.delete(ip); });
    next();
  }
  function cabeceras(req, res, next) {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), geolocation=(), microphone=(self)' });
    if (prod) res.set('Strict-Transport-Security', 'max-age=15552000');
    // Ninguna otra página puede meter el dashboard, los paneles o las propinas dentro de la suya para engañar con los botones.
    // Los overlays sí se pueden: no tienen botones y hay quien los pone dentro de otras herramientas.
    if (!req.path.startsWith('/overlay/')) res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'self'; object-src 'none'" });
    next();
  }
  return { limite, conexion, cabeceras, quien: (req) => quien(req, prod) || req.ip || 'x', _saldos: saldos, _limpia: limpia };
};
module.exports.quien = quien;
