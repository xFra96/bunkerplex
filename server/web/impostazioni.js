// ---------------------------------------------------------------- Correggi scheda

async function matchPage(kind, id) {
  var x = kind === 'movie' ? await api('/items/' + id) : await api('/shows/' + id);
  return {
    html: '<div class="page"><div class="toolbar"><h1>Correggi scheda</h1></div>' +
      '<div class="panel"><p>Scrivi il titolo giusto e scegli il risultato corretto, oppure incolla il link o il codice IMDb (tt…).' +
      (x.filename ? ' File: <code>' + esc(x.filename) + '</code>' : '') + '</p>' +
      '<div class="inline"><input class="field f" id="mq" data-key="match-input" data-enter="matchsearch" autocomplete="off" value="' + esc(x.title) + '">' +
      '<button class="btn primary f" data-act="matchsearch" data-key="match-go">Cerca</button></div>' +
      '<div id="mres" style="margin-top:1.2rem"></div></div></div>',
    mount: function () {
      cache.match = { kind: kind, id: id };
      matchSearch();
    }
  };
}

async function matchSearch() {
  var input = document.getElementById('mq'), out = document.getElementById('mres');
  if (!input || !input.value.trim()) return;
  out.innerHTML = '<p>Cerco…</p>';
  try {
    var res = await api('/tmdb/search?kind=' + cache.match.kind + '&q=' + encodeURIComponent(input.value.trim()));
    out.innerHTML = res.length ? res.map(function (r) {
      return '<button class="result f" data-act="matchpick" data-arg="' + r.tmdb_id + '" data-key="res-' + r.tmdb_id + '">' +
        (r.poster ? '<img src="' + r.poster + '" alt="">' : '<span class="noimg"></span>') +
        '<span><b>' + esc(r.title) + '</b>' + (r.year ? ' (' + r.year + ')' : '') + '<p>' + esc(r.overview) + '</p></span></button>';
    }).join('') : '<p>Nessun risultato.</p>';
  } catch (e) {
    out.innerHTML = '<p>' + esc(e.message) + (/(chiave)/i.test(e.message) ? ' Vai in <b>Impostazioni</b> per inserirla.' : '') + '</p>';
  }
}

// ---------------------------------------------------------------- Cambia locandina

async function postersPage(kind, id) {
  var list = await api('/posters?kind=' + kind + '&id=' + id);
  var lang = { it: 'italiano', en: 'inglese', '': 'senza scritte' };
  return {
    html: '<div class="page"><div class="toolbar"><h1>Cambia locandina</h1></div>' +
      '<div class="panel"><p>Scegli la locandina da usare: resta anche quando la scheda si aggiorna.</p>' +
      (list.length ? '<div class="pgrid">' + list.map(function (p, i) {
        return '<button class="pick f" data-act="posterpick" data-arg="' + esc(p.path) + '" data-key="poster-' + i + '">' +
          '<img src="' + esc(p.url) + '" alt="" loading="lazy"><span>' + esc(lang[p.lang] || p.lang) +
          (p.votes ? ' · ' + p.votes + (p.votes === 1 ? ' voto' : ' voti') : '') + '</span></button>';
      }).join('') + '</div>' : '<p>TMDB non ha altre locandine per questo titolo.</p>') +
      '</div></div>',
    mount: function () { cache.posters = { kind: kind, id: id }; }
  };
}

// ---------------------------------------------------------------- Impostazioni

// "Scarico locandine e schede dei film... 12 di 340" -> 4 (per cento); null se non si sa
function scanProgress(msg) {
  var m = /(\d+) di (\d+)/.exec(msg || '');
  return m && +m[2] ? Math.min(100, Math.round(+m[1] * 100 / +m[2])) : null;
}
function scanLabel(msg) {
  return String(msg || 'Leggo le cartelle').replace(/\.\.\.\s*/, '… ').trim();
}
function progressLine(pct) {
  return '<span class="actbar' + (pct === null ? ' indet' : '') + '"><i' + (pct === null ? '' : ' style="width:' + pct + '%"') + '></i></span>';
}

