// ---------------------------------------------------------------- Accesso
// Ogni volta che si apre BunkerPlex: 1) l'accesso (se e' ancora valido si salta),
// 2) quale server guardare (questo, i tuoi altri PC, quelli degli amici),
// 3) «Chi guarda?» se l'account ha piu' profili.

var LOGO = '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="6" y="6" width="24" height="24" rx="7" fill="#2fe39a"/><rect x="34" y="6" width="24" height="24" rx="12" fill="#b88cff"/><rect x="6" y="34" width="24" height="24" rx="7" fill="#5cc8ff"/><rect x="34" y="34" width="24" height="24" rx="7" fill="#ffd166"/><path d="M41.5 39.5v13l10.5-6.5z" fill="#06100b"/></svg>';
var GOOGLE_G = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
var SRV_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
var FRIEND_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14.6c2.6.2 4.4 1.9 5 4.9"/></svg>';
var PLUS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

function authShell(inner, wide) {
  // wide: piu' largo; 'xwide': largo per la griglia dei server o dei profili
  // L'ingranaggio sta in fondo: si vede in alto a destra, ma il primo elemento resta quello della pagina
  return '<div class="auth"><div class="authcard' + (wide ? ' wide' : '') + (wide === 'xwide' ? ' xwide' : '') + '">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' + inner + '</div>' + cAppLink() + '</div>';
}

// ---- Scelta del server: card in griglia, divise in sezioni, con la ricerca quando sono tante.
// La usano la PWA centrale (cServersPage) e il server di casa (serversPage).
var SRV_FIND_FROM = 7;          // da quante card compare «Cerca»

// Le icone che il proprietario puo' dare al suo server (stessi nomi di LOOK_ICONS nel Worker)
var SRV_LOOK_ICONS = {
  tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
  star: '<path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1 6.2L12 17.4 6.5 20.3l1-6.2L3 9.7l6.2-.9z"/>',
  heart: '<path d="M12 20s-7-4.4-9-9a4.8 4.8 0 0 1 9-3 4.8 4.8 0 0 1 9 3c-2 4.6-9 9-9 9z"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  game: '<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M7 11v3M5.5 12.5h3M15 12h.01M18 14h.01"/>',
  cloud: '<path d="M7 18a4.5 4.5 0 0 1-.5-9 6 6 0 0 1 11.4 1.5A4 4 0 0 1 17.5 18z"/>'
};
function srvLookIcon(name) {
  return SRV_LOOK_ICONS[name] ? '<svg viewBox="0 0 24 24" aria-hidden="true">' + SRV_LOOK_ICONS[name] + '</svg>' : '';
}

function srvHue(text) {
  var h = 0;
  String(text || '').split('').forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) % 360; });
  return h;
}

