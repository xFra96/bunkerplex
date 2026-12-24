// ---------------------------------------------------------------- Attivita' (in alto a destra)
// Un solo posto per sapere cosa sta facendo il server e cosa va guardato: la
// lettura dei titoli in corso (con la sua percentuale), un aggiornamento, e le
// notifiche (richieste degli amici, cartelle non raggiungibili, account offline...).
// Ogni notifica porta all'area delle impostazioni che la risolve.

var act = { info: null, upd: null, lastUpd: 0, timer: 0, news: null, newsSign: '', seen: {}, seenAcct: {} };
try { act.seen = JSON.parse(localStorage.getItem('fpSeen')) || {}; } catch (e) { act.seen = {}; }

// Segnalazioni aperte: valgono per l'account (le tiene il servizio account, ogni dispositivo
// le vede uguali); qui restano anche in locale, per chi non e' collegato a un account.
function markSeen(keys) {
  keys = keys.filter(function (k) { return !act.seen[k] || !act.seenAcct[k]; });
  keys.forEach(function (k) { act.seen[k] = 1; });
  try { localStorage.setItem('fpSeen', JSON.stringify(act.seen)); } catch (e) { /* niente */ }
  return keys;
}

// Gli avvisi dell'account (letti e non letti) e le segnalazioni aperte dagli altri dispositivi.
// Nell'app li dice il servizio account, anche a chi e' ospite; sulla pagina del server il server
function acctNotices(notices, seen) {
  act.news = notices || [];
  act.seenAcct = {};
  (seen || []).forEach(function (k) { act.seen[k] = 1; act.seenAcct[k] = 1; });
}

function loadNotices() {
  var who = C.token;
  return cloud('GET', '/notices').then(function (r) {
    if (who === C.token) acctNotices(r.notices, r.seen);
  });
}

// Il servizio dice il segno degli avvisi (vedi live): si rileggono solo quando cambia
function noticesNow(sign) {
  if (act.news && sign === act.newsSign) return;
  loadNotices().then(function () { act.newsSign = sign; renderActivity(); }, function () { /* al prossimo giro */ });
}

// Lo stato del server appena letto, e le segnalazioni aperte qui che l'account non sa ancora
function serverInfo(i) {
  act.info = i;
  if (!CENTRAL) acctNotices(i.notices, i.notices_seen);
  if (!act.news || !noticesLinked() || act.seenSending || act.seenOff) return;
  var mine = activityState().notes.filter(function (n) { return act.seen[n.key] && !act.seenAcct[n.key]; })
    .map(function (n) { return n.key; });
  if (!mine.length) return;
  act.seenSending = true;
  noticeApi('POST', '/notices/read', { seen: mine }).then(function () { mine.forEach(function (k) { act.seenAcct[k] = 1; }); },
    function () { act.seenOff = true; })        // niente account raggiungibile: restano solo qui
    .then(function () { act.seenSending = false; });
}

// Quello che riguarda il server: a un ospite non si dice, ci pensa chi lo gestisce
function serverState(i, u, ops, notes) {
  if (i.scanning) {
    ops.push({ key: 'scan', title: 'Lettura dei titoli', text: scanLabel(i.message), pct: scanProgress(i.message), href: '#/settings/catalog' });
  }
  var srv = auth && auth.pc ? ' · ' + auth.pc : '';
  // Del server solo due avvisi: «aggiornamento disponibile» e «aggiornato» (sotto)
  if (i.update && !(u && u.phase)) {
    notes.push({ key: 'upd', title: 'Server BunkerPlex: aggiornamento disponibile', href: '#/settings/updates',
      text: 'Server' + srv + (i.update_auto ? ': si installa da solo appena nessuno guarda'
        : serverUpdatesHere(u) ? ': installalo da Impostazioni → Server e aggiornamenti' : ': installalo dalle impostazioni del server, aperte in casa') });
  }
  if (i.updated) {
    var ch = i.updated.changes || [];
    notes.push({ key: 'updated:' + i.updated.to, title: 'Il server' + srv + ' è stato aggiornato', href: '#/news',
      text: ch.length ? ch[0] + (ch.length > 1 ? ' e altre ' + (ch.length - 1) + ' novità' : '') : 'Guarda cosa c\'è di nuovo' });
  }
  if (i.duplicates) {
    notes.push({ key: 'dup:' + i.duplicates, href: '#/doppioni', title: i.duplicates === 1 ? 'Un titolo è doppio' : i.duplicates + ' titoli doppi',
      text: 'Lo stesso film o episodio in più file: scegli quale copia tenere' });
  }
  if (i.broken && i.broken.length) {
    notes.push({ key: 'broken:' + i.broken.join('|'), href: '#/settings/libraries', title: i.broken.length === 1 ? 'Un file è rovinato' : i.broken.length + ' file rovinati',
      text: (i.broken.length === 1 ? 'Non si può guardare' : 'Non si possono guardare') + ': serve una copia nuova' });
  }
  if (i.devices_full) {
    notes.push({ key: 'devfull', href: '#/settings/pcs', title: 'Troppi dispositivi nell\'account',
      text: 'Questo PC non raggiunge gli altri server e i tuoi PC: togli un dispositivo in Impostazioni → Rete e indirizzi' });
  }
  libs.forEach(function (l) {
    (l.folders || []).forEach(function (f) {
      if (f.online) return;
      notes.push({ key: 'off:' + f.path, href: '#/settings/libraries', text: f.moved_to ? 'Ora sta in ' + f.moved_display : f.display + ' · disco scollegato?',
        title: f.moved_to ? 'Una cartella ha cambiato percorso' : 'Cartella non raggiungibile' });
    });
    if (l.mine !== false && (l.missing || []).length) {
      notes.push({ key: 'away:' + l.id + ':' + l.missing.length, href: '#/settings/libraries', title: '«' + l.name + '»: cartelle su altri PC',
        text: l.missing.length === 1 ? 'Scegli dove sta qui, o lasciala sull\'altro PC' : 'Scegli dove stanno qui, o lasciale sugli altri PC' });
    }
  });
  if (!i.scanning && i.message) notes.push({ key: 'scanmsg:' + i.message, title: 'Lettura dei titoli', text: i.message, href: '#/settings/catalog' });
  if (!i.tmdb && libs.length) notes.push({ key: 'tmdb', title: 'Locandine e schede non attive', text: 'Arrivano da sole appena il server è collegato a Internet', href: '#/settings/catalog' });
}

