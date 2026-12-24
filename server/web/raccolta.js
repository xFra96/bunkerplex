// ---------------------------------------------------------------- Pagina di una raccolta, con filtri

var SORTS = {
  title: 'Titolo (A–Z)',
  title_desc: 'Titolo (Z–A)',
  added: 'Aggiunti di recente',
  year_desc: 'Anno, dal più recente',
  year_asc: 'Anno, dal più vecchio',
  rating: 'Voto più alto',
  imdb: 'Voto IMDb più alto',
  frc: 'FRC più alto',
  duration: 'Durata, dal più breve',
  duration_desc: 'Durata, dal più lungo'
};
// Fasce di durata: per i film la durata intera (come in «Cosa guardo?»), per le serie una puntata
var LENS = {
  corto: { label: 'Meno di 1 h 30', show: false, min: 0, max: 90 },
  medio: { label: 'Da 1 h 30 a 2 ore', show: false, min: 90, max: 120 },
  due: { label: 'Da 2 ore a 2 h 30', show: false, min: 120, max: 150 },
  lungo: { label: 'Più di 2 h 30', show: false, min: 150, max: 0 },
  ep_corto: { label: 'Puntate sotto i 30 min', show: true, min: 0, max: 30 },
  ep_medio: { label: 'Puntate da 30 a 50 min', show: true, min: 30, max: 50 },
  ep_lungo: { label: 'Puntate oltre i 50 min', show: true, min: 50, max: 0 }
};
var LANGS = { ita: 'Italiano', eng: 'Inglese', spa: 'Spagnolo', fre: 'Francese', fra: 'Francese', ger: 'Tedesco', deu: 'Tedesco',
  jpn: 'Giapponese', kor: 'Coreano', chi: 'Cinese', zho: 'Cinese', por: 'Portoghese', rus: 'Russo', dut: 'Olandese', nld: 'Olandese',
  swe: 'Svedese', dan: 'Danese', nor: 'Norvegese', fin: 'Finlandese', pol: 'Polacco', tur: 'Turco', ara: 'Arabo', hin: 'Hindi',
  gre: 'Greco', ell: 'Greco', heb: 'Ebraico', cze: 'Ceco', ces: 'Ceco', hun: 'Ungherese', rum: 'Rumeno', ron: 'Rumeno', tha: 'Thailandese' };
function langName(c) { return LANGS[c] || c.toUpperCase(); }

function countBy(list, getValues) {
  var map = {};
  list.forEach(function (x) {
    getValues(x).forEach(function (v) { if (v) map[v] = (map[v] || 0) + 1; });
  });
  return map;
}