function scanStatus(i) {
  if (i.scanning) {
    var pct = scanProgress(i.message);
    return '<span class="scanline"><span class="spin" aria-hidden="true"></span>' + esc(scanLabel(i.message)) +
      (pct === null ? '' : ' · ' + pct + '%') + '</span>' + progressLine(pct);
  }
  if (i.message) return '<span class="nodot">' + esc(i.message) + '</span>';
  if (!i.last_scan) return '';
  var d = new Date(i.last_scan * 1000);
  return 'Ultimo controllo: ' + d.toLocaleDateString('it-IT') + ' alle ' + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

function dot(ok) { return ok ? '<span class="okdot">●</span>' : '<span class="nodot">●</span>'; }

// ---------------------------------------------------------------- Persone e account
// Ogni persona ha un volto fisso: la sua iniziale su una tinta tenue tutta sua
// (dal nome), uguale nel menu, nelle impostazioni e nella scelta dalla TV.

function personInitial(name) {
  var s = String(name || '?').trim();
  return (s.charAt(0) || '?').toUpperCase();
}

// avatar: la foto del profilo dell'account (se c'e'); se non si carica resta l'iniziale
function face(name, cls, avatar) {
  return '<i class="uface' + (cls ? ' ' + cls : '') + (avatar ? ' pic' : '') + '" style="--h:' + hue(name) + '" aria-hidden="true">' + esc(personInitial(name)) +
    (avatar ? '<img loading="lazy" decoding="async" src="' + esc(avatar) + '" alt="" onerror="this.parentNode.classList.remove(\'pic\');this.remove()">' : '') + '</i>';
}

// La tua foto (dal servizio account): si chiede una volta, poi resta qui
function myAvatar() { return CENTRAL && C.mp ? C.mp.avatar || '' : ''; }
function loadMyProfile(force) {
  if (!(CENTRAL && C.token) || (C.mp && !force) || loadMyProfile.busy) return;
  loadMyProfile.busy = true;
  cloud('GET', '/me/profile').then(function (r) {
    loadMyProfile.busy = false;
    var was = JSON.stringify(C.mp || null);
    C.mp = { avatar: r.avatar || '', bio: r.bio || '' };
    if (JSON.stringify(C.mp) === was) return;
    markMe();                   // il volto in alto
    if (!player) render();      // la pagina cambia solo se mostra foto o presentazione
  }, function () { loadMyProfile.busy = false; });
}

function ago(sec) {
  if (!sec) return 'mai';
  var s = Date.now() / 1000 - sec;
  if (s < 60) return 'adesso';
  if (s < 3600) { var m = Math.round(s / 60); return m + (m === 1 ? ' minuto fa' : ' minuti fa'); }
  if (s < 86400) { var h = Math.round(s / 3600); return h + (h === 1 ? ' ora fa' : ' ore fa'); }
  var d = Math.floor(s / 86400);
  if (d === 1) return 'ieri';
  if (d < 7) return d + ' giorni fa';
  return new Date(sec * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
}

// Impostazioni → Schede e sottotitoli: le schede si aggiornano da sole, e qui si vede come procede
function refreshPanel(i) {
  var c = i.catalog || {};
  var day = function (sec) { return sec ? new Date(sec * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }) : ''; };
  var nomatch = (i.unmatched || 0) + (c.unmatched_shows || 0);
  var ep = c.next_episode;
  return '<div class="panel"><h2>Aggiornamento automatico</h2>' +
    '<p>Le schede si ricontrollano da sole, poche alla volta e mai mentre qualcuno guarda: i titoli cambiati su TMDB, ' +
    'le serie in corso il giorno dopo ogni nuovo episodio, i titoli recenti ogni settimana, quelli degli ultimi due anni ogni mese, gli altri ogni sei mesi. ' +
    'Le correzioni fatte con «Correggi scheda» e le locandine tue (poster.jpg) restano.</p>' +
    '<dl class="kv">' +
      '<dt>Novità da TMDB</dt><dd>' + (c.changes_at ? 'Controllate ' + ago(c.changes_at) : 'Non ancora controllate') + '</dd>' +
      '<dt>Schede scaricate o aggiornate</dt><dd>' + (c.refreshed || 0) + ' negli ultimi 7 giorni' + (c.waiting ? ' · ' + c.waiting + ' in attesa del loro turno' : '') + '</dd>' +
      '<dt>Serie in corso</dt><dd>' + (c.ongoing ? c.ongoing + (ep ? ' · prossimo episodio: ' + esc(ep.title) + ' il ' + esc(day(Date.parse(ep.date) / 1000)) : '') : 'Nessuna') + '</dd>' +
      '<dt>Titoli senza scheda</dt><dd>' + (nomatch ? nomatch + ' · riprovo da solo' + (c.next_retry ? ' (prossimo tentativo ' + (c.next_retry * 1000 <= Date.now() ? 'al prossimo giro' : 'il ' + day(c.next_retry)) + ')' : '') +
        ' · se sono sbagliati, menu della locandina → «Correggi scheda»' : 'Nessuno') + '</dd>' +
    '</dl></div>';
}

// Come sta questo PC rispetto all'account: {state: '' | ok | warn, text}
function syncState() {
  var u = auth && auth.user;
  if (!u) return null;
  if (!u.linked) return { state: 'local', text: 'Solo su questo PC' };
  // Ospite sul server di un amico: qui non si sincronizza niente, e va bene cosi'
  if (u.guest) return { state: 'ok', text: 'Ospite di ' + (auth.owner || 'un altro utente') };
  if (u.must_change) return { state: 'warn', text: 'Scegli la tua password per sincronizzare' };
  if (!u.online) return { state: 'warn', text: 'Ridai la password per sincronizzare' };
  if (auth.offline) {
    return { state: 'warn', text: 'Offline · si sincronizza quando torna la rete' + (u.last_sync ? ' (ultima volta ' + whenDate(u.last_sync) + ')' : '') };
  }
  if (u.pending) return { state: 'ok', text: 'Sincronizzazione in corso' };
  return { state: 'ok', text: u.last_sync ? 'Sincronizzato ' + ago(u.last_sync) : 'Sincronizzazione in corso' };
}

// La voce dell'account nel menu laterale: il volto e il nome di chi sta guardando
function markMe() {
  document.body.classList.toggle('guest', !!(auth && auth.user && auth.user.guest));
  // Le statistiche stanno nell'account: solo con il servizio account
  var ns = document.getElementById('navstats');
  if (ns) ns.hidden = !(CENTRAL && C.token);
  var nr = document.getElementById('navreq');
  if (nr) nr.hidden = !reqOn();
  var nf = document.getElementById('navsocial');
  if (nf) nf.hidden = !(CENTRAL && C.token);
  if (CENTRAL && C.token) pollOnline();
  renderOnlineBadge();
  var el = document.getElementById('navme');
  if (!el) return;
  var u = auth && auth.user;
  el.hidden = !u;
  if (!u) return;
  var name = watcherName();
  var p = curProfile();
  // Con piu' profili il volto porta a «Chi guarda?», come su Netflix
  var href = hasWatchers() ? '#/chi' : '#/settings/account';
  if (el.getAttribute('href') !== href) el.setAttribute('href', href);
  var html = (p ? pface(p) : face(name, '', myAvatar())) + '<span>' + esc(name) + '</span>';
  if (el.getAttribute('data-sig') !== html) {
    el.innerHTML = html;
    el.setAttribute('data-sig', html);
  }
}

// Password provvisoria facile da dettare: tre gruppi di lettere e numeri
function tempPassword() {
  var chars = 'abcdefghjkmnpqrstuvwxyz23456789', out = [];
  var rnd = new Uint32Array(12);
  (window.crypto || window.msCrypto).getRandomValues(rnd);
  for (var i = 0; i < 12; i++) out.push(chars[rnd[i] % chars.length]);
  return out.slice(0, 4).join('') + '-' + out.slice(4, 8).join('') + '-' + out.slice(8).join('');
}

// Copia negli appunti anche dove il browser non lo permette (indirizzo di casa senza https)
function copyText(text) {
  function fallback() {
    var t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* niente */ }
    document.body.removeChild(t);
    return ok;
  }
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function () { return true; }, fallback);
  }
  return Promise.resolve(fallback());
}