function activityState() {
  var i = act.info, ops = [], notes = [], news = act.news || [];
  if (!i || i.login) return { ops: ops, notes: notes, news: news };
  if (!guestHere()) serverState(i, act.upd, ops, notes);
  var s = syncState();
  if (s && s.state === 'warn') notes.push({ key: 'sync:' + s.text, title: 'Account', text: s.text, href: '#/settings/account' });
  if (tzOld()) {
    notes.push({ key: 'tzapp:' + tzLatest.version, title: 'App per TV Samsung: aggiornamento disponibile',
      text: 'Versione ' + tzLatest.version + ': aggiornala da Impostazioni → App TV', href: '#/settings/app' });
  }
  if (appOld(i)) {
    notes.push({ key: 'tvapp:' + appLatest(i).code, title: appLabel() + ' BunkerPlex: aggiornamento disponibile', text: (appLatest(i).name ? 'Versione ' + appLatest(i).name + ' per ' : 'Per ') + (TV ? 'questa TV' : 'questo dispositivo') + ': aggiornala da Impostazioni → ' + appLabel(), href: '#/settings/app' });
  }
  return { ops: ops, notes: notes, news: news };
}

// Gli avvisi dell'account (nuovi titoli, amici, aggiornamenti): letti e non letti.
// Toccandone uno si segna letto; «Segna tutte come lette» li azzera tutti.
function noticeRows(list, prefix) {
  return list.map(function (n) {
    return '<button class="actrow f ' + (n.read ? 'read' : 'unread') + '" data-act="noticeread" data-arg="' + n.id + '" data-key="' + prefix + n.id + '">' +
      '<span class="ndot" aria-hidden="true"></span><span class="acttxt"><b>' + esc(n.title) + '</b><small>' + esc(n.body) +
      '</small><small class="nwhen">' + (n.read ? '' : 'Non letta · ') + esc(noticeWhen(n.t)) + '</small></span>' +
      (noticeTarget(n) ? CHEVRON : '') + '</button>';
  }).join('');
}

