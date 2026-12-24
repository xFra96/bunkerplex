// ---------------------------------------------------------------- Scheda film / episodio

// Cast con le foto: una fila di volti; OK su un attore mostra i suoi titoli nella raccolta
function castRow(x, base) {
  var list = x.cast || [];
  if (!list.length) return '';
  return '<section class="section people"><h2>Cast</h2><div class="row">' + list.map(function (p, n) {
    return '<a class="person f" href="' + base + buildQuery({ actor: p.name }) + '" data-key="cast-' + n + '">' +
      '<span class="face">' + (p.photo
        ? '<img loading="lazy" decoding="async" src="' + p.photo + '" alt="" onerror="this.style.display=\'none\'">' : '') +
        '<i>' + esc(initials(p.name)) + '</i></span>' +
      '<b>' + esc(p.name) + '</b><small>' + (esc(p.role) || '&nbsp;') + '</small></a>';
  }).join('') + '</div></section>';
}

// «Da vedere»: i titoli messi da parte per dopo (film e serie). Con l'account e' una
// lista dell'account (fav dei visti): la stessa su ogni server, anche su quelli degli amici.
// Un pulsante della scheda: icona e nome (sul telefono l'icona sopra il nome, in una riga sola)
function sheetBtn(icon, label, act, arg, key, on) {
  return '<button class="btn f' + (on ? ' on' : '') + '" data-act="' + act + '" data-arg="' + arg + '" data-key="' + key + '">' + icon +
    '<span>' + label + '</span></button>';
}

function favButton(x) {
  listMetaOf(x);
  return sheetBtn(x.fav ? IC.check : IC.plus, 'Da vedere', 'fav', x.kind + ':' + x.id + ':' + (x.fav ? 0 : 1), 'fav', x.fav);
}

// Il trailer serve a decidere: c'e' finche' il titolo non e' cominciato. Si apre YouTube (nell'app
// Samsung non si puo')
function trailerBtn(x, begun) {
  return x.trailer && !begun && !TIZEN_APP
    ? sheetBtn(IC.trailer, 'Trailer', 'gopen', 'https://www.youtube.com/watch?v=' + encodeURIComponent(x.trailer), 'trailer') : '';
}

// Le azioni che si usano di rado, in un elenco solo: e' lo stesso menu ⋯ delle locandine
function moreBtn(x) {
  cardData.sheet = x;
  return cardActions('sheet').length ? sheetBtn(IC.dots, 'Altro', 'cardmenu', 'sheet', 'more') : '';
}

function setFav(kind, id, on) {
  var meta = listMeta[kind + ':' + id];
  return Promise.all([
    post('/fav', { kind: kind, id: +id, fav: !!on }),
    meta && listsOn() ? listToggle('watch', meta, on) : null
  ]).then(function () {
    toast(on ? 'Aggiunto a «Da vedere»' : 'Tolto da «Da vedere»');
    popKeys = ['fav'];
    render();
  }, function (e) { toast(e.message); });
}

// ---------------------------------------------------------------- Liste dell'account
// «Da vedere» e le liste personali stanno nell'account (servizio centrale), per titolo
// TMDB: si vedono e si riempiono da ogni dispositivo e da ogni server, il proprio e
// quelli degli amici. Un titolo si apre dal server scelto, se ce l'ha.
var listMeta = {};               // 'movie:12' -> {k, title, year}: per scrivere nelle liste
var LISTS = { data: null, at: 0 };

function listsOn() { return CENTRAL && !!C.token; }
function listsQ() { return C.pid ? '?profile=' + C.pid : ''; }

function listMetaOf(x) {
  if (!x || !x.tmdb || (x.kind !== 'movie' && x.kind !== 'show')) return null;
  var m = { k: (x.kind === 'show' ? 's' : 'm') + x.tmdb, title: x.title, year: x.year || null };
  listMeta[x.kind + ':' + x.id] = m;
  return m;
}