// ---- Locale o online: come arriva QUESTO dispositivo a un server. Ogni dispositivo
// entra nella rete dove si trova e mostra cio' che raggiunge da li': online va bene,
// locale e' meglio (piu' veloce, e va anche senza Internet).
//   'pc'  = localhost: il server e' su questo stesso PC
//   'lan' = stessa rete (IP privato, nome di casa con certificato): niente Internet
//   'net' = via Internet: indirizzo pubblico del server (ts.net) o rete Tailscale (100.x)
var REACH = {
  pc: { tag: 'Locale', cls: 'local', how: 'su questo PC', card: 'Server su questo PC',
    note: 'Il server è su questo stesso PC: niente rete e niente Internet.' },
  lan: { tag: 'Locale', cls: 'local', how: 'nella stessa rete', card: 'Server sulla rete locale',
    note: 'Stessa rete del server, senza passare da Internet: più veloce, e funziona anche quando Internet non va.' },
  net: { tag: 'Online', cls: 'net', how: 'via Internet', card: 'Accesso remoto disponibile',
    note: 'Arrivi al server via Internet, dal suo indirizzo pubblico: funziona da ovunque. Nella stessa rete del server sarebbe locale, e più veloce.' }
};
var PRIVATE_IP = /^(10|127|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\.\d+\.\d+/;

function reachOf(url) {
  var host = '';
  if (!url) return '';            // PWA centrale prima di aprire un server
  if (LAN_VIA_APP && url.indexOf(LAN_VIA_APP) === 0) url = 'http://' + url.slice(LAN_VIA_APP.length);
  var net = LAN_VIA_APP.replace(/__lan\/$/, '__net/');
  if (LAN_VIA_APP && url.indexOf(net) === 0) url = 'https://' + url.slice(net.length);
  try { host = new URL(url, location.href).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch (e) { return ''; }
  if (!host) return '';
  if (host === 'localhost' || /\.localhost$/.test(host) || /^127\./.test(host) || host === '::1') return 'pc';
  if (/\.ts\.net$/.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 'net';
  // Il nome di casa con certificato e' <ip-con-trattini>.<pc>.<dominio>
  if (PRIVATE_IP.test(host) || PRIVATE_IP.test(host.split('.')[0].replace(/-/g, '.'))) return 'lan';
  if (host.indexOf('.') < 0 || /\.(local|lan|home\.arpa)$/.test(host) || /^f[cde][0-9a-f]{2}:/.test(host)) return 'lan';
  return 'net';
}

// Il server aperto adesso: nella PWA centrale l'indirizzo scelto, se no la pagina stessa
function hereReach() {
  return reachOf(CENTRAL ? C.base : location.href);
}

// In locale (stesso PC o stessa rete del server): il player non mostra la velocita' della linea
function hereLocal(p) {
  var r = hereReach();
  return r === 'pc' || r === 'lan';
}

function reachTag(kind) {
  var r = REACH[kind];
  return r ? '<span class="reach ' + r.cls + '">' + r.tag + '</span>' : '';
}

// Il nome del server aperto (per le impostazioni: sono le sue)
function srvLabel() {
  return (auth && auth.pc) || (CENTRAL && C.name) || 'Questo server';
}

// Sotto il titolo della scelta del server: cosa vogliono dire le due etichette
function reachLegend(kinds) {
  var local = kinds.indexOf('lan') >= 0 || kinds.indexOf('pc') >= 0, net = kinds.indexOf('net') >= 0;
  if (!local && !net) return '';
  return '<p class="srvlegend">' +
    (local ? '<span>' + reachTag('lan') + ' stessa rete o questo PC, senza Internet</span>' : '') +
    (net ? '<span>' + reachTag('net') + ' via Internet</span>' : '') + '</p>';
}

// Sotto il nome della card: di chi e' il server (icona) e come ci si arriva (Locale/Online),
// fuori dall'immagine per lasciarla pulita. Il tooltip spiega cosa vogliono dire.
function srvMeta(icon, tip, tag) {
  return '<span class="srvmeta">' +
    (icon ? '<span class="srvkind" title="' + esc(tip) + '">' + icon + '</span>' : '') +
    (tag ? '<span class="reach ' + tag.cls + '" title="' + esc(tag.note) + '">' + tag.tag + '</span>' : '') + '</span>';
}

// c: {act, arg, key, name, sub, icon, tip, off, on, first, reach ('pc'|'lan'|'net'), look: {icon, image}, edit}
function srvCard(c) {
  var tag = REACH[c.reach];
  var tip = c.tip || (c.icon === FRIEND_ICON ? 'Server di un altro utente: lo condivide con tutti' : 'Il tuo server, collegato al tuo account');
  var initial = (String(c.name || '?').trim()[0] || '?').toUpperCase();
  var look = c.look || {};
  var img = /^https?:\/\//.test(look.image || '') ? look.image : '';
  var face = img ? '' : (srvLookIcon(look.icon) ? '<span class="srvini ico">' + srvLookIcon(look.icon) + '</span>'
    : '<span class="srvini">' + esc(initial) + '</span>');
  return '<button class="srv f' + (c.off ? ' off' : '') + (c.on ? ' on' : '') + (c.edit ? ' edit' : '') + '"' + (c.first ? ' data-autofocus' : '') +
    ' data-act="' + c.act + '" data-arg="' + esc(c.arg) + '" data-key="' + esc(c.key) + '"' +
    ' data-find="' + esc((c.name + ' ' + (c.find || '')).toLowerCase()) + '">' +
    '<span class="srvart' + (img ? ' img' : '') + '" style="--h:' + srvHue(c.name) + (img ? ';background-image:url(\'' + esc(img) + '\')' : '') + '">' + face +
      (c.edit ? '<span class="srvpen">Modifica</span>' : '') +
      '<i class="srvdot' + (c.off ? '' : ' live') + '" title="' + (c.off ? 'Non raggiungibile' : 'Acceso') + '"></i></span>' +
    '<span class="srvtxt"><b>' + esc(c.name) + '</b><small>' + c.sub + '</small>' + srvMeta(c.icon, tip, tag) + '</span></button>';
}

// Le azioni sotto le card dei server: riquadri con icona, uguali su telefono, PC e TV
var TVSET_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="m8 2.5 4 3.5 4-3.5"/></svg>';
var FACE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1.8 1.8 5.2 1.8 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/></svg>';
function srvActs(list) {
  return '<nav class="srvacts">' + list.filter(Boolean).map(function (a) {
    return '<a class="srvact f" href="' + a.href + '" data-key="' + a.key + '">' + a.icon + '<span>' + esc(a.label) + '</span></a>';
  }).join('') + '</nav>';
}

// sections: [{title, cards: [html], extra: html}]; total = numero di card (per la ricerca)
function srvGrid(sections, total) {
  var find = total >= SRV_FIND_FROM
    ? '<input class="field srvfind f" id="srvfind" data-key="srvfind" type="search" autocomplete="off" spellcheck="false" placeholder="Cerca un server o un utente">'
    : '';
  return find + sections.map(function (s) {
    if (!s.cards.length && !s.extra) return '';
    return '<section class="srvsec"><h2>' + esc(s.title) + (s.cards.length ? ' <span>' + s.cards.length + '</span>' : '') + (s.tool || '') + '</h2>' +
      '<div class="srvgrid">' + s.cards.join('') + (s.extra || '') + '</div></section>';
  }).join('') + '<p class="authnote srvnone" hidden>Nessun server o utente con questo nome.</p>';
}

// La ricerca: nasconde le card che non c'entrano (e le sezioni rimaste vuote)
function srvMount() {
  var input = document.getElementById('srvfind');
  if (!input) return;
  function run() {
    var q = input.value.trim().toLowerCase();
    var any = false;
    view.querySelectorAll('.srvsec').forEach(function (sec) {
      var shown = 0;
      sec.querySelectorAll('.srv[data-find]').forEach(function (b) {
        var ok = !q || b.getAttribute('data-find').indexOf(q) >= 0;
        b.hidden = !ok;
        if (ok) shown++;
      });
      sec.hidden = !!q && !shown;
      if (shown) any = true;
    });
    var none = view.querySelector('.srvnone');
    if (none) none.hidden = !q || any;
  }
  input.addEventListener('input', run);
  run();
}

function googleWide() {
  if (!auth || !auth.google) return '';
  return '<div class="author"><span>oppure</span></div>' +
    '<button class="gbtn f" data-act="ggo" data-key="google">' + GOOGLE_G + '<span>Continua con Google</span></button>';
}

// Passo 1: email (o nome) e password, sotto Google. Niente altro.
function loginPage() {
  if (cache.s2fa) return authShell(twoFaForm(cache.s2fa.user, 's2fago', 's2facancel'));
  if (claimOpen() && !cache.claimNoQr) return claimLoginPage();
  var where = auth.pc || '';
  return authShell(getAppSlot() + '<h1>Accedi</h1>' +
    '<p class="authsub">' + (where ? 'al server <b>' + esc(where) + '</b>' : 'con il tuo account BunkerPlex') +
    (where && auth.owner && serverPageOnly() ? ' di <b>' + esc(auth.owner) + '</b>' : '') + '</p>' +
    '<input class="field f" id="lname" data-key="lname" data-autofocus type="email" inputmode="email" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="120" placeholder="Email o nome utente" value="' + esc(fieldValue('lname')) + '">' +
    '<input class="field f" id="lpass" data-key="lpass" type="password" autocomplete="current-password" data-enter="login" placeholder="Password">' +
    '<button class="btn primary block f" data-act="login" data-key="login">Entra</button>' +
    (auth.reset ? '<a class="authlink f" href="#/reset" data-key="forgot">Password dimenticata?</a>' : '') +
    googleWide() +
    (APP ? '<button class="authlink f" data-act="resetserver" data-key="resetserver">Cambia server</button>' : '') +
    claimBox());
}

function loginFailed(e) {
  if (e && e.data && e.data.need_2fa) { cache.s2fa = { t: e.data.need_2fa, user: e.data.user || '' }; render(); return true; }
  return false;
}

// ---- Verifica in due passaggi all'accesso: il codice dell'app di autenticazione
// (o uno dei codici di recupero). act: l'azione che lo manda; cancel: quella per tornare.
function twoFaForm(user, act, cancel) {
  return '<div class="authico">' + LOCK_ICON + '</div><h1>Verifica in due passaggi</h1>' +
    '<p class="authsub">' + (user ? 'Per <b>' + esc(user) + '</b>: s' : 'S') + 'crivi il codice a 6 cifre dell\'app di autenticazione</p>' +
    '<input class="field f num" id="tfacode" data-key="tfacode" data-autofocus inputmode="numeric" autocomplete="one-time-code" ' +
    'autocapitalize="characters" spellcheck="false" maxlength="11" data-enter="' + act + '" placeholder="123 456">' +
    '<label class="tfarem"><input type="checkbox" id="tfarem" class="f" data-key="tfarem"' + (TV || BROWSER_TV ? '' : ' checked') + '> ' +
      'Ricorda questo dispositivo per 30 giorni</label>' +
    '<button class="btn primary block f" data-act="' + act + '" data-key="' + act + '">Entra</button>' +
    '<p class="authnote">Niente telefono? Scrivi uno dei codici di recupero (es. ABCDE-FGHIJ).</p>' +
    '<button class="authlink f" data-act="' + cancel + '" data-key="' + cancel + '">Annulla</button>';
}

// «Ricorda questo dispositivo»: il gettone del servizio, per account (nome o email scritti)
function trustFor(name) {
  try { return localStorage.getItem('bp-trust:' + String(name || '').trim().toLowerCase()) || ''; } catch (e) { return ''; }
}

function trustSave(names, token) {
  if (!token) return;
  names.forEach(function (n) {
    if (!n) return;
    try { localStorage.setItem('bp-trust:' + String(n).trim().toLowerCase(), token); } catch (e) { /* niente */ }
  });
}

function rememberChecked() {
  var el = document.getElementById('tfarem');
  return !!(el && el.checked);
}

function c2faPage() {
  return authShell(twoFaForm(cache.c2fa.user, 'c2fago', 'c2facancel') + (C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : ''));
}

// Sul telefono (o sul PC): la pagina che apre il QR o il codice della TV
async function phonePairPage(code) {
  if (!auth) { try { await loadAuth(); } catch (e) { /* si chiede la password */ } }
  // La TV lo dice subito: «Codice aperto sul telefono»
  if (cache.pairSeen !== code) {
    cache.pairSeen = code;
    post('/auth/pair/' + code + '/seen').catch(function () { /* scaduto: lo dice il passo dopo */ });
  }
  var done = cache.pairDone && cache.pairDone.code === code ? cache.pairDone.name : '';
  if (done) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Fatto</h1>' +
      '<p class="authsub">La TV sta entrando come <b>' + esc(done) + '</b>. Puoi chiudere questa pagina.</p>' +
      '<a class="btn block f" data-autofocus href="#/home" data-key="pairhome">Apri BunkerPlex qui</a>');
  }
  if (auth && auth.user && cache.pairPw !== code) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Collega la TV</h1>' +
      '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 3) + ' ' + code.slice(3)) + '</b></p>' +
      '<p>La TV entra con il tuo account, <b>' + esc(auth.user.name) + '</b>. Poi lì scegli il server e chi guarda.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="pairme" data-arg="' + esc(code) + '" data-key="pairme">Collega come ' + esc(auth.user.name) + '</button>' +
      '<button class="authlink f" data-act="pairother" data-arg="' + esc(code) + '" data-key="pairother">Usa un altro account</button>');
  }
  var needNew = cache.pairNeedNew === code;
  return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Entra sulla TV</h1>' +
    '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 3) + ' ' + code.slice(3)) + '</b> · accedi qui e la TV entra da sola</p>' +
    '<input class="field f" id="lname" data-key="lname" data-autofocus type="email" inputmode="email" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="120" placeholder="Email o nome utente" value="' + esc(fieldValue('lname')) + '">' +
    '<input class="field f" id="lpass" data-key="lpass" type="password" autocomplete="current-password"' + (needNew ? '' : ' data-enter="pairsend"') + ' placeholder="' + (needNew ? 'Password provvisoria' : 'Password') + '" value="' + esc(fieldValue('lpass')) + '">' +
    (needNew ? '<p class="authsub">La password è provvisoria: scegline una tua, varrà su tutti i PC e le TV.</p>' +
      '<input class="field f" id="pnew" data-key="pnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
      '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="pairsend" placeholder="Ripeti la password nuova">' : '') +
    (cache.pair2fa === code ? '<p class="authsub">Verifica in due passaggi: scrivi anche il codice dell\'app di autenticazione (o uno di recupero).</p>' +
      '<input class="field f num" id="pcode" data-key="pcode" data-autofocus inputmode="numeric" autocomplete="one-time-code" maxlength="11" data-enter="pairsend" placeholder="Codice dell\'app">' : '') +
    '<button class="btn primary block f" data-act="pairsend" data-arg="' + esc(code) + '" data-key="pairsend">Entra sulla TV</button>' +
    (auth && auth.google && !CENTRAL ? '<div class="author"><span>oppure</span></div>' +
      '<button class="gbtn f" data-act="pairgoogle" data-arg="' + esc(code) + '" data-key="pairgoogle">' + GOOGLE_G + '<span>Continua con Google</span></button>' : '') +
    '<p class="authnote">Il tuo account è già su questo PC? Allora sulla TV basta sceglierlo in «Chi guarda?».</p>');
}