// ---- Dove porta un avviso toccato (campanella, «Tutte le notifiche», notifica del telefono,
// BP Avvisi). Il servizio account lo scrive in n.link:
//  '#/...'            una pagina (Richieste, Utenti, Impostazioni...)
//  '@<sid>/#/...'     una pagina di quel server (scheda di un titolo, saga, Novità): ci si collega prima
//  '@<sid>/k/<k>'     un titolo (m<tmdb> film, s<tmdb> serie) su quel server
//  'k/<k>'            un titolo, su qualunque server lo abbia
//  'party/<code>'     l'invito a guardare insieme
// Da fuori (notifica, BP Avvisi) si arriva con #/avviso/<link>: si apre appena si e' entrati.
var NOTICE_LINK = /^(#\/[A-Za-z0-9\/?=&%._:~-]{0,160}|@[A-Za-z0-9_-]{4,64}\/(#\/[A-Za-z0-9\/?=&%._:~-]{0,160}|k\/[ms]\d{1,10})|k\/[ms]\d{1,10}|party\/[A-Za-z0-9]{3,20})$/;
var noticeWait = '';

function noticeTarget(n) {
  if (n.link && NOTICE_LINK.test(n.link)) return n.link;
  // Avvisi di prima (senza link): la pagina che c'entra di più
  var t = (n.title || '') + ' ' + (n.body || '');
  if (n.kind === 'friends') {
    return /guardare insieme/.test(t) ? '' : /Richieste|cerca «|si occupa|non serve più|è arrivato/.test(t) ? '#/richieste' : '#/utenti';
  }
  if (n.kind === 'update') return /aggiornato/.test(n.title || '') ? '#/news' : '#/settings/updates';
  return { watchlist: '#/lista/watch', samsung: '#/settings/device', health: CENTRAL ? '#/server' : '#/home', titles: '#/home',
    friends_titles: '#/home', releases: '#/home' }[n.kind] || '';
}

function noticeHash(h) {
  if (activityOpen()) closeModal(true);
  if (location.hash === h) render(); else location.hash = h;
}

// Il server dell'avviso: nella PWA centrale ci si collega (se non lo si sta già usando)
async function noticeServer(sid) {
  if (!CENTRAL) {
    if (act.info && act.info.sid && act.info.sid !== sid) {
      toast('Questo avviso riguarda un altro server: aprilo dall\'app BunkerPlex');
      return false;
    }
    return true;
  }
  if (!C.token) return false;
  if (C.base && C.sid === sid) return true;
  var list = await cServers(false).catch(function () { return C.list || []; });
  var s = list.filter(function (x) { return x.sid === sid; })
    .sort(function (a, b) { return (a.role === 'owner' ? 0 : 1) - (b.role === 'owner' ? 0 : 1); })[0];
  if (!s) { toast('Questo server non è più tra quelli che puoi aprire'); return false; }
  if (s.online === false) { toast((s.name || 'Il server') + ' ora è spento'); return false; }
  if (cOpenBusy()) return false;
  try { await cOpen(s); return true; } catch (e) {
    location.replace('#/home');           // l'errore si legge sopra l'elenco dei server
    render();
    return false;
  }
}

async function noticeGo(link) {
  link = String(link || '');
  if (!NOTICE_LINK.test(link)) return;
  var m = /^party\/([A-Za-z0-9]+)$/.exec(link);
  if (m) {
    if (activityOpen()) closeModal(true);
    if (CENTRAL && C.token) partyJoin(m[1]);
    return;
  }
  var sid = '', rest = link;
  if ((m = /^@([A-Za-z0-9_-]+)\/(.*)$/.exec(link))) { sid = m[1]; rest = m[2]; }
  if (sid && !(await noticeServer(sid))) return;
  var km = /^k\/([ms]\d+)$/.exec(rest);
  if (!km) { noticeHash(rest); return; }
  // Un titolo senza server: quello acceso che lo ha (o, se nessuno, chiederlo o metterlo in «Da vedere»)
  if (!sid && CENTRAL && C.token) {
    if (activityOpen()) closeModal(true);
    cardData.notice = { k: km[1], title: 'Questo titolo', kind: km[1][0] === 's' ? 'show' : 'movie' };
    actions.socopen('notice');
    return;
  }
  var hit = (await api('/bytmdb?keys=' + km[1]).catch(function () { return {}; }))[km[1]];
  if (hit) noticeHash((hit.kind === 'show' ? '#/show/' : '#/item/') + hit.id);
  else { toast('Su questo server il titolo non c\'è più'); noticeHash('#/home'); }
}

// Arrivati da una notifica: si apre appena si è entrati (account, e nella PWA centrale anche senza server scelto)
function noticePending(h) {
  if (APP && typeof tvApp.noticeTake === 'function') {
    var a = '';
    try { a = tvApp.noticeTake() || ''; } catch (e) { a = ''; }
    if (a) noticeWait = a;
  }
  if (!noticeWait) return;
  var ready = CENTRAL ? !!(C.token && C.user && !C.user.must_change) : !!(h !== '#/login' && auth && auth.user);
  if (!ready) return;
  var l = noticeWait;
  noticeWait = '';
  noticeGo(l);
}
window.bpNoticeIntent = function () { noticePending(currentHash); };
// Dal service worker della PWA: l'interfaccia nuova, o la notifica toccata con BunkerPlex già aperto
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.bpNew) { uiStamp.stale = true; checkUiStamp(); }
    if (typeof d.bpNotice !== 'string') return;
    noticeWait = d.bpNotice;
    noticePending(currentHash);
  });
}

function markShown(id) {
  document.querySelectorAll('[data-act="noticeread"][data-arg="' + id + '"]').forEach(function (el) {
    el.classList.replace('unread', 'read');
    var w = el.querySelector('.nwhen');
    if (w) w.textContent = w.textContent.replace('Non letta · ', '');
  });
}

function unreadNotices(list) {
  return (list || []).filter(function (n) { return !n.read; }).length;
}

// La campanella mostra solo le attivita' in corso e quello che e' da leggere:
// le segnalazioni non ancora aperte e gli avvisi non letti. Tutto il resto
// (letti compresi) sta nella pagina «Tutte le notifiche» (#/notifiche).
function noteRows(list, prefix) {
  return list.map(function (n) {
    return '<button class="actrow f' + (act.seen[n.key] ? ' read' : ' unread') + '" data-act="noteopen" data-arg="' + esc(n.key) + '" data-key="' + prefix + esc(n.key) + '">' +
      '<span class="ndot" aria-hidden="true"></span><span class="acttxt"><b>' + esc(n.title) + '</b><small>' + esc(n.text) + '</small></span>' + CHEVRON + '</button>';
  }).join('');
}

