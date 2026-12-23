// ---------------------------------------------------------------- Richieste (per tutti)

// Chiedere un film o una serie che non c'e': si cerca il titolo (TMDB, dal servizio
// account) e la richiesta la vedono tutti. Uno o piu' utenti la prendono in carico
// («Me ne occupo»); quando il titolo compare sul server di qualcuno la richiesta si
// chiude da sola e a chi l'ha chiesta arriva «<utente> ha inserito il titolo richiesto
// su <server>», con «Guarda» che apre quel server.
function reqOn() { return CENTRAL && !!C.token; }

function reqRow(r, mine) {
  var meId = C.user && C.user.id;
  var took = (r.takers || []).some(function (x) { return x.id === meId; });
  var tk = (r.takers || []).map(function (x) { return x.id === meId ? 'te' : x.name; });
  var who = mine ? 'Chiesta a tutti' : 'Chiesta da ' + r.from.name;
  var btns = '';
  if (mine && r.state === 'done' && r.where) {
    btns += '<button class="btn primary f" data-act="recopen" data-arg="' + esc(r.where.sid + ':' + r.where.owner + ':' + r.k) +
      '" data-key="rq-go' + r.id + '">' + IC.play + 'Guarda</button>';
  }
  if (mine) btns += '<button class="btn f" data-act="reqact" data-arg="' + r.id + ':cancel" data-key="rq-x' + r.id + '">' +
    (r.state === 'open' ? 'Annulla' : 'Togli') + '</button>';
  if (!mine && r.state === 'open' && !took) {
    btns += '<button class="btn primary f" data-act="reqact" data-arg="' + r.id + ':take" data-key="rq-tk' + r.id + '">' + IC.check + 'Me ne occupo</button>';
  }
  if (!mine && r.state === 'open' && took) {
    btns += '<button class="btn primary f" data-act="reqact" data-arg="' + r.id + ':done" data-key="rq-ok' + r.id + '">' + IC.check + 'L\'ho inserito</button>' +
      '<button class="btn f" data-act="reqact" data-arg="' + r.id + ':leave" data-key="rq-lv' + r.id + '">Lascio</button>';
  }
  var state = r.state === 'done'
    ? 'Inserito' + (r.by ? ' da ' + (r.by.id === meId ? 'te' : r.by.name) : '') + (mine && r.where ? ' su ' + r.where.name : '')
    : (tk.length ? 'Se ne occupa ' + tk.join(', ') : 'In attesa');
  return '<div class="result reqrow' + (r.state === 'open' ? '' : ' closed') + '">' +
    (r.poster ? '<img src="' + esc(r.poster) + '" alt="" loading="lazy">' : '<span class="noimg"></span>') +
    '<span><b>' + esc(r.title || 'Titolo') + '</b>' + (r.year ? ' (' + r.year + ')' : '') +
    '<p>' + esc(who) + ' · <span class="rqst ' + r.state + '">' + esc(state) + '</span></p>' +
    (r.note ? '<p class="rqnote">«' + esc(r.note) + '»</p>' : '') +
    '<span class="actions">' + btns + '</span></span></div>';
}