function listsLoad(force) {
  if (!force && LISTS.data && Date.now() - LISTS.at < 30000) return Promise.resolve(LISTS.data);
  return cloud('GET', '/me/lists' + listsQ()).then(function (r) {
    LISTS.data = r.lists || [];
    LISTS.at = Date.now();
    return LISTS.data;
  });
}

function listToggle(id, meta, on) {
  return cloud('POST', '/me/lists/' + id + '/items' + listsQ(), { k: meta.k, on: !!on, title: meta.title, year: meta.year })
    .then(function (r) { LISTS.at = 0; return r; });
}

function listHas(l, k) { return (l.items || []).some(function (i) { return i.k === k; }); }

// «Liste» su una scheda: in quali liste sta il titolo, toccandone una entra o esce
async function listsPicker(kind, id) {
  var meta = listMeta[kind + ':' + id];
  if (!meta) return;
  var lists;
  try { lists = await listsLoad(true); } catch (e) { toast(e.message); return; }
  var opts = lists.map(function (l) {
    var on = listHas(l, meta.k);
    return { value: String(l.id), label: l.name, on: on, count: l.items.length };
  });
  opts.push({ value: 'new', label: '+ Nuova lista' });
  openPicker('Liste di «' + meta.title + '»', opts, null, function (v) {
    if (v === 'new') {
      nameBox('Nuova lista', '', function (name) {
        return cloud('POST', '/me/lists' + listsQ(), { name: name }).then(function (r) {
          return listToggle(r.id, meta, true).then(function () { toast('Aggiunto a «' + r.name + '»'); });
        });
      });
      return;
    }
    var l = lists.filter(function (x) { return String(x.id) === v; })[0];
    var on = !listHas(l, meta.k);
    var p = v === 'watch' ? setFav(kind, id, on) : listToggle(v, meta, on).then(function () {
      toast((on ? 'Aggiunto a «' : 'Tolto da «') + l.name + '»');
    });
    Promise.resolve(p).catch(function (e) { toast(e.message); });
  });
}

