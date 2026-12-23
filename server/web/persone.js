// ---------------------------------------------------------------- statistiche
// Quanto e cosa guardi, e i tuoi amici: le tiene il servizio account (su qualsiasi
// server si guardi). Gli amici le vedono solo se mostri loro cosa guardi.
var STATS_PERIODS = [[7, '7 giorni'], [30, '30 giorni'], [365, 'Un anno'], [0, 'Da sempre']];
var WEEKDAYS = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'];
var MONTHS = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
if (!cache.stats) cache.stats = { days: 30, user: 0 };

function statDur(s, long) {
  s = Math.round(s || 0);
  if (s < 60) return s ? 'meno di un minuto' : '0 min';
  var m = Math.round(s / 60), h = Math.floor(m / 60);
  if (!h) return m + ' min';
  if (h >= 100 || !long && h >= 10) return h + ' h';
  return h + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
}

function statBars(list, labels, title, cls) {
  var max = Math.max.apply(null, list.map(function (x) { return x.secs; }).concat([1]));
  return '<div class="stchart ' + (cls || '') + '" role="img" aria-label="' + esc(title) + '">' + list.map(function (x, i) {
    var h = x.secs ? Math.max(3, Math.round(x.secs / max * 100)) : 0;
    return '<div class="stcol" title="' + esc(x.label + ': ' + statDur(x.secs, true)) + '"><div class="stbarbox"><i style="height:' + h + '%"></i></div>' +
      '<small>' + (labels(i, x) || '&nbsp;') + '</small></div>';
  }).join('') + '</div>';
}

function statList(list, unit) {
  if (!list.length) return '<p class="kvnote">Ancora niente in questo periodo.</p>';
  var max = Math.max.apply(null, list.map(function (x) { return x.secs; }).concat([1]));
  return '<ol class="strank">' + list.map(function (x) {
    return '<li><div class="stline"><b>' + esc(x.title || x.name) + '</b><span>' + statDur(x.secs) + (unit ? unit(x) : '') + '</span></div>' +
      '<div class="sttrack"><i style="width:' + Math.max(2, Math.round(x.secs / max * 100)) + '%"></i></div></li>';
  }).join('') + '</ol>';
}

function statSeries(st) {
  var daily = st.days && st.days <= 31;
  var list = st.series.map(function (p) {
    var lab;
    if (daily) {
      var d = new Date(p.k + 'T12:00:00Z');
      lab = WEEKDAYS[(d.getUTCDay() + 6) % 7] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
    } else lab = MONTHS[+p.k.slice(5, 7) - 1] + ' ' + p.k.slice(0, 4);
    return { secs: p.secs, label: lab };
  });
  var every = list.length > 12 ? Math.ceil(list.length / 8) : 1;
  return statBars(list, function (i, x) {
    if ((list.length - 1 - i) % every) return '';
    return daily ? x.label.split(' ').slice(1, 2).join(' ') + (list.length <= 7 ? ' ' + x.label.split(' ')[0] : '') : x.label.split(' ')[0];
  }, 'Tempo guardato nel periodo', 'wide');
}