function opRows(ops) {
  return ops.map(function (op) {
    return '<button class="actrow f" data-act="actgo" data-arg="' + op.href + '" data-key="op-' + esc(op.key) + '">' +
      '<span class="spin" aria-hidden="true"></span><span class="acttxt"><b>' + esc(op.title) + (op.pct === null ? '' : ' · ' + op.pct + '%') + '</b>' +
      '<small>' + esc(op.text) + '</small>' + progressLine(op.pct) + '</span></button>';
  }).join('');
}

function unseenNotes(st) {
  return st.notes.filter(function (n) { return !act.seen[n.key]; });
}

function activityRows(st) {
  var ops = opRows(st.ops);
  var notes = noteRows(unseenNotes(st), 'note-');
  var news = noticeRows(st.news.filter(function (n) { return !n.read; }), 'actn-');
  var todo = notes || news;
  return '<div class="sheet actsheet" role="dialog" aria-label="Attività e notifiche"><h3>Attività</h3><div class="actbody">' +
    (ops ? '<div class="actgroup"><h4>In corso</h4>' + ops + '</div>' : '') +
    '<div class="actgroup"><h4>Da leggere</h4>' +
      (todo ? '<button class="actrow f allread" data-act="noticeall" data-key="nall"><span class="acttxt"><b>Segna tutte come lette</b></span></button>' + notes + news
        : '<p class="actempty">Niente da leggere.</p>') + '</div>' +
    '<div class="actgroup"><button class="actrow f" data-act="actgo" data-arg="#/notifiche" data-key="nallpage"><span class="acttxt"><b>Vedi tutte</b>' +
      '<small>Le notifiche lette e non lette</small></span>' + CHEVRON + '</button></div></div></div>';
}

// I doppioni: lo stesso film o episodio in piu' file. Una copia si sposta nel
// Cestino di Windows (dall'aiutante sul PC), oppure il gruppo si ignora.
async function duplicatesPage() {
  var d;
  try { d = await api('/duplicates'); } catch (e) {
    return '<div class="page"><div class="panel"><h1>Doppioni</h1><p>' + dot(false) + ' ' + esc(e.message) + '</p></div></div>';
  }
  cache.dups = d.groups;
  var groups = d.groups.map(function (g) {
    var best = g.items.slice().sort(function (a, b) { return (b.width || 0) - (a.width || 0) || b.size - a.size; })[0];
    var rows = g.items.map(function (x) {
      var what = [x.width ? x.width + '×' + x.height : '', (x.vcodec || '').toUpperCase(), x.size ? fmtSize(x.size) : '',
        x.duration ? fmtTime(x.duration) : '', x.library].filter(Boolean).join(' · ');
      var btn = !x.exists ? '<small class="nodot">non raggiungibile ora</small>'
        : !x.trash ? '<small>da eliminare a mano</small>'
        : '<button class="btn danger f" data-act="duptrash" data-arg="' + x.id + '" data-key="dupt-' + x.id + '">Sposta nel Cestino</button>';
      return '<div class="lib"><div class="head"><div class="name"><b>' + esc(x.path) + '</b><small>' + esc(what) +
        (x === best ? ' · <span class="okdot">la migliore</span>' : '') + '</small></div>' + btn + '</div></div>';
    }).join('');
    return '<div class="panel"><h2>' + esc(g.title) + '</h2>' + rows +
      '<div class="actions"><button class="btn f" data-act="dupignore" data-arg="' + esc(g.key) + '" data-key="dupi-' + esc(g.key) + '">Non è un doppione: ignora</button></div></div>';
  }).join('');
  return '<div class="page"><div class="panel"><h1>Doppioni</h1><p>Lo stesso film o episodio in più file. Scegli la copia da togliere: ' +
    'va nel Cestino di Windows, da cui puoi sempre recuperarla. L\'altra copia resta al suo posto.</p>' +
    (d.agent ? '' : '<p>' + dot(false) + ' Sul PC non è acceso l\'aiutante di BunkerPlex: rilancia «Installa BunkerPlex» per poter spostare i file nel Cestino da qui.</p>') +
    '</div>' + (groups || '<div class="panel"><p>Nessun doppione: è tutto in ordine.</p></div>') + '</div>';
}

// La pagina con tutte le notifiche: segnalazioni ancora valide e avvisi, letti e non letti
async function allNoticesPage() {
  var r = await Promise.all([api('/info'), CENTRAL && loadNotices().catch(function () { /* quelli di prima */ })]);
  serverInfo(r[0]);
  var st = activityState();
  var ops = opRows(st.ops), notes = noteRows(st.notes, 'pgnote-'), news = noticeRows(st.news, 'pgn-');
  var unread = unseenNotes(st).length + unreadNotices(st.news);
  return '<div class="page"><div class="toolbar"><h1>Notifiche</h1>' +
    '<span class="count">' + (unread ? unread + ' da leggere' : 'Hai letto tutto') + '</span>' +
    (unread ? '<button class="btn small f" data-act="noticeall" data-key="pgall">Segna tutte come lette</button>' : '') + '</div>' +
    (ops ? '<div class="panel"><h2>In corso</h2><div class="nlist">' + ops + '</div></div>' : '') +
    (notes ? '<div class="panel"><h2>Da sistemare</h2><div class="nlist">' + notes + '</div></div>' : '') +
    '<div class="panel"><h2>Avvisi</h2>' + (news ? '<div class="nlist">' + news + '</div>' : '<p>Ancora nessun avviso.</p>') +
    (auth && auth.user && auth.user.linked && !TV ? '<div class="actions"><a class="btn f" href="#/settings/notices" data-key="pgnset">Impostazioni delle notifiche</a></div>' : '') +
    '</div></div>';
}