async function reqPage() {
  if (!reqOn()) return '<div class="page"><div class="empty"><p>Le richieste si usano con il tuo account BunkerPlex.</p></div></div>';
  var r = await cloud('GET', '/requests');
  cache.reqFriends = r.friends || [];
  var others = r.others || [];
  var meId = C.user && C.user.id;
  var mineTook = function (x) { return (x.takers || []).some(function (y) { return y.id === meId; }) || (x.by && x.by.id === meId); };
  var taken = others.filter(mineTook);
  var free = others.filter(function (x) { return !mineTook(x) && x.state === 'open'; });
  var ask = '<div class="panel"><h2>Chiedi un titolo</h2>' +
    '<p>Non trovi un film o una serie? Cercalo e chiedilo a tutti: chi può lo prende in carico e lo aggiunge al suo server. ' +
    'Quando arriva ti avvisiamo, con il nome di chi l\'ha inserito e del server.</p>' +
    (cache.reqFriends.length ? '' : '<p class="hint">Per ora nessun altro condivide un server: la richiesta resta in attesa finché qualcuno può aggiungerlo.</p>') +
    '<div class="inline"><input class="field f" id="rq" data-key="rq-input" data-enter="reqsearch" autocomplete="off" placeholder="Titolo del film o della serie" value="' +
    esc(cache.reqQuery || '') + '"><button class="btn primary f" data-act="reqsearch" data-key="rq-go">Cerca</button></div>' +
    '<div id="rqres" style="margin-top:1rem"></div></div>';
  var tk = taken.length ? '<section class="section"><h2>Te ne occupi tu' +
    '<small>si chiudono da sole quando aggiungi il titolo al tuo server</small></h2>' +
    taken.map(function (x) { return reqRow(x, false); }).join('') + '</section>' : '';
  var fr = free.length ? '<section class="section"><h2>Chieste dagli altri<small>' + free.length + ' in attesa</small></h2>' +
    free.map(function (x) { return reqRow(x, false); }).join('') + '</section>' : '';
  var sent = r.sent.length ? '<section class="section"><h2>Le tue richieste</h2>' +
    r.sent.map(function (x) { return reqRow(x, true); }).join('') + '</section>' : '';
  return {
    html: '<div class="page reqs"><div class="toolbar"><h1>Richieste</h1></div>' + tk + fr + ask + sent + '</div>',
    mount: function () { if (cache.reqQuery) { reqSearch(); cache.reqQuery = ''; } }
  };
}

async function reqSearch() {
  var input = document.getElementById('rq'), out = document.getElementById('rqres');
  if (!input || !input.value.trim()) return;
  out.innerHTML = '<p>Cerco…</p>';
  try {
    var res = (await cloud('GET', '/requests/search?q=' + encodeURIComponent(input.value.trim()))).results;
    cache.reqFound = {};
    out.innerHTML = res.length ? res.map(function (x) {
      cache.reqFound[x.k] = x;
      return '<button class="result f" data-act="reqpick" data-arg="' + x.k + '" data-key="rqr-' + x.k + '">' +
        (x.poster ? '<img src="' + esc(x.poster) + '" alt="">' : '<span class="noimg"></span>') +
        '<span><b>' + esc(x.title) + '</b>' + (x.year ? ' (' + x.year + ')' : '') + (x.kind === 'show' ? ' · Serie' : '') +
        '<p>' + esc(x.overview) + '</p></span></button>';
    }).join('') : '<p>Nessun risultato.</p>';
  } catch (e) {
    out.innerHTML = '<p>' + esc(e.message) + '</p>';
  }
}

// Un titolo da chiedere a tutti ({k, title, year}), con un messaggio facoltativo
function reqAsk(t) {
  nameBox('Chiedi «' + t.title + '» a tutti · un messaggio (se vuoi)', '', function (note) {
    return cloud('POST', '/requests', { k: t.k, title: t.title, year: t.year, note: note }).then(function () {
      toast('Richiesta mandata a tutti: ti avviso quando qualcuno lo inserisce');
      if (location.hash !== '#/richieste') location.hash = '#/richieste';
      else render();
    });
  }, { empty: true, max: 200, ok: 'Chiedi', placeholder: 'es. in italiano, se puoi' });
}

Object.assign(actions, {
  reqsearch: reqSearch,
  reqpick: function (k) { var t = (cache.reqFound || {})[k]; if (t) reqAsk(t); },
  reqask: function (key) { var i = cardData[key]; if (i) reqAsk({ k: i.k, title: i.title, year: i.year }); },
  reqfind: function () {
    var q = document.getElementById('q');
    cache.reqQuery = q ? q.value : '';
    location.hash = '#/richieste';
  },
  reqact: function (arg) {
    var p = String(arg).split(':');
    var go = function () {
      cloud('POST', '/requests/' + p[0], { act: p[1] }).then(function () {
        toast({ take: 'Te ne occupi tu: quando lo aggiungi al server si chiude da sola', leave: 'Lasciata agli altri',
          done: 'Fatto: gli arriva un avviso', cancel: 'Richiesta tolta' }[p[1]]);
        render();
      }, function (e) { toast(e.message); });
    };
    if (p[1] === 'leave') confirmBox('Lasciare la richiesta agli altri?', 'Sì, lascio', go);
    else go();
  }
});