async function statsPage(uid) {
  var other = uid && (!C.user || +uid !== C.user.id);
  if (other && !adminHere()) { location.replace('#/stats'); return ''; }
  if (other) cache.adminTab = 'stats';     // «‹ Plancia» torna sulle statistiche
  if (!other && (!CENTRAL || !C.token)) {
    return '<div class="page"><div class="panel"><h1>Statistiche</h1><p>Le statistiche stanno nel tuo account BunkerPlex: aprile dall\'app o da ' +
      'bunkerplex-account.bunkerplex.workers.dev dopo essere entrato.</p></div></div>';
  }
  var q = cache.stats;
  var res;
  try {
    res = [other ? await admCall('GET', '/stats?days=' + q.days + '&user=' + uid, '/admin/stats/' + uid + '?days=' + q.days)
      : await cloud('GET', '/stats?days=' + q.days)];
  } catch (e) {
    return '<div class="page"><div class="panel"><h1>Statistiche</h1><p>' + esc(e.message) + '</p></div></div>';
  }
  var st = res[0];
  var me = st.user.me;
  var periods = STATS_PERIODS.map(function (p) {
    var on = p[0] === st.days;
    return '<button class="chip f' + (on ? ' on' : '') + '"' + (on ? ' aria-pressed="true"' : '') + ' data-act="stperiod" data-arg="' + p[0] +
      '" data-key="st-p' + p[0] + '">' + p[1] + '</button>';
  }).join('');
  var head = (me ? '' : '<div class="actions stback"><a class="btn f" href="#/settings/admin" data-key="st-back">‹ Plancia · Statistiche</a>' +
      '<a class="btn f" href="#/settings/admin/u/' + st.user.id + '" data-key="st-card">Scheda di ' + esc(st.user.username) + '</a></div>') +
    '<div class="toolbar"><h1>' + (me ? 'Statistiche' : 'Statistiche di ' + esc(st.user.username)) + '</h1>' +
    '<div class="stperiods">' + periods + '</div></div>';
  var tiles = [[statDur(st.total, true), 'guardati'], [st.movies, st.movies === 1 ? 'film finito' : 'film finiti'],
    [st.episodes, st.episodes === 1 ? 'episodio finito' : 'episodi finiti'],
    [st.active_days, st.active_days === 1 ? 'giorno davanti allo schermo' : 'giorni davanti allo schermo']];
  var tileHtml = '<div class="sttiles">' + tiles.map(function (x) {
    return '<div class="sttile"><b>' + esc(String(x[0])) + '</b><span>' + x[1] + '</span></div>';
  }).join('') + '</div>';
  var empty = !st.total;
  var body;
  if (empty) {
    body = '<div class="panel"><p>' + (me ? 'Ancora niente da contare in questo periodo. Le statistiche si riempiono da sole mentre guardi film ' +
      'e serie, su qualsiasi server e dispositivo.' : esc(st.user.username) + ' non ha guardato niente in questo periodo.') + '</p></div>';
  } else {
    var hours = st.hours.map(function (s, h) { return { secs: s, label: 'Dalle ' + h + ' alle ' + (h + 1) }; });
    var wd = st.weekdays.map(function (s, i) { return { secs: s, label: WEEKDAYS[i] }; });
    body = '<div class="panel stwide"><h2>Andamento</h2>' + statSeries(st) + '</div>' +
      '<div class="stgrid">' +
      '<div class="panel"><h2>Serie più guardate</h2>' + statList(st.shows, function (x) {
        return x.episodes ? ' · ' + x.episodes + (x.episodes === 1 ? ' episodio' : ' episodi') : '';
      }) + '</div>' +
      '<div class="panel"><h2>Film</h2>' + statList(st.films, function (x) { return x.done ? ' · finito' : ''; }) + '</div>' +
      '<div class="panel"><h2>Generi</h2>' + statList(st.genres, function (x) {
        return ' · ' + Math.round(x.secs / Math.max(1, st.total) * 100) + '%';
      }) + '</div>' +
      '<div class="panel"><h2>Quando guardi</h2>' +
        statBars(hours, function (h) { return h % 6 ? '' : h + ':00'; }, 'Ore del giorno', 'hours') +
        statBars(wd, function (i, x) { return x.label; }, 'Giorni della settimana', 'week') + '</div>' +
      '</div>';
  }
  var foot = '';
  if (me) {
    var w = st.watched || {};
    foot = '<div class="panel stwide"><p>' + (st.since ? 'Le statistiche contano da ' + esc(new Date(st.since + 'T12:00:00Z').toLocaleDateString('it-IT',
      { day: 'numeric', month: 'long', year: 'numeric' })) + '. ' : '') +
      (w.movies || w.episodes ? 'Nel tuo account risultano visti in tutto ' + w.movies + ' film e ' + w.episodes + ' episodi. ' : '') +
      'Le statistiche sono solo tue: gli altri utenti vedono il tuo profilo (livello, titoli, visti di recente), non questi numeri.</p>' +
      '<div class="actions"><a class="btn f" href="#/utente/' + st.user.id + '" data-key="st-share">Il tuo profilo</a>' +
      (st.since ? '<button class="btn danger f" data-act="stclear" data-key="st-clear">Cancella le mie statistiche</button>' : '') + '</div></div>';
  }
  return '<div class="page wstats">' + head + tileHtml + body + foot + '</div>';
}

// ---- Plancia → Statistiche (16/12/2026): cosa fanno gli utenti, per l'amministratore.
// Filtri: periodo, ordine, nome, solo chi ha guardato. Tocchi una persona e vedi le sue
// statistiche complete (#/stats/<id>), come le vede lei.
var ADMST = { days: 30, sort: 'secs', q: '', active: false };
var ADMST_SORTS = [['secs', 'Tempo'], ['movies', 'Film'], ['episodes', 'Episodi'], ['last', 'Ultima visione'], ['name', 'Nome']];