// Dopo aver creato un account (o dato una nuova password): nome e password da comunicare
function showSecret(title, name, pass, label) {
  label = label || 'Nome utente';
  cache.secret = label + ': ' + name + '\nPassword provvisoria: ' + pass;
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet secret"><h3>' + esc(title) + '</h3>' +
    '<div class="secretbody">' + face(name, 'big') +
      '<dl><dt>' + esc(label) + '</dt><dd>' + esc(name) + '</dd><dt>Password provvisoria</dt><dd class="pw num">' + esc(pass) + '</dd></dl></div>' +
    '<p class="secretnote">Comunicala tu. Al primo accesso ' + (label === 'Email' ? 'sceglierà il suo nome e' : esc(name) + ' sceglierà') + ' una password sua.</p>' +
    '<div class="actions"><button class="btn primary f" data-act="copysecret" data-key="copysecret">Copia nome e password</button>' +
    '<button class="btn f" data-act="closemodal" data-key="closesecret">Fatto</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.btn');
  if (first) first.focus();
}

// ---------------------------------------------------------------- Impostazioni: aree
// Ogni area ha la sua vista (#/settings/<area>) con il suo nome come titolo.
// La panoramica (#/settings) dice com'e' messa ogni area e cosa va guardato.

// Le aree nel menu delle impostazioni, in gruppi che non si mescolano, ognuno per
// quello a cui si riferisce:
// - «Il tuo account»: ti segue su ogni server e dispositivo (account, amici,
//   amministrazione di tutta BunkerPlex);
// - «Server · <nome>»: valgono per il server aperto, per chiunque lo usi da qualsiasi
//   dispositivo (raccolte, schede, PC, aggiornamenti del server);
// - «Questo dispositivo» / «Questa TV»: valgono solo qui (collegamento, visione,
//   notifiche e, nell'app Android, l'app con la sua versione);
// - «Altri dispositivi» (solo dal browser): portare l'app su TV e telefoni.
// Poche voci, per il telecomando:
// - Persone (solo amministratore) si apre da Account;
// - Sottotitoli stanno in «Schede e sottotitoli»; sulla TV il QR per il telefono in «Collegamento e visione».
// Le vecchie pagine (#/settings/subtitles, #/settings/apps sulla TV) rimandano a quelle nuove.
// Ogni voce: [area, nome, gruppo]
// Entrato come ospite sul server di un amico (vede solo quello che condivide)
function guestHere() {
  return !!(auth && auth.user && auth.user.guest);
}