function activityOpen() { return !modal.hidden && modal.classList.contains('corner'); }

// ---- Utenti, accanto alla campanella: chi e' online adesso e cosa guarda (dal servizio account)
var friendsWatchingAt = 0;

function loadFriendsWatching() {
  friendsWatchingAt = Date.now();
  return cloud('GET', '/friends').then(function (r) {
    cache.cfn = r.friends || [];
    renderActivity();
  }, function () {});
}

// Con l'account (PWA centrale) gli amici sono quelli dell'account e i loro server si
// aprono direttamente: il riquadro parla solo col servizio, come «Cosa guardi oggi?».
function cFriendsSheet() { return !!(CENTRAL && C.token); }

function cFriendServers(f) {
  return (C.list || []).filter(function (s) { return s.role === 'friend' && s.owner.id === f.id; });
}

// La finestrella dell'icona Utenti (con l'account): in cima chi è online adesso, con foto,
// cosa sta guardando e i server che condivide (da aprire); sotto gli altri, in piccolo.
// La persona si tocca per il suo profilo, il server per le sue raccolte.
function cFriendsNowRows() {
  var list = (cache.cfn || C.friends || []).filter(function (f) { return f.status === 'ok'; });
  var online = C.online || [];
  var isOn = function (f) { return online.indexOf(f.id) >= 0 || (f.now || []).length > 0; };
  // prima chi sta guardando, poi gli altri online
  var on = list.filter(isOn).sort(function (a, b) { return ((b.now || []).length ? 1 : 0) - ((a.now || []).length ? 1 : 0); });
  var off = list.filter(function (f) { return !isOn(f); });
  var chips = function (f) {
    return cFriendServers(f).map(function (s) {
      var up = s.online !== false, here = C.sid === s.sid;
      return up ? '<button class="frchip f' + (here ? ' here' : '') + '" data-act="cpick" data-arg="' + esc(cRef(s)) + '" data-key="cfn-' + esc(s.sid) + '">' +
          '<i class="odot" aria-hidden="true"></i>' + esc(s.name || f.username) + (here ? ' · aperto' : '') + '</button>'
        : '<span class="frchip off"><i class="odot off" aria-hidden="true"></i>' + esc(s.name || f.username) + ' · spento</span>';
    }).join('');
  };
  var person = function (f) {
    var w = (f.now || [])[0];
    var line;
    if (w) {
      var isEp = w.kind === 'episode';
      var left = w.duration > 0 ? Math.max(0, Math.round((w.duration - w.position) / 60)) : 0;
      line = '<small class="frlive">' + (w.paused ? IC.pause : IC.play) + '<span>' + esc(isEp && w.show ? w.show : w.title || '') +
        (isEp && w.season != null ? ' · S' + w.season + ' E' + w.episode : '') + '</span></small>' +
        '<small>' + (w.paused ? 'In pausa' : 'Sta guardando') + (left ? ' · mancano ' + left + ' min' : '') + (w.server ? ' · su ' + esc(w.server) : '') + '</small>';
    } else {
      line = '<small class="frlive"><i class="odot" aria-hidden="true"></i><span>Online adesso</span></small>';
    }
    var c = chips(f);
    return '<div class="frperson"><a class="frhead f" href="#/utente/' + f.id + '" data-key="cfp-' + f.id + '">' + face(f.username, 'mid', f.avatar) +
      '<span class="acttxt"><b>' + esc(f.username) + '</b>' + line + '</span>' + CHEVRON + '</a>' +
      (c ? '<div class="frchips">' + c + '</div>' : '') + '</div>';
  };
  var others = off.map(function (f) {
    var up = cFriendServers(f).filter(function (s) { return s.online !== false; });
    return '<a class="frmini f" href="#/utente/' + f.id + '" data-key="cfo-' + f.id + '">' + face(f.username, '', f.avatar) +
      '<span class="acttxt"><b>' + esc(f.username) + '</b><small>' + (up.length ? 'server acceso' : 'offline') + '</small></span></a>';
  }).join('');
  return '<div class="sheet actsheet frsheet" role="dialog" aria-label="Utenti"><h3>Utenti<small>' +
    (on.length ? '<i class="odot" aria-hidden="true"></i>' + (on.length === 1 ? '1 online adesso' : on.length + ' online adesso') : 'Nessuno online adesso') + '</small></h3>' +
    '<div class="actbody">' +
    (on.length ? '<div class="actgroup">' + on.map(person).join('') + '</div>' : '<p class="actempty">Quando qualcuno apre BunkerPlex lo vedi qui, con quello che sta guardando.</p>') +
    (others ? '<div class="actgroup"><h4>Altri utenti</h4><div class="frminis">' + others + '</div></div>' : '') +
    (list.length ? '' : '<p class="actempty">Ancora nessun altro account.</p>') +
    '</div><div class="frfoot"><button class="btn f" data-act="actgo" data-arg="#/utenti" data-key="frnow-people">Persone</button>' +
    '<button class="btn f" data-act="soctabgo" data-arg="feed" data-key="frnow-feed">Attività</button></div></div>';
}