function adminStatsHtml(d) {
  if (!d) return '<div class="panel"><p>Statistiche non disponibili.</p></div>';
  var t = d.totals || {};
  var chips = function (list, cur, act) {
    return list.map(function (p) {
      var on = String(p[0]) === String(cur);
      return '<button class="chip f' + (on ? ' on' : '') + '"' + (on ? ' aria-pressed="true"' : '') + ' data-act="' + act + '" data-arg="' + p[0] +
        '" data-key="' + act + '-' + p[0] + '">' + p[1] + '</button>';
    }).join('');
  };
  var filters = '<div class="panel admstf">' +
    '<div class="admstrow"><span class="admstl">Periodo</span><div class="stperiods">' + chips(STATS_PERIODS, d.days, 'admstdays') + '</div></div>' +
    '<div class="admstrow"><span class="admstl">Ordina per</span><div class="stperiods">' + chips(ADMST_SORTS, ADMST.sort, 'admstsort') + '</div></div>' +
    '<div class="admstrow"><span class="admstl">Cerca</span><div class="joined"><input class="field f" id="admstq" data-key="admstq" data-enter="admstfind" ' +
      'placeholder="Nome dell\'utente" value="' + esc(ADMST.q) + '"><button class="btn f" data-act="admstfind" data-arg="1" data-key="admstfind">Filtra</button></div>' +
      '<button class="chip f' + (ADMST.active ? ' on' : '') + '" data-act="admstactive" data-key="admstactive">Solo chi ha guardato</button></div></div>';
  var tiles = '<div class="sttiles">' + [[statDur(t.secs || 0, true), 'guardati da tutti'], [(t.active || 0) + ' su ' + (t.users || 0), 'utenti che hanno guardato'],
    [t.movies || 0, 'film finiti'], [t.episodes || 0, 'episodi finiti'], [t.online || 0, 'online adesso']].map(function (x) {
    return '<div class="sttile"><b>' + esc(String(x[0])) + '</b><span>' + x[1] + '</span></div>';
  }).join('') + '</div>';
  var q = ADMST.q.trim().toLowerCase();
  var list = (d.users || []).filter(function (u) {
    return (!q || u.username.toLowerCase().indexOf(q) >= 0) && (!ADMST.active || u.secs > 0);
  });
  list.sort(function (a, b) {
    var k = ADMST.sort;
    if (k === 'name') return a.username.localeCompare(b.username);
    if (k === 'last') return String(b.last || '').localeCompare(String(a.last || '')) || b.secs - a.secs;
    return (b[k] || 0) - (a[k] || 0) || b.secs - a.secs || a.username.localeCompare(b.username);
  });
  var max = Math.max.apply(null, list.map(function (u) { return u.secs; }).concat([1]));
  var rows = list.map(function (u) {
    var bits = [u.movies + ' film', u.episodes + ' episodi', u.days + (u.days === 1 ? ' giorno' : ' giorni')];
    return '<a class="admstu f' + (u.disabled ? ' off' : '') + '" href="#/stats/' + u.id + '" data-key="admstu-' + u.id + '">' +
      '<span class="admstwho">' + face(u.username, 'mid') + '<span><b>' + esc(u.username) + '</b>' +
        (u.online ? '<small class="admston"><i class="odot"></i>online adesso</small>'
          : '<small>' + (u.seen ? 'nell\'app ' + ago(u.seen) : 'mai entrato') + '</small>') + '</span></span>' +
      '<span class="admstnum"><b>' + (u.secs ? statDur(u.secs) : '—') + '</b><span class="sttrack"><i style="width:' + (u.secs ? Math.max(2, Math.round(u.secs / max * 100)) : 0) + '%"></i></span>' +
        '<small>' + bits.join(' · ') + '</small></span>' +
      '<span class="admstlast"><small>Ultima visione</small><b>' + (u.last ? socialWhen(u.last) : '—') + '</b>' +
        (u.top ? '<small>Più visto: ' + esc(u.top) + '</small>' : '') + '</span>' + CHEVRON + '</a>';
  }).join('');
  var hours = (d.hours || []).map(function (s, h) { return { secs: s, label: 'Dalle ' + h + ' alle ' + (h + 1) }; });
  var empty = !t.secs;
  return filters + tiles +
    '<div class="panel stwide"><h2>Utenti <small>' + list.length + (list.length === 1 ? ' persona' : ' persone') + ' · tocca per le statistiche complete</small></h2>' +
      (rows ? '<div class="admstlist">' + rows + '</div>' : '<p class="kvnote">Nessuno con questi filtri.</p>') + '</div>' +
    (empty ? '' : '<div class="panel stwide"><h2>Andamento</h2>' + statSeries({ days: d.days, series: d.series || [] }) + '</div>' +
      '<div class="stgrid"><div class="panel"><h2>I più visti da tutti</h2>' + statList(d.titles || [], function (x) {
        return ' · ' + x.viewers + (x.viewers === 1 ? ' persona' : ' persone');
      }) + '</div><div class="panel"><h2>Quando si guarda</h2>' + statBars(hours, function (h) { return h % 6 ? '' : h + ':00'; }, 'Ore del giorno', 'hours') + '</div></div>');
}