function settingsAreas() {
  var out = [];
  var guest = guestHere();
  if (auth && auth.user) out.push(['account', 'Account', 'account']);
  // Dal telefono o dal PC: il codice che mostra la TV (le TV dicono «Impostazioni → Collega una TV»).
  // Con l'account (PWA centrale) anche da ospite sul server di un amico: la TV entra nell'account,
  // non nel server (chi non ha un server suo la collega da qui)
  if (auth && auth.user && (!guest || CENTRAL) && !TVLOGIN) out.push(['tvlink', 'Collega una TV', 'account']);
  if (!guest || CENTRAL) out.push(['friends', 'Utenti e privacy', 'account']);
  if (adminHere()) out.push(['admin', 'Amministrazione', 'account']);
  // Da ospite il server e' di un amico: raccolte, schede, condivisione e aggiornamenti non sono cose sue
  if (!guest) {
    out.push(['libraries', 'Raccolte', 'server'], ['catalog', 'Schede e sottotitoli', 'server']);
    // Con l'account (PWA centrale) la condivisione del server sta qui, non tra gli Amici dell'account
    if (CENTRAL && auth.user.linked) out.push(['sharing', 'Condivisione e accesso', 'server']);
    out.push(['pcs', 'Rete e indirizzi', 'server'], ['updates', updatesLabel(), 'server']);
  }
  out.push(['device', 'Collegamento e visione', 'device']);
  if (APP || TIZEN_APP) out.push(['app', appLabel(), 'device']);
  if (noticesLinked() && !TV && !TIZEN_APP) out.push(['notices', 'Notifiche', 'device']);
  if (!APP && !TIZEN_APP) out.push(['apps', 'App per TV e telefono', 'others']);
  return out;
}

