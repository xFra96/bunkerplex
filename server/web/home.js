// ---------------------------------------------------------------- Home

async function home() {
  var d = await cached('/home');
  var recent = [];
  d.libraries.forEach(function (l) { recent = recent.concat(l.items); });
  if (!d.continue.length && !d.nextup.length && !recent.length && auth.user && auth.user.guest) {
    return '<div class="page"><div class="empty center"><h2>' + esc(auth.owner) + ' non condivide ancora titoli</h2>' +
      '<p>Quando accende la condivisione, i suoi film e le sue serie compaiono qui.</p></div></div>';
  }
  if (!d.continue.length && !d.nextup.length && !recent.length) return emptyLibrary(d.has_libraries);
  var mine = d.mylist || [];

  var map = {};
  function reg(x, prefix, kicker) {
    map[prefix + '-' + x.kind + x.id] = { x: x, kicker: kicker };
    return x;
  }

  var parts = [
    section('Continua a guardare', d.continue.map(function (x) { return wideCard(reg(x, 'cont', 'Continua a guardare'), 'cont'); })) +
    section('Prossimi episodi', d.nextup.map(function (x) { return wideCard(reg(x, 'next', 'Prossimo episodio'), 'next'); })) +
    section('Da vedere', mine.map(function (x) { return posterCard(reg(x, 'mine', 'Da vedere'), 'mine', true); })),
    // Consigli «Perché hai visto…»: subito se gia' pronti, se no arrivano dopo (vedi loadRecs)
    '<div id="recsbox">' + (recsReady() ? recsHtml(cache.recs, reg) : '') + '</div>',
    // Le visioni degli altri utenti (dal servizio account): arrivano dopo, come i consigli
    socialOn() ? '<div id="sologbox">' + (sologReady() ? sologHtml(cache.solog) : '') + '</div>' : '',
    d.libraries.map(function (l) {
      // Le raccolte degli amici: stessa fila, con il nome dell'amico bene in vista
      var note = 'aggiunti di recente';
      var kicker = l.name;
      return section(esc(l.name), l.items.map(function (x) { return posterCard(reg(x, 'lib' + l.id, kicker), 'lib' + l.id, true); }), note);
    }),
    section('Collezioni', (d.collections || []).map(function (x) { return sagaCard(reg(x, 'saga', 'Collezione'), 'saga'); }), 'i film della stessa serie, in ordine'),
    section('I più votati da vedere', d.top_movies.map(function (x) { return posterCard(reg(x, 'top', 'Da non perdere'), 'top', true); }))
  ];
  parts = [].concat.apply([], parts).filter(Boolean);

  // Prima le file in vista (e quella dove si era rimasti), subito dopo le altre:
  // sulle TV lente la Home compare prima, invece di aspettare tutte le locandine
  var first = 3, want = focusMemory['#/home'];
  if (want) parts.forEach(function (html, n) { if (html.indexOf('data-key="' + want + '"') >= 0) first = Math.max(first, n + 1); });
  var later = parts.slice(first).join('');

  // In primo piano (a rotazione finche' il fuoco sta sui pulsanti grandi): quello da
  // riprendere, poi i prossimi episodi, poi le novita'
  var feat = Object.keys(map).filter(function (k) { return /^(cont|next)-/.test(k); });
  if (feat.length < 3) feat = feat.concat(Object.keys(map).filter(function (k) { return /^lib/.test(k) && map[k].x.backdrop; }).slice(0, 5 - feat.length));
  feat = feat.slice(0, 5);
  var up = d.continue[0] || d.nextup[0];
  if (up && !up.offline) readyPage(up.id);

  return {
    html: '<div class="home"><div class="amb" id="amb" aria-hidden="true"><i></i><i></i></div>' +
      '<div class="stage" id="stage"><div class="htile"><img class="bg" alt=""><img class="bg" alt="">' +
      '<div class="shade"></div><div class="info"></div>' +
      '<div class="hacts"><button class="btn primary f" data-act="stageplay" data-key="stage-play">' + IC.play + '<span>Guarda</span></button>' +
      '<button class="btn f" data-act="stageinfo" data-key="stage-info">Scheda</button></div>' +
      (feat.length > 1 ? '<div class="dots" id="sdots">' + feat.map(function () { return '<i></i>'; }).join('') + '</div>' : '') +
      '</div>' + homeTiles(d) + '</div><div class="rows" id="rows" data-later="' + later.length + ':' + hue(later) + '">' +
      parts.slice(0, first).join('') + '</div></div>',
    mount: function () {
      stageMap = map;
      stageKey = '';
      stageFeat = feat;
      clearInterval(stageRot);
      stageRot = setInterval(function () {
        if (stageMap !== map) { clearInterval(stageRot); return; }
        var a = document.activeElement;
        // gira solo se si sta guardando l'anteprima (fuoco sui suoi pulsanti, o da nessuna parte)
        if (a && a !== document.body && !(a.closest && a.closest('#stage .hacts'))) return;
        if (feat.length < 2 || document.hidden) return;
        var at = feat.indexOf(stageKey);
        setStage(feat[(at + 1) % feat.length]);
      }, 9000);
      var box = document.getElementById('rows');
      if (later) {
        requestAnimationFrame(function () {
          setTimeout(function () {
            if (!box.isConnected) return;   // nel frattempo si e' cambiata pagina
            box.insertAdjacentHTML('beforeend', later);
            rowsBack(box);
            if (!kb && cache.homeScroll) box.scrollTop = cache.homeScroll;
          }, 0);
        });
      }
      if (!kb && cache.homeScroll) box.scrollTop = cache.homeScroll;
      box.addEventListener('scroll', function () { cache.homeScroll = box.scrollTop; }, { passive: true });
      if (!recsReady()) loadRecs(map);
      if (socialOn() && !sologReady()) loadSolog(map);
      loadMyProfile();
    }
  };
}