// ---------------------------------------------------------------- Saghe

async function sagasPage() {
  var res = await Promise.all([cached('/collections'), api('/info')]);
  var all = res[0], i = res[1];
  if (!all.length) {
    return '<div class="page"><div class="toolbar"><h1>Collezioni</h1></div><div class="empty">' +
      '<p>Qui compaiono da sole le collezioni: quando in catalogo hai almeno due film della stessa serie ' +
      '(Harry Potter, Il Signore degli Anelli, Ritorno al futuro…) vengono riuniti e messi in ordine di uscita.</p>' +
      (i.tmdb ? '<p>Per ora nessuna collezione ha due film in catalogo. Dopo un aggiornamento ci vuole qualche minuto perché vengano riconosciute.</p>'
              : '<p>Le schede non sono ancora attive: arrivano da sole appena il server è collegato al tuo account e a Internet.</p>') +
      '<p id="scanmsg"></p><div class="actions">' +
      '<button class="btn f" data-act="scan" data-key="scan">Aggiorna adesso</button>' +
      '</div></div></div>';
  }
  return '<div class="page"><div class="toolbar"><h1>Collezioni</h1>' +
    '<span class="count">' + all.length + (all.length === 1 ? ' collezione' : ' collezioni') + '</span></div>' +
    gridHtml(all, 'sagas', focusMemory[location.hash]) + '</div>';
}

// ---------------------------------------------------------------- Da vedere e liste

// Le liste dell'account: «Da vedere» e quelle personali, con i titoli di tutti i server
async function listsPage() {
  var lists = await listsLoad(false);
  var here = await listsHere(lists);
  var watch = {};
  (lists[0] ? lists[0].items : []).forEach(function (i) { watch[i.k] = 1; });
  var empty = lists.every(function (l) { return !l.items.length; });
  var head = '<div class="toolbar"><h1>Le tue liste</h1>' +
    '<button class="btn f" data-act="listnew" data-key="listnew">' + IC.plus + 'Nuova lista</button></div>';
  var note = empty ? '<div class="empty"><p>Metti da parte film e serie per dopo: apri una scheda e premi <b>Da vedere</b>, oppure <b>Liste</b> per ' +
    'metterli in una lista tua (es. «Natale», «Serata film»). Le liste seguono il tuo account su ogni dispositivo, anche con i titoli dei server degli altri utenti.</p></div>' : '';
  var secs = lists.map(function (l) {
    var pre = 'l' + l.id;
    var title = '<a class="link f" href="#/lista/' + l.id + '" data-key="lt-' + l.id + '">' + esc(l.name) + '</a>';
    if (!l.items.length) {
      return l.id === 'watch' ? '' : '<section class="section"><h2>' + title + '<small>vuota</small></h2></section>';
    }
    return section(title, l.items.slice(0, 24).map(function (i) { return listCard(i, here, watch, pre); }),
      l.items.length + (l.items.length === 1 ? ' titolo' : ' titoli'));
  }).join('');
  return '<div class="page">' + head + note + secs + '</div>';
}