// Aree che si aprono ma non stanno nel menu
var SETTINGS_HIDDEN = ['people'];

// Il gruppo di un'area, e come si chiama
function settingsGroup(area) {
  if (area === 'people') return 'account';
  if (area === 'news') return 'server';
  var a = settingsAreas().filter(function (x) { return x[0] === area; })[0];
  return a ? a[2] : '';
}

function deviceTitle() {
  return TV ? 'Questa TV' : 'Questo dispositivo';
}

// L'app Android installata qui (APK): la sola cosa di questo dispositivo che si aggiorna.
// La PWA (browser o app sulla schermata Home) no: arriva sempre nuova dal server o dal servizio.
// inText: dentro una frase («l'app Android»), se no come nome della voce («App Android»)
function appLabel(inText) {
  var s = TV || TIZEN_APP ? 'App TV' : 'App Android';
  return inText ? 'a' + s.slice(1) : s;
}

// Il titolo di un gruppo: per il server anche come ci arrivi (locale / online).
// mini: per l'elenco a sinistra (stretto)
var SGTONE = { account: 'green', server: 'blue', device: 'lilac', others: 'sun' };
function groupHead(group, mini) {
  return (SGTONE[group] ? '<i class="sgdot t-' + SGTONE[group] + '" aria-hidden="true"></i>' : '') + groupHeadText(group, mini);
}
function groupHeadText(group, mini) {
  if (group === 'account') {
    return '<span class="sghname">Il tuo account</span>' +
      (mini ? '' : '<small>Ti segue su ogni server e dispositivo</small>');
  }
  if (group === 'others') {
    return '<span class="sghname">Altri dispositivi</span>' +
      (mini ? '' : '<small>Porta BunkerPlex su TV e telefoni</small>');
  }
  if (group === 'server') {
    var k = hereReach();
    return '<span class="sghname">Server · <b>' + esc(srvLabel()) + '</b></span>' + reachTag(k) +
      (mini ? '' : '<small>' + (REACH[k] ? esc(REACH[k].how.charAt(0).toUpperCase() + REACH[k].how.slice(1)) + ' · ' : '') +
        'Valgono per tutti quelli che lo usano, da qualsiasi dispositivo</small>');
  }
  if (group === 'device') {
    return '<span class="sghname">' + deviceTitle() + '</span>' +
      (mini ? '' : '<small>Valgono solo qui: non cambiano il server</small>');
  }
  return '';
}

// Amministrazione: per ogni amministratore, ovunque (browser, telefono, TV)
function adminHere() {
  return !!(auth && auth.user && auth.user.admin);
}

var CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
var ICON_FRIENDS = '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5M15.5 5.6a3.2 3.2 0 0 1 0 6M17.5 14.4c1.6.6 2.7 2.2 3 4.6"/></svg>';