// Account invitato da Amministrazione: ha ancora il nome provvisorio, al primo accesso sceglie il suo
function needsName() {
  return !!(auth && auth.user && /^invito-[0-9a-f]{6}$/i.test(auth.user.name || ''));
}

function passwordPage(forced) {
  var naming = forced && needsName();
  return '<div class="page"><div class="panel login"><h1>' + (naming ? 'Benvenuto su BunkerPlex' : forced ? 'Scegli la tua password' : 'Cambia password') + '</h1>' +
    (naming ? '<p>Sei entrato con l\'invito. Scegli il tuo nome e una password tua: varranno su tutti i PC, telefoni e TV. Poi crei il tuo profilo.</p>' +
      '<input class="field f" style="margin-bottom:.6rem" id="pname" data-key="pname" data-autofocus maxlength="32" autocomplete="username" autocapitalize="none" placeholder="Il tuo nome (lettere, numeri, punto, trattino)">'
      : forced ? '<p>Il tuo account ha una password provvisoria. Scegline una tua: varrà su tutti i PC e le TV. Finché non lo fai funziona tutto, ma non si sincronizza.</p>'
      : '<p>Gli altri PC dove sei entrato ti chiederanno la password nuova.</p>') +
    '<input class="field f" style="margin-bottom:.6rem" id="pold" data-key="pold"' + (naming ? '' : ' data-autofocus') + ' type="password" autocomplete="current-password" placeholder="' + (naming ? 'Password provvisoria (dall\'email)' : forced ? 'Password provvisoria' : 'Password attuale') + '">' +
    '<input class="field f" style="margin-bottom:.6rem" id="pnew" data-key="pnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="changepw" placeholder="Ripeti la password nuova">' +
    '<div class="actions"><button class="btn primary f" data-act="changepw" data-arg="' + (forced ? '1' : '') + '" data-key="changepw">Salva</button>' +
    (naming ? '<button class="btn f" data-act="logout" data-key="pwlogout">Esci</button>'
      : forced ? '<button class="btn f" data-act="pwlater" data-key="pwlater">Più tardi</button>' : '<button class="btn f" data-act="goback" data-key="cancel">Annulla</button>') +
    '</div></div></div>';
}