async function listPage(id) {
  var lists = await listsLoad(false);
  var l = lists.filter(function (x) { return String(x.id) === id; })[0];
  if (!l) { lists = await listsLoad(true); l = lists.filter(function (x) { return String(x.id) === id; })[0]; }
  if (!l) return '<div class="page"><div class="empty"><p>Questa lista non c\'è più.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/mylist" data-key="to-lists">Le tue liste</a></div></div></div>';
  var here = await listsHere([l]);
  var watch = {};
  (lists[0] ? lists[0].items : []).forEach(function (i) { watch[i.k] = 1; });
  var tools = l.id === 'watch' ? '' :
    '<button class="btn f" data-act="listrename" data-arg="' + l.id + '" data-key="lren">Rinomina</button>' +
    '<button class="btn f" data-act="listdel" data-arg="' + l.id + '" data-key="ldel">Togli la lista</button>';
  var n = l.items.length, off = l.items.filter(function (i) { return !here[i.k]; }).length;
  return '<div class="page"><div class="toolbar"><h1>' + esc(l.name) + '</h1>' +
    '<span class="count">' + n + (n === 1 ? ' titolo' : ' titoli') + (off ? ' · ' + off + ' su altri server' : '') + '</span>' + tools + '</div>' +
    (n ? '<div class="grid">' + l.items.map(function (i) { return listCard(i, here, watch, 'l' + l.id); }).join('') + '</div>'
       : '<div class="empty"><p>Lista vuota. Apri la scheda di un film o di una serie e premi <b>Liste</b> per aggiungerlo.</p></div>') +
    '</div>';
}

async function myListPage() {
  if (listsOn()) return listsPage();
  var all = await cached('/mylist');
  if (!all.length) {
    return '<div class="page"><div class="toolbar"><h1>Da vedere</h1></div><div class="empty">' +
      '<p>Qui trovi i film e le serie che metti da parte per dopo. Per aggiungerne uno apri la sua scheda e premi <b>Da vedere</b>' +
      (TVLOOK ? ', oppure tieni premuto OK sulla locandina.' : ', oppure usa il menu della locandina.') + '</p>' +
      '<div class="actions"><a class="btn primary f" href="#/home" data-key="to-home">Torna alla Home</a></div></div></div>';
  }
  return '<div class="page"><div class="toolbar"><h1>Da vedere</h1>' +
    '<span class="count">' + all.length + (all.length === 1 ? ' titolo' : ' titoli') + '</span></div>' +
    gridHtml(all, 'mine', focusMemory[location.hash]) + '</div>';
}

async function sagaPage(id) {
  var s = await cached('/collections/' + id);
  var up = s.up_next;
  var resume = up && up.position > 20 && !up.watched;
  var missing = (s.missing || []).map(function (m) { return esc(m.title) + (m.year ? ' (' + m.year + ')' : ''); });
  return '<header class="hero short">' + heroBg(s) + '<div class="in">' + cover(s) + '<div class="txt">' +
      '<h1>' + esc(s.title) + '</h1>' +
      metaLine([
        '<b class="lead">Collezione</b>',
        sagaYears(s), s.count + ' film' + (s.total > s.count ? ' su ' + s.total : ''), stars(s),
        s.unwatched ? s.unwatched + ' da vedere' : '<span class="okdot">' + IC.check + ' Vista</span>'
      ]) +
      '<p class="overview">' + esc(s.overview || '') + '</p>' +
      '<div class="actions">' +
        (up ? '<button class="btn primary f" data-act="play" data-arg="' + up.id + '" data-key="play">' + IC.play +
          (resume ? 'Riprendi ' : 'Riproduci ') + esc(up.title) + '</button>' : '') +
      '</div>' +
      (missing.length ? '<div class="fine">Ti ' + (missing.length === 1 ? 'manca' : 'mancano') + ': ' + missing.join(' · ') + '</div>' : '') +
    '</div></div></header>' +
    '<div class="grid">' + s.items.map(function (x) { return posterCard(x, 'saga'); }).join('') + '</div>';
}

// Generi piu' presenti in catalogo: sulla TV si sfoglia senza scrivere
function topGenres(all) {
  var map = countBy(all.map(function (e) { return e.x; }), function (x) { return x.genres || []; });
  return Object.keys(map).sort(function (a, b) { return map[b] - map[a] || norm(a).localeCompare(norm(b)); }).slice(0, 18);
}