// Un'icona per ogni area delle impostazioni: si riconoscono a colpo d'occhio
var SICON = {
  home: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2"/>',
  account: '<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c.8-3.8 3.8-6 7.5-6s6.7 2.2 7.5 6"/>',
  admin: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.3 7.5 9.5 4.3-1.2 7.5-4.9 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  people: '<circle cx="9" cy="8.5" r="3.3"/><path d="M3 19.5c.6-3.3 3-5.3 6-5.3s5.4 2 6 5.3M15.5 5.6a3.3 3.3 0 0 1 0 6.1M17.6 14.6c1.8.7 3 2.4 3.4 4.9"/>',
  libraries: '<path d="M3.5 7v11h17V9h-8l-2-2z"/>',
  catalog: '<rect x="4.5" y="3.5" width="15" height="17" rx="1.8"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  subtitles: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M6.5 12.5h3M11.5 12.5h6M6.5 15.5h7M15.5 15.5h2"/>',
  sharing: '<path d="M12 3.5v11M7.5 8 12 3.5 16.5 8"/><path d="M5 12.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-6.5"/>',
  friends: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="m8.2 10.8 7.6-3.6M8.2 13.2l7.6 3.6"/>',
  notices: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5zM10 20.5h4"/>',
  updates: '<path d="M20 11a8 8 0 0 0-14.5-4.5M4 13a8 8 0 0 0 14.5 4.5M5.5 3v3.5H9M18.5 21v-3.5H15"/>',
  device: '<rect x="3" y="4.5" width="18" height="12" rx="1.6"/><path d="M8.5 20h7M12 16.5V20"/>',
  pcs: '<rect x="2.5" y="4" width="13" height="9" rx="1.3"/><path d="M6 16.5h6M9 13v3.5"/><rect x="17" y="8" width="4.5" height="11" rx="1"/>',
  news: '<path d="M12 3.5l2.4 5 5.4.6-4 3.7 1.1 5.3L12 15.4 7.1 18.1l1.1-5.3-4-3.7 5.4-.6z"/>',
  active: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  logout: '<path d="M14 4.5h4.5v15H14M10 8l-4 4 4 4M6 12h10"/>',
  tvlink: '<rect x="3" y="4.5" width="18" height="12" rx="1.6"/><path d="M8.5 20h7M9 10.5h6M12.5 8l2.5 2.5-2.5 2.5"/>',
  apps: '<rect x="2.5" y="5" width="13" height="9" rx="1.4"/><path d="M6 17.5h6"/><rect x="16.5" y="9" width="5" height="10.5" rx="1.2"/><path d="M18.5 17.5h1"/>',
  app: '<rect x="6.5" y="2.5" width="11" height="19" rx="2"/><path d="M12 7v7M9 11l3 3 3-3M10.5 18h3"/>'
};
function sicon(area) {
  return SICON[area] ? '<svg class="sic" viewBox="0 0 24 24" aria-hidden="true">' + SICON[area] + '</svg>' : '';
}

// Il colore della piastrella di ogni area: le tessere del logo Mosaico, una per gruppo
// (verde il tuo account, azzurro il server, lilla questo dispositivo, giallo gli altri
// dispositivi), cosi' a colpo d'occhio si vede di chi sono quelle impostazioni
var STINT = { home: 'green', account: 'green', tvlink: 'green', friends: 'green', admin: 'green', people: 'green',
  libraries: 'blue', catalog: 'blue', subtitles: 'blue', sharing: 'blue', pcs: 'blue', updates: 'blue', news: 'blue',
  device: 'lilac', app: 'lilac', notices: 'lilac', apps: 'sun', active: 'green', logout: 'red' };
// Una riga con interruttore (acceso/spento): il nome a sinistra, l'interruttore a destra
// note: una riga piccola sotto il nome (com'e' adesso)
function swRow(label, on, attrs, note) {
  return '<button class="setting swrow f' + (on ? ' on' : '') + '" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" ' + attrs + '>' +
    '<span class="swt"><span>' + esc(label) + '</span>' + (note ? '<em class="swn">' + esc(note) + '</em>' : '') + '</span>' +
    '<i class="swi" aria-hidden="true"></i></button>';
}

function stile(area) {
  return '<span class="stile t-' + (STINT[area] || 'green') + '">' + sicon(area) + '</span>';
}