// Il server su cui stai guardando: un pulsante a se', accanto agli amici, che porta alla scelta
var ICON_SERVER = '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';

function serverName() {
  return auth.pc || 'Questo server';
}

function renderServerButton(btn) {
  if (!btn) return;
  var show = !!(CENTRAL && auth && auth.user);
  btn.hidden = !show;
  if (!show) return;
  var name = serverName();
  // Locale / online: come arriva questo dispositivo al server aperto
  var k = hereReach();
  var html = ICON_SERVER + '<span class="srvname">' + esc(name) + '</span>' + reachTag(k);
  if (btn.getAttribute('data-sig') !== html) {
    btn.innerHTML = html;
    btn.setAttribute('data-sig', html);
  }
  btn.setAttribute('aria-label', 'Server: ' + name + (REACH[k] ? ', ' + REACH[k].tag.toLowerCase() + ' (' + REACH[k].how + ')' : '') + '. Cambia server');
  // Il nome si legge qui (il pulsante e' solo icona): passandoci sopra o col lettore schermo
  btn.title = name + (REACH[k] ? ' · ' + REACH[k].tag : '') + ' — cambia server';
}

function renderFriendsButton(btn) {
  if (!btn) return;
  // Con l'account: quanti altri utenti sono online adesso (vedi live)
  var on = cFriendsSheet() ? (C.online || []).length : 0;
  var show = cFriendsSheet();
  btn.hidden = !show;
  // Passandoci sopra si allarga e dice chi c'e': le foto e i nomi di chi è online
  var who = cFriendsSheet() ? onlinePeople() : [];
  var label = !on ? 'Utenti' : who.length
    ? '<span class="frfaces">' + who.slice(0, 3).map(function (f) { return face(f.username, '', f.avatar); }).join('') + '</span>' +
      esc(who.slice(0, 3).map(function (f) { return f.username; }).join(', ') + (on > 3 ? ' e altri ' + (on - 3) : '')) + ' · online'
    : on + ' online';
  var html = ICON_FRIENDS + '<span class="frlabel">' + label + '</span>' + (on ? '<span class="frcount">' + on + '</span>' : '');
  if (btn.getAttribute('data-sig') !== html) {
    btn.innerHTML = html;
    btn.setAttribute('data-sig', html);
  }
  btn.title = 'Chi è online adesso';
  btn.setAttribute('aria-label', btn.title + (on ? ': ' + on : ': nessuno'));
}

// Quello che arriva dal servizio account mentre si sta sulle pagine: chi e' online (e intanto si
// dice che ci siamo), gli inviti a guardare insieme, le TV dell'account accese. Una domanda sola,
// che aspetta: la risposta arriva appena cambia qualcosa, al piu' tardi dopo 40 secondi. Da
// telecomando di una di quelle TV se ne aspettano 15: il servizio guarda piu' spesso (vedi waiting
// nel Worker). Col video aperto non serve, e con l'app in secondo piano solo da telecomando.
function live() {
  clearTimeout(live.timer);
  var later = function (ms) { live.timer = setTimeout(live, ms); };
  var remote = !!(castState.target && castState.target.acct);
  if (!CENTRAL || !C.token || player || (document.hidden && !remote)) {
    live.seen = '';                  // al ritorno si vuole subito la risposta
    later(2000);
    return;
  }
  var who = C.token, n = live.n = (live.n || 0) + 1, t0 = Date.now(), ip = tvLanIp();
  cloudText('GET', '/live?wait=' + (remote ? 15 : 40) + '&seen=' + encodeURIComponent(live.seen || '') + (ip ? '&lan=' + encodeURIComponent(ip) : '')).then(parsed).then(function (r) {
    if (n !== live.n) return;
    if (who === C.token) {
      var news = r.seen !== live.seen;
      live.seen = r.seen;
      onlineNow(r.online);
      acctTvs(r.tvs, news);
      partyAsk(r.invites);
      noticesNow(r.notices);
    }
    later(askAgain(t0, 1000));
  }).catch(function () { if (n === live.n) later(15000); });
}
// Fra quanto rifare una domanda che aspetta: subito, se ha aspettato davvero
function askAgain(t0, ms) { return Date.now() - t0 > 2000 ? 300 : ms; }
setTimeout(live, 1500);
document.addEventListener('visibilitychange', function () { if (!document.hidden) { live.seen = ''; live(); } });

// Il numero degli utenti online va sull'icona Utenti (menu a sinistra e in alto)
function onlineNow(list) {
  if (JSON.stringify(list) === JSON.stringify(C.online || [])) return;
  C.online = list;
  renderOnlineBadge();
  var fb = document.querySelector('.friendsbtn');
  if (fb) renderFriendsButton(fb);
  if (activityOpen() && modal.classList.contains('friendsnow')) renderActivity();
}