function directorsOf(x) {
  return (x.director || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
}

function yearLabel(v) {
  if (!v) return 'Tutti';
  return v.charAt(0) === 'd' ? 'Anni ' + v.slice(1) : v;
}

// Il voto di un titolo: quello delle schede, altrimenti IMDb
function voteOf(x) { return x.rating || x.imdb_rating || 0; }
function frcOf(x) { return x.frc && typeof x.frc.value === 'number' ? x.frc.value : -1; }

// La fascia di durata di un titolo (film: intero; serie: una puntata media)
function lenOf(x) {
  var show = x.kind === 'show', sec = show ? x.ep_duration : x.duration;
  if (!sec) return '';
  var m = sec / 60;
  for (var k in LENS) {
    var b = LENS[k];
    if (b.show === show && m >= b.min && (!b.max || m < b.max)) return k;
  }
  return '';
}

function listOf(s) { return s ? String(s).split(',').filter(function (v) { return v && v !== 'und'; }) : []; }

// I filtri della raccolta. In ognuno si possono scegliere piu' valori (basta uno qualsiasi:
// «Commedia» e «Animazione» = i titoli che sono l'uno o l'altro); filtri diversi si sommano.
// values(x): i valori del titolo; opts(pool): le scelte in ordine; min: soglia (una sola scelta);
// has(all): se mostrarlo per questa raccolta.
function byCount(map) {
  return Object.keys(map).sort(function (a, b) { return map[b] - map[a] || norm(a).localeCompare(norm(b)); });
}
function fixed(obj) { return function () { return Object.keys(obj); }; }
// Come si mette in fila un titolo: senza maiuscole, accenti e segni davanti («…E tutti risero» sta alla E)
function titleKey(x) { return norm(x.title).replace(/^[^a-z0-9]+/, ''); }
function letterOf(x) { var c = titleKey(x).charAt(0).toUpperCase(); return c >= 'A' ? c : '#'; }
var FILTERS = [
  { key: 'da', label: 'Dalla lettera', min: true, test: function (x, v) { return letterOf(x) >= v; },
    has: function () { return false; } },      // si sceglie con «Vai alla lettera»: qui si vede solo quando c'e'
  { key: 'type', label: 'Tipo', all: 'Tutto', names: { movie: 'Film', show: 'Serie TV' },
    values: function (x) { return [x.kind]; }, opts: fixed({ movie: 1, show: 1 }),
    has: function (all, mixed) { return mixed; } },
  { key: 'genre', label: 'Genere', all: 'Tutti', values: function (x) { return x.genres || []; },
    opts: function (pool) { return Object.keys(countBy(pool, function (x) { return x.genres || []; })).sort(function (a, b) { return norm(a).localeCompare(norm(b)); }); } },
  { key: 'year', label: 'Anno', all: 'Tutti', name: yearLabel,
    values: function (x) { return x.year ? [String(x.year), 'd' + Math.floor(x.year / 10) * 10] : []; },
    opts: function (pool) {
      var ys = Object.keys(countBy(pool, function (x) { return x.year ? [String(x.year)] : []; })).sort().reverse();
      var ds = Object.keys(countBy(pool, function (x) { return x.year ? ['d' + Math.floor(x.year / 10) * 10] : []; })).sort().reverse();
      return ds.concat(ys);
    } },
  { key: 'added', label: 'Aggiunti', all: 'Sempre', min: true,
    names: { '7': 'Nell\'ultima settimana', '30': 'Nell\'ultimo mese', '90': 'Negli ultimi 3 mesi', '365': 'Nell\'ultimo anno' },
    test: function (x, v) { var t = x.latest || x.added_at || 0; return t && t >= Date.now() / 1000 - (+v) * 86400; },
    opts: fixed({ '7': 1, '30': 1, '90': 1, '365': 1 }) },
  { key: 'len', label: 'Durata', all: 'Tutte', names: LENS, values: function (x) { return [lenOf(x)]; },
    opts: function (pool) { var m = countBy(pool, function (x) { return [lenOf(x)]; }); return Object.keys(LENS).filter(function (k) { return m[k]; }); },
    has: function (all) { return all.some(lenOf); } },
  { key: 'vote', label: 'Voto', all: 'Tutti', min: true,
    names: { '8': 'Almeno 8', '7.5': 'Almeno 7,5', '7': 'Almeno 7', '6.5': 'Almeno 6,5', '6': 'Almeno 6' },
    test: function (x, v) { return voteOf(x) >= parseFloat(v); }, opts: function () { return ['8', '7.5', '7', '6.5', '6']; } },
  { key: 'frc', label: 'FRC', all: 'Tutti', names: { '75': 'Dal 75% in su', '50': 'Dal 50 al 74%', '25': 'Dal 25 al 49%', '0': 'Sotto il 25%' },
    values: function (x) { var v = frcOf(x); return v < 0 ? [] : [v >= 75 ? '75' : v >= 50 ? '50' : v >= 25 ? '25' : '0']; },
    opts: fixed({ '75': 1, '50': 1, '25': 1, '0': 1 }), has: function (all) { return all.some(function (x) { return frcOf(x) >= 0; }); } },
  { key: 'state', label: 'Stato', all: 'Tutti',
    names: { unwatched: 'Non visti', fresh: 'Mai iniziati', started: 'Iniziati', watched: 'Già visti', fav: 'In «Da vedere»' },
    values: function (x) {
      var started = x.kind === 'show' ? x.unwatched > 0 && x.unwatched < x.episodes : x.position > 20 && !x.watched;
      var out = [x.watched ? 'watched' : 'unwatched'];
      if (started) out.push('started'); else if (!x.watched) out.push('fresh');
      if (x.fav) out.push('fav');
      return out;
    }, opts: fixed({ unwatched: 1, fresh: 1, started: 1, watched: 1, fav: 1 }) },
  { key: 'qual', label: 'Qualità', all: 'Tutte', names: { '4K': '4K', '1080p': 'Full HD (1080p)', '720p': 'HD (720p)', 'SD': 'Sotto l\'HD' },
    values: function (x) { return [x.quality]; },
    opts: function (pool) { var m = countBy(pool, function (x) { return [x.quality]; }); return ['4K', '1080p', '720p', 'SD'].filter(function (k) { return m[k]; }); },
    has: function (all) { return Object.keys(countBy(all, function (x) { return [x.quality]; })).length > 1; } },
  { key: 'hdr', label: 'HDR', all: 'Tutti', names: { DV: 'Dolby Vision', HDR10: 'HDR10', HLG: 'HLG', SDR: 'Senza HDR' },
    values: function (x) { return x.hdr === undefined || x.hdr === null ? [] : x.hdr ? String(x.hdr).split(',') : ['SDR']; },
    opts: fixed({ DV: 1, HDR10: 1, HLG: 1, SDR: 1 }),
    has: function (all) { return all.some(function (x) { return x.hdr; }); } },
  { key: 'alang', label: 'Audio', all: 'Tutte', name: langName, values: function (x) { return listOf(x.alangs); },
    opts: function (pool) { return byCount(countBy(pool, function (x) { return listOf(x.alangs); })); },
    has: function (all) { return all.some(function (x) { return x.alangs; }); } },
  { key: 'slang', label: 'Sottotitoli', all: 'Tutti', name: function (v) { return v === 'none' ? 'Senza sottotitoli' : langName(v); },
    values: function (x) { if (x.slangs === undefined || x.slangs === null) return []; var l = listOf(x.slangs); return l.length ? l : ['none']; },
    opts: function (pool) { return byCount(countBy(pool, function (x) { return listOf(x.slangs); })).concat(['none']); },
    has: function (all) { return all.some(function (x) { return x.slangs; }); } },
  { key: 'seasons', label: 'Stagioni', all: 'Tutte', names: { '1': 'Una stagione (miniserie)', '2': 'Da 2 a 4 stagioni', '5': '5 stagioni o più' },
    values: function (x) { return x.kind !== 'show' || !x.seasons_count ? [] : [x.seasons_count === 1 ? '1' : x.seasons_count < 5 ? '2' : '5']; },
    opts: fixed({ '1': 1, '2': 1, '5': 1 }), has: function (all) { return all.some(function (x) { return x.kind === 'show'; }); } },
  { key: 'avail', label: 'Disco', all: 'Tutti', names: { on: 'Pronti da guardare', off: 'Su un disco scollegato' },
    values: function (x) { return [x.offline ? 'off' : 'on']; }, opts: fixed({ on: 1, off: 1 }),
    has: function (all) { return all.some(function (x) { return x.offline; }); } },
  { key: 'director', label: 'Regia', all: 'Tutti', values: directorsOf,
    opts: function (pool) { return byCount(countBy(pool, directorsOf)); } },
  { key: 'actor', label: 'Attore', all: 'Tutti', values: function (x) { return x.actors || []; },
    opts: function (pool) { return byCount(countBy(pool, function (x) { return x.actors || []; })).slice(0, 300); } }
];
var FILTER_KEYS = FILTERS.map(function (f) { return f.key; });
function filterDef(key) { return FILTERS.filter(function (f) { return f.key === key; })[0]; }
function filterName(f, v) { return f.name ? f.name(v) : f.names ? (f.names[v] && f.names[v].label) || f.names[v] || v : v; }
// I valori scelti stanno nell'indirizzo separati da «|» (es. genre=Commedia|Animazione)
function picked(q, key) { return q[key] ? String(q[key]).split('|').filter(Boolean) : []; }

function filterMatch(f, x, vals) {
  if (f.min) return f.test(x, vals[0]);
  var have = f.values(x);
  for (var i = 0; i < vals.length; i++) if (have.indexOf(vals[i]) >= 0) return true;
  return false;
}

function libraryFilter(list, q) {
  var active = FILTERS.map(function (f) { return [f, picked(q, f.key)]; }).filter(function (p) { return p[1].length; });
  if (!active.length) return list;
  return list.filter(function (x) {
    for (var i = 0; i < active.length; i++) if (!filterMatch(active[i][0], x, active[i][1])) return false;
    return true;
  });
}

function librarySort(list, sort) {
  var when = function (x) { return x.latest || x.added_at || 0; };
  var len = function (x) { return x.kind === 'show' ? x.ep_duration : x.duration; };
  var by = {
    added: function (a, b) { return when(b) - when(a); },
    year_desc: function (a, b) { return (b.year || 0) - (a.year || 0); },
    year_asc: function (a, b) { return (a.year || 9999) - (b.year || 9999); },
    rating: function (a, b) { return voteOf(b) - voteOf(a); },
    imdb: function (a, b) { return (b.imdb_rating || 0) - (a.imdb_rating || 0); },
    frc: function (a, b) { return frcOf(b) - frcOf(a); },
    duration: function (a, b) { return (len(a) || 1e9) - (len(b) || 1e9); },
    duration_desc: function (a, b) { return (len(b) || 0) - (len(a) || 0); }
  }[sort];
  var way = sort === 'title_desc' ? -1 : 1;
  // Senza un altro ordine, o a pari merito, vale il titolo (preparato una volta: rifarlo a ogni
  // confronto, con mille film, blocca le TV lente)
  return list.map(function (x) { return { x: x, title: titleKey(x) }; }).sort(function (a, b) {
    return by && by(a.x, b.x) || (a.title < b.title ? -way : a.title > b.title ? way : 0);
  }).map(function (r) { return r.x; });
}

// Intestazione della raccolta aperta: lo stesso quadratino del menu, il nome
// e sotto un riassunto (di chi è, quanti titoli, quanti ancora da vedere)
function libHeader(lib, parts, hint) {
  return '<div class="toolbar libhead"><i class="avatar" aria-hidden="true">' +
    esc(initials(lib.name)) + '</i><div class="libtitle"><h1>' + esc(lib.name) + '</h1>' +
    (parts.length ? '<p class="libmeta">' + parts.join('<i class="sep">·</i>') + '</p>' : '') +
    (hint ? '<p class="hint">' + HINT + '</p>' : '') + '</div></div>';
}

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

async function libraryPage(id) {
  var lib = libById(id);
  if (!lib) { await loadLibs(true); lib = libById(id); }
  if (!lib) throw new Error('Questa raccolta non esiste più.');
  var q = parseQuery(location.hash);
  var all = await cached('/libraries/' + lib.id + '/items');
  if (!all.length && guestHere()) {
    return '<div class="page">' + libHeader(lib, []) + '<div class="empty"><p>In questa raccolta non c\'è ancora nessun titolo.</p></div></div>';
  }
  if (!all.length) {
    return '<div class="page">' + libHeader(lib, lib.folders.length ? [] : ['nessuna cartella']) + '<div class="empty">' +
      (lib.folders.length
        ? '<p>In questa raccolta non c\'è ancora nessun titolo. Se hai appena aggiunto una cartella, aspetta che BunkerPlex finisca di leggerla.</p>'
        : '<p>Questa raccolta non ha ancora cartelle: aggiungine una per riempirla.</p>') +
      '<p id="scanmsg"></p><div class="actions">' +
      '<a class="btn primary f" href="#/browse/' + lib.id + '" data-key="add-folder">+ Aggiungi una cartella</a>' +
      '<button class="btn f" data-act="scan" data-key="scan">Aggiorna adesso</button></div></div></div>';
  }
  cache['lib' + lib.id] = all;
  var list = librarySort(libraryFilter(all, q), q.sort || 'title');
  var mixed = all.some(function (x) { return x.kind === 'show'; }) && all.some(function (x) { return x.kind === 'movie'; });

  function fbtn(key, label, value, active) {
    return '<button class="filter f' + (active ? ' active' : '') + '" data-act="filter" data-arg="' + lib.id + ':' + key +
      '" data-key="filter-' + key + '"><span>' + label + '</span><b>' + esc(value) + '</b></button>';
  }

  var hasFilters = FILTER_KEYS.some(function (k) { return q[k]; });
  var byTitle = !q.sort || q.sort === 'title';
  cache.libView = { id: lib.id, list: list };
  // Riassunto: con i filtri attivi prima quanti ne restano, poi il totale diviso per tipo
  var nMovies = 0, nShows = 0, nTodo = 0;
  all.forEach(function (x) {
    if (x.kind === 'show') nShows++; else nMovies++;
    if (!x.watched) nTodo++;
  });
  var parts = [];
  if (list.length !== all.length) parts.push('<b>' + plural(list.length, 'titolo', 'titoli') + ' coi filtri</b> su ' + all.length);
  else if (!mixed) parts.push(nShows ? plural(nShows, 'serie TV', 'serie TV') : plural(nMovies, 'film', 'film'));
  if (mixed && list.length === all.length) parts.push(plural(nMovies, 'film', 'film'), plural(nShows, 'serie TV', 'serie TV'));
  if (nTodo && nTodo < all.length) parts.push(nTodo + ' da vedere');
  else if (!nTodo) parts.push('tutto già visto');
  // Due file ben distinte: sopra le azioni (pulsanti con icona), sotto i filtri (capsule)
  var tools = (list.length > 1 ? '<button class="btn tool f" data-act="lucky" data-key="lib-lucky">' + IC.shuffle + 'Titolo a caso</button>' : '') +
    (byTitle && (list.length > 30 || q.da) ? '<button class="btn tool f" data-act="filter" data-arg="' + lib.id + ':da" data-key="lib-letters">' + IC.az + 'Vai alla lettera</button>' : '') +
    (guestHere() ? '' : '<button class="btn tool f" data-act="refreshmenu" data-arg="' + lib.id + '" data-key="lib-refresh">' + IC.refresh + 'Aggiorna</button>');
  // I filtri attivi vengono per primi, subito dopo «Azzera filtri»: sul telefono la fila
  // scorre di lato e cosi' quello che si e' scelto resta sempre in vista
  var pills = FILTERS.filter(function (f) { return !f.has || f.has(all, mixed) || picked(q, f.key).length; }).map(function (f) {
    var vals = picked(q, f.key);
    var value = !vals.length ? f.all : filterName(f, vals[0]) + (vals.length > 1 ? ' +' + (vals.length - 1) : '');
    return [vals.length > 0, fbtn(f.key, f.label, value, vals.length > 0)];
  });
  pills = (hasFilters ? '<button class="filter clear f" data-act="clearfilters" data-arg="' + lib.id + '" data-key="filter-clear">' + IC.close + '<b>Azzera filtri</b></button>' : '') +
    pills.filter(function (x) { return x[0]; }).concat(pills.filter(function (x) { return !x[0]; }))
      .map(function (x) { return x[1]; }).join('');
  var html = '<div class="page">' + libHeader(lib, parts, true) +
    (tools ? '<div class="libtools">' + tools + '</div>' : '') +
    '<div class="filters" role="group" aria-label="Filtri">' +
    fbtn('sort', 'Ordina', SORTS[q.sort || 'title'], !!q.sort && q.sort !== 'title') +
    '<i class="fsep" aria-hidden="true"></i>' + pills + '</div>';
  html += list.length
    ? gridHtml(list, 'lib')
    : '<div class="empty"><h2>Nessun risultato</h2><p>Nessun titolo corrisponde ai filtri scelti.</p></div>';
  return html + '</div>';
}

// "Scegli tu": un titolo a caso tra quelli a schermo, preferendo i non visti
function lucky() {
  var v = cache.libView;
  if (!v || !v.list.length) return;
  var pool = v.list.filter(function (x) { return !x.watched; });
  if (!pool.length) pool = v.list;
  var x = pool[Math.floor(Math.random() * pool.length)];
  location.hash = x.kind === 'show' ? '#/show/' + x.id : '#/item/' + x.id;
}

// «Vai alla lettera»: con mille titoli, dal telecomando si arriva subito alla R. L'elenco riparte
// da li', come con un filtro: tenere in pagina anche i mille di prima ferma le TV lente per secondi
function openLetters(pool, now, onPick) {
  var has = {}, start = '';
  pool.forEach(function (x) { has[letterOf(x)] = 1; });
  modalState = { options: [], onPick: onPick, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet"><h3>Vai alla lettera</h3><div class="letters">' +
    '#ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(function (c) {
      if (has[c]) start = start || c;       // la prima che c'e' e' l'elenco intero
      return '<button class="letter' + (has[c] ? ' f" data-act="letter" data-arg="' + (c === start ? '' : c) + '"' : '" disabled') + '>' + c + '</button>';
    }).join('') + '</div></div>';
  modal.hidden = false;
  var first = modal.querySelector(now ? '.f[data-arg="' + now + '"]' : '.f');
  if (first) first.focus();
}