function settingsShell(area, title, sub, body) {
  var lastGroup = '';
  var nav = settingsAreas().map(function (a) {
    var on = a[0] === area;
    // Il titolo del gruppo (Server · nome / Questo dispositivo) sopra la sua prima voce
    var head = a[2] && a[2] !== lastGroup ? '<p class="snavh">' + groupHead(a[2], true) + '</p>' : '';
    lastGroup = a[2];
    return head + '<a class="snav f' + (on ? ' on' : '') + '"' + (on ? ' aria-current="page"' : '') + ' href="#/settings/' + a[0] + '" data-key="snav-' + a[0] + '">' +
      (a[0] === 'account' && auth && auth.user ? face(auth.user.name, '', myAvatar()) : stile(a[0])) + '<span>' + esc(a[1]) + '</span></a>';
  }).join('');
  // Sopra il titolo dell'area: di chi sono queste impostazioni (del server o di questo dispositivo)
  var group = settingsGroup(area);
  var eyebrow = group ? '<p class="seyebrow ' + group + '">' + groupHead(group, true) + '</p>' : '';
  // TV e PC: due colonne, a sinistra l'elenco delle aree e a destra l'area aperta (il
  // fuoco sta sempre nell'una o nell'altra, vedi settingsMove). Telefono: solo l'area,
  // con «‹ Impostazioni» in alto per tornare all'elenco.
  if (area !== 'people') cache.settingsArea = area;
  return '<div class="page settings"><div class="sgrid">' +
    '<nav class="scol" aria-label="Aree delle impostazioni">' + nav + '</nav>' +
    // Persone si apre da Account: si torna li'
    '<div class="smain"><a class="sup f" href="' + (area === 'people' ? '#/settings/account' : '#/settings') + '" data-key="sup">' + IC.back +
      '<span>' + (area === 'people' ? 'Account' : 'Impostazioni') + '</span></a>' +
    eyebrow + '<h1 class="stitle">' + esc(title) + '</h1>' + (sub ? '<p class="ssub">' + sub + '</p>' : '') + body + '</div></div></div>';
}

function settingsData() {
  // Da ospite aggiornamenti e condivisione sono del proprietario: non si chiedono
  var own = function (path) { return guestHere() ? null : api(path).catch(function () { return null; }); };
  return Promise.all([api('/info'), loadLibs(true), own('/update'), own('/sharing')]);
}

// Versioni: solo di cio' che si aggiorna davvero. Quella del server (il numero della
// release su GitHub, es. 1.2) e, nell'app Android, quella dell'app (APK) su questa TV o
// telefono. La PWA no: dal browser la pagina arriva dal server (o dal servizio account)
// ed e' sempre quella giusta, non c'e' niente da aggiornare.
function serverVer(i) {
  return i.release || (i.commit ? 'commit ' + i.commit : i.version);
}

function appVer() {
  return APP ? (tvCall('getVersionName') || 'precedente') : '';
}

// Ultima versione dell'app: le app nuove la chiedono da sole a GitHub (release
// app-v*), senza il server; quelle di prima si aggiornano ancora dalla copia sul PC.
function selfUpdating() {
  return APP && typeof tvApp.latestApp === 'function';
}

function appLatest(i) {
  if (selfUpdating()) {
    try { return JSON.parse(tvCall('latestApp') || 'null') || {}; } catch (e) { return {}; }
  }
  return { code: i.apk_version || 0, name: i.apk_version_name || '' };
}

function appOld(i) {
  return APP && (appLatest(i).code || 0) > (+tvCall('getVersion') || 0);
}

// Questa app vuole un server piu' nuovo (livello API in /api/info)
function serverTooOld(i) {
  return APP && typeof tvApp.minServerApi === 'function' && (+tvCall('minServerApi') || 1) > (i.api || 1);
}

function appWhere() {
  return selfUpdating() ? 'È uscita la ' : 'Sul PC c\'è la ';
}