// Gli utenti online (dall'elenco degli account: nome e foto), prima chi sta guardando
function onlinePeople() {
  var ids = C.online || [];
  return (cache.cfn || C.friends || []).filter(function (f) { return ids.indexOf(f.id) >= 0; })
    .sort(function (a, b) { return ((b.now || []).length ? 1 : 0) - ((a.now || []).length ? 1 : 0); });
}

function renderOnlineBadge() {
  var nf = document.getElementById('navsocial');
  if (!nf) return;
  var n = CENTRAL && C.token ? (C.online || []).length : 0;
  var b = nf.querySelector('.railcount');
  if (!n) { if (b) b.remove(); nf.removeAttribute('aria-label'); nf.removeAttribute('title'); return; }
  if (!b) { b = document.createElement('i'); b.className = 'frcount railcount'; nf.appendChild(b); }
  b.textContent = n > 99 ? '99+' : String(n);
  var names = onlinePeople().map(function (f) { return f.username; });
  nf.setAttribute('aria-label', 'Utenti, ' + n + ' online');
  nf.title = names.length ? 'Online: ' + names.slice(0, 6).join(', ') + (n > 6 ? ' e altri ' + (n - 6) : '') : n + ' utenti online';
}

function openFriendsNow() {
  if (activityOpen() && modal.classList.contains('friendsnow')) { closeModal(); return; }
  closeModal(true);
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.classList.add('corner', 'friendsnow');
  modal.innerHTML = cFriendsNowRows();
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
  loadFriendsWatching();
}

// Appena aggiornato: un avviso una volta per dispositivo (poi resta nella campanella)
function announceUpdate(u) {
  if (!u || !u.to || player) return;
  var seen = '';
  try { seen = localStorage.getItem('fpNews') || ''; } catch (e) { /* niente */ }
  if (seen === u.to) return;
  try { localStorage.setItem('fpNews', u.to); } catch (e) { /* niente */ }
  // niente avviso a comparsa: le novita' sono nella campanella in alto
}