// ---- Home: le visioni degli utenti -----------------------------------------------
// Una fila come le altre: chi sta guardando adesso, poi gli ultimi film ed episodi finiti
// dagli altri utenti, con la loro foto sulla locandina. Dalla fila si apre il titolo
// (qui o su un server che ce l'ha) e da «Tutte» la pagina Utenti.
var SOLOG_TTL = 2 * 60 * 1000;

function sologReady() {
  return !!(cache.solog && cache.solog.user === (C.user && C.user.id) && Date.now() - cache.solog.at < SOLOG_TTL);
}

async function loadSolog(map) {
  if (loadSolog.busy) return;
  loadSolog.busy = true;
  var out = { user: C.user && C.user.id, at: Date.now(), now: [], events: [] };
  try {
    var f = await cloud('GET', '/social/feed');
    out.now = (f.now || []).filter(function (w) { return !w.user.me; });
    out.events = (f.events || []).filter(function (e) { return !e.user.me; });
  } catch (e) { /* niente fila */ } finally { loadSolog.busy = false; }
  cache.solog = out;
  var box = document.getElementById('sologbox');
  if (!box || stageMap !== map) return;
  box.innerHTML = sologHtml(out);
  markLoadedImages(box);
  rowsBack(box);
}

function sologCard(x, key, live) {
  var k = x.tmdb ? (x.kind === 'show' || x.kind === 'episode' ? 's' : 'm') + x.tmdb : '';
  if (k) cardData[key] = { k: k, title: x.title, year: x.year, kind: k[0] === 's' ? 'show' : 'movie' };
  var u = x.user;
  var sub = live ? (x.paused ? 'in pausa' : 'sta guardando') + (x.season ? ' · S' + x.season + ' E' + x.episode : '')
    : [socialEps(x), socialWhen(x.day, x.hour)].filter(Boolean).join(' · ');
  var tag = k ? 'button' : 'a';
  var act = k ? 'data-act="socopen" data-arg="' + key + '"' : 'href="#/utente/' + u.id + '"';
  return '<' + tag + ' class="card poster solog f" ' + act + ' data-key="' + key + '" aria-label="' + esc(u.username + ': ' + x.title) + '">' +
    '<div class="art" style="--h:' + hue(x.title || '') + '">' +
      (x.poster ? '<img loading="lazy" decoding="async" src="' + esc(x.poster) + '" alt="" onerror="this.style.display=\'none\'">' : '<span class="ph">' + esc(x.title || '') + '</span>') +
      (live ? '<span class="sololive">' + (x.paused ? 'In pausa' : 'Adesso') + '</span>' : '') +
      '<span class="soloface">' + face(u.username, 'mid', u.avatar) + '</span>' +
    '</div><div class="cap"><b>' + esc(u.username) + '</b><small>' + esc(x.title || '') + '</small><small>' + esc(sub) + '</small></div></' + tag + '>';
}