// Le righe dell'elenco sul telefono: le stesse aree del menu a due colonne (settingsAreas),
// con accanto com'e' adesso (value; con state 'warn' in giallo: c'e' qualcosa da sistemare)
function settingsRows(i, u, sh) {
  var off = libs.reduce(function (n, l) { return n + (l.folders || []).filter(function (f) { return !f.online; }).length; }, 0);
  var user = auth && auth.user || {};
  var now = {
    account: { face: user.name, label: user.name,
      desc: user.linked ? 'Il tuo account' + (user.admin ? ' · amministratore' : '') + ' · ' + syncState().text
        : 'Su questo PC, senza account' + (auth && auth.cloud ? ' · entra con un account' : '') },
    tvlink: { href: '#/tv' },
    libraries: { value: off ? (off === 1 ? 'Una cartella offline' : off + ' cartelle offline') : (libs.length ? String(libs.length) : 'Nessuna raccolta'),
      state: off || !libs.length ? 'warn' : '' },
    catalog: { value: i.scanning ? 'Lettura…' : (i.tmdb ? 'Attive' : 'Non attive'), state: i.scanning || i.tmdb ? '' : 'warn' },
    sharing: { value: !sh ? '' : sh.sharing ? 'Attiva' : 'Spenta' },
    pcs: { value: i.devices_full ? 'Troppi dispositivi' : '', state: 'warn' },
    updates: { value: !(u && u.enabled) ? '' : u.error || u.access === false ? 'Da controllare'
        : u.phase ? 'In corso' : u.available ? 'Disponibile' : 'Aggiornato',
      state: u && (u.error || u.access === false || u.available || u.phase) ? 'warn' : '' },
    device: { tag: reachTag(hereReach()) },
    app: { value: appOld(i) ? 'Da aggiornare' : (appLatest(i).code ? 'Aggiornata' : ''), state: appOld(i) ? 'warn' : '' }
  };
  var rows = settingsAreas().map(function (a) { return Object.assign({ area: a[0], label: a[1], group: a[2] }, now[a[0]]); });
  // Le novita' dell'ultimo aggiornamento stanno con il server; Esci da solo, in fondo
  if (i.updated && !guestHere()) {
    rows.splice(rows.map(function (r) { return r.group; }).lastIndexOf('server') + 1, 0,
      { area: 'news', group: 'server', href: '#/news', label: 'Novità' });
  }
  if (auth && auth.cloud && auth.user) rows.push({ area: 'logout', group: '', act: 'logout', label: 'Esci' });
  return rows;
}

// L'app per la TV (e per i telefoni Android): indirizzo e QR da inquadrare
async function apkPanel(title) {
  var link = await api('/apk-link').catch(function () { return null; });
  if (!link || !link.apk) {
    return '<div class="panel"><h2>' + title + '</h2><p>Sul PC non c\'è ancora l\'app Android: arriva con il prossimo aggiornamento di BunkerPlex.</p></div>';
  }
  if (!link.url) {
    return '<div class="panel"><h2>' + title + '</h2><p>Non conosco ancora l\'indirizzo di questo PC nella rete di casa: rilancia «Installa BunkerPlex» sul computer, oppure apri questa pagina da un altro dispositivo di casa.</p></div>';
  }
  return '<div class="panel"><h2>' + title + '</h2><div class="apkqr">' +
    (link.svg ? '<div class="qrtile" role="img" aria-label="Codice QR per scaricare l\'app">' + link.svg + '</div>' : '') +
    '<div class="apktext"><p>Inquadra il codice con la fotocamera del telefono Android: scarica l\'app da questo PC.' +
      (TV ? '' : ' Per la TV è più comodo «Installa sulla TV dal PC» qui sopra; in alternativa apri lo stesso indirizzo sulla TV con l\'app «Downloader».') + '</p>' +
    '<p class="apkurl num">' + esc(link.url) + '</p>' +
    (APP ? '' : '<div class="actions" style="margin-top:.4rem"><a class="btn f" href="/BunkerPlex.apk" download data-key="apk">Scarica BunkerPlex.apk</a></div>') +
    '</div></div></div>';
}

// Da ospite il PC e' di un altro (e magari in un'altra casa): l'app si scarica da Internet
var APK_URL = 'https://github.com/xFra96/bunkerplex/releases/download/app-tv/BunkerPlex.apk';
function apkWebPanel() {
  return '<div class="panel"><h2>App Android per telefono e TV</h2><div class="apkqr">' +
    '<div class="qrtile" role="img" aria-label="Codice QR per scaricare l\'app">' + qrSvgRows(qrRows(APK_URL)) + '</div>' +
    '<div class="apktext"><p>Inquadra il codice con la fotocamera del telefono Android: scarica l\'app, che poi si aggiorna da sola.</p>' +
    '<p>Per la TV (Google TV, Android TV, Fire TV) si installa dal telefono: apri l\'app, Impostazioni → Collegamento e visione → «Installa sulla TV».</p>' +
    (APP ? '' : '<div class="actions" style="margin-top:.4rem"><a class="btn f" href="' + APK_URL + '" data-key="apkweb">Scarica BunkerPlex.apk</a></div>') +
    '</div></div></div>';
}