// La pagina delle novita' dell'ultimo aggiornamento
async function newsPage() {
  var i = await api('/info');
  var u = i.updated;
  if (!u) {
    return '<div class="page"><div class="panel"><h1>Novità</h1><p>Nessun aggiornamento negli ultimi giorni. ' +
      'La versione del server e i suoi aggiornamenti sono in Impostazioni → Server e aggiornamenti.</p>' +
      '<div class="actions"><a class="btn f" href="#/settings/updates" data-key="news-upd">Impostazioni → Server e aggiornamenti</a></div></div></div>';
  }
  var when = new Date(u.at * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
  var list = (u.changes || []).map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('');
  return '<div class="page"><div class="panel"><h1>Il server è stato aggiornato</h1>' +
    '<p>BunkerPlex sul PC ' + esc(srvLabel()) + ', il ' + esc(when) + ' (versione ' + esc(u.to) + ').</p>' +
    (list ? '<h2>Novità</h2><ul class="news">' + list + '</ul>' : '<p>L\'elenco delle novità non è ancora arrivato da GitHub: riprova tra qualche minuto.</p>') +
    '<div class="actions"><a class="btn primary f" data-autofocus href="#/home" data-key="news-home">Torna alla Home</a></div></div></div>';
}

function openActivity() {
  if (activityOpen()) { closeModal(); return; }
  closeModal(true);
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.classList.add('corner');
  modal.innerHTML = activityRows(activityState());
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
  renderActivity();
  pollActivity();
}

function renderActivity() {
  var box = document.getElementById('activity');
  if (!box) {
    box = document.createElement('div');
    box.id = 'activity';
    box.innerHTML = '<a class="actbtn srvbtn f" href="#/server" data-key="srvbtn" hidden></a>' +
      '<button class="actbtn friendsbtn f" data-act="friendsnow" data-key="friendsbtn" aria-label="Utenti" hidden></button>' +
      '<button class="actbtn castbtn f" data-act="castmenu" data-key="castbtn" aria-label="Trasmetti su una TV" hidden></button>' +
      '<button class="actbtn f" data-act="activity" data-key="actbtn" aria-label="Attività e notifiche"></button>';
    document.body.appendChild(box);
  }
  var locked = document.body.classList.contains('locked') || (auth && !auth.user);
  box.hidden = !!(act.info && act.info.login) || !(auth && auth.user) || locked;
  if (box.hidden) return;
  var st = activityState();
  var op = st.ops[0];
  var unseen = unseenNotes(st).length + unreadNotices(st.news);
  var html = op
    ? '<span class="spin" aria-hidden="true"></span><span class="acttext">' + esc(op.title) + (op.pct === null ? '' : ' ' + op.pct + '%') + '</span>'
    : IC.bell + '<span class="acttext">Notifiche</span>';
  if (unseen) html += '<span class="actcount">' + unseen + '</span>';
  renderServerButton(box.querySelector('.srvbtn'));
  renderFriendsButton(box.querySelector('.friendsbtn'));
  renderCastButton();
  var btn = box.querySelector('[data-act="activity"]');
  btn.classList.toggle('busy', !!op);
  if (btn.getAttribute('data-sig') !== html) {      // il pulsante resta lo stesso: chi ci sta sopra col telecomando non perde il posto
    btn.innerHTML = html;
    btn.setAttribute('data-sig', html);
  }
  if (activityOpen()) {
    var key = document.activeElement && modal.contains(document.activeElement) ? document.activeElement.getAttribute('data-key') : '';
    var fresh = modal.classList.contains('friendsnow') ? cFriendsNowRows() : activityRows(st);
    if (modal.getAttribute('data-sig') !== fresh) {
      modal.innerHTML = fresh;
      modal.setAttribute('data-sig', fresh);
      var el = key && byKey(key);
      (el && modal.contains(el) ? el : modal.querySelector('.f') || modal).focus();
    }
  }
}

// Si chiede al server ogni 3 secondi mentre lavora (o il riquadro e' aperto), ogni 20 se no
function pollActivity() {
  clearTimeout(act.timer);
  var busy = (act.info && act.info.scanning) || (act.upd && act.upd.phase) || activityOpen();
  act.timer = setTimeout(pollActivity, busy ? 3000 : 20000);
  if (player || document.hidden) return;
  if (activityOpen() && modal.classList.contains('friendsnow') && Date.now() - friendsWatchingAt > 15000) loadFriendsWatching();
  api('/info').then(function (i) {
    var wasScanning = act.info && act.info.scanning;
    serverInfo(i);
    if (i.devices_full && !act.devAsked && modal.hidden) { act.devAsked = true; openDevicesPopup(); }
    if (wasScanning && !i.scanning) libsLoadedAt = 0;      // finita la lettura: raccolte e menu da rileggere
    announceUpdate(i.updated);
    var want = !i.login && (i.update || (act.upd && act.upd.phase)) && Date.now() - act.lastUpd > 15000;
    return want ? api('/update').then(function (u) { act.upd = u; act.lastUpd = Date.now(); }, function () {}) : null;
  }).then(renderActivity, function () { /* server spento un attimo: si riprova */ });
}
document.addEventListener('visibilitychange', function () { if (!document.hidden) pollActivity(); });

Object.assign(actions, {
  activity: function () { openActivity(); },
  friendsnow: function () { openFriendsNow(); },
  actgo: function (href) {
    closeModal(true);
    if (location.hash === href) render(); else location.hash = href;
  },
  // Toccato un avviso: si segna letto e si apre quello che dice (il titolo, le Richieste...)
  noticeread: function (arg) {
    var id = +arg, n = (act.news || []).filter(function (x) { return x.id === id; })[0];
    var shown = document.querySelector('[data-act="noticeread"][data-arg="' + id + '"].unread');
    var go = n ? noticeTarget(n) : '';
    if (n ? !n.read : shown) {
      if (n) n.read = true;
      renderActivity();
      markShown(id);
      noticeApi('POST', '/notices/read', { ids: [id] }).catch(function (e) { if (n) n.read = false; renderActivity(); toast(e.message); });
    }
    if (go) noticeGo(go);
  },
  noticeall: function () {
    var news = (act.news || []).filter(function (n) { return !n.read; });
    news.forEach(function (n) { n.read = true; });
    var seen = markSeen(activityState().notes.map(function (n) { return n.key; }));
    renderActivity();
    document.querySelectorAll('.nlist .unread').forEach(function (el) { el.classList.replace('unread', 'read'); });
    toast('Tutto segnato come letto');
    if (noticesLinked()) {
      noticeApi('POST', '/notices/read', { all: true, seen: seen }).then(function () { seen.forEach(function (k) { act.seenAcct[k] = 1; }); },
        function (e) { news.forEach(function (n) { n.read = false; }); renderActivity(); toast(e.message); });
    }
  },
  noteopen: function (key) {
    var n = activityState().notes.filter(function (x) { return x.key === key; })[0];
    var seen = markSeen([key]);
    renderActivity();
    if (seen.length && noticesLinked()) {
      noticeApi('POST', '/notices/read', { seen: seen }).then(function () { act.seenAcct[key] = 1; }, function () {});
    }
    if (n) actions.actgo(n.href);
  },
  duptrash: function (arg) {
    var id = +arg, x = null;
    (cache.dups || []).forEach(function (g) { g.items.forEach(function (y) { if (y.id === id) x = y; }); });
    if (!x) return;
    confirmBox('Spostare nel Cestino di Windows «' + x.path + '»? L\'altra copia resta al suo posto.', 'Sposta nel Cestino', function () {
      toast('Sposto il file nel Cestino…');
      post('/duplicates/trash', { id: id }).then(function () { toast('File spostato nel Cestino'); render(); pollActivity(); },
        function (e) { toast(e.message); });
    });
  },
  dupignore: function (key) {
    post('/duplicates/ignore', { key: key }).then(function () { toast('Non lo segnalo più'); render(); pollActivity(); },
      function (e) { toast(e.message); });
  }
});