function sologHtml(d) {
  if (!d || (!d.now.length && !d.events.length)) return '';
  var cards = d.now.slice(0, 8).map(function (w, i) {
    var x = { user: w.user, title: w.kind === 'episode' && w.show ? w.show : w.title, kind: w.kind, tmdb: w.tmdb || null,
      poster: w.poster || null, year: w.year || null, paused: w.paused, season: w.season, episode: w.episode };
    return sologCard(x, 'soln' + i, true);
  }).concat(d.events.slice(0, 20).map(function (e, i) { return sologCard(e, 'sole' + i, false); }));
  return '<section class="section sologrow"><h2>Visioni degli utenti<small>di recente</small>' +
    '<a class="link f" href="#/utenti" data-key="solog-all">Tutte</a></h2><div class="row">' + cards.join('') + '</div></section>';
}

// ---- Consigli «Perché hai visto…» ---------------------------------------------
// Il server sceglie dai titoli guardati (anche altrove: i visti stanno nell'account)
// i consigliati di TMDB: quelli che ha sono schede normali, gli altri si cercano nel
// servizio account, sui tuoi server e su quelli dei tuoi amici. La Home non li aspetta.
var RECS_TTL = 10 * 60 * 1000;

function recsKey() {
  return [CENTRAL ? C.sid : 'here', auth && auth.user ? auth.user.id : '', auth && auth.user ? auth.user.profile || '' : ''].join(':');
}

function recsReady() {
  return !!(cache.recs && cache.recs.key === recsKey() && Date.now() - cache.recs.at < RECS_TTL);
}

async function loadRecs(map) {
  if (loadRecs.busy) return;
  loadRecs.busy = true;
  var key = recsKey(), out = { key: key, at: Date.now(), rows: [], where: {} };
  try {
    out.rows = (await api('/recs')).rows || [];
    var keys = [];
    out.rows.forEach(function (r) { (r.others || []).forEach(function (x) { if (keys.indexOf(x.k) < 0) keys.push(x.k); }); });
    if (CENTRAL && C.token && keys.length) {
      try {
        out.where = (await cloud('POST', '/catalogs/match', { keys: keys.slice(0, 400), skip: C.sid || '' })).matches || {};
      } catch (e) { out.where = {}; }
    }
  } catch (e) {
    out.rows = [];
  } finally {
    loadRecs.busy = false;
  }
  cache.recs = out;
  var box = document.getElementById('recsbox');
  if (!box || key !== recsKey() || stageMap !== map) return;     // nel frattempo si e' cambiata pagina
  box.innerHTML = recsHtml(out, function (x, prefix, kicker) { map[prefix + '-' + x.kind + x.id] = { x: x, kicker: kicker }; return x; });
  markLoadedImages(box);
  rowsBack(box);
}

function recsHtml(d, reg) {
  var used = {}, html = '', shown = 0;
  (d.rows || []).forEach(function (r, n) {
    if (shown >= 4) return;
    var prefix = 'rec' + n, kicker = 'Perché hai visto ' + r.seed.title, cards = [], far = false;
    (r.items || []).forEach(function (x) {
      if (used[x.rk]) return;
      used[x.rk] = 1;
      cards.push(posterCard(reg(x, prefix, kicker), prefix, true));
    });
    (r.others || []).forEach(function (x) {
      var at = (d.where[x.k] || []).filter(function (w) { return w.online !== false; })[0] || (d.where[x.k] || [])[0];
      if (!at || used[x.k]) return;
      used[x.k] = 1;
      far = true;
      var who = at.role === 'owner' ? 'su ' + at.name : 'da ' + at.owner.username;
      var sx = { id: x.k, kind: 'rec', title: x.title, year: x.year, overview: x.overview, rating: x.rating,
        backdrop: x.backdrop, poster: x.poster };
      reg(sx, prefix, kicker + ' · ' + who);
      cards.push(recCard(x, at, prefix, who));
    });
    if (cards.length < 3 || !r.seed.title) return;
    shown++;
    html += section('Perché hai visto ' + esc(r.seed.title), cards.slice(0, 20), far ? 'anche sui server degli altri utenti' : 'consigli per te');
  });
  return html;
}

// Un consiglio che sta su un altro server: si apre quel server, poi la scheda
function recCard(x, at, prefix, who) {
  return '<button class="card poster f' + (at.online === false ? ' off' : '') + '" data-act="recopen" data-arg="' +
    esc(at.sid + ':' + x.k) + '" data-key="' + prefix + '-rec' + x.k + '" aria-label="' + esc(x.title + ', ' + who) + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (x.poster ? '<img loading="lazy" decoding="async" src="' + esc(x.poster) + '" alt="" onerror="this.style.display=\'none\'">' : '<span class="ph">' + esc(x.title) + '</span>') +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + [x.year || '', esc(who)].filter(Boolean).join(' · ') + '</small></div></button>';
}