function openFilter(arg) {
  var parts = arg.split(':'), libId = parts[0], key = parts[1];
  var q = parseQuery(location.hash);
  var all = cache['lib' + libId] || [];
  function apply(value) {
    q[key] = value;
    var target = '#/lib/' + libId + buildQuery(q);
    // Il fuoco resta sul filtro appena cambiato; con una lettera va al primo titolo, e la pagina riparte dall'alto
    focusMemory[target] = key === 'da' ? '' : 'filter-' + key;
    if (key === 'da') scrollMemory[target] = shownMemory[target] = 0;
    if (target === location.hash) render(); else location.replace(target);
  }
  if (key === 'sort') {
    openPicker('Ordina per', Object.keys(SORTS).map(function (k) { return { value: k === 'title' ? '' : k, label: SORTS[k] }; }),
      q.sort || '', apply);
    return;
  }
  var f = filterDef(key);
  if (!f) return;
  // I conteggi tengono conto degli altri filtri gia' attivi
  var others = {};
  Object.keys(q).forEach(function (k) { if (k !== key) others[k] = q[k]; });
  var pool = libraryFilter(all, others);
  if (key === 'da') { openLetters(pool, q.da, apply); return; }
  var cur = picked(q, key);
  var opts = f.opts(pool).map(function (v) {
    var n = 0;
    pool.forEach(function (x) { if (filterMatch(f, x, [v])) n++; });
    return { value: v, label: filterName(f, v), count: n };
  });
  cur.forEach(function (v) {   // una scelta che coi filtri di adesso non c'e' piu' resta in elenco, per toglierla
    if (!opts.some(function (o) { return o.value === v; })) opts.unshift({ value: v, label: filterName(f, v), count: 0 });
  });
  if (f.min) {   // una soglia: si sceglie un valore solo
    opts.unshift({ value: '', label: f.all, count: pool.length });
    openPicker(f.label === 'Voto' ? 'Voto minimo' : f.label, opts, cur[0] || '', apply);
    return;
  }
  openMulti(f.label, opts, cur, function (vals) { if (vals.join('|') !== cur.join('|')) apply(vals.join('|')); });
}