function pwLater() {
  try { return sessionStorage.getItem('fpPwLater') === '1'; } catch (e) { return false; }
}

function whenDate(sec) {
  if (!sec) return 'mai';
  var d = new Date(sec * 1000);
  return d.toLocaleDateString('it-IT') + ' alle ' + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

// Segnale fisso in basso: account, ma il servizio non si raggiunge
function markOffline() {
  var on = !!(auth && auth.user && auth.user.linked && auth.offline);
  var el = document.getElementById('offpill');
  if (on && !el) {
    el = document.createElement('div');
    el.id = 'offpill';
    document.body.appendChild(el);
  }
  if (el) {
    el.hidden = !on;
    el.textContent = 'Offline · si sincronizza quando torna la rete';
  }
}

var device = devicePrefs();
// Chiavette e TV con poca memoria: animazioni ridotte da subito, senza aspettare che
// lo scorrimento perda colpi (si possono riaccendere da Impostazioni)
if (device.slow === undefined && ((navigator.deviceMemory && navigator.deviceMemory <= 1) ||
    (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2))) device.slow = true;
// Aspetto da TV: dentro l'app, da solo nel browser di una smart TV (si spegne da
// Impostazioni), oppure scelto a mano (o con ?tv=1)
var TVLOOK = TV || device.tv === true || (SMART_TV && device.tv !== false) || /[?&]tv=1/.test(location.search);
// Si entra dal telefono (QR e codice), mai con la password scritta col telecomando:
// nell'app TV e nel browser di una smart TV con l'aspetto da TV
var BROWSER_TV = SMART_TV && TVLOOK;
var TVLOGIN = TV || BROWSER_TV;
var smooth = 'smooth';               // 'auto' quando le animazioni sono ridotte

// Locandine in dissolvenza: un'immagine si mostra quando e' arrivata (html.imgfade in
// style.css). L'evento load non risale, ma si prende in fase di cattura per tutte.
document.addEventListener('load', function (e) {
  if (e.target && e.target.tagName === 'IMG') e.target.classList.add('imgok');
}, true);

function markLoadedImages(root) {
  var imgs = root.getElementsByTagName('img');
  for (var i = 0; i < imgs.length; i++) if (imgs[i].complete) imgs[i].classList.add('imgok');
}

// «Da vedere» e «Visto»: dopo la conferma il pulsante fa un piccolo scatto (.popped)
var popKeys = [];

function applyDevice() {
  var root = document.documentElement;
  var lite = device.anim === 'lite' || (device.anim !== 'full' && !!device.slow);
  smooth = lite ? 'auto' : 'smooth';
  root.classList.toggle('lite', lite);
  root.classList.toggle('imgfade', !lite);      // locandine in dissolvenza (style.css)
  root.classList.toggle('tv', TVLOOK);
  root.classList.toggle('bigposters', device.posters === 'big');
  document.body.classList.toggle('tv', TVLOOK);
}

function setKb(on) {
  if (kb === on && document.body.classList.contains('kb') === on) return;
  kb = on;
  document.body.classList.toggle('kb', on);
}

applyDevice();
setKb(TVLOOK);
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