// Riquadri colorati accanto all'anteprima: scorciatoie del Mosaico (solo quelle che il menu ha)
function homeTiles(d) {
  var mine = (d.mylist || []).length;
  var tiles = [
    ['#/stasera', 'lilac', 'Cosa guardo?', 'Poche domande,<br>un titolo per te'],
    ['#/mylist', 'mint', 'Da vedere', mine ? mine + (mine === 1 ? ' titolo' : ' titoli') : 'La tua lista'],
    ['#/search', 'dark', 'Cerca', 'Titoli, attori,<br>registi']
  ].filter(function (t) {
    var r = rail.querySelector('a[href="' + t[0] + '"]');
    return r && getComputedStyle(r).display !== 'none';
  });
  if (!tiles.length) return '';
  return '<div class="htiles">' + tiles.map(function (t) {
    return '<a class="htl f ' + t[1] + '" href="' + t[0] + '" data-key="tile-' + t[0].slice(2) + '"><small>' + t[2] + '</small><b>' + t[3] + '</b></a>';
  }).join('') + '</div>';
}

// Il titolo in primo piano: guardarlo o aprirne la scheda
function stageHref(x) {
  return x.kind === 'show' ? '#/show/' + x.id : x.kind === 'collection' ? '#/saga/' + x.id
    : x.kind === 'episode' ? '#/show/' + x.show_id : '#/item/' + x.id;
}

// Luce ambiente: lo sfondo della Home prende il colore dell'immagine in primo piano
// (media dei pixel di una copia minuscola; immagini di altri server: colore dal titolo)
var ambFlip = false;
function ambColor(img, title) {
  try {
    var cv = document.createElement('canvas');
    cv.width = 12; cv.height = 7;
    var g = cv.getContext('2d');
    g.drawImage(img, 0, 0, 12, 7);
    var px = g.getImageData(0, 0, 12, 7).data, r = 0, gr = 0, b = 0, n = 0;
    for (var i = 0; i < px.length; i += 4) {
      var w = Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) + 8;   // pesano i colori vivi
      r += px[i] * w; gr += px[i + 1] * w; b += px[i + 2] * w; n += w;
    }
    r /= n; gr /= n; b /= n;
    var k = 190 / Math.max(r, gr, b, 1);             // immagini scure: stesso colore, piu' luce
    if (k < 1) k = 1;
    return 'rgb(' + Math.round(Math.min(255, r * k)) + ',' + Math.round(Math.min(255, gr * k)) + ',' + Math.round(Math.min(255, b * k)) + ')';
  } catch (e) {
    return 'hsl(' + hue(title) + ',65%,50%)';
  }
}
function ambFrom(key, x, img) {
  var fallback = 'hsl(' + hue(x.title) + ',65%,50%)';
  if (document.documentElement.classList.contains('lite')) { paintAmb(fallback); return; }
  // una copia piccola, chiesta col CORS: senza, il colore non si puo' leggere (resta quello del titolo)
  var c = new Image();
  c.crossOrigin = 'anonymous';
  c.onload = function () { if (key === stageKey) paintAmb(ambColor(c, x.title)); };
  c.onerror = function () { if (key === stageKey) paintAmb(fallback); };
  c.src = small(img, 300);
}
function paintAmb(color) {
  var el = document.getElementById('amb');
  if (!el) return;
  var l = el.children, next = l[ambFlip ? 0 : 1], prev = l[ambFlip ? 1 : 0];
  next.style.background = 'radial-gradient(ellipse 70% 60% at 22% 0%, ' + color + ', transparent 72%), ' +
    'radial-gradient(ellipse 60% 50% at 100% 100%, ' + color + ', transparent 75%)';
  next.className = 'on';
  prev.className = '';
  ambFlip = !ambFlip;
}

// Anteprima grande in alto: segue la scheda selezionata (o sotto il mouse)
function setStage(key) {
  if (!stageMap || !stageMap[key] || key === stageKey) return;
  stageKey = key;
  clearTimeout(stageTimer);
  stageTimer = setTimeout(function () { paintStage(key); }, 130);
}