// Scelta di piu' valori: OK (o clic) accende e spegne, «Mostra» applica.
// Anche Indietro applica quello che si e' scelto: non si perde niente.
function openMulti(title, options, current, onApply) {
  modal.classList.remove('corner', 'friendsnow');
  var sel = current.slice();
  modalState = { options: options, multi: sel, returnFocus: document.activeElement, onPick: function () {},
    onClose: function () { onApply(sel); } };
  function body() {
    return options.map(function (o, i) {
      var on = sel.indexOf(o.value) >= 0;
      return '<button class="opt f' + (on ? ' sel' : '') + '" data-act="mopt" data-arg="' + i + '" data-key="mopt-' + i + '">' +
        '<span class="box' + (on ? ' on' : '') + '">' + (on ? IC.check : '') + '</span>' + esc(o.label) +
        (o.count !== undefined ? '<small>' + o.count + '</small>' : '') + '</button>';
    }).join('');
  }
  modal.innerHTML = '<div class="sheet multi"><h3>' + esc(title) + '<small>puoi sceglierne più di uno</small></h3>' +
    '<div class="opts">' + body() + '</div><div class="sheetbar">' +
    '<button class="btn f" data-act="mclear" data-key="mclear">Nessuno</button>' +
    '<button class="btn primary f" data-act="mdone" data-key="mdone">Mostra</button></div></div>';
  modal.hidden = false;
  modalState.redraw = function () {
    var focus = document.activeElement && document.activeElement.getAttribute('data-key');
    var box = modal.querySelector('.opts'), top = box.scrollTop;
    box.innerHTML = body();
    box.scrollTop = top;
    var el = focus && modal.querySelector('[data-key="' + focus + '"]');
    if (el) el.focus();
  };
  var first = modal.querySelector('.opt.sel') || modal.querySelector('.opt');
  if (first) first.focus();
}

Object.assign(actions, {
  filter: openFilter,
  clearfilters: function (libId) {
    var q = parseQuery(location.hash), target = '#/lib/' + libId + buildQuery({ sort: q.sort });
    focusMemory[target] = 'filter-sort';
    location.replace(target);
  },
  mopt: function (arg) {
    var st = modalState;
    if (!st || !st.multi) return;
    var v = st.options[+arg].value, i = st.multi.indexOf(v);
    if (i >= 0) st.multi.splice(i, 1); else st.multi.push(v);
    st.redraw();
  },
  mclear: function () {
    var st = modalState;
    if (!st || !st.multi) return;
    st.multi.length = 0;
    closeModal();
  },
  mdone: function () { closeModal(); },
  letter: function (c) { var pick = modalState.onPick; closeModal(true); pick(c); },
  lucky: lucky
});