// Un nome da scrivere (nuova lista, rinomina): finestra con un campo
// opt: {empty: si puo' lasciare vuoto, max, ok: testo del pulsante, placeholder}
function nameBox(title, value, onOk, opt) {
  opt = opt || {};
  modal.classList.remove('corner', 'friendsnow');
  modalState = { options: [], onPick: function () {}, onName: onOk, empty: !!opt.empty, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet"><h3>' + esc(title) + '</h3>' +
    '<input class="field f" id="namebox" data-key="namebox" maxlength="' + (opt.max || 40) + '" autocomplete="off" data-enter="nameok"' +
    (opt.placeholder ? ' placeholder="' + esc(opt.placeholder) + '"' : '') + ' value="' + esc(value) + '">' +
    '<div class="actions"><button class="btn primary f" data-act="nameok" data-arg="" data-key="nameok">' + esc(opt.ok || 'Salva') + '</button>' +
    '<button class="btn f" data-act="namecancel" data-key="namecancel">Annulla</button></div></div>';
  modal.hidden = false;
  var f = document.getElementById('namebox');
  if (f) { f.focus(); f.select(); }
}

// Le chiavi delle liste che ci sono sul server scelto: {m123: {kind, id}}
function listsHere(lists) {
  var keys = {};
  lists.forEach(function (l) { l.items.forEach(function (i) { keys[i.k] = 1; }); });
  var all = Object.keys(keys);
  if (!all.length || !C.base) return Promise.resolve({});
  return api('/bytmdb?keys=' + all.join(',')).catch(function () { return {}; });
}

function listCard(i, here, watch, prefix) {
  var local = here[i.k];
  if (local) {
    var x = { kind: local.kind, id: local.id, title: i.title || '', year: i.year, poster: i.poster, tmdb: i.tmdb,
      fav: !!watch[i.k], nobadge: true };
    return posterCard(x, prefix);
  }
  // Non c'e' su questo server: si vede lo stesso, piu' scura, e si puo' togliere o cercare altrove
  cardData[prefix + '-k' + i.k] = i;
  return '<button class="card poster f off" data-act="listaway" data-arg="' + esc(prefix + '-k' + i.k) + '" data-key="' + esc(prefix + '-k' + i.k) + '" aria-label="' + esc(i.title) + '">' +
    '<div class="art" style="--h:' + hue(i.title || i.k) + '">' +
      (i.poster ? '<img loading="lazy" decoding="async" src="' + esc(i.poster) + '" alt="" onerror="this.style.display=\'none\'">' : '<span class="ph">' + esc(i.title) + '</span>') +
      '<span class="q offb">Non su questo server</span>' +
    '</div>' +
    '<div class="cap"><b>' + esc(i.title) + '</b><small>' + ([i.year || '', i.kind === 'show' ? 'Serie' : ''].filter(Boolean).join(' · ') || '&nbsp;') + '</small></div></button>';
}

async function item(id) {
  var x = await cached('/items/' + id);
  cache.navLib = x.library_id;
  var isEp = x.kind === 'episode';
  var resume = x.position > 20 && !x.watched;
  var base = '#/lib/' + x.library_id;
  var tech = [x.filename, fmtSize(x.size), [x.vcodec, x.acodec].filter(Boolean).join(' + ').toUpperCase()].filter(Boolean).join('  ·  ');

  var faces = isEp ? '' : castRow(x, base);
  return '<header class="hero' + (faces ? ' more' : '') + '">' + heroBg(x) + '<div class="in">' + cover(x) + '<div class="txt">' +
      '<h1>' + esc(x.title) + '</h1>' +
      (x.tagline ? '<div class="tagline">' + esc(x.tagline) + '</div>' : '') +
      metaLine([
        isEp ? '<b class="lead">' + esc(x.show_title || '') + ' · Stagione ' + x.season + ' · Episodio ' + x.episode + '</b>' : '',
        x.year, fmtDur(x.duration), stars(x), imdbLink(x),
        x.quality ? '<span class="tag">' + x.quality + '</span>' : '',
        x.watched ? '<span class="okdot">' + IC.check + ' Visto</span>' : '',
        resume ? 'mancano ' + fmtDur(x.duration - x.position) : ''
      ]) +
      (isEp ? '' : frcMeter(x)) +
      '<p class="overview full">' + esc(x.overview || (x.matched || isEp ? '' : 'Nessuna scheda trovata per questo file' + (guestHere() ? '.' : ': prova «Correggi scheda».'))) + '</p>' +
      offlineNote(x) +
      '<div class="actions sheetacts">' +
        '<button class="btn primary f" data-act="play" data-arg="' + x.id + '" data-key="play">' + IC.play +
          (resume ? 'Riprendi da ' + fmtTime(x.position) : 'Riproduci') + '</button>' +
        (resume ? sheetBtn(IC.undo, 'Dall\'inizio', 'playstart', x.id, 'restart') : '') +
        trailerBtn(x, x.watched || resume) +
        (isEp ? '' : favButton(x)) +
        sheetBtn(IC.eye, x.watched ? 'Visto' : 'Segna visto', 'watched', x.id + ':' + (x.watched ? 0 : 1), 'watched', x.watched) +
        (x.offline ? '' : castBtn(x.id)) +
        (isEp ? sheetBtn(IC.list, 'Tutta la serie', 'goshow', x.show_id, 'toshow') : '') +
        moreBtn(x) +
      '</div>' +
      (!isEp && (x.genres.length || x.director || x.actors.length || x.collection) ? '<div class="credits">' +
        (x.collection ? '<div><b>Collezione</b><a class="chip f" href="#/saga/' + x.collection.id + '" data-key="chip-saga">' +
          esc(x.collection.title) + ' · ' + x.collection.count + ' film</a></div>' : '') +
        (x.genres.length ? '<div><b>Genere</b>' + chips(x.genres, base, 'genre') + '</div>' : '') +
        (x.director ? '<div><b>Regia</b>' + chips(directorsOf(x), base, 'director') + '</div>' : '') +
        (x.actors.length && !faces ? '<div><b>Cast</b>' + chips(x.actors, base, 'actor') + '</div>' : '') +
      '</div>' : '') +
      '<div class="fine">' + esc(tech) + '</div>' +
    '</div></div></header>' + faces;
}

Object.assign(actions, {
  play: function (arg) { play(arg, false); },
  playstart: function (arg) { play(arg, true); },
  goshow: function (id) { location.hash = '#/show/' + id; },
  // Un sito fuori dall'app: Google, YouTube
  gopen: function (url) {
    if (APP && tvApp.openUrl) openOutside(url);
    else window.open(url, '_blank', 'noopener');
  },
  watched: function (arg) {
    var parts = arg.split(':');
    post('/watched/' + parts[0], { watched: parts[1] === '1' }).then(function () {
      popKeys = ['watched', 'seen-' + parts[0]];
      return render();
    }, function (e) { toast(e.message); });
  },
  // Iniziato per sbaglio: punto di ripresa azzerato, fuori da «Continua a guardare»
  unseen: function (id) {
    post('/watched/' + id, { watched: false }).then(function () {
      toast('Segnato come non visto');
      // Il pulsante premuto sparisce: il fuoco va sul visto dell'episodio o su Riproduci
      if (byKey('unseen') || byKey('unseen-' + id)) focusMemory[location.hash] = byKey('seen-' + id) ? 'seen-' + id : 'play';
      popKeys = ['watched', 'seen-' + id];
      return render();
    }, function (e) { toast(e.message); });
  },
  fav: function (arg) {
    var parts = arg.split(':');
    setFav(parts[0], parts[1], parts[2] === '1');
  },
  nameok: function () {
    var st = modalState, f = document.getElementById('namebox');
    if (!st || !st.onName || !f) return;
    var v = f.value.replace(/\s+/g, ' ').trim();
    if (!v && !st.empty) { toast('Scrivi un nome'); return; }
    closeModal();
    Promise.resolve(st.onName(v)).then(function () { render(); }, function (e) { toast(e.message); });
  },
  namecancel: function () { closeModal(); },
  listnew: function () {
    nameBox('Nuova lista', '', function (name) {
      return cloud('POST', '/me/lists' + listsQ(), { name: name }).then(function (r) {
        LISTS.at = 0;
        location.hash = '#/lista/' + r.id;
      });
    });
  },
  listrename: function (arg) {
    var l = (LISTS.data || []).filter(function (x) { return String(x.id) === arg; })[0];
    nameBox('Rinomina la lista', l ? l.name : '', function (name) {
      return cloud('PUT', '/me/lists/' + arg + listsQ(), { name: name }).then(function () { LISTS.at = 0; });
    });
  },
  listdel: function (arg) {
    var l = (LISTS.data || []).filter(function (x) { return String(x.id) === arg; })[0];
    confirmBox('Togliere la lista «' + (l ? l.name : '') + '»? I titoli restano dove sono.', 'Togli la lista', function () {
      cloud('DELETE', '/me/lists/' + arg + listsQ()).then(function () {
        LISTS.at = 0;
        location.hash = '#/mylist';
      }, function (e) { toast(e.message); });
    });
  },
  listaway: function (key) {
    var i = cardData[key];
    if (!i) return;
    var listId = String(key).split('-')[0].slice(1) || 'watch';
    openPicker('«' + i.title + '» non è su questo server', [
      CENTRAL ? { value: 'srv', label: 'Scegli un altro server' } : null,
      reqOn() ? { value: 'ask', label: 'Chiedilo a tutti' } : null,
      { value: 'rm', label: 'Togli dalla lista' },
      { value: 'no', label: 'Chiudi' }
    ].filter(Boolean), 'srv', function (v) {
      if (v === 'srv') location.hash = '#/server';
      if (v === 'ask') reqAsk({ k: i.k, title: i.title, year: i.year });
      if (v === 'rm') listToggle(listId, i, false).then(function () { toast('Tolto dalla lista'); render(); }, function (e) { toast(e.message); });
    });
  }
});