function paintStage(key) {
  var s = stageMap && stageMap[key], el = document.getElementById('stage');
  if (!s || !el || key !== stageKey) return;
  var x = s.x, isEp = x.kind === 'episode', isShow = x.kind === 'show', isSaga = x.kind === 'collection';
  var info = el.querySelector('.info');
  var pb = el.querySelector('[data-act="stageplay"] span');
  if (pb) pb.textContent = isShow || isSaga ? 'Apri' : halfway(x) ? 'Riprendi' : 'Guarda';
  var dots = document.getElementById('sdots');
  if (dots) Array.prototype.forEach.call(dots.children, function (d, n) { d.className = stageFeat[n] === key ? 'on' : ''; });
  info.innerHTML =
    '<h1>' + esc(isEp ? (x.show_title || x.title) : x.title) + '</h1>' +
    metaLine([
      '<b class="lead">' + esc(s.kicker) + '</b>',
      isEp ? 'S' + x.season + ' · E' + x.episode + ' · ' + esc(x.title) : '',
      isSaga ? sagaYears(x) : x.year,
      isShow ? x.seasons_count + (x.seasons_count === 1 ? ' stagione' : ' stagioni')
        : (isSaga ? x.count + ' film' + (x.total > x.count ? ' su ' + x.total : '') : fmtDur(x.duration)),
      stars(x),
      (x.genres || []).slice(0, 3).map(esc).join(', '),
      !isShow && halfway(x) ? 'mancano ' + fmtDur(x.duration - x.position) : ''
    ]) +
    (x.overview ? '<p class="overview">' + esc(x.overview) + '</p>' : '') +
    '<p class="hint">' + HINT + '</p>';

  var layers = el.querySelectorAll('.bg');
  var next = layers[stageFlip ? 0 : 1], prev = layers[stageFlip ? 1 : 0];
  // Sui dispositivi lenti lo sfondo grande arriva nella versione leggera: si decodifica in meta' tempo
  var lite = document.documentElement.classList.contains('lite');
  var img = (lite ? small(x.backdrop, 780) : x.backdrop) || x.thumb;
  if (!img) { next.classList.remove('on'); prev.classList.remove('on'); return; }
  next.onload = function () {
    if (key !== stageKey) return;
    next.onload = null;
    ambFrom(key, x, img);
    next.classList.add('on');
    prev.classList.remove('on');
    stageFlip = !stageFlip;
  };
  next.onerror = function () { if (key === stageKey) { next.classList.remove('on'); prev.classList.remove('on'); } };
  // Avanti e indietro tra due schede: in quel riquadro la foto c'e' gia', e Safari fino al 2024 non lo ridiceva
  if (next.getAttribute('src') === img && next.complete && next.naturalWidth) next.onload(); else next.src = img;
}

function emptyLibrary(hasLibraries) {
  if (guestHere()) {
    return '<div class="page"><div class="empty center"><h2>Qui non c\'è ancora niente</h2>' +
      '<p>I film e le serie compaiono appena chi ha questo server li aggiunge.</p></div></div>';
  }
  if (hasLibraries) {
    return '<div class="page"><div class="empty center"><h2>Le raccolte sono ancora vuote</h2>' +
      '<p>Se hai appena aggiunto delle cartelle, BunkerPlex le sta leggendo: i titoli compaiono qui tra poco. ' +
      'Altrimenti controlla le cartelle in <b>Impostazioni</b>.</p>' +
      '<p id="scanmsg"></p>' +
      '<div class="actions"><a class="btn primary f" href="#/settings" data-key="to-settings">Apri Impostazioni</a>' +
      '<button class="btn f" data-act="scan" data-key="scan">Aggiorna adesso</button></div></div></div>';
  }
  return '<div class="page"><div class="empty center"><h2>Scegli i tuoi video</h2>' +
    '<p>BunkerPlex cerca da solo le cartelle con video sui dischi del PC: tu spunti quelle da aggiungere. ' +
    'Film e serie vengono riconosciuti da soli.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/scegli" data-key="to-suggest">Trova i miei video</a>' +
    '<a class="btn f" href="#/newlib" data-key="new-lib">Scegli una cartella a mano</a></div></div></div>';
}

Object.assign(actions, {
  // Home: i pulsanti dell'anteprima grande agiscono sul titolo in primo piano
  stageplay: function () {
    var s = stageMap && stageMap[stageKey];
    if (!s) return;
    if (s.x.kind === 'show' || s.x.kind === 'collection') location.hash = stageHref(s.x);
    else return play(s.x.id, false);
  },
  stageinfo: function () {
    var s = stageMap && stageMap[stageKey];
    if (s) location.hash = stageHref(s.x);
  }
});