Object.assign(actions, {
  admstdays: function (arg) { ADMST.days = +arg; cache.stats.days = +arg; render(); },
  admstsort: function (arg) { ADMST.sort = arg; render(); },
  admstactive: function () { ADMST.active = !ADMST.active; render(); },
  admstfind: function () { var el = document.getElementById('admstq'); ADMST.q = el ? el.value : ''; render(); },
  stperiod: function (arg) { cache.stats.days = +arg; render(); },
  stclear: function () {
    confirmBox('Cancellare tutte le tue statistiche di visione? Visti e punti di ripresa restano.', 'Sì, cancella', function () {
      cloud('DELETE', '/stats').then(function () { toast('Statistiche cancellate'); render(); }, function (e) { toast(e.message); });
    });
  }
});

// ---- Amici (15/12/2026): tutti gli account sono amici di tutti. «Attività» = cosa
// stanno guardando adesso e cosa hanno finito di vedere, «Persone» =
// tutti gli account col loro livello; ogni nome porta al profilo (#/utente/<id>) con
// livello, titoli, visti di recente, film e serie viste. Tutto dal servizio account.
// Si entra in Utenti sempre su Persone; Attività solo se la si sceglie (resta scelta
// finché si va e si torna da un profilo)
var SOCIAL = { tab: 'people' };
window.addEventListener('hashchange', function () {
  if (!/^#\/(utenti|amici|utente\/\d+)(\?|$)/.test(location.hash)) SOCIAL.tab = 'people';
});

function socialOn() { return !!(CENTRAL && C.token); }

// «oggi alle 21», «ieri alle 2», «12 dic»
function socialWhen(day, hour) {
  var d = new Date(day + 'T12:00:00');
  var today = new Date(); today.setHours(12, 0, 0, 0);
  var diff = Math.round((today - d) / 86400000);
  var at = hour != null ? ' alle ' + hour : '';
  if (diff <= 0) return 'oggi' + at;
  if (diff === 1) return 'ieri' + at;
  if (diff < 7) return diff + ' giorni fa';
  return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
}

function socialEps(e) {
  var eps = e.episodes || [];
  if (!eps.length) return '';
  var a = eps[0], b = eps[eps.length - 1];
  var one = function (x) { return x.season ? 'S' + x.season + ' E' + x.episode : ''; };
  if (eps.length === 1) return one(a);
  if (a.season && a.season === b.season && b.episode - a.episode === eps.length - 1) return one(a) + '–E' + b.episode;   // di fila: il numero si legge gia'
  return eps.length + ' episodi' + (a.season ? ' · ' + one(a) + (a.season === b.season ? '–E' + b.episode : '–' + one(b)) : '');
}

function socialNowLine(w) {
  var what = w.kind === 'episode' && w.show ? w.show + (w.season ? ' · S' + w.season + ' E' + w.episode : '') : w.title;
  return (w.paused ? 'in pausa: ' : 'sta guardando ') + '<b>' + esc(what || '') + '</b>' + (w.server ? ' <small>su ' + esc(w.server) + '</small>' : '');
}

function socialArt(e, key) {
  var k = e.tmdb ? (e.kind === 'show' ? 's' : 'm') + e.tmdb : '';
  var art = e.poster ? '<img loading="lazy" decoding="async" src="' + esc(e.poster) + '" alt="" onerror="this.style.display=\'none\'">'
    : '<span class="ph">' + esc(e.title || '') + '</span>';
  if (!k) return '<span class="soart" style="--h:' + hue(e.title || '') + '">' + art + '</span>';
  cardData[key] = { k: k, title: e.title, year: e.year, kind: e.kind };
  return '<button class="soart f" style="--h:' + hue(e.title || '') + '" data-act="socopen" data-arg="' + esc(key) + '" data-key="' + esc(key) + '" aria-label="Apri ' + esc(e.title) + '">' + art + '</button>';
}

function socialEvent(e, i, solo) {
  var who = e.user;
  var what = e.kind === 'show' ? 'ha visto ' + ((e.episodes || []).length > 1 ? 'episodi di ' : 'un episodio di ') : 'ha visto ';
  return '<div class="soev" data-ev="' + esc(e.id) + '">' + socialArt(e, 'soe' + i) + '<div class="sotxt">' +
    (solo ? '' : '<a class="sowho f" href="#/utente/' + who.id + '" data-key="sow-' + i + '">' + face(who.username, '', who.avatar) + '<b>' + esc(who.username) + (who.me ? ' (tu)' : '') + '</b></a>') +
    '<p>' + what + '<b>' + esc(e.title || '') + '</b>' + (e.year ? ' <small>(' + e.year + ')</small>' : '') + '</p>' +
    '<small>' + [socialEps(e), socialWhen(e.day, e.hour)].filter(Boolean).join(' · ') + '</small></div></div>';
}

// Il colore del grado (Spettatore, Appassionato, Cinefilo, Veterano, Maestro, Leggenda)
function socialTier(rank) {
  return { Spettatore: 1, Appassionato: 2, Cinefilo: 3, Veterano: 4, Maestro: 5, Leggenda: 6 }[rank] || 1;
}

// Una persona nella scheda Persone: foto con l'anello del livello, cosa fa, quanto ha visto
function socialPersonCard(x) {
  var w = (x.now || [])[0];
  var tier = socialTier(x.rank);
  var ring = x.hidden ? 0 : Math.round(Math.max(0.03, x.progress || 0) * 100);
  var status = x.hidden ? '<span class="sopst off">Non mostra cosa guarda</span>'
    : w ? '<span class="sopst live"><b class="sodotlive"></b>' + (w.paused ? 'In pausa · ' : '') +
        esc(w.kind === 'episode' && w.show ? w.show + (w.season ? ' · S' + w.season + ' E' + w.episode : '') : w.title || '') + '</span>'
    : !x.me && (C.online || []).indexOf(x.id) >= 0 ? '<span class="sopst live"><b class="sodotlive"></b>Online adesso</span>'
    : x.last ? '<span class="sopst">Ultima visione ' + socialWhen(x.last) + '</span>'
    : '<span class="sopst off">Ancora nessuna visione</span>';
  var stats = x.hidden ? '' : [x.movies ? x.movies + ' film' : '', x.episodes ? x.episodes + (x.episodes === 1 ? ' episodio' : ' episodi') : '',
    x.servers ? (x.servers === 1 ? '1 server' : x.servers + ' server') : ''].filter(Boolean).join(' · ');
  return '<a class="sopcard f t' + tier + (x.me ? ' me' : '') + (w ? ' on' : '') + (x.hidden ? ' hid' : '') + '" href="#/utente/' + x.id + '" data-key="sop-' + x.id + '" style="--h:' + hue(x.username) + '">' +
    '<span class="sopring" style="--p:' + ring + '%">' + face(x.username, 'big', x.avatar) + '</span>' +
    '<span class="sopname">' + esc(x.username) + (x.me ? '<i class="sopme">Tu</i>' : '') + '</span>' +
    (x.bio ? '<span class="sopbio">' + esc(x.bio) + '</span>' : '') +
    status +
    '<span class="sopfoot">' + (x.level ? '<span class="soptier">Liv. ' + x.level + ' · ' + esc(x.rank || '') + '</span>' : '') +
      (stats ? '<small>' + stats + '</small>' : '') + '</span></a>';
}

function socialLevelPill(lv, rank) {
  return lv ? '<span class="solevel">Liv. ' + lv + ' · ' + esc(rank || '') + '</span>' : '';
}

async function socialPage() {
  if (!socialOn()) return '<div class="page"><div class="empty"><p>Gli utenti si vedono con il tuo account BunkerPlex.</p></div></div>';
  loadMyProfile();
  var tabs = [['people', 'Persone'], ['feed', 'Attività']].map(function (t) {
    var on = SOCIAL.tab === t[0];
    return '<button class="chip f' + (on ? ' on' : '') + '"' + (on ? ' aria-pressed="true"' : '') + ' data-act="soctab" data-arg="' + t[0] + '" data-key="soc-' + t[0] + '">' + t[1] + '</button>';
  }).join('');
  var head = '<div class="toolbar"><h1>Utenti</h1><div class="stperiods">' + tabs + '</div></div>';
  var body;
  if (SOCIAL.tab === 'people') {
    var p = (await cloud('GET', '/social/people')).people || [];
    // Tu per primo, poi chi sta guardando, poi chi ha visto qualcosa di recente, poi per livello
    p.sort(function (a, b) {
      var k = function (x) { return [x.me ? 0 : 1, (x.now || []).length ? 0 : 1, (C.online || []).indexOf(x.id) >= 0 ? 0 : 1, x.last ? 0 : 1]; };
      var ka = k(a), kb2 = k(b);
      for (var i = 0; i < 4; i++) if (ka[i] !== kb2[i]) return ka[i] - kb2[i];
      if ((a.last || '') !== (b.last || '')) return (b.last || '') < (a.last || '') ? -1 : 1;
      return ((b.level || 0) - (a.level || 0)) || a.username.localeCompare(b.username);
    });
    var watching = p.filter(function (x) { return !x.me && (x.now || []).length; }).length;
    var online = (C.online || []).length;
    body = '<p class="sopsum">' + (p.length === 1 ? '1 utente' : p.length + ' utenti') +
      (online ? ' · <b class="sodotlive"></b>' + online + ' online' : '') +
      (watching ? ' · ' + (watching === 1 ? '1 sta guardando' : watching + ' stanno guardando') : '') + '</p>' +
      '<div class="sopeople">' + p.map(socialPersonCard).join('') + '</div>';
  } else {
    var f = await cloud('GET', '/social/feed');
    var live = (f.now || []).map(function (w) {
      return '<a class="sonow f" href="#/utente/' + w.user.id + '" data-key="son-' + w.user.id + '-' + esc(w.title || '') + '">' + face(w.user.username, '', w.user.avatar) +
        '<span><b>' + esc(w.user.username) + (w.user.me ? ' (tu)' : '') + '</b> ' + socialNowLine(w) + '</span></a>';
    }).join('');
    var evs = (f.events || []).map(function (e, i) { return socialEvent(e, i); }).join('');
    body = (live ? '<section class="section"><h2>Adesso</h2><div class="sonowlist">' + live + '</div></section>' : '') +
      '<section class="section"><h2>Ultime visioni</h2>' + (evs ? '<div class="sofeed">' + evs + '</div>'
        : '<p class="sohint">Ancora niente: qui compaiono i film e gli episodi che gli altri finiscono di guardare.</p>') + '</section>';
  }
  var priv = C.user && C.user.share_activity === false
    ? '<p class="sohint">Hai nascosto cosa guardi: gli altri non vedono le tue visioni. <a class="link f" href="#/settings/friends" data-key="soc-priv">Cambia</a></p>' : '';
  return '<div class="page wstats social">' + head + priv + body + '</div>';
}

async function profilePage(id, evRaw) {
  if (!socialOn()) return '<div class="page"><div class="empty"><p>I profili si vedono con il tuo account BunkerPlex.</p></div></div>';
  // Da un vecchio avviso: quella visione, in evidenza
  var ev = '';
  try { ev = evRaw ? decodeURIComponent(evRaw) : ''; } catch (e) { ev = ''; }
  var html = await profileHtml(id);
  return { html: html, mount: function () {
    if (!ev) return;
    var el = [].filter.call(view.querySelectorAll('.soev[data-ev]'), function (x) { return x.getAttribute('data-ev') === ev; })[0];
    if (!el) return;
    el.classList.add('sofocus');
    el.scrollIntoView({ block: 'center' });
    var f = el.querySelector('.f');
    if (f) f.focus({ preventScroll: true });
  } };
}

async function profileHtml(id) {
  var p = await cloud('GET', '/social/users/' + id);
  var u = p.user;
  var srv = (p.servers || []).map(function (s) {
    return '<span class="pill' + (s.online === false ? '' : ' on') + '">' + esc(s.name) + (s.online === false ? ' · spento' : '') + '</span>';
  }).join('');
  var lv = p.level;
  if (u.me) { C.mp = { avatar: u.avatar || '', bio: u.bio || '' }; }
  var top = '<div class="panel who soprof">' + face(u.username, 'big', u.avatar) + '<div class="whotext"><h1>' + esc(u.username) + (u.me ? ' (tu)' : '') + '</h1>' +
    (u.bio ? '<p class="sobio">' + esc(u.bio) + '</p>' : '') +
    (lv ? '<p>' + socialLevelPill(lv.level, lv.rank) + '</p><div class="sttrack solvtrack" title="' + lv.xp + ' punti su ' + lv.next + '"><i style="width:' +
      Math.round(Math.min(1, lv.progress) * 100) + '%"></i></div><small class="sosub">' + lv.xp + ' punti · al livello ' + (lv.level + 1) + ' mancano ' + (lv.next - lv.xp) + '</small>' : '') +
    (srv ? '<p class="sosrv">Condivide: ' + srv + '</p>' : '') +
    (u.me ? '<div class="actions"><button class="btn primary f" data-act="profedit" data-key="profedit">Modifica profilo</button></div>' : '') + '</div></div>';
  if (u.hidden) {
    return '<div class="page wstats social">' + top + '<div class="panel stwide"><p>' + esc(u.username) + ' non mostra cosa guarda.</p></div></div>';
  }
  var c = p.counts || {};
  var tiles = '<div class="sttiles">' + [[c.movies, c.movies === 1 ? 'film visto' : 'film visti'], [c.episodes, c.episodes === 1 ? 'episodio visto' : 'episodi visti'],
    [c.shows, c.shows === 1 ? 'serie' : 'serie diverse']].map(function (x) {
    return '<div class="sttile"><b>' + (x[0] || 0) + '</b><span>' + x[1] + '</span></div>';
  }).join('') + '</div>';
  var now = (p.now || []).map(function (w) { return '<p class="sonowone">' + socialNowLine(w) + '</p>'; }).join('');
  var badges = (p.badges || []).map(function (b) {
    return '<div class="sobadge' + (b.got ? ' got' : '') + '" title="' + esc(b.desc) + '"><b>' + (b.got ? '★' : '☆') + ' ' + esc(b.name) + '</b><small>' + esc(b.desc) + '</small></div>';
  }).join('');
  var got = (p.badges || []).filter(function (b) { return b.got; }).length;
  var evs = (p.events || []).map(function (e, i) { return socialEvent(e, 'p' + i, true); }).join('');
  var grid = function (list, pre) {
    return '<div class="grid">' + list.map(function (x, i) {
      var key = pre + i;
      cardData[key] = { k: x.k, title: x.title, year: x.year, kind: x.kind };
      return '<button class="card poster f" data-act="socopen" data-arg="' + key + '" data-key="' + key + '" aria-label="' + esc(x.title) + '">' +
        '<div class="art" style="--h:' + hue(x.title) + '">' + (x.poster ? '<img loading="lazy" decoding="async" src="' + esc(x.poster) + '" alt="" onerror="this.style.display=\'none\'">'
          : '<span class="ph">' + esc(x.title) + '</span>') + '</div>' +
        '<div class="cap"><b>' + esc(x.title) + '</b><small>' + ([x.year || '', x.episodes ? x.episodes + (x.episodes === 1 ? ' episodio' : ' episodi') : ''].filter(Boolean).join(' · ') || '&nbsp;') + '</small></div></button>';
    }).join('') + '</div>';
  };
  return '<div class="page wstats social">' + top + tiles +
    (now ? '<div class="panel stwide"><h2>Adesso</h2>' + now + '</div>' : '') +
    '<div class="panel stwide"><h2>Titoli <small>' + got + ' su ' + (p.badges || []).length + '</small></h2><div class="sobadges">' + badges + '</div></div>' +
    (p.common && (p.common.movies || p.common.shows) ? '<section class="section"><h2>Visti da tutti e due<small>' +
      [p.common.movies ? p.common.movies + ' film' : '', p.common.shows ? p.common.shows + (p.common.shows === 1 ? ' serie' : ' serie') : ''].filter(Boolean).join(' e ') +
      ' in comune con te</small></h2>' + grid(p.common.titles || [], 'spc') + '</section>' : '') +
    '<section class="section"><h2>Visti di recente</h2>' + (evs ? '<div class="sofeed">' + evs + '</div>' : '<p class="sohint">Niente negli ultimi 90 giorni.</p>') + '</section>' +
    (p.movies && p.movies.length ? '<section class="section"><h2>Film visti</h2>' + grid(p.movies, 'spm') + '</section>' : '') +
    (p.shows && p.shows.length ? '<section class="section"><h2>Serie viste</h2>' + grid(p.shows, 'sps') + '</section>' : '') +
    (u.me ? '<div class="panel stwide"><p class="sohint">Gli altri vedono il tuo profilo e le tue visioni finché lasci acceso «Mostra agli altri cosa stai guardando».</p>' +
      '<div class="actions"><a class="btn f" href="#/settings/friends" data-key="soc-me-priv">Impostazioni → Utenti e privacy</a></div></div>' : '') +
    '</div>';
}

async function meProfileSave(patch) {
  var r = await cloud('PUT', '/me/profile', patch);
  C.mp = { avatar: r.avatar || '', bio: r.bio || '' };
  lastHtml = '';
  render();
}

function meProfileSheet() {
  var me = C.user || {}, mp = C.mp || {};
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet profsheet"><h3>Il tuo profilo</h3>' +
    '<div class="profpic">' + face(me.username || '', 'huge', mp.avatar) + '</div>' +
    '<div class="actions center">' + (TVLOOK ? '' : '<button class="btn f" data-act="profphoto" data-key="profphoto">' + (mp.avatar ? 'Cambia foto' : 'Aggiungi una foto') + '</button>') +
    (mp.avatar ? '<button class="btn f" data-act="profnophoto" data-key="profnophoto">Togli la foto</button>' : '') + '</div>' +
    (TVLOOK ? '<p class="secretnote">La foto si sceglie dal telefono o dal computer.</p>' : '') +
    '<label class="proflbl" for="profbio">Due parole su di te <small>(le vedono gli altri utenti)</small></label>' +
    '<textarea class="field f" id="profbio" data-key="profbio" maxlength="160" rows="2" placeholder="Es. Amo la fantascienza e le serie coreane">' + esc(mp.bio || '') + '</textarea>' +
    '<div class="actions"><button class="btn primary f" data-act="profsave" data-key="profsave">Salva</button>' +
    '<button class="btn f" data-act="closemodal" data-key="profclose">Chiudi</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
}

Object.assign(actions, {
  soctab: function (arg) { SOCIAL.tab = arg === 'feed' ? 'feed' : 'people'; render(); },
  // Dalla finestrella dell'icona Utenti: la pagina Utenti già sulla scheda scelta
  soctabgo: function (arg) {
    closeModal(true);
    SOCIAL.tab = arg === 'feed' ? 'feed' : 'people';
    if (location.hash === '#/utenti') render(); else location.hash = '#/utenti';
  },
  // Il tuo profilo: foto (ritagliata tonda, 256x256) e due righe su di te
  profedit: function () { meProfileSheet(); },
  profphoto: async function () {
    var data;
    try { data = await cPickImage({ w: 256, h: 256, round: true }); } catch (e) { meProfileSheet(); return; }
    try { await meProfileSave({ image: data }); toast('Foto aggiornata'); } catch (e) { toast(e.message); }
    meProfileSheet();
  },
  profnophoto: async function () {
    try { await meProfileSave({ image: null }); } catch (e) { toast(e.message); }
    meProfileSheet();
  },
  profsave: async function () {
    var el = document.getElementById('profbio');
    try { await meProfileSave({ bio: el ? el.value : '' }); closeModal(true); toast('Profilo salvato'); } catch (e) { toast(e.message); }
  },
  // Un titolo visto da un amico: qui se c'e', altrimenti sul primo server acceso che ce l'ha
  socopen: async function (key) {
    var i = cardData[key];
    if (!i) return;
    if (C.base) {
      var hit = (await api('/bytmdb?keys=' + i.k).catch(function () { return {}; }))[i.k];
      if (hit) { location.hash = (hit.kind === 'show' ? '#/show/' : '#/item/') + hit.id; return; }
    }
    var m = await cloud('POST', '/catalogs/match', { keys: [i.k], skip: C.sid || '' }).catch(function () { return { matches: {} }; });
    var on = ((m.matches || {})[i.k] || []).filter(function (w) { return w.online !== false; });
    if (on.length) { actions.recopen(on[0].sid + ':' + on[0].owner.id + ':' + i.k); return; }
    openPicker('«' + i.title + '» non è su nessun server acceso', [
      reqOn() ? { value: 'ask', label: 'Chiedilo a tutti' } : null,
      { value: 'watch', label: 'Aggiungi a «Da vedere»' },
      { value: 'no', label: 'Chiudi' }
    ].filter(Boolean), 'no', function (v) {
      if (v === 'ask') reqAsk({ k: i.k, title: i.title, year: i.year });
      if (v === 'watch') listToggle('watch', i, true).then(function () { toast('Aggiunto a «Da vedere»'); }, function (e) { toast(e.message); });
    });
  }
});
