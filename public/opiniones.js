// Opiniones reales en la página de inicio y en Planes. Cada tarjeta fija (data-op-login) se cambia sola
// por la opinión de esa persona cuando se publica; las de gente nueva se agregan al final.
(function () {
  var grid = document.querySelector('[data-op-grid]'); if (!grid) return;
  fetch('/api/opiniones').then(function (r) { return r.json(); }).then(function (d) {
    var list = (d && d.opiniones) || []; if (!list.length) return;
    var base = grid.querySelector('[data-op-login]').cloneNode(true);
    var put = function (card, k, txt) { var e = card.querySelector('[data-op="' + k + '"]'); if (!e) return; e.textContent = txt; e.hidden = !txt; e.setAttribute('translate', 'no'); return e; };
    var en = document.documentElement.lang === 'en', nuevas = 0;
    list.forEach(function (o) {
      var card = grid.querySelector('[data-op-login="' + o.login + '"]');
      if (!card) { if (++nuevas > 9) return; card = base.cloneNode(true); card.setAttribute('data-op-login', o.login); put(card, 'plan', ''); put(card, 'av', o.name.charAt(0).toUpperCase()); grid.appendChild(card); }
      var s = put(card, 'stars', '★★★★★'.slice(0, o.stars) + '☆☆☆☆☆'.slice(0, 5 - o.stars));
      s.setAttribute('role', 'img'); s.setAttribute('aria-label', o.stars + (en ? ' out of 5 stars' : ' de 5 estrellas'));
      put(card, 'quote', '“' + o.text + '”'); put(card, 'name', o.name); put(card, 'tag', 'twitch.tv/' + o.login);
      if (o.avatar) { var av = card.querySelector('[data-op="av"]'), im = document.createElement('img'); im.src = o.avatar; im.alt = ''; im.loading = 'lazy'; im.style.cssText = 'width:100%;height:100%;border-radius:50%;object-fit:cover'; av.textContent = ''; av.appendChild(im); }
    });
    var p = document.querySelector('[data-op-avg]');
    if (p && d.promedio) { p.textContent = '★ ' + d.promedio.toFixed(1) + (en ? ' out of 5 · ' + d.total + ' reviews' : ' de 5 · ' + d.total + ' opiniones'); p.hidden = false; }
  }).catch(function () {});
})();
