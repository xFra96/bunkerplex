// ---------------------------------------------------------------- App sul telefono (PWA)
// Dal browser del telefono BunkerPlex si mette sulla schermata Home e si apre a
// tutto schermo, con tutte le funzioni del PC. Il browser lo permette solo da una
// pagina sicura (https, o un indirizzo http segnato a mano come sicuro in Chrome).
var installEvt = null;
var STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
var IOS = UA.ios;
// Safari (e ogni browser su iPhone, che sotto e' Safari): la conversione arriva in HLS
var HLS = !APP && UA.safari &&
  !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl');
// Smart TV (Samsung) nel browser: anche il suo lettore legge l'HLS. Si usa se l'MP4
// convertito non parte entro 8 s o da' errore, e la TV lo ricorda (TV_HLS_KEY).
// Nell'app Samsung i video li legge il lettore della TV (avVideo).
var TIZEN_VER = UA.tizenVer;
var TV_HLS = SMART_TV && !HLS && (function () {
  try { return !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl'); } catch (e) { return false; }
})();
var TV_HLS_KEY = 'bpTvHls';
if (TV_HLS && (function () {
  try { return localStorage.getItem(TV_HLS_KEY) === '1'; } catch (e) { return false; }
})()) HLS = true;
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  installEvt = e;
  if (/^#\/settings\/apps/.test(location.hash)) render();
  getAppRefresh();
});
window.addEventListener('appinstalled', function () {
  installEvt = null;
  getAppStore({ installed: Date.now() });
  toast('BunkerPlex è sulla schermata Home');
  if (/^#\/settings\/apps/.test(location.hash)) render();
  getAppRefresh();
});
if (!APP && window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(function () {});
}

// Da fuori casa: il QR apre l'app sul telefono con questo server gia' scelto. L'indirizzo
// pubblico del server (Tailscale Funnel, vedi /api/public) lo fa accendere lei quando serve.
async function publicPanel() {
  var p = await api('/public').catch(function () { return null; });
  if (!p || !p.available || TVLOOK) return '';
  var manage = auth && auth.user && auth.user.linked && !auth.user.guest;
  var body, retry = '';
  if (p.on && p.url) {
    body = '<p>Il tuo server si apre anche fuori casa, sempre con il login: non c\'è niente da installare o da accendere. Gli altri utenti ci arrivano solo se condividi (Impostazioni → Condivisione e accesso).</p>' +
      '<div class="apkqr"><div class="qrtile" role="img" aria-label="Codice QR per aprire BunkerPlex con questo server">' + p.svg + '</div>' +
      '<div class="apktext"><p>Inquadra il QR con la fotocamera del telefono: si apre BunkerPlex con <b>' + esc(srvLabel()) + '</b> già scelto, anche fuori casa. ' +
      'È lo stesso BunkerPlex di sempre: su Android con la sua app, su iPhone e computer come web app.</p><p class="apkurl num">' + esc(p.url) + '</p></div></div>';
  } else if (p.wanted) {
    body = '<p>' + (p.error ? '<span class="nodot">●</span> ' + esc(p.error) : 'Preparo l\'indirizzo per raggiungere il server da fuori casa…') + '</p>';
    if (!p.error) setTimeout(function () { if (/^#\/settings\/(apps|pcs)/.test(location.hash)) render(); }, 5000);
    else if (manage) retry = '<div class="actions"><button class="btn f" data-act="publicretry" data-key="publicretry">Riprova</button></div>';
  } else {
    body = '<p>Entra con il tuo account (Impostazioni → Account): da quel momento il server si apre anche fuori casa, sempre con il login.</p>';
  }
  return '<div class="panel"><h2>Da fuori casa</h2>' + body + retry + '</div>';
}

function installPanel() {
  if (APP || TVLOOK || STANDALONE) return '';
  var body;
  if (installEvt) {
    body = '<p>Mettila sulla schermata Home: si apre a tutto schermo, come un\'app, con tutte le funzioni.</p>' +
      '<div class="actions"><button class="btn primary f" data-act="pwainstall" data-key="pwainstall">Installa l\'app</button></div>';
  } else if (IOS) {
    body = '<p>In Safari tocca <b>Condividi</b> e poi <b>Aggiungi alla schermata Home</b>: si apre a tutto schermo, come un\'app.</p>';
  } else if (!window.isSecureContext) {
    body = '<p>Questa pagina arriva in http dalla rete di casa: Chrome la mette sulla schermata Home solo come collegamento, che si apre nel browser.</p>' +
      '<p>Per l\'app vera, a tutto schermo, sul telefono Android (una volta sola):</p>' +
      '<ol class="steps"><li>apri <b class="num">chrome://flags</b> in Chrome</li>' +
      '<li>cerca <b>Insecure origins treated as secure</b>, scrivi <b class="num">' + esc(location.origin) + '</b> e scegli <b>Enabled</b></li>' +
      '<li>tocca <b>Relaunch</b>, torna qui e premi <b>Installa l\'app</b></li></ol>' +
      '<p><small>Con Tailscale (indirizzo https) l\'app funziona anche fuori casa, senza cambiare nulla in Chrome.</small></p>';
  } else {
    body = '<p>Nel menu del browser scegli <b>Installa app</b> o <b>Aggiungi a schermata Home</b>: si apre a tutto schermo, come un\'app.</p>';
  }
  return '<div class="panel"><h2>App sulla schermata Home</h2>' + body + '</div>';
}

// ---- Dall'indirizzo pubblico (*.ts.net) e dalla PWA centrale: l'app giusta per il dispositivo
// Chi apre BunkerPlex in un browser, dall'indirizzo pubblico di un server (Tailscale
// Funnel) o dal servizio account (PWA centrale, l'APK arriva da /app/BunkerPlex.apk):
// - Android (telefono e tablet): solo l'app. Al posto di BunkerPlex c'e' la pagina per
//   scaricare l'APK (la copia che tiene il server, /BunkerPlex.apk, anche prima
//   dell'accesso), sempre, anche nella web app installata da Chrome;
// - TV Android (Google TV, Fire TV, Bravia...) col suo browser: lo stesso APK (la stessa
//   app del telefono: sulla TV ha l'aspetto da TV e il player della TV);
// - iPhone, iPad e computer (solo da ts.net; la PWA centrale e' gia' la loro app): il browser va bene, con l'invito a installare la web app
//   (sulla pagina d'accesso una scheda sopra il modulo, dopo l'accesso una barra in
//   basso). «Continua nel browser» la mette da parte per la visita, «Ce l'ho gia'» per
//   un mese. Le altre TV (Samsung, LG...) restano col browser.
// Mai dentro le app (telefono, TV). Sulla PWA centrale restano raggiungibili anche da
// Android le pagine aperte da un QR o da un'email (TV da collegare, attivazione,
// accesso, password): finite quelle, compare la pagina dell'app.
var PUBLIC_HOST = /\.ts\.net$/i.test(location.hostname);
var GETAPP_DAYS = 30;
var getApp = { started: false, info: null };
var GA_TEXT = {
  android: {
    ico: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="2.5" width="11" height="19" rx="2.2"/><path d="M10.5 18.5h3"/></svg>',
    title: 'Installa l\'app BunkerPlex', sub: 'Su Android BunkerPlex si usa con la sua app: video col player del telefono, e si aggiorna da sola.',
    file: 'BunkerPlex.apk', btn: 'Scarica l\'app' },
  tv: {
    ico: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M8 2.5l4 3.5 4-3.5"/></svg>',
    title: 'Installa BunkerPlex sulla TV', sub: 'Sulla TV BunkerPlex si usa con la sua app: aspetto da TV, video col player della TV, e si aggiorna da sola.',
    file: 'BunkerPlex.apk', btn: 'Scarica l\'app per la TV' },
  ios: {
    ico: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M8.5 10.5h-2v10h11v-10h-2"/></svg>',
    title: 'Metti BunkerPlex sulla schermata Home', sub: 'Si apre a tutto schermo, come un\'app. Niente da scaricare.',
    bar: 'Mettila sulla Home', barsub: 'Si apre come un\'app', btn: 'Come si fa',
    mini: 'Metti BunkerPlex sulla schermata Home', done: 'L\'ho già fatto' },
  pc: {
    ico: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    title: 'Installa BunkerPlex sul computer', sub: 'Si apre nella sua finestra, come un programma. Niente da scaricare.',
    bar: 'Installa BunkerPlex', barsub: 'Si apre come un programma', btn: 'Installa',
    mini: 'Installa BunkerPlex sul computer', done: 'L\'ho già installata' }
};
var GA_DOWN = '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/></svg>';
var GA_X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

function getAppKind() {
  if (APP || !(PUBLIC_HOST || CENTRAL)) return '';
  if (UA.android) return UA.tvAndroid ? 'tv' : 'android';
  if (CENTRAL) return '';            // PWA centrale: iPhone e computer usano lei
  if (STANDALONE || TVLOOK || UA.tvOther) return '';
  if (IOS) return 'ios';
  return UA.computer ? 'pc' : '';
}

// Android e TV Android: dal browser niente BunkerPlex, solo l'app
function getAppOnly() {
  var kind = getAppKind();
  return (kind === 'android' || kind === 'tv') && !(CENTRAL && cFlowPending());
}

// PWA centrale: un passo dell'account aperto da un QR o da un'email (TV da collegare,
// server da adottare, attivazione, accesso, password, Google, verifica) si finisce nel
// browser anche su Android; dopo, al posto di BunkerPlex, la pagina dell'app.
function cFlowPending() {
  return /^#\/(tv|pair|collega|attiva|entra|reset)(\/|\?|$)/.test(location.hash) ||
    cTvPending() !== null || cClaimPending() !== null || !!cache.cLogin || !!cache.c2fa || !!cgLoad() ||
    !!(C.user && C.user.must_change);
}

function getAppStore(add) {
  var s = {};
  try { s = JSON.parse(localStorage.getItem('fpGetApp')) || {}; } catch (e) { /* niente */ }
  if (add) {
    Object.keys(add).forEach(function (k) { s[k] = add[k]; });
    try { localStorage.setItem('fpGetApp', JSON.stringify(s)); } catch (e) { /* niente */ }
  }
  return s;
}
// Aperta come web app installata: il browser se lo ricorda (sul computer e' lo stesso)
if (!APP && STANDALONE) getAppStore({ installed: Date.now() });

// iPhone e computer: '' = da mostrare, 'later' = messo da parte per la visita, 'done' = c'e' gia'
function getAppState() {
  var s = getAppStore();
  if (s.installed || (s.done && Date.now() - s.done < GETAPP_DAYS * 864e5)) return 'done';
  try { if (sessionStorage.getItem('fpGetApp') === 'later') return 'later'; } catch (e) { /* niente */ }
  return '';
}

function getAppSteps(kind) {
  if (kind === 'android') {
    return ['Tocca <b>Scarica l\'app</b>. Se Chrome chiede conferma, scegli <b>Scarica comunque</b>.',
      'Apri <b>BunkerPlex.apk</b> dalla notifica o da <b>Download</b>. Se Android lo blocca, tocca <b>Impostazioni</b>, ' +
        'accendi <b>Consenti da questa origine</b> e torna indietro: <b>Installa</b>.',
      CENTRAL ? 'Apri <b>BunkerPlex</b> ed entra con il tuo account.' : 'Apri <b>BunkerPlex</b>, entra con il tuo account e scegli questo server.'];
  }
  if (kind === 'tv') {
    return ['Premi <b>Scarica l\'app per la TV</b>.',
      'Scegli <b>Installa</b>. Se non si apre da solo: apri l\'app dei file della TV (<b>File</b> o <b>Gestione file</b>), entra in <b>Download</b> e scegli <b>BunkerPlex.apk</b>. ' +
        'Se la TV lo blocca, nelle sue impostazioni consenti a quell\'app di installare le <b>app sconosciute</b> e riprova.',
      'Apri <b>BunkerPlex</b> sulla TV e collegala dal telefono: la TV entra da sola.'];
  }
  if (kind === 'ios') {
    var share = '<b>Condividi</b> ' + GA_TEXT.ios.ico;
    return ['Tocca ' + share + (UA.iosOtherBrowser ? ' nel menu del browser.'
        : ' nella barra di Safari (se non lo vedi, è nel menu <b>⋯</b>).'),
      'Scegli <b>Aggiungi alla schermata Home</b> (scorri l\'elenco se non c\'è), poi <b>Aggiungi</b>.',
      'Apri <b>BunkerPlex</b> dalla schermata Home ed entra con il tuo account.'];
  }
  var first;
  if (UA.browser === 'Edge') first = 'Nel menu <b>⋯</b> di Edge scegli <b>App</b> → <b>Installa BunkerPlex</b>.';
  else if (UA.browser === 'Firefox') first = 'Firefox non installa le app: apri questo indirizzo in <b>Chrome</b> o <b>Edge</b> e scegli <b>Installa</b>.';
  else if (UA.safari) first = 'Nel menu <b>File</b> di Safari scegli <b>Aggiungi al Dock</b>.';
  else first = 'Premi l\'icona di installazione a destra nella barra degli indirizzi, o cerca <b>Installa BunkerPlex</b> nel menu <b>⋮</b> del browser.';
  return [first, 'Apri <b>BunkerPlex</b> come un programma ed entra con il tuo account.'];
}

function getAppHead(t) {
  return '<div class="gahead"><span class="gaico">' + t.ico + '</span><div><b>' + t.title + '</b><small>' + t.sub + '</small></div></div>';
}

function getAppList(kind) {
  return '<ol class="gasteps">' + getAppSteps(kind).map(function (s) { return '<li>' + s + '</li>'; }).join('') + '</ol>';
}

// L'APK: la copia del server, o sulla PWA centrale l'ultima release (/app del servizio account)
function gaApkHref(t) {
  return CENTRAL ? '/app/' + t.file : '/' + t.file;
}

// Android e TV Android: la pagina che prende il posto di BunkerPlex
function getAppOnlyCard(kind) {
  var t = GA_TEXT[kind];
  var info = getApp.info || {};
  var missing = info.apk === false;
  var note = getApp.started
    ? '<p class="ganote">Download avviato: ' + (kind === 'tv' ? 'aprilo dai download del browser.' : 'lo trovi nelle notifiche o in <b>Download</b>.') + '</p>'
    : missing ? '<p class="ganote warn">Il server sta ancora prendendo l\'app: se il download non parte, riprova tra qualche minuto.</p>' : '';
  return '<div class="getapp only">' + getAppHead(t) +
    '<a class="btn primary block f" data-autofocus href="' + gaApkHref(t) + '" download="' + t.file + '" data-apk data-key="gaapk">' + GA_DOWN + t.btn + '</a>' +
    note + getAppList(kind) +
    '<p class="gaafter">' + (kind === 'tv'
      ? 'Se il browser non scarica (su Fire TV succede spesso), installa l\'app <b>Downloader</b> e scrivi l\'indirizzo <b class="num">' +
        esc(CENTRAL ? location.host + '/app' : location.origin + gaApkHref(t)) + '</b>'
      : 'Hai già l\'app? Aprila dalle app del telefono: su Android BunkerPlex non si usa dal browser.') + '</p></div>';
}

// iPhone e computer: la scheda (sheet false sulla pagina d'accesso, true nella finestra aperta dalla barra)
function getAppCard(kind, sheet) {
  var t = GA_TEXT[kind];
  var steps = true;
  var main = '';
  if (kind === 'pc' && installEvt) {
    main = '<button class="btn primary block f" data-act="gainstall" data-key="gainstall">Installa l\'app</button>';
    steps = false;
  }
  return '<div class="getapp' + (sheet ? ' insheet' : '') + '">' + getAppHead(t) + main + (steps ? getAppList(kind) : '') +
    '<div class="garow"><button class="galink f" data-act="gadone" data-key="gadone">' + t.done + '</button>' +
    '<button class="galink f" data-act="galater" data-key="galater">Continua nel browser</button></div></div>';
}

// Il posto sulla pagina d'accesso (e sulla pagina dell'app per Android): la scheda, o una riga se messa da parte
function getAppSlot() {
  var kind = getAppKind();
  var inner = '';
  if (getAppOnly()) inner = getAppOnlyCard(kind);
  else if (kind) {
    var st = getAppState();
    inner = st === 'done' ? '' : st === 'later'
      ? '<button class="gamini f" data-act="gashow" data-key="gashow">' + GA_TEXT[kind].ico + '<span>' + GA_TEXT[kind].mini + '</span></button>'
      : getAppCard(kind, false);
  }
  return '<div id="gaslot">' + inner + '</div>';
}

// Al posto di ogni pagina, su Android (la chiama gate)
async function getAppPage() {
  if (!getApp.info) getApp.info = await api('/info').catch(function () { return {}; });
  return authShell(getAppSlot());
}

function getAppSheet() {
  var kind = getAppKind();
  if (!kind || getAppOnly()) return;
  modal.classList.remove('corner', 'friendsnow');
  modalState = { getapp: true, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet gasheet">' + getAppCard(kind, true) + '</div>';
  modal.hidden = false;
  var first = modal.querySelector('.btn') || modal.querySelector('.f');
  if (first) first.focus();
}

// iPhone e computer dopo l'accesso: la barra in basso (nascosta sulle pagine d'accesso e durante i video).
// Chiusa con la X («Non ora») resta solo la sua icona, tonda in basso a destra: un clic e torna la barra.
function markGetApp() {
  if (!currentHash) return;          // prima pagina non ancora disegnata
  var kind = getAppKind();
  var st = kind && !getAppOnly() ? getAppState() : 'done';
  var on = st !== 'done';
  var mini = st === 'later';
  var bar = document.getElementById('getapp');
  document.body.classList.toggle('gaon', on && !mini);
  if (!on) { if (bar) bar.hidden = true; return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'getapp';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'App BunkerPlex');
    document.body.appendChild(bar);
  }
  var t = GA_TEXT[kind];
  bar.classList.toggle('mini', mini);
  if (mini) {
    bar.innerHTML = '<button class="gaico gare f" data-act="gashow" data-key="gashow" aria-label="' + esc(t.mini) + '" title="' + esc(t.mini) + '">' + t.ico + '</button>';
    bar.hidden = false;
    return;
  }
  bar.innerHTML = '<span class="gaico">' + t.ico + '</span><span class="gatxt"><b>' + t.bar + '</b><small>' + t.barsub + '</small></span>' +
    '<button class="btn primary small f" data-act="gaopen" data-key="gaopen">' + t.btn + '</button>' +
    '<button class="gax f" data-act="galater" data-key="gax" aria-label="Non ora" title="Non ora">' + GA_X + '</button>';
  bar.hidden = false;
}

function getAppRefresh() {
  var slot = document.getElementById('gaslot');
  if (slot) slot.outerHTML = getAppSlot();
  if (modalState && modalState.getapp) {
    var kind = getAppKind();
    if (!kind || getAppState()) closeModal();
    else modal.firstChild.innerHTML = getAppCard(kind, true);
  }
  markGetApp();
}

// Il pulsante dell'APK scarica da se' (link vero): poi si dice dove trovarlo
document.addEventListener('click', function (e) {
  if (!(e.target.closest && e.target.closest('[data-apk]'))) return;
  setTimeout(function () { getApp.started = true; getAppRefresh(); }, 150);
});

Object.assign(actions, {
  publicretry: function () {
    post('/public', {}).then(function () {
      toast('Riprovo ad accendere l\'indirizzo da fuori casa…');
      setTimeout(render, 4000);
    }, function (e) { toast(e.message); });
  },
  // Invito a installare dall'indirizzo pubblico (vedi getAppKind)
  gaopen: function () {
    if (getAppKind() === 'pc' && installEvt) { actions.gainstall(); return; }
    getAppSheet();
  },
  gainstall: function () {
    if (!installEvt) { getAppRefresh(); return; }
    var e = installEvt;
    installEvt = null;
    e.prompt();
    (e.userChoice || Promise.resolve()).then(getAppRefresh, getAppRefresh);
  },
  gashow: function () {
    try { sessionStorage.removeItem('fpGetApp'); } catch (e) { /* niente */ }
    getAppRefresh();
  },
  galater: function () {
    try { sessionStorage.setItem('fpGetApp', 'later'); } catch (e) { /* niente */ }
    getAppRefresh();
  },
  gadone: function () {
    getAppStore({ done: Date.now() });
    toast('Va bene: per un mese non te lo ricordo più');
    getAppRefresh();
  },
  pwainstall: function () {
    if (!installEvt) return;
    var e = installEvt;
    installEvt = null;
    e.prompt();
    (e.userChoice || Promise.resolve()).then(function () { render(); });
  }
});
