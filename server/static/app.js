/* BunkerPlex - interfaccia. Pensata per il telecomando (frecce + OK + Indietro)
   ma funziona anche con mouse e tastiera dal PC. */
(function () {
'use strict';

var view = document.getElementById('view');
var rail = document.getElementById('rail');
var modal = document.getElementById('modal');
var toastEl = document.getElementById('toast');
// L'app Android TV. Quella installata prima del cambio di nome in BunkerPlex
// (un'altra app per Android) si presenta col nome vecchio: funziona ancora, ma
// non puo' aggiornarsi da sola alla nuova e le si chiede di sostituirla.
var tvApp = window.BunkerPlexTV || window.FrancoPlexTV || null;
var OLD_TV_APP = !!tvApp && !window.BunkerPlexTV;
var APP = !!tvApp;                   // dentro l'app Android (TV o telefono): video col player nativo
// L'app sa dire se gira su un televisore. Una versione vecchia non lo sa: allora vale come TV.
var PHONE_APP = APP && typeof tvApp.isTv === 'function' && !callSafe(function () { return tvApp.isTv(); });
var TV = APP && !PHONE_APP;          // true dentro l'app su Android TV
// Dentro l'app Android la pagina https dell'account non puo' chiedere niente in http al
// server di casa (i WebView recenti lo bloccano come contenuto misto): chiede allora
// <questa pagina>/__lan/<ip:porta>/..., e l'app lo gira in http al server (LanProxy.kt).
// Le GET le prende l'app da sola; le altre passano dal ponte lanFetchAsync (lanFetch nelle
// app di prima: e' sincrono, la pagina resta ferma finche' il server non risponde).
var lanBridge = tvApp;
var LAN_VIA_APP = APP && typeof tvApp.lanFetch === 'function' && location.protocol === 'https:'
  ? location.protocol + '//' + location.host + '/__lan/' : '';
function lanUrl(u) {
  var m = LAN_VIA_APP && /^http:\/\/((?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}:\d{2,5}(?:\/.*)?)$/.exec(u || '');
  return m ? LAN_VIA_APP + m[1] : u;
}
if (LAN_VIA_APP) {
  (function () {
    var real = window.fetch.bind(window);
    var waiting = {};
    window.bpLanDone = function (id, text) {
      var done = waiting[id];
      if (done) { delete waiting[id]; done(text); }
    };
    window.fetch = function (input, opt) {
      var url = typeof input === 'string' ? input : '';
      var method = ((opt && opt.method) || 'GET').toUpperCase();
      var mine = url.indexOf(LAN_VIA_APP) === 0;
      if (!mine || method === 'GET' || method === 'HEAD') return real(input, opt);
      var h = {};
      var src = opt && opt.headers;
      if (src && typeof src.forEach === 'function' && !Array.isArray(src)) src.forEach(function (v, k) { h[k] = v; });
      else if (src) for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) h[k] = src[k];
      var body = opt && opt.body != null ? String(opt.body) : null;
      return new Promise(function (ok, ko) {
        function done(text) {
          var r;
          try { r = JSON.parse(text); } catch (e) { ko(new TypeError('Failed to fetch')); return; }
          if (!r.status) { ko(new TypeError(r.error || 'Failed to fetch')); return; }
          var empty = r.status === 204 || r.status === 304;
          ok(new Response(empty ? null : (r.body || ''), { status: r.status, headers: r.headers || {} }));
        }
        if (typeof lanBridge.lanFetchAsync === 'function') {
          var id = Math.floor(Math.random() * 1e8);
          waiting[id] = done;
          try { lanBridge.lanFetchAsync(String(id), method, url, JSON.stringify(h), body); }
          catch (e) { delete waiting[id]; ko(new TypeError('Failed to fetch')); }
          return;
        }
        setTimeout(function () {
          var text;
          try { text = tvApp.lanFetch(method, url, JSON.stringify(h), body); } catch (e) { text = ''; }
          done(text);
        }, 0);
      });
    };
  })();
}
// Dentro l'app per le TV Samsung (app/samsung) la pagina non sta in una cornice https:
// l'app la scarica dal servizio account e la apre dentro di se' (indirizzo file://),
// dandole l'indirizzo del servizio con <meta name="bp-tizen-app">. Cosi' la TV parla in
// http con il server di casa (da una pagina https il browser lo blocca) e lo usa in locale.
var TIZEN_HOME = (function () {
  var m = document.querySelector('meta[name="bp-tizen-app"]');
  return m && location.protocol === 'file:' ? String(m.getAttribute('content') || '').replace(/\/+$/, '') : '';
})();
var TIZEN_APP = !!TIZEN_HOME;
// L'indirizzo del sito (per i link che escono dalla TV: Google, email...)
var SITE = TIZEN_APP ? TIZEN_HOME : location.origin;
if (TIZEN_APP) {
  (function () {
    // Le chiamate al servizio account sono scritte come '/login', '/tv/...': qui vanno al servizio
    var real = window.fetch.bind(window);
    window.fetch = function (input, opt) {
      if (typeof input === 'string' && /^\/(?!\/)/.test(input)) input = TIZEN_HOME + input;
      return real(input, opt);
    };
  })();
}
function appExit() {
  try { tizen.application.getCurrentApplication().exit(); } catch (e) { window.close(); }
}
// Il browser di una smart TV senza Android (Samsung con Tizen, LG con webOS, Hisense con
// VIDAA...): niente app da installare, ma aspetto da TV e accesso dal telefono come nell'app
var SMART_TV = !APP && (/Tizen|Web0S|webOS|NetCast|HbbTV|VIDAA|SmartTV|SMART-TV/i.test(navigator.userAgent) ||
  /[?&]app=tizen/.test(location.search) || TIZEN_APP);
// Dentro l'app per le TV Samsung (tizen/): la pagina sta in una cornice dell'app, che le
// passa i tasti arrivati a lei e si chiude quando qui si preme Indietro dalla Home
var TV_WRAP = window.parent !== window && SMART_TV;
// Fuori dall'app (Google non accetta l'accesso dentro le app): browser del telefono
function openOutside(url) {
  tvApp.openUrl(url);
}
var kb = TV;                         // l'ultimo comando e' arrivato da tasti/telecomando
var focusMemory = {};                // pagina -> ultimo elemento selezionato
var scrollMemory = {};
var currentHash = '';
var renderToken = 0;
var player = null;
var modalState = null;
var cache = { pendingPlay: null, searchQuery: '', homeScroll: 0, navLib: null };
var scanWatch = true;
var libs = [];                       // le raccolte: [{id, name, movies, shows, folders}]
var libsLoadedAt = 0;
var friends = [];                    // gli amici collegati: [{n, name, online, error, libraries}]
var friendQuality = '720';           // come arrivano i video degli amici: 720, 1080, orig
var shareRequests = 0;               // richieste di condivisione ancora da guardare
var railSignature = '';
var stageMap = null;                 // Home: scheda -> dati per l'anteprima grande
var stageKey = '';
var stageTimer = 0;
var stageFlip = false;
var stageFeat = [];                  // Home: i titoli in primo piano a rotazione
var stageRot = 0;
var lastAutoRefresh = Date.now();
var cardData = {};                   // scheda -> dati del titolo (per il menu delle azioni)
var okRelease = false;               // OK appena rilasciato dopo una pressione lunga
var press = null;                    // OK tenuto premuto su una scheda
var chunk = null;                    // griglia lunga: le locandine si aggiungono un po' alla volta
var lastHtml = '';                   // l'ultima pagina disegnata
var enterTimer = 0;

// Icone disegnate (non caratteri speciali: su certe TV diventano emoji colorate)
var IC = {
  close: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  refresh: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4"/></svg>',
  az: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 17.5 7 6.5l3.5 11M4.8 13.5h4.4M13.5 7h6l-6 10.5h6"/></svg>',
  play: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.2v15.6L20.5 12z"/></svg>',
  pause: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.5h4.2v15H6zM13.8 4.5H18v15h-4.2z"/></svg>',
  check: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  plus: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  dots: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  back: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6"/></svg>',
  next: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5v15l10.5-7.5zM17 4.5h2.5v15H17z"/></svg>',
  vol: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9a4.2 4.2 0 0 1 0 6M18.6 6.4a8 8 0 0 1 0 11.2"/></svg>',
  mute: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5"/></svg>',
  cast: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 8V6.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H14M3.5 12a8 8 0 0 1 8 8M3.5 15.5A4.5 4.5 0 0 1 8 20M3.5 19.2v.8h.8"/></svg>',
  stop: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  shuffle: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7h3.2c2 0 3.4 1 4.6 2.8l1.4 2.4c1.2 1.8 2.6 2.8 4.6 2.8h3.2M3.5 17h3.2c1.4 0 2.5-.5 3.4-1.4M20.5 7h-3.2c-1.4 0-2.5.5-3.4 1.4M18 4.5 20.5 7 18 9.5M18 12.5l2.5 2.5-2.5 2.5"/></svg>',
  disk: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M7 14.5h4"/></svg>',
  folder: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7v11h17V9h-8l-2-2z"/></svg>',
  list: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h11M4 12h11M4 17.5h7M17.5 14.5v6M14.5 17.5h6"/></svg>',
  undo: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4.5 4.5 9 9 13.5M4.5 9H14a5.5 5.5 0 0 1 0 11h-3.5"/></svg>',
  bell: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5zM10 20.5h4"/></svg>',
  mic: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5"/></svg>'
};
function callSafe(fn) { try { return fn(); } catch (e) { return true; } }
var MORE = '<span class="more" data-menu title="Azioni">' + IC.dots + '</span>';
var HINT = 'OK apre · tieni premuto OK per le altre azioni · freccia sinistra per il menu';

// Preferenze di questo dispositivo (TV, telefono, PC): ognuno ha le sue
function devicePrefs() {
  try { return JSON.parse(localStorage.getItem('fpDevice')) || {}; } catch (e) { return {}; }
}
function saveDevicePrefs(p) {
  try { localStorage.setItem('fpDevice', JSON.stringify(p)); } catch (e) { /* niente */ }
  pushPrefs();
}

// ---------------------------------------------------------------- Account
// Ogni account e' una persona, con la sua collezione: niente profili. Finche' su
// questo PC non e' entrato nessun account c'e' solo l'utente di questo PC, in cui
// si entra da soli, senza password e anche senza Internet. Il primo account che
// entra lo prende con tutto quello che ha. Con piu' account, «Chi guarda?».
// Le preferenze di visione seguono l'account su ogni dispositivo, tranne cio' che
// dipende dal dispositivo stesso (lento o no, aspetto da TV).
var auth = null;                     // {on, cloud, user, profiles, offline, setup}
var LOCAL_ONLY = ['slow', 'tv'];             // dipendono dal dispositivo
var PLAYER_LOCAL = ['volume', 'muted'];      // il volume di una TV non va sul PC
var prefsTimer = 0;
var conflicts = null;                // primo accesso: impostazioni di qui diverse da quelle dell'account

function loadAuth() {
  if (CENTRAL && !C.base) {
    auth = { on: true, cloud: true, central: true, user: null, profiles: [] };
    return Promise.resolve(auth);
  }
  return api('/auth/state').then(function (a) { auth = a; return a; }, function () { auth = { on: false }; return auth; });
}

function without(obj, keys) {
  var out = {};
  Object.keys(obj || {}).forEach(function (k) { if (keys.indexOf(k) < 0 && obj[k] !== undefined && obj[k] !== '') out[k] = obj[k]; });
  return out;
}

function sharedPrefs() {
  return { device: without(device, LOCAL_ONLY), player: without(playerPrefs(), PLAYER_LOCAL) };
}

function sendPrefs() {
  return post('/me/prefs', sharedPrefs()).catch(function () {});
}

function pushPrefs() {
  if (!auth || !auth.user || conflicts) return;
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(sendPrefs, 1200);
}

// Le preferenze dell'account prendono il posto di quelle di questo dispositivo
function applyPrefs(p) {
  mergeLangMemo(p.langs);
  if (p.device && Object.keys(p.device).length) {
    var dev = without(p.device, LOCAL_ONLY);
    LOCAL_ONLY.forEach(function (k) { if (device[k] !== undefined) dev[k] = device[k]; });
    device = dev;
    try { localStorage.setItem('fpDevice', JSON.stringify(device)); } catch (e) { /* niente */ }
    applyDevice();
  }
  if (p.player && Object.keys(p.player).length) {
    var pl = without(p.player, PLAYER_LOCAL), mine = playerPrefs();
    PLAYER_LOCAL.forEach(function (k) { if (mine[k] !== undefined) pl[k] = mine[k]; });
    try { localStorage.setItem('fpPlayer', JSON.stringify(pl)); } catch (e) { /* niente */ }
  }
}

function pullPrefs() {
  return api('/me/prefs').then(applyPrefs).catch(function () {});
}

function sorted(o) {
  return JSON.stringify(Object.keys(o || {}).sort().map(function (k) { return [k, o[k]]; }));
}

var PREF_LABELS = { anim: 'animazioni', posters: 'locandine', subsize: 'sottotitoli', fit: 'formato', step: 'salti', autoplay: 'episodio successivo', oslang: 'lingua dei sottotitoli' };
function prefsSummary(p) {
  var parts = [];
  [p.device || {}, p.player || {}].forEach(function (o) {
    Object.keys(o).sort().forEach(function (k) {
      var v = o[k];
      if (k === 'anim') v = labelOf(ANIMS, v);
      else if (k === 'posters') v = labelOf(POSTERS, v);
      else if (k === 'subsize') v = labelOf(SUB_SIZES, v);
      else if (k === 'fit') v = labelOf(FITS, v).split(' (')[0];
      else if (typeof v === 'boolean') v = v ? 'sì' : 'no';
      parts.push((PREF_LABELS[k] || k) + ' ' + String(v).toLowerCase());
    });
  });
  return parts.join(', ') || 'nessuna';
}

function seenAccount() {
  try { return localStorage.getItem('fpAccount') || ''; } catch (e) { return ''; }
}
function markAccount() {
  try { localStorage.setItem('fpAccount', String(auth.user.id)); } catch (e) { /* niente */ }
}

// Al primo accesso da questo dispositivo: se le sue preferenze sono diverse da quelle
// dell'account si chiede quali tenere; altrimenti valgono quelle dell'account.
function checkPrefs() {
  return api('/me/prefs').then(function (remote) {
    remote = { device: without(remote.device, LOCAL_ONLY), player: without(remote.player, PLAYER_LOCAL) };
    var local = sharedPrefs();
    var localEmpty = !Object.keys(local.device).length && !Object.keys(local.player).length;
    var remoteEmpty = !Object.keys(remote.device).length && !Object.keys(remote.player).length;
    var first = seenAccount() !== String(auth.user.id);
    if (remoteEmpty) { markAccount(); if (!localEmpty) sendPrefs(); return null; }
    // Senza account: valgono le sue, senza domande
    if (!first || localEmpty || !auth.user.linked) { applyPrefs(remote); markAccount(); return null; }
    if (sorted(local.device) === sorted(remote.device) && sorted(local.player) === sorted(remote.player)) { markAccount(); return null; }
    cache.remotePrefs = remote;
    return { key: 'prefs', label: 'Preferenze di visione (animazioni, locandine, player)',
      local: prefsSummary(local), cloud: prefsSummary(remote) };
  }).catch(function () { return null; });
}

// Dopo l'accesso: impostazioni del server da confrontare (r.conflicts) e preferenze di questo dispositivo
function afterLogin(serverConflicts) {
  return checkPrefs().then(function (pref) {
    var list = (serverConflicts || []).slice();
    if (pref) list.push(pref);
    conflicts = list.length ? list : null;
  });
}

function conflictsPage() {
  return '<div class="page"><div class="panel login wide"><h1>Impostazioni diverse</h1>' +
    '<p>Qui ci sono impostazioni diverse da quelle salvate nel tuo account. Quali vuoi tenere?</p>' +
    '<div class="lib">' + conflicts.map(function (c) {
      return '<div class="folder"><div class="where"><b>' + esc(c.label) + '</b><small>Questo ' + (APP ? 'dispositivo' : 'PC') + ': ' + esc(c.local) +
        '<br>Account: ' + esc(c.cloud) + '</small></div></div>';
    }).join('') + '</div>' +
    '<div class="actions"><button class="btn primary f" data-autofocus data-act="resolve" data-arg="cloud" data-key="keepcloud">Usa quelle dell\'account</button>' +
    '<button class="btn f" data-act="resolve" data-arg="local" data-key="keeplocal">Tieni quelle di qui (sovrascrivi l\'account)</button></div>' +
    '<p style="margin-top:1rem">Le impostazioni che non scegli vengono sostituite.</p></div></div>';
}

function lockScreen(on) {
  document.body.classList.toggle('locked', on);
}

function devName() { return TV ? 'tv' : PHONE_APP ? 'phone' : 'browser'; }

// Il modulo per entrare con un account (o per creare l'amministratore, la prima volta)
function accountForm(name, fixed) {
  if (cache.s2fa) return twoFaForm(cache.s2fa.user, 's2fago', 's2facancel');
  if (auth.setup) {
    return '<p>Sul servizio account non c\'è ancora nessuno: crea l\'account <b>amministratore</b>, è il tuo. ' +
      'Con questo poi crei quelli degli altri, con una password provvisoria da cambiare al primo accesso.</p>' +
      '<input class="field f" style="margin-bottom:.6rem" id="lname" data-key="lname" autocomplete="username" maxlength="32" placeholder="Nome utente (lettere, numeri, . - _)">' +
      '<input class="field f" style="margin-bottom:.6rem" id="lpass" data-key="lpass" type="password" autocomplete="new-password" placeholder="Password (almeno 8 caratteri)">' +
      '<input class="field f" id="lpass2" data-key="lpass2" type="password" autocomplete="new-password" data-enter="setup" placeholder="Ripeti la password">' +
      '<div class="actions"><button class="btn primary f" data-act="setup" data-key="setup">Crea l\'account</button></div>';
  }
  return (fixed ? '<input type="hidden" id="lname" value="' + esc(name) + '">'
      : '<input class="field f" style="margin-bottom:.6rem" id="lname" data-key="lname" autocomplete="username" autocapitalize="none" maxlength="120" placeholder="Nome utente o email" value="' + esc(name || '') + '">') +
    '<input class="field f" id="lpass" data-key="lpass" type="password" autocomplete="current-password" data-enter="login"' + (fixed ? ' data-autofocus' : '') + ' placeholder="Password">' +
    '<div class="actions"><button class="btn primary f" data-act="login" data-key="login">Entra</button>' + googleButton() + '</div>' +
    (auth.reset ? '<p style="margin-top:.8rem"><a class="f" href="#/reset" data-key="forgot">Password dimenticata?</a></p>' : '');
}

// «Password dimenticata?»: un codice all'email dell'account, poi la password nuova
function resetPage() {
  var r = cache.reset || { email: fieldValue('lname').indexOf('@') > 0 ? fieldValue('lname').trim() : '' };
  cache.reset = r;
  var back = auth && auth.user ? '#/settings/account' : '#/home';
  var head = '<div class="page"><div class="panel login"><h1>Password dimenticata</h1>';
  if (!r.sent) {
    return head + '<p>Scrivi l\'email del tuo account: ti mando un codice per scegliere una password nuova.</p>' +
      '<input class="field f" id="remail" data-key="remail" data-autofocus type="email" autocomplete="email" autocapitalize="none" maxlength="120"' +
      ' data-enter="resetsend" placeholder="Email" value="' + esc(r.email || '') + '">' +
      '<div class="actions"><button class="btn primary f" data-act="resetsend" data-key="resetsend">Mandami il codice</button>' +
      '<a class="btn f" href="' + back + '" data-key="resetback">Indietro</a></div>' +
      '<p style="margin-top:1rem"><small>Vale l\'email impostata in Impostazioni → Account (o quella data dall\'amministratore).</small></p></div></div>';
  }
  return head + '<p>Se <b>' + esc(r.email) + '</b> è l\'email di un account, ti è arrivato un codice di 6 cifre (guarda anche nella posta indesiderata). Vale 15 minuti.</p>' +
    '<input class="field f num" style="margin-bottom:.6rem" id="rcode" data-key="rcode" data-autofocus inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="Codice">' +
    '<input class="field f" style="margin-bottom:.6rem" id="pnew" data-key="pnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="resetdone" placeholder="Ripeti la password nuova">' +
    '<div class="actions"><button class="btn primary f" data-act="resetdone" data-key="resetdone">Salva ed entra</button>' +
    '<button class="btn f" data-act="resetagain" data-key="resetagain">Mandalo di nuovo</button>' +
    '<a class="btn f" href="' + back + '" data-key="resetback">Indietro</a></div></div></div>';
}

// «Entra con Google» (se il servizio account lo offre)
function googleButton() {
  return auth && auth.google ? '<button class="btn f" data-act="ggo" data-key="google">' + GOOGLE_G + ' Entra con Google</button>' : '';
}

// «Chi guarda?»: gli account gia' entrati su questo PC. Si entra senza password
// (tranne gli account che l'hanno chiesta); da qui si entra con un altro account.
function profilesPage() {
  var a = auth, mode = cache.whoMode || '';
  var list = (a.profiles || []).map(function (p, n) {
    return '<button class="profile f"' + (n === 0 && !mode ? ' data-autofocus' : '') + ' data-act="profile" data-arg="' + p.id + '" data-key="prof-' + p.id + '">' +
      face(p.name, 'big') + '<span>' + esc(p.name) + '</span></button>';
  }).join('');
  var body = '';
  if (mode === 'login') {
    body = '<h2>Entra con un account</h2><p>Visti, lista, raccolte e impostazioni sono del tuo account e ti seguono su ogni PC e TV.</p>' + accountForm('', false);
  } else if (/^pw:/.test(mode)) {
    var p = (a.profiles || []).filter(function (x) { return String(x.id) === mode.slice(3); })[0];
    if (p) body = '<h2>Password di ' + esc(p.name) + '</h2><p>Questo account si apre con la sua password.</p>' + accountForm(p.name, true);
  }
  var more = '<div class="actions" style="margin-top:1.4rem">' +
    (a.cloud ? (TVLOGIN ? '<a class="btn f" href="#/tvlogin" data-key="who-phone">Entra con un account dal telefono</a>'
      : '<button class="btn f" data-act="whomode" data-arg="login" data-key="who-login">Entra con un account</button>' +
      (mode === 'login' ? '' : googleButton())) : '') +
    (APP ? '<button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button>' : '') + '</div>';
  return '<div class="page"><div class="panel login wide"><h1>Chi guarda?</h1>' +
    '<div class="profiles">' + list + '</div>' + (body ? '<div style="margin-top:1.4rem">' + body + '</div>' : '') + more + '</div></div>';
}

// Sulla TV, alla prima configurazione: a sinistra il QR da inquadrare col telefono,
// a destra il codice da scrivere in BunkerPlex sul telefono o sul PC (Collega una TV).
// Intanto la TV chiede al server se qualcuno ha confermato.
async function tvLoginPage() {
  var p = cache.pair;
  if (!p || Date.now() - p.at > (p.ttl - 60) * 1000) {
    p = await post('/auth/pair');
    p.at = Date.now();
    cache.pair = p;
  }
  var here = location.hash;
  clearInterval(cache.pairTimer);
  cache.pairTimer = setInterval(function () {
    if (location.hash !== here || (auth && auth.user)) { clearInterval(cache.pairTimer); return; }
    // Scaduto: un codice nuovo prima che la TV mostri un codice che non vale piu'
    if (Date.now() - p.at > (p.ttl - 60) * 1000) { clearInterval(cache.pairTimer); cache.pair = null; render(); return; }
    api('/auth/pair/' + p.code).then(function (r) {
      if (!r.done) {
        var st = document.getElementById('gstatus');
        if (st && !!r.seen !== st.classList.contains('ok')) {
          st.className = 'gstatus' + (r.seen ? ' ok' : '');
          st.lastChild.textContent = r.seen ? 'Codice aperto sul telefono: accedi lì e la TV entra da sola' : 'In attesa del telefono…';
        }
        return;
      }
      clearInterval(cache.pairTimer);
      cache.pair = null;
      toast('Entrato come ' + r.user.name);
      enterApp(r);
    }, function () { clearInterval(cache.pairTimer); cache.pair = null; render(); });   // scaduto: codice nuovo
  }, 2000);
  var site = p.base ? p.base.replace(/^https?:\/\//, '') + '/#/tv' : '';
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questa TV</h1><p class="authsub">Accedi una volta dal telefono: la TV entra da sola' + (auth.pc ? ' su <b>' + esc(auth.pc) + '</b>' : '') + '.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa del telefono…</span></div>' +
    '<div class="tvcols">' +
      '<div class="tvcol">' + (p.svg ? '<div class="qrtile big" role="img" aria-label="Codice QR per collegare la TV">' + p.svg + '</div>' : '') +
        '<b>Inquadra il QR</b><small>con la fotocamera del telefono, sulla rete di casa</small></div>' +
      '<div class="tvor"><span>oppure</span></div>' +
      '<div class="tvcol"><small class="tvstep">Apri BunkerPlex sul telefono o sul PC, vai in <b>Impostazioni → Collega una TV</b>' + (site ? ' (o su <span class="num">' + esc(site) + '</span>)' : '') + ' e scrivi</small>' +
        '<div class="tvcode num">' + esc(p.code.slice(0, 3)) + '<i></i>' + esc(p.code.slice(3)) + '</div>' +
        '<small>Il codice cambia ogni 10 minuti</small></div>' +
    '</div>' +
    // Sulla TV si entra solo dal telefono (QR o codice): niente password o Google qui
    (APP ? '<div class="tvmore"><button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button></div>' : '') +
    '</div></div>';
}

// Le TV senza Android (Samsung, LG...): niente da installare, BunkerPlex si apre nel
// loro browser dalla PWA centrale, con l'aspetto da TV e l'accesso dal telefono
function smartTvHowto(central) {
  if (!central) return '';
  return '<div class="panel"><h2>TV Samsung, LG e altre</h2>' +
    '<p>Non serve installare niente. Sulla TV apri il browser (<b>Internet</b> sulle Samsung), vai su ' +
      '<b class="num">' + esc(central.replace(/^https?:\/\//, '')) + '</b> e aggiungilo ai preferiti: la prossima volta è a un clic.</p>' +
    '<p>La TV mostra un codice: scrivilo qui sopra. Poi si usa col telecomando, come l\'app.</p>' +
    '<p class="kvnote">A casa del server c\'è anche <b>Guarda su</b>: dal telefono mandi un film alla TV, senza aprire niente sulla TV.</p></div>';
}

// «Collega una TV» dal telefono o dal PC gia' entrati: si scrive il codice della TV
function tvCodePage() {
  return settingsShell('account', 'Collega una TV', 'Scrivi il codice che vedi sulla TV: entra con il tuo account, senza password.',
    '<div class="panel"><label class="flabel" for="tvcode">Codice della TV</label>' +
    '<div class="inline"><input class="field f num" id="tvcode" data-key="tvcode" data-autofocus maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="tvcodego" placeholder="ABC 123">' +
    '<button class="btn primary f" data-act="tvcodego" data-key="tvcodego">Collega</button></div></div>' + smartTvHowto(auth && auth.central));
}

// «Entra con Google» (link: collega Google all'account). Google si apre nel browser
// (dentro l'app con il browser del telefono: Google non accetta le finestre delle app);
// sulla TV si inquadra il QR col telefono. Intanto si chiede al server se ha finito.
async function googlePage(link) {
  var g = cache.gflow;
  if (!g || g.link !== link || Date.now() - g.at > (g.ttl - 60) * 1000) {
    // hint: l'email gia' scritta (Google propone quell'account); back: dove tornare dopo
    g = await post('/auth/google', { link: link, device: devName(), hint: cache.gHint || '',
      back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/home' });
    g.at = Date.now();
    g.link = link;
    cache.gflow = g;
  }
  var here = location.hash;
  clearInterval(cache.gTimer);
  cache.gTimer = setInterval(function () {
    if (location.hash !== here) { clearInterval(cache.gTimer); return; }
    // Scaduto: un codice nuovo, da solo
    if (Date.now() - g.at > (g.ttl - 60) * 1000) { clearInterval(cache.gTimer); cache.gflow = null; render(); return; }
    api('/auth/google/' + g.id).then(function (r) {
      if (!r.done) {
        if (r.seen !== g.seen || r.note !== g.note || !!r.offline !== !!g.offline) {
          // L'errore di prima resta finche' il telefono non riapre il codice
          if (r.seen && !g.seen) g.hard = false;
          g.seen = r.seen; g.offline = r.offline;
          if (!g.hard || r.note) g.note = r.note;
          gStatusShow(g);
        }
        return;
      }
      clearInterval(cache.gTimer);
      cache.gflow = null;
      cache.gHint = '';
      if (r.linked) {
        toast('Google collegato: d\'ora in poi puoi entrare con ' + (r.google || 'Google'));
        auth = null;
        location.replace('#/settings/account');
        return;
      }
      toast('Entrato come ' + r.user.name);
      enterApp(r);
    }, function (e) {
      clearInterval(cache.gTimer);
      cache.gflow = null;
      if (e.data && e.data.ask) { cache.ask = e.data.ask; location.replace('#/home'); render(); return; }
      if (location.hash !== here) return;
      if (e.status !== 404) cache.gError = e.message;   // 404: scaduto, solo un codice nuovo
      render();
    });
  }, 2000);
  var err = cache.gError;
  cache.gError = '';
  if (err) { g.note = err; g.hard = true; }
  var canOpen = !APP || (tvApp && typeof tvApp.openUrl === 'function');
  var back = link || (auth && auth.user) ? '#/settings/account' : '#/home';
  var addr = g.short.replace(/^https:\/\//, '');
  var codeHtml = esc(g.code.slice(0, 4)) + '<i></i>' + esc(g.code.slice(5));
  var status = '<div class="gstatus" id="gstatus"><i></i><span></span></div>';
  setTimeout(function () { gStatusShow(g); }, 0);

  var openBtn = canOpen ? '<button class="gbtn f" data-autofocus data-act="gopen" data-arg="' + esc(g.url) + '" data-key="gopen">' + GOOGLE_G +
    '<span>' + (link ? 'Scegli l\'account da collegare' : 'Scegli l\'account Google') + '</span></button>' : '';
  var other = '<div class="gqr">' + (g.svg ? '<div class="qrtile" role="img" aria-label="Codice QR per entrare con Google">' + g.svg + '</div>' : '') +
    '<p>' + (canOpen ? 'Oppure inquadra il QR col telefono, o apri ' : 'Inquadra il QR col telefono, oppure apri ') +
    '<b class="num">' + esc(addr) + '</b> e scrivi</p><div class="tvcode small num">' + codeHtml + '</div></div>';
  if (!link && !(auth && auth.user)) {
    return authShell('<h1>Continua con Google</h1>' +
      '<p class="authsub">Con l\'account Google collegato al tuo BunkerPlex (da Impostazioni → Account) o indicato dall\'amministratore</p>' +
      status + openBtn + (canOpen ? '<div class="author"><span>oppure dal telefono</span></div>' : '') + other +
      '<a class="authlink f"' + (canOpen ? '' : ' data-autofocus') + ' href="#/home" data-key="gback">Torna all\'accesso</a>', false);
  }
  return '<div class="page"><div class="panel login wide"><h1>' + (link ? 'Collega Google' : 'Entra con Google') + '</h1>' +
    '<p>' + (link ? 'Scegli l\'account Google da collegare: poi entri con quello, senza password, su ogni PC, TV e telefono.'
      : 'Scegli il tuo account Google: deve essere già collegato al tuo account BunkerPlex (da Impostazioni → Account) o indicato dall\'amministratore.') + '</p>' +
    status + openBtn + other +
    '<div class="actions"><a class="btn f"' + (canOpen ? '' : ' data-autofocus') + ' href="' + back + '" data-key="gback">Indietro</a></div></div></div>';
}

// La riga di stato di «Entra con Google»: in attesa, aperto, non riuscito (si riprova lì)
function gStatusShow(g) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  var away = TV || !(!APP || (tvApp && typeof tvApp.openUrl === 'function'));
  var text, kind = '';
  if (g.note) { text = (g.hard ? '' : away ? 'Sul telefono: ' : 'Non riuscito: ') + g.note; kind = 'warn'; }
  else if (g.offline) { text = 'Il server non raggiunge il servizio account: riprovo…'; kind = 'warn'; }
  else if (g.seen) { text = away ? 'Codice aperto sul telefono: scegli lì l\'account Google' : 'Scegli l\'account Google nella finestra di Google'; kind = 'ok'; }
  else text = away ? 'In attesa del telefono…' : 'In attesa di Google…';
  el.className = 'gstatus' + (kind ? ' ' + kind : '');
  el.lastChild.textContent = text;
}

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
  // wide: piu' largo; 'grid': largo per la griglia dei server
  // L'ingranaggio sta in fondo: si vede in alto a destra, ma il primo elemento resta quello della pagina
  return '<div class="auth"><div class="authcard' + (wide ? ' wide' : '') + (wide === 'grid' ? ' grid' : '') + '">' +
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
  return !(p && p.friend) && (r === 'pc' || r === 'lan');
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
      sec.querySelectorAll('.srv.add, .srvadd').forEach(function (b) { b.hidden = !!q; });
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

// Non e' il server del tuo account: lo vedi solo se il proprietario e' tuo amico
function askPage() {
  var a = cache.ask;
  var sent = a.status === 'sent';
  var body;
  if (a.status === 'received') {
    body = '<p><b>' + esc(a.owner) + '</b> ti ha già chiesto l\'accesso: accettalo dall\'app BunkerPlex, poi torna qui.</p>';
  } else if (sent) {
    body = '<div class="authwait"><i class="spinner"></i><span>Richiesta mandata a <b>' + esc(a.owner) + '</b>. Quando accetta entri da solo.</span></div>';
  } else {
    body = '<p>Per guardare i suoi titoli chiedi l\'accesso a <b>' + esc(a.owner) + '</b>: quando accetta, entri qui con il tuo account.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="asksend" data-key="asksend">Chiedi l\'accesso a ' + esc(a.owner) + '</button>';
  }
  if (sent || a.status === 'received') askPoll();
  return authShell('<div class="authico">' + FRIEND_ICON + '</div>' +
    '<h1>Questo server è di ' + esc(a.owner) + '</h1>' +
    '<p class="authsub">' + esc(a.server || '') + (a.user ? ' · sei entrato come <b>' + esc(a.user) + '</b>' : '') + '</p>' + body +
    '<button class="authlink f"' + (sent ? ' data-autofocus' : '') + ' data-act="askback" data-key="askback">Entra con un altro account</button>');
}

function askPoll() {
  clearTimeout(cache.askTimer);
  cache.askTimer = setTimeout(function () {
    var a = cache.ask;
    if (!a || (auth && auth.user)) return;
    api('/auth/ask/' + a.ticket).then(function (r) {
      if (!cache.ask) return;
      if (r.done) { cache.ask = null; toast('Benvenuto'); enterApp(r); return; }
      if (r.status && r.status !== a.status) { a.status = r.status; render(); return; }
      askPoll();
    }, function () { cache.ask = null; toast('Richiesta scaduta: rientra'); render(); });
  }, 4000);
}

function loginFailed(e) {
  if (e && e.data && e.data.ask) { cache.ask = e.data.ask; render(); return true; }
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

// Passo 2: quale server. Si chiede a ogni apertura (sessionStorage), per account.
function serverKey() { return 'fpServer:' + (auth && auth.user ? auth.user.id : ''); }
function currentServer() {
  try { return sessionStorage.getItem(serverKey()); } catch (e) { return 'here'; }
}
function setServer(v) {
  try { sessionStorage.setItem(serverKey(), v); } catch (e) { /* niente */ }
}
function needServer() {
  if (CENTRAL) return false;
  var u = auth && auth.user;
  return !!(u && auth.cloud && !u.must_change && currentServer() === null);
}
// Per le API: '' = tutto (prima della scelta), 'here', 'f<n>'
function serverSrc() { return currentServer() || ''; }

async function serversPage() {
  var u = auth.user;
  var data = cache.srvData;
  if (!data || Date.now() - data.at > 20000) {
    data = { at: Date.now(), friends: [], mine: [] };
    if (u.linked && !u.guest) {
      try {
        var r = await Promise.race([api('/account-friends'), new Promise(function (ok, ko) { setTimeout(function () { ko(new Error('lento')); }, 5000); })]);
        data.friends = r.friends || [];
        data.mine = r.mine || [];
        data.hereLook = r.here_look || null;
      } catch (e) { data.error = true; }
    }
    cache.srvData = data;
  }
  var cur = currentServer();
  var kinds = [];
  function card(arg, ico, name, sub, on, first, find, look, reach, tip) {
    var off = on === false;
    if (!off && reach) kinds.push(reach);
    return srvCard({ act: off ? 'srvoff' : 'srvpick', arg: arg, key: 'srv-' + arg, name: name, sub: sub, icon: ico, tip: tip,
      off: off, on: cur === arg, first: first, find: find, look: look, reach: off ? '' : reach });
  }
  // Questo server: come ci arriva il dispositivo. Gli altri si raggiungono passando da lui
  // (la sua strada: rete di casa o Tailscale); gli amici sempre via Internet.
  // Nella sezione dei tuoi server basta da dove si raggiunge
  function how(r, other) { return REACH[r] ? REACH[r].card : other; }
  var here = hereReach();
  var mine = [card('here', SRV_ICON, auth.pc || 'Questo server',
    u.guest ? 'di ' + esc(auth.owner) + ' · sei suo ospite' : how(here, 'Il tuo server'), true, true, '', data.hereLook, here,
    u.guest ? 'Server di ' + auth.owner + ': sei suo ospite' : '')];
  data.mine.forEach(function (m) {
    if (!m.n) return;
    // Ci si arriva passando da questo server: e' locale solo se lo sono tutti e due i tratti
    var r = !m.route ? '' : m.route === 'lan' && REACH[here] && here !== 'net' ? 'lan' : 'net';
    mine.push(card('f' + m.n, SRV_ICON, m.name || 'Il tuo altro PC', m.online === false ? 'Spento o non raggiungibile' : how(r, 'Il tuo PC'),
      m.online === false ? false : true, false, '', m.look, r));
  });
  var friends = [];
  var waiting = [];
  data.friends.forEach(function (f) {
    if (f.status === 'received') { waiting.push(f); return; }
    if (f.status !== 'ok') return;
    var servers = (f.servers || []).filter(function (s) { return s.n; });
    if (!servers.length) {
      friends.push(card('none', FRIEND_ICON, f.username, 'Nessun server acceso', false, false, '', null, '', 'Per ora nessun suo server condiviso è acceso'));
      return;
    }
    servers.forEach(function (s) {
      friends.push(card('f' + s.n, FRIEND_ICON, servers.length > 1 && s.name ? s.name : f.username,
        (servers.length > 1 ? 'di ' + esc(f.username) : (s.name ? esc(s.name) : 'Utente')) + (s.online === false ? ' · non raggiungibile' : s.online ? ' · via Internet' : ''),
        s.online === false ? false : true, false, f.username + ' ' + (s.name || ''), s.look, s.online ? 'net' : ''));
    });
  });
  var add = '';
  // Sulla TV non si scrive: gli amici si aggiungono dal telefono o dal PC
  if (u.linked && !u.guest && !TVLOGIN) {
    add = cache.srvAdd
      ? '<div class="srvadd"><input class="field f" id="afname" data-key="afname" data-autofocus maxlength="32" autocapitalize="none" spellcheck="false" data-enter="srvaddsend" placeholder="Nome dell\'account">' +
        '<button class="btn primary f" data-act="srvaddsend" data-key="srvaddsend">Invia</button></div>'
      : '<button class="srv add f" data-act="srvadd" data-key="srvadd"><span class="srvart">' + PLUS_ICON + '</span><span class="srvtxt"><b>Aggiungi un utente</b><small>Con il nome del suo account</small></span></button>';
  }
  var req = waiting.map(function (f) {
    return '<div class="srvreq"><span><b>' + esc(f.username) + '</b> chiede l\'accesso</span>' +
      '<button class="btn f" data-act="srvdecline" data-arg="' + f.id + '" data-key="srvdec-' + f.id + '">Rifiuta</button>' +
      '<button class="btn primary f" data-act="srvaccept" data-arg="' + f.id + '" data-key="srvacc-' + f.id + '">Accetta</button></div>';
  }).join('');
  return { html: authShell('<h1>Cosa guardi oggi?</h1><p class="authsub">Scegli il server' + (u.guest ? '' : ': il tuo e quelli degli altri utenti') + '</p>' +
    reachLegend(kinds) + req + srvGrid([{ title: u.guest ? 'Server' : 'I tuoi server', cards: mine },
      { title: 'Altri utenti', cards: friends, extra: add }], mine.length + friends.length) +
    (data.error ? '<p class="authnote">Altri server non raggiungibili ora: riprova tra poco.</p>' : '') +
    '<button class="authlink f" data-act="logout" data-key="srvlogout">Esci da ' + esc(u.name) + '</button>', 'grid'), mount: srvMount };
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

// ---------------------------------------------------------------- PWA centrale
// La stessa interfaccia, servita dal servizio account (<meta name="bp-central">):
// si entra con l'account (qui, non su un server), si sceglie il server dall'elenco
// del servizio e ci si collega direttamente, prima per la rete di casa (nome https
// con certificato valido), poi su questo PC (localhost). Il server da' una sessione
// in cambio del gettone d'accesso (/api/auth/access, intestazione X-BP-Session);
// video e immagini portano una chiave nel percorso (/k/<chiave>/api/...).
// I server degli amici si aprono dal proprio server, come prima (src = f<n>).
var CENTRAL = !!document.querySelector('meta[name="bp-central"]');
// profiles: i profili dell'account (GET /profiles, null = non ancora letti o servizio
// irraggiungibile); pid: il profilo scelto in «Chi guarda?» su questo dispositivo
var C = { token: '', user: null, sid: '', owner: 0, name: '', role: '', base: '', session: '', mkey: '', mexp: 0, list: null, friends: [], error: '',
  profiles: null, pid: null };
var C_SAVED = ['token', 'user', 'sid', 'owner', 'name', 'role', 'pid'];

function cSave() {
  var o = {};
  C_SAVED.forEach(function (k) { o[k] = C[k]; });
  try { localStorage.setItem('bpCentral', JSON.stringify(o)); } catch (e) { /* niente */ }
  cShareToken();
}

// Il gettone dell'account all'app Android del telefono: l'installazione sulle TV Samsung
// lo usa per chiedere il certificato anche quando poi si guarda dal server di casa
// (dove la pagina non ce l'ha). Subito, prima di passare al server.
function cShareToken() {
  if (!APP || !C.token || typeof tvApp.ssAccount !== 'function' || cShareToken.sent === C.token) return;
  cShareToken.sent = C.token;
  callSafe(function () { tvApp.ssAccount(C.token); });
}

function cLoad() {
  try {
    var o = JSON.parse(localStorage.getItem('bpCentral')) || {};
    C_SAVED.forEach(function (k) { if (o[k] !== undefined) C[k] = o[k]; });
  } catch (e) { /* niente */ }
}
if (CENTRAL) { cLoad(); cShareToken(); }

// Sessione su un server, per non crearne una nuova a ogni apertura
function cSessKey(sid) { return 'bpSess:' + sid; }
function cSessGet(sid) {
  try { return JSON.parse(localStorage.getItem(cSessKey(sid))) || null; } catch (e) { return null; }
}
function cSessSet(sid, v) {
  try { if (v) localStorage.setItem(cSessKey(sid), JSON.stringify(v)); else localStorage.removeItem(cSessKey(sid)); } catch (e) { /* niente */ }
}

// Chiamata al servizio account (stesso indirizzo della pagina)
function cloud(method, path, body) {
  var h = { Accept: 'application/json' };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (C.token) h.Authorization = 'Bearer ' + C.token;
  return fetch(path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }).catch(function () {
    cOffline();
    throw new Error('Il servizio account non risponde: controlla la connessione');
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      // (un PIN sbagliato e' 401 ma non vuol dire che l'accesso e' scaduto)
      if (r.status === 401 && C.token && !/^\/(login|resolve|lookup|activate|magic|google|reset|profiles\/\d+\/open)/.test(path)) {
        cForget();
        setTimeout(render, 0);
      }
      if (!r.ok) {
        var err = new Error(j.detail || ('Errore ' + r.status));
        err.data = j;
        err.status = r.status;
        throw err;
      }
      return j;
    });
  });
}

// La password non lascia mai il dispositivo: al servizio va l'impronta (come dal server)
async function cVerifier(username, password) {
  var enc = new TextEncoder();
  var key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  var bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 200000,
    salt: enc.encode('bunkerplex:' + String(username).trim().toLowerCase()) }, key, 256);
  return Array.prototype.map.call(new Uint8Array(bits), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
}

async function cUsername(name) {
  name = String(name || '').trim();
  return name.indexOf('@') > 0 ? (await cloud('POST', '/resolve', { email: name })).username : name;
}

function cEntered(r, offer) {
  // Verifica in due passaggi: la password andava bene, ora il codice (vedi c2faPage)
  if (r && r.need_2fa) {
    cache.c2fa = { ticket: r.ticket, user: (r.user && r.user.username) || '', offer: offer };
    C.error = '';
    return;
  }
  C.token = r.token;
  C.user = r.user;
  C.error = '';
  cSave();
  if (PHONE_APP) setTimeout(noticeAuto, 2000);   // notifiche del telefono accese da sole
}

// Via dal server scelto (non dall'account)
function cDrop() {
  C.base = ''; C.session = ''; C.mkey = ''; C.mexp = 0;
  auth = null;
  conflicts = null;
  dropCached();
  libsLoadedAt = 0;
  railSignature = '';
}

// Via anche dall'account (su questo dispositivo)
function cForget() {
  cDrop();
  C.token = ''; C.user = null; C.sid = ''; C.list = null; C.friends = []; C.profiles = null; C.pid = null;
  cache.pinAsk = null; cache.pEdit = null;
  cSave();
}

// Il biglietto di un profilo (POST /profiles/:id/open, 30 giorni): si tiene per
// profilo e si ripassa a ogni server, cosi' il PIN si chiede solo quando si sceglie
function cTicketKey(pid) { return 'bpTicket:' + (C.user && (C.user.id || C.user.username) || '') + ':' + pid; }
function cTicketGet(pid) {
  if (pid === null || pid === undefined) return '';
  try {
    var t = JSON.parse(localStorage.getItem(cTicketKey(pid)));
    return t && t.ticket && t.exp - Date.now() / 1000 > 300 ? t.ticket : '';
  } catch (e) { return ''; }
}
function cTicketSet(pid, ticket, exp) {
  try {
    if (ticket) localStorage.setItem(cTicketKey(pid), JSON.stringify({ ticket: ticket, exp: exp || 0 }));
    else localStorage.removeItem(cTicketKey(pid));
  } catch (e) { /* niente */ }
}

// I profili dell'account dal servizio: una volta per apertura (e dopo ogni modifica)
async function cProfiles(force) {
  if (C.profiles && !force) return C.profiles;
  // Non riuscito da poco (servizio irraggiungibile o di prima): non si richiede a ogni pagina
  if (!force && Date.now() - (cProfiles.failed || 0) < 60000) return C.profiles;
  try {
    var r = await cloud('GET', '/profiles');
    C.profiles = r.profiles || [];
    if (C.pid !== null && !C.profiles.some(function (p) { return p.id === C.pid; })) { C.pid = null; cSave(); }
  } catch (e) {
    // Servizio irraggiungibile (o di prima, senza profili): C.profiles resta null e
    // «Chi guarda?» lo chiede il server, come prima
    cProfiles.failed = Date.now();
  }
  return C.profiles;
}

// Si chiede «Chi guarda?» (come Netflix): con piu' profili, o con un solo profilo con il PIN.
// Una volta per dispositivo: il profilo scelto resta (anche chiudendo l'app) finche' non
// si cambia da «Cambia profilo», finche' esiste e, se ha il PIN, finche' vale il suo biglietto.
function cNeedWho() {
  var list = C.profiles || [];
  if (!list.length) return false;
  if (list.length === 1 && !list[0].pin) {
    if (C.pid !== list[0].id) { C.pid = list[0].id; cSave(); }
    return false;
  }
  if (C.pid === null || !profById(C.pid)) return true;
  return !!((profById(C.pid) || {}).pin && !cTicketGet(C.pid));
}

// Apre un profilo nel servizio (con il PIN, se ne ha uno): biglietto per i server.
// Se c'e' gia' un tuo server aperto, il profilo cambia anche li'.
async function cWhoOpen(id, pin) {
  var r = await cloud('POST', '/profiles/' + id + '/open', pin ? { pin: pin } : {});
  cTicketSet(id, r.ticket, r.exp);
  C.pid = id;
  cSave();
  if (C.base && C.role === 'owner' && auth && auth.user) {
    try { await post('/profiles/select', { id: id, ticket: r.ticket }); } catch (e) { toast(e.message); }
    await watcherChanged();
  }
}

// Sul tuo server aperto il profilo e' un altro (sessione ripresa): si porta quello scelto
async function cSyncProfile() {
  if (!C.profiles || C.pid === null || C.role !== 'owner' || !auth || !auth.user || auth.user.watcher === C.pid) return;
  var t = cTicketGet(C.pid);
  if (!t && C.pid !== 0) return;
  try {
    await post('/profiles/select', t ? { id: C.pid, ticket: t } : { id: C.pid });
    await loadAuth();
  } catch (e) { /* il server chiedera' lui chi guarda */ }
}

function anyOf(list) {
  return new Promise(function (ok, ko) {
    var left = list.length;
    if (!left) { ko(new Error('nessun indirizzo')); return; }
    list.forEach(function (p) { p.then(ok, function () { if (--left === 0) ko(new Error('non raggiungibile')); }); });
  });
}

// Risponde, ed e' proprio quel server (sid)?
function cProbe(base, sid, wait) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var t = setTimeout(function () { if (ctl) ctl.abort(); }, Math.max(wait || 0, 3500));
  return fetch(base + '/api/info', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      clearTimeout(t);
      if (j.app !== 'bunkerplex' || j.sid !== sid) throw new Error('un altro server');
      return base;
    }, function (e) { clearTimeout(t); throw e; });
}

// Gli indirizzi per arrivare a un server: prima quelli locali (questo PC, rete di casa),
// poi Internet. In locale e' piu' veloce e va anche senza Internet.
function cLocalCandidates(s) {
  var out = [], a = s.addresses || {};
  if (a.secure_lan) out.push(lanUrl(a.secure_lan));
  // Indirizzo di casa in http: nelle app passa dall'app; Chrome lo permette con il
  // permesso «Accesso alla rete locale» (un browser senza quel permesso lo blocca, e si va online)
  var lan = /^https:\/\/([\d.]+):\d+$/.exec(a.lan || '');
  if (lan) out.push(lanUrl('http://' + lan[1] + ':32500'));
  // Il server su questo stesso PC: solo da un computer (su telefono e TV non c'e')
  if (s.role === 'owner' && !APP && !MOBILE_UA) out.push('http://localhost:32500');
  return out;
}

function cCandidates(s) {
  var out = cLocalCandidates(s);
  if (s.addresses && s.addresses.public) out.push(lanUrl(s.addresses.public));
  return out;
}

// Chrome chiede il permesso prima di lasciar parlare un sito su Internet (questa app)
// con la rete di casa o con questo PC («Accesso alla rete locale»). Senza quel permesso
// il collegamento locale non parte e si passa da Internet.
//   'granted' | 'prompt' (ancora da chiedere) | 'denied' | '' (browser senza permesso: va da se')
var MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile|Tizen|Web0S|SmartTV/i.test(navigator.userAgent || '');
var lnaCache = { at: 0, v: '' };
function lnaState() {
  if (APP || !CENTRAL || !navigator.permissions || !navigator.permissions.query) return Promise.resolve('');
  if (Date.now() - lnaCache.at < 3000) return Promise.resolve(lnaCache.v);
  function q(name) {
    return navigator.permissions.query({ name: name }).then(function (p) { return p.state; }, function () { return ''; });
  }
  return Promise.all([q('local-network-access'), q('local-network'), q('loopback-network')]).then(function (st) {
    var known = st.filter(Boolean);
    // Il piu' permissivo vince: basta che uno dei due (rete o questo PC) sia permesso
    var v = known.indexOf('granted') >= 0 ? 'granted' : known.indexOf('prompt') >= 0 ? 'prompt' : known.length ? 'denied' : '';
    lnaCache = { at: Date.now(), v: v };
    return v;
  });
}

// Prova gli indirizzi locali: entro wait ms (con il permesso da chiedere si aspetta
// la risposta di chi guarda, fino a un minuto)
function cLocalTry(s, wait) {
  var c = cLocalCandidates(s);
  if (!c.length) return Promise.reject(new Error('nessun indirizzo locale'));
  var probes = c.map(function (b) { return cProbe(b, s.sid, wait); });
  var pc = c.indexOf('http://localhost:32500');
  return Promise.race([anyOf(probes),
    new Promise(function (ok, ko) { setTimeout(function () { ko(new Error('locale non raggiungibile')); }, wait); })])
    .then(function (base) {
      // Sul PC del server risponde anche l'IP di casa: si preferisce localhost
      if (pc < 0 || base === c[pc]) return base;
      return Promise.race([probes[pc], new Promise(function (ok, ko) { setTimeout(ko, 800); })])
        .then(function (b) { return b; }, function () { return base; });
    })
    .then(function (base) { s.local = true; s.localBase = base; s.reach = reachOf(base); return base; });
}

// La pagina del server (proprieta', aggiornamento, cedi): http://localhost:<porta> dal
// PC del server, http://<IP di casa>:<porta> dagli altri dispositivi della rete di casa
function cServerPageUrl(s) {
  var b = s.localBase || '';
  if (LAN_VIA_APP && b.indexOf(LAN_VIA_APP) === 0) b = 'http://' + b.slice(LAN_VIA_APP.length);
  var m = /^http:\/\/([^\/]+)/.exec(b);
  return m && /^(pc|lan)$/.test(reachOf(b)) ? 'http://' + m[1] + '/' : '';
}

// Quanto aspettare il locale: con il permesso gia' dato basta poco (o risponde subito
// o non siamo in casa); da chiedere, il tempo di rispondere a Chrome, ma solo se il
// servizio dice che siamo nella stessa rete (fuori casa niente domande inutili)
function cLocalWait(s, st) {
  if (st === 'denied') return 0;
  if (st === 'prompt') return s.local || cache.lnaAsk ? 60000 : 0;
  return 2500;
}

// La scadenza si conta con l'orologio di QUESTO dispositivo (quanto manca, non l'ora
// del server): con l'orologio della TV indietro la chiave sembrava buona ma il server
// la rifiutava, e tutte le locandine restavano vuote finche' non si riapriva l'app.
async function cMediaKey(force) {
  if (!C.session || (!force && C.mkey && C.mexp - Date.now() / 1000 > 1800)) return;
  var r = await fetch(C.base + '/api/access/media', { method: 'POST', headers: { 'X-BP-Session': C.session } });
  var j = await r.json().catch(function () { return {}; });
  if (r.ok && j.key) { C.mkey = j.key; C.mexp = Date.now() / 1000 + (j.ttl || 6 * 3600); }
}

// Locandine che non arrivano dal server scelto. A passi, tre al massimo per ogni
// apertura (se un'immagine manca davvero, nessun giro infinito):
// 1. chiave nuova e si ridisegna (chiave scaduta: TV in standby, server riavviato);
// 2. ci si ricollega da capo, buttando la sessione salvata (come «svuota i dati»);
// 3. si dice cosa risponde il server, per capire il perche'.
var mkeyHeal = { busy: false, step: 0 };
function imgStatus(src) {
  return fetch(src, { cache: 'no-store' }).then(function (r) {
    var ct = r.headers.get('Content-Type') || '';
    return r.ok ? (ct.indexOf('image/') === 0 ? 'ok' : 'tipo ' + (ct || '?')) : 'errore ' + r.status;
  }, function (e) { return 'rete: ' + (e && e.message || 'non raggiungibile'); });
}
function cHealMedia(src) {
  if (!CENTRAL || !C.session || mkeyHeal.busy || mkeyHeal.step >= 3) return;
  mkeyHeal.busy = true;
  var step = ++mkeyHeal.step;
  var old = C.mkey;
  var done = function () { mkeyHeal.busy = false; };
  if (step === 1) {
    cMediaKey(true).then(function () {
      if (C.mkey && C.mkey !== old) { dropCached(); if (modal.hidden && !player) render(); }
    }).catch(function () {}).then(done);
    return;
  }
  imgStatus(src).then(function (st) {
    if (st === 'ok') return;           // ora arriva: era un intoppo passeggero
    console.warn('Locandine dal server:', st, src);
    if (step === 2) {
      toast('Locandine non arrivate (' + st + '): mi ricollego al server…');
      cSessSet(C.sid, null);
      cDrop();
      return cResume().then(function () { render(); });
    }
    toast('Le locandine non arrivano dal server (' + st + ')');
  }).catch(function () {}).then(done);
}
document.addEventListener('error', function (e) {
  var t = e.target;
  if (!t || t.tagName !== 'IMG' || !C.base) return;
  var src = t.currentSrc || t.src || '';
  if (src.indexOf(C.base + '/k/') === 0 || src.indexOf(C.base + '/api/') === 0) cHealMedia(src);
}, true);
// Tornando all'app dopo un po' (standby della TV): chiave rinnovata se sta per scadere
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && CENTRAL && C.session && C.mexp - Date.now() / 1000 <= 1800) cMediaKey(true).catch(function () {});
});

// Collegamento al server scelto: indirizzo, sessione, chiave dei video.
// Anche il server di un amico si apre direttamente: il servizio da' un gettone
// «friend» e quel server fa entrare l'amico come ospite (le raccolte condivise).
async function cOpen(s) {
  var host = s;
  var base = '';
  // Prima in locale (questo PC, rete di casa); Internet solo se il locale non risponde
  if (host.localBase) base = await cProbe(host.localBase, host.sid).catch(function () { return ''; });
  if (!base) {
    var lst = await lnaState();
    // Appena provato dall'elenco senza risposta, con lo stesso permesso: non si riaspetta
    var wait = host.localMiss === lst && lst !== 'prompt' ? 0 : cLocalWait(host, lst);
    if (wait) base = await cLocalTry(host, wait).catch(function () { return ''; });
  }
  try {
    if (!base) {
      var pub = lanUrl(host.addresses && host.addresses.public);
      if (!pub) throw new Error('nessun indirizzo');
      base = await cProbe(pub, host.sid);
    }
  } catch (e) {
    var ne = new Error('non raggiungibile');
    ne.net = true;
    throw ne;
  }
  var saved = cSessGet(host.sid);
  var session = saved && saved.base === base ? saved.session : '';
  if (session) {
    var ok = await fetch(base + '/api/auth/state', { headers: { 'X-BP-Session': session } })
      .then(function (r) { return r.json(); }).then(function (j) { return !!(j && j.user); }, function () { return false; });
    if (!ok) session = '';
  }
  if (!session) {
    // Il server di un amico: il servizio deve sapere di chi e' (senza, lo cerca tra i tuoi)
    var a = await cloud('POST', '/servers/' + host.sid + '/access', s.role === 'friend' && s.owner ? { owner: s.owner.id } : {});
    // Il profilo scelto in «Chi guarda?»: sul tuo server la sessione nasce gia' su di lui
    var ab = { token: a.token, device: devName() };
    var ticket = s.role === 'owner' && C.profiles ? cTicketGet(C.pid) : '';
    if (ticket) { ab.profile = C.pid; ab.profile_ticket = ticket; }
    var r = await fetch(base + '/api/auth/access', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ab) });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok || !j.session) {
      var se = new Error(j.detail || 'Il server non ha accettato l\'accesso');
      // Un server di prima della 3.26 non conosce il gettone degli amici
      if (s.role === 'friend' && r.status === 403 && /Gettone/.test(se.message)) {
        se.message = 'il server di ' + s.owner.username + ' va aggiornato per far entrare gli altri utenti (dalle impostazioni del suo server)';
      }
      throw se;
    }
    session = j.session;
    cSessSet(host.sid, { base: base, session: session });
  }
  C.base = base;
  C.session = session;
  if (APP && tvApp.rememberServer && s.role === 'owner') tvApp.rememberServer(base);     // senza Internet l'app lo ritrova
  await cMediaKey(true);
  auth = null;
  await loadAuth();
  setServer('here');
  C.role = s.role;
  castState.here = null;   // le TV di questo server: lo richiede subito (vedi castAvail)
  setTimeout(castAvail, 0);
  await cSyncProfile();
  if (auth.user && !auth.user.must_change) await afterLogin([]);
  // Notifiche e stato del server appena aperto: subito, non al prossimo giro
  act.info = null; act.upd = null;
  pollActivity();
}

// L'elenco dei server: prima quello in casa (stessa rete), poi gli accesi, i tuoi
// prima di quelli degli amici, in fondo gli spenti. Con l'elenco arrivano anche gli
// amici e le richieste (per aggiungerli da qui).
async function cServers(force) {
  if (!C.list || force) {
    var r = await cloud('GET', '/servers');
    var list = r.servers || [];
    list.forEach(function (s) { s.netLocal = !!s.local; });     // stessa rete secondo il servizio
    C.friends = r.friends || [];
    var sorted = C.list = cSort(list);
    // Il servizio riconosce la stessa rete dall'indirizzo pubblico; se non basta
    // (IPv4 e IPv6 diversi) si prova il tuo server sulla rete di casa, senza aspettare
    // Si cerca anche l'indirizzo locale giusto (questo PC o la rete di casa), cosi' poi
    // si apre in locale e non via Internet
    var before = list.map(cReach).join();
    cLocalProbe(list).then(function () {
      if (C.list === sorted && list.map(cReach).join() !== before) {
        C.list = cSort(C.list);
        if (!C.base) render();
      }
    });
  }
  return C.list;
}

function cSort(list) {
  function rank(s) {
    if (s.local) return 0;
    if (s.online === false) return 4;
    return s.role === 'owner' ? (s.online ? 1 : 3) : (s.online ? 2 : 3);
  }
  return list.map(function (s, i) { return { s: s, i: i }; })
    .sort(function (a, b) { return rank(a.s) - rank(b.s) || a.i - b.i; })
    .map(function (x) { return x.s; });
}

function cLocalProbe(list) {
  // I tuoi server, e quelli degli amici quando sei nella loro rete (a casa loro)
  var mine = list.filter(function (s) { return (s.role === 'owner' || s.netLocal) && s.online !== false; });
  return lnaState().then(function (st) {
    cache.lna = st;
    return Promise.all(mine.map(function (s) {
      var wait = cLocalWait(s, st);
      if (!wait) return null;
      // Il servizio aveva detto «stessa rete» ma il locale non risponde: si va online
      return cLocalTry(s, Math.min(wait, st === 'prompt' ? 60000 : 1500)).catch(function () {
        s.local = false; s.localBase = ''; s.localMiss = st;
      });
    }));
  }).then(function () { return lnaState(); }).then(function (st) { cache.lna = st; });
}

// Come si arriva da qui a un server dell'elenco: locale (stessa rete o questo PC),
// online (indirizzo pubblico, sempre acceso) o '' (spento, o indirizzo pubblico non ancora pronto)
function cReach(s) {
  if (s.online === false) return '';
  if (s.local && (s.localBase || APP)) return s.reach === 'pc' ? 'pc' : 'lan';
  return s.addresses && s.addresses.public ? 'net' : '';
}

// Il server scelto l'ultima volta (se c'e' ancora), altrimenti l'elenco
async function cResume() {
  if (C.base || !C.sid) return;
  try {
    var list = await cServers(true);
    // Senza proprietario: arrivati da #/apri/<sid> (il server scelto da fuori)
    var s = list.filter(function (x) { return x.sid === C.sid && (x.role === 'owner' || !C.owner || x.owner.id === C.owner); })[0];
    if (!s) { C.sid = ''; cSave(); return; }
    await cOpen(s);
    if (!C.owner) { C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; cSave(); }
  } catch (e) {
    C.error = (C.name || 'Il server') + ': ' + e.message;
    C.sid = '';
    cDrop();
  }
}

// I parametri dopo «?» nell'indirizzo #/pagina?a=1&b=2 (i link delle email)
function hashParams() {
  var q = location.hash.split('?')[1] || '';
  var out = {};
  q.split('&').forEach(function (kv) {
    if (!kv) return;
    var i = kv.indexOf('=');
    try { out[decodeURIComponent(i < 0 ? kv : kv.slice(0, i))] = decodeURIComponent((i < 0 ? '' : kv.slice(i + 1)).replace(/\+/g, ' ')); } catch (e) {}
  });
  return out;
}

// Accesso a passi: prima l'email (o il nome utente), poi la password; per un account
// invitato (o con password provvisoria) i campi per attivarlo. Google resta com'e'.
function cLoginPage() {
  var L = cache.cLogin;
  var note = C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '';
  if (!L) {
    return authShell('<h1>Accedi</h1><p class="authsub">' + (cTvPending() !== null ? 'con il tuo account BunkerPlex, poi colleghi la TV' : 'con il tuo account BunkerPlex') + '</p>' +
      '<input class="field f" id="lname" data-key="lname" data-autofocus type="email" inputmode="email" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="120" data-enter="cnext" placeholder="Email" value="' + esc(fieldValue('lname')) + '">' +
      '<button class="btn primary block f" data-act="cnext" data-key="cnext">Continua</button>' +
      '<div class="author"><span>oppure</span></div>' +
      '<button class="gbtn f" data-act="cgoogle" data-key="google">' + GOOGLE_G + '<span>Continua con Google</span></button>' + note);
  }
  var who = '<p class="authsub"><b>' + esc(L.email) + '</b></p>';
  var back = '<button class="authlink f" data-act="cback" data-key="cback">Usa un\'altra email</button>';
  var byMail = L.email.indexOf('@') > 0;
  if (L.sent) {
    return authShell('<h1>Controlla la posta</h1>' + who +
      '<p class="authsub">Ti abbiamo mandato un link: aprilo ' + (L.activate ? 'per attivare l\'account' : 'ed entri') + ', senza password. Se non arriva, guarda nello spam.</p>' +
      '<button class="btn block f" data-act="cmagic" data-key="cmagic" data-autofocus>Mandalo di nuovo</button>' +
      back + note);
  }
  if (L.activate) {
    // Senza il link dell'email: il link si chiede con un tocco; la password provvisoria resta possibile
    if (!L.token && !L.manual) {
      return authShell('<h1>Attiva il tuo account</h1>' + who +
        '<p class="authsub">Ti mandiamo un link: lo apri, scegli nome e password e sei dentro.</p>' +
        '<button class="btn primary block f" data-act="cmagic" data-key="cmagic" data-autofocus>Mandami il link</button>' +
        '<div class="author"><span>oppure</span></div>' +
        '<button class="gbtn f" data-act="cgoogle" data-key="google">' + GOOGLE_G + '<span>Continua con Google</span></button>' +
        '<button class="authlink f" data-act="cmanual" data-key="cmanual">Ho la password provvisoria</button>' +
        back + note);
    }
    return authShell('<h1>' + (L.needs_name ? 'Attiva il tuo account' : 'Scegli la tua password') + '</h1>' + who +
      (L.needs_name ? '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" spellcheck="false" maxlength="32" placeholder="Il tuo nome utente">' : '') +
      (L.token ? '' : '<input class="field f" id="cold" data-key="cold" type="password" autocomplete="current-password"' + (L.needs_name ? '' : ' data-autofocus') + ' placeholder="Password provvisoria (dall\'email)">') +
      '<input class="field f" id="cnew" data-key="cnew" type="password" autocomplete="new-password"' + (!L.needs_name && L.token ? ' data-autofocus' : '') + ' placeholder="Password nuova (almeno 8 caratteri)">' +
      '<input class="field f" id="cnew2" data-key="cnew2" type="password" autocomplete="new-password" data-enter="cactivate" placeholder="Ripeti la password">' +
      '<button class="btn primary block f" data-act="cactivate" data-key="cactivate">' + (L.needs_name ? 'Crea il mio account' : 'Salva ed entra') + '</button>' +
      back + note);
  }
  return authShell('<h1>Bentornato</h1>' + who +
    '<input type="email" autocomplete="username" value="' + esc(L.email) + '" hidden>' +
    '<input class="field f" id="lpass" data-key="lpass" data-autofocus type="password" autocomplete="current-password" data-enter="clogin" placeholder="Password">' +
    '<button class="btn primary block f" data-act="clogin" data-key="login">Entra</button>' +
    (byMail ? '<button class="btn block f" data-act="cmagic" data-key="cmagic">Mandami un link per entrare</button>' : '') +
    '<a class="authlink f" href="#/reset" data-key="forgot">Password dimenticata?</a>' +
    back + note);
}

// Invitato entrato con Google: sceglie solo il nome, poi entra sempre con Google
function cNamePage() {
  return authShell('<h1>Come ti chiami?</h1><p class="authsub">Il nome con cui ti vedranno gli altri utenti su BunkerPlex</p>' +
    '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" spellcheck="false" maxlength="32" data-enter="cnamesave" placeholder="Il tuo nome utente">' +
    '<button class="btn primary block f" data-act="cnamesave" data-key="cnamesave">Continua</button>' +
    '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>');
}

function cResetPage() {
  var sent = cache.cReset;
  return authShell('<h1>Password dimenticata</h1>' +
    (sent ? '<p class="authsub">Ti abbiamo scritto a <b>' + esc(sent) + '</b>: scrivi il codice e la password nuova</p>' +
      '<input class="field f" id="rcode" data-key="rcode"' + (cache.cResetCode ? '' : ' data-autofocus') + ' inputmode="numeric" maxlength="6" placeholder="Codice di 6 cifre" value="' + esc(cache.cResetCode || fieldValue('rcode')) + '">' +
      '<input class="field f" id="rpass" data-key="rpass"' + (cache.cResetCode ? ' data-autofocus' : '') + ' type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
      '<input class="field f" id="rpass2" data-key="rpass2" type="password" autocomplete="new-password" data-enter="cresetdone" placeholder="Ripeti la password">' +
      '<button class="btn primary block f" data-act="cresetdone" data-key="cresetdone">Cambia la password</button>'
      : '<p class="authsub">Ti mandiamo un codice all\'email dell\'account</p>' +
      '<input class="field f" id="remail" data-key="remail" data-autofocus type="email" inputmode="email" autocapitalize="none" maxlength="120" data-enter="cresetgo" placeholder="Email" value="' + esc(fieldValue('remail') || (cache.cLogin && cache.cLogin.email.indexOf('@') > 0 ? cache.cLogin.email : '')) + '">' +
      '<button class="btn primary block f" data-act="cresetgo" data-key="cresetgo">Manda il codice</button>') +
    '<a class="authlink f" href="#/home" data-key="back">Torna all\'accesso</a>');
}

// I link delle email (#/attiva?email=…&t=… e #/reset?email=…&code=…): i dati vanno
// nella pagina e l'indirizzo torna pulito (il gettone non resta nella cronologia)
async function cMailLink() {
  var h = location.hash;
  if (!/^#\/(attiva|reset|entra)\?/.test(h)) return;
  var p = hashParams();
  // Link per entrare: dritti dentro
  if (/^#\/entra/.test(h)) {
    if (p.email && p.t) {
      if (C.token) cForget();
      try {
        cEntered(await cloud('POST', '/magic/finish', { email: p.email, token: p.t, device: devName(), kind: 'pwa' }));
      } catch (e) {
        cache.cLogin = { email: p.email, username: '', activate: false };
        try { cache.cLogin.username = (await cloud('POST', '/lookup', { email: p.email })).username; } catch (e2) {}
        C.error = e.message;
      }
    }
    location.replace('#/home');
    return;
  }
  // I dati prima, poi l'indirizzo pulito: il cambio di indirizzo ridisegna la pagina
  if (/^#\/reset/.test(h)) {
    if (!C.token && p.email) {
      cache.cReset = p.email;
      cache.cResetCode = /^\d{6}$/.test(p.code || '') ? p.code : '';
    }
    location.replace('#/reset');
    return;
  }
  if (p.email) {
    // Un altro account gia' aperto su questo dispositivo: il link e' per qualcun altro
    if (C.token) cForget();
    try {
      var r = await cloud('POST', '/lookup', { email: p.email });
      cache.cLogin = { email: p.email, username: r.username, activate: r.activate, needs_name: r.needs_name, token: r.activate ? (p.t || '') : '' };
      C.error = r.activate ? '' : 'Questo account è già attivo: entra con la tua password';
    } catch (e) {
      cache.cLogin = null;
      C.error = e.message;
    }
  }
  location.replace('#/home');
}

// Password provvisoria (account invitato): si cambia qui, con il nome se serve
function cPasswordPage() {
  var named = C.user && C.user.needs_name;
  return authShell('<h1>Scegli la tua password</h1><p class="authsub">Quella che hai ricevuto è provvisoria</p>' +
    (named ? '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" maxlength="32" placeholder="Il tuo nome utente">' : '') +
    '<input class="field f" id="cold" data-key="cold" type="password" autocomplete="current-password"' + (named ? '' : ' data-autofocus') + ' placeholder="Password provvisoria">' +
    '<input class="field f" id="cnew" data-key="cnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="cnew2" data-key="cnew2" type="password" autocomplete="new-password" data-enter="cpwsave" placeholder="Ripeti la password">' +
    '<button class="btn primary block f" data-act="cpwsave" data-key="cpwsave">Salva</button>' +
    '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>');
}

async function cServersPage() {
  var list;
  try {
    list = await cServers(!C.list);
  } catch (e) {
    return authShell('<h1>Cosa guardi oggi?</h1><p class="authnote">' + esc(e.message) + '</p>' +
      '<button class="btn primary f" data-act="crefresh" data-key="crefresh">Riprova</button>' +
      '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>', true);
  }
  var mine = [], theirs = [], kinds = [];
  // I tuoi server sulla stessa macchina (stessa impronta): raggruppati, per riconoscere
  // quello vecchio, spento, rimasto da un'installazione di prima
  var machines = {}, groups = {};
  list.forEach(function (s) { if (s.role === 'owner' && s.machine) machines[s.machine] = (machines[s.machine] || 0) + 1; });
  list.forEach(function (s, i) {
    var off = s.online === false;
    var friend = s.role === 'friend';
    var reach = cReach(s);
    if (reach) kinds.push(reach);
    // Nella sezione «I tuoi server» basta da dove si raggiunge; per gli amici anche di chi e'
    var where = off ? 'non raggiungibile' : REACH[reach] ? REACH[reach].how
      // Acceso ma l'indirizzo pubblico non e' ancora pronto (o non parte): per ora solo dalla sua rete
      : s.online ? 'acceso, da fuori casa non ancora' : '';
    // I tuoi: acceso o spento, e la versione
    var sub = friend ? 'di ' + esc(s.owner.username) + (where ? ' · ' + where : '')
      : (off ? 'Spento' : REACH[reach] ? REACH[reach].card : s.online ? 'Acceso, da fuori casa non ancora' : 'Il tuo server') +
        (s.version ? ' · ' + esc(srvVersion(s.version)) : '');
    var edit = !friend && cache.cEdit;
    var card = srvCard({ act: edit ? 'clook' : !friend && off ? 'csrvoff' : 'cpick', arg: edit ? s.sid : i, key: 'csrv-' + s.sid + '-' + (friend ? s.owner.id : 0),
      name: s.name || 'PC', sub: sub, icon: friend ? FRIEND_ICON : SRV_ICON, off: off && !edit, on: C.sid === s.sid,
      first: i === 0, reach: reach, find: friend ? s.owner.username : '', look: s.look, edit: edit });
    if (friend) theirs.push(card);
    else if (s.machine && machines[s.machine] > 1) (groups[s.machine] = groups[s.machine] || []).push(card);
    else mine.push(card);
  });
  var same = Object.keys(groups).map(function (m) {
    return { title: 'Stessa macchina', cards: groups[m] };
  });
  // Un profilo bambini non aggiunge, non personalizza e non toglie server
  var kids = kidsNow();
  // Niente piu' amicizie da chiedere: tutti sono amici di tutti, qui ci sono i server che
  // gli altri condividono. Chi sono gli altri e cosa guardano sta in «Utenti» (#/utenti).
  var ownNone = !mine.length && !same.length;
  var welcome = !ownNone || theirs.length ? ''
    : '<p class="authnote">Con BunkerPlex guardi i film e le serie che gli altri utenti condividono. ' +
      'Quando qualcuno accende un server condiviso, compare qui da solo.</p>';
  var share = ownNone && !TVLOGIN && !kids
    ? '<p class="authnote">Vuoi condividere i tuoi film? <a class="f" href="#/nuovo-server" data-key="cnewsrv2">Aggiungi il tuo server</a>: tre passi, fa quasi tutto da solo.</p>' : '';
  var friendsSec = { title: 'Altri utenti', cards: cache.cEdit ? [] : theirs, extra: '' };
  var mineSecs = [{ title: 'I tuoi server', cards: mine,
    tool: !kids && (mine.length || same.length) ? '<button class="srvtool f" data-act="cedit" data-key="cedit">' + (cache.cEdit ? 'Fatto' : 'Personalizza') + '</button>' : '' }].concat(same);
  cPollServers();
  // Il tuo server e' acceso ma non si arriva in locale perche' Chrome non ha ancora
  // il permesso per la rete locale: si spiega come darlo (sullo stesso PC o in casa)
  var lnaNote = '';
  // Solo se il servizio dice che sei nella stessa rete del server (fuori casa niente avviso)
  var notLocal = list.some(function (s) { return s.role === 'owner' && s.online !== false && s.netLocal && !cReach(s).match(/pc|lan/); });
  if (notLocal && !kids && cache.lna === 'prompt') {
    lnaNote = '<p class="authnote">Sei in casa o sul PC del server? <button class="authlink inline f" data-act="clna" data-key="clna">Collegati in locale</button>: più veloce, e va anche senza Internet. Chrome ti chiede il permesso per la rete locale: tocca «Consenti».</p>';
  } else if (notLocal && !kids && cache.lna === 'denied') {
    lnaNote = '<p class="authnote">Per collegarti in locale quando sei in casa (più veloce, e va anche senza Internet) permetti a BunkerPlex la <b>rete locale</b>: tocca l\'icona a sinistra dell\'indirizzo, poi <b>Impostazioni sito</b> e metti <b>Consenti</b> su «Accesso alla rete locale» (e su «App su questo dispositivo»). Poi <button class="authlink inline f" data-act="crefresh" data-key="clnare">aggiorna l\'elenco</button>.</p>';
  }
  // In locale con un server: il suo indirizzo di casa apre la pagina del server
  // (di chi e', aggiornamento, cedi il server)
  var canOpen = !APP || typeof tvApp.openUrl === 'function';
  var pages = !canOpen || kids || cache.cEdit ? [] : list.filter(function (s) {
    return s.online !== false && /^(pc|lan)$/.test(cReach(s)) && cServerPageUrl(s);
  });
  var pageLinks = pages.length ? '<div class="srvfoot srvpages">' + pages.map(function (s) {
    var u = cServerPageUrl(s);
    return '<button class="authlink f" data-act="csrvpage" data-arg="' + esc(u) + '" data-key="cpage-' + esc(s.sid) + '"' +
      ' title="' + esc(u.replace(/\/$/, '')) + '">Pagina del server ' + esc(s.name || 'PC') + '</button>';
  }).join('') + '</div>' : '';
  return { html: authShell('<h1>Cosa guardi oggi?</h1><p class="authsub">' + (ownNone ? 'I server degli altri utenti' : 'Scegli il server: i tuoi e quelli degli altri utenti') + '</p>' + reachLegend(kinds) +
    (C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '') + lnaNote + welcome +
    srvGrid(ownNone ? [friendsSec] : mineSecs.concat([friendsSec]),
      mine.length + theirs.length + same.reduce(function (n, g) { return n + g.cards.length; }, 0)) +
    share + pageLinks +
    '<div class="srvfoot"><button class="authlink f" data-act="crefresh" data-key="crefresh">Aggiorna l\'elenco</button>' +
    '<a class="authlink f" href="#/utenti" data-key="cutenti">Utenti</a>' +
    (TVLOGIN ? '' : '<a class="authlink f" href="#/tv" data-key="ctvlink">Collega una TV</a>') +
    (TVLOGIN || kids ? '' : '<a class="authlink f" href="#/nuovo-server" data-key="cnewsrv">Aggiungi il tuo server</a>') +
    (C.profiles && C.profiles.length > 1 ? '<a class="authlink f" href="#/chi" data-key="cwho">Cambia profilo</a>' : '') +
    (TVLOGIN ? '' : '<a class="authlink f" href="#/sicurezza" data-key="csec">Sicurezza dell\'accesso</a>') +
    '<button class="authlink f" data-act="logout" data-key="clogout">Esci da ' + esc(C.user ? C.user.username : '') + '</button></div>', 'grid'), mount: srvMount };
}

// Mentre si guarda l'elenco dei server: ogni 30 secondi si richiede al servizio, cosi'
// un amico che accetta (o un server che si accende) compare da solo. Non mentre si scrive.
function cServersSig(list) {
  return JSON.stringify([(list || []).map(function (s) { return [s.sid, s.online, s.role, s.owner && s.owner.id]; }),
    (C.friends || []).map(function (f) { return [f.id, f.status]; })]);
}
function cPollServers() {
  clearTimeout(cache.cSrvPoll);
  cache.cSrvPoll = setTimeout(function () {
    // Solo sull'elenco: da un'altra pagina (sicurezza, app...) ci si ferma, l'elenco riparte da se'
    if (!CENTRAL || !C.token || C.base || ['', '#', '#/', '#/home'].indexOf(location.hash) < 0) return;
    if (document.hidden || cache.cEdit) { cPollServers(); return; }
    var before = cServersSig(C.list);
    cServers(true).then(function (list) {
      if (C.base) return;
      if (cServersSig(list) !== before) render(); else cPollServers();
    }, function () { cPollServers(); });
  }, 30000);
}

// Le impostazioni dell'app (#/app), dall'accesso e dalla scelta del server: servono
// anche senza un server raggiungibile (fuori casa, server spento o vecchio, solo
// quello di un amico). La pagina arriva dal servizio account, come l'accesso.
// Si aprono dall'ingranaggio in alto a destra delle pagine prima del server.
var GEAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
function cAppLink() {
  if (!CENTRAL || !APP || location.hash === '#/app') return '';
  return '<a class="authgear f" href="#/app" data-key="capp" aria-label="Impostazioni dell\'app" title="Impostazioni dell\'app">' + GEAR_ICON + '<span class="gearlabel">Impostazioni</span></a>';
}

async function cAppPage() {
  // Solo l'app Android (APK) ha una versione da aggiornare: le pagine arrivano sempre nuove
  var app = appUpdatePanel({});
  var notes = '';
  if (PHONE_APP) {
    if (!C.token) {
      notes = '<div class="panel"><h2>Notifiche</h2><p>Entra con il tuo account per attivare e gestire le notifiche.</p>' +
        '<div class="actions"><a class="btn f" href="#/home" data-key="capplogin">Entra</a></div></div>';
    } else {
      try { notes = '<h2 class="capph">Notifiche</h2>' + noticesPanels(await noticesData(), false); } catch (e) { notes = noticesError(e); }
    }
  }
  return authShell('<a class="authlink f" href="#/home" data-act="cappback" data-key="cappback" data-autofocus>‹ Indietro</a>' +
    '<h1>Impostazioni dell\'app</h1><p class="authsub">Valgono solo su ' + (TV ? 'questa TV' : 'questo dispositivo') +
    ', anche senza entrare in un server. Quelle di un server (raccolte, condivisione, aggiornamenti del server) stanno nelle sue Impostazioni.</p>' + app + notes, true);
}

// Gli amici dell'account (servizio account): dal 15/12/2026 tutti sono amici di tutti,
// niente richieste. Qui chi condivide server e la scelta di mostrare cosa guardi.
async function cFriendsArea() {
  var r;
  try { r = await cloud('GET', '/friends'); } catch (e) {
    return settingsShell('friends', 'Utenti e privacy', '', '<div class="panel"><p>' + esc(e.message) + '</p></div>');
  }
  var list = r.friends || [];
  C.friends = list;
  var rows = list.map(function (f) {
    var n = (f.servers || []).length;
    var small = n ? 'condivide ' + (n === 1 ? esc(f.servers[0].name || 'un server') : n + ' server') : 'non condivide server';
    var w = (f.now || [])[0];
    if (w) small += ' · ' + (w.paused ? 'in pausa: ' : 'sta guardando ') + esc(w.kind === 'episode' && w.show ? w.show : w.title);
    return '<div class="folder"><div class="where"><b>' + esc(f.username) + '</b><small>' + small + '</small></div>' +
      '<a class="btn f" href="#/utente/' + f.id + '" data-key="cf-prof-' + f.id + '">Profilo</a></div>';
  }).join('');
  var shareOff = C.user && C.user.share_activity === false;
  return settingsShell('friends', 'Utenti e privacy',
    'Su BunkerPlex vedi tutti gli altri utenti e i server che condividono, da ogni dispositivo dove entri. Gli account li crea l\'amministratore.',
    '<div class="panel"><h2>Tutti gli utenti</h2>' +
    (rows ? '<div class="lib">' + rows + '</div>' : '<p>Ancora nessun altro account.</p>') +
    '<div class="actions"><a class="btn primary f" href="#/utenti" data-key="cf-social">Attività degli utenti</a></div>' +
    '<p class="kvnote">Vuoi che anche gli altri vedano i tuoi film? Installa BunkerPlex su un PC, entra con il tuo account e collegalo: poi accendi la condivisione nelle impostazioni del server.</p></div>' +
    '<div class="panel"><h2>Cosa stai guardando</h2>' +
    swRow('Mostra agli altri cosa stai guardando', !shareOff,
      'data-act="cactivity" data-arg="' + (shareOff ? 1 : 0) + '" data-key="cactivity"',
      shareOff ? 'Nessuno vede cosa guardi: niente attività, mi piace e profilo con le tue visioni'
        : 'Gli altri utenti vedono cosa hai in riproduzione, le visioni finite (e ci mettono «mi piace»), il tuo livello e i film e le serie che hai visto') + '</div>');
}

// L'account con il servizio (PWA centrale): sempre la stessa pagina, sul tuo server, su
// quello di un amico o prima di sceglierne uno. Tutto parla col servizio account, mai col
// server aperto: l'account non dipende da dove sei. Quello che vale per un server
// (condivisione, accesso senza Internet) sta nel suo gruppo, «Server · nome».
function cAccountArea(u) {
  var me = C.user || {};
  var name = me.username || (u && u.name) || '';
  var where = '';
  if (u && u.guest) where = 'Sei ospite sul server di ' + esc(auth.owner || 'un altro utente') + ': guardi quello che condivide.';
  else if (u && auth && auth.pc) where = 'Sei sul tuo server ' + esc(auth.pc) + '.';
  loadMyProfile();
  var mp = C.mp || {};
  var who = '<div class="panel who">' + face(name, 'big', mp.avatar) +
    '<div class="whotext"><h2>' + esc(name) + '</h2>' +
    (mp.bio ? '<p class="sobio">' + esc(mp.bio) + '</p>' : '') +
    '<p>' + (me.admin ? 'Account amministratore' : 'Il tuo account') + ' · ti segue su ogni server e dispositivo</p>' +
    (where ? '<p class="kvnote">' + where + '</p>' : '') +
    '<div class="actions"><button class="btn primary f" data-act="profedit" data-key="profedit">Modifica profilo</button>' +
    (me.id ? '<a class="btn f" href="#/utente/' + me.id + '" data-key="profsee">Il tuo profilo</a>' : '') + '</div></div></div>';
  var tv = TVLOGIN ? '' : '<div class="panel"><h2>Collega una TV</h2><p>Sulla TV compare un codice: scrivilo qui e la TV entra con il tuo account. ' +
    'Non serve un server tuo: la TV vede gli stessi server che vedi qui. Anche Samsung, LG e le altre senza Android, dal loro browser.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/tv" data-key="totv">Collega una TV</a></div></div>';
  var access = '<div class="panel"><h2>Accesso</h2>' +
    '<p class="kvnote">Ogni dispositivo (browser, telefono, TV) entra con il tuo account. Profili e sicurezza valgono ovunque.</p>' +
    (TVLOGIN || me.no_password ? '' : '<div class="actions"><a class="btn f" href="#/password" data-key="pwchange">Cambia password</a></div>') +
    cEmailPanel(me) + cGooglePanel(me) + bioPanel() + (TVLOGIN ? '' : secBox()) + '</div>';
  var leave = '<div class="panel"><h2>Su questo dispositivo</h2><div class="actions">' +
    '<a class="btn f" href="#/server" data-key="gsrv">Cambia server</a>' +
    '<button class="btn f" data-act="logout" data-key="logout">Esci</button></div></div>';
  return settingsShell('account', 'Account', '', who + watchersPanel(u || {}) + tv + access + leave);
}

// Email dell'account (dal servizio): per entrare con l'email e per ritrovare la password
function cEmailPanel(me) {
  var head = '<h2 style="margin-top:1.2rem">Email</h2>' +
    (me.email ? '<p>Puoi entrare anche con <b>' + esc(me.email) + '</b> e la tua password. Serve anche per ritrovare la password.</p>'
      : '<p>Aggiungi la tua email: entri anche con quella e, se dimentichi la password, ti arriva lì il codice.</p>');
  if (TVLOGIN) return head;
  return head + '<div class="joined"><input class="field f" id="cemail" data-key="cemail" type="email" autocomplete="email" autocapitalize="none" maxlength="120" placeholder="nome@esempio.it" value="' + esc(fieldValue('cemail') || me.email || '') + '">' +
    '<button class="btn f" data-act="cemailsave" data-key="cemailsave">Salva</button></div>';
}

// Google dell'account (dal servizio): collegato o da collegare
function cGooglePanel(me) {
  if (me.google) {
    return '<h2 style="margin-top:1.2rem">Google</h2><p>Puoi entrare con <b>' + esc(me.google) + '</b>, senza password.</p>' +
      (TVLOGIN || me.no_password ? '' : '<div class="actions"><button class="btn f" data-act="cgunlink" data-key="cgunlink">Scollega Google</button></div>');
  }
  if (TVLOGIN) return '';
  return '<h2 style="margin-top:1.2rem">Google</h2><p>Collega il tuo account Google: poi su ogni PC, TV e telefono entri con quello, senza scrivere la password.</p>' +
    '<div class="actions"><button class="btn f" data-act="cglink" data-key="cglink">Collega Google</button></div>';
}

// Nell'app Android senza servizio account (niente Internet): la ricerca del server
// sulla rete di casa, con l'indirizzo da scrivere solo se non lo trova
// Un intoppo solo (rete mobile che cambia, telefono appena sveglio) non basta: si riprova.
function cOffline() {
  if (!(APP && tvApp.resetServer) || cOffline.done || cOffline.busy) return;
  cOffline.busy = true;
  setTimeout(function () {
    fetch('/', { cache: 'no-store' }).then(function () { cOffline.busy = false; },
      function () { cOffline.busy = false; cOffline.done = true; tvApp.resetServer(); });
  }, 4000);
}

// ---- La TV entra dal telefono
// La TV mostra un QR (#/tv/<codice>) e il codice da scrivere a mano (#/tv). Il codice
// resta da parte mentre qui si entra con l'account (password, Google, link...), poi
// si conferma: la TV riceve il gettone dal servizio (vedi /tv/start nel Worker).
function cTvPending() {
  try { return sessionStorage.getItem('bpTvCode'); } catch (e) { return cache.cTvCode === undefined ? null : cache.cTvCode; }
}

function cTvSet(code) {
  // La TV lo dice subito: «Codice aperto sul telefono» (dal QR o scritto a mano)
  if (code && code !== cache.cTvCode) fetch('/tv/' + code + '/seen', { method: 'POST' }).catch(function () { /* niente */ });
  cache.cTvCode = code;
  try {
    if (code === null) sessionStorage.removeItem('bpTvCode'); else sessionStorage.setItem('bpTvCode', code);
  } catch (e) { /* resta in cache */ }
}

function cTvClean(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

async function cTvPage(code) {
  var who = C.user ? C.user.username : '';
  var cancel = '<button class="authlink f" data-act="ctvclose" data-key="ctvclose">Annulla</button>';
  if (cache.cTvDone) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Fatto</h1>' +
      '<p class="authsub"><b>' + esc(cache.cTvDone) + '</b> sta entrando come <b>' + esc(who) + '</b>. Lì scegli il server e chi guarda.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="ctvclose" data-key="ctvclose">Apri BunkerPlex qui</button>');
  }
  var err = '';
  if (code) {
    try {
      var r = await cloud('GET', '/tv/' + code);
      if (r.done) { cache.cTvDone = r.device; return cTvPage(code); }
      return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Collega la TV</h1>' +
        '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 4) + '-' + code.slice(4)) + '</b> · ' + esc(r.device) + '</p>' +
        '<p class="authsub">La TV entra con il tuo account, <b>' + esc(who) + '</b>. Se il codice non è quello che vedi sulla TV, annulla.</p>' +
        '<button class="btn primary block f" data-autofocus data-act="ctvok" data-arg="' + esc(code) + '" data-key="ctvok">Collega come ' + esc(who) + '</button>' +
        '<button class="authlink f" data-act="ctvother" data-key="ctvother">Usa un altro account</button>' + cancel);
    } catch (e) { err = e.message; }
  }
  return authShell('<h1>Collega una TV</h1><p class="authsub">Scrivi il codice che vedi sulla TV</p>' +
    '<input class="field f num" id="ctvcode" data-key="ctvcode" data-autofocus maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="ctvgo" placeholder="XXXX-XXXX">' +
    '<button class="btn primary block f" data-act="ctvgo" data-key="ctvgo">Continua</button>' +
    (err ? '<p class="authnote">' + esc(err) + '</p>' : '') +
    // Le TV senza l'app (Samsung, LG...): BunkerPlex si apre nel loro browser, da qui
    '<p class="authsub">TV Samsung, LG o altre? Niente da installare: sulla TV apri il browser (<b>Internet</b> sulle Samsung), ' +
      'vai su <b class="num">' + esc(location.host) + '</b> e aggiungilo ai preferiti. Il codice compare lì.</p>' + cancel);
}

// ---- Aggiungere un server tuo: si scarica BunkerPlex sul PC, lo si installa e alla fine
// il PC mostra un QR e un codice (vedi claimLoginPage sul server). Lo si conferma qui:
// dal QR (#/collega/<codice>/<segno del browser del PC>, e il PC entra da solo) o
// scrivendo il codice. Il codice resta in sospeso durante l'accesso, come quello della TV.
// Il server da aprire subito (arrivati dal suo indirizzo pubblico), finche' non si entra
function cOpenPending() {
  try { return sessionStorage.getItem('bpOpen'); } catch (e) { return cache.cOpenSid === undefined ? null : cache.cOpenSid; }
}

function cOpenSet(v) {
  cache.cOpenSid = v;
  try {
    if (v === null) sessionStorage.removeItem('bpOpen'); else sessionStorage.setItem('bpOpen', v);
  } catch (e) { /* resta in cache */ }
}

function cClaimPending() {
  try { return sessionStorage.getItem('bpClaim'); } catch (e) { return cache.cClaimCode === undefined ? null : cache.cClaimCode; }
}

function cClaimSet(v) {
  cache.cClaimCode = v;
  try {
    if (v === null) sessionStorage.removeItem('bpClaim'); else sessionStorage.setItem('bpClaim', v);
  } catch (e) { /* resta in cache */ }
}

async function cAddServerPage() {
  var phone = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) && !TV;
  var site = location.host;
  var dl = phone
    ? '<p class="authsub">Fallo dal <b>PC dove tieni i video</b> (Windows o Mac): lì apri <b class="num">' + esc(site) + '/scarica</b>.</p>' +
      (navigator.share ? '<button class="btn block f" data-act="caddshare" data-key="caddshare">Manda il link al PC</button>' : '')
    : '<a class="btn primary block f" href="/scarica" download data-key="caddget">Scarica BunkerPlex</a>';
  return authShell('<a class="authlink f" href="#/home" data-key="caddback">‹ Indietro</a>' +
    '<h1>Aggiungi il tuo server</h1>' +
    '<p class="authsub">Un server serve a condividere i tuoi film e serie con gli altri utenti o ad averli tutti tuoi. Per guardare quelli degli altri non serve.</p>' +
    '<ol class="steps">' +
      '<li><b>Scarica BunkerPlex</b> sul PC e scompattalo.</li>' +
      '<li>Apri la cartella <b>Windows</b> (o <b>macOS</b>) e fai doppio clic su <b>Installa BunkerPlex</b>. Fa tutto da solo, anche Docker: se serve riavvia il PC e riparte da sé.</li>' +
      '<li>Alla fine sul PC compare un <b>QR</b>: inquadralo con il telefono e premi <b>Aggiungi ai miei server</b>. Oppure scrivi qui sotto il codice.</li>' +
    '</ol>' + dl +
    '<label class="flabel" for="cclcode" style="margin-top:1.4rem">Codice che vedi sul PC</label>' +
    '<input class="field f num" id="cclcode" data-key="cclcode" maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="cclgo" placeholder="XXXX-XXXX">' +
    '<button class="btn block f" data-act="cclgo" data-key="cclgo">Collega</button>', true);
}

async function cClaimPage(pending) {
  var parts = String(pending).split('/'), code = parts[0], pc = parts[1] || '';
  var cancel = '<button class="authlink f" data-act="cclclose" data-key="cclclose">Annulla</button>';
  var st = cache.cClaim;
  if (st && st.done) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Fatto</h1>' +
      '<p class="authsub"><b>' + esc(st.done) + '</b> è tra i tuoi server.' + (pc ? ' Sul PC la pagina entra da sola: lì scegli le cartelle dei video.' : ' Sul PC entra con il tuo account per scegliere le cartelle dei video.') + '</p>' +
      '<button class="btn primary block f" data-autofocus data-act="cclclose" data-key="cclclose">Continua</button>');
  }
  if (!st || st.code !== code) {
    try {
      var r = await cloud('GET', '/claim/' + code);
      var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
      st = cache.cClaim = { code: code, r: r, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    } catch (e) {
      return authShell('<h1>Aggiungi il tuo server</h1><p class="authnote">' + esc(e.message) + '</p>' + cancel);
    }
  }
  var who = C.user ? C.user.username : '';
  if (st.r.mine) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>È già tuo</h1><p class="authsub">Questo server è già tra i tuoi.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="cclclose" data-key="cclclose">Continua</button>');
  }
  if (st.r.taken) {
    return authShell('<h1>Server di un altro account</h1><p class="authsub">Questo server è già collegato a un altro account BunkerPlex.</p>' + cancel);
  }
  return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Aggiungi ai tuoi server</h1>' +
    '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 4) + '-' + code.slice(4)) + '</b> · il server diventa di <b>' + esc(who) + '</b>. Se il codice non è quello che vedi sul PC, annulla.</p>' +
    '<label class="flabel" for="cclname">Nome del server (lo vedono anche gli altri utenti)</label>' +
    '<input class="field f" id="cclname" data-key="cclname" maxlength="40" autocomplete="off" data-enter="cclok" value="' + esc(st.name) + '">' +
    sameMachineHtml(st.r.same_machine || [], st.replace, 'cclpick') +
    '<button class="btn primary block f" data-autofocus data-act="cclok" data-key="cclok">' + (st.replace ? 'Sostituisci e aggiungi' : 'Aggiungi ai miei server') + '</button>' +
    '<button class="authlink f" data-act="ctvother" data-key="cclother">Usa un altro account</button>' + cancel);
}

// Il browser di una smart TV (Samsung, LG...) nella PWA centrale: come l'app TV, la TV
// chiede un codice al servizio (/tv/start) e lo si conferma dal telefono (#/tv/<codice>);
// intanto la TV domanda se e' fatto (/tv/poll) e riceve il gettone dell'account.
function smartTvName() {
  var ua = navigator.userAgent;
  return TV ? 'TV Android' : /Tizen/i.test(ua) ? 'TV Samsung' : /Web0S|webOS|NetCast/i.test(ua) ? 'TV LG' : /VIDAA/i.test(ua) ? 'TV Hisense' : 'Smart TV';
}

// La riga di stato della TV: in attesa, codice aperto sul telefono ('ok'), rete assente ('net')
function cTvStatus(kind) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  el.className = 'gstatus' + (kind === 'ok' ? ' ok' : kind === 'net' ? ' warn' : '');
  el.lastChild.textContent = kind === 'ok' ? 'Codice aperto sul telefono: entra lì e la TV entra da sola'
    : kind === 'net' ? 'Rete assente: riprovo…' : 'In attesa del telefono…';
}

async function cTvLoginPage() {
  var t = cache.cTvLogin;
  if (!t || Date.now() - t.at > (t.ttl - 60) * 1000) {
    t = await cloud('POST', '/tv/start', { device: smartTvName() });
    t.at = Date.now();
    cache.cTvLogin = t;
  }
  clearInterval(cache.cTvTimer);
  cache.cTvTimer = setInterval(function () {
    if (C.token || cache.cTvLogin !== t) { clearInterval(cache.cTvTimer); return; }
    // Scaduto: un codice nuovo prima che la TV ne mostri uno che non vale piu'
    if (Date.now() - t.at > (t.ttl - 60) * 1000) { clearInterval(cache.cTvTimer); cache.cTvLogin = null; render(); return; }
    cloud('POST', '/tv/poll', { poll: t.poll }).then(function (r) {
      if (cache.cTvLogin !== t) return;
      if (!r.done) { cTvStatus(r.seen ? 'ok' : ''); return; }
      clearInterval(cache.cTvTimer);
      cache.cTvLogin = null;
      cEntered(r);
      toast('Entrato come ' + r.user.username);
      location.replace('#/home');
      render();
    }, function (e) {
      if (cache.cTvLogin !== t) return;
      if (!e.status) { cTvStatus('net'); return; }           // rete: il codice resta buono, si riprova
      clearInterval(cache.cTvTimer); cache.cTvLogin = null; render();   // scaduto: codice nuovo
    });
  }, 2500);
  var site = t.short.replace(/^https?:\/\//, '');
  if (!t.svg) { try { t.svg = qrSvgRows(qrRows(t.url)); } catch (e) { t.svg = ''; } }
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questa TV</h1><p class="authsub">Accedi una volta dal telefono: la TV entra da sola e la prossima volta si apre già pronta.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa del telefono…</span></div>' +
    '<div class="tvcols">' +
      (t.svg ? '<div class="tvcol"><div class="qrtile big" role="img" aria-label="Codice QR per collegare la TV">' + t.svg + '</div>' +
        '<b>Inquadra il QR</b><small>con la fotocamera del telefono: si apre BunkerPlex, entri e la TV è collegata</small></div>' +
        '<div class="tvor"><span>oppure</span></div>' : '') +
      '<div class="tvcol"><small class="tvstep">Sul telefono apri <span class="num">' + esc(site) + '</span><br>' +
        '(o nell\'app BunkerPlex: <b>Impostazioni → Collega una TV</b>) e scrivi</small>' +
      '<div class="tvcode num">' + esc(t.code.slice(0, 4)) + '<i></i>' + esc(t.code.slice(4)) + '</div>' +
      '<small>Il codice cambia da solo ogni 10 minuti</small></div></div>' +
    // Sulla TV si entra solo dal telefono: niente email, password o Google col telecomando
    (APP ? '<div class="tvmore"><a class="btn f" href="#/app" data-key="capp">Impostazioni dell\'app</a></div>' : '') +
    (C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '') +
    '</div></div>';
}

// Prima di ogni pagina, nella PWA centrale: account, poi server, poi come sempre
async function cGate() {
  if (APP && !cGate.probed) {
    cGate.probed = true;
    fetch('/', { headers: { Accept: 'application/json' }, cache: 'no-store' }).catch(cOffline);
  }
  // Il QR (o il codice) di un server appena installato: si conferma dopo l'accesso
  var clm = /^#\/collega\/([A-Za-z0-9-]{8,9})(?:\/([0-9a-f]{32}))?$/.exec(location.hash);
  if (clm) {
    cClaimSet(cTvClean(clm[1]) + (clm[2] ? '/' + clm[2] : ''));
    cache.cClaim = null;
    location.replace('#/home');
  }
  // Dall'indirizzo pubblico di un server (*.ts.net): si arriva qui con quel server gia' scelto
  var opm = /^#\/apri\/([0-9a-f]{8})$/.exec(location.hash);
  if (opm) {
    cOpenSet(opm[1]);
    location.replace('#/home');
  }
  var tvm = /^#\/tv(?:\/([A-Za-z0-9-]{1,12}))?$/.exec(location.hash);
  if (tvm) {
    cTvSet(cTvClean(tvm[1]));
    cache.cTvDone = null;
    location.replace('#/home');
  }
  await cMailLink();
  if (APP && location.hash === '#/app') { lockScreen(true); return cAppPage(); }
  if (!C.token) {
    lockScreen(true);
    if (cgLoad()) return cGooglePage(cache.cg);
    if (cache.c2fa) return c2faPage();
    if (location.hash.indexOf('#/reset') === 0) return cResetPage();
    return TVLOGIN ? cTvLoginPage() : cLoginPage();
  }
  if (C.user && C.user.must_change) { lockScreen(true); return C.user.google && C.user.needs_name ? cNamePage() : cPasswordPage(); }
  if (cgLoad() && cache.cg.link) { lockScreen(true); return cGooglePage(cache.cg); }
  var tv = cTvPending();
  if (tv !== null) { lockScreen(true); return cTvPage(tv); }
  var cl = cClaimPending();
  if (cl !== null) { lockScreen(true); return cClaimPage(cl); }
  if (location.hash === '#/nuovo-server' && !TVLOGIN) { lockScreen(true); return cAddServerPage(); }
  if (location.hash === '#/sicurezza' && !TVLOGIN) { lockScreen(true); return secPage(); }
  // «Chi guarda?» subito dopo l'accesso, con i profili dell'account (come Netflix), poi il server
  await cProfiles(false);
  if (C.profiles) {
    if (location.hash === '#/profili' || location.hash === '#/chi') {
      if (kidsNow() && location.hash === '#/profili') { location.replace('#/chi'); return '<div class="page"></div>'; }
      lockScreen(true);
      return location.hash === '#/profili' ? profilesManagePage() : whoPage();
    }
    if (cNeedWho()) { lockScreen(true); return whoPage(); }
  }
  if (location.hash === '#/server') {
    cDrop();
    C.sid = '';
    cSave();
    location.replace('#/home');
  }
  var want = cOpenPending();
  if (want !== null) {
    cOpenSet(null);
    if (want !== C.sid || !C.base) { cDrop(); C.sid = want; C.owner = ''; cSave(); }
  }
  if (!C.base) await cResume();
  // Gli amici e i loro profili si vedono anche senza un server aperto (o senza server)
  // (e le Richieste, che arrivano spesso da un avviso)
  var um = /^#\/(?:utenti|richieste|utente\/(\d+)(?:\?ev=([^&]*))?)$/.exec(location.hash);
  if (!C.base && um) {
    lockScreen(true);
    var reqs = location.hash === '#/richieste';
    var sp = um[1] ? await profilePage(um[1], um[2]) : reqs ? await reqPage() : await socialPage();
    if (typeof sp === 'string') sp = { html: sp };
    return { html: '<div class="sobar"><a class="btn f" href="#/home" data-key="so-back">‹ Cosa guardi oggi?</a>' +
      (um[1] || reqs ? '<a class="btn f" href="#/utenti" data-key="so-all">Utenti</a>' : '') + '</div>' + sp.html, mount: sp.mount };
  }
  if (!C.base) { lockScreen(true); return cServersPage(); }
  return null;
}

// Personalizza un tuo server: un'icona tra poche, o un'immagine (dal telefono o dal PC)
function cLookSheet(sid) {
  var s = (C.list || []).filter(function (x) { return x.sid === sid && x.role === 'owner'; })[0];
  if (!s) return;
  var look = s.look || {};
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet srvlook"><h3>' + esc(s.name || 'PC') + '</h3>' +
    '<p class="secretnote">Come lo vedete tu e gli altri utenti quando scegliete il server.</p>' +
    '<div class="lookicons">' +
      '<button class="lookico f' + (!look.icon && !look.image ? ' on' : '') + '" data-act="clookset" data-arg="' + sid + ':" data-key="lk-none"><b>' +
        esc((String(s.name || '?').trim()[0] || '?').toUpperCase()) + '</b></button>' +
      Object.keys(SRV_LOOK_ICONS).map(function (k) {
        return '<button class="lookico f' + (look.icon === k && !look.image ? ' on' : '') + '" data-act="clookset" data-arg="' + sid + ':' + k + '" data-key="lk-' + k + '">' + srvLookIcon(k) + '</button>';
      }).join('') + '</div>' +
    '<div class="actions">' + (TVLOOK ? '' : '<button class="btn primary f" data-act="clookimg" data-arg="' + sid + '" data-key="lk-img">' + (look.image ? 'Cambia immagine' : 'Usa un\'immagine') + '</button>') +
      (look.image ? '<button class="btn f" data-act="clookset" data-arg="' + sid + ':' + (look.icon || '') + ':noimg" data-key="lk-noimg">Togli l\'immagine</button>' : '') +
      '<button class="btn f" data-act="closemodal" data-key="lk-done">Fatto</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.lookico.on') || modal.querySelector('.f');
  if (first) first.focus();
}

async function cLookSave(sid, patch) {
  var r = await cloud('PUT', '/servers/' + sid + '/look', patch);
  (C.list || []).forEach(function (x) { if (x.sid === sid) x.look = r.look; });
  lastHtml = '';
  closeModal(true);
  await render();
  cLookSheet(sid);
}

// L'immagine scelta: si sceglie la parte da vedere (cCropImage), poi 480x270 in JPEG: pochi KB
function cPickImage(size) {
  return new Promise(function (ok, ko) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = function () {
      var file = input.files && input.files[0];
      if (!file) { ko(new Error('Nessuna immagine')); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        cCropImage(img, size).then(function (data) { URL.revokeObjectURL(url); ok(data); },
          function (e) { URL.revokeObjectURL(url); ko(e); });
      };
      img.onerror = function () { URL.revokeObjectURL(url); ko(new Error('Questo file non è un\'immagine')); };
      img.src = url;
    };
    input.click();
  });
}

// Ritaglio: la cornice e' 16:9 come le schede dei server. L'immagine si sposta col dito
// o col mouse e si ingrandisce col pizzico, la rotella o il cursore (da tastiera: frecce,
// + e -). Lo stato e' il punto dell'immagine al centro della cornice (cx, cy, da 0 a 1)
// e l'ingrandimento z: 1 = l'immagine copre appena la cornice.
// size: {w, h, round} (la foto del profilo: quadrata, vista tonda); di base 480x270
function cCropImage(img, size) {
  return new Promise(function (ok, ko) {
    var OUT_W = size ? size.w : 480, OUT_H = size ? size.h : 270, ZMAX = 4;
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    var cx = 0.5, cy = 0.5, z = 1, done = false, dragAt = 0;
    var back = modalState && modalState.returnFocus;
    modalState = { options: [], onPick: function () {}, returnFocus: back || document.activeElement };
    modal.innerHTML = '<div class="sheet cropsheet"><h3>Scegli la parte da vedere</h3>' +
      '<p class="secretnote">Trascina per spostare l\'immagine; per ingrandire pizzica, usa la rotella o il cursore.</p>' +
      '<div class="cropbox f' + (size && size.round ? ' round' : '') + '" tabindex="0" data-key="crop-box" aria-label="Immagine: frecce per spostare, + e - per ingrandire"></div>' +
      '<input class="cropzoom f" type="range" min="1" max="' + ZMAX + '" step="0.05" value="1" data-key="crop-zoom" aria-label="Ingrandimento">' +
      '<div class="actions"><button class="btn primary f" data-key="crop-ok">Usa questa parte</button>' +
      '<button class="btn f" data-key="crop-no">Annulla</button></div></div>';
    modal.hidden = false;
    var box = modal.querySelector('.cropbox');
    var range = modal.querySelector('.cropzoom');
    var pic = document.createElement('img');
    pic.src = img.src;
    pic.alt = '';
    pic.draggable = false;
    box.appendChild(pic);

    // Misure attuali: cornice (W, H) e immagine a schermo (dw, dh, left, top)
    function frame() {
      var W = box.clientWidth, H = box.clientHeight;
      var s = Math.max(W / iw, H / ih) * z, dw = iw * s, dh = ih * s;
      // Mai un bordo vuoto: il centro resta dove l'immagine copre tutta la cornice
      var hx = W / 2 / dw, hy = H / 2 / dh;
      cx = Math.min(Math.max(cx, hx), 1 - hx);
      cy = Math.min(Math.max(cy, hy), 1 - hy);
      return { W: W, H: H, dw: dw, dh: dh, left: W / 2 - cx * dw, top: H / 2 - cy * dh };
    }
    function draw() {
      if (done) return;
      var f = frame();
      pic.style.width = f.dw + 'px';
      pic.style.height = f.dh + 'px';
      pic.style.transform = 'translate(' + f.left + 'px,' + f.top + 'px)';
      range.value = z;
    }
    function pan(dx, dy) {
      var f = frame();
      cx -= dx / f.dw;
      cy -= dy / f.dh;
      draw();
    }
    // Ingrandisce tenendo fermo il punto (px, py) della cornice (di base il centro)
    function zoomAt(nz, px, py) {
      var f = frame();
      if (px === undefined) { px = f.W / 2; py = f.H / 2; }
      var u = cx + (px - f.W / 2) / f.dw, v = cy + (py - f.H / 2) / f.dh;
      z = Math.min(Math.max(nz, 1), ZMAX);
      var g = frame();
      cx = u - (px - g.W / 2) / g.dw;
      cy = v - (py - g.H / 2) / g.dh;
      draw();
    }

    // Dito o mouse: uno sposta, due ingrandiscono (e spostano col punto di mezzo)
    var pts = {};
    function at(e) { var r = box.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    function pair() {
      var k = Object.keys(pts);
      if (k.length < 2) return null;
      var a = pts[k[0]], b = pts[k[1]];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    box.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      box.focus();
      try { box.setPointerCapture(e.pointerId); } catch (x) { /* niente */ }
      pts[e.pointerId] = at(e);
    });
    box.addEventListener('pointermove', function (e) {
      var old = pts[e.pointerId];
      if (!old) return;
      var before = pair();
      pts[e.pointerId] = at(e);
      var now = pair();
      dragAt = Date.now();
      if (before && now) {
        if (before.d > 0) zoomAt(z * now.d / before.d, now.x, now.y);
        pan(now.x - before.x, now.y - before.y);
      } else if (!before) {
        pan(pts[e.pointerId].x - old.x, pts[e.pointerId].y - old.y);
      }
    });
    function lift(e) { delete pts[e.pointerId]; }
    box.addEventListener('pointerup', lift);
    box.addEventListener('pointercancel', lift);
    box.addEventListener('wheel', function (e) {
      e.preventDefault();
      var p = at(e);
      zoomAt(z * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
    }, { passive: false });
    range.addEventListener('input', function () { zoomAt(parseFloat(range.value)); });
    // Le frecce sul cursore lo muovono (non spostano il fuoco)
    range.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') e.stopPropagation();
    });
    box.addEventListener('keydown', function (e) {
      var step = box.clientWidth * 0.05;
      var k = e.key;
      if (k === 'ArrowLeft') pan(step, 0);
      else if (k === 'ArrowRight') pan(-step, 0);
      else if (k === 'ArrowUp') pan(0, step);
      else if (k === 'ArrowDown') pan(0, -step);
      else if (k === '+' || k === '=') zoomAt(z * 1.15);
      else if (k === '-' || k === '_') zoomAt(z / 1.15);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    // Un trascinamento finito fuori dalla finestra non la chiude
    function guard(e) { if (e.target === modal && Date.now() - dragAt < 400) e.stopPropagation(); }
    modal.addEventListener('click', guard, true);
    window.addEventListener('resize', draw);

    function finish() {
      done = true;
      window.removeEventListener('resize', draw);
      modal.removeEventListener('click', guard, true);
    }
    modal.querySelector('[data-key="crop-ok"]').addEventListener('click', function () {
      var f = frame(), k = OUT_W / f.W;
      var c = document.createElement('canvas');
      c.width = OUT_W; c.height = OUT_H;
      var ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, f.left * k, f.top * k, f.dw * k, f.dh * k);
      finish();
      closeModal(true);
      ok(c.toDataURL('image/jpeg', 0.82));
    });
    modal.querySelector('[data-key="crop-no"]').addEventListener('click', function () {
      finish();
      closeModal(true);
      ko(new Error('Nessuna immagine'));
    });
    draw();
    box.focus();
  });
}

// «1.2» → «versione 1.2»
function srvVersion(v) {
  v = String(v || '');
  return /^\d/.test(v) ? 'versione ' + v : v;
}

// Un tuo server spento: com'era, chi c'e' sulla stessa macchina, provarlo o toglierlo dall'elenco
function cOffSheet(idx) {
  var s = (C.list || [])[Number(idx)];
  if (!s) return;
  var twins = s.machine ? (C.list || []).filter(function (x) { return x !== s && x.role === 'owner' && x.machine === s.machine; }) : [];
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet srvlook claimsheet"><h3>' + esc(s.name || 'PC') + '</h3>' +
    '<p class="secretnote">Spento o non raggiungibile' + (s.seen ? ' · visto ' + esc(ago(s.seen)) : '') +
      (s.version ? ' · ' + esc(srvVersion(s.version)) : '') + '.</p>' +
    (twins.length ? '<p class="secretnote">Sulla stessa macchina: ' + twins.map(function (t) {
      return '<b>' + esc(t.name || 'PC') + '</b> (' + (t.online === false ? 'spento' : 'acceso') + ')';
    }).join(', ') + '. Se l\'hai reinstallato, questo è quello di prima: puoi toglierlo.</p>' : '') +
    '<div class="actions"><button class="btn f" data-act="cpick" data-arg="' + esc(idx) + '" data-key="off-try">Prova a collegarti</button>' +
      (kidsNow() ? '' : '<button class="btn danger f" data-act="cforget" data-arg="' + esc(s.sid) + '" data-key="off-forget">Togli dall\'elenco</button>') +
      '<button class="btn f" data-act="closemodal" data-key="off-close">Chiudi</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
}

// ---- PWA centrale: «Continua con Google»

// «Continua con Google» qui: Google in una finestra nuova (o in questa, se il browser
// blocca le finestre: al ritorno si riprende da sessionStorage). Intanto una pagina
// d'attesa dice cosa succede, con «Riapri Google» e «Annulla».
function cgLoad() {
  if (cache.cg !== undefined) return cache.cg;
  cache.cg = null;
  try {
    var s = JSON.parse(sessionStorage.getItem('bp-cg') || 'null');
    if (s && Date.now() - s.at < (s.ttl - 30) * 1000) { cache.cg = s; setTimeout(cgPoll, 500); }
  } catch (e) { /* niente */ }
  return cache.cg;
}

function cgSet(g) {
  cache.cg = g;
  try { if (g) sessionStorage.setItem('bp-cg', JSON.stringify(g)); else sessionStorage.removeItem('bp-cg'); } catch (e) { /* niente */ }
}

function cgPoll() {
  var g = cache.cg;
  if (!g || g.polling) return;
  g.polling = true;
  var step = function () {
    if (cache.cg !== g) return;
    if (Date.now() - g.at > (g.ttl - 30) * 1000) { cgSet(null); C.error = 'Tempo scaduto: riprova «Continua con Google»'; render(); return; }
    cloud('POST', '/google/poll', { poll: g.poll }).then(function (p) {
      if (cache.cg !== g) return;
      if (p.done && g.link) {
        cgSet(null);
        if (p.user) { C.user = p.user; cSave(); }
        toast('Google collegato al tuo account');
        location.replace('#/settings/account');
        render();
        return;
      }
      if (p.done && p.token) {
        cgSet(null);
        cEntered(p, true);
        cache.cLogin = null;
        location.replace('#/home');
        render();
        return;
      }
      if (p.seen !== g.seen || (p.note || '') !== (g.note || '')) {
        g.seen = p.seen; g.note = p.note || '';
        cgStatus(g);
      }
      setTimeout(step, 2000);
    }, function (e) {
      if (cache.cg !== g) return;
      if (!e.status) { setTimeout(step, 4000); return; }   // rete: si riprova
      cgSet(null);
      C.error = e.message;
      render();
    });
  };
  setTimeout(step, 1500);
}

// L'app Android (telefono o TV) apre Google nel browser del dispositivo
function gInBrowser() { return APP && typeof tvApp.openUrl === 'function'; }

function cgStatus(g) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  var kind = g.note ? 'warn' : g.seen ? 'ok' : '';
  el.className = 'gstatus' + (kind ? ' ' + kind : '');
  el.lastChild.textContent = g.note ? 'Non riuscito: ' + g.note
    : g.seen ? 'Scegli il tuo account nella finestra di Google' : gInBrowser() ? 'Google si apre nel browser…' : 'Apro Google…';
}

function cGooglePage(g) {
  setTimeout(function () { cgStatus(g); }, 0);
  return authShell('<h1>' + (g.link ? 'Collega Google' : 'Continua con Google') + '</h1>' +
    '<p class="authsub">Scegli il tuo account nella finestra di Google: ' + (g.link ? 'qui si collega da solo' : 'qui entri da solo') + '</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span></span></div>' +
    '<button class="gbtn f" data-autofocus data-act="cgreopen" data-key="cgreopen">' + GOOGLE_G + '<span>Riapri Google</span></button>' +
    '<button class="authlink f" data-act="cgcancel" data-key="cgcancel">Annulla</button>');
}

// Il nome del dispositivo nell'elenco dell'account: il dispositivo e il browser, in breve
function devLabel() {
  var ua = navigator.userAgent || '';
  var dev = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Dispositivo';
  var br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return dev + (br ? ' · ' + br : '');
}

function cAuthActions() {
  return {
    cgreopen: function () {
      var g = cache.cg;
      if (!g) return;
      if (gInBrowser()) { openOutside(g.url); return; }
      var w = window.open(g.url, '_blank');
      if (!w) location.href = g.url;
    },
    c2fago: async function () {
      var f = cache.c2fa, code = fieldValue('tfacode').trim();
      if (!f) return;
      if (!code) { authErr('Scrivi il codice dell\'app'); return; }
      try {
        var r = await cloud('POST', '/login/2fa', { ticket: f.ticket, code: code, device: devLabel(), kind: 'pwa', remember: rememberChecked() });
        cache.c2fa = null;
        trustSave([f.user].concat(f.names || []), r.trust);
        cEntered(r, f.offer);
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) {
        if (!/sbagliato/i.test(e.message)) { cache.c2fa = null; C.error = e.message; render(); return; }
        authErr(e.message);
        var el = byKey('tfacode');
        if (el) { el.value = ''; el.focus(); }
      }
    },
    c2facancel: function () { cache.c2fa = null; C.error = ''; render(); },
    cgcancel: function () {
      cgSet(null);
      render();
    }
  };
}

// ---- Sicurezza dell'accesso (Impostazioni → Account): verifica in due passaggi
//
// Ogni modifica passa da «Conferma che sei tu» (password o codice dell'app) se la
// sessione non l'ha fatto da poco: lo decide il servizio (risposta {reauth}). Ogni
// cambio arriva anche via email.

// QR (ISO 18004) per l'app di autenticazione: byte, correzione M, versioni 1-10.
// Le righe di 0 e 1 (senza bordo), come il campo "qr" del server.
function qrRows(text, forceVersion, forceMask) {
  var data = Array.prototype.slice.call(new TextEncoder().encode(text));
  // [data codewords per blocco...] e codewords di correzione per blocco, livello M
  var BLOCKS = [null, [[16], 10], [[28], 16], [[44], 26], [[32, 32], 18], [[43, 43], 24], [[27, 27, 27, 27], 16],
    [[31, 31, 31, 31], 18], [[38, 38, 39, 39], 22], [[36, 36, 36, 37, 37], 22], [[43, 43, 43, 43, 44], 26]];
  var ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var ver = 0;
  for (var v = 1; v <= 10; v++) {
    var cap = BLOCKS[v][0].reduce(function (a, b) { return a + b; }, 0);
    if (4 + (v < 10 ? 8 : 16) + data.length * 8 <= cap * 8) { ver = v; break; }
  }
  if (forceVersion) ver = forceVersion;
  if (!ver) return [];
  var blocks = BLOCKS[ver][0], ecLen = BLOCKS[ver][1];
  var capBytes = blocks.reduce(function (a, b) { return a + b; }, 0);
  // Bit dei dati: modo byte, lunghezza, dati, terminatore, riempitivo
  var bits = [];
  var put = function (val, n) { for (var i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4);
  put(data.length, ver < 10 ? 8 : 16);
  data.forEach(function (b) { put(b, 8); });
  put(0, Math.min(4, capBytes * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  var words = [];
  for (var i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (var pad = 0; words.length < capBytes; pad++) words.push(pad % 2 ? 0x11 : 0xEC);
  // Reed-Solomon su GF(256) (polinomio 0x11D)
  var EXP = [], LOG = [];
  for (var e = 0, x = 1; e < 255; e++) { EXP[e] = x; LOG[x] = e; x <<= 1; if (x & 256) x ^= 0x11D; }
  var mul = function (a, b) { return a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0; };
  var gen = [1];
  for (var d = 0; d < ecLen; d++) {
    var next = new Array(gen.length + 1).fill(0);
    for (var j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[d]); }
    gen = next;
  }
  var dataBlocks = [], ecBlocks = [], off = 0;
  blocks.forEach(function (n) {
    var blk = words.slice(off, off + n);
    off += n;
    var rem = new Array(ecLen).fill(0);
    blk.forEach(function (w) {
      var f = w ^ rem[0];
      rem.shift(); rem.push(0);
      for (var k = 0; k < ecLen; k++) rem[k] ^= mul(gen[k + 1], f);
    });
    dataBlocks.push(blk);
    ecBlocks.push(rem);
  });
  // Intreccio dei blocchi
  var all = [], maxLen = Math.max.apply(null, blocks);
  for (var c = 0; c < maxLen; c++) dataBlocks.forEach(function (b) { if (c < b.length) all.push(b[c]); });
  for (c = 0; c < ecLen; c++) ecBlocks.forEach(function (b) { all.push(b[c]); });

  var size = ver * 4 + 17;
  var m = [], fixed = [];
  for (var r = 0; r < size; r++) { m.push(new Array(size).fill(0)); fixed.push(new Array(size).fill(false)); }
  var set = function (r, c, on) { m[r][c] = on ? 1 : 0; fixed[r][c] = true; };
  // Riconoscimento (tre angoli) con il margine chiaro
  [[0, 0], [0, size - 7], [size - 7, 0]].forEach(function (p) {
    for (var dr = -1; dr <= 7; dr++) for (var dc = -1; dc <= 7; dc++) {
      var rr = p[0] + dr, cc = p[1] + dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      var on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      set(rr, cc, on);
    }
  });
  // Allineamento
  var al = ALIGN[ver];
  al.forEach(function (ar) {
    al.forEach(function (ac) {
      if (fixed[ar][ac]) return;
      for (var dr = -2; dr <= 2; dr++) for (var dc = -2; dc <= 2; dc++) {
        set(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    });
  });
  // Righe di temporizzazione
  for (i = 8; i < size - 8; i++) { if (!fixed[6][i]) set(6, i, i % 2 === 0); if (!fixed[i][6]) set(i, 6, i % 2 === 0); }
  // Spazi per formato e versione (si riempiono dopo), poi il modulo scuro
  for (i = 0; i < 9; i++) { if (!fixed[8][i]) set(8, i, false); if (!fixed[i][8]) set(i, 8, false); }
  for (i = 0; i < 8; i++) { set(8, size - 1 - i, false); set(size - 1 - i, 8, false); }
  set(size - 8, 8, true);
  if (ver >= 7) for (i = 0; i < 6; i++) for (j = 0; j < 3; j++) { set(i, size - 11 + j, false); set(size - 11 + j, i, false); }
  // Dati a zig-zag
  var bitAt = 0, total = all.length * 8;
  for (var col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (var cnt = 0; cnt < size; cnt++) {
      var row = ((col + 1) & 2) ? cnt : size - 1 - cnt;
      for (var t = 0; t < 2; t++) {
        var cc2 = col - t;
        if (fixed[row][cc2]) continue;
        m[row][cc2] = bitAt < total ? (all[bitAt >> 3] >>> (7 - (bitAt & 7))) & 1 : 0;
        bitAt++;
      }
    }
  }
  var MASKS = [function (r, c) { return (r + c) % 2 === 0; }, function (r) { return r % 2 === 0; }, function (r, c) { return c % 3 === 0; },
    function (r, c) { return (r + c) % 3 === 0; }, function (r, c) { return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; },
    function (r, c) { return (r * c) % 2 + (r * c) % 3 === 0; }, function (r, c) { return ((r * c) % 2 + (r * c) % 3) % 2 === 0; },
    function (r, c) { return ((r + c) % 2 + (r * c) % 3) % 2 === 0; }];
  // Codice BCH: il valore seguito dal resto della divisione per poly (grado deg)
  var bch = function (val, poly, deg) {
    var r = val << deg;
    for (var i2 = 31 - Math.clz32(r); i2 >= deg; i2--) if ((r >>> i2) & 1) r ^= poly << (i2 - deg);
    return (val << deg) | r;
  };
  var withMask = function (mask) {
    var g = m.map(function (rr, r) { return rr.map(function (val, c) { return !fixed[r][c] && MASKS[mask](r, c) ? val ^ 1 : val; }); });
    var fmt = bch((0 << 3) | mask, 0x537, 10) ^ 0x5412;      // livello M = 00
    for (var k = 0; k < 15; k++) {
      var on = (fmt >>> k) & 1;
      // Prima copia, attorno all'angolo in alto a sinistra
      if (k <= 5) g[k][8] = on; else if (k === 6) g[7][8] = on; else if (k === 7) g[8][8] = on;
      else if (k === 8) g[8][7] = on; else g[8][14 - k] = on;
      // Seconda copia: in alto a destra (0-7) e in basso a sinistra (8-14)
      if (k < 8) g[8][size - 1 - k] = on; else g[size - 15 + k][8] = on;
    }
    if (ver >= 7) {
      var vi = bch(ver, 0x1F25, 12);
      for (k = 0; k < 18; k++) {
        var b = (vi >>> k) & 1, a = Math.floor(k / 3), bb = size - 11 + (k % 3);
        g[a][bb] = b; g[bb][a] = b;
      }
    }
    return g;
  };
  // Penalita' (per scegliere la maschera migliore)
  var penalty = function (g) {
    var p = 0, n = g.length, dark = 0;
    var lines = function (get) {
      for (var a = 0; a < n; a++) {
        var run = 1, line = [];
        for (var b = 0; b < n; b++) line.push(get(a, b));
        for (b = 1; b <= n; b++) {
          if (b < n && line[b] === line[b - 1]) run++;
          else { if (run >= 5) p += run - 2; run = 1; }
        }
        var s = '0000' + line.join('') + '0000';
        for (var idx = s.indexOf('1011101'); idx >= 0; idx = s.indexOf('1011101', idx + 1)) {
          if (s.substr(idx - 4, 4) === '0000' || s.substr(idx + 7, 4) === '0000') p += 40;
        }
      }
    };
    lines(function (a, b) { return g[a][b]; });
    lines(function (a, b) { return g[b][a]; });
    for (var r = 0; r < n - 1; r++) for (var c = 0; c < n - 1; c++) {
      var v = g[r][c];
      if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) p += 3;
    }
    g.forEach(function (rr) { rr.forEach(function (v) { dark += v; }); });
    p += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
    return p;
  };
  var best = null, bestP = Infinity;
  for (var mk = 0; mk < 8; mk++) {
    if (forceMask !== undefined && mk !== forceMask) continue;
    var g = withMask(mk), pp = penalty(g);
    if (pp < bestP) { bestP = pp; best = g; }
  }
  return best.map(function (rr) { return rr.join(''); });
}

function qrSvgRows(rows) {
  if (!rows || !rows.length) return '';
  var n = rows.length + 4, d = '';
  rows.forEach(function (row, y) {
    for (var x = 0; x < row.length; x++) if (row.charAt(x) === '1') d += 'M' + (x + 2) + ' ' + (y + 2) + 'h1v1h-1z';
  });
  return '<svg viewBox="0 0 ' + n + ' ' + n + '" shape-rendering="crispEdges" aria-hidden="true"><rect width="' + n + '" height="' + n +
    '" fill="#effaf4"/><path d="' + d + '" fill="#06100b"/></svg>';
}

// Lo stato del pannello: dati dal servizio e il passo in corso
// Dove sta la 2FA: il servizio account. Dalla PWA centrale ci si parla
// direttamente; dal server di casa (anche nell'app) si passa da /api/auth/sec.
function secDirect() { return !!(CENTRAL && C.token); }

function secApi(method, path, body) {
  if (secDirect()) return cloud(method, path, body);
  return method === 'GET' ? api('/auth/sec' + path) : send(method, '/auth/sec' + path, body);
}

function secState() {
  if (!cache.sec) cache.sec = { mode: '', err: '' };
  return cache.sec;
}

async function secLoad() {
  var st = secState();
  try {
    var r = await Promise.all([secApi('GET', '/sec'), secApi('GET', '/2fa')]);
    st.mail = !!r[0].mail;
    st.password = r[0].password !== false;
    st.tfa = r[1];
    st.loadErr = '';
  } catch (e) { st.loadErr = e.message; }
  secDraw();
}

function secDraw() {
  var box = document.getElementById('secbox');
  if (!box) return;
  box.innerHTML = secHtml();
  enhancePasswords(box);
  var f = box.querySelector('[data-autofocus]');
  if (f && secState().mode) f.focus();
}

// Il riquadro, per una pagina: nella PWA centrale si riempie da solo
function secBox() {
  if (!secDirect() && !(auth && auth.user && auth.user.linked && auth.cloud)) return '';
  setTimeout(secLoad, 0);
  return '<div id="secbox" class="secbox">' + secWait() + '</div>';
}

function secWait() { return '<div class="secsec"><h2>Verifica in due passaggi</h2><p>Un attimo…</p></div>'; }

function secHtml() {
  var st = secState();
  var err = st.err ? '<p class="secerr" role="alert">' + esc(st.err) + '</p>' : '';
  if (st.loadErr) return '<div class="secsec"><h2>Sicurezza dell\'accesso</h2><p class="secerr">' + esc(st.loadErr) + '</p></div>';
  if (!st.tfa) return secWait();
  var cancel = '<button class="btn f" data-act="seccancel" data-key="seccancel">Annulla</button>';
  var code = function (id, act) {
    return '<input class="field f num" id="' + id + '" data-key="' + id + '" data-autofocus inputmode="numeric" autocomplete="one-time-code" ' +
      'maxlength="11" data-enter="' + act + '" placeholder="Codice">';
  };

  if (st.mode === 'verify') {
    var tfaOn = st.tfa && st.tfa.on;
    return '<div class="secsec"><h2>Conferma che sei tu</h2><p>Per cambiare la verifica in due passaggi, prima conferma che sei tu.</p>' + err +
      (st.password ? '<input class="field f" id="secpw" data-key="secpw" data-autofocus type="password" autocomplete="current-password" ' +
        'data-enter="secverify" placeholder="La tua password">' : '') +
      (tfaOn ? '<p><small>Oppure il codice dell\'app di autenticazione:</small></p>' + code('seccode', 'secverify').replace(' data-autofocus', st.password ? '' : ' data-autofocus') : '') +
      '<div class="actions">' + (st.password || tfaOn ? '<button class="btn primary f" data-act="secverify" data-key="secverify">Conferma</button>' : '') +
      cancel + '</div>' +
      (!st.password && !tfaOn ? '<p><small>Il tuo account entra con Google: esci e rientra con Google, poi hai 10 minuti per le modifiche.</small></p>' : '') +
      '</div>';
  }
  if (st.mode === 'setup' && st.setup) {
    var key = st.setup.secret.replace(/(.{4})/g, '$1 ').trim();
    return '<div class="secsec"><h2>Attiva la verifica in due passaggi</h2>' +
      '<p>1. Apri un\'app di autenticazione (Google Authenticator, Microsoft Authenticator, 1Password…) e aggiungi BunkerPlex:</p>' +
      '<div class="secqr"><div class="qrtile" role="img" aria-label="Codice QR per l\'app di autenticazione">' + qrSvgRows(qrRows(st.setup.uri)) + '</div>' +
      '<div><p><small>Inquadra il QR, oppure scrivi questa chiave:</small></p><p class="seckey">' + esc(key) + '</p>' +
      (PHONE_APP || /Android|iPhone|iPad/.test(navigator.userAgent) ? '<p><a class="btn f" href="' + esc(st.setup.uri) + '" data-key="secotp">Apri nell\'app di autenticazione</a></p>' : '') +
      '</div></div>' +
      '<p>2. Scrivi il codice a 6 cifre che mostra l\'app:</p>' + err + code('secnew', 'tfaenable') +
      '<div class="actions"><button class="btn primary f" data-act="tfaenable" data-key="tfaenable">Attiva</button>' + cancel + '</div></div>';
  }
  if (st.mode === 'codes' && st.codes) {
    return '<div class="secsec"><h2>Codici di recupero</h2>' +
      '<p>Servono se perdi il telefono: ognuno vale <b>una volta sola</b>. Salvali adesso in un posto sicuro (non li vedrai più).</p>' +
      '<div class="reccodes">' + st.codes.map(function (c) { return '<span>' + esc(c) + '</span>'; }).join('') + '</div>' +
      '<div class="actions"><button class="btn f" data-act="seccopy" data-key="seccopy">Copia</button>' +
      '<button class="btn f" data-act="secsave" data-key="secsave">Scarica</button>' +
      '<button class="btn primary f" data-autofocus data-act="secdone" data-key="secdone">Li ho salvati</button></div></div>';
  }
  if (st.mode === 'tfaoff' || st.mode === 'tfanew') {
    return '<div class="secsec"><h2>' + (st.mode === 'tfaoff' ? 'Disattiva la verifica in due passaggi' : 'Nuovi codici di recupero') + '</h2>' +
      '<p>Scrivi il codice dell\'app di autenticazione (o uno di recupero).' + (st.mode === 'tfanew' ? ' I codici di prima non varranno più.' : '') + '</p>' +
      err + code('secoff', st.mode === 'tfaoff' ? 'tfadisable' : 'tfarecovery') +
      '<div class="actions"><button class="btn ' + (st.mode === 'tfaoff' ? 'danger' : 'primary') + ' f" data-act="' + (st.mode === 'tfaoff' ? 'tfadisable' : 'tfarecovery') +
      '" data-key="secoffgo">' + (st.mode === 'tfaoff' ? 'Disattiva' : 'Crea i codici') + '</button>' + cancel + '</div></div>';
  }
  // Il riepilogo
  var t = st.tfa;
  return '<div class="secsec"><h2>Verifica in due passaggi</h2>' +
    (t.on ? '<p>' + dot(true) + ' Attiva: dopo la password serve il codice dell\'app di autenticazione. Codici di recupero rimasti: <b>' + t.recovery_left + '</b>' +
        (t.trusted ? '. Dispositivi ricordati: <b>' + t.trusted + '</b>' : '') + '.</p>' +
        '<div class="actions"><button class="btn f" data-act="tfanewask" data-key="tfanewask">Nuovi codici di recupero</button>' +
        (t.trusted ? '<button class="btn f" data-act="tfaforget" data-key="tfaforget">Dimentica i dispositivi ricordati</button>' : '') +
        '<button class="btn danger f" data-act="tfaoffask" data-key="tfaoffask">Disattiva</button></div>'
      : st.password ? '<p>Dopo la password serve anche un codice a 6 cifre da un\'app sul telefono. ' +
        'Chi scopre la tua password non entra lo stesso.</p><div class="actions"><button class="btn primary f" data-act="tfaon" data-key="tfaon">Attiva</button></div>'
      : '<p>Il tuo account entra con Google, che ha già la sua verifica: qui non serve.</p>') +
    (st.mail ? '<p><small>Ogni modifica ti arriva anche via email.</small></p>' : '') + '</div>';
}

// Un'operazione che puo' chiedere «Conferma che sei tu»: dopo la conferma riparte da sola
async function secRun(fn) {
  var st = secState();
  st.err = '';
  try {
    await fn();
  } catch (e) {
    if (e && e.data && e.data.reauth) { st.pending = fn; st.mode = 'verify'; st.err = ''; secDraw(); return; }
    st.err = (e && e.message) || 'Non riuscito';
    secDraw();
  }
}

async function secAfterVerify() {
  var st = secState(), fn = st.pending;
  st.pending = null;
  st.mode = '';
  if (fn) await secRun(fn); else { await secLoad(); }
}

function secActions() {
  return {
    seccancel: function () { var st = secState(); st.mode = ''; st.err = ''; st.pending = null; secDraw(); },
    secverify: function () {
      var st = secState(), pw = fieldValue('secpw'), code = fieldValue('seccode').trim();
      if (!pw && !code) { st.err = 'Scrivi la password' + (st.tfa && st.tfa.on ? ' o il codice' : ''); secDraw(); return; }
      return (async function () {
        try {
          if (pw) await secApi('POST', '/reauth', secDirect() ? { verifier: await cVerifier(C.user.username, pw) } : { password: pw });
          else await secApi('POST', '/reauth', { code: code });
          await secAfterVerify();
        } catch (e) { st.err = e.message; secDraw(); }
      })();
    },
    tfaon: function () {
      var st = secState();
      return secRun(async function () {
        st.setup = await secApi('POST', '/2fa/setup', {});
        st.mode = 'setup'; secDraw();
      });
    },
    tfaenable: function () {
      var st = secState(), code = fieldValue('secnew');
      return secRun(async function () {
        var r = await secApi('POST', '/2fa/enable', { code: code });
        st.setup = null; st.codes = r.recovery; st.mode = 'codes';
        if (secDirect() && C.user) { C.user.totp = true; cSave(); }
        secDraw();
      });
    },
    tfaoffask: function () { var st = secState(); st.mode = 'tfaoff'; st.err = ''; secDraw(); },
    tfanewask: function () { var st = secState(); st.mode = 'tfanew'; st.err = ''; secDraw(); },
    tfadisable: function () {
      var st = secState(), code = fieldValue('secoff');
      return secRun(async function () {
        await secApi('POST', '/2fa/disable', { code: code });
        toast('Verifica in due passaggi disattivata');
        if (secDirect() && C.user) { C.user.totp = false; cSave(); }
        st.mode = ''; await secLoad();
      });
    },
    tfarecovery: function () {
      var st = secState(), code = fieldValue('secoff');
      return secRun(async function () {
        var r = await secApi('POST', '/2fa/recovery', { code: code });
        st.codes = r.recovery; st.mode = 'codes'; secDraw();
      });
    },
    tfaforget: function () {
      return secRun(async function () {
        await secApi('DELETE', '/2fa/trust');
        toast('Da tutti i dispositivi servirà di nuovo il codice');
        await secLoad();
      });
    },
    seccopy: function () {
      var st = secState(), text = (st.codes || []).join('\n');
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast('Codici copiati'); }, function () { toast('Copia non riuscita: scrivili a mano'); });
    },
    secsave: function () {
      var st = secState();
      var blob = new Blob(['Codici di recupero BunkerPlex (' + (C.user ? C.user.username : '') + ')\nOgnuno vale una volta sola.\n\n' + (st.codes || []).join('\n') + '\n'], { type: 'text/plain' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'bunkerplex-codici-di-recupero.txt';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    },
    bioset: function (arg) {
      try { tvApp.bioSet(arg === '1' || arg === 1); } catch (e) { toast('Aggiorna l\'app per usare l\'impronta'); }
    },
    secdone: function () { var st = secState(); st.codes = null; st.mode = ''; secLoad(); }
  };
}

// ---- Sblocco con impronta (solo nell'app Android del telefono)
//
// Lo fa l'app, non il servizio: l'accesso resta quello salvato (password o Google) e
// all'apertura il telefono chiede impronta, volto o PIN. tvApp.bioState(): on, off o
// none (il telefono non ha blocco schermo). Accenderlo chiede subito lo sblocco: la
// risposta arriva in window.fpBio(stato).
function bioPanel() {
  if (!PHONE_APP || typeof tvApp.bioState !== 'function') return '';
  var st = tvCall('bioState');
  return '<h2 style="margin-top:1.2rem">Sblocco dell\'app</h2>' +
    (st === 'none' ? '<p class="kvnote">Per usare impronta o volto, prima imposta un blocco schermo (impronta, volto o PIN) nelle impostazioni del telefono.</p>'
      : swRow('Sblocca con impronta o volto', st === 'on', 'data-act="bioset" data-arg="' + (st === 'on' ? 0 : 1) + '" data-key="bioset"',
        'All\'apertura di BunkerPlex il telefono chiede impronta, volto o PIN. Vale solo su questo telefono.'));
}

window.fpBio = function (st) {
  if (st === 'on') toast('Fatto: all\'apertura il telefono chiede impronta o volto');
  if (/^#\/settings\/account/.test(location.hash)) render();
};

// La pagina a se' (#/sicurezza, anche prima di scegliere un server)
function secPage() {
  cache.sec = null;
  return authShell('<div class="authico">' + LOCK_ICON + '</div><h1>Sicurezza dell\'accesso</h1>' +
    '<p class="authsub">Verifica in due passaggi del tuo account <b>' + esc(C.user ? C.user.username : '') + '</b></p>' +
    '<div class="secpage panel">' + secBox() + '</div>' +
    '<a class="authlink f" href="#/home" data-key="secback">Indietro</a>', true);
}

function cActions() {
  return {
    csrvoff: function (idx) { cOffSheet(idx); },
    cforget: function (sid) {
      var s = (C.list || []).filter(function (x) { return x.sid === sid && x.role === 'owner'; })[0];
      confirmBox('Togliere «' + (s ? s.name || 'PC' : 'il server') + '» dall\'elenco dei tuoi server? Se lo riaccendi andrà ricollegato con il codice.',
        'Sì, togli dall\'elenco', async function () {
          try {
            await cloud('POST', '/servers/' + sid + '/forget', {});
            if (C.sid === sid) { C.sid = ''; cSave(); }
            C.list = null;
            toast('Server tolto dall\'elenco');
            render();
          } catch (e) { toast(e.message); }
        });
    },
    ctvgo: function () {
      var code = cTvClean(fieldValue('ctvcode'));
      if (code.length !== 8) { toast('Il codice della TV ha 8 caratteri'); return; }
      cTvSet(code);
      render();
    },
    ctvok: async function (code) {
      try {
        var r = await cloud('POST', '/tv/' + code, {});
        cache.cTvDone = r.device;
        lastHtml = '';
        render();
      } catch (e) { toast(e.message); }
    },
    // Un altro account: si esce da questo (qui) e il codice resta per dopo l'accesso
    ctvother: function () { cLogout(); },
    cclgo: function () {
      var code = cTvClean(fieldValue('cclcode'));
      if (code.length !== 8) { toast('Il codice ha 8 caratteri'); return; }
      cClaimSet(code);
      cache.cClaim = null;
      location.replace('#/home');
      render();
    },
    cclpick: function (sid) {
      var st = cache.cClaim;
      if (!st) return;
      st.name = claimPickName(st.r.same_machine || [], st.replace, sid, fieldValue('cclname'), st.r.name);
      st.replace = sid;
      lastHtml = '';
      render();
    },
    cclok: async function () {
      var st = cache.cClaim, pending = cClaimPending();
      if (!st || !pending) return;
      var name = fieldValue('cclname').trim();
      if (!name) { toast('Dai un nome al server'); return; }
      var pc = String(pending).split('/')[1] || '';
      var b = { name: name };
      if (st.replace) b.replace = st.replace;
      if (pc) b.pc = pc;
      try {
        var r = await cloud('POST', '/claim/' + st.code, b);
        st.done = r.name || name;
        C.list = null;
        lastHtml = '';
        render();
      } catch (e) { toast(e.message); }
    },
    cclclose: function () {
      cClaimSet(null);
      cache.cClaim = null;
      C.list = null;
      lastHtml = '';
      location.replace('#/home');
      render();
    },
    caddshare: function () {
      navigator.share({ title: 'BunkerPlex per il PC', url: location.origin + '/scarica' }).catch(function () { /* annullato */ });
    },
    ctvclose: function () {
      cTvSet(null);
      cache.cTvDone = null;
      lastHtml = '';
      location.replace('#/home');
      render();
    },
    cedit: function () { cache.cEdit = !cache.cEdit; lastHtml = ''; render(); },
    clook: function (sid) { cLookSheet(sid); },
    // Dalle impostazioni del server in cui sei: l'elenco serve per il suo aspetto attuale
    cmylook: async function () {
      try { await cServers(); cLookSheet(C.sid); } catch (e) { toast(e.message); }
    },
    clookset: async function (arg) {
      var p = String(arg).split(':');
      var patch = { icon: p[1] || '' };
      if (p[2] === 'noimg' || !p[1]) patch.image = '';
      if (p[1]) patch.image = '';      // un'icona scelta prende il posto dell'immagine
      try { await cLookSave(p[0], patch); } catch (e) { toast(e.message); }
    },
    clookimg: async function (sid) {
      try {
        var data = await cPickImage();
        toast('Salvo l\'immagine…');
        await cLookSave(sid, { image: data });
        toast('Immagine salvata');
      } catch (e) {
        if (e.message !== 'Nessuna immagine') toast(e.message);
        else if (modal.hidden) cLookSheet(sid);   // ritaglio annullato: si torna all'aspetto
      }
    },
    // Primo passo: l'email. Un nome utente (senza @) va dritto alla password.
    cnext: async function () {
      var name = fieldValue('lname').trim();
      if (!name) { authErr('Scrivi l\'email'); return; }
      C.error = '';
      try {
        if (name.indexOf('@') < 0) {
          cache.cLogin = { email: name, username: name, activate: false };
        } else {
          var r = await cloud('POST', '/lookup', { email: name });
          cache.cLogin = { email: name, username: r.username, activate: r.activate, needs_name: r.needs_name, token: '' };
        }
        render();
      } catch (e) { authErr(e.message); }
    },
    cback: function () {
      cache.cLogin = null;
      C.error = '';
      render();
    },
    // «Mandami un link»: per entrare, o per attivare l'account
    cmagic: async function () {
      var L = cache.cLogin;
      if (!L) return;
      try {
        await cloud('POST', '/magic/start', { email: L.email });
        L.sent = true;
        C.error = '';
        render();
      } catch (e) { toast(e.message); }
    },
    cmanual: function () {
      if (cache.cLogin) cache.cLogin.manual = true;
      render();
    },
    cnamesave: async function () {
      var name = fieldValue('cname').trim();
      if (!name) { toast('Scegli il tuo nome utente'); return; }
      try {
        var r = await cloud('POST', '/name', { username: name });
        C.user = r.user || C.user;
        C.user.must_change = false;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    clogin: async function () {
      var L = cache.cLogin, pass = fieldValue('lpass');
      if (!L) return;
      if (!pass) { authErr('Scrivi la password'); return; }
      try {
        cEntered(await cloud('POST', '/login', { username: L.username, verifier: await cVerifier(L.username, pass), device: devName(), kind: 'pwa',
          trust: trustFor(L.username) }));
        if (cache.c2fa) cache.c2fa.names = [L.username, L.email];
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) {
        authErr(e.message);
        var pw = byKey('lpass');
        if (pw) { pw.value = ''; pw.focus(); }
      }
    },
    // Attivazione: con il gettone del link basta nome e password; senza, prima la
    // password provvisoria (entra) e poi quella nuova, come prima
    cactivate: async function () {
      var L = cache.cLogin;
      if (!L) return;
      var name = L.needs_name ? fieldValue('cname').trim() : L.username;
      var p1 = fieldValue('cnew'), p2 = fieldValue('cnew2');
      if (L.needs_name && !name) { toast('Scegli il tuo nome utente'); return; }
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      toast('Attivo l\'account…');
      try {
        if (L.token) {
          var body = { email: L.email, token: L.token, verifier: await cVerifier(name, p1), device: devName(), kind: 'pwa' };
          if (L.needs_name) body.new_username = name;
          cEntered(await cloud('POST', '/activate', body));
        } else {
          var old = fieldValue('cold');
          if (!old) { toast('Scrivi la password provvisoria dell\'email'); return; }
          cEntered(await cloud('POST', '/login', { username: L.username, verifier: await cVerifier(L.username, old), device: devName(), kind: 'pwa' }));
          var pb = { verifier: await cVerifier(L.username, old), new_verifier: await cVerifier(name, p1) };
          if (L.needs_name) pb.new_username = name;
          var r = await cloud('POST', '/password', pb);
          C.user = r.user || C.user;
          C.user.must_change = false;
          cSave();
        }
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) { toast(e.message); }
    },
    // Email e Google dell'account, dalle Impostazioni → Account (sempre col servizio)
    cactivity: async function (arg) {
      try {
        var r = await cloud('PUT', '/me/activity', { on: arg === '1' || arg === 1 });
        C.user = r.user || C.user;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    cemailsave: async function () {
      var email = fieldValue('cemail').trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Email non valida'); return; }
      try {
        var r = await cloud('PUT', '/email', { email: email });
        C.user = r.user || C.user;
        cSave();
        toast(email ? 'Ora puoi entrare anche con ' + email : 'Email tolta');
        render();
      } catch (e) { toast(e.message); }
    },
    cgunlink: function () {
      confirmBox('Scollegare Google dal tuo account? Per entrare servirà di nuovo la password.', 'Sì, scollega', async function () {
        try {
          await cloud('DELETE', '/google');
          C.user.google = '';
          cSave();
          toast('Google scollegato');
          render();
        } catch (e) { toast(e.message); }
      });
    },
    cglink: async function () {
      var app = gInBrowser();
      var win = app ? null : window.open('about:blank', '_blank');
      try {
        var r = await cloud('POST', '/google/start', app ? { link: true, device: devLabel(), kind: 'phone', hint: (C.user && C.user.email) || '' }
          : { link: true, device: devLabel(), kind: 'browser', hint: (C.user && C.user.email) || '',
            back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/settings/account' });
        cgSet({ poll: r.poll, url: r.url, at: Date.now(), ttl: r.ttl || 600, seen: false, note: '', link: true });
        if (app) openOutside(r.url);
        else if (win) win.location.href = r.url;
        else { location.href = r.url; return; }
        render();
        cgPoll();
      } catch (e) {
        if (win) win.close();
        toast(e.message);
      }
    },
    cgoogle: async function () {
      // Nell'app Android Google va aperto nel browser del telefono: dentro l'app non
      // accetta l'accesso (e la finestra nuova la' non esiste: restava lo schermo nero)
      var app = gInBrowser();
      var win = app ? null : window.open('about:blank', '_blank');
      try {
        var L = cache.cLogin, typed = fieldValue('lname').trim();
        var hint = L && L.email.indexOf('@') > 0 ? L.email : typed.indexOf('@') > 0 ? typed : '';
        var r = await cloud('POST', '/google/start', app ? { device: devLabel(), kind: 'phone', hint: hint }
          : { device: devLabel(), kind: 'browser', hint: hint, back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/home' });
        cgSet({ poll: r.poll, url: r.url, at: Date.now(), ttl: r.ttl || 600, seen: false, note: '' });
        C.error = '';
        if (app) openOutside(r.url);
        else if (win) win.location.href = r.url;
        else { location.href = r.url; return; }        // finestre bloccate: Google qui, poi si torna
        render();
        cgPoll();
      } catch (e) {
        if (win) win.close();
        authErr(e.message);
      }
    },
    cresetgo: async function () {
      var email = fieldValue('remail').trim();
      if (!email) { toast('Scrivi l\'email'); return; }
      try { await cloud('POST', '/reset/start', { email: email }); cache.cReset = email; render(); } catch (e) { toast(e.message); }
    },
    cresetdone: async function () {
      var code = fieldValue('rcode').trim(), p1 = fieldValue('rpass'), p2 = fieldValue('rpass2');
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      try {
        var u = await cUsername(cache.cReset);
        cEntered(await cloud('POST', '/reset/finish', { email: cache.cReset, code: code, verifier: await cVerifier(u, p1), device: devName(), kind: 'pwa' }));
        cache.cReset = null;
        cache.cResetCode = '';
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) { toast(e.message); }
    },
    cpwsave: async function () {
      var name = C.user.needs_name ? fieldValue('cname').trim() : C.user.username;
      var p1 = fieldValue('cnew'), p2 = fieldValue('cnew2');
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      try {
        var body = { verifier: await cVerifier(C.user.username, fieldValue('cold')), new_verifier: await cVerifier(name, p1) };
        if (C.user.needs_name) body.new_username = name;
        var r = await cloud('POST', '/password', body);
        C.user = r.user || C.user;
        C.user.must_change = false;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    csrvpage: function (arg) {
      if (!/^http:\/\/[^\/]+\/$/.test(arg || '')) return;
      if (APP) openOutside(arg);
      else window.open(arg, '_blank', 'noopener');
    },
    // Un consiglio che sta su un altro server (tuo o di un amico): lo si apre e si va alla scheda
    recopen: async function (arg) {
      var p = String(arg).split(':');
      var list = await cServers(false).catch(function () { return C.list || []; });
      var s = list.filter(function (x) { return x.sid === p[0] && String(x.owner.id) === p[1]; })[0];
      if (!s) { toast('Questo server non è più tra quelli che puoi aprire'); return; }
      if (s.online === false) { toast((s.name || 'Il server') + ' ora è spento'); return; }
      toast('Mi collego a ' + (s.name || 'PC') + '…');
      cDrop();
      try {
        await cOpen(s);
        C.sid = s.sid; C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; C.error = '';
        cSave();
        var go = '#/home';
        var hit = (await api('/bytmdb?keys=' + encodeURIComponent(p[2])).catch(function () { return {}; }))[p[2]];
        if (hit) go = (hit.kind === 'show' ? '#/show/' : '#/item/') + hit.id;
        else toast('Su questo server il titolo non c\'è più');
        location.replace(go);
        render();
      } catch (e) {
        cDrop();
        C.error = (s.name || 'PC') + ': ' + e.message;
        render();
      }
    },
    cpick: async function (arg) {
      var s = (C.list || [])[Number(arg)];
      if (!s) return;
      if (activityOpen()) closeModal(true);
      toast('Mi collego a ' + (s.name || 'PC') + '…');
      cDrop();
      try {
        await cOpen(s);
        C.sid = s.sid; C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; C.error = '';
        cSave();
        location.replace('#/home');
        render();
      } catch (e) {
        cDrop();
        // Il consiglio sull'indirizzo pubblico solo se il server non si raggiunge
        C.error = (s.name || 'PC') + ': ' + e.message + (!e.net ? ''
          : s.role === 'owner' ? ' (da fuori casa non risponde: guarda sul PC, Impostazioni → App per TV e telefono → Da fuori casa)'
            : ' (da fuori casa il server di ' + s.owner.username + ' non risponde: forse è spento o senza Internet)');
        render();
      }
    },
    crefresh: function () { C.list = null; C.error = ''; render(); },
    srvreleasehere: function () {
      confirmBox('Cedere il server «' + (auth.pc || 'questo server') + '»? Ti mandiamo un\'email: si cede solo dopo che confermi dal link.', 'Sì, manda l\'email', function () {
        post('/server/release').then(function (r) {
          cache.relSent = { sid: 'here', to: r.to || 'la tua email' };
          toast('Email mandata: conferma dal link per cedere il server');
          render();
        }, function (e) { toast(e.message); });
      });
    },
    srvrelease: function () {
      var name = srvLabel();
      confirmBox('Cedere il server «' + name + '»? Ti mandiamo un\'email: si cede solo dopo che confermi dal link.', 'Sì, manda l\'email', function () {
        cloud('POST', '/servers/' + C.sid + '/release').then(function (r) {
          cache.relSent = { sid: C.sid, to: r.to || 'la tua email' };
          toast('Email mandata: conferma dal link per cedere il server');
          render();
        }, function (e) { toast(e.message); });
      });
    },
    // «Collegati in locale»: Chrome chiede il permesso per la rete locale, poi si riprova
    clna: function () {
      cache.lnaAsk = true;
      lnaCache.at = 0;
      toast('Se Chrome lo chiede, tocca «Consenti»');
      cLocalProbe(C.list || []).then(function () { C.list = cSort(C.list || []); render(); });
    },
    // Aperte dall'app senza Internet (setup.html): si torna li'; se no all'accesso
    cappback: function () {
      if (tvCall('closeAppSettings') === true) return;
      location.hash = '#/home';
    }
  };
}

function cLogout() {
  var tok = C.token;
  if (C.base && C.session) {
    fetch(C.base + '/api/auth/logout', { method: 'POST', headers: { 'X-BP-Session': C.session } }).catch(function () {});
  }
  try {
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf('bpSess:') === 0 || k.indexOf('bpTicket:') === 0) localStorage.removeItem(k); });
  } catch (e) { /* niente */ }
  if (tok) cloud('POST', '/logout', {}).catch(function () {});
  cForget();
  location.replace('#/home');
  render();
}

// Gli indirizzi del server nelle risposte (/api/...) diventano completi, con la chiave
function cAbs(x) {
  if (typeof x === 'string') return x.indexOf('/api/') === 0 ? C.base + (C.mkey ? '/k/' + C.mkey : '') + x : x;
  if (Array.isArray(x)) { for (var i = 0; i < x.length; i++) x[i] = cAbs(x[i]); return x; }
  if (x && typeof x === 'object') {
    for (var k in x) if (Object.prototype.hasOwnProperty.call(x, k)) x[k] = cAbs(x[k]);
  }
  return x;
}

function apiUrl(path) { return (CENTRAL ? C.base : '') + '/api' + path; }

function apiOpt(opt) {
  if (!CENTRAL || !C.session) return opt;
  var o = {};
  for (var k in (opt || {})) o[k] = opt[k];
  o.headers = {};
  for (var h in ((opt && opt.headers) || {})) o.headers[h] = opt.headers[h];
  o.headers['X-BP-Session'] = C.session;
  return o;
}

// ---------------------------------------------------------------- utilita'

function api(path, opt) {
  if (opt && opt.method && opt.method !== 'GET') dropCached();   // qualcosa cambia: le copie salvate non valgono piu'
  if (CENTRAL && !C.base) return Promise.reject(new Error('Scegli un server'));
  var t0 = Date.now();
  return (CENTRAL ? cMediaKey(false).catch(function () {}) : Promise.resolve()).then(function () {
    return fetch(apiUrl(path), apiOpt(opt));
  }).then(function (r) {
    if (APP && Date.now() - t0 > 1000 && !/^\/cast\/(app\/poll|attach)/.test(path)) console.warn('[lag] api ' + path.split('?')[0] + ': ' + (Date.now() - t0) + ' ms');
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (r.status === 503 && j.detail && !j.login && !/^\/auth\//.test(path) && !api.reloading) { api.reloading = true; location.reload(); }
      // Accesso scaduto (o password provvisoria da cambiare): si torna alla pagina di accesso
      if ((r.status === 401 || r.status === 403) && j.login && auth && auth.user && !/^\/auth\//.test(path)) {
        if (CENTRAL) { cSessSet(C.sid, null); cDrop(); }    // si riprende la sessione dal servizio account
        auth = null;
        setTimeout(render, 0);
      }
      if (CENTRAL && r.ok) j = cAbs(j);
      if (!r.ok) {
        var err = new Error(j.detail || ('Errore ' + r.status));
        err.data = j;   // es. 'missing': il disco scollegato e dove dovrebbe stare il file
        err.status = r.status;   // es. 412/401/429 del PIN di un profilo
        throw err;
      }
      return j;
    });
  });
}

// Pagine gia' viste (Home, raccolte, schede): si mostrano subito con i dati
// dell'ultima volta e intanto si chiedono quelli nuovi al server; se sono cambiati
// la pagina si ridisegna da sola. Tornare indietro col telecomando e' immediato.
var KEEP = /^\/(home(\?src=\w+)?|mylist|movies|shows|collections|libraries\/\d+\/items|items\/\d+|shows\/\d+|collections\/\d+)$/;
var kept = { map: {}, order: [] };
var keptRedraw = 0;

function dropCached() { kept.map = {}; kept.order = []; }

function keepCopy(path, text) {
  if (!kept.map[path]) {
    kept.order.push(path);
    if (kept.order.length > 40) delete kept.map[kept.order.shift()];
  }
  kept.map[path] = { text: text, at: Date.now() };
}

function cached(path) {
  if (!KEEP.test(path)) return api(path);
  var hit = kept.map[path];
  if (hit && Date.now() - hit.at < 3000) return Promise.resolve(JSON.parse(hit.text));
  var token = renderToken, hash = location.hash;
  var req = api(path).then(function (j) {
    var text = JSON.stringify(j);
    var changed = hit && kept.map[path] === hit && hit.text !== text;
    keepCopy(path, text);
    // Dati nuovi per la pagina che si sta guardando: si ridisegna, ma mai sotto le mani
    // (una finestra aperta, il video, un campo in cui si scrive)
    if (changed && token === renderToken && hash === location.hash && !keptRedraw) {
      keptRedraw = setTimeout(function () {
        keptRedraw = 0;
        var a = document.activeElement;
        if (token === renderToken && hash === location.hash && modal.hidden && !player && !press &&
            !(a && a.tagName === 'INPUT')) render();
      }, 50);
    }
    return j;
  });
  if (!hit) return req;
  req.catch(function () {});
  return Promise.resolve(JSON.parse(hit.text));
}

function send(method, path, body) {
  return api(path, {
    method: method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
}

function post(path, body) { return send('POST', path, body); }

function esc(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function hue(s) {
  var h = 0;
  s = String(s || '');
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

function fmtDur(sec) {
  if (!sec) return '';
  var h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (m === 60) { h++; m = 0; }
  return h ? h + ' h ' + (m ? m + ' min' : '') : Math.max(1, m) + ' min';
}

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
}

function fmtSize(bytes) {
  if (!bytes) return '';
  var gb = bytes / 1073741824;
  return gb >= 1 ? gb.toFixed(1).replace('.', ',') + ' GB' : Math.round(bytes / 1048576) + ' MB';
}

function norm(s) {
  s = String(s || '').toLowerCase();
  return s.normalize ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : s;
}

var toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2800);
}

function parseQuery(h) {
  var o = {}, i = h.indexOf('?');
  if (i < 0) return o;
  h.slice(i + 1).split('&').forEach(function (p) {
    var kv = p.split('=');
    if (kv[0]) o[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || '');
  });
  return o;
}

function buildQuery(o) {
  var s = Object.keys(o).filter(function (k) { return o[k]; }).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]);
  }).join('&');
  return s ? '?' + s : '';
}

// ---------------------------------------------------------------- raccolte

// «di Marco» per un amico, «su Fra Server» per un altro tuo PC
function fromWho(name, mine) {
  return (mine ? 'su ' : 'di ') + esc(name);
}

function libById(id) {
  for (var i = 0; i < libs.length; i++) if (String(libs[i].id) === String(id)) return libs[i];
  // Le raccolte degli amici: si sfogliano come le proprie, ma non si modificano
  for (var a = 0; a < friends.length; a++) {
    var fl = friends[a].libraries;
    for (var b = 0; b < fl.length; b++) {
      if (String(fl[b].id) === String(id)) {
        return { id: fl[b].id, name: fl[b].name, movies: fl[b].movies, shows: fl[b].shows, folders: [],
          friend: friends[a].name, friend_self: !!friends[a].self, offline: friends[a].online === false };
      }
    }
  }
  return null;
}

function initials(name) {
  var words = String(name).trim().split(/\s+/);
  return (words.length > 1 ? words[0].charAt(0) + words[1].charAt(0) : String(name).trim().slice(0, 2)).toUpperCase();
}

function avatar(name) {
  return '<i class="avatar">' + esc(initials(name)) + '</i>';
}

// Ricarica le raccolte e ridisegna la barra laterale (una voce per raccolta)
async function loadLibs(force) {
  if (!force && libsLoadedAt && Date.now() - libsLoadedAt < 15000) return;
  // Gli amici non devono mai fermare il menu: se la richiesta fallisce si va avanti senza
  var res = await Promise.all([api('/libraries'), api('/friends').catch(function () { return {}; })]);
  libs = res[0];
  friends = res[1].friends || [];
  friendQuality = res[1].quality || '720';
  libsLoadedAt = Date.now();
  // Il server scelto all'apertura: solo le sue raccolte nel menu
  var src = serverSrc(), only = /^f\d+$/.test(src) ? +src.slice(1) : 0;
  var shownLibs = only ? [] : libs, shownFriends = src === 'here' ? [] : only ? friends.filter(function (fr) { return fr.n === only; }) : friends;
  // Il server scelto non sta tra le raccolte: ha il suo pulsante in alto, accanto agli amici
  // Una raccolta che sta tutta su un altro tuo PC acceso compare sotto quel PC
  var html = shownLibs.filter(function (l) { return !l.remote; }).map(function (l) {
    return '<a class="f railitem" href="#/lib/' + l.id + '" data-key="nav-lib-' + l.id + '">' +
      avatar(l.name) + '<span>' + esc(l.name) + '</span></a>';
  }).join('') + shownFriends.map(function (fr) {
    if (!fr.libraries.length) return '';
    var off = fr.online === false;
    return '<div class="raillabel"><span>' + (fr.self ? 'Tuo PC · ' : '') + esc(fr.name) + (off ? ' · non raggiungibile' : '') + '</span></div>' +
      fr.libraries.map(function (l) {
        return '<a class="f railitem friend' + (off ? ' off' : '') + '" href="#/lib/' + l.id + '" data-key="nav-lib-' + l.id + '">' +
          avatar(l.name) + '<span>' + esc(l.name) + '</span></a>';
      }).join('');
  }).join('');
  if (html !== railSignature) {
    railSignature = html;
    document.getElementById('navlibs').innerHTML = html;
  }
  // Server e amici in alto a destra: si mostrano appena arrivano gli amici, senza
  // aspettare il giro delle notifiche (che parte dopo e prima arrivava fino a 20 s dopo)
  renderActivity();
}

function markRail(h) {
  var active = '';
  if (h === '#/home' || h === '#/search' || h === '#/stasera' || h === '#/mylist' || h === '#/stats' || h === '#/richieste' || h === '#/utenti') active = h;
  else if (h.indexOf('#/lista/') === 0) active = '#/mylist';
  else if (h.indexOf('#/utente/') === 0) active = '#/utenti';
  else if (h.indexOf('#/saga') === 0) active = '#/sagas';
  else if (h.indexOf('#/lib/') === 0) active = '#/lib/' + h.slice(6).split('?')[0];
  else if ((h.indexOf('#/item/') === 0 || h.indexOf('#/show/') === 0) && cache.navLib) active = '#/lib/' + cache.navLib;
  else if (h.indexOf('#/newlib') === 0) active = '#/newlib';
  else if (h === '#/settings/account' || h === '#/password') active = '#/settings/account';
  else if (/^#\/(settings|browse|rename|match|accounts)/.test(h)) active = '#/settings';
  var links = rail.querySelectorAll('.railitem');
  for (var i = 0; i < links.length; i++) links[i].classList.toggle('on', links[i].getAttribute('href') === active);
}

// ---------------------------------------------------------------- schede

function progressBar(x) {
  if (x.watched || !x.position || !x.duration) return '';
  var pct = Math.max(3, Math.min(100, x.position / x.duration * 100));
  return '<div class="bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>';
}

function stars(x, short) {
  if (!x.rating) return '';
  var n = x.rating.toFixed(1).replace('.', ',');
  return short ? 'voto ' + n : '<span class="star">' + n + ' su 10</span>';
}

// Etichetta IMDb col voto, se c'e' (solo se la scheda ne ha l'id). Non e' un link:
// toccarla non deve far uscire dall'app.
function imdbLink(x) {
  if (!/^tt\d+$/.test(x.imdb || '')) return '';
  var v = x.imdb_rating ? ' ' + x.imdb_rating.toFixed(1).replace('.', ',') : '';
  return '<span class="tag">IMDb' + v + '</span>';
}

// FRC Meter (0-100): un tachimetro a mezzaluna che si riempie, con la lancetta,
// e la percentuale. Tenendoci sopra il dito/mouse si vedono i voti
// dei singoli criteri.
var FRC_NAMES = {amore: 'Amore', poca_azione: 'Poca azione', donne: 'Donne protagoniste', musical: 'Musical',
  niente_erotismo: 'Niente erotismo', niente_bromance: 'Niente bromance', niente_violenza: 'Niente violenza',
  valori: 'Valori (ambiente, diritti)', non_capolavoro: 'Lontano dal capolavoro'};
function frcMeter(x) {
  var f = x.frc;
  if (!f || typeof f.value !== 'number') return '';
  var v = Math.max(0, Math.min(100, Math.round(f.value)));
  var tip = Object.keys(FRC_NAMES).filter(function (k) { return f.parts && f.parts[k] != null; })
    .map(function (k) { return FRC_NAMES[k] + ' ' + String(f.parts[k]).replace('.', ',') + '/10'; }).join(' · ');
  var arc = 'M6 46 A40 40 0 0 1 86 46';
  return '<div class="frcm" style="--v:' + v + ';--a:' + (v * 1.8 - 90) + 'deg" title="FRC Meter ' + v + '%' +
      (tip ? ': ' + esc(tip) : '') + '">' +
    '<svg viewBox="0 0 92 52" aria-hidden="true">' +
      '<defs><linearGradient id="frcg" x1="0" x2="1"><stop offset="0" stop-color="#5b7fa6"/>' +
        '<stop offset=".55" stop-color="#b267c9"/><stop offset="1" stop-color="#ff4f9a"/></linearGradient></defs>' +
      '<path class="trk" d="' + arc + '" pathLength="100"/>' +
      '<path class="val" d="' + arc + '" pathLength="100" stroke-dasharray="' + v + ' 100"/>' +
      '<g class="ndl"><line x1="46" y1="46" x2="46" y2="14"/></g><circle cx="46" cy="46" r="4"/>' +
    '</svg>' +
    '<div class="frcm-t"><small>FRC Meter</small><b>' + v + '%</b></div>' +
  '</div>';
}

// Badge della qualita' (4K, 1080p, 720p) in alto a sinistra sulla copertina
function qBadge(x) { return x.quality && x.quality !== 'SD' ? '<span class="q">' + x.quality + '</span>' : ''; }

function seenBadge() { return '<span class="badge seen">' + IC.check + '</span>'; }

function posterCard(x, prefix, allQ) {
  cardData[prefix + '-' + x.kind + x.id] = x;
  var isShow = x.kind === 'show';
  var href = isShow ? '#/show/' + x.id : '#/item/' + x.id;
  var img = small(x.poster, 342) || x.thumb;
  var badge = x.nobadge ? '' : isShow
    ? (x.unwatched ? '<span class="badge">' + x.unwatched + '</span>' : seenBadge())
    : (x.watched ? seenBadge() : '');
  // Le serie hanno "Serie" in piu': il voto va su una riga sua, se no viene tagliato
  var sub = [x.year || '', isShow ? 'Serie' : '', isShow ? '' : stars(x, true)].filter(Boolean).join(' · ');
  var sub2 = isShow && x.rating ? '<small>' + stars(x, true) + '</small>' : '';
  return '<a class="card poster f' + (x.offline ? ' off' : '') + '" href="' + href + '" data-key="' + prefix + '-' + x.kind + x.id + '" aria-label="' + esc(x.title) + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.poster ? '' : '<span class="ph">' + esc(x.title) + '</span>') +
      (x.offline ? offBadge(x) : allQ || x.quality === '4K' ? qBadge(x) : '') +
      badge + progressBar(x) + MORE +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + (sub || '&nbsp;') + '</small>' + sub2 + '</div></a>';
}

// Immagini nelle griglie: la versione leggera (le TV la decodificano in meta' tempo).
// Solo per le immagini di questo PC; quelle degli amici restano come sono.
function small(url, w) {
  return url && url.indexOf('/api/image/') >= 0 && url.indexOf('?') < 0 ? url + '?size=' + w : url;
}

// Saga: i film della stessa serie cinematografica, riuniti da soli
function sagaYears(x) {
  return x.year ? (x.year_to && x.year_to !== x.year ? x.year + '–' + x.year_to : String(x.year)) : '';
}

function sagaCard(x, prefix) {
  var img = small(x.poster, 342) || x.thumb;
  var sub = [x.count + ' film' + (x.total > x.count ? ' su ' + x.total : ''), sagaYears(x)].filter(Boolean).join(' · ');
  return '<a class="card poster f" href="#/saga/' + x.id + '" data-key="' + prefix + '-collection' + x.id + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.poster ? '' : '<span class="ph">' + esc(x.title) + '</span>') +
      '<span class="q saga">Collezione</span>' +
      (x.unwatched ? '<span class="badge">' + x.unwatched + '</span>' : seenBadge()) +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + (sub || '&nbsp;') + '</small></div></a>';
}

// Locandina di un video su un disco scollegato: piu' scura, con il nome del disco
function offBadge(x) {
  return x.offline ? '<span class="q offb" title="Dovrebbe trovarsi in ' + esc(x.where || '') + '">' + IC.disk + esc(x.disk || 'Non collegato') + '</span>' : '';
}

function wideCard(x, prefix) {
  cardData[prefix + '-' + x.kind + x.id] = x;
  var isEp = x.kind === 'episode';
  var title = isEp ? (x.show_title || x.title) : x.title;
  var sub = isEp ? 'S' + x.season + ' · E' + x.episode + ' · ' + esc(x.title) : (x.year || '');
  if (x.position && x.duration && !x.watched) sub += ' · mancano ' + fmtDur(x.duration - x.position);
  if (x.friend) sub += ' · ' + fromWho(x.friend, x.friend_self);
  var img = isEp ? x.thumb : (small(x.backdrop, 780) || x.thumb);
  return '<button class="card wide f' + (x.offline ? ' off' : '') + '" data-act="play" data-arg="' + x.id + '" data-key="' + prefix + '-' + x.kind + x.id + '">' +
    '<div class="art" style="--h:' + hue(title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.offline ? offBadge(x) : qBadge(x)) + '<span class="playico">' + IC.play + '</span>' + progressBar(x) + MORE +
    '</div>' +
    '<div class="cap"><b>' + esc(title) + '</b><small>' + (sub || '&nbsp;') + '</small></div></button>';
}

function section(title, cards, note) {
  if (!cards.length) return '';
  return '<section class="section"><h2>' + title + (note ? '<small>' + note + '</small>' : '') +
    '</h2><div class="row">' + cards.join('') + '</div></section>';
}

// Griglia lunga: si disegnano le prime locandine e le altre arrivano man mano che
// si scende. Con mille titoli la pagina resta leggera anche sulle TV piu' lente.
var CHUNK = document.documentElement.classList.contains('lite') ? 36 : 60;   // meno alla volta sui dispositivi lenti

function cardKey(x, prefix) { return prefix + '-' + x.kind + x.id; }

function gridCard(x, n) {
  var html = x.kind === 'collection' ? sagaCard(x, chunk.prefix) : posterCard(x, chunk.prefix);
  return n === 0 ? html.replace('class="card', 'data-autofocus class="card') : html;
}

function gridHtml(list, prefix, wantKey) {
  var first = Math.max(CHUNK, cache.keepShown || 0);
  if (wantKey) {   // la locandina su cui si era rimasti deve esserci subito
    for (var i = 0; i < list.length; i++) if (cardKey(list[i], prefix) === wantKey) { first = Math.max(first, i + 14); break; }
  }
  chunk = { list: list, prefix: prefix, shown: Math.min(first, list.length) };
  return '<div class="grid" id="grid">' + list.slice(0, chunk.shown).map(gridCard).join('') + '</div>';
}

function growGrid(upTo) {
  var el = document.getElementById('grid');
  if (!chunk || !el || chunk.shown >= chunk.list.length) return;
  var from = chunk.shown, to = Math.min(chunk.list.length, Math.max(from + CHUNK, upTo || 0));
  el.insertAdjacentHTML('beforeend', chunk.list.slice(from, to).map(function (x, n) { return gridCard(x, from + n); }).join(''));
  chunk.shown = to;
}

function chips(list, base, key) {
  return list.map(function (name) {
    var q = {}; q[key] = name;
    return '<a class="chip f" href="' + base + buildQuery(q) + '" data-key="chip-' + key + '-' + esc(name) + '">' + esc(name) + '</a>';
  }).join('');
}

function metaLine(parts) {
  return '<div class="meta">' + parts.filter(Boolean).map(function (p) {
    return '<span>' + p + '</span>';
  }).join('') + '</div>';
}

function heroBg(x) {
  var img = x.backdrop || x.thumb;
  return '<div class="bg"' + (img ? ' style="background-image:url(\'' + img + '\')"' : '') + '></div>';
}

function cover(x) {
  if (!x.poster) return '';
  return '<div class="cover"><div class="art"><img src="' + x.poster + '" alt=""></div></div>';
}

// ---------------------------------------------------------------- Home

async function home() {
  var src = serverSrc();
  var d = await cached('/home' + (src ? '?src=' + src : ''));
  var recent = [];
  d.libraries.forEach(function (l) { recent = recent.concat(l.items); });
  if (d.friend && !d.continue.length && !recent.length) {
    return '<div class="page"><div class="empty center"><h2>Niente da vedere qui, per ora</h2>' +
      '<p>Questo server non condivide titoli o non risponde in questo momento.</p>' +
      '<div class="actions"><a class="btn primary f" href="#/server" data-key="to-server">Cambia server</a></div></div></div>';
  }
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
    '<div id="recsbox">' + (d.friend ? '' : recsReady() ? recsHtml(cache.recs, reg) : '') + '</div>',
    // Le visioni degli altri utenti (dal servizio account): arrivano dopo, come i consigli
    socialOn() ? '<div id="sologbox">' + (sologReady() ? sologHtml(cache.solog) : '') + '</div>' : '',
    d.libraries.map(function (l) {
      // Le raccolte degli amici: stessa fila, con il nome dell'amico bene in vista
      var note = l.friend ? fromWho(l.friend, l.friend_self) + (l.offline ? ' · non raggiungibile ora' : '') : 'aggiunti di recente';
      var kicker = l.friend ? l.name + (l.friend_self ? ' · su ' : ' · di ') + l.friend : l.name;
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

  return {
    html: '<div class="home"><div class="amb" id="amb" aria-hidden="true"><i></i><i></i></div>' +
      '<div class="stage" id="stage"><div class="htile"><div class="bg"></div><div class="bg"></div>' +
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
            if (!kb && cache.homeScroll) box.scrollTop = cache.homeScroll;
          }, 0);
        });
      }
      if (!kb && cache.homeScroll) box.scrollTop = cache.homeScroll;
      box.addEventListener('scroll', function () { cache.homeScroll = box.scrollTop; }, { passive: true });
      if (!d.friend && !recsReady()) loadRecs(map);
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
      (x.likes ? '<span class="sololikes">♥ ' + x.likes + '</span>' : '') +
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
  return '<section class="section sologrow"><h2>Visioni degli utenti<small>chi ha visto cosa, di recente</small>' +
    '<a class="somorelink f" href="#/utenti" data-key="solog-all">Tutte</a></h2><div class="row">' + cards.join('') + '</div></section>';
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
    esc(at.sid + ':' + at.owner.id + ':' + x.k) + '" data-key="' + prefix + '-rec' + x.k + '" aria-label="' + esc(x.title + ', ' + who) + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (x.poster ? '<img loading="lazy" decoding="async" src="' + esc(x.poster) + '" alt="" onerror="this.style.display=\'none\'">' : '<span class="ph">' + esc(x.title) + '</span>') +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + [x.year || '', esc(who)].filter(Boolean).join(' · ') + '</small></div></button>';
}

// Riquadri colorati accanto all'anteprima: scorciatoie del Mosaico (solo quelle che il menu ha)
function homeTiles(d) {
  var mine = (d.mylist || []).length;
  var tiles = [
    ['#/stasera', 'lilac', 'Cosa guardo?', '4 domande,<br>1 titolo per te'],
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
  if (pb) pb.textContent = isShow || isSaga ? 'Apri' : x.position > 20 && !x.watched ? 'Riprendi' : 'Guarda';
  var dots = document.getElementById('sdots');
  if (dots) Array.prototype.forEach.call(dots.children, function (d, n) { d.className = stageFeat[n] === key ? 'on' : ''; });
  info.classList.remove('in');
  void info.offsetWidth;               // fa ripartire l'animazione del testo
  info.classList.add('in');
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
      !isShow && x.position > 20 && !x.watched ? 'mancano ' + fmtDur(x.duration - x.position) : ''
    ]) +
    (x.overview ? '<p class="overview">' + esc(x.overview) + '</p>' : '') +
    '<p class="hint">' + HINT + '</p>';

  var layers = el.querySelectorAll('.bg');
  var next = layers[stageFlip ? 0 : 1], prev = layers[stageFlip ? 1 : 0];
  // Sui dispositivi lenti lo sfondo grande arriva nella versione leggera: si decodifica in meta' tempo
  var lite = document.documentElement.classList.contains('lite');
  var img = (lite ? small(x.backdrop, 780) : x.backdrop) || x.thumb;
  if (!img) { next.classList.remove('on'); prev.classList.remove('on'); return; }
  var pre = new Image();
  pre.onload = function () {
    if (key !== stageKey) return;
    ambFrom(key, x, img);
    next.style.backgroundImage = 'url("' + img + '")';
    next.classList.add('on');
    prev.classList.remove('on');
    stageFlip = !stageFlip;
  };
  pre.onerror = function () { if (key === stageKey) { next.classList.remove('on'); prev.classList.remove('on'); } };
  pre.src = img;
}

function emptyLibrary(hasLibraries) {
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
var FILTERS = [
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
  var byTitle = function (a, b) { return norm(a.title).localeCompare(norm(b.title)); };
  var when = function (x) { return x.latest || x.added_at || 0; };
  var len = function (x) { return x.kind === 'show' ? x.ep_duration : x.duration; };
  var cmp = {
    title: byTitle,
    title_desc: function (a, b) { return byTitle(b, a); },
    added: function (a, b) { return when(b) - when(a); },
    year_desc: function (a, b) { return (b.year || 0) - (a.year || 0) || byTitle(a, b); },
    year_asc: function (a, b) { return (a.year || 9999) - (b.year || 9999) || byTitle(a, b); },
    rating: function (a, b) { return voteOf(b) - voteOf(a) || byTitle(a, b); },
    imdb: function (a, b) { return (b.imdb_rating || 0) - (a.imdb_rating || 0) || byTitle(a, b); },
    frc: function (a, b) { return frcOf(b) - frcOf(a) || byTitle(a, b); },
    duration: function (a, b) { return (len(a) || 1e9) - (len(b) || 1e9) || byTitle(a, b); },
    duration_desc: function (a, b) { return (len(b) || 0) - (len(a) || 0) || byTitle(a, b); }
  }[sort] || byTitle;
  return list.slice().sort(cmp);
}

// Intestazione della raccolta aperta: lo stesso quadratino del menu, il nome
// e sotto un riassunto (di chi è, quanti titoli, quanti ancora da vedere)
function libHeader(lib, parts, hint) {
  return '<div class="toolbar libhead"><i class="avatar' + (lib.friend ? ' friend' : '') + '" aria-hidden="true">' +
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
  var owner = [];
  if (lib.friend) {
    owner.push(fromWho(lib.friend, lib.friend_self));
    if (lib.offline) owner.push('<span class="warn">' + dot(false) + ' non raggiungibile: vedi l\'ultimo elenco salvato</span>');
  }
  if (!all.length && lib.friend) {
    return '<div class="page">' + libHeader(lib, owner) + '<div class="empty">' +
      '<p>Questa raccolta ' + fromWho(lib.friend, lib.friend_self) + ' è vuota, oppure il suo elenco non è ancora arrivato.</p></div></div>';
  }
  if (!all.length) {
    return '<div class="page">' + libHeader(lib, owner.concat(lib.folders.length ? [] : ['nessuna cartella'])) + '<div class="empty">' +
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
  var parts = owner.slice();
  if (list.length !== all.length) parts.push('<b>' + plural(list.length, 'titolo', 'titoli') + ' coi filtri</b> su ' + all.length);
  else if (!mixed) parts.push(nShows ? plural(nShows, 'serie TV', 'serie TV') : plural(nMovies, 'film', 'film'));
  if (mixed && list.length === all.length) parts.push(plural(nMovies, 'film', 'film'), plural(nShows, 'serie TV', 'serie TV'));
  if (nTodo && nTodo < all.length) parts.push(nTodo + ' da vedere');
  else if (!nTodo) parts.push('tutto già visto');
  // Due file ben distinte: sopra le azioni (pulsanti con icona), sotto i filtri (capsule)
  var tools = (list.length > 1 ? '<button class="btn tool f" data-act="lucky" data-key="lib-lucky">' + IC.shuffle + 'Titolo a caso</button>' : '') +
    (byTitle && list.length > 30 ? '<button class="btn tool f" data-act="letters" data-key="lib-letters">' + IC.az + 'Vai alla lettera</button>' : '') +
    (lib.friend ? '' : '<button class="btn tool f" data-act="refreshmenu" data-arg="' + lib.id + '" data-key="lib-refresh">' + IC.refresh + 'Aggiorna</button>');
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
    ? gridHtml(list, 'lib', focusMemory[location.hash])
    : '<div class="empty"><h2>Nessun risultato</h2><p>Nessun titolo corrisponde ai filtri scelti.</p></div>';
  return html + '</div>';
}

// "Vai alla lettera": con mille titoli, dal telecomando si arriva subito alla R
function openLetters() {
  var v = cache.libView;
  if (!v) return;
  var firstAt = {};
  v.list.forEach(function (x, n) {
    var c = norm(x.title).replace(/^[^a-z0-9]+/, '').charAt(0).toUpperCase();
    if (c >= '0' && c <= '9') c = '#';
    if (c && firstAt[c] === undefined) firstAt[c] = n;
  });
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet"><h3>Vai alla lettera</h3><div class="letters">' +
    '#ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(function (c) {
      return '<button class="letter' + (firstAt[c] === undefined ? '" disabled' : ' f" data-act="letter" data-arg="' + firstAt[c] + '"') + '>' + c + '</button>';
    }).join('') + '</div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
}

// Porta a una locandina della griglia, anche se non e' ancora stata disegnata
function goToCard(index) {
  if (!chunk || !chunk.list[index]) return;
  growGrid(index + 14);
  var el = byKey(cardKey(chunk.list[index], chunk.prefix));
  if (!el) return;
  setKb(true);
  el.focus();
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

function openFilter(arg) {
  var parts = arg.split(':'), libId = parts[0], key = parts[1];
  var q = parseQuery(location.hash);
  var all = cache['lib' + libId] || [];
  function apply(value) {
    q[key] = value;
    var target = '#/lib/' + libId + buildQuery(q);
    focusMemory[target] = 'filter-' + key;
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
function favButton(x) {
  listMetaOf(x);
  return '<button class="btn f' + (x.fav ? ' on' : '') + '" data-act="fav" data-arg="' + x.kind + ':' + x.id + ':' + (x.fav ? 0 : 1) + '" data-key="fav">' +
    (x.fav ? IC.check : IC.plus) + 'Da vedere</button>' + listsButton(x);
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

function listsButton(x) {
  if (!listsOn() || !listMetaOf(x)) return '';
  return '<button class="btn f" data-act="lists" data-arg="' + x.kind + ':' + x.id + '" data-key="lists">' + IC.list + 'Liste</button>';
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
        x.friend ? '<b class="lead">' + (x.friend_self ? 'Su ' : 'Di ') + esc(x.friend) + '</b>' : '',
        x.year, fmtDur(x.duration), stars(x), imdbLink(x),
        x.quality ? '<span class="tag">' + x.quality + '</span>' : '',
        x.watched ? '<span class="okdot">' + IC.check + ' Visto</span>' : '',
        resume ? 'mancano ' + fmtDur(x.duration - x.position) : ''
      ]) +
      (isEp ? '' : frcMeter(x)) +
      '<p class="overview full">' + esc(x.overview || (x.matched || isEp || x.friend ? '' : 'Nessuna scheda trovata per questo file: prova «Correggi scheda».')) + '</p>' +
      offlineNote(x) +
      '<div class="actions">' +
        '<button class="btn primary f" data-act="play" data-arg="' + x.id + '" data-key="play">' + IC.play +
          (resume ? 'Riprendi da ' + fmtTime(x.position) : 'Riproduci') + '</button>' +
        (resume ? '<button class="btn f" data-act="playstart" data-arg="' + x.id + '" data-key="restart">Dall\'inizio</button>' : '') +
        (x.friend || x.offline ? '' : castBtn(x.id)) +
        partyBtn(x) +
        (isEp || x.friend ? '' : favButton(x)) +
        '<button class="btn f" data-act="watched" data-arg="' + x.id + ':' + (x.watched ? 0 : 1) + '" data-key="watched">' +
          (x.watched ? 'Segna come da vedere' : 'Segna come visto') + '</button>' +
        (resume ? '<button class="btn f" data-act="unseen" data-arg="' + x.id + '" data-key="unseen">' + IC.undo + 'Segna come non visto</button>' : '') +
        (isEp
          ? '<a class="btn f" href="#/show/' + x.show_id + '" data-key="toshow">Vai alla serie</a>'
          : (x.friend ? '' : '<a class="btn f" href="#/match/movie/' + x.id + '" data-key="match">Correggi scheda</a>' +
            (x.matched ? '<a class="btn f" href="#/posters/movie/' + x.id + '" data-key="posters">Cambia locandina</a>' : ''))) +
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

// ---------------------------------------------------------------- Scheda serie

// ---------------------------------------------------------------- Trasmetti (Guarda su)
// Come nelle app di streaming: in alto c'e' sempre l'icona per trasmettere. Toccandola
// si sceglie dove: Chromecast / Google TV, TV DLNA (Samsung, LG...) o una TV con l'app
// BunkerPlex aperta. Da quel momento il telefono resta collegato a quella TV: ogni
// Play manda il video li', e il telefono fa da telecomando (barra in basso mentre
// navighi, telecomando a tutto schermo con lingua, sottotitoli e volume). Il server
// comanda le TV (server/cast.py). Dentro l'app della TV non serve: si guarda gia' li'.

// Trasmettere ha senso solo nella rete di casa del server (le TV sono li'): fuori casa
// (Tailscale, Internet) niente icona, anche se a casa ci sono TV accese
// Da amico (ospite sul server di un amico) le TV di quella casa non sono le tue: mai.
// Il server lo controlla anche lui (cast_here): se dice here:false l'icona sparisce.
function castPlace() { return !TV && !TVLOOK && !(CENTRAL && C.role === 'friend') && !guestHere() && hereReach() !== 'net'; }
// Le TV le trova e le comanda il server (quelle della sua casa)...
function castServer() { return castPlace() && castState.here !== false; }
// ...o, dove il server non c'entra (server di un amico, fuori casa), il telefono:
// l'app Android cerca le TV della sua Wi-Fi e le comanda lei (PhoneCast.kt); dal server
// solo il video, con un biglietto (/api/cast/phone). Ognuno vede sempre le sue TV.
function castViaPhone() {
  return PHONE_APP && !TVLOOK && typeof tvApp.pcCall === 'function' && !castServer();
}
// ...o, ovunque, con l'account: le TV con l'app BunkerPlex aperta sullo stesso account
// si fanno vive col servizio account e da li' prendono i comandi (anche da iPhone,
// fuori casa, sul server di un amico, senza un server tuo)
function castAcct() { return CENTRAL && !!C.token && !TV && !TVLOOK; }
function canCast() { return castServer() || castViaPhone() || castAcct(); }
function isAcct(dev) { return /^acct:/.test(String(dev || '')); }

function castBtn(id) {
  return canCast() && !castOn() && id && (castServer() || castViaPhone() || castState.avail) ? '<button class="btn f" data-act="cast" data-arg="' + id + '" data-key="cast">' + IC.cast + 'Guarda su…</button>' : '';
}

var castState = { sessions: [], timer: 0, dragging: false, had: false, target: null, avail: false, here: null };
// Ci si collega a mano (Francesco 09/12): la TV scelta vale finche' l'app resta aperta
// (anche ricaricando la pagina), riaprendola si parte scollegati, anche a TV spenta.
// Eccezione (Francesco 14/12, come il Chromecast): se una TV della stessa rete sta gia'
// guardando qualcosa, ci si collega da soli a lei (castAuto) e il telefono fa da telecomando.
try { localStorage.removeItem('bp_cast_target'); castState.target = JSON.parse(sessionStorage.getItem('bp_cast_target')) || null; } catch (e) { /* niente */ }

// La TV a cui il telefono e' collegato (null: nessuna, i video partono qui). Una TV
// scelta col telefono vale solo finche' si trasmette col telefono, e viceversa.
function castOn() {
  var t = castState.target;
  return canCast() && !!t && (t.acct ? castAcct() : t.phone ? castViaPhone() : castServer());
}

function setCastTarget(d, auto) {
  var acct = !!d && isAcct(d.id);
  castState.target = d ? { id: d.id, name: d.name, kind: d.kind, wake: /si apre/.test(d.label || ''), phone: !acct && castViaPhone(), acct: acct, auto: !!auto } : null;
  try {
    if (d) sessionStorage.setItem('bp_cast_target', JSON.stringify(castState.target));
    else sessionStorage.removeItem('bp_cast_target');
  } catch (e) { /* niente */ }
  renderCastButton();
  renderCastRemote();
}

function castKindIcon(kind) {
  return kind === 'chromecast' ? 'Chromecast / Google TV' : kind === 'app' ? 'App BunkerPlex' : kind === 'acct' ? 'App BunkerPlex · col tuo account' : 'TV';
}

// L'icona in alto a destra: vuota se non sei collegato, piena (verde) se lo sei
function renderCastButton() {
  var b = document.querySelector('#activity .castbtn');
  if (!b) return;
  var on = castOn();
  // Come nelle app di streaming: l'icona c'e' solo se in casa c'e' una TV a cui trasmettere
  b.hidden = !canCast() || !auth || !auth.user || !(on || castState.sessions.length || castState.avail);
  b.classList.toggle('on', on);
  b.setAttribute('aria-label', on ? 'Collegato a ' + castState.target.name : 'Trasmetti su una TV');
  b.title = on ? 'Collegato a ' + castState.target.name : 'Trasmetti';
  if (!b.innerHTML) b.innerHTML = IC.cast;
}

// Ogni 30 s (con l'app in primo piano) chiede al server se c'e' qualche TV accesa
function castAvail() {
  clearTimeout(castAvail.t);
  castAvail.t = setTimeout(castAvail, 30000);
  if (!auth || !auth.user || document.visibilityState !== 'visible') return;
  var wasServer = castServer();
  // null: le TV non sono del server, le cerca il telefono
  var live = [];
  var srv = castPlace() ? api('/cast/available').then(function (r) {
    castState.here = r.here !== false;
    if (castState.here) live = (r.playing || []).map(function (x) { return { id: x.device, name: x.name, kind: x.kind, item: x.item }; });
    return castState.here ? !!r.any : null;
  }, function (e) {
    return !/404|non trovat/i.test(e.message || '') && castState.avail;   // server vecchio: niente icona
  }) : Promise.resolve(null);
  srv.then(function (any) {
    if (any !== null) return any;
    return castViaPhone() ? pcDo('available').then(function (r) { return !!r.any; }, function () { return false; }) : false;
  }).then(function (any) {
    if (!castAcct()) return any;
    return cloud('GET', '/cast/tvs' + acctNear()).then(function (r) {
      tzOffer(r.tvs || []);
      (r.tvs || []).forEach(function (tv) {
        // Solo le TV della stessa rete (il servizio lo capisce dall'indirizzo): una TV
        // dell'account in un'altra casa non si prende da sola
        if (tv.near && tv.source === 'player' && tv.item && (tv.state === 'playing' || tv.state === 'paused') &&
            !live.some(function (x) { return x.id === 'app-' + tv.id; })) live.push({ id: 'acct:' + tv.id, name: tv.name, kind: 'acct', item: tv.item, tv: tv });
      });
      return any || (r.tvs || []).length > 0;
    }, function () { return any; });
  }).then(function (any) {
    castAuto(live);
    if (any === castState.avail && wasServer === castServer()) return;
    castState.avail = any;
    renderCastButton();
    renderCastBar();
  });
}
setTimeout(castAvail, 1500);
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') castAvail(); });

// Il telefono dice al servizio il suo indirizzo nella rete di casa (solo l'app lo sa):
// con quello della TV capisce se sono nella stessa rete anche quando Internet esce da
// indirizzi diversi
function acctNear() {
  var ip = tvLanIp();
  return ip ? '?lan=' + encodeURIComponent(ip) : '';
}

// Una TV della stessa rete sta gia' guardando qualcosa (avviato dalla TV o da un altro
// telefono): come col Chromecast ci si collega da soli, l'icona diventa verde e c'e' la
// barra col telecomando. Non si apre niente a tutto schermo. Chi si e' scollegato da quella
// visione (castSkip) resta scollegato finche' sulla TV non parte un altro titolo.
function castSkip(k) {
  try {
    if (k === undefined) return sessionStorage.getItem('bp_cast_skip') || '';
    if (k) sessionStorage.setItem('bp_cast_skip', k); else sessionStorage.removeItem('bp_cast_skip');
  } catch (e) { /* niente */ }
  return '';
}
function castAuto(live) {
  if (castState.target || !auth || !auth.user || !canCast() || location.hash.indexOf('#/play/') === 0) return;
  var skip = castSkip();
  var d = (live || []).filter(function (x) { return skip !== x.id + '|' + x.item; })[0];
  if (!d) return;
  if (d.kind === 'acct' ? !castAcct() : !castServer()) return;
  setCastTarget(d, true);
  if (d.kind === 'acct') {
    castState.sessions = [acctSession(d.tv)];
    castState.had = true;
    toast('Collegato a ' + d.name + (castState.sessions[0].title ? ': ' + castState.sessions[0].title : ''));
    renderCastBar();
    castPoll();
    return;
  }
  post('/cast/attach', { device: d.id }).then(function (r) {
    if (!castState.target || castState.target.id !== d.id) return;
    if (r.device) setCastTarget(r.device, true);
    if (r.session) {
      castState.sessions = [r.session];
      castState.had = true;
      toast('Collegato a ' + d.name + ': ' + r.session.title);
    }
    renderCastBar();
    castPoll();
  }, function () { setCastTarget(null); });
}

function castMenu() {
  if (!castOn()) { castPick(null, null); return; }
  var s = castState.sessions[0];
  var o = [];
  if (s) o.push({ value: 'remote', label: 'Telecomando', count: esc(s.title) + ' · ' + castStateLabel(s) });
  else o.push({ value: 'none', label: 'Scegli un titolo e premi Play', count: 'partirà su ' + esc(castState.target.name) });
  o.push({ value: 'switch', label: 'Trasmetti su un\'altra TV' });
  if (s) o.push({ value: 'leave', label: 'Scollega questo telefono', count: 'la TV continua' });
  o.push({ value: 'stop', label: s ? 'Interrompi la trasmissione' : 'Scollega' });
  openPicker('Collegato a ' + castState.target.name, o, '', function (v) {
    if (v === 'remote') location.hash = '#/cast';
    else if (v === 'switch') castPick(s ? s.item : null, s ? s.position : null);
    else if (v === 'leave') castLeave();
    else if (v === 'stop') castDisconnect();
  });
}

// Si scollega solo il telefono: la TV continua a guardare, e non ci si ricollega da soli
// a quella visione (castAuto) finche' non parte un altro titolo
function castLeave() {
  var s = castSession();
  var name = castState.target ? castState.target.name : 'la TV';
  if (s) castSkip(s.device + '|' + s.item);
  clearTimeout(castState.timer);
  if (castState.target && !castState.target.phone && !castState.target.acct) api('/cast/status' + castWho() + '&bye=1').catch(function () {});
  setCastTarget(null);
  castState.sessions = [];
  castState.had = false;
  castNotify();
  castMedia();
  renderCastBar();
  if (location.hash === '#/cast') history.back();
  toast('Scollegato da ' + name + ': la TV continua');
}

// Si scollega: ferma la TV (se sta trasmettendo) e i video tornano a partire qui
function castDisconnect() {
  var s = castSession();
  var name = castState.target ? castState.target.name : 'la TV';
  clearTimeout(castState.timer);
  if (castState.target && !castState.target.phone && !castState.target.acct) api('/cast/status' + castWho() + '&bye=1').catch(function () {});   // la TV non lo conta piu'
  setCastTarget(null);
  castState.sessions = [];
  castNotify();
  castMedia();
  if (location.hash === '#/cast') history.back();
  if (!s) { toast('Scollegato da ' + name); return; }
  castState.sessions = [];
  castState.had = false;
  renderCastBar();
  castCtl({ device: s.device, action: 'stop' }).then(function () {
    toast('Trasmissione interrotta');
  }, function (e) { toast(e.message); }).then(function () { castState.had = false; });
}

// La scelta della TV. Con un titolo (id) parte subito li', da 'at' secondi o dalla
// ripresa; senza, il telefono si collega e basta: partira' col prossimo Play.
function castPick(id, at, done) {
  var first = !castPick.known;
  if (first) toast(castViaPhone() ? 'Cerco le TV nella Wi-Fi del telefono…' : castServer() ? 'Cerco le TV nella rete di casa…' : 'Cerco le tue TV…');
  castDevices(false).then(function (r) {
    castPick.known = true;
    castDevicePicker(id, at, done, r);
  }, function (e) { toast(e.message); });
}

function castDevicePicker(id, at, done, r) {
  var devs = r.devices || [];
  castState.avail = devs.some(function (d) { return d.online; });
  renderCastButton();
  var cur = castState.target ? castState.target.id : '';
  var opts = devs.map(function (d) {
    return { value: d.id, label: d.name, count: d.online ? castKindIcon(d.kind) + (d.busy ? ' · sta trasmettendo' : '') : 'spenta o non raggiungibile' };
  });
  opts.push({ value: '__scan', label: devs.length ? 'Cerca di nuovo' : 'Cerca le TV' });
  if (cur) opts.push({ value: '__off', label: 'Scollega' });
  var title = devs.length ? 'Trasmetti su' : (r.error || 'Nessuna TV trovata: accendila e controlla che sia nella rete di casa');
  openPicker(title, opts, cur, function (dev) {
    if (dev === '__scan') {
      toast(castViaPhone() ? 'Cerco le TV nella Wi-Fi del telefono…' : 'Cerco le TV nella rete di casa…');
      castDevices(true).then(function (r2) { castDevicePicker(id, at, done, r2); }, function (e) { toast(e.message); });
      return;
    }
    if (dev === '__off') { castDisconnect(); return; }
    var d = devs.filter(function (x) { return x.id === dev; })[0];
    if (!d) return;
    var old = castState.sessions[0];
    setCastTarget(d);
    castAudioStart();
    // Stava trasmettendo su un'altra TV: quella si ferma, il video passa a questa
    if (old && old.device !== d.id) {
      castCtl({ device: old.device, action: 'stop' }).catch(function () {});
      if (!id) { id = old.item; at = old.position; }
    }
    if (id) { castSend(id, at, done); return; }
    if (d.kind === 'acct') { toast('Collegato a ' + d.name + ': scegli cosa guardare'); castPoll(); return; }
    if (castViaPhone()) {
      // Collegandosi a mano il Chromecast apre il lettore e accende la TV
      if (d.kind === 'chromecast') toast('Accendo ' + d.name + '…');
      (d.kind === 'chromecast' ? pcDo('wake', { device: d.id }) : Promise.resolve()).then(function () {
        toast('Collegato a ' + d.name + ': scegli cosa guardare');
      }, function (e) { toast(e.message); });
      castPoll();
      return;
    }
    // Collegandosi l'app si apre sulla TV (se c'e'); se sta gia' guardando qualcosa
    // il telefono si aggancia e fa da telecomando
    if (d.kind === 'app' && !d.busy) toast('Apro BunkerPlex su ' + d.name + '…');
    else if (d.kind === 'chromecast' && !d.busy) toast('Accendo ' + d.name + '…');
    post('/cast/attach', { device: d.id, wake: true }).then(function (r) {
      if (r.device && castState.target && castState.target.id === d.id) setCastTarget(r.device);
      if (r.session) {
        castState.sessions = [r.session];
        castState.had = true;
        toast('Collegato a ' + d.name);
        location.hash = '#/cast';
        castPoll();
      } else toast('Collegato a ' + d.name + ': scegli cosa guardare');
    }, function () { toast('Collegato a ' + d.name + ': scegli cosa guardare'); castPoll(); });
  });
}

// Manda un titolo alla TV collegata e apre il telecomando
async function castSend(id, at, done) {
  var t = castState.target;
  if (!t) return;
  if (Date.now() - (castSend.at || 0) < 2500) return;     // un tocco doppio manda un video solo
  castSend.at = Date.now();
  castAudioStart();          // comandi sulla schermata di blocco (iPhone) e nei media del browser
  toast(castState.target.wake ? 'Apro BunkerPlex su ' + t.name + '…' : 'Mando il video a ' + t.name + '…');
  if (t.acct) {
    var hint = { item: +id, title: '', subtitle: '', poster: '' };
    try {
      var pi = await api('/play/' + id);
      hint = { item: +id, title: pi.title || '', subtitle: pi.subtitle || '', poster: pi.poster || '' };
    } catch (e) { /* la TV lo trova da se' */ }
    acctCmd(t.id, { cmd: 'load', sid: C.sid, item: +id, at: at === null || at === undefined ? null : +at }).then(function () {
      castState.acctHint = hint;
      castState.acctWait = Date.now();
      castState.sessions = [acctSession({ id: t.id.slice(5), name: t.name, state: 'loading', item: +id, position: at || 0, duration: 0, age: 0 })];
      castState.had = true;
      renderCastBar();
      castPoll();
      if (done) done();
      if (location.hash !== '#/cast') location.hash = '#/cast';
    }, function (e) {
      castSend.at = 0;
      toast(e.message);
      if (/non trovata/i.test(e.message)) { setCastTarget(null); castPick(id, at, done); }
    });
    return;
  }
  if (t.phone) {
    pcStart(t, +id, at, 0, -1).then(function () {
      castState.had = true;
      renderCastBar();
      castPoll();
      if (done) done();
      if (location.hash !== '#/cast') location.hash = '#/cast';
    }, function (e) {
      castSend.at = 0;
      toast(e.message);
      if (/non trovata/i.test(e.message)) { setCastTarget(null); castPick(id, at, done); }
    });
    return;
  }
  var body = { device: t.id, item: +id, at: at === null || at === undefined ? null : at };
  if (t.kind === 'app') {
    // La TV con l'app apre anche i titoli degli amici: titolo e locandina li dice il telefono
    try {
      var p = await api('/play/' + id);
      body.hint = { title: p.title, subtitle: p.subtitle, duration: p.duration, poster: p.poster || '' };
    } catch (e) { /* il server li trova da se' */ }
  }
  post('/cast/start', body).then(function (s) {
    castState.sessions = [s];
    castState.had = true;
    renderCastBar();
    castPoll();
    if (done) done();
    if (location.hash !== '#/cast') location.hash = '#/cast';
  }, function (e) {
    castSend.at = 0;
    toast(e.message);
    // La TV non c'e' piu' (o il server e' un altro): si sceglie di nuovo
    if (/non trovato/i.test(e.message)) { setCastTarget(null); castPick(id, at, done); }
  });
}

function castPoll() {
  clearTimeout(castState.timer);
  if (!canCast()) return;
  if (castState.target && castState.target.acct) { acctPoll(); return; }
  if (castViaPhone()) { pcPoll(); return; }
  // Collegato a una TV che non trasmette per te: se intanto ci si mette a guardare
  // qualcosa (dal telecomando della TV o da un altro telefono) ti agganci da solo
  var t = castState.target;
  var hooked = t && castState.sessions.some(function (x) { return x.device === t.id; });
  var check = t && !hooked && document.visibilityState === 'visible'
    ? post('/cast/attach', { device: t.id }).catch(function () { return {}; }) : Promise.resolve({});
  check.then(function () { return api('/cast/status' + castWho()); }).then(function (r) {
    var was = castState.sessions.length;
    castState.sessions = r.sessions || [];
    if (was && !castState.sessions.length && castState.had) toast('Trasmissione finita');
    castState.had = castState.sessions.length > 0;
    // Collegato da solo e la TV ha finito: il telefono torna libero (il prossimo Play parte qui)
    if (!castState.sessions.length && castState.target && castState.target.auto) {
      setCastTarget(null);
      renderCastBar();
      castNotify();
      castMedia();
      return;
    }
    // Una TV che trasmette per te (avviata anche da un altro dispositivo): sei collegato a lei
    var s = castState.sessions[0];
    if (s && (!castState.target || castState.target.id !== s.device) && !castState.sessions.some(function (x) {
      return castState.target && x.device === castState.target.id;
    })) setCastTarget({ id: s.device, name: s.device_name, kind: s.kind });
    renderCastBar();
    renderCastRemote();
    castNotify();
    castMedia();
    if (castState.sessions.length) castState.timer = setTimeout(castPoll, location.hash === '#/cast' ? 1000 : 2000);
    else if (castOn()) castState.timer = setTimeout(castPoll, 5000);
  }, function () {
    if (castState.sessions.length || castOn()) castState.timer = setTimeout(castPoll, 5000);
  });
}

// Questo telefono, per la TV: lo conta tra i telefoni collegati
var castClient = (function () {
  try {
    var k = localStorage.getItem('bp_cast_client');
    if (!k) { k = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('bp_cast_client', k); }
    return k;
  } catch (e) { return Math.random().toString(36).slice(2, 10); }
})();
function castWho() {
  var t = castState.target;
  return t ? '?device=' + encodeURIComponent(t.id) + '&client=' + castClient : '';
}

// La notifica di Trasmetti sul telefono (app Android), con pausa, salto e Interrompi:
// si vede nella barra delle notifiche finche' la TV trasmette per te
// Come YouTube e Spotify: locandina, barra che scorre (si trascina), −10 / Pausa / +30,
// episodio dopo e Interrompi; anche sulla schermata di blocco. La barra la fa scorrere
// Android da solo: la posizione si rimanda solo quando cambia stato o salta.
function castNotify() {
  if (!APP || !tvApp || typeof tvApp.castNote !== 'function') return;
  var s = castState.target ? castSession() : null;
  if (!s) {
    if (castNotify.last === '') return;
    castNotify.last = '';
    castNotify.sig = '';
    callSafe(function () { tvApp.castNote(''); });
    return;
  }
  var poster = '';
  try { poster = s.poster ? new URL(small(s.poster, 342), location.href).href : ''; } catch (e) { poster = ''; }
  var info = { title: s.title, sub: s.subtitle || '', tv: s.device_name, state: s.state, remotes: s.remotes || 1,
    poster: poster, duration: Math.round(s.duration || 0), next: !!s.next_item };
  var sig = JSON.stringify(info);
  var pos = Math.max(0, s.position || 0);
  // Dove dovrebbe essere la barra, se nel frattempo il video e' andato avanti da solo
  var exp = castNotify.pos + (castNotify.state === 'playing' ? (Date.now() - castNotify.at) / 1000 : 0);
  if (sig === castNotify.sig && Math.abs(pos - exp) < 4) return;
  castNotify.sig = sig;
  castNotify.pos = pos;
  castNotify.state = s.state;
  castNotify.at = Date.now();
  info.position = Math.round(pos);
  var j = JSON.stringify(info);
  castNotify.last = j;
  callSafe(function () { tvApp.castNote(j); });
}
// Browser e iPhone: niente notifica dell'app, ma i comandi multimediali del sistema
// (schermata di blocco e Centro di Controllo su iPhone, notifica multimediale di Chrome
// su Android, pannello dei media sul PC). Il sistema li mostra solo se la pagina sta
// suonando qualcosa: un audio muto in loop, avviato da un tocco, che segue la TV.
var castAudio = null;
function castSilence() {
  // 1 secondo di silenzio (WAV 8 kHz, 8 bit, mono)
  var n = 8000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
  function str(o, t) { for (var i = 0; i < t.length; i++) b[o + i] = t.charCodeAt(i); }
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); str(36, 'data'); v.setUint32(40, n, true);
  b.fill(128, 44);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function castMediaOk() { return !APP && 'mediaSession' in navigator && canCast(); }
// Da chiamare dentro un tocco: il browser lascia partire l'audio solo cosi'
function castAudioStart() {
  if (!castMediaOk()) return;
  try {
    if (!castAudio) {
      castAudio = new Audio(castSilence());
      castAudio.loop = true;
      castAudio.setAttribute('playsinline', '');
    }
    if (castAudio.paused) castAudio.play().catch(function () {});
  } catch (e) { /* niente */ }
}
function castMedia() {
  if (!castMediaOk()) return;
  var ms = navigator.mediaSession;
  var s = castState.target ? castSession() : null;
  if (!s) {
    if (castAudio && !castAudio.paused) castAudio.pause();
    try { ms.metadata = null; ms.playbackState = 'none'; } catch (e) { /* niente */ }
    castMedia.sig = '';
    return;
  }
  var sig = [s.title, s.subtitle, s.poster, s.device_name].join('|');
  if (castMedia.sig !== sig && window.MediaMetadata) {
    castMedia.sig = sig;
    var art = s.poster ? [{ src: new URL(small(s.poster, 342), location.href).href, sizes: '342x513', type: 'image/jpeg' }] : [];
    ms.metadata = new MediaMetadata({ title: s.title, artist: (s.subtitle ? s.subtitle + ' · ' : '') + 'su ' + s.device_name, album: 'BunkerPlex', artwork: art });
  }
  if (!castMedia.wired) {
    castMedia.wired = true;
    var on = function (a, fn) { try { ms.setActionHandler(a, fn); } catch (e) { /* non c'e' in questo browser */ } };
    on('play', function () { castAudioStart(); castControl('play'); });
    on('pause', function () { castControl('pause'); });
    on('seekbackward', function () { castControl('back'); });
    on('seekforward', function () { castControl('fwd'); });
    on('seekto', function (d) { if (d && typeof d.seekTime === 'number') castControl('seek', Math.round(d.seekTime)); });
    on('stop', function () { castControl('stop'); });
    on('nexttrack', function () { var x = castSession(); if (x && x.next_item) castControl('next'); });
  }
  var playing = s.state === 'playing' || s.state === 'loading';
  try { ms.playbackState = playing ? 'playing' : 'paused'; } catch (e) { /* niente */ }
  if (castAudio) {
    // L'audio muto segue la TV: in pausa anche lui, cosi' il sistema mostra il tasto giusto
    if (playing && castAudio.paused) castAudio.play().catch(function () {});
    else if (!playing && !castAudio.paused) castAudio.pause();
  }
  if (s.duration > 0 && ms.setPositionState) {
    try { ms.setPositionState({ duration: s.duration, position: Math.min(s.duration, Math.max(0, s.position || 0)), playbackRate: playing ? 1 : 0 }); } catch (e) { /* niente */ }
  }
}
// Collegato da solo (aggancio, altra scheda): l'audio parte al primo tocco sulla pagina
document.addEventListener('pointerdown', function () {
  if (castMediaOk() && castState.target && castSession() && (!castAudio || castAudio.paused)) { castAudioStart(); castMedia(); }
}, true);

// I tasti della notifica
window.fpCastAction = function (a) {
  var s = castSession();
  if (!s) return;
  a = String(a || '');
  if (a === 'toggle') castControl(s.state === 'playing' ? 'pause' : 'play');
  else if (/^(back|fwd|play|pause|stop)$/.test(a)) castControl(a);
  else if (a === 'next') { if (s.next_item) castControl('next'); }
  else if (/^seek:\d+$/.test(a)) castControl('seek', +a.slice(5));
  else if (a === 'open') location.hash = '#/cast';
  // La barra della notifica segue subito il comando, senza aspettare la TV
  castNotify.sig = '';
  setTimeout(castNotify, 50);
};

// ---- Trasmetti dal telefono (app Android): le TV della Wi-Fi dove sta il telefono
var pcWait = {}, pcSeq = 0;
window.bpPcDone = function (n, txt) {
  var w = pcWait[n];
  delete pcWait[n];
  if (!w) return;
  var j;
  try { j = JSON.parse(txt); } catch (e) { j = { error: 'La TV non risponde' }; }
  if (j.error) w[1](new Error(j.error)); else w[0](j);
};
function pcDo(cmd, body) {
  return new Promise(function (ok, ko) {
    var n = ++pcSeq;
    pcWait[n] = [ok, ko];
    try { tvApp.pcCall(String(n), cmd, JSON.stringify(body || {})); } catch (e) { delete pcWait[n]; ko(e); }
  });
}

function castDevices(refresh) {
  var base = castViaPhone() ? pcDo('devices', { refresh: !!refresh }).then(function (r) { return { devices: r.devices || [], error: r.why || '' }; })
    : castServer() ? api('/cast/devices' + (refresh ? '?refresh=1' : '')) : Promise.resolve({ devices: [] });
  if (!castAcct()) return base;
  return base.catch(function (e) { return { devices: [], error: e.message }; }).then(function (r) {
    return cloud('GET', '/cast/tvs').then(function (a) {
      var devs = (r.devices || []).slice();
      (a.tvs || []).forEach(function (tv) {
        // La stessa TV trovata anche dal server di casa: si usa quella (fa di piu')
        if (devs.some(function (d) { return d.id === 'app-' + tv.id; })) return;
        devs.push({ id: 'acct:' + tv.id, name: tv.name, kind: 'acct', online: true, label: '',
          busy: tv.source === 'player' && tv.state !== 'stopped' });
      });
      return { devices: devs, error: devs.length ? '' : r.error };
    }, function () { return r; });
  });
}

function castCtl(body) {
  if (isAcct(body.device)) return acctCtl(body);
  return castViaPhone() ? pcControl(body) : post('/cast/control', body);
}

// ---- Trasmetti con l'account: comandi e stato passano dal servizio account
function acctCmd(dev, body) { return cloud('POST', '/cast/tvs/' + encodeURIComponent(String(dev).replace(/^acct:/, '')) + '/cmd', body); }

function acctCtl(b) {
  var a = b.action, c = { cmd: a };
  if (a === 'seek') c.to = +b.to || 0;
  else if (a === 'volume') { c.cmd = 'volume'; c.by = +b.to || 0; }
  else if (a === 'audio' || a === 'sub') c.i = +b.to;
  else if (a === 'next') {
    var s = castSession();
    if (!s || !s.next_item) return Promise.resolve({});
    c = { cmd: 'load', sid: s.sid || C.sid, item: s.next_item, at: 0 };
  } else if (['play', 'pause', 'stop'].indexOf(a) < 0) return Promise.resolve({});
  return acctCmd(b.device, c);
}

function acctSession(tv) {
  var h = castState.acctHint || {};
  var mine = h.item === tv.item;
  // La TV scrive ogni pochi secondi: mentre va, la posizione la stima il telefono
  var pos = (tv.position || 0) + (tv.state === 'playing' ? tv.age || 0 : 0);
  return { device: 'acct:' + tv.id, device_name: tv.name, kind: 'acct', item: tv.item, sid: tv.sid || '',
    title: tv.title || (mine ? h.title : '') || 'Video', subtitle: tv.subtitle || (mine ? h.subtitle : ''),
    poster: mine ? h.poster : '', state: tv.state === 'idle' ? 'loading' : tv.state, position: pos, duration: tv.duration || 0,
    seekable: true, error: '', next: '', next_item: 0, audios: tv.audios || [], audio: tv.audio || 0, subs: tv.subs || [],
    sub: tv.sub === undefined ? -1 : tv.sub, volume: typeof tv.volume === 'number' ? tv.volume : null, remotes: 1 };
}

function acctPoll() {
  var t = castState.target;
  cloud('GET', '/cast/tvs' + acctNear()).then(function (r) {
    if (castState.target !== t) return;
    var tv = (r.tvs || []).filter(function (x) { return 'acct:' + x.id === t.id; })[0];
    var was = castState.sessions.length;
    var on = tv && tv.source === 'player' && tv.item && tv.state !== 'stopped';
    var waiting = Date.now() - (castState.acctWait || 0) < 40000;
    if (on) castState.acctWait = 0;
    castState.sessions = on ? [acctSession(tv)] : waiting && was ? castState.sessions : [];
    if (!tv && !waiting) {
      toast(t.name + ' non risponde: forse BunkerPlex è chiuso');
      castState.sessions = [];
      setCastTarget(null);
      renderCastBar();
      return;
    }
    if (was && !castState.sessions.length && castState.had) toast('Trasmissione finita');
    castState.had = castState.sessions.length > 0;
    if (!castState.sessions.length && t.auto && !waiting) {
      setCastTarget(null);
      renderCastBar();
      castNotify();
      castMedia();
      return;
    }
    renderCastBar();
    renderCastRemote();
    castNotify();
    castMedia();
    if (castState.sessions.length) castState.timer = setTimeout(castPoll, location.hash === '#/cast' ? 1500 : 2500);
    else if (castOn()) castState.timer = setTimeout(castPoll, 5000);
  }, function () {
    if (castOn()) castState.timer = setTimeout(castPoll, 5000);
  });
}

// Il server che si sta guardando, come lo apre la TV (non attraverso l'app)
function castBase() {
  var b = CENTRAL ? C.base : location.origin;
  if (LAN_VIA_APP && b.indexOf(LAN_VIA_APP) === 0) b = 'http://' + b.slice(LAN_VIA_APP.length);
  var net = LAN_VIA_APP.replace(/__lan\/$/, '__net/');
  if (LAN_VIA_APP && b.indexOf(net) === 0) b = 'https://' + b.slice(net.length);
  return b.replace(/\/+$/, '');
}
function pcUrl(p, start, sub) {
  p = String(p || '');
  return castBase() + p.slice(p.indexOf('/api/cast/media/')).replace('{start}', Math.floor(start || 0)).replace('{sub}', sub);
}

// Manda alla TV il titolo 'item' da 'at' secondi (null: dalla ripresa), con lingua e sottotitoli
async function pcStart(t, item, at, audio, sub) {
  var m = await post('/cast/phone', { item: item, audio: audio || 0, kind: t.kind === 'dlna' ? 'dlna' : 'chromecast' });
  var start = at === null || at === undefined ? (m.resume || 0) : Math.max(0, +at);
  var off = m.seekable ? 0 : start;        // in conversione il video parte gia' da li'
  sub = sub === undefined || sub === null ? -1 : +sub;
  await pcDo('load', { device: t.id, url: pcUrl(m.video, off), mime: m.mime, seekable: !!m.seekable,
    title: m.title, subtitle: m.subtitle || '', poster: /^https?:/.test(m.poster || '') ? m.poster : '',
    sub_url: sub >= 0 ? pcUrl(m.sub, off, sub) : '', start: m.seekable ? start : 0, size: m.size || 0, duration: m.duration || 0 });
  var old = castState.phone;
  castState.phone = { device: t.id, name: t.name, kind: t.kind, media: m, offset: off, audio: m.audio || 0, sub: sub,
    state: 'loading', position: start, duration: m.duration || 0, volume: old && old.device === t.id ? old.volume : null,
    saved: Date.now(), playing: false, at: Date.now() };
  castState.sessions = [pcSession()];
}

function pcSession() {
  var p = castState.phone;
  if (!p) return null;
  var m = p.media;
  return { device: p.device, device_name: p.name, kind: p.kind, item: m.item, title: m.title, subtitle: m.subtitle || '',
    poster: m.poster_path || '', state: p.state, position: p.position, duration: p.duration, seekable: true, error: '',
    next: m.next_title || '', next_item: m.next_item || 0, audios: m.audios || [], audio: p.audio, subs: m.subs || [],
    sub: p.sub, volume: p.volume, remotes: 1 };
}

function pcControl(b) {
  var p = castState.phone;
  if (!p || p.device !== b.device) return b.action === 'stop' ? pcDo('stop', b) : Promise.reject(new Error('Niente in onda su questa TV'));
  var t = { id: p.device, name: p.name, kind: p.kind };
  // In conversione (e per lingua e sottotitoli) il video riparte da li' con un indirizzo nuovo
  if (b.action === 'seek' && !p.media.seekable) return pcStart(t, p.media.item, b.to, p.audio, p.sub);
  if (b.action === 'audio') return pcStart(t, p.media.item, p.position, b.to, p.sub);
  if (b.action === 'sub') return pcStart(t, p.media.item, p.position, p.audio, b.to);
  if (b.action === 'next') return p.media.next_item ? pcStart(t, p.media.next_item, 0, 0, p.sub) : Promise.resolve({});
  if (b.action === 'stop') { pcSave(p, false); castState.phone = null; castState.sessions = []; }
  if (b.action === 'volume') return pcDo('volume', { device: b.device, by: b.to });
  if (b.action === 'seek') return pcDo('seek', { device: b.device, to: b.to - p.offset });
  return pcDo(b.action, { device: b.device });
}

// La ripresa la salva il telefono, come fa il player
function pcSave(p, ended) {
  if (!p || !p.playing) return;
  p.saved = Date.now();
  post('/progress/' + p.media.item, { position: p.position, duration: p.duration, ended: !!ended }).catch(function () {});
}

function pcPoll() {
  clearTimeout(castState.timer);
  var p = castState.phone;
  function show() {
    castState.sessions = castState.phone ? [pcSession()] : [];
    castState.had = !!castState.phone;
    renderCastBar();
    renderCastRemote();
    castNotify();
    castMedia();
  }
  if (!p) { show(); return; }
  pcDo('status', { device: p.device }).then(function (r) {
    if (castState.phone !== p) return;
    if (r.state === 'playing') p.playing = true;
    if (r.state !== 'loading' || r.position > 0) p.position = p.offset + (r.position || 0);
    if (r.duration > 0 && p.media.seekable) p.duration = r.duration;
    p.state = r.state === 'stopped' && !p.playing ? 'loading' : r.state;
    var ended = r.state === 'stopped' && p.playing;
    if (!ended && !p.playing && Date.now() - p.at > 45000) {
      castState.phone = null;
      toast('La TV non riesce ad aprire il video');
    } else if (ended) {
      var last = p.duration > 0 && p.duration - p.position < 90;
      pcSave(p, last);
      castState.phone = null;
      if (last && p.media.next_item) {
        toast('Episodio successivo…');
        pcStart({ id: p.device, name: p.name, kind: p.kind }, p.media.next_item, 0, 0, p.sub).then(function () { castPoll(); }, function (e) { toast(e.message); });
      } else toast('Trasmissione finita');
    } else if (p.playing && Date.now() - p.saved > 15000) pcSave(p, false);
    show();
    if (castState.phone) castState.timer = setTimeout(castPoll, location.hash === '#/cast' ? 1000 : 2000);
  }, function () {
    if (castState.phone === p) castState.timer = setTimeout(castPoll, 5000);
  });
}

function castSession() {
  var t = castState.target;
  return castState.sessions.filter(function (x) { return t && x.device === t.id; })[0] || castState.sessions[0];
}

function castStateLabel(s) {
  return s.state === 'loading' ? 'si apre sulla TV…' : s.state === 'paused' ? 'in pausa' : 'in onda';
}

function castBar() {
  var bar = document.getElementById('castbar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'castbar';
    bar.hidden = true;
    document.body.appendChild(bar);
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cast]');
      if (b) { castControl(b.getAttribute('data-cast')); return; }
      if (e.target.closest('.cinfo')) location.hash = '#/cast';      // il telecomando a tutto schermo
    });
    bar.addEventListener('input', function (e) {
      if (!e.target.classList.contains('cseek')) return;
      castState.dragging = true;
      var t = bar.querySelector('.ctime');
      if (t) t.textContent = fmtTime(+e.target.value) + ' / ' + fmtTime(+e.target.max);
    });
    bar.addEventListener('change', function (e) {
      if (!e.target.classList.contains('cseek')) return;
      castState.dragging = false;
      castControl('seek', +e.target.value);
    });
  }
  return bar;
}

function renderCastBar() {
  renderCastButton();
  var s = castSession();
  var bar = castBar();
  var hide = !s || /^#\/(play\/|cast$)/.test(location.hash);
  document.body.classList.toggle('crem', location.hash === '#/cast');
  bar.hidden = hide;
  document.body.classList.toggle('casting', !hide);
  if (hide || castState.dragging) return;
  var playing = s.state === 'playing';
  var dur = s.duration || 0;
  var html = '<div class="cinfo" role="button" aria-label="Apri il telecomando">' +
      (s.poster ? '<img src="' + esc(small(s.poster, 342)) + '" alt="">' : '<span class="cicon">' + IC.cast + '</span>') +
      '<div class="ctxt"><b>' + esc(s.title) + '</b><span>' + (s.subtitle ? esc(s.subtitle) + ' · ' : '') +
        'su ' + esc(s.device_name) + ' · ' + castStateLabel(s) + '</span></div></div>' +
    '<div class="cctl">' +
      '<button class="pbtn" data-cast="back" aria-label="Indietro di 10 secondi" title="Indietro di 10 secondi">' + castSkip('rew', 10) + '</button>' +
      '<button class="pbtn main" data-cast="' + (playing ? 'pause' : 'play') + '" aria-label="' + (playing ? 'Pausa' : 'Riprendi') + '">' + (playing ? IC.pause : IC.play) + '</button>' +
      '<button class="pbtn" data-cast="fwd" aria-label="Avanti di 30 secondi" title="Avanti di 30 secondi">' + castSkip('fwd', 30) + '</button>' +
      '<button class="pbtn" data-cast="stop" aria-label="Interrompi la trasmissione" title="Interrompi">' + IC.stop + '</button>' +
    '</div>' +
    '<div class="cline"><input class="cseek" type="range" min="0" max="' + Math.round(dur) + '" step="1" value="' + Math.round(s.position || 0) + '"' +
      (dur ? '' : ' disabled') + ' aria-label="Posizione"><span class="ctime num">' + fmtTime(s.position || 0) + (dur ? ' / ' + fmtTime(dur) : '') + '</span></div>';
  bar.innerHTML = html;
}

function castSkip(kind, n) { return '<span class="sk">' + PIC[kind] + '<b>' + n + '</b></span>'; }

function castControl(what, to) {
  var s = castSession();
  if (!s) return;
  if (what !== 'stop' && what !== 'pause') castAudioStart();
  var body = { device: s.device, action: what };
  if (what === 'back' || what === 'fwd') {
    body.action = 'seek';
    body.to = Math.max(0, (s.position || 0) + (what === 'back' ? -10 : 30));
  } else if (what === 'volup' || what === 'voldown') {
    body.action = 'volume';
    body.to = what === 'volup' ? 5 : -5;
  } else if (to !== undefined) body.to = to;
  if (what === 'stop') { castDisconnect(); return; }
  if (body.action === 'seek') s.position = body.to;
  if (what === 'pause') s.state = 'paused';
  if (what === 'play') s.state = 'playing';
  if (what === 'next') toast('Episodio successivo…');
  renderCastBar();
  renderCastRemote();
  if (isAcct(body.device)) {
    acctCtl(body).then(function () { castPoll(); }, function (e) { toast(e.message); castPoll(); });
    return;
  }
  if (castViaPhone()) {
    pcControl(body).then(function (r) {
      if (body.action === 'volume' && r && typeof r.volume === 'number') {
        if (castState.phone) castState.phone.volume = r.volume;
        toast('Volume ' + r.volume + '%');
      }
      castPoll();
    }, function (e) { toast(e.message); castPoll(); });
    return;
  }
  post('/cast/control', body).then(function (r) {
    if (r && r.device) {
      castState.sessions = castState.sessions.map(function (x) { return x.device === r.device ? r : x; });
      renderCastRemote();
    }
    if (body.action === 'volume' && r && typeof r.volume === 'number') toast('Volume ' + r.volume + '%');
    castPoll();
  }, function (e) { toast(e.message); castPoll(); });
}

// Lingua audio e sottotitoli della TV, dal telefono
function castTracks() {
  var s = castSession();
  if (!s) return;
  var audios = s.audios || [], subs = s.subs || [];
  function pickAudio() {
    openPicker('Lingua audio', audios.map(function (a, i) { return { value: String(i), label: a }; }), String(s.audio || 0),
      function (v) { castControl('audio', +v); toast('Audio: ' + audios[+v]); });
  }
  function pickSub() {
    openPicker('Sottotitoli', [{ value: '-1', label: 'Nessuno' }].concat(subs.map(function (x, i) { return { value: String(i), label: x }; })),
      String(s.sub === undefined ? -1 : s.sub), function (v) {
        castControl('sub', +v);
        toast(+v >= 0 ? 'Sottotitoli: ' + subs[+v] : 'Sottotitoli disattivati');
      });
  }
  if (audios.length < 2 && !subs.length) { toast('Nessuna altra lingua o sottotitolo per questo video'); return; }
  if (audios.length < 2) { pickSub(); return; }
  if (!subs.length) { pickAudio(); return; }
  openPicker('Audio e sottotitoli', [
    { value: 'a', label: 'Lingua audio', count: esc(audios[s.audio || 0] || '') },
    { value: 's', label: 'Sottotitoli', count: s.sub >= 0 ? esc(subs[s.sub] || '') : 'No' }
  ], '', function (v) { if (v === 'a') pickAudio(); else pickSub(); });
}

// Il telecomando a tutto schermo (#/cast): locandina, barra, play/pausa, salti,
// lingua e sottotitoli, volume, episodio dopo, interrompi
function castRemotePage() {
  if (!castOn()) { setTimeout(function () { location.replace('#/home'); }, 0); return ''; }
  return {
    html: '<div class="castremote" id="castremote"></div>',
    mount: function () {
      var box = document.getElementById('castremote');
      box.addEventListener('click', function (e) {
        var b = e.target.closest('[data-cr]');
        if (!b) return;
        var what = b.getAttribute('data-cr');
        if (what === 'close') history.back();
        else if (what === 'menu') castMenu();
        else if (what === 'tracks') castTracks();
        else castControl(what);
      });
      box.addEventListener('input', function (e) {
        if (!e.target.classList.contains('crseek')) return;
        castState.dragging = true;
        var t = box.querySelector('.crcur');
        if (t) t.textContent = fmtTime(+e.target.value);
      });
      box.addEventListener('change', function (e) {
        if (!e.target.classList.contains('crseek')) return;
        castState.dragging = false;
        castControl('seek', +e.target.value);
      });
      renderCastRemote(true);
      castPoll();
    }
  };
}

function renderCastRemote(force) {
  var box = document.getElementById('castremote');
  if (!box || (castState.dragging && !force)) return;
  var t = castState.target, s = castSession();
  if (!t) return;
  var head = '<div class="crtop"><button class="pbtn" data-cr="close" aria-label="Chiudi il telecomando">' + IC.back + '</button>' +
    '<span class="crdev">' + IC.cast + '<span>' + esc(t.name) + '</span>' +
      (s && s.remotes > 1 ? '<em class="crcount" title="Telefoni collegati">' + s.remotes + '</em>' : '') + '</span>' +
    '<button class="pbtn" data-cr="menu" aria-label="Opzioni di trasmissione">' + IC.dots + '</button></div>';
  if (!s) {
    box.innerHTML = head + '<div class="crempty">' + IC.cast + '<h2>Collegato a ' + esc(t.name) + '</h2>' +
      '<p>Scegli un film o un episodio e premi Play: partirà sulla TV e da qui lo comandi.</p>' +
      '<a class="btn primary f" href="#/home">Scegli cosa guardare</a></div>';
    return;
  }
  var playing = s.state === 'playing', dur = s.duration || 0, pos = s.position || 0;
  var pct = dur ? Math.max(0, Math.min(100, pos / dur * 100)) : 0;
  var hasTracks = (s.audios || []).length > 1 || (s.subs || []).length > 0;
  var sig = JSON.stringify([s.title, s.subtitle, s.poster, s.state, Math.round(pos), dur, s.audio, s.sub, s.volume, s.next_item, t.name, s.remotes]);
  if (!force && box.getAttribute('data-sig') === sig) return;
  box.setAttribute('data-sig', sig);
  box.style.setProperty('--crbg', s.poster ? 'url("' + small(s.poster, 342).replace(/"/g, '%22') + '")' : 'none');
  box.innerHTML = head +
    '<div class="crart">' + (s.poster ? '<img src="' + esc(small(s.poster, 500)) + '" alt="">' : '<span class="cicon">' + IC.cast + '</span>') + '</div>' +
    '<div class="crinfo"><b>' + esc(s.title) + '</b>' + (s.subtitle ? '<span>' + esc(s.subtitle) + '</span>' : '') +
      '<small>' + (s.error ? esc(s.error) : 'In riproduzione su ' + esc(s.device_name) + ' · ' + castStateLabel(s)) + '</small></div>' +
    '<div class="crline"><input class="crseek" type="range" min="0" max="' + Math.round(dur) + '" step="1" value="' + Math.round(pos) + '"' +
      (dur ? '' : ' disabled') + ' style="--crp:' + pct.toFixed(1) + '%" aria-label="Posizione">' +
      '<div class="crtimes num"><span class="crcur">' + fmtTime(pos) + '</span><span>' + (dur ? '−' + fmtTime(Math.max(0, dur - pos)) : '') + '</span></div></div>' +
    '<div class="crctl">' +
      '<button class="pbtn" data-cr="back" aria-label="Indietro di 10 secondi">' + castSkip('rew', 10) + '</button>' +
      '<button class="pbtn main" data-cr="' + (playing ? 'pause' : 'play') + '" aria-label="' + (playing ? 'Pausa' : 'Riprendi') + '">' + (playing ? IC.pause : IC.play) + '</button>' +
      '<button class="pbtn" data-cr="fwd" aria-label="Avanti di 30 secondi">' + castSkip('fwd', 30) + '</button></div>' +
    '<div class="crrow">' +
      '<button class="crbtn" data-cr="tracks"' + (hasTracks ? '' : ' disabled') + '>' + PIC.subs + '<span>Audio e sottotitoli</span></button>' +
      '<span class="crvol"><button class="pbtn" data-cr="voldown" aria-label="Abbassa il volume">−</button>' +
        '<span class="num">' + IC.vol + (typeof s.volume === 'number' ? ' ' + s.volume + '%' : '') + '</span>' +
        '<button class="pbtn" data-cr="volup" aria-label="Alza il volume">+</button></span>' +
      (s.next_item ? '<button class="crbtn" data-cr="next">' + IC.next + '<span>Episodio successivo</span></button>' : '') +
      '<button class="crbtn" data-cr="stop">' + IC.stop + '<span>Interrompi</span></button>' +
    '</div>';
}

// Dal player nativo del telefono («Trasmetti»): si sceglie la TV e il video continua li'
window.fpCastFrom = function (o) {
  if (!o || !o.id || !canCast()) return;
  if (castOn()) castSend(o.id, o.at); else castPick(o.id, o.at);
};

// La TV con l'app e' a sua volta una destinazione: mentre e' aperta si fa viva col
// server ogni paio di secondi e, se dal telefono arriva un titolo, lo apre nel suo
// player (che poi prende da solo pausa, salti, lingua, sottotitoli, volume e stop).
// Vale per l'app Android TV e per la TV Samsung con l'app (o il browser della TV).
var castId = (function () {
  if (!TVLOOK) return '';
  try {
    var k = localStorage.getItem('bp_cast_id');
    if (!k) { k = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('bp_cast_id', k); }
    return k;
  } catch (e) { return ''; }
})();

function tvName() {
  if (!TV) return smartTvName();
  var m = /Android [\d.]+; ([^;)]+)/.exec(navigator.userAgent);
  var model = m ? m[1].replace(/\s*Build\/.*$/, '').trim() : '';
  return 'TV' + (model && !/^(wv|K)$/.test(model) ? ' · ' + model : '');
}

// L'indirizzo della TV nella rete di casa (dall'app Android): il server la riconosce
// tra i Chromecast e trasmette sempre con l'app
function tvLanIp() {
  if (tvLanIp.v === undefined) tvLanIp.v = APP && typeof tvApp.lanIp === 'function' ? String(callSafe(function () { return tvApp.lanIp(); }) || '') : '';
  return tvLanIp.v === 'true' ? '' : tvLanIp.v;
}

// L'app va in secondo piano (o la TV la congela): lo dice subito al server, che
// allora la riapre lui quando un telefono trasmette, invece di aspettarla
function castGone() {
  if (!castId || !auth || !auth.user) return;
  post('/cast/app/poll', { id: castId, name: tvName(), source: 'web', state: 'gone', ip: tvLanIp(), wait: 0 }).catch(function () {});
  if (acctTvOk() && !player) cloud('POST', '/cast/tv', { id: castId, source: 'web', state: 'gone' }).catch(function () {});
}
if (castId) {
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') castGone(); });
  window.addEventListener('pagehide', castGone);
}

// Sulla TV: l'icona Trasmetti col numero dei telefoni collegati (in alto a destra)
function castRemotesBadge(n) {
  var was = castRemotesBadge.n || 0;
  castRemotesBadge.n = n;
  var b = document.getElementById('castremotes');
  if (!n) { if (b) b.hidden = true; return; }
  if (!b) {
    b = document.createElement('div');
    b.id = 'castremotes';
    b.setAttribute('role', 'status');
  }
  // In fila coi pulsanti in alto a destra, per primo: cosi' non copre il server
  var bar = document.getElementById('activity');
  if (bar && b.parentNode !== bar) bar.insertBefore(b, bar.firstChild);
  b.hidden = false;
  b.title = n === 1 ? 'Un telefono collegato' : n + ' telefoni collegati';
  b.innerHTML = IC.cast + '<b class="num">' + n + '</b>';
  if (n > was) toast(n === 1 ? 'Telefono collegato' : 'Telefono collegato · ' + n + ' in tutto');
}

function castListen() {
  if (!castId) return;
  if (document.visibilityState !== 'visible' || !auth || !auth.user || (CENTRAL && C.role === 'friend') || guestHere()) { setTimeout(castListen, 3000); return; }
  post('/cast/app/poll', { id: castId, name: tvName(), source: 'web', state: 'idle', ip: tvLanIp() }).then(function (r) {
    castRemotesBadge(r.remotes || 0);
    (r.commands || []).forEach(function (c) {
      if (c.cmd === 'load') { toast('Arriva dal telefono…'); play.at = 0; play(c.item, false, c.at); }
    });
    setTimeout(castListen, 300);
  }, function () { setTimeout(castListen, 5000); });
}
setTimeout(castListen, 2000);

// TV Samsung dell'account con l'app vecchia: il telefono Android (che la installa) propone
// di aggiornarla da qui, una volta per versione. Serve la TV accesa con BunkerPlex aperto
// e, nella sua Modalita' sviluppatore, l'IP di questo telefono come IP del PC host.
function tzOffer(tvs) {
  if (!phoneTvOk() || typeof tvApp.ssInstall !== 'function' || modalState) return;
  var tv = tvs.filter(function (x) { return x.tz && x.tz.ip && x.tz.latest && verNewer(x.tz.latest, x.tz.ver); })[0];
  if (!tv) return;
  var key = 'bpTzAsked:' + tv.id + ':' + tv.tz.latest;
  if (localStorageGet(key)) return;
  try { localStorage.setItem(key, '1'); } catch (e) { /* chiede di nuovo */ }
  confirmBox('Sulla TV «' + tv.name + '» c\'è BunkerPlex ' + tv.tz.ver + ': è uscita la ' + tv.tz.latest + '. Aggiornarla da questo telefono?',
    'Aggiorna la TV', function () {
      if (C.token && typeof tvApp.ssAccount === 'function') callSafe(function () { tvApp.ssAccount(C.token); });
      callSafe(function () { tvApp.ssInstall(tv.tz.ip); });
      tvApp.openTvInstall();
    });
}

// La TV con l'app, con l'account: si fa viva anche col servizio account, cosi' la
// trovano i telefoni dello stesso account ovunque siano. Un titolo arrivato da li'
// puo' essere di un altro server (quello che il telefono sta guardando): la TV lo apre.
function acctTvOk() { return CENTRAL && TVLOOK && !!castId && !!C.token; }
function acctListen() {
  clearTimeout(acctListen.t);
  var later = function (ms) { acctListen.t = setTimeout(acctListen, ms); };
  if (!acctTvOk() || document.visibilityState !== 'visible' || player || !auth || !auth.user) { later(4000); return; }
  var me = { id: castId, name: tvName(), ip: tvLanIp(), source: 'web', state: 'idle', sid: C.sid || '' };
  if (TIZEN_APP) me.tz = { ver: tzVersion(), latest: tzLatest.version || '', ip: tzIp() };
  cloud('POST', '/cast/tv', me).then(function (r) {
    (r.commands || []).forEach(acctLoad);
    later(4000);
  }, function () { later(15000); });
}
setTimeout(acctListen, 2500);

async function acctLoad(c) {
  if (c.cmd !== 'load' || !c.item) return;
  toast('Arriva dal telefono…');
  if (c.sid && (c.sid !== C.sid || !C.base)) {
    var s = (await cServers(true).catch(function () { return []; })).filter(function (x) { return x.sid === c.sid; })[0];
    if (!s) { toast('Questo server non è tra quelli del tuo account'); return; }
    try {
      cDrop();
      await cOpen(s);
      C.sid = s.sid; C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; C.error = '';
      cSave();
    } catch (e) { cDrop(); toast((s.name || 'Il server') + ': ' + e.message); render(); return; }
    location.replace('#/home');
    await render();
  }
  play.at = 0;
  play(c.item, false, c.at);
}

// ---------------------------------------------------------------- Guardare insieme
// Con un amico, a distanza: ognuno guarda dal suo dispositivo, play, pausa, salti ed
// episodio dopo valgono per tutti. Passa dall'account (vedi /party nel servizio), quindi
// va ovunque e anche senza un server proprio. Il video lo legge ognuno dal server del titolo.
var party = null;          // { code, me, ver, item, sid, names }
try { party = JSON.parse(sessionStorage.getItem('bpParty')) || null; } catch (e) { party = null; }
function partySave() {
  try { if (party) sessionStorage.setItem('bpParty', JSON.stringify(party)); else sessionStorage.removeItem('bpParty'); } catch (e) { /* niente */ }
}
function partyOk() { return CENTRAL && !!C.token && !!C.user && !!C.sid; }
function partyBtn(x) {
  return partyOk() && x && !x.friend && !x.offline
    ? '<button class="btn f" data-act="together" data-arg="' + x.id + '" data-key="together">' + ICON_FRIENDS + 'Guarda insieme</button>' : '';
}
function partyEnd(msg) {
  if (!party) return;
  var code = party.code;
  party = null;
  partySave();
  cloud('POST', '/party/' + code + '/leave', {}).catch(function () {});
  if (msg) toast(msg);
}
// Il player nativo dell'app Android e' uscito dalla visione insieme
window.fpPartyEnd = function () { party = null; partySave(); };
// Dalla scheda: scegli l'amico, si apre la sala e parte il video (l'amico lo raggiunge)
async function partyStart(id) {
  if (!partyOk()) return;
  var x;
  try {
    var r = await Promise.all([cloud('GET', '/party/friends?sid=' + encodeURIComponent(C.sid)), api('/play/' + id)]);
    x = r[1];
    var friends = r[0].friends || [];
    if (!friends.length) {
      openPicker('Nessuno può vedere questo titolo', [{ value: 'ok', label: 'OK' }], 'ok', function () {});
      var h = modal.querySelector('.sheet h3');
      if (h) h.insertAdjacentHTML('afterend', '<p class="fine">Per guardare insieme il titolo deve stare su un server condiviso.</p>');
      return;
    }
    openPicker('Guarda insieme a…', friends.map(function (f) { return { value: String(f.id), label: f.name }; }), null, function (v) {
      var pick = friends.filter(function (f) { return String(f.id) === v; })[0];
      var at = x.start > 0 ? x.start : 0;
      cloud('POST', '/party', { sid: C.sid, item: x.id, title: x.title, subtitle: x.subtitle || '', pos: at, invite: [pick.id] }).then(function (room) {
        party = { code: room.code, me: C.user.id, ver: room.ver, item: room.item, sid: room.sid, names: [] };
        partySave();
        toast('Invito mandato a ' + pick.name + ': quando entra guardate insieme');
        play.at = 0;
        play(x.id, false, at, true);
      }).catch(function (e) { toast(e.message); });
    });
  } catch (e) { toast(e.message); }
}
// Entra in una sala (invito o codice): apre il server del titolo e il video al punto giusto
async function partyJoin(code) {
  var room;
  try { room = await cloud('POST', '/party/' + code + '/join', {}); } catch (e) { toast(e.message); return; }
  if (room.sid !== C.sid || !C.base) {
    var s = (await cServers(true).catch(function () { return []; })).filter(function (x) { return x.sid === room.sid; })[0];
    if (!s) { toast('Il server di questo titolo non è tra quelli che vedi'); return; }
    try {
      cDrop();
      await cOpen(s);
      C.sid = s.sid; C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; C.error = '';
      cSave();
    } catch (e) { cDrop(); toast((s.name || 'Il server') + ': ' + e.message); render(); return; }
    location.replace('#/home');
    await render();
  }
  party = { code: room.code, me: C.user.id, ver: room.ver, item: room.item, sid: room.sid, names: [] };
  partySave();
  toast('Guardi insieme a ' + room.members.filter(function (m) { return !m.me; }).map(function (m) { return m.name; }).join(', '));
  play.at = 0;
  play(room.item, false, room.pos, true);
}
// Gli inviti arrivano qui (e come notifica): una finestra per ognuno
var partySeen = {};
function partyInvites() {
  clearTimeout(partyInvites.t);
  partyInvites.t = setTimeout(partyInvites, 20000);
  if (!CENTRAL || !C.token || !C.user || player || document.visibilityState !== 'visible' || !modal.hidden) return;
  cloud('GET', '/party/invites').then(function (r) {
    var inv = (r.invites || []).filter(function (i) { return !partySeen[i.code] && (!party || party.code !== i.code); })[0];
    if (!inv || player || !modal.hidden) return;
    partySeen[inv.code] = 1;
    openPicker(inv.from.name + ' ti invita a guardare insieme', [
      { value: 'yes', label: 'Unisciti · ' + inv.title + (inv.subtitle ? ' · ' + inv.subtitle : '') },
      { value: 'no', label: 'No, grazie' }], 'yes', function (v) {
      if (v === 'yes') partyJoin(inv.code);
      else cloud('POST', '/party/' + inv.code + '/decline', {}).catch(function () {});
    });
  }).catch(function () {});
}
setTimeout(partyInvites, 4000);
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') setTimeout(partyInvites, 800); });
// Un comando di qui: vale per tutti
function partyAct(b) {
  if (!party) return;
  party.actAt = Date.now();
  cloud('POST', '/party/' + party.code + '/act', b).then(function (r) {
    if (party && r.ver > party.ver) { party.ver = r.ver; party.item = r.item; partySave(); }
  }).catch(function (e) { if (e.status === 403 || e.status === 404) partyEnd(); });
}
function partyVerb(r) {
  return r.act === 'pause' ? 'ha messo in pausa' : r.act === 'play' ? 'ha fatto ripartire'
    : r.act === 'seek' ? 'è andato a ' + fmtTime(r.pos) : r.act === 'item' ? 'è passato a ' + r.title + (r.subtitle ? ' · ' + r.subtitle : '') : '';
}
// Chi entra e chi esce
function partyPeople(r) {
  var names = r.members.filter(function (m) { return !m.me; }).map(function (m) { return m.name; });
  var old = party.names || [];
  names.forEach(function (n) { if (old.indexOf(n) < 0) toast(n + ' guarda con te'); });
  old.forEach(function (n) { if (names.indexOf(n) < 0) toast(n + ' ha smesso di guardare'); });
  party.names = names;
  return names;
}

// Episodi tra cui pescare quello a caso: tutte le stagioni tranne gli speciali
// (se la serie ha solo quelli, valgono loro) e niente episodi su dischi scollegati
function shuffleEps(s) {
  var all = [];
  s.seasons.forEach(function (x) {
    x.episodes.forEach(function (e) { if (!e.offline) all.push({ e: e, special: x.season === 0 }); });
  });
  var regular = all.filter(function (o) { return !o.special; });
  return (regular.length ? regular : all).map(function (o) { return o.e; });
}

async function show(id) {
  var s = await cached('/shows/' + id);
  cache.navLib = s.library_id;
  cache.show = s;   // per il menu delle stagioni
  var q = parseQuery(location.hash);
  var up = s.up_next;
  var base = '#/lib/' + s.library_id;
  var current = parseInt(q.season, 10);
  if (isNaN(current)) current = up ? up.season : (s.seasons[0] ? s.seasons[0].season : 1);
  var season = s.seasons.filter(function (x) { return x.season === current; })[0] || s.seasons[0];

  var faces = castRow(s, base);
  var many = s.seasons.length > 1;

  // Episodi come su Netflix: numero grande, miniatura con ▶, titolo e durata, trama sotto.
  // L'episodio da vedere adesso ha il fondo piu' chiaro.
  var eps = season ? season.episodes.map(function (e) {
    var started = e.position > 20 && !e.watched;
    return '<div class="eprow' + (up && up.id === e.id ? ' cur' : '') + (e.watched ? ' seen' : '') + (e.offline ? ' off' : '') + '"' +
        (e.offline ? ' title="Dovrebbe trovarsi in ' + esc(e.where) + '"' : '') + '>' +
      '<button class="ep f" data-act="play" data-arg="' + e.id + '" data-key="ep-' + e.id + '">' +
        '<span class="num">' + e.episode + '</span>' +
        '<div class="art" style="--h:' + hue(s.title) + '"><img loading="lazy" decoding="async" src="' + e.thumb + '" alt="" onerror="this.style.display=\'none\'">' +
          '<span class="playico">' + IC.play + '</span>' + progressBar(e) + '</div>' +
        '<div class="head"><h3><span class="n">' + e.episode + '. </span>' + esc(e.title) + '</h3>' +
          '<span class="dur' + (e.offline ? ' gone' : started ? ' left' : '') + '">' +
            (e.offline ? IC.disk + 'Disco ' + esc(e.disk) + ' non collegato'
              : started ? 'mancano ' + fmtDur(e.duration - e.position) : fmtDur(e.duration)) + '</span></div>' +
        '<p>' + esc(e.overview || '') + '</p>' +
      '</button>' +
      // Iniziato per sbaglio: torna come mai visto e sparisce da «Continua a guardare»
      (started ? '<button class="seenbtn reset f" data-act="unseen" data-arg="' + e.id + '" data-key="unseen-' + e.id +
        '" title="Segna come non visto" aria-label="Segna come non visto">' + IC.undo + '</button>' : '') +
      '<button class="seenbtn f' + (e.watched ? ' on' : '') + '" data-act="watched" data-arg="' + e.id + ':' + (e.watched ? 0 : 1) +
        '" data-key="seen-' + e.id + '" title="' + (e.watched ? 'Visto: segna come da vedere' : 'Segna come visto') +
        '" aria-label="' + (e.watched ? 'Segna come da vedere' : 'Segna come visto') + '">' + IC.check + '</button>' +
    '</div>';
  }).join('') : '';

  // Stagioni: un menu a tendina «Stagione 2 ▾»; con una stagione sola basta il titolo
  var seasonName = function (n) { return n === 0 ? 'Speciali' : 'Stagione ' + n; };
  var seasonSeen = season && season.episodes.length && season.episodes.every(function (e) { return e.watched; });
  var left = season ? season.episodes.filter(function (e) { return !e.watched; }).length : 0;
  var epHead = season ? '<div class="ephead">' +
      '<h2>Episodi</h2>' +
      (many ? '<button class="seasonpick f" data-act="seasons" data-arg="' + s.id + ':' + season.season + '" data-key="seasonpick">' +
        seasonName(season.season) + '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9.5 6 6 6-6"/></svg></button>' : '') +
      '<span class="epcount">' + season.episodes.length + (season.episodes.length === 1 ? ' episodio' : ' episodi') +
        (left && left < season.episodes.length ? ' · ' + left + ' da vedere' : '') + '</span>' +
      // Segna come vista solo la stagione aperta (con una stagione sola basta il pulsante della serie)
      (many ? '<button class="btn small f" data-act="seasonwatched" data-arg="' + s.id + ':' + season.season + ':' + (seasonSeen ? 0 : 1) +
        '" data-key="seasonseen">' + IC.check +
        (seasonSeen ? (season.season === 0 ? 'Speciali visti' : 'Stagione vista') : 'Segna ' + (season.season === 0 ? 'come visti' : 'come vista')) +
        '</button>' : '') +
    '</div>' : '';

  return '<header class="hero short">' + heroBg(s) + '<div class="in">' + cover(s) + '<div class="txt">' +
      '<h1>' + esc(s.title) + '</h1>' +
      metaLine([
        s.friend ? '<b class="lead">' + (s.friend_self ? 'Su ' : 'Di ') + esc(s.friend) + '</b>' : '',
        s.year, s.seasons_count + (s.seasons_count === 1 ? ' stagione' : ' stagioni'),
        s.episodes + ' episodi', stars(s), imdbLink(s),
        s.unwatched ? s.unwatched + ' da vedere' : '<span class="okdot">' + IC.check + ' Vista</span>'
      ]) +
      frcMeter(s) +
      '<p class="overview">' + esc(s.overview || '') + '</p>' +
      '<div class="actions">' +
        (up ? '<button class="btn primary f" data-act="play" data-arg="' + up.id + '" data-key="play">' + IC.play +
          (up.position > 20 ? 'Riprendi' : 'Riproduci') + ' S' + up.season + ' · E' + up.episode + '</button>' : '') +
        (up && !s.friend && !up.offline ? castBtn(up.id) : '') +
        (up && !s.friend ? partyBtn(up) : '') +
        (up && up.position > 20 && !up.watched ? '<button class="btn f" data-act="unseen" data-arg="' + up.id + '" data-key="unseen">' +
          IC.undo + 'Segna S' + up.season + ' · E' + up.episode + ' come non visto</button>' : '') +
        (shuffleEps(s).length > 1 ? '<button class="btn f" data-act="randomep" data-arg="' + s.id + '" data-key="randomep">' + IC.shuffle +
          'Episodio a caso</button>' : '') +
        (s.friend ? '' : favButton(s)) +
        '<button class="btn f" data-act="showwatched" data-arg="' + s.id + ':' + (s.watched ? 0 : 1) + '" data-key="allseen">' +
          (s.watched ? 'Segna tutta come da vedere' : 'Segna tutta come vista') + '</button>' +
        (s.friend ? '' : '<a class="btn f" href="#/match/show/' + s.id + '" data-key="match">Correggi scheda</a>' +
          (s.matched ? '<a class="btn f" href="#/posters/show/' + s.id + '" data-key="posters">Cambia locandina</a>' : '')) +
      '</div>' +
      (s.genres.length || s.director || s.actors.length ? '<div class="credits">' +
        (s.genres.length ? '<div><b>Genere</b>' + chips(s.genres, base, 'genre') + '</div>' : '') +
        (s.director ? '<div><b>Creata da</b>' + chips(directorsOf(s), base, 'director') + '</div>' : '') +
        (s.actors.length && !faces ? '<div><b>Cast</b>' + chips(s.actors, base, 'actor') + '</div>' : '') +
      '</div>' : '') +
    '</div></div></header>' + '<section class="eplist">' + epHead + '<div class="eps">' + eps + '</div></section>' + faces;
}

// ---------------------------------------------------------------- Richieste (per tutti)

// Chiedere un film o una serie che non c'e': si cerca il titolo (TMDB, dal servizio
// account) e la richiesta la vedono tutti. Uno o piu' utenti la prendono in carico
// («Me ne occupo»); quando il titolo compare sul server di qualcuno la richiesta si
// chiude da sola e a chi l'ha chiesta arriva «<utente> ha inserito il titolo richiesto
// su <server>», con «Guarda» che apre quel server.
function reqOn() { return CENTRAL && !!C.token; }
var REQ_STATE = { open: 'In attesa', done: 'Inserito' };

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

var reqActions = {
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
};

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
    var title = '<a class="f" href="#/lista/' + l.id + '" data-key="lt-' + l.id + '">' + esc(l.name) + '</a>';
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

// ---------------------------------------------------------------- Cerca

// ---- «Cosa guardo?»: poche domande, poi le idee tra i titoli di questo server -----
// Ogni risposta e' un vincolo preciso: prima i titoli che li rispettano tutti, poi quelli
// che ci vanno vicino (con scritto cosa manca)
function quizNotShow(a) { return a.kind === 'show'; }
function quizOnlyShow(a) { return a.kind !== 'show'; }
var QUIZ = [
  { k: 'kind', q: 'Film o serie?', opts: [['movie', 'Un film'], ['show', 'Una serie'], ['', 'Va bene tutto']] },
  { k: 'time', q: 'Quanto deve durare?', sub: function (a) { return a.kind === '' ? 'Per le serie conta una puntata.' : ''; },
    skip: quizNotShow,
    opts: [['corto', 'Meno di 1 ora e 30'], ['medio', 'Da 1 ora e 30 a 2 ore'], ['due', 'Da 2 ore a 2 ore e 30'],
      ['lungo', 'Più di 2 ore e 30'], ['', 'Non importa']] },
  { k: 'ep', q: 'Quanto durano le puntate?', skip: quizOnlyShow,
    opts: [['corti', 'Corte, fino a mezz\'ora'], ['medi', 'Normali, 35-55 minuti'], ['lunghi', 'Lunghe, quasi un film'], ['', 'Non importa']] },
  { k: 'seasons', q: 'Che serie cerchi?', skip: quizOnlyShow,
    opts: [['iniziata', 'Una che ho già iniziato'], ['mini', 'Una sola stagione'], ['poche', 'Da 2 a 3 stagioni'],
      ['tante', 'Lunga, 4 stagioni o più'], ['', 'Non importa']] },
  { k: 'mood', q: 'Che voglia hai?', opts: [['ridere', 'Ridere'], ['emozionarmi', 'Emozionarmi'], ['romantico', 'Una storia d\'amore'],
    ['tensione', 'Thriller e gialli'], ['paura', 'Avere paura'], ['azione', 'Azione e avventura'], ['fantascienza', 'Fantascienza'],
    ['fantasy', 'Fantasy e magia'], ['animazione', 'Animazione'], ['scoprire', 'Storie vere e documentari'], ['', 'Sorprendimi']] },
  { k: 'era', q: 'Di che periodo?', opts: [['nuovo', 'Uscito negli ultimi 3 anni'], ['recente', 'Dal 2010 in poi'],
    ['duemila', 'Anni \'90 e 2000'], ['classico', 'Un classico, prima del 1990'], ['', 'Non importa']] },
  { k: 'rating', q: 'Quanto deve essere bello?', opts: [['top', 'Solo i migliori, voto 7,5 o più'], ['buoni', 'Buono, voto 6,8 o più'],
    ['', 'Non importa, mi fido']] },
  { k: 'who', q: 'Con chi guardi?', opts: [['solo', 'Da solo'], ['coppia', 'In coppia'], ['amici', 'In compagnia']] }
];
var QUIZ_KEYS = QUIZ.map(function (q) { return q.k; });

// Le risposte date, in una riga: «Film · 1 h 30-2 h · Ridere · In coppia»
function quizSummary(a) {
  return QUIZ.filter(function (q) { return !(q.skip && q.skip(a)) && a[q.k]; }).map(function (q) {
    var o = q.opts.filter(function (o) { return o[0] === a[q.k]; })[0];
    return o ? o[1] : '';
  }).filter(Boolean).join(' · ') || 'Nessuna preferenza';
}

function quizState() {
  if (!cache.quiz) cache.quiz = { step: 0, a: {}, seed: 1 };
  return cache.quiz;
}

function quizNext(st) {
  while (st.step < QUIZ.length && QUIZ[st.step].skip && QUIZ[st.step].skip(st.a)) st.step++;
}

async function quizPage() {
  var st = quizState();
  quizNext(st);
  var head = '<div class="page quiz"><div class="toolbar"><h1>Cosa guardo?</h1>';
  if (st.step < QUIZ.length) {
    var q = QUIZ[st.step];
    var asked = QUIZ.filter(function (x) { return !(x.skip && x.skip(st.a)); });
    var n = asked.indexOf(q) + 1;
    return head + '<span class="count">Domanda ' + n + ' di ' + asked.length + '</span></div>' +
      '<p class="quizsub">Rispondi a poche domande: scelgo io tra i titoli che hai qui.</p>' +
      '<h2 class="quizq">' + q.q + '</h2>' + (q.sub && q.sub(st.a) ? '<p class="quizhint">' + esc(q.sub(st.a)) + '</p>' : '') +
      '<div class="quizopts' + (q.opts.length <= 3 ? ' few' : '') + '">' +
      q.opts.map(function (o, i) {
        return '<button class="btn f' + (i === 0 ? '' : '') + '"' + (i === 0 ? ' data-autofocus' : '') + ' data-act="quizpick" data-arg="' + o[0] +
          '" data-key="quiz-' + q.k + '-' + (o[0] || 'any') + '">' + esc(o[1]) + '</button>';
      }).join('') + '</div>' +
      (st.step > 0 ? '<div class="actions"><button class="btn f" data-act="quizback" data-key="quiz-back">' + IC.back + ' Indietro</button></div>' : '') +
      '</div>';
  }
  var a = st.a;
  var res = await api('/stasera?' + QUIZ_KEYS.map(function (k) {
    return k + '=' + encodeURIComponent(QUIZ[QUIZ_KEYS.indexOf(k)].skip && QUIZ[QUIZ_KEYS.indexOf(k)].skip(a) ? '' : (a[k] || ''));
  }).join('&') + '&seen=' + (a.seen ? 1 : '') + '&seed=' + st.seed);
  var list = res.items || [];
  var cards = list.map(function (x, i) {
    var html = posterCard(x, 'quiz', true).replace(/<\/div><\/a>$/, (x.why ? '<small class="why">' + esc(x.why) + '</small>' : '') +
      (x.miss ? '<small class="miss">Ma: ' + esc(x.miss) + '</small>' : '') + '</div></a>');
    return i === 0 ? html.replace('class="card', 'data-autofocus class="card') : html;
  });
  var exact = res.exact == null ? list.length : res.exact;
  var note = !list.length ? '' : exact === 0 ? 'Nessun titolo rispetta tutte le risposte: ecco i più vicini, con scritto cosa cambia.'
    : exact < list.length ? (exact === 1 ? 'Solo 1 titolo rispetta tutte le risposte' : 'Solo ' + exact + ' titoli rispettano tutte le risposte') +
      ': dopo trovi quelli che ci vanno vicino.' : '';
  return head + '<span class="count">Le mie idee per te</span></div>' +
    '<p class="quizsub">' + esc(quizSummary(a)) + '</p>' + (note ? '<p class="quizhint">' + esc(note) + '</p>' : '') +
    (cards.length ? '<div class="grid">' + cards.join('') + '</div>'
      : '<div class="empty"><p>Qui non trovo niente che vada bene: prova a cambiare qualche risposta.</p></div>') +
    '<div class="actions">' +
      (cards.length ? '<button class="btn primary f" data-act="quizmore" data-key="quiz-more">Altre idee</button>' : '') +
      '<button class="btn f" data-act="quizseen" data-key="quiz-seen">' + (a.seen ? 'Solo quelli da vedere' : 'Anche quelli già visti') + '</button>' +
      '<button class="btn f" data-act="quizreset" data-key="quiz-reset">Ricomincia</button></div></div>';
}

// ---- Ricerca vocale: il microfono accanto al campo di Cerca.
//  - app Android (telefono, Android TV / Google TV): il riconoscimento di Google (tvApp.voiceSearch),
//    il testo torna in window.bpVoice; anche «Ok Google, cerca X su BunkerPlex» e il tasto Cerca
//    del telecomando (MainActivity)
//  - browser con la voce (Chrome, Edge, Safari): SpeechRecognition
//  - TV senza (Samsung, Fire TV): la tastiera della TV, che scrive quello che si dice
//    tenendo premuto il tasto del microfono del telecomando
var SpeechRec = !APP ? (window.SpeechRecognition || window.webkitSpeechRecognition || null) : null;
var voiceRec = null;
function voiceKind() {
  if (APP && typeof tvApp.voiceSupported === 'function' && callSafe(function () { return tvApp.voiceSupported(); }) === true) return 'app';
  if (SpeechRec) return 'web';
  if (TVLOOK) return 'kbd';
  return '';
}
function voiceMic(on) {
  var b = document.getElementById('micbtn');
  if (b) b.classList.toggle('live', !!on);
}
function voiceStart() {
  var k = voiceKind();
  if (k === 'app') {
    voiceMic(true);
    try { tvApp.voiceSearch(); } catch (e) { voiceMic(false); toast('La ricerca vocale non è disponibile qui'); }
    return;
  }
  if (k === 'web') {
    if (voiceRec) { try { voiceRec.stop(); } catch (e) {} return; }
    var r = voiceRec = new SpeechRec();
    r.lang = navigator.language || 'it-IT';
    r.interimResults = false;
    r.maxAlternatives = 1;
    var got = false;
    r.onresult = function (e) { got = true; voiceGot(e.results[0][0].transcript); };
    r.onerror = function (e) {
      got = true;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Per cercare a voce serve il permesso del microfono');
      else if (e.error !== 'aborted') toast('Non ho sentito bene, riprova');
    };
    r.onend = function () { voiceRec = null; voiceMic(false); if (!got) toast('Non ho sentito niente, riprova'); };
    try { r.start(); voiceMic(true); toast('Parla adesso: dimmi cosa cerchi'); } catch (e) { voiceRec = null; voiceMic(false); }
    return;
  }
  var q = document.getElementById('q');
  if (q) q.focus();
  toast('Apri la tastiera con OK, poi tieni premuto il tasto del microfono sul telecomando e di\' cosa cerchi');
}
function voiceGot(text) {
  text = String(text || '').trim();
  voiceMic(false);
  if (!text) return;
  cache.searchQuery = text;
  cache.voiceFocus = true;
  if (currentHash === '#/search' && cache.searchRun) {
    cache.searchRun(text);
    cache.voiceFocus = false;
    var c = document.querySelector('#results .card.f');
    if (c) c.focus();
  } else location.hash = '#/search';
}
// Il testo detto, dall'app Android (err: 1 annullato, 2 non disponibile)
window.bpVoice = function (text, err) {
  voiceMic(false);
  if (String(text || '').trim()) return voiceGot(text);
  if (err === 2) toast('La ricerca vocale non è disponibile su questo dispositivo');
  else if (err !== 1) toast('Non ho sentito bene, riprova');
};
// Tasto «Cerca» del telecomando (app Android): apre Cerca e ascolta
window.bpVoiceKey = function () {
  if (player || !currentHash || currentHash === '#/login') return;
  closeModal();
  if (currentHash === '#/search') voiceStart();
  else { cache.voiceOnOpen = true; location.hash = '#/search'; }
};
// «Ok Google, cerca X su BunkerPlex»: l'app tiene da parte la frase finche' si e' entrati
function voicePending() {
  if (!APP || typeof tvApp.voiceTake !== 'function' || currentHash === '#/login') return;
  var q = '';
  try { q = tvApp.voiceTake() || ''; } catch (e) { return; }
  if (q) voiceGot(q);
}
window.bpVoiceIntent = voicePending;

async function search() {
  var res = await Promise.all([cached('/movies'), cached('/shows'), cached('/collections')]);
  var all = res[2].concat(res[0], res[1]).map(function (x) {
    return { x: x, hay: norm([x.title, x.original_title, x.year, x.director, (x.actors || []).join(' '), (x.genres || []).join(' ')].join(' ')) };
  });
  return {
    html: '<div class="page"><div class="toolbar"><h1>Cerca</h1></div>' +
      '<div class="searchbox" style="margin-top:1rem"><input class="field f" id="q" data-key="search-input" autocomplete="off" aria-label="Cerca" ' +
      'placeholder="Titolo, regista, attore, genere o anno" value="' + esc(cache.searchQuery) + '">' +
      (voiceKind() ? '<button class="btn f micbtn" id="micbtn" data-act="voice" data-key="search-voice" aria-label="Cerca a voce" title="Cerca a voce">' + IC.mic + '</button>' : '') +
      '</div><div id="results"></div></div>',
    mount: function () {
      var input = document.getElementById('q'), out = document.getElementById('results');
      function run() {
        cache.searchQuery = input.value;
        var terms = norm(input.value).split(/\s+/).filter(Boolean);
        if (!terms.length) {
          var genres = topGenres(all);
          chunk = null;
          out.innerHTML = genres.length
            ? '<div class="browse"><h2>Oppure sfoglia per genere</h2>' + genres.map(function (g) {
                return '<button class="chip f" data-act="searchfor" data-arg="' + esc(g) + '" data-key="sg-' + esc(g) + '">' + esc(g) + '</button>';
              }).join('') + '</div>'
            : '<div class="empty"><p>Puoi cercare un titolo, una collezione, un regista, un attore, un genere o un anno, in tutte le raccolte.</p></div>';
          return;
        }
        var found = all.filter(function (e) {
          return terms.every(function (t) { return e.hay.indexOf(t) >= 0; });
        }).map(function (e) { return e.x; });
        out.innerHTML = found.length
          ? gridHtml(found, 'search', focusMemory[location.hash]).replace(' data-autofocus', '')
          : '<div class="empty"><p>Nessun risultato per «' + esc(input.value) + '».</p>' +
            (reqOn() ? '<div class="actions"><button class="btn f" data-act="reqfind" data-key="reqfind">Chiedilo a tutti</button></div>' : '') + '</div>';
      }
      cache.searchRun = function (text) { input.value = text; run(); };
      // Si cerca quando si smette di scrivere per un attimo, non a ogni lettera:
      // con tutto il catalogo da ridisegnare la tastiera della TV andava a scatti
      var typing = 0;
      input.addEventListener('input', function () { clearTimeout(typing); typing = setTimeout(run, 140); });
      run();
      // Arrivati qui con la voce: il fuoco sul primo risultato (dopo quello messo da render)
      if (cache.voiceFocus) {
        cache.voiceFocus = false;
        setTimeout(function () { var c = out.querySelector('.card.f'); if (c) c.focus(); }, 0);
      }
      // Arrivati qui col tasto «Cerca» del telecomando: si parla subito
      if (cache.voiceOnOpen) {
        cache.voiceOnOpen = false;
        setTimeout(voiceStart, 300);
      }
    }
  };
}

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
    if (JSON.stringify(C.mp) !== was) { lastHtml = ''; render(); }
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

// Impostazioni → Catalogo: le schede si aggiornano da sole, e qui si vede come procede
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
  // Profilo bambini: niente impostazioni ne' raccolte nuove nel menu
  document.body.classList.toggle('kids', kidsNow());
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
  var href = hasWatchers() || kidsNow() ? '#/chi' : '#/settings/account';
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
  return Promise.all([api('/info'), loadLibs(true), api('/update').catch(function () { return null; }),
    api('/sharing').catch(function () { return null; })]);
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

// Una riga della panoramica: area, nome, a cosa serve, com'e' adesso
function settingsRows(i, u, sh) {
  var rows = [];
  var s = syncState();
  if (auth && auth.user && auth.user.linked) {
    rows.push({ area: 'account', face: auth.user.name, label: auth.user.name,
      desc: auth.user.admin ? 'Il tuo account · amministratore' : 'Il tuo account', value: s.text, state: s.state });
  } else if (auth && auth.user) {
    rows.push({ area: 'account', face: auth.user.name, label: auth.user.name,
      desc: 'Su questo PC, senza account', value: auth.cloud ? 'Entra con un account' : s.text, state: '' });
  }
  // Dal telefono o dal PC: la TV mostra un codice, qui si scrive (anche Samsung e LG)
  if (auth && auth.user && (!guestHere() || CENTRAL) && !TVLOGIN) {
    rows.push({ area: 'tvlink', href: '#/tv', label: 'Collega una TV', desc: 'Scrivi il codice che vedi sulla TV, anche Samsung e LG', value: '', state: '' });
  }
  var off = 0, films = 0, series = 0, away = 0;
  libs.forEach(function (l) {
    films += l.movies || 0;
    series += l.shows || 0;
    (l.folders || []).forEach(function (f) { if (!f.online) off++; });
    if (l.mine !== false) away += (l.missing || []).length;
  });
  rows.push({ area: 'libraries', label: 'Raccolte',
    desc: away ? (away === 1 ? 'Una cartella sta su un altro PC' : away + ' cartelle stanno su altri PC') : 'Sezioni del menu e cartelle',
    value: off ? (off === 1 ? 'Una cartella offline' : off + ' cartelle offline')
      : (libs.length ? String(libs.length) : 'Nessuna raccolta'),
    state: off || !libs.length ? 'warn' : '' });
  rows.push({ area: 'catalog', label: 'Schede e sottotitoli',
    desc: films + ' film · ' + series + ' serie · ' + i.episodes + ' episodi',
    value: i.scanning ? 'Lettura…' : (i.tmdb ? 'Attive' : 'Non attive'),
    state: i.scanning ? '' : (i.tmdb ? '' : 'warn') });
  if (sh) {
    var pending = sh.accounts.filter(function (a) { return !a.approved; }).length;
    shareRequests = pending;
    markRequests();
    var asks = pending + (i.friend_requests || 0);
    var online = friends.filter(function (f) { return f.online !== false; }).length;
    rows.push({ area: 'friends', label: 'Condivisione', desc: 'Condivisione delle tue raccolte',
      value: asks ? (asks === 1 ? '1 richiesta' : asks + ' richieste')
        : friends.length ? online + ' di ' + friends.length + ' online'
        : (sh.on ? 'Attiva' : ''),
      state: asks ? 'warn' : '' });
  }
  rows.push({ area: 'pcs', label: 'Rete e indirizzi', desc: 'Come si raggiunge questo server, in casa e fuori',
    value: i.devices_full ? 'Troppi dispositivi' : '', state: i.devices_full ? 'warn' : '' });
  if (i.updated) rows.push({ area: 'news', href: '#/news', label: 'Novità', desc: 'Cosa porta l\'ultimo aggiornamento', value: '', state: '' });
  if (auth && auth.cloud && auth.user) rows.push({ area: 'logout', act: 'logout', label: 'Esci', desc: '', value: '', state: '' });
  if (noticesLinked() && !TV) {
    rows.push({ area: 'notices', label: 'Notifiche', desc: 'Avvisi su telefono e tablet', value: '', state: '' });
  }
  if (adminHere()) {
    rows.push({ area: 'admin', label: 'Amministrazione', desc: 'Utenti, accessi, server e rete', value: '', state: '' });
  }
  // Aggiornamenti del server, con la sua versione (l'app Android ha la sua riga, sotto)
  var srvWarn = !!(u && u.enabled && (u.error || u.access === false || u.available || u.phase));
  rows.push({ area: 'updates', label: updatesLabel(),
    desc: 'Il server BunkerPlex sul PC · versione ' + serverVer(i),
    value: !(u && u.enabled) ? serverVer(i)
      : u.error || u.access === false ? 'Da controllare' : (u.phase ? 'In corso' : (u.available ? 'Disponibile' : 'Aggiornato')),
    state: srvWarn ? 'warn' : (u && u.enabled ? 'ok' : '') });
  // Questo dispositivo: come arriva al server (locale / online), la visione e l'app
  var k = hereReach();
  rows.push({ area: 'device', label: 'Collegamento e visione',
    desc: (REACH[k] ? 'Server ' + REACH[k].how + ' · ' : '') + 'animazioni e locandine' +
      (TV ? ' · app sul telefono' : phoneTvOk() ? ' · installa sulla TV' : ''),
    value: '', tag: reachTag(k), state: '' });
  if (APP) {
    var tvOld = appOld(i);
    rows.push({ area: 'app', label: appLabel(), desc: 'L\'app installata qui · versione ' + appVer(),
      value: tvOld ? 'Da aggiornare' : (appLatest(i).code ? 'Aggiornata' : ''), state: tvOld ? 'warn' : '' });
  }
  if (TIZEN_APP) {
    rows.push({ area: 'app', label: appLabel(), desc: 'L\'app installata qui · versione ' + tzVersion(),
      value: tzOld() ? 'Da aggiornare' : (tzLatest.version ? 'Aggiornata' : ''), state: tzOld() ? 'warn' : '' });
  }
  if (!APP && !TIZEN_APP) {
    rows.push({ area: 'apps', label: 'App per TV e telefono',
      desc: 'Da questo server: installa sulla TV, app sul telefono', value: '', state: '' });
  }
  if (guestHere()) {
    // Ospite: niente voci del server dell'amico; gli amici sono quelli dell'account
    var serverOnly = ['libraries', 'catalog', 'pcs', 'updates', 'friends'];
    rows = rows.filter(function (r) { return serverOnly.indexOf(r.area) < 0; });
    if (CENTRAL) {
      var asked = (C.friends || []).filter(function (f) { return f.status === 'received'; }).length;
      rows.push({ area: 'friends', label: 'Utenti e privacy', desc: 'Chi condivide i server e cosa mostri agli altri',
        value: asked ? (asked === 1 ? '1 richiesta' : asked + ' richieste') : '', state: asked ? 'warn' : '' });
    }
  }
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

// ---------------------------------------------------------------- App sulla TV dal PC (adb)
// Il server cerca le TV di casa con il debug acceso, si collega e installa l'app
// con un clic (server/tvinstall.py). Il pannello si aggiorna da solo mentre lavora.
var tvPoll = null;

function tvStateText(d, t) {
  var busy = t.phase && t.target === d.serial;
  if (busy) return '<span class="nodot">' + (t.step === 'confirm' ? 'In attesa di conferma sulla TV…' : t.step === 'install' ? 'Installo l\'app…' : 'Mi collego…') + '</span>';
  if (d.state === 'unauthorized') return '<span class="nodot">In attesa di conferma sulla TV</span>';
  if (d.state === 'offline' || d.state === 'found') return 'Debug acceso, non ancora collegata';
  if (!d.installed) return 'Collegata · BunkerPlex non installata';
  if (t.apk_version && d.installed < t.apk_version) return '<span class="nodot">Collegata · app da aggiornare</span>';
  return '<span class="okdot">Collegata · app aggiornata</span>';
}

function tvDeviceRow(d, t, many) {
  var label = d.name || 'TV o dispositivo Android';
  var btn = '';
  if (!t.phase) {
    var again = d.state === 'device' && d.installed && !(t.apk_version && d.installed < t.apk_version);
    btn = '<button class="btn' + (again ? '' : ' primary') + ' f" data-act="tvinstall" data-arg="' + esc(d.serial) + '" data-key="tvi-' + esc(d.ip) + '">' +
      (again ? 'Reinstalla' : (d.installed ? 'Aggiorna l\'app' : (many && d.state !== 'device' ? 'Installa su questa' : 'Installa l\'app'))) + '</button>';
  }
  return '<dt>' + esc(label) + '<small class="num">' + esc(d.ip) + '</small></dt><dd>' + tvStateText(d, t) +
    (btn ? '<div class="actions" style="justify-content:flex-end;margin-top:.4rem">' + btn + '</div>' : '') + '</dd>';
}

// I passi, con quello di adesso in evidenza
var TV_STEPS = [['debug', 'Debug acceso sulla TV'], ['scan', 'Cerco le TV'], ['choose', 'Scegli la TV'],
  ['confirm', 'Conferma sulla TV'], ['install', 'Installo l\'app'], ['done', 'Fatto']];

function tvSteps(t) {
  var step = t.step || 'debug';
  if (step === 'connect') step = 'confirm';
  var now = TV_STEPS.map(function (x) { return x[0]; }).indexOf(step);
  if (now < 0) now = 0;
  var failed = !!t.error && !t.phase;
  return '<ol class="tvsteps">' + TV_STEPS.map(function (x, n) {
    var cls = n < now || step === 'done' ? 'done' : (n === now ? (failed ? 'now fail' : 'now') : '');
    return '<li class="' + cls + '"><span>' + (n < now || step === 'done' ? '✓' : n + 1) + '</span>' + esc(x[1]) + '</li>';
  }).join('') + '</ol>';
}

// Il racconto di quello che succede. Le righe "dbg" sono i comandi adb con la
// risposta esatta: piccole e grigie, ma visibili, e finiscono in «Copia il log».
function tvLog(t) {
  var log = t.log || [];
  if (!log.length) return '';
  return '<div class="tvlog" role="log" aria-live="polite">' + log.map(function (l) {
    var d = new Date(l.at * 1000);
    var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
    if (l.kind === 'sep') return '<div class="sep"><time class="num">' + hh + '</time>' + esc(l.text) + '</div>';
    return '<div class="' + esc(l.kind) + '"><time class="num">' + hh + '</time><span>' + esc(l.text) + '</span></div>';
  }).join('') + (t.phase ? '<div class="wait spin"><time></time>…</div>' : '') + '</div>';
}

// Il riquadro grande: cosa fare adesso
function tvNow(t, devs) {
  var msg = '', cls = '';
  if (t.phase && t.step === 'confirm') {
    cls = 'wait';
    msg = '<b>Guarda la TV</b>: è comparsa la richiesta «Consentire il debug?». Metti la spunta su <b>Consenti sempre da questo computer</b> e premi <b>OK</b> col telecomando.' +
      '<p class="tvnohint"><small><b>Sulla TV non compare niente?</b> Premi il tasto <b>Home</b> del telecomando: su alcune TV (per esempio TCL) la richiesta si vede solo dalla schermata Home. ' +
      'Se ancora niente, premi «Interrompi»; sulla TV, in Opzioni sviluppatore, scegli <b>Revoca autorizzazioni debug USB</b>, spegni e riaccendi <b>Debug USB</b> e riprova, ' +
      'oppure usa <b>Debug wireless</b> con il codice (passi in fondo).</small></p>';
  } else if (t.phase) {
    cls = 'busy';
    msg = esc(t.message || 'Un attimo…');
  } else if (t.error === 'INCOMPATIBILE') {
    cls = 'err';
    msg = 'Sulla TV c\'è una BunkerPlex con una firma diversa (compilata su un altro PC): va tolta prima di mettere questa. Il server della TV andrà riscelto (lo trova da solo).' +
      '<div class="actions"><button class="btn primary f" data-act="tvreplace" data-arg="' + esc(t.target) + '" data-key="tvreplace">Togli quella e installa</button></div>';
  } else if (t.error) {
    cls = 'err';
    msg = esc(t.error);
  } else if (t.step === 'done') {
    cls = 'ok';
    msg = 'Fatto: BunkerPlex è installata e si è aperta sulla TV. Da qui in poi si aggiorna da sola.';
  } else if (t.step === 'choose' && devs.length > 1) {
    cls = 'wait';
    msg = 'Ho trovato <b>' + devs.length + ' TV</b>. Scegli qui sotto su quale installare l\'app: il nome o l\'indirizzo lo trovi sulla TV in Impostazioni → Rete.';
  } else if (t.step === 'install') {
    cls = 'ok';
    msg = 'TV collegata: premi <b>Installa l\'app</b> qui sotto.';
  } else if (t.scanned_at && !devs.length) {
    cls = 'err';
    msg = 'Nessuna TV con il debug acceso. Segui i passi qui sotto, poi premi di nuovo <b>Cerca le TV</b>, oppure scrivi l\'indirizzo della TV.';
  } else {
    msg = 'Accendi il debug sulla TV (passi qui sotto, una volta sola), poi premi <b>Cerca le TV</b>.';
  }
  if (t.phase) {
    msg += '<div class="actions"><button class="btn f" data-act="tvcancel" data-key="tvcancel">Interrompi</button></div>';
  }
  return '<div class="tvnow ' + cls + '">' + msg + '</div>';
}

function tvGuide() {
  return '<details class="tvguide"' + '><summary class="f" data-key="tvguide">Come si accende il debug sulla TV (una volta sola)</summary>' +
    '<ol class="steps">' +
    '<li><b>Google TV / Android TV</b>: Impostazioni → Sistema → Info → premi 7 volte su <b>Build del sistema operativo Android TV</b> (compare «Ora sei uno sviluppatore»)</li>' +
    '<li>torna in Impostazioni → Sistema → <b>Opzioni sviluppatore</b> e attiva <b>Debug USB</b> (se c\'è, anche <b>Debug di rete</b> / <b>ADB in rete</b>)</li>' +
    '<li><b>Fire TV</b>: Impostazioni → La mia Fire TV → Informazioni → premi 7 volte sul nome del dispositivo, poi Opzioni sviluppatore → <b>Debug ADB</b> attivo. Vanno tutte le Fire TV con Fire OS; non le più nuove con Vega OS (Fire TV Stick 4K Select e gli Stick 2026: in Informazioni la versione inizia con 1 o 2), che non accettano app da fuori dallo store</li>' +
    '<li>porta la TV sulla <b>schermata Home</b> (su alcune TV la richiesta compare solo lì), premi <b>Cerca le TV</b> qui sotto; quando la TV chiede «Consentire il debug?» metti la spunta su <b>Consenti sempre</b> e premi <b>OK</b></li></ol>' +
    '<p><small>Se la TV ha solo <b>Debug wireless</b> (con codice di associazione): aprilo, scegli «Associa dispositivo con codice» e scrivi qui sotto indirizzo:porta e codice che mostra.</small></p>' +
    '<div class="tvpair"><input class="field f num" id="tvpairaddr" data-key="tvpairaddr" placeholder="192.168.1.180:37123">' +
    '<input class="field f num" id="tvpaircode" data-key="tvpaircode" inputmode="numeric" maxlength="6" placeholder="Codice" data-enter="tvpair">' +
    '<button class="btn f" data-act="tvpair" data-key="tvpair">Associa</button></div>' +
    '<p><small>Dopo l\'associazione scrivi nel campo «Indirizzo della TV» l\'indirizzo:porta di «Debug wireless» (non quello del codice) e premi Collega.</small></p></details>';
}

function tvPanelBody(t) {
  if (!t) return '<p>Il server non risponde in questo momento.</p>';
  if (!t.apk) return '<p>Sul PC non c\'è ancora l\'app da installare: arriva con il prossimo aggiornamento.</p>';
  var devs = t.devices || [];
  var html = '<p>Con il debug acceso sulla TV, il PC installa e aggiorna l\'app da solo: niente Downloader né chiavette.</p>' +
    tvSteps(t) + tvNow(t, devs);
  if (devs.length) {
    html += '<dl class="kv">' + devs.map(function (d) { return tvDeviceRow(d, t, devs.length > 1); }).join('') + '</dl>';
  }
  html += '<div class="actions" style="margin-top:.8rem"><button class="btn' + (devs.length ? '' : ' primary') + ' f" data-act="tvscan" data-key="tvscan"' + (t.phase ? ' disabled' : '') + '>' +
    (t.scanned_at ? 'Cerca di nuovo' : 'Cerca le TV') + '</button>' +
    '<input class="field f num tvaddr" id="tvaddr" data-key="tvaddr" placeholder="Indirizzo della TV, es. 192.168.1.180" data-enter="tvconnect">' +
    '<button class="btn f" data-act="tvconnect" data-key="tvconnect"' + (t.phase ? ' disabled' : '') + '>Collega</button></div>';
  if ((t.log || []).length) {
    html += '<div class="tvlogtitle"><h3>Cosa sta succedendo</h3>' +
      '<button class="btn f" data-act="tvcopylog" data-key="tvcopylog" title="Tutto il registro, con versioni e risposte di adb: incollalo a chi ti aiuta">Copia il log</button></div>' + tvLog(t);
  }
  return html + tvGuide();
}

function tvNeedsPoll(t) {
  return t && (t.phase || (t.devices || []).some(function (d) { return d.state === 'unauthorized'; }));
}

function tvShow(t) {
  var el = document.getElementById('tvpanel');
  if (!el) { clearTimeout(tvPoll); tvPoll = null; return; }
  // Non si perde quello che si sta scrivendo nei campi
  var keep = {};
  ['tvaddr', 'tvpairaddr', 'tvpaircode'].forEach(function (id) { var i = document.getElementById(id); if (i) keep[id] = i.value; });
  var open = !!el.querySelector('details[open]');
  var focused = document.activeElement && document.activeElement.getAttribute('data-key');
  el.innerHTML = '<h2>Installa sulla TV dal PC</h2>' + tvPanelBody(t);
  Object.keys(keep).forEach(function (id) { var i = document.getElementById(id); if (i) i.value = keep[id]; });
  if (open) { var dt = el.querySelector('details'); if (dt) dt.open = true; }
  if (focused) { var f = el.querySelector('[data-key="' + focused + '"]'); if (f && !f.disabled) f.focus(); }
  var lg = el.querySelector('.tvlog'); if (lg) lg.scrollTop = lg.scrollHeight;
  clearTimeout(tvPoll);
  tvPoll = tvNeedsPoll(t) ? setTimeout(tvRefresh, 2000) : null;
}

function tvRefresh() {
  return api('/tv').then(tvShow, function () { tvShow(null); });
}

function tvSend(path, body) {
  return post('/tv/' + path, body).then(tvShow, function (e) { toast(e.message); });
}

async function tvPanel() {
  var t = await api('/tv').catch(function () { return null; });
  setTimeout(function () { if (tvNeedsPoll(t)) tvShow(t); }, 0);
  return '<div class="panel" id="tvpanel"><h2>Installa sulla TV dal PC</h2>' + tvPanelBody(t) + '</div>';
}

// ---------------------------------------------------------------- App sulle TV Samsung dal PC (sdb)
// Le Samsung (Tizen) non prendono l'APK: il server installa l'app Tizen con la
// Modalita' sviluppatore della TV (server/samsunginstall.py). Senza installare
// niente, BunkerPlex si usa comunque dal browser della TV.
var ssPoll = null;

function ssRow(tv, t, pc) {
  var name = tv.name || 'TV Samsung';
  var state, btn = '';
  if (t.phase && t.target === tv.ip) state = '<span class="nodot">' + esc(t.message || 'Un attimo…') + '</span>';
  else if (!tv.dev) state = '<span class="nodot">Modalità sviluppatore spenta</span>';
  else if (pc && tv.dev_ip && tv.dev_ip !== pc) state = '<span class="nodot">IP del PC host sulla TV: <span class="num">' + esc(tv.dev_ip) + '</span>, deve essere <span class="num">' + esc(pc) + '</span></span>';
  else if (tv.installed) state = '<span class="okdot">App installata</span>';
  else state = 'Pronta per l\'app';
  if (!t.phase && tv.dev) {
    btn = '<div class="actions" style="justify-content:flex-end;margin-top:.4rem"><button class="btn' + (tv.installed ? '' : ' primary') +
      ' f" data-act="ssinstall" data-arg="' + esc(tv.ip) + '" data-key="ssi-' + esc(tv.ip) + '">' + (tv.installed ? 'Reinstalla' : 'Installa l\'app') + '</button></div>';
  }
  return '<dt>' + esc(name) + '<small class="num">' + esc((tv.model ? tv.model + ' · ' : '') + tv.ip + (tv.duid ? ' · DUID ' + tv.duid : '')) +
    '</small></dt><dd>' + state + btn + '</dd>';
}

function ssBody(t) {
  if (!t) return '<p>Il server non risponde in questo momento.</p>';
  var pc = t.pc || '';
  var tvs = t.tvs || [];
  var html = '<p>Le Samsung non hanno Android. BunkerPlex si usa già dal <b>browser della TV</b> (Internet), senza installare niente; ' +
    'l\'app aggiunge l\'icona tra le App e il PC la installa da qui.</p>' +
    '<ol><li>Sulla TV apri <b>App</b>, scrivi <b>1 2 3 4 5</b> col telecomando e accendi <b>Modalità sviluppatore</b>. ' +
      'Come <b>IP del PC host</b> scrivi <b class="num">' + esc(pc || 'l\'IP di questo PC') + '</b>, poi spegni e riaccendi la TV.</li>' +
    '<li>Cerca la TV qui sotto e premi <b>Installa l\'app</b>.</li></ol>' +
    '<p class="kvnote">Lascia sulla TV questo IP del PC host: così l\'app si aggiorna anche dalla TV stessa (Impostazioni → App TV → Aggiorna l\'app).</p>';
  if (t.phase && !t.target) html += '<p class="nodot">' + esc(t.message || 'Cerco…') + '</p>';
  else if (t.error) html += '<p class="nodot">' + esc(t.error) + '</p>';
  else if (t.step === 'done') html += '<p class="okdot">' + esc((t.log || []).slice(-1)[0] ? t.log.slice(-1)[0].text : 'Fatto') + '</p>';
  if (tvs.length) html += '<dl class="kv">' + tvs.map(function (tv) { return ssRow(tv, t, pc); }).join('') + '</dl>';
  else if (t.scanned_at && !t.phase) html += '<p>Nessuna TV Samsung trovata nella rete di casa: controlla che sia accesa e sulla stessa rete del PC.</p>';
  html += '<div class="actions" style="margin-top:.8rem">' +
    (t.phase ? '<button class="btn f" data-act="sscancel" data-key="sscancel">Interrompi</button>'
      : '<button class="btn' + (tvs.length ? '' : ' primary') + ' f" data-act="ssscan" data-key="ssscan">' + (t.scanned_at ? 'Cerca di nuovo' : 'Cerca le TV Samsung') + '</button>' +
        '<input class="field f num tvaddr" id="ssaddr" data-key="ssaddr" placeholder="Indirizzo della TV, es. 192.168.1.180" data-enter="ssaddrgo">' +
        '<button class="btn f" data-act="ssaddrgo" data-key="ssaddrgo">Installa</button>') + '</div>';
  if ((t.log || []).length) html += '<div class="tvlogtitle"><h3>Cosa sta succedendo</h3></div>' + tvLog(t);
  html += '<p class="kvnote">Le TV più nuove (dal 2024 circa) possono rifiutare l\'app: vogliono un certificato Samsung fatto per loro. ' +
    'Il browser della TV va bene con tutte.</p>';
  return html;
}

function ssShow(t) {
  var el = document.getElementById('sspanel');
  if (!el) { clearTimeout(ssPoll); ssPoll = null; return; }
  var addr = document.getElementById('ssaddr');
  var keep = addr ? addr.value : '';
  var focused = document.activeElement && document.activeElement.getAttribute('data-key');
  el.innerHTML = '<h2>Installa sulla TV Samsung dal PC</h2>' + ssBody(t);
  addr = document.getElementById('ssaddr');
  if (addr) addr.value = keep;
  if (focused) { var f = el.querySelector('[data-key="' + focused + '"]'); if (f && !f.disabled) f.focus(); }
  var lg = el.querySelector('.tvlog'); if (lg) lg.scrollTop = lg.scrollHeight;
  clearTimeout(ssPoll);
  ssPoll = t && t.phase ? setTimeout(function () { api('/tv/samsung').then(ssShow, function () { ssShow(null); }); }, 1500) : null;
}

function ssSend(path, body) {
  return post('/tv/samsung/' + path, body).then(ssShow, function (e) { toast(e.message); });
}

async function samsungPanel() {
  var t = await api('/tv/samsung').catch(function () { return null; });
  setTimeout(function () { if (t && t.phase) ssShow(t); }, 0);
  return '<div class="panel" id="sspanel"><h2>Installa sulla TV Samsung dal PC</h2>' + ssBody(t) + '</div>';
}

// Indirizzi del PC, ognuno dove serve: quello di casa in «App per TV e telefono»
// (lo usano TV e telefoni), quelli da fuori casa in «PC e dispositivi»
function lanPanel(n) {
  if (!n) return '';
  return '<div class="panel"><h2>Indirizzo di questo PC</h2><dl class="kv">' +
    '<dt>IP privato ' + reachTag('lan') + '<small>nella rete di casa: lo usano TV e telefoni</small></dt><dd class="num">' +
      (n.private ? esc(n.private) + '<small>porta ' + n.port + '</small>' : '<span class="nodot">non lo conosco ancora</span><small>rilancia «Installa BunkerPlex»</small>') + '</dd>' +
    '</dl></div>';
}

function networkPanel(n) {
  if (!n) return '';
  return '<div class="panel" id="addresses"><h2>Indirizzi per fuori casa ' + reachTag('net') + '</h2><dl class="kv">' +
    '<dt>Per gli altri utenti<small>da fuori casa, solo la porta ' + n.friends_port + '</small></dt><dd class="num">' +
      (n.tailnet ? esc(n.tailnet) + '<small>Tailscale integrato</small>'
        : n.friends_open ? esc(n.public) + '<small>porta aperta sul router</small>'
        : '<span class="nodot">nessun accesso da fuori</span><small>si accende in Condivisione</small>') + '</dd>' +
    '<dt>Per i tuoi dispositivi fuori casa<small>dal browser, con Tailscale acceso sul dispositivo</small></dt><dd class="num">' +
      (n.tailscale ? esc(n.tailscale) + '<small>porta ' + n.port + '</small>'
        : '<span class="nodot">Tailscale non installato sul computer</span><small>l\'app non ne ha bisogno</small>') + '</dd>' +
    '</dl><p class="kvnote">Non aprire mai la ' + n.port + ' sul router: è solo per la rete di casa e per i tuoi dispositivi su Tailscale. ' +
    'L\'app BunkerPlex fuori casa non ne ha bisogno: raggiunge gli altri server e i tuoi PC da sola.</p></div>';
}

// I gruppi della Panoramica, come nelle impostazioni dei telefoni: poche righe per
// gruppo, ognuna con piastrella colorata, nome, una riga di spiegazione e lo stato.
// Gruppi che non si mescolano (vedi settingsAreas): l'account (con amici e
// amministrazione), il server aperto (con locale / online), questo dispositivo e gli altri.
var SGROUPS = [['account', ['account', 'tvlink', 'friends', 'admin']],
  ['server', ['libraries', 'catalog', 'pcs', 'updates', 'news']],
  ['device', ['device', 'app', 'notices']], ['others', ['apps']], ['', ['logout']]];

function srowHtml(r, first) {
  var inner = (r.face ? face(r.face, 'mid') : stile(r.area)) +
    '<span class="stext"><b>' + esc(r.label) + '</b>' + (r.desc ? '<small>' + esc(r.desc) + '</small>' : '') + '</span>' +
    (r.tag ? '<span class="sval">' + r.tag + '</span>'
      : r.value ? '<span class="sval' + (r.state ? ' ' + r.state : '') + '">' + esc(r.value) + '</span>' : '');
  // Una riga che fa qualcosa (Esci) e' un pulsante, senza freccia
  if (r.act) {
    return '<button class="srow f act-' + r.area + '"' + (first ? ' data-autofocus' : '') + ' data-act="' + r.act + '" data-key="srow-' + r.area + '">' + inner + '</button>';
  }
  return '<a class="srow f' + (r.face ? ' lead' : '') + '"' + (first ? ' data-autofocus' : '') + ' href="' + (r.href || '#/settings/' + r.area) + '" data-key="srow-' + r.area + '">' +
    inner + CHEVRON + '</a>';
}

// Telefono: le due colonne non ci stanno, l'elenco e' una pagina a se'
function settingsPhone() {
  return !TVLOOK && !!(window.matchMedia && matchMedia('(max-width: 720px)').matches);
}

async function settings() {
  // TV e PC: niente pagina iniziale, subito le due colonne sull'ultima area aperta
  if (!settingsPhone()) {
    var areas = settingsAreas();
    var last = cache.settingsArea;
    if (!areas.some(function (a) { return a[0] === last; })) last = areas.length ? areas[0][0] : 'device';
    location.replace('#/settings/' + last);
    return '';
  }
  var res = await settingsData();
  var rows = settingsRows(res[0], res[2], res[3]);
  var byArea = {};
  rows.forEach(function (r) { byArea[r.area] = r; });
  // Cosa va sistemato si vede nella sua riga (stato in giallo): niente doppioni in cima
  var acc = byArea.account;
  if (acc) byArea.account = { area: 'account', face: acc.face, label: acc.label,
    desc: acc.desc + (acc.value ? ' · ' + acc.value : ''), value: '', state: acc.state };
  var html = '';
  var first = true;
  SGROUPS.forEach(function (g) {
    var list = g[1].map(function (a) { return byArea[a]; }).filter(Boolean);
    if (!list.length) return;
    html += '<section class="sblock">' + (g[0] ? '<h2 class="shead sgh ' + g[0] + '">' + groupHead(g[0]) + '</h2>' : '') + '<div class="sgroup">' +
      list.map(function (r) { var h = srowHtml(r, first); first = false; return h; }).join('') + '</div></section>';
  });
  return '<div class="page settings"><div class="soverview">' +
    '<h1 class="stitle">Impostazioni</h1>' + html + '</div></div>';
}

// Sottotitoli da internet (Subdl + OpenSubtitles): un riquadro di «Schede e sottotitoli».
// Funzionano da soli con le chiavi comuni del servizio; l'account OpenSubtitles e' facoltativo.
function subsPanel(i, inAccount) {
  var own = i.subs_user || i.subs_own;
  return '<div class="panel" id="subtitles"><h2>Sottotitoli da internet</h2>' +
    '<p>' + (i.subs_online
      ? dot(true) + ' Attivi, non devi fare niente: durante un film apri Opzioni → «Cerca sottotitoli su internet».'
      : 'Non ancora attivi su questo server: si accendono da soli appena il server è collegato al tuo account.') + '</p>' +
    (i.subs_online && loadSubsQuota() === undefined ? '<div id="subsquota" class="subsquota"><p>Controllo quanti se ne possono scaricare oggi…</p></div>' : '') +
    '<details class="tvguide" id="osaccount"' + (own ? ' open' : '') + '><summary class="f" data-key="osacct">Hai un account OpenSubtitles? (facoltativo)</summary>' +
    '<p>Non serve, ma resta una seconda fonte in più. Con un account gratuito (anche nuovo, su <b>opensubtitles.com</b>) scrivi qui nome e password: scarichi 20 sottotitoli al giorno solo per te. ' +
      (inAccount ? 'Restano nel tuo account: li ritrovi su ogni PC dove entri.' : 'Restano solo su questo PC.') +
      (TV ? ' È più comodo farlo dal PC: apri <b>http://' + esc(location.host) + '</b> nel browser.' : '') + '</p>' +
    '<label class="flabel" for="osuser">Nome utente</label>' +
    '<input class="field f" style="margin-bottom:1rem" id="osuser" data-key="osuser" autocomplete="off" value="' + esc(i.subs_user || '') + '">' +
    '<label class="flabel" for="ospass">Password</label>' +
    '<input class="field f" style="margin-bottom:1rem" id="ospass" data-key="ospass" type="password" autocomplete="new-password" data-enter="saveos" placeholder="' +
      (i.subs_user ? 'Lascia vuoto per tenere quella di adesso' : '') + '">' +
    (i.subs_shared && !i.subs_own ? '' :
      '<label class="flabel" for="oskey">Chiave API (facoltativa)</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="oskey" data-key="oskey" autocomplete="off" placeholder="' +
        (i.subs_own ? 'Lascia vuoto per tenere quella di adesso' : 'Solo se ne hai una tua') + '">') +
    '<div class="actions"><button class="btn primary f" data-act="saveos" data-key="saveos">Salva</button>' +
      (own ? '<button class="btn danger f" data-act="saveos" data-arg="remove" data-key="osremove">Togli il mio account</button>' : '') +
    '</div></details></div>';
}

// Quanti sottotitoli si possono ancora scaricare oggi, sito per sito. Subdl finito:
// pallino rosso e si propone l'account OpenSubtitles personale (seconda fonte).
function loadSubsQuota() {
  setTimeout(function () {
    var box = document.getElementById('subsquota');
    if (!box || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    api('/subs-online-quota').then(function (r) {
      var q = (r && r.quota) || {}, rows = [], sdOut = false;
      function mark(ok) { return ok ? dot(true) : '<span class="reddot">●</span>'; }
      if (q.subdl) {
        sdOut = q.subdl.remaining === 0;
        rows.push('<li>' + mark(!sdOut) + ' <b>Subdl</b> (per tutti gli utenti di BunkerPlex): ' +
          (sdOut ? 'finiti per oggi' : 'ancora <b>' + q.subdl.remaining + '</b> su ' + q.subdl.limit + ' oggi') + '</li>');
      }
      if (q.opensubtitles) {
        var o = q.opensubtitles, oOut = o.remaining === 0;
        rows.push('<li>' + mark(!oOut) + ' <b>OpenSubtitles</b> ' + (o.account ? '(il tuo account)' : '(senza account, per la tua casa)') + ': ' +
          (oOut ? 'finiti per oggi' : typeof o.remaining === 'number' ? 'ancora <b>' + o.remaining + '</b>' + (o.limit ? ' su ' + o.limit : '') + ' oggi' : 'fino a ' + o.limit + ' al giorno') + '</li>');
      }
      box.innerHTML = rows.length ? '<ul class="quotas">' + rows.join('') + '</ul>' +
        '<p><small>I conti ripartono ogni notte all\'1:00.</small></p>' +
        (sdOut && !r.own ? '<p>' + mark(false) + ' Quelli comuni sono finiti: con un tuo account gratuito su <b>opensubtitles.com</b> (nome e password qui sotto) ne scarichi altri 20 al giorno solo per te.</p>' : '')
        : '';
      if (sdOut && !r.own) { var d = document.getElementById('osaccount'); if (d) d.open = true; }
    }, function () { box.innerHTML = ''; });
  }, 0);
}

async function settingsArea(area) {
  if (area === 'people') { cache.adminTab = 'users'; location.replace('#/settings/admin'); return ''; }
  if (area === 'admin') return adminArea();
  // Pagine accorpate: i vecchi indirizzi (link, segnalibri) portano a quelle nuove
  if (area === 'subtitles') { location.replace('#/settings/catalog'); return ''; }
  if (area === 'tvlink') { location.replace('#/tv'); return ''; }
  var res = await settingsData();
  var i = res[0];
  var inAccount = !!(auth && auth.user && auth.user.linked);
  var manyAccounts = !!(auth && auth.profiles && auth.profiles.length > 1);
  var known = SETTINGS_HIDDEN.indexOf(area) >= 0 || settingsAreas().some(function (a) { return a[0] === area; });
  if (!known) { location.replace('#/settings'); return ''; }

  if (area === 'account') return accountArea(i);
  if (area === 'notices') return noticesArea();

  if (area === 'libraries') {
    var libsHtml = libs.map(function (l) {
      var what = [l.movies ? l.movies + ' film' : '', l.shows ? l.shows + ' serie' : ''].filter(Boolean).join(' · ') || 'ancora vuota';
      var k = 'lib-' + l.id;
      if (l.mine === false) {       // raccolta di un altro account di questo PC, condivisa con te
        return '<div class="lib"><div class="head">' + avatar(l.name) +
          '<div class="name"><b>' + esc(l.name) + '</b><small>' + what + ' · condivisa da un altro account di questo PC</small></div></div></div>';
      }
      return '<div class="lib"><div class="head">' + avatar(l.name) +
        '<div class="name"><b>' + esc(l.name) + '</b><small>' + what + (manyAccounts && l.shared ? ' · la vedono anche gli altri account di questo PC' : '') + '</small></div>' +
        (manyAccounts ? '<button class="btn f" data-act="libshare" data-arg="' + l.id + ':' + (l.shared ? 0 : 1) + '" data-key="' + k + '-share">' + (l.shared ? 'Non condividere' : 'Condividi') + '</button>' : '') +
        '<a class="btn f" href="#/browse/' + l.id + '" data-key="' + k + '-add">+ Cartella</a>' +
        '<button class="btn f" data-act="refreshmenu" data-arg="' + l.id + '" data-key="' + k + '-upd">Aggiorna</button>' +
        '<a class="btn f" href="#/rename/' + l.id + '" data-key="' + k + '-ren">Rinomina</a>' +
        '<button class="btn danger f" data-act="dellib" data-arg="' + l.id + '" data-key="' + k + '-del">Elimina</button></div>' +
        (l.folders.length ? l.folders.map(function (f, n) {
          return '<div class="folder"><div class="where"><b>' + esc(f.display) + '</b><small>' +
            (f.online ? dot(true) + ' ' + f.count + ' video'
              : dot(false) + (f.moved_to ? ' il percorso è cambiato: ora la cartella è in <b>' + esc(f.moved_display) + '</b>' : ' non raggiungibile (disco scollegato?)') +
                ' · ' + f.count + ' video in catalogo') +
            '</small></div>' +
            (f.moved_to ? '<button class="btn primary f" style="margin-right:.5rem" data-act="relocate" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-m' + n + '">Usa il nuovo percorso</button>' : '') +
            '<button class="btn f" data-act="delfolder" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-f' + n + '">Togli</button></div>';
        }).join('') : (l.missing && l.missing.length ? '' : '<div class="folder"><div class="where"><small>Nessuna cartella: premi «+ Cartella».</small></div></div>')) +
        // Cartelle della raccolta che stanno su un altro PC dell'account
        (l.missing || []).map(function (m, n) {
          return '<div class="folder elsewhere"><div class="where"><b>' + esc(m) + '</b><small>Su un altro PC del tuo account: qui non la trovo</small></div>' +
            '<a class="btn f" style="margin-right:.5rem" href="#/browse/' + l.id + '?replace=' + encodeURIComponent(m) + '" data-key="' + k + '-x' + n + '">Scegli dove sta qui</a>' +
            '<button class="btn f" data-act="dropmissing" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-y' + n + '">Togli dall\'account</button></div>';
        }).join('') +
        '</div>';
    }).join('');
    var elsewhere = libs.reduce(function (sum, l) { return sum + (l.mine === false ? 0 : (l.missing || []).length); }, 0);
    var accountPanelHtml = inAccount
      ? '<div class="panel"><h2>Raccolte nel tuo account</h2>' +
        '<p>Nomi e cartelle delle tue raccolte seguono il tuo account: sugli altri PC le ritrovi già create, e le cartelle con lo stesso percorso (anche su un disco con un\'altra lettera) si collegano da sole.' +
        (elsewhere ? ' Qui ' + (elsewhere === 1 ? 'manca una cartella che sta' : 'mancano ' + elsewhere + ' cartelle che stanno') + ' su altri PC.' : '') + '</p>' +
        '<p>Se l\'elenco online non ti torna, puoi rimetterlo uguale a quello di questo PC. Visti, punti di ripresa e liste non cambiano.</p>' +
        '<div class="actions" style="margin-top:.4rem"><button class="btn danger f" data-act="pushlocal" data-key="pushlocal">Sovrascrivi l\'account con le raccolte di questo PC</button></div></div>'
      : '';
    return settingsShell('libraries', 'Raccolte',
      'Le voci del menu (Film, Serie TV…) con le cartelle di questo PC. BunkerPlex legge soltanto: non tocca mai i tuoi file.',
      '<div class="panel">' + (libsHtml || '<p>Ancora nessuna raccolta su questo PC.</p>') +
      '<div class="actions" style="margin-top:.6rem"><a class="btn primary f" href="#/newlib" data-key="new-lib">+ Aggiungi raccolta</a></div></div>' +
      accountPanelHtml);
  }

  if (area === 'catalog') {
    return settingsShell('catalog', 'Schede e sottotitoli', i.tmdb
      ? dot(true) + ' Locandine, trame, cast, generi e voti si scaricano da soli' + (i.tmdb_shared ? ' (chiave comune di BunkerPlex)' : i.tmdb_hint ? ' (chiave ' + esc(i.tmdb_hint) + ')' : '') + '.'
      : dot(false) + ' Schede non ancora attive: arrivano da sole appena il server è collegato al tuo account e a Internet.',
      '<div class="panel"><div class="stats">' +
        '<div class="stat"><b class="num">' + i.movies + '</b><span>film</span></div>' +
        '<div class="stat"><b class="num">' + i.shows + '</b><span>serie TV</span></div>' +
        '<div class="stat"><b class="num">' + i.episodes + '</b><span>episodi</span></div>' +
        (i.tmdb && i.unmatched ? '<div class="stat"><b class="num">' + i.unmatched + '</b><span>film senza scheda</span></div>' : '') +
      '</div>' +
      '<p id="scanmsg">' + scanStatus(i) + '</p>' +
      '<div class="actions" style="margin-top:0">' +
        '<button class="btn f" data-act="scan" data-key="scan">Cerca file nuovi</button>' +
        '<button class="btn f" data-act="refreshall" data-key="refreshall">Riscarica tutte le schede</button>' +
      '</div></div>' + (i.tmdb ? refreshPanel(i) : '') +
      subsPanel(i, inAccount));
  }

  // Amici: chi sono, le richieste, la qualita' dei loro video
  if (area === 'friends') {
    // Gli amici sono dell'account: con l'account (PWA centrale) sempre dal servizio,
    // che tu sia sul tuo server, su quello di un amico o senza server
    if (CENTRAL && C.token) return cFriendsArea();
    // Aperto dal server (senza Internet): gli amici sono dell'account e si vedono dall'app
    return settingsShell('friends', 'Utenti e privacy', '',
      '<div class="panel"><p>Gli altri utenti e i loro server si aprono dall\'app BunkerPlex, con il tuo account: servono Internet e l\'app (telefono, TV, computer).</p></div>');
  }

  // La condivisione di questo server: se gli amici lo vedono, con che nome, da fuori casa,
  // e come si entra senza Internet. Valgono per il server, non per l'account.
  if (area === 'sharing') {
    var af2 = await api('/account-friends').catch(function () { return null; });
    return settingsShell('sharing', 'Condivisione e accesso',
      'Chi vede le raccolte di <b>' + esc(srvLabel()) + '</b> e come ci si arriva. Lo vedono tutti gli utenti se condividi.',
      serverSharePanel(af2, res[3]) + await publicPanel() + serverAccessPanel(auth.user));
  }

  // I tuoi PC e dispositivi: gli altri PC dell'account, i posti, fuori casa, gli indirizzi
  if (area === 'pcs') {
    var three = await Promise.all([
      auth.cloud ? api('/account-friends').catch(function () { return null; }) : null,
      auth.cloud ? api('/devices').catch(function () { return null; }) : null,
      api('/network').catch(function () { return null; })]);
    // Gli altri tuoi server si aprono dall'app («Cosa guardi oggi?»), non da qui. I posti
    // nella rete servono solo al server per l'indirizzo pubblico: si vedono se sono finiti.
    return settingsShell('pcs', 'Rete e indirizzi',
      'Come si raggiunge questo server, in casa e fuori.',
      (three[1] && three[1].waiting ? devicesPanel(three[1]) : '') + awayPanel() + networkPanel(three[2]));
  }

  // Aggiornamenti del server aperto (BunkerPlex sul PC). L'app Android di questo
  // dispositivo ha la sua area («App Android» / «App TV»); la PWA non si aggiorna.
  if (area === 'updates') {
    var u = res[2];
    return settingsShell('updates', updatesLabel(), (serverUpdatesHere(u) ? 'Qui si aggiorna' : 'Lo stato di') + ' BunkerPlex sul PC <b>' + esc(srvLabel()) + '</b>: ' +
        'versione <b class="num">' + esc(serverVer(i)) + '</b>.' +
        (i.updated ? ' <a class="link f" href="#/news" data-key="upd-news">Novità dell\'ultimo aggiornamento</a>' : ''),
      (APP ? '<p class="snote">L\'' + appLabel(true) + ' di ' + (TV ? 'questa TV' : 'questo dispositivo') + ' si aggiorna a parte: ' +
        '<a class="link f" href="#/settings/app" data-key="upd-app">' + deviceTitle() + ' → ' + appLabel() + '</a>' +
        (appOld(i) ? ' <span class="nodot">(c\'è una versione nuova)</span>' : '') + '.</p>' : '') +
      (u && u.enabled ? updatePanel(u, 'Server · ' + srvLabel()) : '<div class="panel"><p>Gli aggiornamenti automatici del server non sono configurati su questo PC.</p></div>') +
      changelogPanel(u) + (u && u.can_update !== false ? await backupPanel() : '') + releasePanel());
  }

  // L'app Android installata qui (APK): versione e aggiornamento
  if (area === 'app' && TIZEN_APP) {
    return settingsShell('app', appLabel(), 'L\'app BunkerPlex installata su questa TV Samsung.', await samsungAppPanel());
  }
  if (area === 'app') {
    return settingsShell('app', appLabel(), 'L\'app BunkerPlex installata su ' + (TV ? 'questa TV' : 'questo dispositivo') + '.',
      appUpdatePanel(i));
  }

  if (area === 'apps') {
    var net = await api('/network').catch(function () { return null; });
    return settingsShell('apps', 'App per TV e telefono', 'L\'app per TV e telefoni Android arriva da questo PC e poi si aggiorna da sola.',
      await publicPanel() + installPanel() + await tvPanel() + await samsungPanel() + await apkPanel('App Android per il telefono') + lanPanel(net));
  }

  // Questo dispositivo: come arriva al server (locale / online) e preferenze di visione
  // (l'app Android ha la sua area; sulla TV anche il QR per il telefono)
  return settingsShell('device', 'Collegamento e visione', '',
    connectionPanel(i) + devicePanel() +
    (TV ? await apkPanel('App sul telefono') : '') + phoneTvPanel() + await samsungCertPanel());
}

// ---- App Samsung: versione, aggiornamento e lettore della TV ---------------------
// Un'app Samsung non puo' installarsi da sola: l'aggiornamento lo installa il server di
// casa (sdb, server/samsunginstall.py), come «Installa sulla TV Samsung dal PC». La TV
// lo accetta solo se nella sua Modalita' sviluppatore come «IP del PC host» c'e' quello
// del PC del server. L'ultima versione la dice la release samsung-tv di GitHub.
var TZ_LATEST_URL = 'https://github.com/xFra96/bunkerplex/releases/download/samsung-tv/BunkerPlex-samsung.json';
var tzLatest = { version: '', at: 0, busy: false };
function tzVersion() {
  try { return String(tizen.application.getAppInfo().version || ''); } catch (e) { return ''; }
}
function verNum(v) {
  return String(v || '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
}
function verNewer(a, b) {           // a piu' nuova di b?
  var x = verNum(a), y = verNum(b);
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
function tzCheck(force) {
  if (!TIZEN_APP || tzLatest.busy || (!force && Date.now() - tzLatest.at < 6 * 3600 * 1000)) return Promise.resolve(tzLatest);
  tzLatest.busy = true;
  return fetch(TZ_LATEST_URL + '?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (j) { tzLatest.version = String(j.version || ''); }, function () { /* si riprova piu' tardi */ })
    .then(function () { tzLatest.busy = false; tzLatest.at = Date.now(); return tzLatest; });
}
if (TIZEN_APP) setTimeout(function () { tzCheck(false); }, 4000);
function tzOld() {
  return TIZEN_APP && !!tzLatest.version && verNewer(tzLatest.version, tzVersion());
}
// L'indirizzo di questa TV nella rete di casa (per il server che la aggiorna)
function tzIp() {
  try { return String(webapis.network.getIp() || ''); } catch (e) { return ''; }
}
// Si puo' aggiornare da qui: collegati in locale a un server di cui si e' proprietari
function tzCanUpdate() {
  return TIZEN_APP && /^(pc|lan)$/.test(hereReach()) && !!(auth && auth.user) && !guestHere();
}

async function samsungAppPanel() {
  if (!TIZEN_APP) return '';
  await tzCheck(false);
  var mine = tzVersion(), old = tzOld();
  var t = tzCanUpdate() ? await api('/tv/samsung').catch(function () { return null; }) : null;
  var pc = t && t.pc ? t.pc : 'l\'IP del PC del server';
  var html = '<div class="panel" id="tzpanel"><h2>App per TV Samsung<small> · questa TV</small></h2>' +
    '<dl class="kv"><dt>Versione installata</dt><dd><b class="num">' + esc(mine || '?') + '</b>' +
      (old ? ' · <span class="nodot">è uscita la ' + esc(tzLatest.version) + '</span>' : (tzLatest.version ? ' · aggiornata' : '')) + '</dd></dl>' +
    '<p class="kvnote">Le pagine di BunkerPlex arrivano sempre nuove da sole: si aggiorna a parte solo l\'app installata sulla TV. ' +
      'La installa il <b>server di casa</b>: sulla TV, nella <b>Modalità sviluppatore</b> (App → <b>1 2 3 4 5</b>), come <b>IP del PC host</b> ' +
      'deve esserci <b class="num">' + esc(pc) + '</b>, poi la TV va spenta e riaccesa. Basta farlo una volta.</p>';
  if (t && t.phase) html += '<p class="nodot">' + esc(t.message || 'Aggiorno…') + '</p>';
  else if (t && t.error && t.target === tzIp()) html += '<p class="nodot">' + esc(t.error) + '</p>';
  if (!tzCanUpdate()) {
    html += '<p class="kvnote">Per aggiornare da qui la TV dev\'essere collegata <b>in locale</b> al tuo server. ' +
      'Senza server: apri l\'app BunkerPlex sul telefono Android, nella stessa Wi-Fi, con la TV accesa su BunkerPlex: ' +
      'quando esce una versione nuova ti propone lui di aggiornarla. Nella Modalità sviluppatore della TV, come IP del PC host, ' +
      'deve esserci quello del telefono.</p>';
  }
  html += swRow('Lettore della TV', avplayOn() || (!localStorageGet(AV_KEY) && !!(window.webapis && webapis.avplay)), 'data-act="tzavplay" data-key="tzavplay"',
    'Legge i file originali (MKV, H.265, Dolby) senza conversione. Spegnilo solo se un video non parte.');
  html += '<div class="actions">' +
    (tzCanUpdate() ? '<button class="btn' + (old ? ' primary' : '') + ' f" data-act="tzupdate" data-key="tzupdate"' + (t && t.phase ? ' disabled' : '') + '>' +
      (old ? 'Aggiorna l\'app' : 'Reinstalla l\'app') + '</button>' : '') +
    '<button class="btn f" data-act="tzcheck" data-key="tzcheck">Controlla aggiornamenti</button></div></div>';
  if (t && t.phase) setTimeout(function () { if (document.getElementById('tzpanel')) render(); }, 2000);
  return html;
}
function localStorageGet(k) {
  try { return localStorage.getItem(k); } catch (e) { return null; }
}

// ---- Certificato Samsung delle TV (chi amministra)
// Le Samsung piu' nuove vogliono l'app firmata da Samsung con la TV nel certificato:
// chi installa manda il codice della TV, GitHub rifa' il certificato da solo, ma serve
// un accesso all'account Samsung di chi amministra. Lo fa l'app Android del telefono
// (ascolta dove Samsung rimanda, come Tizen Studio) e lo passa a questa pagina, che lo
// manda al servizio: dal server di casa (con la sua credenziale) o dal servizio stesso.
function ssCanLogin() { return PHONE_APP && typeof tvApp.ssLogin === 'function'; }

function ssCertCall(method, path, body) {
  if (CENTRAL && C.token && !C.base) return cloud(method, '/samsung' + (path === '/cert' ? '/admin' : path), body);
  return method === 'GET' ? api('/tv/samsung' + path) : send(method, '/tv/samsung' + path, body);
}

async function samsungCertPanel() {
  var me = (auth && auth.user) || C.user;
  if (!me || !me.admin || TV) return '';
  var a = await ssCertCall('GET', '/cert').catch(function () { return null; });
  if (!a) return '';
  var when = function (t) { return new Date(t * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }); };
  var waiting = (a.tvs || []).filter(function (x) { return !x.ready; });
  var login = a.login ? dot(true) + ' Accesso a Samsung attivo' + (a.login.email ? ' (' + esc(a.login.email) + ')' : '') + ' fino al ' + when(a.login.exp) + '.'
    : dot(false) + ' Serve un accesso a Samsung per mettere nel certificato le TV nuove.';
  var cert = a.cert && a.cert.tvs ? 'Nel certificato: ' + a.cert.tvs + ' TV' + (a.cert.until ? ', vale fino al ' + when(a.cert.until) : '') + '.'
    : 'Ancora nessuna TV nel certificato.';
  var err = a.cert && a.cert.error && a.cert.error !== 'token' ? '<p class="nodot">Ultimo giro non riuscito: ' + esc(a.cert.detail || a.cert.error) + '</p>' : '';
  return '<div class="panel" id="sscert"><h2>Certificato Samsung</h2>' +
    '<p>Le TV Samsung più nuove installano BunkerPlex solo firmata da Samsung, con la TV nel certificato. Chi installa manda il codice ' +
      'della TV e GitHub rifà il certificato da solo (qualche minuto), finché il tuo accesso a Samsung vale.</p>' +
    '<p>' + login + '<br>' + cert + (waiting.length ? '<br>In attesa: ' + waiting.map(function (x) {
      return esc((x.name || x.model || 'TV') + (x.who ? ' di ' + x.who : ''));
    }).join(', ') + '.' : '') + '</p>' + err +
    (ssCanLogin() ? '<div class="actions"><button class="btn' + (a.login ? '' : ' primary') + ' f" data-act="sslogin" data-key="sslogin">' +
      (a.login ? 'Rifai l\'accesso a Samsung' : 'Accedi a Samsung') + '</button></div>'
      : '<p class="kvnote">L\'accesso a Samsung si fa dall\'app BunkerPlex per Android sul telefono.</p>') + '</div>';
}

// L'app ha ricevuto l'accesso a Samsung (anche mentre si era nella pagina «Installa
// sulla TV»): lo si manda al servizio e si avvisa
function ssDeliver(code) {
  if (!code) return;
  ssCertCall('POST', '/login', { code: code }).then(function () {
    toast('Accesso a Samsung fatto: le TV in attesa ricevono il certificato in pochi minuti');
    if (/^#\/settings\/device/.test(location.hash)) render();
  }, function (e) { toast('Accesso a Samsung non riuscito: ' + e.message); });
}

function ssPending() {
  if (!APP || typeof tvApp.ssPendingCode !== 'function') return;
  if (!((auth && auth.user) || (CENTRAL && C.token))) return;
  var code = callSafe(function () { return tvApp.ssPendingCode(); });
  if (typeof code === 'string' && code) ssDeliver(code);
}
window.ssSamsungCheck = ssPending;

// Il collegamento di questo dispositivo al server aperto: quale, a che indirizzo,
// e se e' locale (stessa rete o questo PC, senza Internet) o online (via Internet)
function connectionPanel(i) {
  var k = hereReach();
  var base = CENTRAL ? C.base : location.origin;
  var change = APP && !CENTRAL ? '<button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button>'
    : CENTRAL || (auth && auth.cloud) ? '<a class="btn f" href="#/server" data-key="dev-server">Cambia server</a>' : '';
  return '<div class="panel"><h2>Collegamento</h2>' +
    '<dl class="kv"><dt>Server</dt><dd><b>' + esc(srvLabel()) + '</b><small class="num">' + esc(String(base).replace(/^https?:\/\//, '')) + '</small></dd>' +
    (REACH[k] ? '<dt>Come ci arrivi</dt><dd>' + reachTag(k) + ' ' + esc(REACH[k].how) + '</dd>' : '') + '</dl>' +
    (REACH[k] ? '<p class="kvnote">' + esc(REACH[k].note) + '</p>' : '') +
    (change ? '<div class="actions">' + change + '</div>' : '') + '</div>';
}

// L'app Android installata qui (APK): la sua versione e il suo aggiornamento. Si usa
// nelle impostazioni del server (area «App Android» / «App TV») e in quelle dell'app
// della PWA centrale (#/app, anche senza un server: i = {}).
function appUpdatePanel(i) {
  var latest = appLatest(i), old = appOld(i);
  var where = TV ? 'questa TV' : 'questo dispositivo';
  var can = old && !OLD_TV_APP && typeof tvApp.update === 'function';
  return '<div class="panel"><h2>' + appLabel() + '<small> · ' + where + '</small></h2>' +
    '<dl class="kv"><dt>Versione installata</dt><dd><b class="num">' + esc(appVer()) + '</b>' +
      (old ? ' · <span class="nodot">' + esc(appWhere().toLowerCase() + (latest.name || 'più nuova')) + '</span>' : (latest.code ? ' · aggiornata' : '')) + '</dd></dl>' +
    '<p class="kvnote">Qui si aggiorna solo l\'app installata su ' + where + ', non il server. ' +
      (selfUpdating() ? 'Le versioni nuove arrivano da sole, anche senza aggiornare il server. ' : 'La versione nuova arriva dal server sul PC. ') +
      'Le pagine di BunkerPlex invece non vanno aggiornate: arrivano sempre nuove.</p>' +
    (i.api && serverTooOld(i) ? '<p class="nodot">Questa app è più nuova del server: aggiorna il server (dalle sue impostazioni aperte in casa) per usare tutte le funzioni.</p>' : '') +
    '<div class="actions">' + (can ? '<button class="btn primary f" data-act="cappupdate" data-key="cappupdate">Aggiorna l\'app</button>' : '') +
      '<button class="btn' + (old && !can ? ' primary' : '') + ' f" data-act="checkupdate" data-key="checkupdate">Controlla aggiornamenti</button></div></div>';
}

// Dall'app Android sul telefono: installa l'app BunkerPlex sulle TV di casa con adb,
// senza PC (la pagina e' nell'app, tvinstall.html)
function phoneTvOk() {
  try { return PHONE_APP && typeof tvApp.tvInstallSupported === 'function' && tvApp.tvInstallSupported(); } catch (e) { return false; }
}

function phoneTvPanel() {
  if (!phoneTvOk()) return '';
  return '<div class="panel"><h2>App sulla TV</h2>' +
    '<p>Installa BunkerPlex sulla TV direttamente da questo telefono, anche a casa d\'altri: sulle TV Android basta accendere una volta il debug, ' +
      'sulle <b>Samsung</b> la Modalità sviluppatore (scheda «TV Samsung»).</p>' +
    '<div class="actions"><button class="btn primary f" data-act="phonetv" data-key="phonetv">Installa sulla TV</button></div></div>';
}

// ---------------------------------------------------------------- App sul telefono (PWA)
// Dal browser del telefono BunkerPlex si mette sulla schermata Home e si apre a
// tutto schermo, con tutte le funzioni del PC. Il browser lo permette solo da una
// pagina sicura (https, o un indirizzo http segnato a mano come sicuro in Chrome).
var installEvt = null;
var STANDALONE = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
var IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Safari (e ogni browser su iPhone, che sotto e' Safari): la conversione arriva in HLS
var HLS = !APP && (IOS || (/Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|Android|Edg|OPR|Firefox/.test(navigator.userAgent))) &&
  !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl');
// Smart TV (Samsung) nel browser: anche il suo lettore legge l'HLS. Si usa se l'MP4
// convertito non parte entro 8 s o da' errore, e la TV lo ricorda (TV_HLS_KEY).
// Nell'app Samsung i video li legge il lettore della TV (avVideo).
var TIZEN_VER = parseFloat((/Tizen (\d+(?:\.\d+)?)/.exec(navigator.userAgent) || [])[1]) || 0;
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

// Da fuori casa: BunkerPlex su un indirizzo https pubblico (Tailscale Funnel, vedi
// /api/public), sempre acceso quando sul server c'e' un account: niente interruttore.
// Col QR iPhone e iPad (o qualsiasi telefono) lo aprono e lo mettono sulla schermata
// Home: funziona in casa e fuori, sempre con il login.
async function publicPanel() {
  var p = await api('/public').catch(function () { return null; });
  if (!p || !p.available || TVLOOK) return '';
  var manage = auth && auth.user && auth.user.linked && !auth.user.guest;
  var body, retry = '';
  if (p.on && p.url) {
    body = '<p>Il tuo server si apre sempre anche fuori casa, con il login del tuo account. Gli altri utenti ci arrivano solo se condividi (qui sopra).</p>' +
      '<div class="apkqr"><div class="qrtile" role="img" aria-label="Codice QR per aprire BunkerPlex con questo server">' + p.svg + '</div>' +
      '<div class="apktext"><p>Inquadra il QR con la fotocamera del telefono: si apre BunkerPlex con <b>' + esc(srvLabel()) + '</b> già scelto, anche fuori casa. ' +
      'È lo stesso BunkerPlex di sempre: su Android con la sua app, su iPhone e computer come web app.</p><p class="apkurl num">' + esc(p.url) + '</p></div></div>';
  } else if (p.wanted) {
    body = '<p>' + (p.error ? '<span class="nodot">●</span> ' + esc(p.error) : 'Preparo l\'indirizzo per raggiungere il server da fuori casa…') + '</p>';
    if (!p.error) setTimeout(function () { if (/^#\/settings\/apps/.test(location.hash)) render(); }, 5000);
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
var TV_ANDROID_UA = /Android ?TV|Google ?TV|BRAVIA|\bAFT[A-Z]|\bMiTV|MIBOX|SHIELD Android TV|Chromecast|\bTV Build\b|SmartTV|SMART-TV/i;
var TV_OTHER_UA = /Tizen|Web0S|webOS|NetCast|HbbTV|VIDAA|Roku|PlayStation|Xbox|CrKey|SmartTV|SMART-TV/i;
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
  var ua = navigator.userAgent;
  if (/Android/i.test(ua)) return TV_ANDROID_UA.test(ua) ? 'tv' : 'android';
  if (CENTRAL) return '';            // PWA centrale: iPhone e computer usano lei
  if (STANDALONE || TVLOOK || TV_OTHER_UA.test(ua)) return '';
  if (IOS) return 'ios';
  return /Mobi/i.test(ua) ? '' : 'pc';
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
  var ua = navigator.userAgent;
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
    return ['Tocca ' + share + (/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua) ? ' nel menu del browser.'
        : ' nella barra di Safari (se non lo vedi, è nel menu <b>⋯</b>).'),
      'Scegli <b>Aggiungi alla schermata Home</b> (scorri l\'elenco se non c\'è), poi <b>Aggiungi</b>.',
      'Apri <b>BunkerPlex</b> dalla schermata Home ed entra con il tuo account.'];
  }
  var first;
  if (/Edg\//.test(ua)) first = 'Nel menu <b>⋯</b> di Edge scegli <b>App</b> → <b>Installa BunkerPlex</b>.';
  else if (/Firefox\//.test(ua)) first = 'Firefox non installa le app: apri questo indirizzo in <b>Chrome</b> o <b>Edge</b> e scegli <b>Installa</b>.';
  else if (/Safari\//.test(ua) && !/Chrome|Chromium|OPR/.test(ua)) first = 'Nel menu <b>File</b> di Safari scegli <b>Aggiungi al Dock</b>.';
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

// ---- Notifiche su telefoni e tablet
// Gli avvisi dell'account (nuovi titoli, amici, aggiornamenti) li manda il servizio
// account, e arrivano dentro BunkerPlex: basta permettere le notifiche.
//  - App Android: Firebase Cloud Messaging (l'app chiede il permesso e manda il suo
//    gettone al servizio). APK senza Firebase: l'app controlla ogni 15 minuti circa.
//  - PWA (iPhone e iPad dalla schermata Home, browser dei PC): notifiche push del
//    browser, ricevute dal service worker di BunkerPlex (sw.js).
// La vecchia pagina «BP Avvisi» continua a funzionare per chi l'aveva, ma non si propone piu'.
var NOTICE_KINDS = [['titles', 'Nuovi film ed episodi sui tuoi PC'], ['friends_titles', 'Novità sui server degli altri utenti'],
  ['watchlist', 'Titoli della tua lista «Da vedere» arrivati sui server degli altri'],
  ['releases', 'Nuovi episodi delle tue serie e nuovi film delle saghe usciti'],
  ['friends', 'Utenti: mi piace, commenti, richieste di titoli, guardare insieme'], ['update', 'Aggiornamenti del server'],
  ['health', 'Server spento o disco quasi pieno'],
  ['samsung', 'TV Samsung in attesa del certificato', 'admin']];

function noticeWhen(t) {
  return new Date(t * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

var NOTICE_INTRO = '<p>Ricevi un avviso appena arrivano film ed episodi nuovi, da te o dagli altri utenti, per i «mi piace» e gli aggiornamenti. ' +
  'Funziona anche fuori casa.</p>';

function noticeHereHtml() {
  if (PHONE_APP && typeof tvApp.noticesState === 'function') return noticeAppHtml();
  // Sulla TV (o con un'app di prima) le notifiche non si mostrano: arrivano sul telefono
  if (APP) return '<p>Su questo dispositivo le notifiche non si mostrano: arrivano sul telefono e sul PC.</p>';
  return noticePwaHtml();
}

// App Android
function noticeAppHtml() {
  var st = tvCall('noticesState');
  var fresh = typeof tvApp.noticesPush === 'function';   // APK con le notifiche dentro l'app (Firebase)
  var fcm = fresh && tvCall('noticesPush');
  var test = fresh ? '<button class="btn f" data-act="noticetest" data-key="noticetest">Manda una prova</button>' : '';
  var off = '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni su questo dispositivo</button>';
  if (st === 'push') {
    return '<p>' + dot(true) + ' Attive su questo dispositivo: gli avvisi arrivano subito, anche con l\'app chiusa.</p>' +
      '<div class="actions">' + test + off + '</div>';
  }
  if (st === 'denied') {
    return '<p>' + dot(false) + ' Android non permette all\'app di mostrare notifiche.</p>' +
      '<div class="actions"><button class="btn primary f" data-act="noticeperm" data-key="noticeperm">Apri le impostazioni di Android</button>' +
      '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni</button></div>';
  }
  if (st === 'on') {
    return '<p>' + dot(true) + ' Attive su questo dispositivo: per ora l\'app controlla gli avvisi ogni 15 minuti circa, ' +
      'e Android per risparmiare batteria a volte li fa arrivare più tardi.</p>' +
      (fcm ? '<p><small>Diventano istantanee da sole appena il servizio account è pronto.</small></p>'
        : '<p><small>' + (fresh ? 'Questa versione dell\'app è senza notifiche istantanee.' : 'Aggiorna l\'app per riceverli subito.') + '</small></p>') +
      '<div class="actions">' + test + off + '</div>';
  }
  return NOTICE_INTRO +
    '<div class="actions"><button class="btn primary f" data-act="noticeon" data-arg="android" data-key="noticeon">Attiva le notifiche</button></div>';
}

// PWA: il browser riceve le notifiche push nel service worker di BunkerPlex.
// Il suo indirizzo degli avvisi (…/avvisi/<gettone>) e la chiave VAPID restano qui
// (off: spente con «Spegni», si riaccendono con lo stesso dispositivo dell'account).
function pushSaved() {
  try {
    var d = JSON.parse(localStorage.getItem('bpPush'));
    return d && d.url && d.key ? d : null;
  } catch (e) { return null; }
}
function pushSave(d) {
  try { if (d) localStorage.setItem('bpPush', JSON.stringify(d)); else localStorage.removeItem('bpPush'); } catch (e) { /* niente */ }
}
function pushSupported() {
  return !APP && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
function pushWhat() {
  if (!IOS) return 'dispositivo';
  return /iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && !/iPhone/.test(navigator.userAgent)) ? 'iPad' : 'iPhone';
}

function noticePwaHtml() {
  if (!pushSupported()) {
    if (IOS && !STANDALONE) {
      return '<p>Su ' + pushWhat() + ' le notifiche arrivano a BunkerPlex aggiunto alla schermata Home (serve iOS 16.4 o più recente):</p>' +
        '<ol class="steps"><li>In Safari tocca <b>Condividi</b> → <b>Aggiungi alla schermata Home</b></li>' +
        '<li>Apri <b>BunkerPlex</b> dalla schermata Home</li>' +
        '<li>Torna qui e tocca «Attiva le notifiche»</li></ol>';
    }
    return '<p>' + dot(false) + ' Questo browser non riceve notifiche' + (window.isSecureContext ? '' : ' da questo indirizzo (serve https)') + '.</p>' +
      '<p><small>Sul telefono Android le attivi dall\'app BunkerPlex; su iPhone e iPad da BunkerPlex sulla schermata Home.</small></p>';
  }
  var perm = Notification.permission;
  if (perm === 'denied') {
    return '<p>' + dot(false) + ' Il browser blocca le notifiche di BunkerPlex.</p><p><small>' +
      (IOS ? 'Riattivale da Impostazioni → Notifiche → BunkerPlex.' : 'Riattivale dalle impostazioni del sito (il lucchetto accanto all\'indirizzo), poi torna qui.') +
      '</small></p>';
  }
  var dev = pushSaved();
  if (perm === 'granted' && dev && !dev.off) {
    return '<p>' + dot(true) + ' Attive su questo ' + pushWhat() + ': gli avvisi arrivano subito, anche con BunkerPlex chiuso.</p>' +
      '<div class="actions"><button class="btn f" data-act="noticetest" data-key="noticetest">Manda una prova</button>' +
      '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni su questo dispositivo</button></div>';
  }
  return NOTICE_INTRO +
    '<div class="actions"><button class="btn primary f" data-act="noticeon" data-arg="push" data-key="noticeon">Attiva le notifiche</button></div>';
}

// Le chiamate del dispositivo al servizio account (vale il gettone nell'indirizzo)
function pushCall(dev, path, method, body) {
  return fetch(dev.url + path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined }).catch(function () {
    throw new Error('Il servizio account non risponde: controlla la connessione');
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok) {
        var err = new Error(j.detail || ('Errore ' + r.status));
        err.status = r.status;
        throw err;
      }
      return j;
    });
  });
}

// Il permesso (nelle versioni vecchie di Safari si chiede con una funzione di ritorno)
function pushAsk() {
  return new Promise(function (done) {
    var p = Notification.requestPermission(done);
    if (p && p.then) p.then(done, function () { done('denied'); });
  });
}

function pushKeyBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), function (c) { return c.charCodeAt(0); });
}

// L'iscrizione del browser con la chiave del servizio (una vecchia con un'altra chiave si rifà)
async function pushSubscribe(reg, key) {
  var bytes = pushKeyBytes(key);
  var sub = await reg.pushManager.getSubscription();
  var had = sub && sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (sub && had && (had.length !== bytes.length || had.some(function (b, i) { return b !== bytes[i]; }))) {
    await sub.unsubscribe();
    sub = null;
  }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
}

async function pushNewDevice() {
  var kind = IOS ? 'ios' : 'web';
  var r = await noticeApi('POST', '/notices/devices', { kind: kind, label: noticeLabel(kind), open: location.origin + '/' });
  if (!r.key) throw new Error('Il servizio account va aggiornato per le notifiche dentro BunkerPlex');
  return { url: r.url, key: r.key };
}

async function pushOn() {
  // Il permesso subito, dentro il tocco (Safari lo chiede)
  var perm = await pushAsk();
  if (perm !== 'granted') { render(); return; }
  toast('Attivo le notifiche…');
  await navigator.serviceWorker.register('sw.js');
  var reg = await navigator.serviceWorker.ready;
  var dev = pushSaved();
  dev = dev ? { url: dev.url, key: dev.key } : await pushNewDevice();
  var sub = await pushSubscribe(reg, dev.key);
  try {
    await pushCall(dev, '/push', 'POST', sub.toJSON());
  } catch (e) {
    if (e.status !== 401) throw e;
    dev = await pushNewDevice();             // dispositivo tolto dall'account: uno nuovo
    await pushCall(dev, '/push', 'POST', sub.toJSON());
  }
  pushSave(dev);
  toast('Notifiche attive su questo dispositivo');
  render();
}

async function pushOff() {
  var dev = pushSaved();
  if (dev) pushSave({ url: dev.url, key: dev.key, off: true });
  try {
    var reg = await navigator.serviceWorker.getRegistration();
    var sub = reg && await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch (e) { /* niente */ }
  if (dev) await pushCall(dev, '/push', 'DELETE').catch(function () {});
}

// All'apertura: l'iscrizione del browser e' ancora quella che conosce il servizio
// (il browser puo' cambiarla, il servizio la toglie se scade)
function pushSync() {
  var dev = pushSaved();
  if (!dev || dev.off || !pushSupported() || Notification.permission !== 'granted') return;
  navigator.serviceWorker.ready.then(function (reg) { return pushSubscribe(reg, dev.key); })
    .then(function (sub) { return pushCall(dev, '/push', 'POST', sub.toJSON()); })
    .catch(function (e) { if (e && e.status === 401) { pushSave(null); render(); } });
}
if (pushSupported()) setTimeout(pushSync, 5000);

// Prima le notifiche dell'app Android arrivavano dalla pagina «BP Avvisi» aperta in Chrome
// (dispositivo «… · Chrome»): ora arrivano all'app, e quel dispositivo di questo telefono si
// toglie, se no ogni avviso arriverebbe due volte. Solo se ce n'e' uno: non si indovina.
function noticeDropChrome() {
  var had = false;
  try { had = localStorage.getItem('bpChromePush') === '1'; localStorage.removeItem('bpChromePush'); } catch (e) { /* niente */ }
  if (!had) return;
  noticesData().then(function (d) {
    var old = (d.devices || []).filter(function (v) { return v.kind === 'web' && / · Chrome$/.test(v.label || ''); });
    if (old.length === 1) return noticeApi('DELETE', '/notices/devices/' + old[0].id);
  }).catch(function () { /* resta nell'elenco: si toglie a mano */ });
}

// App Android sul telefono e sul tablet: le notifiche dell'account si accendono da sole
// appena si e' entrati. Prima andava toccato «Attiva le notifiche» su ogni telefono, e dopo
// una reinstallazione (o con dati dell'app cancellati) restavano spente senza che nessuno
// se ne accorgesse: una richiesta di amicizia si vedeva solo aprendo l'app.
// Chi le spegne con «Spegni su questo dispositivo» resta spento (bpNoticeOff).
function noticeAutoOff(v) {
  try { if (v == null) return localStorage.getItem('bpNoticeOff') === '1'; if (v) localStorage.setItem('bpNoticeOff', '1'); else localStorage.removeItem('bpNoticeOff'); } catch (e) { /* niente */ }
  return false;
}
function noticeAuto() {
  if (!PHONE_APP || typeof tvApp.noticesSet !== 'function' || !noticesLinked() || noticeAutoOff()) return;
  if (tvCall('noticesState') !== 'off' || noticeAuto.busy) return;
  noticeAuto.busy = true;
  var label = noticeLabel('android');
  noticesData().then(function (d) {
    // Lo stesso telefono con l'installazione di prima: si toglie, se no resta un doppione muto
    var old = label === 'Telefono Android' ? [] : (d.devices || []).filter(function (v) { return v.kind === 'android' && v.label === label; });
    return Promise.all(old.map(function (v) { return noticeApi('DELETE', '/notices/devices/' + v.id).catch(function () {}); }));
  }).then(function () {
    return noticeApi('POST', '/notices/devices', { kind: 'android', label: label, open: location.origin + '/' });
  }).then(function (r) {
    if (r && r.url && tvCall('noticesState') === 'off' && !noticeAutoOff()) tvApp.noticesSet(r.url);
  }).catch(function () { /* si riprova alla prossima apertura */ }).then(function () { noticeAuto.busy = false; });
}
if (PHONE_APP) setTimeout(noticeAuto, 4000);

// L'app Android avvisa quando cambia lo stato (permesso dato, Firebase pronto) o com'e' andata la prova
window.fpNoticePerm = function () { if (/^#\/(app|settings\/notices)/.test(location.hash)) render(); };
window.fpNoticeTest = function (err) { toast(err || 'Prova partita: tra poco arriva la notifica'); };

// Gli avvisi stanno nel servizio account. Nella PWA centrale (e nell'app, che la usa)
// si chiedono a lui direttamente con il gettone dell'account: funziona anche prima di
// scegliere un server, dentro il server di un amico e con un server di casa vecchio.
// Dal server di casa (browser) passano dal server, come prima.
function noticeApi(method, path, body) {
  if (CENTRAL) return cloud(method, path, body);
  return method === 'GET' ? api(path) : send(method, path, body);
}

function noticesLinked() {
  return CENTRAL ? !!C.token : !!(auth && auth.user && auth.user.linked);
}

async function noticesData() {
  if (!CENTRAL) return api('/notices');
  if (!C.token) return { linked: false };
  var r = await Promise.all([cloud('GET', '/notices/prefs'), cloud('GET', '/notices/devices'),
    cloud('GET', '/notices').catch(function () { return {}; })]);
  return { linked: true, prefs: r[0].prefs || {}, devices: r[1].devices || [], notices: r[2].notices || [] };
}

function noticesError(e) {
  return '<div class="panel"><p>' + dot(false) + ' ' +
    esc(e.status === 404 ? 'Il servizio account non conosce ancora le notifiche: va aggiornato.' : e.message) + '</p></div>';
}

async function noticesArea() {
  var d;
  try { d = await noticesData(); } catch (e) {
    return settingsShell('notices', 'Notifiche', '', noticesError(e));
  }
  if (!d.linked) { location.replace('#/settings/account'); return ''; }
  return settingsShell('notices', 'Notifiche', 'Avvisi sul telefono e sul tablet, anche fuori casa.', noticesPanels(d, true));
}

// I pannelli delle notifiche (full: anche l'elenco degli avvisi)
function noticesPanels(d, full) {
  var prefs = d.prefs || {};
  // Ogni tipo di avviso: una riga con l'interruttore a destra, come nelle app del telefono
  // Le TV Samsung in attesa riguardano solo chi amministra (l'accesso a Samsung e' suo)
  var isAdmin = (C.user && C.user.admin) || (auth && auth.user && auth.user.admin);
  // Aggiornamenti del server: solo per il proprietario di questo server (d.updates === false per gli altri)
  var kinds = NOTICE_KINDS.filter(function (k) {
    return (k[2] !== 'admin' || isAdmin) && !(k[0] === 'update' && d.updates === false);
  }).map(function (k) {
    var on = prefs[k[0]] !== false;
    return swRow(k[1], on, 'data-act="noticepref" data-arg="' + k[0] + ':' + (on ? 0 : 1) + '" data-key="npref-' + k[0] + '"');
  }).join('');
  var devs = (d.devices || []).map(function (v) {
    var what = v.kind === 'android' ? 'App Android' : v.kind === 'ios' ? 'iPhone / iPad' : 'Browser';
    var st = v.kind === 'android' ? (v.fcm ? 'notifiche istantanee' : v.last_seen ? 'controllo ogni 15 minuti circa, ultimo ' + noticeWhen(v.last_seen)
      : 'in attesa del primo controllo') : v.push ? 'notifiche attive' : 'spente';
    return '<div class="lib"><div class="head">' + avatar(v.label || what) + '<div class="name"><b>' + esc(v.label || what) + '</b><small>' +
      esc(what + ' · ' + st) + '</small></div><button class="btn danger f" data-act="noticedel" data-arg="' + v.id + '" data-key="ndel-' + v.id + '">Togli</button></div></div>';
  }).join('');
  var news = d.notices || [];
  var list = noticeRows(news, 'pgn-');
  return '<div class="panel"><h2>Su questo dispositivo</h2>' + noticeHereHtml() + '</div>' +
    '<div class="panel"><h2>Cosa ti avvisa</h2>' + kinds + '</div>' +
    '<div class="panel"><h2>Dispositivi con le notifiche</h2>' + (devs || '<p>Ancora nessuno.</p>') +
      ((d.devices || []).length > 1 ? '<p><small>Se un avviso arriva due volte, togli il dispositivo che non usi più ' +
        '(per esempio la vecchia pagina «BP Avvisi» o Chrome sul telefono).</small></p>' : '') + '</div>' +
    (full ? '<div class="panel"><h2>Avvisi' + (unreadNotices(news) ? ' · ' + unreadNotices(news) + ' da leggere' : '') + '</h2>' +
      (unreadNotices(news) ? '<div class="actions"><button class="btn f" data-act="noticeall" data-key="pgnall">Segna tutte come lette</button></div>' : '') +
      (list ? '<div class="nlist">' + list + '</div>' : '<p>Ancora nessun avviso.</p>') + '</div>' : '');
}

// Il nome del dispositivo nell'elenco delle notifiche (deviceLabel e' quello di Amministrazione)
function noticeLabel(kind) {
  var ua = navigator.userAgent;
  var m = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
  if (kind === 'android') return m && m[1] !== 'K' ? m[1].trim() : 'Telefono Android';
  if (kind === 'ios') return /iPad/.test(ua) || (navigator.maxTouchPoints > 1 && !/iPhone/.test(ua)) ? 'iPad' : 'iPhone';
  return /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
}

function accountArea(i) {
  var u = auth.user, s = syncState();
  if (CENTRAL && C.token) return cAccountArea(u);
  var many = (auth.profiles || []).length > 1;
  var who = claimPanel() + '<div class="panel who">' + face(u.name, 'big') +
    '<div class="whotext"><h2>' + esc(u.name) + '</h2>' +
    '<p>' + (u.linked ? (u.admin ? 'Account amministratore' : 'Account') : 'Su questo PC, senza account') + ' · ' + esc(auth.server || 'BunkerPlex') + '</p>' +
    '<p class="sync ' + s.state + '">' + esc(s.text) + '</p></div></div>';
  // Esci / togli: solo dove c'e' un altro account in cui entrare (o il servizio per entrarci)
  var leave = !auth.cloud ? '' : '<div class="panel"><h2>Su questo dispositivo</h2><div class="actions">' +
      '<button class="btn f" data-act="logout" data-key="logout">' + (many ? 'Cambia account' : 'Esci') + '</button>' +
      (many ? '<button class="btn danger f" data-act="delprofile" data-key="delprofile">Togli l\'account da questo PC</button>' : '') +
    '</div></div>';
  if (!u.linked) {
    var join = !auth.cloud ? '' : '<div class="panel"><h2>Entra con un account</h2>' +
      '<p>Sei entrato senza account perché il server non raggiungeva Internet. BunkerPlex si usa con il tuo account: entra e visti, lista e raccolte ti seguono su ogni dispositivo, ' +
      'e riprendi esattamente da dove eri:</p>' +
      '<dl class="kv"><dt>Impostazioni e chiavi</dt><dd>TMDB, sottotitoli, preferenze di visione</dd>' +
      '<dt>Visti, ripresa e liste</dt><dd>Anche quelli fatti senza Internet, appena torna la rete</dd>' +
      '<dt>Raccolte</dt><dd>Nomi e cartelle, ritrovate da sole sugli altri PC</dd>' +
      '<dt>Condivisione</dt><dd>La condivisione delle raccolte</dd></dl>' +
      '<p class="kvnote">Quello che hai già qui non si perde: si unisce a quello dell\'account, e per ogni voce vince la modifica più recente.</p>' +
      (auth.offline ? '<p><span class="nodot">●</span> Ora il PC non raggiunge il servizio account: per entrare serve Internet.</p>' :
        // Sulla TV la password non si scrive: si entra dal telefono
        (TVLOGIN ? '<div class="actions"><a class="btn primary f" href="#/tvlogin" data-key="tvlogin">Entra dal telefono</a></div>'
          : accountForm('', false))) +
      '</div>';
    return settingsShell('account', 'Account', '', who + watchersPanel(u) + join);
  }

  // Entrati da casa senza Internet non c'e' niente da ridare: si aspetta la rete
  var relogin = u.online || u.home ? '' : '<div class="panel"><h2>Ridai la password</h2>' +
    '<p>L\'account è stato aperto con una password diversa (cambiata su un altro PC, o nuova provvisoria). ' +
    'Qui funziona tutto lo stesso; per riprendere la sincronizzazione ' + (TVLOGIN ? 'rientra dal telefono.</p>' +
      '<div class="actions"><a class="btn primary f" href="#/tvlogin" data-key="tvrelogin">Entra dal telefono</a></div>'
      : 'scrivi la password.</p>' + accountForm(u.name, true)) + '</div>';
  var tvlink = TVLOGIN || u.guest ? '' : '<div class="panel"><h2>Collega una TV</h2><p>Sulla TV compare un codice: scrivilo qui e la TV entra con il tuo account. ' +
    'Anche Samsung, LG e le altre senza Android, dal loro browser: in <b>Collega una TV</b> trovi come.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/tv" data-key="totv">Collega una TV</a></div></div>';
  // Cosa segue l'account (chiavi, preferenze, visti, raccolte) lo dice la riga sotto il
  // nome; Amministrazione sta nella Panoramica: qui solo quello che si fa con l'account
  return settingsShell('account', 'Account', '', who + relogin + watchersPanel(u) + tvlink +
    '<div class="panel"><h2>Accesso</h2>' +
      '<p class="kvnote">Ogni dispositivo (browser, telefono, TV) entra con la sua password. Chiavi, preferenze, visti, liste e raccolte ti seguono su ogni PC.</p>' +
      '<div class="actions">' +
        (TVLOGIN || !u.online ? '' : '<a class="btn f" href="#/password" data-key="pwchange">Cambia password</a>') +
      '</div>' + emailPanel(u) + googlePanel(u) + bioPanel() + (u.linked && !TVLOGIN ? secBox() : '') +
      (u.manager && !u.home ? '<h2 style="margin-top:1.2rem">Senza Internet</h2>' +
        swRow('Chi è in casa entra senza password', auth.home_offline !== false,
          'data-act="homeoff" data-arg="' + (auth.home_offline !== false ? 0 : 1) + '" data-key="homeoff"',
          'Solo quando questo PC non raggiunge Internet, solo dalla rete di casa, e senza cambiare le impostazioni') : '') +
      '</div>' + leave);
}

// Email dell'account: per entrare con email e password al posto del nome utente
function emailPanel(u) {
  if (!u.online && !u.email) return '';
  var head = '<h2 style="margin-top:1.2rem">Email</h2>' +
    (u.email ? '<p>Puoi entrare anche con <b>' + esc(u.email) + '</b> e la tua password.</p>'
      : '<p>Aggiungi la tua email: poi su ogni PC, TV e telefono entri con email e password, oltre che col nome utente.</p>');
  if (!u.online || TVLOGIN) return head;
  return head + '<div class="joined"><input class="field f" id="uemail" data-key="uemail" type="email" autocomplete="email" autocapitalize="none" maxlength="120" placeholder="nome@esempio.it" value="' + esc(fieldValue('uemail') || u.email || '') + '">' +
    '<button class="btn f" data-act="emailsave" data-key="emailsave">Salva</button></div>';
}

// Accesso con Google dell'account: collegato o da collegare
function googlePanel(u) {
  if (!auth.google && !u.google) return '';
  if (u.google) {
    return '<h2 style="margin-top:1.2rem">Google</h2><p>Puoi entrare con <b>' + esc(u.google) + '</b>, senza password.</p>' +
      '<div class="actions"><button class="btn f" data-act="gunlink" data-key="gunlink">Scollega Google</button></div>';
  }
  if (!u.online || TVLOGIN) return '';
  return '<h2 style="margin-top:1.2rem">Google</h2><p>Collega il tuo account Google: poi su ogni PC, TV e telefono entri con quello, senza scrivere la password.</p>' +
    '<div class="actions"><a class="btn f" href="#/google/link" data-key="glink">Collega Google</a></div>';
}

// ---------------------------------------------------------------- Amministrazione
// Due ruoli per tutta BunkerPlex: base (guarda e gestisce le sue cose) e
// amministratore (gestisce tutto). Amministrazione ha cinque schede.
var ADMIN_TABS = [['home', 'Riepilogo'], ['users', 'Utenti'], ['stats', 'Statistiche'], ['access', 'Accessi'], ['net', 'Server e rete'], ['server', 'Questo server']];

function when(sec) {
  return sec ? new Date(sec * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

function deviceLabel(d) {
  d = String(d || '');
  return { tv: 'TV', browser: 'Browser', phone: 'Telefono', app: 'App' }[d] || d || 'Dispositivo';
}

// Pezzi di Amministrazione: un numero grande con la sua piastrella, una sezione (titolo,
// una riga di spiegazione, elenco), lo stato di un servizio
function akpi(area, value, label, sub) {
  return '<div class="akpi">' + stile(area) + '<b class="num">' + esc(value) + '</b><span>' + esc(label) + '</span>' +
    (sub ? '<small>' + esc(sub) + '</small>' : '') + '</div>';
}

function asection(title, note, rows, empty) {
  return '<div class="panel asec"><h2>' + title + '</h2>' + (note ? '<p class="anote">' + note + '</p>' : '') +
    (rows ? '<div class="accts">' + rows + '</div>' : '<p class="aempty">' + esc(empty || 'Nessuno.') + '</p>') + '</div>';
}

function astate(on, yes, no) {
  return '<span class="achip ' + (on ? 'ok' : 'warn') + '">' + esc(on ? yes : no) + '</span>';
}

// Le azioni su un account, tutte in un menu: la riga resta pulita (e col telecomando
// e' una pressione sola per arrivarci)
function accMenu(id) {
  var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
  if (!a) return;
  var isMe = a.username.toLowerCase() === auth.user.name.toLowerCase();
  var invited = /^invito-[0-9a-f]{6}$/i.test(a.username);
  var opts = [{ value: 'accopen', label: 'Apri la scheda (registro, visioni, server…)' }];
  if (!isMe) opts.push({ value: 'accrole', label: a.admin ? 'Rendi base' : 'Rendi amministratore' });
  if (!isMe) opts.push({ value: 'accactive', label: a.disabled ? 'Riattiva' : 'Disattiva' });
  opts.push({ value: 'accemail', label: a.email ? 'Cambia email' : 'Aggiungi email' });
  if (a.must_change && (a.email || a.google)) opts.push({ value: 'acclink', label: 'Copia link di attivazione' });
  opts.push({ value: 'accreset', label: invited ? 'Rimanda l\'invito' : 'Nuova password provvisoria' });
  if (!isMe) opts.push({ value: 'accremove', label: invited ? 'Annulla invito' : 'Elimina account' });
  openPicker(invited ? (a.email || a.username) : a.username, opts, null, function (v) { actions[v](a.id); });
}

async function adminArea() {
  if (!adminHere()) { location.replace('#/settings'); return ''; }
  var tab = cache.adminTab || 'home';
  var data, list = null, sess = null, err = '';
  try {
    var calls = [api('/admin/overview')];
    if (tab === 'users') calls.push(api('/accounts'));
    if (tab === 'access') calls.push(api('/admin/sessions').catch(function (e) { return { error: e.message }; }));
    if (tab === 'stats') calls.push(admCall('GET', '/admin/stats?days=' + ADMST.days, '/admin/stats?days=' + ADMST.days));
    var res = await Promise.all(calls);
    data = res[0];
    if (tab === 'stats') cache.admStats = res[1];
    if (tab === 'users') list = res[1];
    if (tab === 'access') sess = res[1];
  } catch (e) {
    return settingsShell('admin', 'Amministrazione', '', '<div class="panel"><p>' + dot(false) + ' ' + esc(e.message) + '</p></div>');
  }
  cache.admin = data;
  var c = data.cloud, srv = data.server;
  var tabs = '<div class="atabs" role="tablist">' + ADMIN_TABS.map(function (t) {
    return '<button class="atab f' + (t[0] === tab ? ' on' : '') + '" role="tab" aria-selected="' + (t[0] === tab) + '" data-act="admintab" data-arg="' + t[0] + '" data-key="atab-' + t[0] + '">' + esc(t[1]) + '</button>';
  }).join('') + '</div>';
  var cloudNote = data.cloud_error ? '<div class="panel"><p>' + dot(false) + ' ' + esc(data.cloud_error) + '</p></div>' : '';
  var body = '';

  if (tab === 'stats') body = adminStatsHtml(cache.admStats);
  if (tab === 'home') {
    var n = c ? c.counts : null;
    // Cosa chiede attenzione: righe gialle che portano dove si sistema
    var todo = [];
    if (n && n.temp) todo.push(['users', n.temp === 1 ? 'Un account con la password provvisoria' : n.temp + ' account con la password provvisoria']);
    if (n && n.disabled) todo.push(['users', n.disabled === 1 ? 'Un account disattivato' : n.disabled + ' account disattivati']);
    if (n && n.pending) todo.push(['net', n.pending === 1 ? 'Una richiesta in attesa' : n.pending + ' richieste in attesa']);
    if (srv.update) todo.push(['upd', 'Aggiornamento del server disponibile']);
    var todoHtml = todo.length ? '<div class="atodo">' + todo.map(function (t, k) {
      return t[0] === 'upd'
        ? '<a class="atodorow f" href="#/settings/updates" data-key="atodo-' + k + '"><span class="salic">!</span><span>' + esc(t[1]) + '</span>' + CHEVRON + '</a>'
        : '<button class="atodorow f" data-act="admintab" data-arg="' + t[0] + '" data-key="atodo-' + k + '"><span class="salic">!</span><span>' + esc(t[1]) + '</span>' + CHEVRON + '</button>';
    }).join('') + '</div>' : '';
    body = (n ? '<div class="akpis">' +
        akpi('people', n.users, 'Account', n.admins + (n.admins === 1 ? ' amministratore' : ' amministratori') + ' · ' + n.base + ' base') +
        akpi('active', n.active, 'Attivi', 'negli ultimi 7 giorni') +
        akpi('pcs', n.servers, 'Server', 'pubblicati') +
        akpi('device', n.devices, 'Dispositivi', 'nella rete') +
      '</div>' + todoHtml +
      '<div class="panel asec"><h2>Servizi</h2><dl class="kv">' +
        '<dt>Entra con Google</dt><dd>' + astate(c.services.google, 'Attivo', 'Non configurato') + '</dd>' +
        '<dt>Rete Tailscale di BunkerPlex</dt><dd>' + astate(c.services.tailscale, 'Attiva', 'Non configurata') + '</dd>' +
        '<dt>Accessi aperti</dt><dd class="num">' + n.sessions + '</dd>' +
        '<dt>Utenti</dt><dd class="num">' + n.friends + '</dd>' +
      '</dl></div>' : cloudNote) +
      '<div class="panel asec"><h2>Questo server · ' + esc(srv.name) + '</h2><dl class="kv">' +
        '<dt>Versione</dt><dd><span class="num">' + esc(srv.release || '—') + '</span>' + (srv.update ? ' ' + astate(false, '', 'Aggiornamento disponibile') : '') + '</dd>' +
        '<dt>Aggiornamento automatico</dt><dd>' + astate(srv.auto_update, 'Attivo', 'Spento') + '</dd>' +
        '<dt>Condivisione</dt><dd>' + astate(srv.share, 'Attiva', 'Spenta') + '</dd>' +
        '<dt>Raccolte</dt><dd class="num">' + srv.libraries + '</dd>' +
        '<dt>Account entrati qui</dt><dd class="num">' + srv.users.length + '</dd>' +
      '</dl></div>' +
      '<div class="actions"><button class="btn primary f" data-act="admintab" data-arg="users" data-key="adm-invite">Invita una persona</button>' +
        '<a class="btn f" href="#/settings/updates" data-key="adm-upd">Aggiornamenti</a></div>';
  }

  if (tab === 'users') {
    cache.accounts = list;
    var me = auth.user.name.toLowerCase();
    var rows = list.map(function (a) {
      var isMe = a.username.toLowerCase() === me;
      var invited = /^invito-[0-9a-f]{6}$/i.test(a.username);
      var title = invited ? (a.email || a.username) : a.username;
      // Lo stato piu' importante in una pastiglia; il resto in una riga piccola
      var status = a.disabled ? '<span class="achip warn">Disattivato</span>'
        : invited ? '<span class="achip warn">Invitato</span>'
        : a.must_change ? '<span class="achip warn">Password provvisoria</span>' : '';
      var meta = [a.last_seen ? 'Ultimo accesso ' + ago(a.last_seen) : (invited ? 'Non ha ancora attivato l\'account' : 'Non è ancora entrato')];
      if (a.email && !invited) meta.push(a.email);
      if (a.google) meta.push(a.google_linked ? 'Google collegato' : 'Google da collegare');
      if (a.servers) meta.push(a.servers + (a.servers === 1 ? ' accesso aperto' : ' accessi aperti'));
      return '<div class="acct urow' + (a.disabled ? ' off' : '') + '">' + face(title, 'mid') +
        '<div class="ptext"><b>' + esc(title) + '</b>' +
          (isMe ? '<span class="achip">Tu</span>' : '') +
          '<span class="achip' + (a.admin ? ' admin' : '') + '">' + (a.admin ? 'Amministratore' : 'Base') + '</span>' + status +
          '<small>' + esc(meta.join(' · ')) + '</small></div>' +
        '<div class="pacts"><a class="btn primary f" href="#/settings/admin/u/' + a.id + '" data-key="accs-' + a.id + '">Scheda</a>' +
          '<button class="btn f" data-act="accmenu" data-arg="' + a.id + '" data-key="accm-' + a.id + '">Gestisci</button></div>' +
        (cache.editEmail === a.id ? '<div class="joined aedit"><input class="field f" id="acmail-' + a.id + '" data-key="acmail-' + a.id + '" type="email" autocapitalize="none" maxlength="120" placeholder="Vuota per toglierla" value="' + esc(a.email || '') + '" data-enter="accemailsave">' +
          '<button class="btn f" data-act="accemailsave" data-arg="' + a.id + '" data-key="acmails-' + a.id + '">Salva</button></div>' : '') +
        '</div>';
    }).join('');
    cache.newAdmin = false;
    body = '<div class="panel asec ainvite"><h2>Invita una persona</h2>' +
        '<p class="anote">' + (auth.reset ? 'Le arriva un link per attivare l\'account' : 'Ti mostro una password provvisoria da comunicare') +
          ': sceglie nome e password (o entra con Google) ed è dentro. Il link puoi anche copiarlo da «Gestisci».</p>' +
        '<div class="inline"><input class="field f" id="agoogle" data-key="agoogle" type="email" autocomplete="off" autocapitalize="none" placeholder="nome@esempio.it" data-enter="acccreate">' +
          '<button class="btn primary f" data-act="acccreate" data-key="acccreate">Manda l\'invito</button></div>' +
        '<button class="setting f" data-act="accadmin" data-key="accadmin">Ruolo<small id="accadminv">Base</small></button></div>' +
      asection(list.length + ' account',
        '<b>Base</b> guarda e gestisce le sue cose; <b>Amministratore</b> gestisce tutta BunkerPlex. Un account disattivato non entra più finché non lo riattivi.',
        rows, 'Nessun account.');
  }

  if (tab === 'access') {
    var rowsA = sess && sess.sessions ? sess.sessions.map(function (x) {
      return '<div class="acct">' + face(x.username, 'mid') + '<div class="ptext"><b>' + esc(x.username) + '</b><span class="pill">' + esc(x.device || 'Server') + '</span>' +
        '<small>Entrato il ' + when(x.created) + ' · ultimo uso ' + ago(x.last_seen) + '</small></div>' +
        '<div class="pacts"><button class="btn danger f" data-act="admsess" data-arg="' + x.id + '" data-key="asess-' + x.id + '">Chiudi</button></div></div>';
    }).join('') : '';
    var rowsL = srv.sessions.map(function (x) {
      return '<div class="acct">' + face(x.name || '?', 'mid') + '<div class="ptext"><b>' + esc(x.name || 'Account tolto') + '</b><span class="pill">' + esc(deviceLabel(x.device)) + '</span>' +
        '<small>Entrato il ' + when(x.created) + ' · ultimo uso ' + ago(x.last_seen) + '</small></div>' +
        '<div class="pacts"><button class="btn danger f" data-act="admlsess" data-arg="' + x.id + '" data-key="alsess-' + x.id + '">Chiudi</button></div></div>';
    }).join('');
    body = (sess && sess.error ? '<div class="panel"><p>' + dot(false) + ' ' + esc(sess.error) + '</p></div>'
        : asection('Server collegati agli account', 'Ogni server in cui un account è entrato. Chiudendolo smette di sincronizzare finché non si rientra con la password.',
          rowsA, 'Nessun accesso aperto.')) +
      asection('Su questo server', 'Browser, TV e telefoni entrati in ' + esc(srv.name) + '. Chiudendone uno, lì si torna a «Chi guarda?».', rowsL, 'Nessun accesso.');
  }

  if (tab === 'net') {
    if (!c) body = cloudNote;
    else {
      var srvRows = c.servers.map(function (x) {
        return '<div class="acct"><div class="ptext"><b>' + esc(x.name || x.sid) + '</b><span class="pill">' + esc(x.username) + '</span>' +
          (x.friends ? '<span class="pill">Condiviso con tutti</span>' : '<span class="pill">Solo i suoi PC</span>') +
          '<small>' + esc(x.url) + (x.lan ? ' · in casa ' + esc(x.lan) : '') + ' · aggiornato ' + ago(x.t) + '</small></div>' +
          '<div class="pacts"><button class="btn danger f" data-act="admsrv" data-arg="' + x.user_id + ':' + esc(x.sid) + '" data-key="asrv-' + esc(x.sid) + '-' + x.user_id + '">Togli dalla rubrica</button></div></div>';
      }).join('');
      var devRows = c.devices.map(function (x) {
        return '<div class="acct"><div class="ptext"><b>' + esc(x.label || x.host) + '</b><span class="pill">' + esc(x.username || '—') + '</span>' +
          '<span class="pill">' + (x.kind === 'app' ? 'App' : 'PC') + '</span><small>' + esc(x.host) + ' · entrato ' + ago(x.t) + '</small></div></div>';
      }).join('');
      body = asection('Server pubblicati', 'I server che si fanno trovare da tutti gli altri account o dagli altri PC dello stesso account.', srvRows, 'Nessuno.') +
        asection('Dispositivi nella rete', 'PC e app entrati nella rete Tailscale di BunkerPlex (al massimo 4 per account).', devRows, 'Nessuno.');
    }
  }

  if (tab === 'server') {
    var uRows = srv.users.map(function (x) {
      return '<div class="acct">' + face(x.name, 'mid') + '<div class="ptext"><b>' + esc(x.name) + '</b>' +
        (x.owner ? '<span class="pill">Proprietario</span>' : '') +
        (x.linked ? '<span class="pill">' + (x.admin ? 'Amministratore' : 'Base') + '</span>' : '<span class="pill">Senza account</span>') +
        (x.disabled ? '<span class="pill warn">Disattivato</span>' : x.linked && !x.online ? '<span class="pill warn">Non sincronizza</span>' : '') +
        '<small>Ultimo ingresso ' + ago(x.last_login) + ' · ' + x.sessions + (x.sessions === 1 ? ' accesso' : ' accessi') + '</small></div>' +
        (x.owner || x.id === auth.user.id ? '' : '<div class="pacts"><button class="btn danger f" data-act="admluser" data-arg="' + x.id + '" data-key="aluser-' + x.id + '">Togli da questo server</button></div>') +
        '</div>';
    }).join('');
    var gRows = srv.guests.map(function (x) {
      return '<div class="acct"><div class="ptext"><b>' + esc(x.name) + '</b>' + (x.approved ? '<span class="pill">Accettato</span>' : '<span class="pill warn">Da accettare</span>') +
        '<small>' + (x.last_seen ? 'Ultima visita ' + ago(x.last_seen) : 'Mai entrato') + '</small></div></div>';
    }).join('');
    body = '<div class="panel asec"><h2>' + esc(srv.name) + '</h2><dl class="kv">' +
        '<dt>Versione</dt><dd class="num">' + esc(srv.release || '—') + '</dd>' +
        '<dt>Aggiornamento automatico</dt><dd>' + astate(srv.auto_update, 'Attivo', 'Spento') + '</dd>' +
        '<dt>Condivisione</dt><dd>' + astate(srv.share, 'Attiva', 'Spenta') + '</dd></dl>' +
        '<label class="flabel" for="pcname" style="margin-top:1rem">Nome del server</label>' +
        '<div class="joined"><input class="field f" id="pcname" data-key="pcname" maxlength="30" value="' + esc(srv.name) + '">' +
          '<button class="btn f" data-act="admpcname" data-key="admpcname">Salva</button></div>' +
        // Icona o immagine con cui lo vedete tu e i tuoi amici nella scelta del server
        (CENTRAL && C.sid && C.role === 'owner' && !kidsNow()
          ? '<p class="flabel" style="margin-top:1rem">Aspetto nella scelta del server</p>' +
            '<div class="actions"><button class="btn f" data-act="cmylook" data-key="adm-look">Icona o immagine</button></div>' : '') +
        '<div class="actions"><a class="btn f" href="#/settings/updates" data-key="adm-upd2">Aggiornamenti</a>' +
          '<a class="btn f" href="#/settings/libraries" data-key="adm-libs">Raccolte</a>' +
          '<a class="btn f" href="#/settings/catalog" data-key="adm-cat">Schede</a>' +
          '<a class="btn f" href="#/settings/friends" data-key="adm-fr">Utenti e privacy</a>' +
          '<a class="btn f" href="#/settings/pcs" data-key="adm-pcs">PC e rete</a>' +
          '<button class="btn f" data-act="scan" data-key="adm-scan">Cerca file nuovi</button></div></div>' +
      asection('Account entrati qui', 'Chi togli da qui non perde l\'account: può rientrare. Le sue raccolte passano al proprietario.', uRows, 'Nessuno.') +
      (gRows ? asection('Utenti che entrano da fuori', '', gRows) : '');
  }

  return settingsShell('admin', 'Amministrazione', 'Gestisci tutta BunkerPlex. Sei <b>amministratore</b>.', tabs + body);
}

// Plancia → Utenti → scheda di un account: tutto quello che serve per gestirlo.
// Nella PWA centrale si chiede direttamente al servizio account (vale con qualunque
// server scelto); dal browser di un server passa dal server di casa.
function admCall(method, wpath, spath) {
  if (CENTRAL && C.token) return cloud(method, wpath, method === 'GET' || method === 'DELETE' ? undefined : {});
  return method === 'GET' ? api(spath) : api(spath, { method: method, headers: { 'Content-Type': 'application/json' }, body: '{}' });
}

var ULOG = { login: ['Entrato', 'ok'], login_fail: ['Password sbagliata', 'warn'], locked: ['Bloccato', 'warn'],
  logout: ['Uscito', ''], password: ['Password', ''], admin: ['Amministrazione', 'admin'] };

var UKIND = { server: 'Server', pwa: 'App web', tv: 'TV', app: 'App', browser: 'Browser' };
function ustamp(sec) {
  if (!sec) return '—';
  return new Date(sec * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function uhours(secs) {
  var h = secs / 3600;
  return h >= 10 ? Math.round(h) + ' h' : h >= 1 ? h.toFixed(1).replace('.', ',') + ' h' : Math.round(secs / 60) + ' min';
}
function uline(title, pills, small, act) {
  return '<div class="acct"><div class="ptext"><b>' + esc(title) + '</b>' + (pills || []).map(function (p) {
    return '<span class="pill' + (p[1] ? ' ' + p[1] : '') + '">' + esc(p[0]) + '</span>';
  }).join('') + (small ? '<small>' + esc(small) + '</small>' : '') + '</div>' + (act ? '<div class="pacts">' + act + '</div>' : '') + '</div>';
}
function uwatchTitle(w) {
  if (w.kind === 'episode' && w.show) return w.show + (w.season != null ? ' · S' + w.season + 'E' + w.episode : '') + (w.title && w.title !== w.show ? ' · ' + w.title : '');
  return w.title || w.k;
}

async function adminUserPage(id) {
  if (!adminHere()) { location.replace('#/settings'); return ''; }
  var d;
  try {
    var res = await Promise.all([admCall('GET', '/admin/users/' + id + '/detail', '/accounts/' + id + '/detail'),
      admCall('GET', '/admin/users', '/accounts').then(function (r) { return r.users || r; })]);
    d = res[0];
    cache.accounts = res[1];
  } catch (e) {
    return settingsShell('admin', 'Utente', '', '<div class="panel"><p>' + dot(false) + ' ' + esc(e.message) + '</p></div>' +
      '<div class="actions"><a class="btn f" href="#/settings/admin" data-key="ub-back">Torna agli utenti</a></div>');
  }
  cache.adminTab = 'users';
  cache.udetail = d;
  var u = d.user, isMe = auth.user && u.username.toLowerCase() === String(auth.user.name).toLowerCase();
  var title = u.invited ? (u.email || u.username) : u.username;
  var chips = (isMe ? '<span class="achip">Tu</span>' : '') +
    '<span class="achip' + (u.admin ? ' admin' : '') + '">' + (u.admin ? 'Amministratore' : 'Base') + '</span>' +
    (u.disabled ? '<span class="achip warn">Disattivato</span>' : u.invited ? '<span class="achip warn">Invitato</span>'
      : u.must_change ? '<span class="achip warn">Password provvisoria</span>' : '<span class="achip ok">Attivo</span>') +
    (u.locked_until ? '<span class="achip warn">Bloccato per password sbagliate</span>' : '');
  var lastLogin = (d.log.filter(function (x) { return x.ev === 'login'; })[0] || {}).t || 0;
  var lastSeen = d.sessions.reduce(function (m, x) { return Math.max(m, x.last_seen || 0); }, 0);
  var head = '<div class="panel asec uhead">' + face(title, 'big', u.avatar) + '<div class="ptext"><b class="uname">' + esc(title) + '</b>' + chips +
    (u.bio ? '<small>«' + esc(u.bio) + '»</small>' : '') + '</div></div>';

  var info = '<div class="panel asec"><h2>Account</h2><dl class="kv">' +
    '<dt>Email</dt><dd>' + esc(u.email || '—') + '</dd>' +
    '<dt>Google</dt><dd>' + esc(u.google ? u.google + (u.google_linked ? ' (collegato)' : ' (da collegare)') : '—') + '</dd>' +
    '<dt>Creato il</dt><dd>' + ustamp(u.created) + '</dd>' +
    '<dt>Ultimo ingresso</dt><dd>' + (lastLogin ? ustamp(lastLogin) : '—') + '</dd>' +
    '<dt>Ultima attività</dt><dd>' + (lastSeen ? ago(lastSeen) : '—') + '</dd>' +
    '<dt>Verifica in due passaggi</dt><dd>' + astate(u.totp, 'Attiva', 'Spenta') + (u.totp_trusted ? ' <small>' + u.totp_trusted + ' dispositivi ricordati</small>' : '') + '</dd>' +
    '<dt>Entra solo con Google</dt><dd>' + (u.no_password ? 'Sì' : 'No') + '</dd>' +
    '<dt>Mostra cosa guarda</dt><dd>' + astate(u.share_activity, 'Sì', 'No') + '</dd>' +
    (u.fails ? '<dt>Password sbagliate di fila</dt><dd class="num">' + u.fails + '</dd>' : '') +
    '</dl>' +
    (cache.editEmail === u.id ? '<div class="joined aedit"><input class="field f" id="acmail-' + u.id + '" data-key="acmail-' + u.id + '" type="email" autocapitalize="none" maxlength="120" placeholder="Vuota per toglierla" value="' + esc(u.email || '') + '" data-enter="accemailsave">' +
      '<button class="btn f" data-act="accemailsave" data-arg="' + u.id + '" data-key="acmails-' + u.id + '">Salva</button></div>' : '') +
    '</div>';

  var w = d.watch;
  var kpis = '<div class="akpis">' +
    akpi('active', uhours(w.secs), 'Guardato', w.first ? 'dal ' + new Date(w.first).toLocaleDateString('it-IT') : 'ancora niente') +
    akpi('catalog', w.movies, 'Film finiti', w.episodes + ' episodi finiti') +
    akpi('device', d.sessions.length, 'Accessi aperti', d.devices.push.length + ' con le notifiche') +
    akpi('pcs', d.servers.length, 'Server suoi', d.servers.filter(function (x) { return x.online; }).length + ' accesi adesso') + '</div>';

  var acts = [];
  if (!isMe) acts.push('<button class="btn f" data-act="accrole" data-arg="' + u.id + '" data-key="ua-role">' + (u.admin ? 'Rendi base' : 'Rendi amministratore') + '</button>');
  if (!isMe) acts.push('<button class="btn f" data-act="accactive" data-arg="' + u.id + '" data-key="ua-active">' + (u.disabled ? 'Riattiva' : 'Disattiva') + '</button>');
  acts.push('<button class="btn f" data-act="accemail" data-arg="' + u.id + '" data-key="ua-email">' + (u.email ? 'Cambia email' : 'Aggiungi email') + '</button>');
  acts.push('<button class="btn f" data-act="accreset" data-arg="' + u.id + '" data-key="ua-reset">' + (u.invited ? 'Rimanda l\'invito' : 'Nuova password provvisoria') + '</button>');
  if (u.must_change && (u.email || u.google)) acts.push('<button class="btn f" data-act="acclink" data-arg="' + u.id + '" data-key="ua-link">Copia link di attivazione</button>');
  if (!isMe && d.sessions.length) acts.push('<button class="btn f" data-act="ulogoutall" data-arg="' + u.id + '" data-key="ua-out">Esci ovunque</button>');
  if (u.totp) acts.push('<button class="btn f" data-act="utotpoff" data-arg="' + u.id + '" data-key="ua-totp">Spegni verifica in due passaggi</button>');
  var actions = '<div class="panel asec"><h2>Gestisci</h2><div class="actions uacts">' + acts.join('') + '</div></div>';

  // Registro: i primi 40, poi «Mostra tutto»
  var logAll = cache.ulogAll === u.id;
  var logRows = d.log.slice(0, logAll ? d.log.length : 40).map(function (x) {
    var l = ULOG[x.ev] || [x.ev, ''];
    return '<div class="ulog"><span class="ulogt">' + ustamp(x.t) + '</span><span class="pill ' + l[1] + '">' + esc(l[0]) + '</span>' +
      '<span class="ulogd">' + esc(x.detail || '') + '</span><small>' + esc([x.place, x.ip].filter(Boolean).join(' · ')) + '</small></div>';
  }).join('');
  var log = '<div class="panel asec"><h2>Registro<small> · ' + d.log.length + (d.log.length >= 300 ? '+' : '') + '</small></h2>' +
    '<p class="anote">Ingressi, password sbagliate, uscite e azioni dell\'amministratore, con la rete da cui arrivano (spesso è la casa del server da cui entra). Si tiene da metà dicembre 2026.</p>' +
    (logRows ? '<div class="ulogs">' + logRows + '</div>' : '<p class="aempty">Ancora niente.</p>') +
    (!logAll && d.log.length > 40 ? '<div class="actions"><button class="btn f" data-act="ulogall" data-arg="' + u.id + '" data-key="ua-logall">Mostra tutto</button></div>' : '') + '</div>';

  var sess = d.sessions.map(function (x) {
    return uline(x.device || 'Dispositivo', [[UKIND[x.kind] || 'Server']], 'Entrato il ' + ustamp(x.created) + ' · ultimo uso ' + ago(x.last_seen),
      '<button class="btn danger f" data-act="admsess" data-arg="' + x.id + '" data-key="us-' + x.id + '">Chiudi</button>');
  }).join('');

  var dv = d.devices;
  var devs = dv.network.map(function (x) { return uline(x.label || x.host, [['Rete BunkerPlex'], [x.kind === 'pc' ? 'PC' : 'App']], x.host + ' · entrato ' + ago(x.t)); }).join('') +
    dv.push.map(function (x) { return uline(x.label || 'Dispositivo', [['Notifiche'], [deviceLabel(x.kind)]], 'Dal ' + when(x.created) + (x.last_seen ? ' · visto ' + ago(x.last_seen) : '')); }).join('') +
    dv.cast.map(function (x) { return uline(x.name, [['TV per Trasmetti']], 'Vista ' + ago(x.t)); }).join('') +
    dv.samsung.map(function (x) { return uline(x.name || x.model || 'Samsung', [['TV Samsung']], (x.model || '') + ' · ' + ago(x.t)); }).join('');

  var srvs = d.servers.map(function (x) {
    var pills = [[x.online ? 'Acceso' : 'Spento', x.online ? '' : 'warn']];
    if (x.shared !== null) pills.push([x.shared ? 'Condiviso con tutti' : 'Non condiviso']);
    if (x.disk_low) pills.push(['Disco quasi pieno', 'warn']);
    return uline(x.name, pills, [x.version ? 'Versione ' + x.version : '', 'adottato il ' + when(x.created), x.last_seen ? 'ultimo segnale ' + ago(x.last_seen) : ''].filter(Boolean).join(' · '));
  }).join('') + d.published.map(function (x) {
    return uline(x.name || x.sid, [['Solo in rubrica']], x.url + ' · ' + ago(x.t),
      '<button class="btn danger f" data-act="admsrv" data-arg="' + u.id + ':' + esc(x.sid) + '" data-key="up-' + esc(x.sid) + '">Togli</button>');
  }).join('');

  var nowW = d.watching.map(function (a) {
    return a.items.map(function (it) {
      var t = it.show ? it.show + (it.season != null ? ' · S' + it.season + 'E' + it.episode : '') : it.title;
      return uline(t || 'Titolo', [[it.paused ? 'In pausa' : 'In onda', it.paused ? 'warn' : ''], [a.server]],
        (it.duration ? fmtTime(it.position || 0) + ' di ' + fmtTime(it.duration) + ' · ' : '') + ago(a.t));
    }).join('');
  }).join('');

  var seen = w.recent.map(function (x) {
    return uline(uwatchTitle(x), [[x.kind === 'movie' ? 'Film' : 'Episodio'], x.done ? ['Finito'] : null].filter(Boolean),
      new Date(x.day).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' }) + ' alle ' + x.hour + ':00 · ' + uhours(x.secs));
  }).join('');

  var lib = d.library;
  var libHtml = '<div class="panel asec"><h2>Visti e liste</h2><dl class="kv">' +
    '<dt>Titoli visti</dt><dd class="num">' + lib.seen + '</dd>' +
    '<dt>Iniziati</dt><dd class="num">' + lib.started + '</dd>' +
    '<dt>In «Da vedere»</dt><dd class="num">' + lib.watchlist + '</dd>' +
    (lib.profile_items ? '<dt>Righe dei profili</dt><dd class="num">' + lib.profile_items + '</dd>' : '') +
    lib.lists.map(function (l) { return '<dt>Lista «' + esc(l.name) + '»</dt><dd class="num">' + l.n + '</dd>'; }).join('') +
    '<dt>Profili «Chi guarda?»</dt><dd>' + (d.profiles.length ? esc(d.profiles.map(function (p) { return p.name || 'Principale'; }).join(', ')) : 'Solo il principale') + '</dd>' +
    '<dt>Backup dei suoi server</dt><dd>' + (d.backups.n ? d.backups.n + ' · ultimo ' + ago(d.backups.last) : '—') + '</dd>' +
    '</dl></div>';

  var STATE = { open: 'Aperta', done: 'Aggiunto', no: 'Rifiutata' };
  var reqs = d.requests.sent.map(function (r) { return uline(r.title || r.k, [['Chiesta a tutti' + (r.who ? ' · inserita da ' + r.who : '')], [STATE[r.state] || r.state, r.state === 'open' ? 'warn' : '']], ustamp(r.created)); }).join('') +
    d.requests.received.map(function (r) { return uline(r.title || r.k, [['Presa in carico · chiesta da ' + (r.who || '—')], [STATE[r.state] || r.state, r.state === 'open' ? 'warn' : '']], ustamp(r.created)); }).join('');

  var so = d.social;
  var comm = so.comments.map(function (c) {
    return uline('«' + c.text + '»', [['Sotto una visione di ' + (c.owner || '—')]], ustamp(c.t),
      '<button class="btn danger f" data-act="ucomdel" data-arg="' + c.id + '" data-key="uc-' + c.id + '">Togli</button>');
  }).join('');

  var nots = d.notices.map(function (n) { return uline(n.title || n.kind || 'Avviso', [[n.kind || 'avviso']], ustamp(n.t) + (n.body ? ' · ' + String(n.body).slice(0, 120) : '')); }).join('');

  var danger = '';
  if (!isMe) {
    var ask = cache.udel === u.id;
    danger = '<div class="panel asec udanger"><h2>' + (u.invited ? 'Annulla l\'invito' : 'Elimina l\'account') + '</h2>' +
      (u.invited ? '<p class="anote">L\'invito non vale più e l\'email si può invitare di nuovo.</p>'
        : '<p class="anote">Si cancella <b>tutto</b>, per sempre: accessi su ogni dispositivo, profili, visti e ripresa, liste, statistiche, mi piace e commenti, richieste, avvisi, foto e registro. ' +
          (d.servers.length ? 'I suoi <b>' + d.servers.length + ' server</b> vengono scollegati: tornano alla pagina di adozione e chi è davanti al PC li può adottare (i video restano lì). ' : '') +
          'Non si può annullare.</p>') +
      (ask && !u.invited ? '<label class="flabel" for="udelname">Per confermare scrivi <b>' + esc(u.username) + '</b></label>' +
          '<div class="joined"><input class="field f" id="udelname" data-key="udelname" autocomplete="off" autocapitalize="none" data-enter="udelgo">' +
          '<button class="btn danger f" data-act="udelgo" data-arg="' + u.id + '" data-key="udelgo">Elimina per sempre</button></div>'
        : '<div class="actions"><button class="btn danger f" data-act="udelask" data-arg="' + u.id + '" data-key="udelask">' + (u.invited ? 'Annulla invito' : 'Elimina account…') + '</button></div>') +
      '</div>';
  }

  var body = '<div class="actions"><a class="btn f" href="#/settings/admin" data-key="ub-back">‹ Tutti gli utenti</a>' +
    '<a class="btn primary f" href="#/stats/' + id + '" data-key="ub-stats">Statistiche</a></div>' +
    head + kpis + actions + info +
    (nowW ? asection('Sta guardando adesso', '', nowW) : '') +
    log +
    asection('Accessi aperti', 'Server, app, TV e browser in cui è entrato. Chiudendone uno lì deve rientrare con la password.', sess, 'Nessun accesso aperto.') +
    asection('Dispositivi', 'Nella rete di BunkerPlex, con le notifiche, TV per Trasmetti.', devs, 'Nessuno.') +
    asection('Server', 'I server che ha adottato (e quelli solo nella sua rubrica).', srvs, 'Nessun server: guarda quelli degli altri.') +
    asection('Visioni recenti', 'Ora per ora, dalle statistiche (le ultime 150 righe).', seen, 'Nessuna visione registrata.') +
    libHtml +
    asection('Richieste', '', reqs, 'Nessuna richiesta.') +
    asection('Social', so.likes_given + ' mi piace dati · ' + so.likes_received + ' ricevuti · ' + so.comments_received + ' commenti ricevuti', comm, 'Nessun commento scritto.') +
    asection('Avvisi ricevuti', 'Gli ultimi 60.', nots, 'Nessun avviso.') +
    danger;
  return settingsShell('admin', title, 'Scheda dell\'utente · tutto quello che serve per gestirlo.', body);
}

// Amici: due BunkerPlex in case diverse si mostrano a vicenda le raccolte.
// Si manda una richiesta, l'altro la accetta, e da li' in poi fa tutto da solo.
var QUALITIES = [['720', '720p (consigliata: leggera per la tua linea)'], ['1080', '1080p'], ['orig', 'Originale (serve una linea molto veloce)']];

function whenSeen(sec) {
  if (!sec) return 'mai collegato';
  var d = new Date(sec * 1000);
  return 'ultimo accesso ' + d.toLocaleDateString('it-IT') + ' alle ' + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

// Come si arriva a questo server da fuori casa: di solito il Tailscale dentro
// BunkerPlex; se il servizio account non lo offre, la porta aperta sul router
// I tuoi altri PC (stesso account): le loro raccolte si vedono da qui, prima
// dalla rete di casa e, fuori casa, da Tailscale.


// I dispositivi dell'account nella rete di BunkerPlex: PC e app fuori casa, al massimo 4.
// Togliere libera subito il posto; se questo PC aspetta un posto, si sceglie chi esce.
function devicesLabel(d) {
  var kind = d.kind === 'pc' ? 'PC' : 'App';
  var st = d.online ? dot(true) + ' collegato' : dot(false) + ' spento';
  return { kind: kind, st: st };
}

function devicesPanel(dv) {
  if (!dv || !dv.devices) return '';
  var rows = dv.devices.map(function (d) {
    var l = devicesLabel(d);
    var btn = d.this ? '' : dv.waiting
      ? '<button class="btn f" data-act="devreplace" data-arg="' + esc(d.id) + '" data-key="dev-' + esc(d.id) + '">Togli e fai entrare questo PC</button>'
      : '<button class="btn danger f" data-act="devdel" data-arg="' + esc(d.id) + '" data-key="dev-' + esc(d.id) + '">Togli</button>';
    return '<div class="folder"><div class="where"><b>' + esc(d.label) + (d.this ? ' · questo PC' : '') + '</b><small>' + l.kind + ' · ' + l.st + '</small></div>' + btn + '</div>';
  }).join('');
  return '<div class="panel"><h2>I tuoi dispositivi<small> · ' + dv.devices.length + ' di ' + (dv.limit || 4) + '</small></h2>' +
    (dv.waiting ? '<p>' + dot(false) + ' Questo PC non è entrato nella rete di BunkerPlex: l\'account ha già ' + (dv.limit || 4) +
      ' dispositivi. Scegli quale togliere.</p>' : '') +
    (rows ? '<div class="lib">' + rows + '</div>' : '<p>Nessun dispositivo nella rete, per ora.</p>') +
    '<p class="kvnote">I PC e le app (telefono, tablet, TV fuori casa) con cui raggiungi gli altri server e i tuoi PC. Ogni account ne ha al massimo ' +
    (dv.limit || 4) + ': togline uno per far posto a un altro. Le app si tolgono da sole poco dopo che le chiudi.</p></div>';
}

// Fuori casa: cosa serve, in breve
function awayPanel() {
  return '<div class="panel"><h2>Fuori casa</h2>' +
    '<p>Fuori casa l\'app (telefono, tablet, TV) e il browser usano da soli l\'<b>indirizzo pubblico</b> del server: ' +
    'non serve installare niente e non c\'è niente da accendere. Si entra sempre con il proprio account.</p>' +
    '<p>Gli altri utenti ci arrivano solo se condividi (Impostazioni → Utenti e privacy).</p></div>';
}

// Popup quando questo PC non entra nella rete perche' l'account ha gia' 4 dispositivi
function openDevicesPopup() {
  api('/devices').then(function (dv) {
    var opts = (dv.devices || []).filter(function (d) { return !d.this; }).map(function (d) {
      var l = devicesLabel(d);
      return { value: d.id, label: d.label + ' · ' + l.kind + (d.online ? ' · collegato' : ' · spento') };
    });
    opts.push({ value: '', label: 'Non ora' });
    openPicker('Hai già ' + (dv.limit || 4) + ' dispositivi nella rete di BunkerPlex: quale togli per far entrare questo PC?', opts, '', function (id) {
      if (!id) return;
      toast('Tolgo il dispositivo e faccio entrare questo PC…');
      post('/devices/replace', { id: id }).then(function () { toast('Fatto: questo PC è nella rete di BunkerPlex'); render(); },
        function (e) { toast(e.message); });
    });
  }, function () { /* servizio account non raggiungibile: resta la notifica */ });
}

function reachState(sh) {
  var pm = sh.portmap || {}, tn = sh.tailnet || {};
  if (!sh.on) return 'Condivisione spenta: da fuori non entra nessuno.';
  if (sh.manual) return dot(true) + ' Gli altri utenti ti raggiungono a <b>' + esc(sh.address) + '</b> (indirizzo scritto a mano).';
  if (tn.on) return dot(true) + ' Collegato alla rete di BunkerPlex con il Tailscale integrato (<b>' + esc(tn.ip) + '</b>): niente porte da aprire sul router.';
  if (tn.running && !tn.error && !(pm.ok && pm.public)) return 'Mi collego alla rete di BunkerPlex…';
  if (sh.tailscale) return dot(true) + ' Gli altri utenti ti raggiungono con il Tailscale installato sul computer (<b>' + esc(sh.address) + '</b>).';
  if (pm.ok && pm.public) return dot(true) + ' Tailscale integrato non disponibile: uso la porta aperta sul router (' + esc(pm.method) + '), <b>' + esc(sh.address) + '</b>.';
  if (tn.error && tn.supported !== false) return dot(false) + ' Non riesco a collegarmi alla rete di BunkerPlex: ' + esc(tn.error) + '. Riprovo da solo.';
  if (!sh.auto_port) return 'Apertura della porta sul router spenta: scrivi tu il tuo indirizzo quando mandi una richiesta.';
  if (pm.error) return dot(false) + ' Tailscale integrato non disponibile e il router non apre la porta da solo: ' + esc(pm.error) + '.';
  return 'Mi collego alla rete di BunkerPlex…';
}

// La condivisione di questo server con gli amici dell'account (gruppo «Server»): un
// interruttore, il nome che vedono e lo stato del collegamento. Dal 15/12/2026 gli
// amici sono tutti gli account: condividere vuol dire farlo vedere a tutti.
function serverSharePanel(af, sh) {
  if (!af || !af.linked) return '';
  if (af.supported === false) {
    return '<div class="panel"><h2>Condividi con gli altri utenti</h2><p><span class="nodot">●</span> Il servizio account va aggiornato.</p></div>';
  }
  var state = af.sharing
    ? (af.published ? 'Tutti gli account BunkerPlex vedono le raccolte di questo server' : 'Gli altri utenti non ti raggiungono ancora')
    : 'Nessun altro vede le raccolte di questo server (tu vedi quelle degli altri). Se condividi, le vedono tutti gli account, in casa e fuori';
  return '<div class="panel"><h2>Condividi con gli altri utenti</h2>' +
    swRow('Condividi le raccolte di questo server con tutti gli altri utenti', !!af.sharing, 'data-act="afshare" data-arg="' + (af.sharing ? 0 : 1) + '" data-key="afshare"', state) +
    '<label class="flabel" for="pcname">Nome del server (lo vedono gli altri utenti in «Cosa guardi oggi?»)</label>' +
    '<div class="inline"><input class="field f" id="pcname" data-key="pcname" data-enter="pcname" autocomplete="off" maxlength="30" value="' + esc(af.pc || '') + '">' +
    '<button class="btn f" data-act="pcname" data-key="pcname-save">Salva</button></div>' +
    '<p class="kvnote">Gli altri utenti entrano come ospiti: vedono solo le tue raccolte e possono soltanto guardare. Vale solo per questo server: con più server scegli tu quali condividere.</p></div>' +
    guestQualityPanel(sh);
}

// Qualita' per gli amici: la decide chi condivide, perche' i video viaggiano sulla sua
// linea di casa. Sopra il tetto gli amici ricevono il video convertito.
function guestQualityPanel(sh) {
  if (!sh || !sh.guest_quality) return '';
  var opts = [['720', 'Fino a 720p'], ['1080', 'Fino a 1080p'], ['orig', 'Originale']];
  return '<div class="panel"><h2>Qualità per gli altri utenti</h2><div class="actions">' + opts.map(function (o) {
    return '<button class="btn f' + (sh.guest_quality === o[0] ? ' primary' : '') + '" data-act="guestq" data-arg="' + o[0] + '" data-key="guestq-' + o[0] + '">' + o[1] + '</button>';
  }).join('') + '</div><p class="kvnote">I video per gli altri utenti passano dalla tua linea di casa. Sopra questa qualità li ricevono convertiti, da qualsiasi app guardino. «Originale» manda il file com\'è (4K compreso): serve una linea veloce in uscita.</p></div>';
}

// Come il server riconosce il tuo account (gruppo «Server»): il collegamento del server
// all'account e l'ingresso di chi e' in casa quando manca Internet.
function serverAccessPanel(u) {
  if (!u || u.guest || kidsNow()) return '';
  var relogin = u.online || u.home ? '' : '<p><span class="nodot">●</span> Il server non riesce più a parlare con il tuo account ' +
    '(password cambiata su un altro dispositivo). Funziona lo stesso; per riprendere la sincronizzazione scrivi la password.</p>' +
    (TVLOGIN ? '<div class="actions"><a class="btn primary f" href="#/tvlogin" data-key="tvrelogin">Entra dal telefono</a></div>' : accountForm(u.name, true));
  var offline = u.manager && !u.home ? swRow('Senza Internet, chi è in casa entra senza password', auth.home_offline !== false,
    'data-act="homeoff" data-arg="' + (auth.home_offline !== false ? 0 : 1) + '" data-key="homeoff"',
    'Solo quando questo server non raggiunge Internet, solo dalla rete di casa: si guarda e basta, le impostazioni non si cambiano') : '';
  if (!relogin && !offline) return '';
  return '<div class="panel"><h2>Accesso a questo server</h2>' + relogin + offline + '</div>';
}



// Un segno sulla voce Impostazioni quando c'e' una richiesta da guardare
function markRequests() {
  var el = rail.querySelector('[data-key=nav-settings]');
  if (el) el.classList.toggle('alert', shareRequests > 0);
}

// Regolazioni che valgono solo per il dispositivo da cui si guarda
var ANIMS = [['', 'Automatiche'], ['full', 'Complete'], ['lite', 'Ridotte']];
var POSTERS = [['', 'Normali'], ['big', 'Grandi']];

function labelOf(list, key) {
  for (var i = 0; i < list.length; i++) if (list[i][0] === (key || '')) return list[i][1];
  return list[0][1];
}

function devicePanel() {
  var auto = !device.anim && device.slow ? ' (ridotte: questo dispositivo è lento)' : '';
  return '<div class="panel"><h2>Preferenze di visione</h2>' +
    '<p>Animazioni e locandine seguono il tuo ' + (auth && auth.user && auth.user.linked ? 'account' : 'PC') +
      ' su ogni TV, telefono e PC dove entri. Restano di questo dispositivo solo l\'aspetto da TV e il riconoscimento dei dispositivi lenti.</p>' +
    '<button class="setting f" data-act="devanim" data-key="devanim">Animazioni<small>' + labelOf(ANIMS, device.anim) + auto + '</small></button>' +
    '<button class="setting f" data-act="devposters" data-key="devposters">Locandine nelle raccolte<small>' + labelOf(POSTERS, device.posters) + '</small></button>' +
    (TV ? '' : swRow('Aspetto da TV', TVLOOK, 'data-act="devtv" data-key="devtv"',
      SMART_TV ? 'Acceso da solo su questa smart TV' : 'Per il browser di una smart TV')) +
    '</div>';
}

// ---------------------------------------------------------------- Nuova raccolta / rinomina

function newLibPage() {
  var ideas = ['Film', 'Serie TV', 'Cartoni', 'Documentari', 'Anime', 'Concerti'].filter(function (n) {
    return !libs.some(function (l) { return norm(l.name) === norm(n); });
  });
  return '<div class="page"><div class="toolbar"><h1>Nuova raccolta</h1></div><div class="panel">' +
    '<p>Dai un nome alla raccolta: sarà la voce che vedi nel menu. Subito dopo scegli le cartelle da cui prendere i video.</p>' +
    '<div class="inline"><input class="field f" id="libname" data-key="libname" data-enter="createlib" data-autofocus autocomplete="off" maxlength="40" placeholder="Il nome che vuoi">' +
    '<button class="btn primary f" data-act="createlib" data-key="createlib">Crea e scegli le cartelle</button></div>' +
    (ideas.length ? '<p style="margin:1.2rem 0 .5rem">Oppure parti da un\'idea:</p><div>' + ideas.map(function (n) {
      return '<button class="chip f" data-act="idea" data-arg="' + esc(n) + '" data-key="idea-' + esc(n) + '">' + esc(n) + '</button>';
    }).join('') + '</div>' : '') +
    '<div class="actions"><button class="btn f" data-act="goback" data-key="cancel">Annulla</button></div></div></div>';
}

function renamePage(id) {
  var lib = libById(id);
  if (!lib) throw new Error('Questa raccolta non esiste più.');
  cache.rename = lib.id;
  return '<div class="page"><div class="toolbar"><h1>Rinomina raccolta</h1></div><div class="panel">' +
    '<p>Il nuovo nome compare subito nel menu e nella Home.</p>' +
    '<div class="inline"><input class="field f" id="libname" data-key="libname" data-enter="renamelib" data-autofocus autocomplete="off" maxlength="40" value="' + esc(lib.name) + '">' +
    '<button class="btn primary f" data-act="renamelib" data-key="renamelib">Salva</button></div>' +
    '<div class="actions"><button class="btn f" data-act="goback" data-key="cancel">Annulla</button></div></div></div>';
}

// ---------------------------------------------------------------- Scelta di una cartella del PC

async function browsePage(id) {
  var lib = libById(id);
  if (!lib) { await loadLibs(true); lib = libById(id); }
  if (!lib) throw new Error('Questa raccolta non esiste più.');
  var q = parseQuery(location.hash);
  var d = await api('/browse?path=' + encodeURIComponent(q.path || ''));
  if (q.replace) cache.browseReplace = { lib: lib.id, display: q.replace };
  else if (!cache.browseReplace || cache.browseReplace.lib !== lib.id) cache.browseReplace = null;
  cache.browse = { lib: lib.id, path: d.path };

  var list = d.dirs.map(function (x, n) {
    return '<button class="result dir f"' + (n === 0 ? ' data-autofocus' : '') + ' data-act="browse" data-arg="' + esc(x.path) + '" data-key="dir-' + n + '">' +
      '<span class="dirico">' + (d.root ? IC.disk : IC.folder) + '</span><span><b>' + esc(x.name) + '</b></span></button>';
  }).join('');
  if (!list) {
    list = d.root
      ? '<p><b>Non vedo i dischi del computer.</b> Rilancia <b>Installa BunkerPlex</b>: è lui a collegarli a Docker, una volta per tutte.</p>'
      : '<p>Qui dentro non ci sono altre cartelle.</p>';
  }

  return '<div class="page"><div class="toolbar"><h1>Cartelle di «' + esc(lib.name) + '»</h1></div>' +
    '<div class="panel">' +
    (cache.browseReplace && cache.browseReplace.lib === lib.id
      ? '<p>Sugli altri PC questa raccolta usa <b>' + esc(cache.browseReplace.display) + '</b>. Scegli dove stanno qui gli stessi video.</p>' : '') +
    '<p>Entra nella cartella che contiene i video (vanno bene anche le sottocartelle) e premi «Usa questa cartella». ' +
    'Puoi ripetere per aggiungerne altre.</p>' +
    '<p>Sei in: <b>' + esc(d.display) + '</b>' + (d.videos ? ' · ' + d.videos + ' video qui dentro' : '') + '</p>' +
    '<div class="actions" style="margin-top:0">' +
      (d.root ? '' : '<button class="btn primary f" data-act="usefolder" data-key="use">' + IC.check + 'Usa questa cartella</button>') +
      (d.parent ? '<button class="btn f" data-act="browse" data-arg="' + esc(d.parent) + '" data-key="up">Cartella superiore</button>' : '') +
      '<button class="btn f" data-act="goback" data-key="cancel">Fine</button>' +
    '</div>' +
    '<div style="margin-top:1rem">' + list + '</div></div>' +
    (TV ? '' : '<div class="panel"><h2>Oppure incolla il percorso</h2>' +
      '<p>In Esplora risorse apri la cartella, fai clic sulla barra dell\'indirizzo, copia il percorso e incollalo qui:</p>' +
      '<div class="inline"><input class="field f" id="pastepath" data-key="pastepath" data-enter="pastefolder" autocomplete="off" placeholder="Es. G:\\Video\\Film">' +
      '<button class="btn f" data-act="pastefolder" data-key="pastego">Aggiungi</button></div></div>') +
    '</div>';
}

// ---------------------------------------------------------------- Riproduzione

async function play(id, fromStart, at, viaParty) {
  // Un altro titolo, scelto qui: si esce dalla visione insieme
  if (party && !viaParty && String(id) !== String(party.item)) partyEnd('Hai lasciato la visione insieme');
  // Collegato a una TV (icona in alto): il video parte li' e qui si apre il telecomando
  if (castOn()) { castSend(id, fromStart ? 0 : (at > 0 ? at : null)); return; }
  // Un OK ripetuto mentre il video si prepara non apre un secondo player
  if (Date.now() - (play.at || 0) < 2500) return;
  play.at = Date.now();
  // Subito un segno sul pulsante: il server puo' metterci un attimo a rispondere
  var btn = document.activeElement;
  var mark = btn && btn.classList && btn.classList.contains('btn');
  if (mark) btn.classList.add('busy');
  var p;
  try { p = await api('/play/' + id); } catch (e) {
    play.at = 0;
    if (e.data && e.data.missing) missingBox(e.data.missing); else toast(e.message);
    return;
  } finally { if (mark) btn.classList.remove('busy'); }
  if (fromStart) p.start = 0;
  if (at > 0) p.start = at;
  // Il player dell'app TV si fa vivo col server con questo nome: dal telefono lo si comanda (Guarda su)
  if (TV && castId) {
    p.cast_id = castId; p.cast_name = tvName();
    // Anche col servizio account (Trasmetti dai telefoni dello stesso account, ovunque)
    if (acctTvOk()) { p.cast_cloud = new URL('/cast/tv', location.href).href; p.cast_auth = 'Bearer ' + C.token; p.cast_sid = C.sid; }
  }
  p.can_cast = canCast() && !p.friend;      // «Trasmetti» nel player del telefono
  // Guardare insieme: il player nativo parla da se' con la sala
  if (party && String(p.id) === String(party.item)) {
    p.party = { url: new URL('/party/' + party.code, location.href).href, auth: 'Bearer ' + C.token, me: party.me, ver: party.ver };
    p.can_cast = false;
  }
  // Online: qualita' adattiva nel player nativo (elenco HLS a piu' qualita', vedi abrOk)
  p.abr_on = !!p.abr && !p.friend && hereReach() === 'net';
  // In locale (stesso PC o stessa rete del server) la velocita' della linea non si mostra
  p.local = hereLocal(p);
  if (APP) {
    if (CENTRAL) p.server_base = C.base;
    // Lingue scelte per questa serie o saga sugli altri dispositivi dell'account
    if (p.group && langMemo()[p.group]) p.lang_memo = langMemo()[p.group];
    tvApp.play(JSON.stringify(p));
    return;
  }
  cache.pendingPlay = p;
  location.hash = '#/play/' + id;
}

// I sottotitoli partono spenti; solo quelli forzati (cartelli e frasi in un'altra
// lingua) si accendono da soli: prima gli italiani, poi quelli senza lingua.
function forcedSub(subs) {
  var best = -1;
  (subs || []).forEach(function (s, i) {
    if (!s.forced) return;
    if (s.lang === 'it' && (best < 0 || subs[best].lang !== 'it')) best = i;
    else if (!s.lang && best < 0) best = i;
  });
  return best;
}

// Preferenze del player, ricordate su questo dispositivo (volume, sottotitoli, salti…)
function playerPrefs() {
  try { return JSON.parse(localStorage.getItem('fpPlayer')) || {}; } catch (e) { return {}; }
}
function savePlayerPrefs(prefs) {
  try { localStorage.setItem('fpPlayer', JSON.stringify(prefs)); } catch (e) { /* niente */ }
  pushPrefs();
}

// Lingua audio e sottotitoli ricordate per serie o saga (p.group dal server): scelte
// in un episodio valgono per gli altri, dove quella lingua c'e'. Seguono l'account.
var LANG2 = { ita: 'it', eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', jpn: 'ja', por: 'pt', rus: 'ru', chi: 'zh', zho: 'zh', kor: 'ko' };
function lang2(code) { code = String(code || '').toLowerCase(); return code === 'und' ? '' : (LANG2[code] || code.slice(0, 2)); }
function langMemo() {
  try { return JSON.parse(localStorage.getItem('fpLangs')) || {}; } catch (e) { return {}; }
}
function storeLangMemo(m) {
  try { localStorage.setItem('fpLangs', JSON.stringify(m)); } catch (e) { /* niente */ }
}
function rememberLang(group, what, value) {
  if (!group) return;
  var m = langMemo(), g = m[group] || {};
  if (value) g[what] = value; else delete g[what];
  g.t = Date.now();
  m[group] = g;
  var keys = Object.keys(m).sort(function (a, b) { return (m[b].t || 0) - (m[a].t || 0); });
  keys.slice(150).forEach(function (k) { delete m[k]; });     // le piu' vecchie si dimenticano
  storeLangMemo(m);
  if (auth && auth.user) post('/me/prefs', { langs: m }).catch(function () {});
}
// Quelle dell'account si uniscono a quelle di qui: per ogni serie vale la scelta piu' recente
function mergeLangMemo(remote) {
  if (!remote || typeof remote !== 'object') return;
  var m = langMemo();
  Object.keys(remote).forEach(function (k) {
    if (remote[k] && (!m[k] || (remote[k].t || 0) > (m[k].t || 0))) m[k] = remote[k];
  });
  storeLangMemo(m);
}
// Il sottotitolo che somiglia di piu' a quello ricordato (-1 se in quella lingua non c'e')
function memoSub(subs, want) {
  if (!want || !want.lang) return -1;
  var best = -1, score = 0;
  (subs || []).forEach(function (s, i) {
    if (s.lang !== want.lang) return;
    var sc = 1 + (!!s.forced === !!want.forced ? 4 : 0) + (!!s.online === !!want.online ? 2 : 0) + (s.label === want.label ? 1 : 0);
    if (!!s.forced !== !!want.forced && s.forced) sc = 0.5;        // forzati al posto dei completi: solo se non c'e' altro
    if (sc > score) { score = sc; best = i; }
  });
  return best;
}
function memoAudio(audios, want) {
  if (!want || !want.lang) return -1;
  var best = -1, score = 0;
  (audios || []).forEach(function (a) {
    if (lang2(a.lang) !== want.lang) return;
    var sc = 1 + (want.title && a.title === want.title ? 4 : 0) + (want.ch && a.channels === want.ch ? 2 : 0);
    if (sc > score) { score = sc; best = a.index; }
  });
  return best;
}

var SEEK_STEPS = { short: [5, 10], normal: [10, 30], long: [30, 60] };
var SUB_SIZES = [['s', 'Piccoli'], ['', 'Normali'], ['l', 'Grandi'], ['xl', 'Molto grandi']];
var FITS = [['contain', 'Adatta (tutto il video)'], ['cover', 'Riempi lo schermo (ritaglia i bordi)'], ['fill', 'Allarga (deforma)']];
var SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

// Icone del player: a linee come quelle del menu; piene solo Play, Pausa e Successivo
var PIC = {
  rew: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5a7.5 7.5 0 1 1-7.5 7.5M14.5 3 12 5.5 14.5 8"/></svg>',
  fwd: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5a7.5 7.5 0 1 0 7.5 7.5M9.5 3 12 5.5 9.5 8"/></svg>',
  subs: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 12h2.5M12.5 12H17M7 15.5h6M15.5 15.5H17"/></svg>',
  opts: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h8M16 8h4M4 16h3M11 16h9"/><circle cx="14" cy="8" r="2"/><circle cx="9" cy="16" r="2"/></svg>',
  fsOn: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>',
  fsOff: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M15 20v-5h5M9 20v-5H4"/></svg>',
  pip: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12.5 12H18v4h-5.5z"/></svg>',
  airplay: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1.5"/><path d="M12 14.5 17 20H7z"/></svg>'
};
// Apple TV: dall'iPhone, dall'iPad o dal Mac (Safari) il video va all'Apple TV con AirPlay.
// Il bottone compare solo se c'e' un'Apple TV sulla rete (vedi startPlayer).
var AIRPLAY = HLS && !!window.WebKitPlaybackTargetAvailabilityEvent;
// Bottoni del player a destra: come i pulsanti della barra in alto, solo icona che al
// passaggio (o col telecomando) si allarga col nome, e accanto il tasto della tastiera
function pLabel(text, key) {
  return '<span class="plbl">' + text + (key ? '<kbd>' + key + '</kbd>' : '') + '</span>';
}
var SUBS_BTN = '<button class="pbtn lb" data-p="subs" aria-label="Sottotitoli">' + PIC.subs + pLabel('Sottotitoli', 'S') + '</button>';
function skipIcon(kind) { return '<span class="sk">' + PIC[kind] + '<b></b></span>'; }

async function playRoute(id) {
  var p = cache.pendingPlay && String(cache.pendingPlay.id) === String(id) ? cache.pendingPlay : await api('/play/' + id);
  cache.pendingPlay = null;
  var pip = !!(document.pictureInPictureEnabled && HTMLVideoElement.prototype.requestPictureInPicture);
  return {
    // Sulla TV i salti si fanno con ← → del telecomando e il volume con i suoi tasti:
    // quei bottoni ('pc') restano solo su PC e telefono. Sul telefono Play e salti
    // stanno al centro, a portata di pollice (.pmid).
    html: '<div class="player" id="player"><video playsinline' + (AIRPLAY ? ' x-webkit-airplay="allow"' : '') + '></video>' +
      '<div class="pspin" aria-hidden="true"></div><div class="note" role="status"></div>' +
      '<div class="skipfx" aria-hidden="true"></div><div class="pflash" aria-hidden="true"></div>' +
      '<div class="top"><button class="pbtn" data-p="exit" data-tip="Indietro (Esc)" aria-label="Indietro">' + IC.back + '</button>' +
        '<div class="ptitle"><b>' + esc(p.title) + '</b>' + '<span>' +
          (p.subtitle ? '<em>' + esc(p.subtitle) + '</em>' : '') +
          // Qualita' che arriva adesso (sempre automatica): risoluzione, HDR, velocita' della linea
          '<i class="pq" title="Qualità automatica: segue la connessione"><i class="pqr">' + esc(p.quality || '') +
          '</i><i class="pqh"></i><i class="pqb"></i></i></span>' + '</div>' +
        '<span class="pends"></span></div>' +
      '<div class="pmid">' +
        '<button class="pbtn" data-p="back">' + skipIcon('rew') + '</button>' +
        '<button class="pbtn main" data-p="toggle" aria-label="Play o pausa">' + IC.pause + '</button>' +
        '<button class="pbtn" data-p="fwd">' + skipIcon('fwd') + '</button></div>' +
      '<button class="pskip" data-p="intro" hidden>Salta intro</button>' +
      // Scheda dei titoli di coda: prossimo episodio, film dopo nella collezione o fine
      '<div class="pcard" hidden><small>' + (p.next ? 'Prossimo episodio' : p.saga ? 'Prossimo film della collezione' : 'Titoli di coda') +
        '</small><b>' + esc(p.next ? p.next_label || '' : p.saga ? p.saga.title || '' : p.title || '') + '</b>' +
        '<div class="pcard-b"><button class="pcb" data-p="credits">Guarda i titoli di coda</button>' +
        '<button class="pcb go" data-p="cardgo"><i></i><span>' + (p.next ? 'Episodio successivo' : p.saga ? 'Film successivo' : 'Fine') +
        '</span></button></div></div>' +
      '<div class="bottom">' +
        '<div class="pbar"><span class="ptime cur">0:00</span>' +
          '<div class="ptrack"><input class="seek" type="range" min="0" max="' + Math.max(1, Math.floor(p.duration)) + '" step="1" value="0" aria-label="Posizione nel video">' +
            '<div class="rail"><i class="buf"></i><i class="fill"></i></div><i class="knob"></i><span class="ptip"></span></div>' +
          '<button class="ptime end" data-p="remain" title="Durata o tempo che manca"></button></div>' +
        '<div class="ctl">' +
          '<button class="pbtn main" data-p="toggle" data-tip="Play / Pausa (Spazio)" aria-label="Play o pausa">' + IC.pause + '</button>' +
          '<button class="pbtn pc" data-p="back">' + skipIcon('rew') + '</button>' +
          '<button class="pbtn pc" data-p="fwd">' + skipIcon('fwd') + '</button>' +
          '<div class="pvol pc"><button class="pbtn" data-p="mute" data-tip="Audio sì / no (M)" aria-label="Audio sì o no">' + IC.vol + '</button>' +
            '<input class="vol" type="range" min="0" max="100" step="5" value="100" aria-label="Volume"></div>' +
          '<span class="prate" hidden></span>' +
          '<span class="phint">← → salta · ↓ comandi</span><span class="grow"></span>' +
          '<span class="pgrp">' +
          (p.next ? '<button class="pbtn wide" data-p="next" aria-label="Episodio successivo">' + IC.next + '<span>Successivo</span><kbd>N</kbd></button>' : '') +
          (p.subs.length ? SUBS_BTN : '') +
          '<button class="pbtn lb" data-p="menu" aria-label="Opzioni">' + PIC.opts + pLabel('Opzioni', 'O') + '</button>' +
          (canCast() ? '<button class="pbtn lb" data-p="cast" aria-label="Trasmetti su una TV">' + IC.cast + pLabel('Trasmetti', '') + '</button>' : '') +
          (AIRPLAY ? '<button class="pbtn lb" data-p="airplay" aria-label="Guarda su Apple TV" hidden>' + PIC.airplay + pLabel('Apple TV', '') + '</button>' : '') +
          (pip ? '<button class="pbtn lb pc" data-p="pip" aria-label="Finestra sopra le altre">' + PIC.pip + pLabel('Finestra', '') + '</button>' : '') +
          '<button class="pbtn lb pc" data-p="fs" aria-label="Schermo intero">' + PIC.fsOn + pLabel('Schermo intero', 'F') + '</button>' +
        '</span></div></div></div>',
    mount: function () { startPlayer(p); }
  };
}

function canDecode(v, codec, bits) {
  // Browser delle Samsung fino al 2022: dice di saper leggere l'H.265 ma con il video copiato
  // restava per sempre su «Conversione in corso» (Dr House, H.265 10 bit): il PC lo converte
  if (TIZEN_VER > 0 && TIZEN_VER < 7) return false;
  var type = codec === 'hevc' ? (bits === 10 ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L123.B0') : '';
  if (!type) return false;
  type = 'video/mp4; codecs="' + type + '"';
  try {
    if (window.MediaSource && MediaSource.isTypeSupported && !MediaSource.isTypeSupported(type)) return false;
    return v.canPlayType(type) === 'probably';
  } catch (e) { return false; }
}

// ---- Lettore nativo delle TV Samsung (AVPlay) --------------------------------------
// Nell'app Samsung (TIZEN_APP) il video lo legge il lettore della TV, come ExoPlayer
// nell'app Android: MKV, H.265/HDR, AC3/E-AC3 partono dal file originale, senza che il
// PC converta niente. Il lettore disegna il video sotto la pagina (la pagina diventa
// trasparente) e il player di BunkerPlex resta quello di sempre: avVideo() gli presenta
// AVPlay come se fosse un <video> (tempo, play/pausa, eventi), e i sottotitoli li
// disegna lui leggendo il WebVTT. Si spegne da Collegamento e visione (bpAvplay = 'off').
var AV_KEY = 'bpAvplay';
var avplayLog = [];                  // cosa ha provato il lettore della TV (si vede se il video non parte)
function avplayOn() {
  if (!TIZEN_APP) return false;
  try { if (localStorage.getItem(AV_KEY) === 'off') return false; } catch (e) { /* niente */ }
  return !!(window.webapis && webapis.avplay);
}

// Il file originale va al lettore della TV? (DTS e TrueHD le Samsung recenti non li leggono)
function avplayDirect(p) {
  if (p.friend || /\/api\/friend\//.test(p.url || '')) return false;
  var vc = p.vcodec || '', ac = p.acodec;
  if (vc && !/^(h264|hevc|mpeg4|mpeg2video|vp9|av1|vc1|msmpeg4v3|mjpeg)$/.test(vc)) return false;
  return !(ac && /^(dts|truehd|mlp)$/.test(ac));
}

function avVideo(el, root) {
  var av = webapis.avplay, on = {}, subBox = document.createElement('div');
  var s = { src: '', state: 'none', paused: true, ended: false, seeking: false, t: 0, dur: NaN,
    ready: 0, err: null, want: false, seekTo: -1, w: 0, h: 0, vol: 1, muted: false, cues: [], gen: 0, lastTick: 0 };
  subBox.className = 'avsub';
  root.appendChild(subBox);
  // La superficie del lettore: senza questo <object> AVPlay non ha dove disegnare
  var surf = document.createElement('object');
  surf.type = 'application/avplayer';
  surf.className = 'avsurf';
  root.insertBefore(surf, root.firstChild);
  document.documentElement.classList.add('avplay');

  function emit(type) {
    (on[type] || []).slice().forEach(function (f) { try { f.call(o, { type: type, target: o }); } catch (e) { console.error(e); } });
  }
  function rect() {
    try { av.setDisplayRect(0, 0, 1920, 1080); } catch (e) { /* niente */ }
    try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) { /* niente */ }
  }
  function stop() {
    s.gen++;
    try { av.stop(); } catch (e) { /* niente */ }
    try { av.close(); } catch (e) { /* niente */ }
    s.state = 'none'; s.ready = 0;
  }
  function info() {
    try {
      (av.getTotalTrackInfo() || []).forEach(function (t) {
        if (t.type !== 'VIDEO') return;
        var x = JSON.parse(t.extra_info || '{}');
        s.w = +x.Width || 0; s.h = +x.Height || 0;
      });
    } catch (e) { /* niente */ }
  }
  function startPlay() {
    try { av.play(); s.state = 'playing'; s.paused = false; emit('play'); emit('playing'); } catch (e) { fail(4, 'play ' + (e && (e.name || e.message) || e)); }
  }
  function fail(code, why) {
    s.err = { code: code, message: String(why || '') };
    avplayLog.push('errore ' + (why || code));
    emit('error');
  }
  function showSub() {
    var t = s.t, txt = '';
    for (var i = 0; i < s.cues.length; i++) {
      var c = s.cues[i];
      if (c.a <= t && t < c.b) txt += (txt ? '<br>' : '') + c.x;
      else if (c.a > t) break;
    }
    if (subBox.innerHTML !== txt) subBox.innerHTML = txt;
  }
  function open(url) {
    stop();
    var gen = s.gen;
    s.src = url; s.err = null; s.ended = false; s.t = 0; s.dur = NaN; s.seekTo = -1;
    if (!url) return;
    avplayLog.push((/\/api\/hls\//.test(url) ? 'conversione' : 'originale') + (/vcopy=1/.test(url) ? ' (video copiato)' : ''));
    try {
      av.open(url);
      rect();
      // 4K: il lettore lo vuole sapere prima (sulle TV che non lo sono, non cambia niente)
      try { av.setStreamingProperty('SET_MODE_4K', 'TRUE'); } catch (e) { /* niente */ }
      av.setListener({
        onbufferingstart: function () { if (gen === s.gen) { s.ready = 2; emit('waiting'); } },
        onbufferingcomplete: function () { if (gen === s.gen) { s.ready = 4; emit('canplay'); if (!s.paused) emit('playing'); } },
        oncurrentplaytime: function (ms) {
          if (gen !== s.gen) return;
          s.t = ms / 1000;
          s.seeking = false;
          showSub();
          var now = Date.now();
          if (now - s.lastTick > 240) { s.lastTick = now; emit('timeupdate'); }
        },
        onstreamcompleted: function () {
          if (gen !== s.gen) return;
          s.ended = true; s.paused = true;
          try { av.stop(); } catch (e) { /* niente */ }
          emit('pause'); emit('ended');
        },
        onerror: function (type) { if (gen === s.gen) fail(/NETWORK|CONNECTION/i.test(String(type)) ? 2 : 4, type); },
        onevent: function () {}, onsubtitlechange: function () {}, ondrmevent: function () {}
      });
      s.state = 'preparing';
      av.prepareAsync(function () {
        if (gen !== s.gen) return;
        s.ready = 4;
        try { s.dur = av.getDuration() / 1000 || NaN; } catch (e) { /* niente */ }
        info();
        // (un salto chiesto qui dentro si fa subito dopo, prima di partire)
        emit('loadedmetadata');
        s.state = 'ready';
        emit('canplay');
        var go = function () { if (gen === s.gen && s.want) startPlay(); };
        if (s.seekTo >= 0) {
          var at = s.seekTo; s.seekTo = -1;
          av.seekTo(Math.round(at * 1000), go, go);
        } else go();
      }, function (e) { if (gen === s.gen) fail(4, 'prepare ' + (e && (e.name || e.message) || e)); });
    } catch (e) { fail(4, 'open ' + (e && (e.name || e.message) || e)); }
  }

  var o = {
    el: el, style: el.style, textTracks: el.textTracks, isAvplay: true,
    addEventListener: function (t, f) { (on[t] = on[t] || []).push(f); },
    removeEventListener: function (t, f) { on[t] = (on[t] || []).filter(function (g) { return g !== f; }); },
    appendChild: function (n) { return el.appendChild(n); },
    removeChild: function (n) { return el.removeChild(n); },
    querySelectorAll: function (q) { return el.querySelectorAll(q); },
    getAttribute: function (n) { return n === 'src' ? (s.src || null) : el.getAttribute(n); },
    removeAttribute: function (n) { if (n === 'src') open(''); },
    canPlayType: function () { return 'probably'; },
    load: function () {},
    play: function () {
      s.want = true;
      if (s.state === 'ready' || s.state === 'paused' || s.state === 'playing') {
        if (s.ended && s.src) { open(s.src); s.want = true; return Promise.resolve(); }
        startPlay();
      }
      return Promise.resolve();
    },
    pause: function () {
      s.want = false;
      if (s.state === 'playing') {
        try { av.pause(); } catch (e) { /* niente */ }
        s.state = 'paused'; s.paused = true; emit('pause');
      }
    },
    // Lingua audio dal file originale: l'n-esima traccia audio (come -map 0:a:n sul PC)
    selectAudio: function (n) {
      try {
        var list = (av.getTotalTrackInfo() || []).filter(function (t) { return t.type === 'AUDIO'; });
        if (!list[n]) return false;
        av.setSelectTrack('AUDIO', list[n].index);
        return true;
      } catch (e) { return false; }
    },
    // Sottotitoli: WebVTT (url) disegnati sopra il video; '' li toglie
    subs: function (url, opt) {
      if (url === s.subUrl) return;
      s.subUrl = url;
      var gen = s.subGen = (s.subGen || 0) + 1;
      s.cues = []; subBox.innerHTML = '';
      if (!url) return;
      fetch(url, opt || { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (text) {
        if (gen !== s.subGen) return;
        s.cues = parseVtt(text);
        showSub();
      }).catch(function () {});
    },
    destroy: function () {
      stop(); s.src = '';
      if (surf.parentNode) surf.parentNode.removeChild(surf);
      if (subBox.parentNode) subBox.parentNode.removeChild(subBox); document.documentElement.classList.remove('avplay'); }
  };
  Object.defineProperty(o, 'src', { get: function () { return s.src; }, set: function (u) { open(String(u || '')); } });
  Object.defineProperty(o, 'currentTime', {
    get: function () { return s.seekTo >= 0 ? s.seekTo : s.t; },
    set: function (t) {
      t = Math.max(0, +t || 0);
      if (s.state === 'preparing' || s.state === 'none') { s.seekTo = t; return; }
      var gen = s.gen;
      s.seeking = true; s.t = t; s.ended = false;
      emit('seeking'); emit('waiting');
      try {
        av.seekTo(Math.round(t * 1000), function () { if (gen === s.gen) { s.seeking = false; emit('seeked'); if (!s.paused) emit('playing'); } },
          function () { if (gen === s.gen) s.seeking = false; });
      } catch (e) { s.seeking = false; }
    }
  });
  [['duration', function () { return s.dur; }], ['paused', function () { return s.paused; }],
    ['ended', function () { return s.ended; }], ['seeking', function () { return s.seeking; }],
    ['readyState', function () { return s.ready; }], ['error', function () { return s.err; }],
    ['videoWidth', function () { return s.w; }], ['videoHeight', function () { return s.h; }],
    ['buffered', function () { return { length: 0, start: function () { return 0; }, end: function () { return 0; } }; }]
  ].forEach(function (g) { Object.defineProperty(o, g[0], { get: g[1] }); });
  // Volume e muto: li fa il telecomando della TV; qui si ricordano soltanto
  Object.defineProperty(o, 'volume', { get: function () { return s.vol; }, set: function (x) { s.vol = x; } });
  Object.defineProperty(o, 'muted', { get: function () { return s.muted; }, set: function (x) { s.muted = !!x; } });
  // Velocita': il lettore della TV va solo a 1x
  Object.defineProperty(o, 'playbackRate', { get: function () { return 1; }, set: function () {} });
  Object.defineProperty(o, 'defaultPlaybackRate', { get: function () { return 1; }, set: function () {} });
  // Il player della TV si chiude anche quando l'app va in secondo piano (tasto Home)
  document.addEventListener('visibilitychange', function () {
    if (document.hidden && s.state === 'playing') o.pause();
  });
  return o;
}

// WebVTT -> [{a: inizio s, b: fine s, x: html}] (solo corsivo e grassetto)
function parseVtt(text) {
  var out = [];
  String(text || '').replace(/\r/g, '').split(/\n\n+/).forEach(function (block) {
    var lines = block.split('\n'), i = 0;
    while (i < lines.length && lines[i].indexOf('-->') < 0) i++;
    var m = i < lines.length && /((?:\d+:)?\d+:\d+[.,]\d+)\s*-->\s*((?:\d+:)?\d+:\d+[.,]\d+)/.exec(lines[i]);
    if (!m) return;
    var x = lines.slice(i + 1).join('\n').trim();
    if (!x) return;
    x = esc(x.replace(/<(?!\/?[ib]>)[^>]*>/g, '')).replace(/&lt;(\/?[ib])&gt;/g, '<$1>').replace(/\n/g, '<br>');
    out.push({ a: vttSec(m[1]), b: vttSec(m[2]), x: x });
  });
  out.sort(function (p, q) { return p.a - q.a; });
  return out;
}
function vttSec(t) {
  var p = t.replace(',', '.').split(':').map(parseFloat);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

// La smart TV passa all'HLS per la conversione (vedi TV_HLS), da ora in poi
function useTvHls() {
  if (!TV_HLS || HLS) return false;
  HLS = true;
  try { localStorage.setItem(TV_HLS_KEY, '1'); } catch (e) { /* vale fino alla chiusura */ }
  return true;
}

// L'HLS a piu' qualita' dove il browser non lo legge da se' (Chrome, Edge e Firefox sul
// computer): hls.js (vendor/, licenza Apache 2.0), caricato solo quando serve
function hlsJsOk() {
  return !TIZEN_APP && !APP && !!window.MediaSource && typeof MediaSource.isTypeSupported === 'function' &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028,mp4a.40.2"');
}
function hlsJs() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsJs.p) {
    hlsJs.p = new Promise(function (ok, ko) {
      var sc = document.createElement('script');
      sc.src = '/vendor/hls.light.min.js';
      sc.onload = function () { if (window.Hls) ok(window.Hls); else ko(new Error('hls')); };
      sc.onerror = function () { hlsJs.p = null; ko(new Error('hls')); };
      document.head.appendChild(sc);
    });
  }
  return hlsJs.p;
}

function startPlayer(p) {
  var root = document.getElementById('player');
  var v = root.querySelector('video'), seek = root.querySelector('.seek'), vol = root.querySelector('.vol');
  var note = root.querySelector('.note'), track = root.querySelector('.ptrack');
  var fillEl = track.querySelector('.fill'), bufEl = track.querySelector('.buf'), railEl = track.querySelector('.rail');
  var knob = track.querySelector('.knob'), tipEl = track.querySelector('.ptip');
  var curEl = root.querySelector('.ptime.cur'), endEl = root.querySelector('.ptime.end'), endsEl = root.querySelector('.pends');
  var rateEl = root.querySelector('.prate'), flashEl = root.querySelector('.pflash');
  var introBtn = root.querySelector('.pskip'), card = root.querySelector('.pcard');
  var cardFill = card && card.querySelector('.go i');
  var subsBtn = root.querySelector('.ctl [data-p=subs]'), muteBtn = root.querySelector('[data-p=mute]');
  var fsBtn = root.querySelector('[data-p=fs]');
  var airBtn = root.querySelector('[data-p=airplay]');
  if (airBtn) {
    v.addEventListener('webkitplaybacktargetavailabilitychanged', function (e) { airBtn.hidden = e.availability !== 'available'; });
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', function () {
      airBtn.classList.toggle('on', !!v.webkitCurrentPlaybackTargetIsWireless);
      if (v.webkitCurrentPlaybackTargetIsWireless) toast('Ora il video è sull\'Apple TV: comandi qui sul telefono');
    });
  }
  // App Samsung: il video lo legge il lettore della TV (vedi avVideo), dal file originale
  // quando lo sa leggere
  if (avplayOn()) {
    v = avVideo(v, root);
    p.browser_direct = avplayDirect(p);
  }
  var all = function (sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)); };
  // Sottotitoli dentro il file (anche quelli a immagini dei Blu-ray), letti come testo dal PC:
  // il browser non li vede nel file, e con la conversione non viaggiano col video
  function newSubs(list) {
    return (list || []).filter(function (x) { return !p.subs.some(function (y) { return y.url === x.url; }); });
  }
  p.subs = p.subs.concat(newSubs(p.esubs));
  var prefs = playerPrefs();
  var LOADING = 'Caricamento…', CONVERTING = 'Conversione in corso…', RECONNECT = 'Riprendo il collegamento…';
  var st = {
    id: p.id, v: v, offset: 0, transcoding: !p.browser_direct, loaded: false, dragging: false, sub: forcedSub(p.subs), done: false,
    audio: 0, audios: [], rate: 1, at: p.start || 0, pending: null, loadId: 0,
    height: 0, bw: 0, stalls: [], qcool: 0, lastLoad: 0,
    lastT: -1, lastMove: Date.now(), recov: 0, recovAt: 0, fatal: false, endAt: null, sleepAt: 0, sleepEnd: false,
    introOn: false, introOff: false, card: false, cardOff: false, cardLeft: 10
  };
  p.intro_start = p.intro_start || 0; p.intro_end = p.intro_end || 0; p.credits = p.credits || 0;
  p.recap_start = p.recap_start || 0; p.recap_end = p.recap_end || 0;
  // Sottotitoli scelti negli altri episodi della serie (o film della saga)
  var memo = p.group ? langMemo()[p.group] || {} : {};
  if (memo.sub) {
    var ms = memoSub(p.subs, memo.sub);
    if (ms >= 0) st.sub = ms;
    else if (p.subs_online && !p.friend) {
      setTimeout(function () {
        if (player === st) toast('Sottotitoli in ' + (memo.sub.name || memo.sub.lang) + ' non presenti: li trovi su internet dal menu');
      }, 2500);
    }
  }
  function noteSub() {
    var s = st.sub >= 0 ? p.subs[st.sub] : null;
    rememberLang(p.group, 'sub', s && s.lang && !s.forced
      ? { lang: s.lang, forced: false, online: !!s.online, label: s.label, name: s.label.split(' · ')[0] } : null);
  }
  // Se questo dispositivo sa decodificare il video originale (es. H.265), il PC lo
  // copia cosi' com'e' invece di ricodificarlo: quasi nessun lavoro per il processore.
  st.vcopy = v.isAvplay ? /^(h264|hevc|vp9|av1)$/.test(p.vcodec || '') : canDecode(v, p.vcodec, p.bits);
  st.hlsId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  // Qualita' adattiva online: se il lettore del dispositivo legge l'HLS da se' (Safari,
  // Chrome su Android, lettore delle TV Samsung) gli si da' l'elenco con piu' qualita' e
  // sceglie lui, pezzo per pezzo, quella che la connessione regge: niente pause.
  function abrOk() {
    return !!p.abr && !p.friend && hereReach() === 'net' && !st.abrOff &&
      (nativeHls() || hlsJsOk());
  }
  function nativeHls() { return v.isAvplay || HLS || !!v.canPlayType('application/vnd.apple.mpegurl'); }
  // Online, con un file che il browser legge e una linea che lo regge: l'originale, senza conversione
  function origOk() {
    return !!p.orig_ok && !!p.browser_direct && p.kbps > 0 && !p.friend && !st.origOff && !v.isAvplay;
  }
  // Se la qualita' adattiva non va: il percorso di sempre
  function abrFallback() {
    dropHls();
    st.abr = false;
    st.abrOff = true;
    st.transcoding = !p.browser_direct || st.audio > 0;
    st.loaded = false;
    showQuality();
    load(st.at);
  }
  function dropHls() {
    if (!st.hls) return;
    try { st.hls.destroy(); } catch (e) { /* niente */ }
    st.hls = null;
  }
  st.abr = false;
  document.body.classList.add('playing');

  function pos() { return st.transcoding ? st.offset + v.currentTime : v.currentTime; }
  // La qualita' accanto al titolo, sempre automatica: risoluzione che arriva adesso,
  // HDR se lo schermo riceve il video originale (le conversioni lo portano a SDR) e la
  // velocita' della linea. Quando la risoluzione cambia il riquadro si accende un attimo
  // invece di un avviso: niente scritte sopra il film.
  function vClass() {
    if (!v.videoHeight) return 0;
    var h = Math.max(v.videoHeight, Math.round(v.videoWidth * 9 / 16));
    return [480, 720, 1080, 2160].reduce(function (a, b) { return Math.abs(b - h) < Math.abs(a - h) ? b : a; });
  }
  function bwNow() {
    var e = st.hls && st.hls.bandwidthEstimate;
    return e > 0 ? e / 1e6 : st.bw || 0;
  }
  function fmtBw(bw) { return bw >= 1 ? bw.toFixed(bw < 10 ? 1 : 0).replace('.', ',') + ' Mbit/s' : ''; }
  function qualityText() {
    var q = vClass();
    var res = q ? qualityLabel(q) : (p.quality || '');
    var hdr = !!p.hdr && (st.orig || (!st.abr && (!st.transcoding || (st.vcopy && !st.height))));
    return { res: res, hdr: hdr, bw: hereLocal(p) ? '' : fmtBw(bwNow()) };
  }
  function showQuality() {
    var el = root.querySelector('.ptitle .pq');
    if (!el) return;
    var t = qualityText();
    el.children[0].textContent = t.res;
    el.children[1].textContent = t.hdr ? 'HDR' : '';
    el.children[2].textContent = t.bw;
    el.classList.toggle('empty', !t.res && !t.bw);
    if (t.res && st.shownRes && t.res !== st.shownRes) {
      el.classList.remove('bump');
      void el.offsetWidth;                                  // riparte l'animazione
      el.classList.add('bump');
    }
    if (t.res) st.shownRes = t.res;
  }
  v.addEventListener('resize', function () { if (player === st) showQuality(); });
  function dur() { return p.duration || (isFinite(v.duration) ? v.duration : 0); }
  function shown() { return st.dragging ? +seek.value : (st.pending !== null ? st.pending : pos()); }
  function steps() { return SEEK_STEPS[prefs.step] || SEEK_STEPS.normal; }
  function two(n) { return (n < 10 ? '0' : '') + n; }

  function showTime() {
    var t = shown(), d = dur();
    var pct = d ? Math.max(0, Math.min(100, t / d * 100)) : 0;
    curEl.textContent = fmtTime(t);
    endEl.textContent = prefs.remain && d ? '−' + fmtTime(d - t) : fmtTime(d);
    fillEl.style.width = pct + '%';
    knob.style.left = pct + '%';
    if (d) {   // a che ora finisce, alla velocita' scelta
      var end = new Date(Date.now() + Math.max(0, d - t) / st.rate * 1000);
      var h = end.getHours();
      endsEl.textContent = (h === 1 ? 'Finisce all\'' : 'Finisce alle ') + h + ':' + two(end.getMinutes());
    }
  }

  // Quanto video e' gia' arrivato: la parte piu' chiara della barra
  function showBuffer() {
    var b = v.buffered, ct = v.currentTime, end = 0, d = dur();
    if (!d) return;
    for (var i = 0; i < b.length; i++) if (b.start(i) <= ct + 1 && b.end(i) > end) end = b.end(i);
    bufEl.style.width = Math.min(100, ((st.transcoding ? st.offset : 0) + end) / d * 100) + '%';
  }

  // Tacche sulla barra: inizio e fine della sigla, inizio dei titoli di coda
  function drawMarks() {
    all('.rail .cut').forEach(function (c) { c.parentNode.removeChild(c); });
    var d = dur();
    if (!d) return;
    [p.intro_end > 0 && p.intro_start > 1 ? p.intro_start : 0, p.intro_end,
     p.recap_end > 0 && p.recap_start > 1 ? p.recap_start : 0, p.recap_end, p.credits].forEach(function (t) {
      if (t > 0 && t < d) railEl.insertAdjacentHTML('beforeend', '<i class="cut" style="left:' + (t / d * 100) + '%"></i>');
    });
  }
  function partName(t) {
    if (p.intro_end > 0 && t >= p.intro_start && t < p.intro_end) return 'Sigla';
    if (p.recap_end > 0 && t >= p.recap_start && t < p.recap_end) return 'Riassunto';
    if (p.credits > 0 && t >= p.credits) return 'Titoli di coda';
    return '';
  }
  function showTip(f) {
    var w = track.clientWidth, t = f * dur(), name = partName(t);
    tipEl.innerHTML = esc(fmtTime(t)) + (name ? '<small>' + name + '</small>' : '');
    var half = tipEl.offsetWidth / 2;
    tipEl.style.left = Math.max(half, Math.min(w - half, f * w)) + 'px';
    track.classList.add('hover');
  }

  function applyLook() {
    var s = steps();
    all('[data-p=back]').forEach(function (b) {
      b.querySelector('b').textContent = s[0];
      b.setAttribute('aria-label', 'Indietro di ' + s[0] + ' secondi');
      b.setAttribute('data-tip', 'Indietro ' + s[0] + ' s (←)');
    });
    all('[data-p=fwd]').forEach(function (b) {
      b.querySelector('b').textContent = s[1];
      b.setAttribute('aria-label', 'Avanti di ' + s[1] + ' secondi');
      b.setAttribute('data-tip', 'Avanti ' + s[1] + ' s (→)');
    });
    all('.pmid [data-tip]').forEach(function (b) { b.removeAttribute('data-tip'); });
    v.style.objectFit = prefs.fit || 'contain';
    root.className = root.className.replace(/\s*subs-\w+/g, '') + (prefs.subsize ? ' subs-' + prefs.subsize : '');
    v.volume = prefs.volume === undefined ? 1 : prefs.volume;
    v.muted = !!prefs.muted;
    vol.value = v.muted ? 0 : Math.round(v.volume * 100);
    vol.style.setProperty('--v', vol.value + '%');
    muteBtn.innerHTML = v.muted || !v.volume ? IC.mute : IC.vol;
    showTime();
  }

  function setToggle(paused) {
    all('[data-p=toggle]').forEach(function (b) { b.innerHTML = paused ? IC.play : IC.pause; });
    root.classList.toggle('paused', paused);
  }

  // Segnale al centro dopo un comando (Play, Pausa, volume): compare e svanisce
  function flash(html) {
    flashEl.innerHTML = html;
    flashEl.classList.remove('show');
    void flashEl.offsetWidth;
    flashEl.classList.add('show');
  }

  // La rotella gira mentre il video si carica o si converte
  function setNote(text) { note.textContent = text; busy(); }
  function busy() {
    var t = note.textContent;
    root.classList.toggle('busy', !st.fatal && (st.waiting || t === LOADING || t === CONVERTING || t === RECONNECT));
  }

  function showSubs() {
    if (v.isAvplay) {          // lettore della TV: i sottotitoli li disegna avVideo
      var sb = p.subs[st.sub];
      v.subs(sb ? sb.url + (st.transcoding ? '?offset=' + st.offset.toFixed(1) : '') : '', apiOpt({ cache: 'no-store' }));
      for (var j = 0; j < v.textTracks.length; j++) v.textTracks[j].mode = 'disabled';
    } else
    for (var i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = i === st.sub ? 'showing' : 'disabled';
    if (subsBtn) subsBtn.classList.toggle('on', st.sub >= 0);
  }

  function tracks() {
    Array.prototype.slice.call(v.querySelectorAll('track')).forEach(function (t) { v.removeChild(t); });
    (st.blobs || []).forEach(function (u) { URL.revokeObjectURL(u); });
    st.blobs = [];
    p.subs.forEach(function (s, i) {
      var t = document.createElement('track');
      t.kind = 'subtitles'; t.label = s.label; if (s.lang) t.srclang = s.lang;
      var src = s.url + (st.transcoding ? '?offset=' + st.offset.toFixed(1) : '');
      if (i === st.sub) t.default = true;
      v.appendChild(t);
      // App web: il server sta su un altro indirizzo e il browser rifiuta i sottotitoli
      // di un altro sito («Unsafe attempt to load URL»). Si scaricano a parte e il
      // <track> li legge da una copia locale (blob:), che e' dello stesso sito.
      if (CENTRAL && /^https?:/.test(src) && src.indexOf(location.origin + '/') !== 0) {
        var load = st.loadId;
        fetch(src, apiOpt({ cache: 'no-store' })).then(function (r) {
          if (!r.ok) throw new Error(r.status);
          return r.blob();
        }).then(function (b) {
          if (player !== st || load !== st.loadId || !t.parentNode) return;
          var u = URL.createObjectURL(new Blob([b], { type: 'text/vtt' }));
          st.blobs.push(u);
          t.src = u;
          showSubs();
        }).catch(function () {});
      } else {
        t.src = src;
      }
    });
    setTimeout(showSubs, 0);
  }

  // Apre (o riapre) il video al secondo 'at'. Nel file originale basta spostarsi;
  // in conversione il flusso riparte da li'.
  function load(at) {
    at = Math.max(0, Math.min(at, Math.max(0, dur() - 3)));
    clearTimeout(st.seekTimer);
    st.pending = null;
    st.at = at;
    st.lastMove = Date.now();
    var id = ++st.loadId;
    st.lastLoad = Date.now();
    if (!st.abr || !st.loaded) dropHls();
    if (st.abr && !st.loaded && !nativeHls()) {
      // Chrome, Edge, Firefox sul computer: l'HLS lo legge hls.js (sopra il lettore del browser)
      st.offset = 0;
      st.loaded = true;
      setNote(LOADING);
      showQuality();
      hlsJs().then(function (H) {
        if (player !== st || id !== st.loadId) return;
        if (!H.isSupported()) throw new Error('hls');
        var h = st.hls = new H({ maxBufferLength: 30, maxMaxBufferLength: 90, startPosition: at > 1 ? at : -1 });
        h.on(H.Events.ERROR, function (e, d) {
          if (!d || !d.fatal || player !== st || st.hls !== h) return;
          if (d.type === H.ErrorTypes.NETWORK_ERROR && (st.hlsRetry = (st.hlsRetry || 0) + 1) <= 3) { h.startLoad(); return; }
          if (d.type === H.ErrorTypes.MEDIA_ERROR && !st.hlsMedia) { st.hlsMedia = true; h.recoverMediaError(); return; }
          abrFallback();
        });
        h.on(H.Events.FRAG_LOADED, function () { st.hlsRetry = 0; if (player === st) showQuality(); });
        h.loadSource(p.abr + '/' + st.hlsId + '-' + id + '/master.m3u8?audio=' + st.audio);
        h.attachMedia(v);
        tracks();
        v.defaultPlaybackRate = st.rate;
        v.playbackRate = st.rate;
        var pr2 = v.play();
        if (pr2 && pr2.catch) pr2.catch(function () { if (id === st.loadId && v.paused) setNote('Premi Play per avviare'); });
      }).catch(function () { if (player === st && id === st.loadId) abrFallback(); });
      return;
    }
    if (st.abr && !st.loaded) {
      st.offset = 0;
      v.src = p.abr + '/' + st.hlsId + '-' + id + '/master.m3u8?audio=' + st.audio;
      tracks();
      setNote(LOADING);
      v.addEventListener('loadedmetadata', function once() {
        v.removeEventListener('loadedmetadata', once);
        if (id === st.loadId && at > 1) v.currentTime = at;
      });
      showQuality();
    } else if (st.abr) {
      v.currentTime = at;
    } else if (st.transcoding) {
      st.offset = at;
      var q = '?start=' + at.toFixed(1) + (st.vcopy ? '&vcopy=1' : '') + (st.audio ? '&audio=' + st.audio : '') +
        (st.height ? '&height=' + st.height : '');
      // Safari (iPhone, iPad, Mac) non legge un MP4 senza lunghezza: lo stesso flusso in HLS
      var src = HLS || v.isAvplay ? p.transcode.replace('/api/transcode/', '/api/hls/') + '/' + st.hlsId + '-' + id + '/index.m3u8' + q
        : p.transcode + q;
      if (HLS && !CENTRAL && v.webkitCurrentPlaybackTargetIsWireless) {
        // Su Apple TV (AirPlay) i pezzi li chiede l'Apple TV, che non ha il cookie
        // dell'accesso: la conversione la apre prima l'iPhone, poi basta l'indirizzo
        st.waitSrc = id;
        v.pause();
        fetch(src, { credentials: 'same-origin' }).catch(function () {}).then(function () {
          if (id !== st.loadId || player !== st) return;
          st.waitSrc = 0;
          v.src = src;
          var pr2 = v.play();
          if (pr2 && pr2.catch) pr2.catch(function () {});
        });
      } else v.src = src;
      tracks();
      setNote(CONVERTING);
      // Smart TV (browser): se il flusso MP4 non parte entro 8 s si riprova in HLS (e la TV lo ricorda)
      if (TV_HLS && !HLS && !v.isAvplay) {
        setTimeout(function () {
          if (player === st && id === st.loadId && !st.fatal && v.readyState < 2 && useTvHls()) load(st.at);
        }, 8000);
      }
    } else if (!st.loaded) {
      v.src = p.url;
      tracks();
      v.addEventListener('loadedmetadata', function once() {
        v.removeEventListener('loadedmetadata', once);
        if (id === st.loadId && at > 1 && !st.transcoding) v.currentTime = at;
      });
    } else {
      v.currentTime = at;
    }
    st.loaded = true;
    v.defaultPlaybackRate = st.rate;
    v.playbackRate = st.rate;
    if (st.waitSrc === id) return;
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () { if (id === st.loadId && v.paused) setNote('Premi Play per avviare'); });
  }

  // Salto: nel file originale subito; in conversione si aspetta che si smetta di
  // premere, altrimenti ogni pressione farebbe ripartire la conversione sul PC.
  function seekTo(t) {
    t = Math.max(0, Math.min(t, Math.max(0, dur() - 3)));
    if (st.party && !st.partyQuiet) partyAct({ act: 'seek', pos: t });
    clearTimeout(st.seekTimer);
    if (!st.transcoding) { load(t); showTime(); checkMarks(t); return; }
    st.pending = t;
    seek.value = t;
    showTime();
    checkMarks(t);
    st.seekTimer = setTimeout(function () { load(t); }, 450);
  }

  // Riapre il video dal punto in cui era: per quando si blocca o cade il collegamento.
  function recover(message) {
    if (st.recov >= 3) {
      st.fatal = true;
      v.pause();
      setNote('Il video non riparte. Controlla che il PC sia acceso e il disco collegato, poi premi Play.');
      return;
    }
    st.recov++;
    st.recovAt = Date.now();
    st.loaded = false;
    load(st.at);
    setNote(message || RECONNECT);
  }

  function report(ended) {
    if (st.done || (!ended && pos() < 5)) return;
    post('/progress/' + p.id, { position: pos(), duration: dur(), ended: !!ended }).catch(function () {});
  }

  function wake() {
    root.classList.remove('idle');
    clearTimeout(st.idle);
    // Mentre si sceglie un bottone col telecomando, o il mouse e' sopra i comandi, restano visibili
    st.idle = setTimeout(function () { if (!v.paused && modal.hidden && !st.nav && !st.over) root.classList.add('idle'); }, 3200);
  }

  // ---- Sigla, riassunto e titoli di coda (li trova il PC; vedi /api/marks)
  // «Salta intro» / «Salta riassunto» dall'inizio fino a poco prima della fine; chiuso
  // con Indietro torna solo se si esce dal tratto e ci si rientra.
  function skipZone(t) {
    if (p.recap_end > 0 && t >= p.recap_start && t < p.recap_end - 1.5) return { end: p.recap_end, label: 'Salta riassunto' };
    if (p.intro_end > 0 && t >= p.intro_start && t < p.intro_end - 1.5) return { end: p.intro_end, label: 'Salta intro' };
    return null;
  }
  function setIntro(on, zone) {
    if (zone) { st.skipEnd = zone.end; if (introBtn.textContent !== zone.label) introBtn.textContent = zone.label; }
    if (on === st.introOn) return;
    st.introOn = on;
    introBtn.hidden = !on;
    if (!on && document.activeElement === introBtn) introBtn.blur();
  }
  function closeIntro() { st.introOff = true; setIntro(false); wake(); }

  // Scheda dei titoli di coda: «Guarda i titoli» o «Episodio successivo», che parte
  // da solo dopo 10 s di video (solo con l'autoplay acceso)
  function showCard() {
    st.card = true;
    st.cardLeft = 10;
    card.hidden = false;
    // Il conto alla rovescia solo verso il prossimo episodio: film e fine aspettano la scelta
    card.classList.toggle('auto', !!p.next && prefs.autoplay !== false && !st.sleepEnd);
    cardFill.style.transform = 'scaleX(0)';
    if (st.nav) leaveRow();
    card.querySelector('.go').focus();
  }
  function hideCard() {
    st.card = false;
    card.hidden = true;
    if (card.contains(document.activeElement)) document.activeElement.blur();
  }
  function watchCredits() { st.cardOff = true; hideCard(); wake(); }
  function moveCard(step) {
    var b = card.querySelectorAll('.pcb'), i = Array.prototype.indexOf.call(b, document.activeElement);
    b[Math.max(0, Math.min(b.length - 1, (i < 0 ? 1 : i) + step))].focus();
  }

  function checkMarks(t) {
    if (t === undefined) t = pos();
    var zone = skipZone(t);
    if (!zone || zone.end !== st.skipEnd) st.introOff = false;
    setIntro(!!zone && !st.introOff && !st.done, zone);
    if (card && p.credits > 0 && !st.done) {
      if (t < p.credits - 2) { st.cardOff = false; if (st.card) hideCard(); }
      else if (t >= p.credits && !st.card && !st.cardOff) showCard();
    }
  }

  // Sigle non ancora trovate: il PC le cerca adesso, si richiedono ogni 10 s
  function fetchMarks(n) {
    st.marksTimer = setTimeout(function () {
      if (player !== st) return;
      api('/marks/' + p.id).then(function (m) {
        if (player !== st) return;
        p.intro_start = m.intro_start || 0; p.intro_end = m.intro_end || 0; p.credits = m.credits || 0;
        p.recap_start = m.recap_start || 0; p.recap_end = m.recap_end || 0;
        drawMarks();
        checkMarks();
        if (m.marks_pending && n < 30) fetchMarks(n + 1);
      }, function () { if (n < 6) fetchMarks(n + 1); });
    }, n > 6 ? 60000 : 10000);     // i titoli di un film si trovano con calma: poi una volta al minuto
  }

  // ---- Fila dei bottoni col telecomando: ↓ ci entra, ← → si sposta, OK sceglie,
  // ↑ o Indietro esce. Fuori dalla fila ← → fanno i salti.
  function rowButtons() {
    return Array.prototype.filter.call(root.querySelectorAll('.ctl .pbtn'), function (b) {
      return b.offsetParent !== null;     // solo quelli visibili (sulla TV alcuni sono nascosti)
    });
  }
  var hintEl = root.querySelector('.phint');
  function enterRow() {
    var list = rowButtons();
    if (!list.length) return;
    st.nav = true;
    root.classList.add('nav');
    hintEl.textContent = '← → scegli · OK conferma · ↑ indietro';
    var b = list[Math.min(st.navAt || 0, list.length - 1)];
    b.focus();
    wake();
  }
  function moveRow(step) {
    var list = rowButtons();
    var i = list.indexOf(document.activeElement);
    if (i < 0) i = Math.min(st.navAt || 0, list.length - 1);
    else i = Math.max(0, Math.min(list.length - 1, i + step));
    st.navAt = i;
    list[i].focus();
    wake();
  }
  function leaveRow() {
    if (!st.nav) return false;
    var list = rowButtons();
    var i = list.indexOf(document.activeElement);
    if (i >= 0) st.navAt = i;
    st.nav = false;
    root.classList.remove('nav');
    hintEl.textContent = '← → salta · ↓ comandi';
    if (root.contains(document.activeElement)) document.activeElement.blur();
    wake();
    return true;
  }
  // Indietro del telecomando: esce dalla fila, poi chiude la scheda o «Salta intro»
  st.leaveRow = function () {
    if (leaveRow()) return true;
    if (st.card) { watchCredits(); return true; }
    if (st.introOn) { closeIntro(); return true; }
    return false;
  };

  // Salto con indicatore a schermo: pressioni ravvicinate si sommano ("+90 s")
  var skipEl = root.querySelector('.skipfx');
  function skip(dir) {
    var size = dir < 0 ? steps()[0] : steps()[1];
    if (st.skipDir !== dir) st.skipSum = 0;
    st.skipDir = dir;
    st.skipSum = (st.skipSum || 0) + size;
    seekTo(shown() + dir * size);
    skipEl.innerHTML = (dir < 0 ? PIC.rew : '') + '<b>' + (dir < 0 ? '−' : '+') + fmtSkip(st.skipSum) + '</b>' + (dir < 0 ? '' : PIC.fwd);
    skipEl.className = 'skipfx show ' + (dir < 0 ? 'left' : 'right');
    clearTimeout(st.skipTimer);
    st.skipTimer = setTimeout(function () { skipEl.className = 'skipfx'; st.skipSum = 0; st.skipDir = 0; }, 900);
  }
  function fmtSkip(s) {
    if (s < 60) return s + ' s';
    var m = Math.floor(s / 60), r = s % 60;
    return m + ' min' + (r ? ' ' + r + ' s' : '');
  }

  function openNext(id) {
    return api('/play/' + id).then(function (n) {
      // Insieme: l'episodio dopo vale per tutti
      if (st.party && party && party.code === st.party) {
        party.item = n.id; partySave();
        partyAct({ act: 'item', item: n.id, title: n.title, subtitle: n.subtitle || '', pos: 0 });
      }
      n.start = 0; cache.pendingPlay = n; location.replace('#/play/' + n.id);
    });
  }
  function goTo(id) {
    if (!id) return;
    report();
    st.done = true;
    if (st.card) hideCard();
    setIntro(false);
    openNext(id).catch(function (e) { st.done = false; toast(e.message); });
  }
  function goNext() { goTo(p.next || (p.saga && p.saga.id)); }
  function sagaLabel() { return '«' + p.saga.title + '»' + (p.saga.year ? ' (' + p.saga.year + ')' : ''); }

  function setRate(r) {
    st.rate = r;
    v.defaultPlaybackRate = r;
    v.playbackRate = r;
    rateEl.hidden = r === 1;
    rateEl.textContent = r + '×';
    showTime();
    toast('Velocità ' + r + '×');
  }

  function setVolume(value) {
    prefs.volume = Math.max(0, Math.min(1, value));
    prefs.muted = false;
    savePlayerPrefs(prefs);
    applyLook();
  }

  function setAudio(index) {
    if (index === st.audio) return;
    if (st.orig && index > 0 && abrOk()) { st.orig = false; st.abr = true; showQuality(); }   // altra lingua: dal PC
    if (st.abr) { st.audio = index; st.loaded = false; load(st.at); return; }     // la lingua la sceglie il PC
    // Lettore della TV sul file originale: cambia traccia da se', niente conversione
    if (v.isAvplay && !st.transcoding && v.selectAudio(index)) { st.audio = index; return; }
    st.audio = index;
    // La prima lingua si puo' leggere dal file originale; le altre le prepara il PC
    st.transcoding = index > 0 || !p.browser_direct || st.forced || st.height > 0;
    st.loaded = false;
    load(st.at);
  }

  // ---- Qualita': sempre automatica (11/12/2026: niente scelta a mano) ----------
  // Online con l'elenco a piu' qualita' sceglie il lettore pezzo per pezzo (abrOk);
  // altrimenti si misura la velocita' tra questo dispositivo e il PC e si sceglie la
  // qualita' piu' alta che ci sta; se il video si ferma spesso, si scende di un gradino.
  var LADDER = [0, 2160, 1080, 720, 480];                 // 0 = originale
  var RUNG_KBPS = { 2160: 40000, 1080: 16000, 720: 6000, 480: 2500 };    // come i tetti del server
  function qualityLabel(h) { return h ? (h === 2160 ? '4K' : h + 'p') : 'Originale'; }

  // Mbit/s verso il PC (0 se non riesce): scarica fino a 512 KB, al massimo 2,5 secondi
  function measureBw(kb) {
    return new Promise(function (resolve) {
      if (!window.fetch || !window.AbortController || !window.performance) { resolve(0); return; }
      var ctl = new AbortController(), t0 = performance.now(), got = 0;
      var timer = setTimeout(function () { ctl.abort(); }, kb ? 3500 : 2500);
      function done() {
        clearTimeout(timer);
        var sec = (performance.now() - t0) / 1000;
        resolve(got > 32768 && sec > 0 ? got * 8 / 1e6 / sec : 0);
      }
      fetch(apiUrl('/bwtest?kb=' + (kb || 512) + '&r=' + Date.now()), apiOpt({ signal: ctl.signal, cache: 'no-store' })).then(function (r) {
        if (!r.ok || !r.body || !r.body.getReader) return r.arrayBuffer().then(function (b) { got = b.byteLength; done(); });
        var rd = r.body.getReader();
        (function pump() {
          rd.read().then(function (x) {
            if (x.done) { done(); return; }
            got += x.value.length;
            pump();
          }, done);
        })();
      }).catch(done);
    });
  }

  // La qualita' piu' alta che sta nella banda misurata (0 = originale)
  function pickRung(bw) {
    if (!bw) return st.height;
    var usable = bw * 1000 * 0.75;                          // kbit/s, con un po' di margine
    var src = p.size && p.duration ? p.size * 8 / 1000 / p.duration : 0;
    if (src ? src * 1.2 <= usable : usable >= 30000) return 0;
    for (var i = 1; i < LADDER.length; i++) if (RUNG_KBPS[LADDER[i]] <= usable) return LADDER[i];
    return 480;
  }

  // Imposta l'altezza e dice se serve riaprire il video (true)
  function setHeight(h) {
    if (h === st.height) return false;
    st.height = h;
    st.transcoding = h > 0 || st.audio > 0 || !p.browser_direct || st.forced;
    st.loaded = false;
    return true;
  }

  // Auto: il video si ferma 3 volte in 40 secondi -> si misura di nuovo e si scende
  function noteStall() {
    // Originale online: alla seconda pausa in un minuto si passa alla qualita' adattiva
    if (st.orig && !v.paused && !v.seeking && Date.now() - st.lastLoad > 10000) {
      var t = Date.now();
      st.ostalls = (st.ostalls || []).filter(function (x) { return t - x < 60000; }).concat([t]);
      if (st.ostalls.length >= 2) {
        st.orig = false;
        st.origOff = true;
        if (abrOk()) { st.abr = true; st.loaded = false; showQuality(); load(pos()); }
        else showQuality();
      }
      return;
    }
    if (st.abr || p.friend || v.paused || v.seeking || st.pending !== null) return;
    var now = Date.now();
    if (now - st.lastLoad < 10000) return;                  // appena (ri)aperto: normale che aspetti
    st.stalls = st.stalls.filter(function (t) { return now - t < 40000; });
    st.stalls.push(now);
    if (st.stalls.length < 3 || now - st.qcool < 20000) return;
    st.qcool = now;
    st.stalls = [];
    measureBw().then(function (bw) {
      if (player !== st) return;
      st.bw = bw || st.bw;
      var cur = LADDER.indexOf(st.height);
      var next = Math.min(LADDER.length - 1, Math.max(LADDER.indexOf(pickRung(bw) || 0), cur + 1));
      if (next === cur) return;
      if (setHeight(LADDER[next])) load(st.at);
    });
  }

  function togglePip() {
    (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture())
      .catch(function () { toast('Non disponibile in questo browser'); });
  }

  function choose(title, list, current, fn) {
    openPicker(title, list, current, function (value) { fn(value); wake(); });
  }

  function info() {
    var a = st.audios[st.audio];
    var lines = [
      (v.videoWidth ? v.videoWidth + '×' + v.videoHeight + ' · ' : '') + (p.vcodec || '').toUpperCase(),
      a ? 'Audio: ' + a.label : '',
      (function () { var t = qualityText(); return 'Qualità automatica' + [t.res, t.hdr ? 'HDR' : '', t.bw].filter(Boolean).map(function (x) { return ' · ' + x; }).join(''); })(),
      st.abr ? 'Convertito sul PC, la qualità segue la connessione' : !st.transcoding ? 'Riproduzione diretta del file' + (p.friend ? (p.friend_self ? ' da ' : ' dal PC di ') + p.friend : '') :
        p.friend && p.friend_quality !== 'orig' ? 'Convertito a ' + p.friend_quality + 'p ' + (p.friend_self ? 'da ' : 'dal PC di ') + p.friend :
        (st.vcopy || (p.vcodec === 'h264' && p.bits === 8) ? 'Conversione leggera (video originale)' : 'Conversione completa sul PC')
    ].filter(Boolean);
    openPicker(p.title + (p.subtitle ? ' — ' + p.subtitle : '') + ' · ' + lines.join(' · '), [{ value: 'ok', label: 'Chiudi' }], 'ok', wake);
  }

  // Sottotitoli da internet: lingua → elenco di OpenSubtitles → si scarica e si accende
  var ONLINE_LANGS = [['it', 'Italiano'], ['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch']];
  function findSubs() {
    choose('Cerca sottotitoli in…', ONLINE_LANGS.map(function (l) { return { value: l[0], label: l[1] }; }),
      prefs.oslang || 'it', function (lang) {
        prefs.oslang = lang;
        savePlayerPrefs(prefs);
        toast('Cerco i sottotitoli…');
        api('/subs-online/' + p.id + '?langs=' + lang).then(function (r) {
          if (player !== st) return;
          if (!r.ok) { toast(r.error); return; }
          var had = (r.downloaded || []).indexOf(lang) >= 0;
          if (!r.results.length && !had) { toast('Nessun sottotitolo trovato in questa lingua'); return; }
          var cur = -1;
          var rows = r.results.map(function (s, i) {
            if (s.current) cur = i;
            var notes = [s.current ? '● in uso adesso' : '',
              (s.source || '') + (s.downloads_known === false ? '' : ' · ' + (s.downloads || 0).toLocaleString('it-IT') + ' download'),
              s.match ? '✓ fatti per questo file' : '', s.hi ? 'per non udenti' : '',
              s.forced ? 'forzati: solo cartelli e parti in altre lingue' : '', s.pack ? 'dal pacchetto della stagione' : '',
              s.machine ? 'tradotti in automatico' : ''];
            // I nomi dei file hanno punti al posto degli spazi: con gli spazi si leggono e vanno a capo
            var name = (s.release || s.language).replace(/[._]/g, function (m, at, str) {
              return m === '.' && /\d/.test(str.charAt(at - 1)) && /\d/.test(str.charAt(at + 1)) &&
                !/[0-9a-z]/i.test(str.charAt(at + 2)) ? '.' : ' ';   // 5.1 e 7.1 restano, 2026.1080p no
            }).replace(/\s+/g, ' ').trim();
            return { value: i, label: name, count: esc(notes.filter(Boolean).join(' · ')), stack: true };
          });
          // In cima: da quali siti arrivano e quanti se ne possono ancora scaricare oggi
          var head = (r.sources || []).map(function (x) {
            return x.name + ': ' + (!x.ok ? x.error.replace(x.name + ': ', '') : x.count + ' trovati' +
              (typeof x.remaining === 'number' ? ', ancora ' + x.remaining + ' oggi' + (x.src === 'subdl' ? ' per tutti' : '') : ''));
          }).join(' · ');
          if (head) rows.unshift({ value: -3, label: 'Fonti', count: esc(head), stack: true, info: true });
          // Quelli scaricati sono sbagliati: si possono anche togliere del tutto
          if (had) rows.push({ value: -1, label: 'Togli quelli scaricati da internet', stack: true });
          choose(had ? 'Cambia i sottotitoli' : 'Scegli i sottotitoli', rows, cur >= 0 ? cur : null, function (i) {
            if (i === -3) return;
            if (i === -1) dropSubs(lang); else if (i !== cur) getSubs(r.results[i]);
          });
        }, function (e) { toast(e.message); });
      });
  }

  function getSubs(s) {
    toast('Scarico i sottotitoli…');
    post('/subs-online/' + p.id, { file_id: s.file_id, lang: s.lang, release: s.release || '' }).then(function (r) {
      if (player !== st) return;
      if (!r.ok) { toast(r.error); return; }
      p.subs = r.subs;
      st.sub = r.index;
      noteSub();
      if (!subsBtn) {   // prima non c'erano sottotitoli: compare il bottone
        root.querySelector('.ctl [data-p=menu]').insertAdjacentHTML('beforebegin', SUBS_BTN);
        subsBtn = root.querySelector('.ctl [data-p=subs]');
      }
      tracks();
      toast('Sottotitoli: ' + p.subs[st.sub].label +
        (typeof r.remaining === 'number' ? ' · da ' + (r.source || 'internet') + ' se ne possono scaricare ancora ' + r.remaining + ' oggi' : ''));
    }, function (e) { toast(e.message); });
  }

  function dropSubs(lang) {
    post('/subs-online/' + p.id, { remove: true, lang: lang }).then(function (r) {
      if (player !== st) return;
      if (!r.ok) { toast(r.error); return; }
      var was = st.sub >= 0 ? p.subs[st.sub] : null;
      p.subs = r.subs;
      st.sub = was ? p.subs.map(function (x) { return x.url + x.label; }).indexOf(was.url + was.label) : -1;
      if (was && was.online) st.sub = -1;
      tracks();
      toast('Sottotitoli da internet tolti');
    }, function (e) { toast(e.message); });
  }

  function menu() {
    var o = [];
    function add(label, value, fn) { o.push({ value: String(o.length), label: label, count: value, fn: fn }); }
    function named(list, key) {
      for (var i = 0; i < list.length; i++) if (list[i][0] === key) return list[i][1];
      return '';
    }
    add('Velocità', st.rate + '×', function () {
      choose('Velocità', SPEEDS.map(function (s) { return { value: s, label: s === 1 ? 'Normale' : s + '×' }; }), st.rate, setRate);
    });
    if (st.audios.length > 1) {
      add('Lingua audio', esc(st.audios[st.audio] ? st.audios[st.audio].label : ''), function () {
        choose('Lingua audio', st.audios.map(function (a) {
          return { value: a.index, label: a.label + (a.title ? ' (' + a.title + ')' : '') };
        }), st.audio, function (i) {
          var a = st.audios.filter(function (x) { return x.index === i; })[0];
          if (a && lang2(a.lang)) rememberLang(p.group, 'audio', { lang: lang2(a.lang), title: a.title || '', ch: a.channels || 0 });
          setAudio(i);
        });
      });
    }
    if (p.subs.length) {
      add('Sottotitoli', st.sub >= 0 ? esc(p.subs[st.sub].label) : 'No', function () {
        var list = [{ value: -1, label: 'Nessuno' }].concat(p.subs.map(function (s, i) {
          return { value: i, label: s.label };
        }));
        // Quelli da internet sono sbagliati, o ne servono altri: si cercano da qui
        if (p.subs_online && !p.friend) list.push({ value: -2, label: p.subs.some(function (s) { return s.online; }) ? 'Cambia o cerca altri su internet…' : 'Cerca su internet…' });
        choose('Sottotitoli', list, st.sub, function (i) {
          if (i === -2) { findSubs(); return; }
          st.sub = i; showSubs(); noteSub();
        });
      });
      add('Dimensione dei sottotitoli', named(SUB_SIZES, prefs.subsize || ''), function () {
        choose('Dimensione dei sottotitoli', SUB_SIZES.map(function (s) { return { value: s[0], label: s[1] }; }),
          prefs.subsize || '', function (s) { prefs.subsize = s; savePlayerPrefs(prefs); applyLook(); });
      });
    }
    if (p.subs_online && !p.friend) add('Cerca sottotitoli su internet', undefined, findSubs);
    add('Formato immagine', named(FITS, prefs.fit || 'contain').split(' (')[0], function () {
      choose('Formato immagine', FITS.map(function (f) { return { value: f[0], label: f[1] }; }),
        prefs.fit || 'contain', function (f) { prefs.fit = f; savePlayerPrefs(prefs); applyLook(); });
    });
    add('Durata dei salti', '−' + steps()[0] + ' s / +' + steps()[1] + ' s', function () {
      choose('Durata dei salti (frecce ← →)', Object.keys(SEEK_STEPS).map(function (k) {
        return { value: k, label: 'Indietro ' + SEEK_STEPS[k][0] + ' s · avanti ' + SEEK_STEPS[k][1] + ' s' };
      }), prefs.step || 'normal', function (k) { prefs.step = k; savePlayerPrefs(prefs); applyLook(); });
    });
    if (p.next) {
      add('Episodio successivo da solo', prefs.autoplay === false ? 'No' : 'Sì', function () {
        prefs.autoplay = prefs.autoplay === false;
        savePlayerPrefs(prefs);
        if (card) card.classList.toggle('auto', prefs.autoplay && !st.sleepEnd);
        toast(prefs.autoplay ? 'A fine episodio parte il successivo' : 'A fine episodio si torna alla scheda');
      });
    }
    var left = st.sleepAt ? Math.max(1, Math.round((st.sleepAt - Date.now()) / 60000)) + ' min' : (st.sleepEnd ? 'a fine video' : 'No');
    add('Spegnimento automatico', left, function () {
      choose('Metti in pausa da solo dopo…', [{ value: 0, label: 'Mai' }].concat([15, 30, 45, 60, 90].map(function (m) {
        return { value: m, label: m + ' minuti' };
      })).concat([{ value: -1, label: 'Alla fine di questo video' }]), st.sleepEnd ? -1 : 0, function (m) {
        st.sleepEnd = m === -1;
        st.sleepAt = m > 0 ? Date.now() + m * 60000 : 0;
        if (card) card.classList.toggle('auto', prefs.autoplay !== false && !st.sleepEnd);
        toast(m > 0 ? 'Pausa automatica tra ' + m + ' minuti' : (m ? 'Mi fermo alla fine di questo video' : 'Spegnimento automatico disattivato'));
      });
    });
    add('Tempo a destra della barra', prefs.remain ? 'Quanto manca' : 'Durata', function () { action('remain'); });
    add('Ricomincia dall\'inizio', undefined, function () { seekTo(0); });
    if (p.next) add('Vai all\'episodio successivo', undefined, goNext);
    else if (p.saga) add('Film successivo della collezione', esc(p.saga.title), goNext);
    if (document.pictureInPictureEnabled && v.requestPictureInPicture) add('Finestra sopra le altre (PiP)', undefined, togglePip);
    add('Informazioni sul video', undefined, info);
    openPicker('Opzioni', o, null, function (value) { o[+value].fn(); wake(); });
  }

  function action(name) {
    wake();
    if (name === 'exit') history.back();
    else if (name === 'toggle') {
      if (st.fatal) { st.fatal = false; st.recov = 0; st.loaded = false; load(st.at); flash(IC.play); }
      else if (v.paused) { st.lastMove = Date.now(); v.play(); flash(IC.play); } else { v.pause(); flash(IC.pause); }
      if (st.party) partyAct({ act: v.paused ? 'pause' : 'play', pos: pos() });
    }
    else if (name === 'back') skip(-1);
    else if (name === 'fwd') skip(1);
    else if (name === 'next') goNext();
    else if (name === 'menu') menu();
    else if (name === 'mute') { prefs.muted = !v.muted; savePlayerPrefs(prefs); applyLook(); }
    else if (name === 'pip') togglePip();
    else if (name === 'airplay') { try { v.webkitShowPlaybackTargetPicker(); } catch (e) { toast('AirPlay non disponibile'); } }
    else if (name === 'cast') {
      // Dal punto in cui sei: il video passa sulla TV e qui il player si chiude
      v.pause();
      castPick(p.id, pos(), function () { location.replace('#/cast'); });
    }
    else if (name === 'intro') { if (st.introOn) { setIntro(false); seekTo(st.skipEnd || p.intro_end); } }
    else if (name === 'credits') watchCredits();
    else if (name === 'cardgo') {
      if (p.next || p.saga) goNext();
      else { report(true); st.done = true; hideCard(); history.back(); }    // «Fine»: visto, si esce
    }
    else if (name === 'remain') {
      prefs.remain = !prefs.remain;
      savePlayerPrefs(prefs);
      showTime();
    }
    else if (name === 'fs') {
      // Schermo intero su tutta la pagina: cosi' restano visibili menu e avvisi
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
      else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();     // iPhone: solo il video, col player di sistema
    } else if (name === 'subs' && p.subs.length) {
      st.sub = st.sub + 1 >= p.subs.length ? -1 : st.sub + 1;
      showSubs();
      noteSub();
      toast(st.sub >= 0 ? 'Sottotitoli: ' + p.subs[st.sub].label : 'Sottotitoli disattivati');
    }
  }

  v.addEventListener('error', function () {
    if (player !== st || !v.getAttribute('src')) return;
    var code = v.error ? v.error.code : 0;
    var early = v.currentTime < 1;
    if (code === 2 || (!early && st.recov < 2)) {
      // Collegamento caduto (o intoppo a meta' video): si riprova dallo stesso punto
      setTimeout(function () { if (player === st) recover(); }, 800);
    } else if (st.abr) {              // l'elenco adattivo non va: il percorso di sempre
      abrFallback();
    } else if (st.orig) {             // l'originale online non va: qualita' adattiva
      st.orig = false;
      st.origOff = true;
      st.abr = abrOk();
      st.transcoding = !st.abr;
      st.loaded = false;
      showQuality();
      load(st.at);
    } else if (!st.transcoding) {     // il browser non legge il file: si passa alla conversione
      st.transcoding = true;
      st.forced = true;
      load(st.at);
    } else if (st.vcopy) {            // la copia del video non va: conversione completa
      st.vcopy = false;
      load(st.at);
    } else if (useTvHls()) {          // smart TV: l'MP4 convertito non va, si passa all'HLS
      load(st.at);
    } else if (TV_HLS && HLS && !st.mp4Tried) {   // ...e se neanche l'HLS va, di nuovo l'MP4
      st.mp4Tried = true;
      HLS = false;
      try { localStorage.removeItem(TV_HLS_KEY); } catch (e) { /* niente */ }
      load(st.at);
    } else {
      st.fatal = true;
      setNote('Impossibile riprodurre questo video.');
      // Sulle smart TV: cosa si e' provato, per capire il perche' (anche da una foto)
      if (SMART_TV) {
        var why = (v.isAvplay ? 'Lettore della TV: ' + avplayLog.slice(-8).join(' · ')
          : 'Browser' + (TIZEN_APP ? ' (lettore TV ' + (window.webapis ? (webapis.avplay ? 'spento' : 'assente') : 'non caricato') + ')' : '') +
            ' · ' + (HLS ? 'HLS' : 'MP4') + ' · errore ' + (v.error ? v.error.code + (v.error.message ? ' ' + v.error.message : '') : '?')) +
          ' · ' + (p.vcodec || '?') + ' ' + (p.bits || '') + ' bit / ' + (p.acodec || '?') + (TIZEN_VER ? ' · Tizen ' + TIZEN_VER : '');
        note.insertAdjacentHTML('beforeend', '<small style="display:block;margin-top:.6rem;opacity:.75;font-size:.8em">' + esc(why) + '</small>');
      }
    }
  });
  v.addEventListener('playing', function () { st.waiting = false; setNote(''); setToggle(false); wake(); });
  v.addEventListener('waiting', function () { st.waiting = true; busy(); noteStall(); });
  v.addEventListener('canplay', function () {
    st.waiting = false;
    var t = note.textContent;
    if (t === LOADING || t === CONVERTING) setNote(''); else busy();
  });
  v.addEventListener('pause', function () { setToggle(true); root.classList.remove('idle'); report(); });
  v.addEventListener('progress', showBuffer);
  v.addEventListener('loadedmetadata', drawMarks);
  v.addEventListener('timeupdate', function () {
    if (v.currentTime > 0 && !v.seeking && st.pending === null) st.at = pos();
    if (!st.dragging && st.pending === null) seek.value = pos();
    if (dur() && +seek.max !== Math.floor(dur())) seek.max = Math.floor(dur());
    showTime();
    showBuffer();
    if (st.pending === null && !st.dragging) checkMarks();
  });
  v.addEventListener('ended', function () {
    // Un flusso convertito che si interrompe a meta' non e' la fine del film:
    // si riprende da li'. (Se riprovando finisce di nuovo nello stesso punto, e' davvero finito.)
    if (st.transcoding && dur() && pos() < dur() - 45 && (st.endAt === null || Math.abs(st.endAt - pos()) > 2)) {
      st.endAt = pos();
      st.at = pos();
      recover();
      return;
    }
    report(true);
    // Scheda dei titoli di coda ancora aperta: si va dritti al prossimo episodio
    if (st.card && p.next && !st.sleepEnd) {
      st.done = true;
      hideCard();
      openNext(p.next).catch(function () { history.back(); });
      return;
    }
    st.done = true;
    setIntro(false);
    if (st.card) hideCard();
    if (p.next && prefs.autoplay !== false && !st.sleepEnd) {
      // Conto alla rovescia: il prossimo episodio parte da solo, ma si puo' fermare
      var left = 10;
      var startNext = function () {
        clearInterval(st.countdown);
        openNext(p.next).catch(function () { history.back(); });
      };
      var heading = function () {
        return 'Prossimo episodio tra ' + left + ' s' + (p.next_label ? ' — ' + p.next_label : '');
      };
      openPicker(heading(), [
        { value: 'go', label: 'Guarda subito' },
        { value: 'stay', label: 'Annulla (resta qui)' },
        { value: 'no', label: 'Torna alla scheda' }
      ], null, function (answer) {
        clearInterval(st.countdown);
        if (answer === 'go') startNext(); else if (answer === 'no') history.back();
      });
      modalState.countdown = true;
      st.countdown = setInterval(function () {
        // Finestra chiusa (Esc) o sostituita da un'altra: il conto si ferma
        if (player !== st || modal.hidden || !modalState || !modalState.countdown) { clearInterval(st.countdown); return; }
        left--;
        if (left <= 0) { closeModal(true); startNext(); return; }
        modal.querySelector('h3').textContent = heading();
      }, 1000);
    } else if (p.saga && !p.next && !st.sleepEnd) {
      // Fine di un film di una saga: il successivo si propone, non parte da solo
      openPicker('Collezione ' + p.saga.name + ' · film ' + p.saga.number + ' di ' + p.saga.count, [
        { value: 'go', label: 'Guarda ' + sagaLabel() },
        { value: 'no', label: 'Torna alla scheda' }
      ], null, function (answer) {
        if (answer !== 'go') { history.back(); return; }
        openNext(p.saga.id).catch(function () { history.back(); });
      });
    } else history.back();
  });

  // Col mouse un clic mette in pausa e il doppio clic va a schermo intero. Col dito
  // un tocco mostra o nasconde i comandi e due tocchi ai lati saltano.
  var tap = { at: 0, timer: 0 };
  v.addEventListener('pointerdown', function (e) { st.touch = e.pointerType === 'touch'; });
  v.addEventListener('click', function (e) {
    if (!st.touch) { action('toggle'); return; }
    var now = Date.now(), x = e.clientX / (root.clientWidth || 1);
    var side = x < 0.38 ? -1 : (x > 0.62 ? 1 : 0);
    clearTimeout(tap.timer);
    if (side && now - tap.at < 320) { tap.at = now; action(side < 0 ? 'back' : 'fwd'); return; }
    tap.at = now;
    tap.timer = setTimeout(function () {
      if (root.classList.contains('idle') || v.paused) wake();
      else { clearTimeout(st.idle); root.classList.add('idle'); }
    }, side ? 300 : 0);
  });
  v.addEventListener('dblclick', function () { if (!st.touch) action('fs'); });

  seek.addEventListener('input', function () {
    st.dragging = true;
    root.classList.add('drag');
    showTime();
    if (dur()) showTip(+seek.value / dur());
    wake();
  });
  seek.addEventListener('change', function () {
    st.dragging = false;
    root.classList.remove('drag');
    track.classList.remove('hover');
    seekTo(+seek.value);
  });
  track.addEventListener('pointermove', function (e) {
    if (e.pointerType !== 'mouse' || !dur()) return;
    var r = track.getBoundingClientRect();
    showTip(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  });
  track.addEventListener('pointerleave', function () { if (!st.dragging) track.classList.remove('hover'); });

  vol.addEventListener('input', function () { setVolume(vol.value / 100); wake(); });
  root.querySelector('.pvol').addEventListener('wheel', function (e) {
    e.preventDefault();
    setVolume((v.muted ? 0 : v.volume) + (e.deltaY < 0 ? 0.05 : -0.05));
    flash((v.volume ? IC.vol : IC.mute) + '<b>' + Math.round(v.volume * 100) + '%</b>');
    wake();
  }, { passive: false });

  if (window.PointerEvent) root.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse') wake(); });
  else root.addEventListener('mousemove', wake);
  all('.top, .bottom').forEach(function (el) {
    el.addEventListener('mouseenter', function () { st.over = true; });
    el.addEventListener('mouseleave', function () { st.over = false; wake(); });
  });
  root.addEventListener('click', function (e) {
    var b = e.target.closest('[data-p]');
    if (!b) return;
    action(b.getAttribute('data-p'));
    // Col mouse il bottone non resta acceso; col telecomando si resta nella fila
    if (!st.nav) b.blur();
  });

  st.onfs = function () {
    if (!fsBtn) return;
    var on = !!document.fullscreenElement;
    fsBtn.innerHTML = (on ? PIC.fsOff : PIC.fsOn) + pLabel(on ? 'Esci dallo schermo intero' : 'Schermo intero', 'F');
    fsBtn.setAttribute('aria-label', on ? 'Esci dallo schermo intero' : 'Schermo intero');
  };
  document.addEventListener('fullscreenchange', st.onfs);

  // Controllo ogni secondo: se il video dovrebbe andare ma e' fermo da troppo
  // (collegamento caduto dopo una pausa lunga, salto rimasto appeso…) lo si riapre.
  st.watch = setInterval(function () {
    var now = Date.now();
    if (st.sleepAt && now >= st.sleepAt) {
      st.sleepAt = 0;
      v.pause();
      toast('Spegnimento automatico: video in pausa');
    }
    // Scheda dei titoli di coda: il riempimento conta solo mentre il video va
    if (st.card && p.next && !st.done && !v.paused && modal.hidden && prefs.autoplay !== false && !st.sleepEnd) {
      st.cardLeft--;
      cardFill.style.transform = 'scaleX(' + (10 - st.cardLeft) / 10 + ')';
      if (st.cardLeft <= 0) goNext();
    }
    if (v.paused || v.ended || st.done || st.fatal || st.pending !== null || st.dragging) {
      if (v.paused && !st.dragging) showTime();    // in pausa l'ora di fine si sposta in avanti
      st.lastMove = now; st.lastT = v.currentTime;
      return;
    }
    if (v.currentTime !== st.lastT) {
      st.lastT = v.currentTime; st.lastMove = now;
      if (st.recov && now - st.recovAt > 30000) st.recov = 0;
      return;
    }
    if (now - st.lastMove > 3000 && !note.textContent) setNote(LOADING);
    if (now - st.lastMove > (st.transcoding ? 25000 : 15000)) recover();
  }, 1000);

  st.timer = setInterval(report, 10000);
  st.report = report;
  st.key = function (key) {
    var k = key.length === 1 ? key.toLowerCase() : key;
    if (st.nav) {
      // Nella fila dei bottoni: OK lo lascia al bottone (vedi il keydown generale)
      if (k === 'ArrowLeft') moveRow(-1);
      else if (k === 'ArrowRight') moveRow(1);
      else if (k === 'ArrowUp' || k === 'Escape' || k === 'Backspace') leaveRow();
      else if (k === 'ArrowDown') wake();
      else if (k === 'MediaPlayPause') action('toggle');
      else if (k === 'Enter' && !root.querySelector('.ctl').contains(document.activeElement)) enterRow();
      else return false;     // OK e Spazio: li riceve il bottone acceso
      return true;
    }
    if (st.card) {
      // Scheda dei titoli di coda: ← → tra i due bottoni, Indietro guarda i titoli
      if (k === 'ArrowLeft' || k === 'ArrowRight') { moveCard(k === 'ArrowLeft' ? -1 : 1); wake(); return true; }
      if (k === 'Escape' || k === 'Backspace') { watchCredits(); return true; }
      if (k === 'Enter' && !card.contains(document.activeElement)) { card.querySelector('.go').focus(); return true; }
    }
    if (st.introOn) {
      // «Salta intro» a schermo: OK lo preme, Indietro lo chiude
      if (k === 'Enter') { action('intro'); return true; }
      if (k === 'Escape' || k === 'Backspace') { closeIntro(); return true; }
    }
    if (k === ' ' || k === 'k' || k === 'Enter' || k === 'MediaPlayPause') action('toggle');
    else if (k === 'MediaPlay') { if (v.paused) action('toggle'); else wake(); }
    else if (k === 'MediaPause') { if (!v.paused) action('toggle'); else wake(); }
    else if (k === 'ArrowLeft' || k === 'j' || k === 'MediaRewind') action('back');
    else if (k === 'ArrowRight' || k === 'l' || k === 'MediaFastForward') action('fwd');
    else if (k === 'ArrowDown') enterRow();
    else if (k === 'ArrowUp') wake();        // mostra solo i comandi
    else if (k === 'MediaTrackNext') action('next');
    else if (k === 'm') action('mute');
    else if (k === 'f') action('fs');
    else if (k === 's') action('subs');
    else if (k === 'o') action('menu');
    else if (k === 'n') action('next');
    else if (k === 'i' && (skipZone(pos()) || p.intro_end > 0)) { seekTo((skipZone(pos()) || { end: p.intro_end }).end); wake(); }
    else if (k === '>' || k === '.') { setRate(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(st.rate) + 1)]); wake(); }
    else if (k === '<' || k === ',') { setRate(SPEEDS[Math.max(0, SPEEDS.indexOf(st.rate) - 1)]); wake(); }
    else if (k >= '0' && k <= '9' && k.length === 1 && dur()) { seekTo(dur() * +k / 10); wake(); }
    else if (k === 'Home') { seekTo(0); wake(); }
    else if (k === 'Escape' || k === 'Backspace') action('exit');
    else return false;
    return true;
  };
  player = st;
  applyLook();
  setToggle(false);
  drawMarks();
  // Sottotitoli del file che il PC sta ancora preparando: compaiono appena pronti
  if (p.esubs_pending && !p.friend) (function waitEsubs(n) {
    setTimeout(function () {
      if (player !== st) return;
      api('/esubs/' + p.id).then(function (r) {
        if (player !== st) return;
        var add = newSubs(r.subs);
        if (add.length) {
          p.subs = p.subs.concat(add);
          if (st.sub < 0 && memo.sub) { var ms2 = memoSub(p.subs, memo.sub); if (ms2 >= 0) st.sub = ms2; }
          tracks();
          toast('Sottotitoli pronti: ' + add.map(function (x) { return x.label.split(' · ')[0]; }).join(', '));
        }
        if (r.pending && n < 60) waitEsubs(n + 1);
      }, function () { if (n < 60) waitEsubs(n + 1); });
    }, 15000);
  })(0);
  if (abrOk() && origOk()) {
    // Prima una misura della linea (4 MB): se regge il file com'e', niente conversione
    setNote(LOADING);
    measureBw(4096).then(function (bw) {
      if (player !== st) return;
      st.bw = bw;
      if (bw * 1000 >= p.kbps * 1.5 + 2000) { st.orig = true; st.transcoding = false; }
      else { st.abr = true; st.transcoding = false; }
      showQuality();
      load(p.start || 0);
    });
  } else if (abrOk()) {
    st.abr = true;
    st.transcoding = false;
    load(p.start || 0);
  } else if (!p.friend) {
    // Auto: prima una misura veloce della banda, poi parte (al massimo 2,5 secondi di attesa)
    setNote(LOADING);
    measureBw().then(function (bw) {
      if (player !== st) return;
      st.bw = bw;
      setHeight(pickRung(bw));
      load(p.start || 0);
    });
  } else {
    load(p.start || 0);
  }
  showQuality();
  // Con l'elenco HLS letto dal lettore del dispositivo (Safari, TV) la velocita' non si
  // vede: una misura leggera poco dopo la partenza, solo per il riquadro della qualita'
  if (!p.friend) setTimeout(function () {
    if (player !== st || st.bw || st.hls || hereLocal(p)) return;
    measureBw().then(function (bw) { if (player === st && bw) { st.bw = bw; showQuality(); } });
  }, 6000);
  wake();
  if (p.marks_pending && !p.friend) fetchMarks(1);
  // Le lingue disponibili: servono solo al menu, quindi si chiedono senza far aspettare il video
  api('/tracks/' + p.id).then(function (t) {
    if (player !== st) return;
    st.audios = t.audio || [];
    // La lingua audio scelta negli altri episodi della serie (o film della saga)
    var ai = memo.audio && st.audios.length > 1 ? memoAudio(st.audios, memo.audio) : -1;
    if (ai >= 0 && ai !== st.audio) { setAudio(ai); toast('Audio: ' + st.audios.filter(function (a) { return a.index === ai; })[0].label); }
  }).catch(function () {});

  // «Trasmetti»: sulla TV Samsung con l'app (o nel browser della TV) questo player si
  // fa vivo col server come quello dell'app Android: dice a che punto e', con lingue,
  // sottotitoli e volume, e prende i comandi dal telefono.
  if (castId && !APP) {
    var castBody = function (state) {
      var ai = 0;
      for (var i = 0; i < st.audios.length; i++) if (st.audios[i].index === st.audio) ai = i;
      return { id: castId, name: tvName(), ip: tvLanIp(), source: 'player', item: p.id, title: p.title, subtitle: p.subtitle || '',
        state: state || (!st.loaded ? 'loading' : v.paused ? 'paused' : 'playing'),
        position: pos(), duration: dur(), audio: ai, sub: st.sub, volume: Math.round((v.muted ? 0 : v.volume) * 100),
        audios: st.audios.map(function (a) { return a.label; }), subs: p.subs.map(function (x) { return x.label; }) };
    };
    var castSid = C.sid;
    st.castStop = function () {
      post('/cast/app/poll', Object.assign(castBody('stopped'), { wait: 0 })).catch(function () {});
      if (acctTvOk()) cloud('POST', '/cast/tv', Object.assign(castBody('stopped'), { sid: castSid })).catch(function () {});
    };
    // Anche col servizio account: i telefoni dello stesso account la comandano da ovunque
    if (acctTvOk()) (function acctLink() {
      if (player !== st) return;
      cloud('POST', '/cast/tv', Object.assign(castBody(), { sid: castSid })).then(function (r) {
        if (player !== st) return;
        (r.commands || []).forEach(castCmd);
        setTimeout(acctLink, 1500);
      }, function () { setTimeout(acctLink, 5000); });
    })();
    (function link() {
      if (player !== st) return;
      post('/cast/app/poll', castBody()).then(function (r) {
        if (player !== st) return;
        (r.commands || []).forEach(castCmd);
        setTimeout(link, 300);
      }, function () { setTimeout(link, 3000); });
    })();
    function castCmd(c) {
      wake();
      if (c.cmd === 'pause') { v.pause(); flash(IC.pause); }
      else if (c.cmd === 'play') { if (v.paused) { st.lastMove = Date.now(); v.play(); flash(IC.play); } }
      else if (c.cmd === 'seek') seekTo(+c.to || 0);
      else if (c.cmd === 'stop') history.back();
      else if (c.cmd === 'load') { play.at = 0; play(c.item, false, c.at); }
      else if (c.cmd === 'audio' && st.audios[c.i]) { setAudio(st.audios[c.i].index); toast('Audio: ' + st.audios[c.i].label); }
      else if (c.cmd === 'sub') {
        st.sub = c.i >= 0 && c.i < p.subs.length ? c.i : -1;
        showSubs();
        toast(st.sub >= 0 ? 'Sottotitoli: ' + p.subs[st.sub].label : 'Sottotitoli disattivati');
      } else if (c.cmd === 'volume') {
        setVolume((v.muted ? 0 : v.volume) + (+c.by || 0) / 100);
        toast('Volume ' + Math.round(v.volume * 100) + '%');
      }
    }
  }
  // Guardare insieme: ogni secondo e mezzo si dice alla sala dove si e', e ci si allinea
  // a lei (comandi degli altri, ritardi oltre 3 secondi, episodio cambiato)
  if (party && String(party.item) === String(p.id)) {
    st.party = party.code;
    var pill = document.createElement('span');
    pill.className = 'pparty';
    pill.hidden = true;
    root.querySelector('.top').insertBefore(pill, endsEl);
    var fixAt = Date.now();
    var quietSeek = function (t) { st.partyQuiet = true; seekTo(t); st.partyQuiet = false; };
    (function tick() {
      if (player !== st || !party || party.code !== st.party) return;
      var sent = Date.now();
      var state = !st.loaded || st.pending !== null || v.readyState < 3 ? 'loading' : v.paused ? 'paused' : 'playing';
      if (v.paused && st.loaded && st.pending === null) state = 'paused';
      cloud('POST', '/party/' + party.code + '/tick', { item: p.id, pos: pos(), state: state, ver: party.ver }).then(function (r) {
        if (player !== st || !party) return;
        var names = partyPeople(r);
        pill.hidden = !names.length;
        pill.textContent = 'Insieme a ' + names.join(', ');
        var want = r.pos + (r.playing ? (Date.now() - sent) / 2000 : 0);
        // Risposte vecchie, o un comando appena dato qui che la sala non ha ancora: si aspetta
        if (r.ver < party.ver || Date.now() - (party.actAt || 0) < 3000) { setTimeout(tick, 1500); return; }
        var fresh = r.ver > party.ver;
        if (fresh) { party.ver = r.ver; partySave(); }
        if (r.item !== p.id) {
          // Un altro episodio per tutti: lo si apre qui, dal punto della sala
          if (!fresh) { setTimeout(tick, 1500); return; }
          party.item = r.item; partySave();
          if (r.by !== party.me) toast(r.by_name + ' ' + partyVerb(r));
          report(); st.done = true;
          api('/play/' + r.item).then(function (n) {
            n.start = want; cache.pendingPlay = n; location.replace('#/play/' + n.id);
          }).catch(function (e) { toast(e.message); });
          return;
        }
        if (fresh && r.by !== party.me) {
          toast(r.by_name + ' ' + partyVerb(r));
          wake();
        }
        if (fresh || Date.now() - fixAt > 4000) {
          // Stesso stato della sala: play o pausa
          if (r.playing && v.paused && st.loaded && !st.fatal) { st.lastMove = Date.now(); var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); if (fresh) flash(IC.play); }
          else if (!r.playing && !v.paused) { v.pause(); if (fresh) flash(IC.pause); }
        }
        // Stesso punto: dopo un comando subito, poi solo se si resta indietro (o avanti) di oltre 3 s
        var gap = Math.abs(pos() - want);
        if (st.pending === null && ((fresh && gap > 1.5) || (state !== 'loading' && gap > 3 && Date.now() - fixAt > 12000))) {
          fixAt = Date.now();
          quietSeek(want);
        }
        setTimeout(tick, 1500);
      }, function (e) {
        if (e.status === 403 || e.status === 404) { pill.hidden = true; partyEnd('La visione insieme è finita'); return; }
        setTimeout(tick, 4000);
      });
    })();
  }
}

function stopPlayer() {
  if (!player) return;
  var st = player;
  player = null;
  st.report();
  if (st.castStop) st.castStop();
  // Fuori dal player (non solo un altro episodio): si lascia la visione insieme
  if (st.party) setTimeout(function () {
    if (party && party.code === st.party && !(player && player.party === st.party)) partyEnd('Hai lasciato la visione insieme');
  }, 5000);
  clearInterval(st.timer);
  clearInterval(st.watch);
  clearInterval(st.countdown);
  clearTimeout(st.idle);
  clearTimeout(st.seekTimer);
  clearTimeout(st.marksTimer);
  document.removeEventListener('fullscreenchange', st.onfs);
  if (st.hls) { try { st.hls.destroy(); } catch (e) { /* niente */ } st.hls = null; }
  try { st.v.pause(); st.v.removeAttribute('src'); st.v.load(); } catch (e) { /* niente */ }
  if (st.v.destroy) st.v.destroy();
  if (document.pictureInPictureElement && document.exitPictureInPicture) document.exitPictureInPicture().catch(function () {});
  if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
  document.body.classList.remove('playing');
}

// ---------------------------------------------------------------- Finestra di scelta

function openPicker(title, options, current, onPick) {
  modal.classList.remove('corner', 'friendsnow');
  modalState = { options: options, onPick: onPick, returnFocus: document.activeElement };
  // stack: nome sopra e dettagli sotto, a tutta larghezza (nomi lunghi, es. sottotitoli)
  var wide = options.some(function (o) { return o.stack; });
  modal.innerHTML = '<div class="sheet' + (wide ? ' wide' : '') + '"><h3>' + esc(title) + '</h3><div class="opts">' + options.map(function (o, i) {
    var sel = o.value === current || !!o.on;
    var mark = sel ? '<span class="mark">' + IC.check + '</span>' : '';
    if (o.stack) {
      return '<button class="opt stack f' + (sel ? ' sel' : '') + (o.info ? ' info' : '') + '" data-act="opt" data-arg="' + i + '">' +
        '<span class="olab">' + mark + '<span>' + esc(o.label) + '</span></span>' +
        (o.count ? '<small>' + o.count + '</small>' : '') + '</button>';
    }
    return '<button class="opt f' + (sel ? ' sel' : '') + '" data-act="opt" data-arg="' + i + '">' +
      mark + esc(o.label) +
      (o.count !== undefined ? '<small>' + o.count + '</small>' : '') + '</button>';
  }).join('') + '</div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.sel') || modal.querySelector('.opt');
  if (first) first.focus();
}

// Video su un disco scollegato (o spostato): quale disco collegare e dove dovrebbe stare il file
function missingBox(m) {
  openPicker(m.unplugged ? 'Il disco ' + m.disk + ' non è collegato' : 'File non trovato',
    [{ value: 'ok', label: 'OK' }], 'ok', function () {});
  var h = modal.querySelector('.sheet h3');
  if (h) h.insertAdjacentHTML('afterend', '<div class="missing"><p>' +
    (m.unplugged ? 'Collega il disco ' + esc(m.disk) + ' e riprova. Il file dovrebbe trovarsi in:'
                 : 'Il disco c\'è, ma il file non è più al suo posto. Dovrebbe trovarsi in:') +
    '</p><code>' + esc(m.where) + '</code></div>');
}

function offlineNote(x) {
  if (!x.offline) return '';
  return '<div class="offnote">' + IC.disk + '<div><b>' + (x.unplugged === false ? 'File non trovato' : 'Disco ' + esc(x.disk || '') + ' non collegato') +
    '</b><span>Il file dovrebbe trovarsi in <code>' + esc(x.where || '') + '</code></span></div></div>';
}

function confirmBox(question, yesLabel, onYes) {
  openPicker(question, [{ value: 'no', label: 'Annulla' }, { value: 'yes', label: yesLabel }], 'no', function (answer) {
    if (answer === 'yes') onYes();
  });
}

// Menu delle azioni di una scheda: clic su ⋯, tasto destro, oppure OK tenuto premuto
function openCardMenu(key) {
  var x = cardData[key];
  if (!x) return;
  var isShow = x.kind === 'show', isEp = x.kind === 'episode';
  var resume = !isShow && x.position > 20 && !x.watched;
  var opts = [];
  function add(label, fn) { opts.push({ value: String(opts.length), label: label, fn: fn }); }
  function fail(e) { toast(e.message); }

  if (!isShow) {
    add(resume ? 'Riprendi da ' + fmtTime(x.position) : 'Riproduci', function () { play(x.id, false); });
    if (resume) add('Riproduci dall\'inizio', function () { play(x.id, true); });
  }
  add('Apri la scheda', function () {
    location.hash = isShow ? '#/show/' + x.id : (isEp ? '#/show/' + x.show_id : '#/item/' + x.id);
  });
  add(isShow ? (x.watched ? 'Segna tutta la serie come da vedere' : 'Segna tutta la serie come vista')
             : (x.watched ? 'Segna come da vedere' : 'Segna come visto'), function () {
    post(isShow ? '/shows/' + x.id + '/watched' : '/watched/' + x.id, { watched: !x.watched }).then(render, fail);
  });
  if (resume) add('Segna come non visto (togli da Continua a guardare)', function () { actions.unseen(String(x.id)); });
  if (!isEp && !x.friend) {
    listMetaOf(x);
    add(x.fav ? 'Togli da «Da vedere»' : 'Aggiungi a «Da vedere»', function () { setFav(x.kind, x.id, !x.fav); });
    if (listsOn() && listMetaOf(x)) add('Aggiungi a una lista…', function () { listsPicker(x.kind, x.id); });
  }
  if (!isEp && !x.friend) {       // la scheda di un titolo di un amico la cura lui
    add('Correggi scheda (titolo sbagliato)', function () {
      location.hash = '#/match/' + (isShow ? 'show' : 'movie') + '/' + x.id;
    });
    add('Riscarica locandina e scheda', function () {
      toast('Aggiorno la scheda…');
      post('/refresh', isShow ? { show: x.id } : { item: x.id }).then(function () { toast('Scheda aggiornata'); render(); }, fail);
    });
  }
  openPicker(isEp ? (x.show_title || x.title) : x.title, opts, '-', function (v) { opts[+v].fn(); });
}

// Aggiorna una raccolta (o tutto): cerca file nuovi oppure riscarica le schede
function refreshMenu(libId) {
  var lib = libById(libId);
  if (!lib) return;
  openPicker('Aggiorna «' + lib.name + '»', [
    { value: 'scan', label: 'Cerca file nuovi o tolti' },
    { value: 'meta', label: 'Riscarica locandine e schede (forzato)' }
  ], '-', function (v) {
    if (v === 'scan') actions.scan();
    else forceRefresh({ library: lib.id });
  });
}

function forceRefresh(body) {
  post('/refresh', body).then(function () {
    toast('Riscarico le schede: ci vuole qualche minuto');
    scanWatch = true;
  }, function (e) { toast(e.message); });
}

// ---------------------------------------------------------------- Aggiornamento dell'app per la TV
// L'APK nuovo sta sul PC: l'app sulla TV confronta la propria versione con
// quella del server e, se e' piu' vecchia, propone di aggiornarsi da sola.

var updateLater = 0;                 // versione per cui si e' risposto "Più tardi" (fino al prossimo avvio)
try { updateLater = +sessionStorage.getItem('fpUpdateLater') || 0; } catch (e) { /* niente */ }

function tvCall(name) {
  try { return typeof tvApp[name] === 'function' ? tvApp[name]() : null; }
  catch (e) { return null; }
}

function startUpdate() {
  openPicker('Scarico l\'aggiornamento dell\'' + appLabel(true) + '… 0%', [{ value: 'bg', label: 'Continua in sottofondo' }], '-', function () {});
  modalState.update = true;
  tvApp.update();
}

function checkUpdate(manual) {
  if (!APP) return;
  if (selfUpdating()) {
    // L'app chiede a GitHub (subito se a mano, se no al massimo ogni 6 ore), poi risponde in fpLatest
    window.fpLatest = function (error) {
      window.fpLatest = null;
      if (error && manual) { toast('Non riesco a controllare gli aggiornamenti: ' + error); return; }
      api('/info').then(function (i) { offerUpdate(i, manual); }).catch(function () { offerUpdate({}, manual); });
    };
    tvApp.checkLatest(!!manual);
    return;
  }
  api('/info').then(function (i) { offerUpdate(i, manual); }).catch(function (e) { if (manual) toast(e.message); });
}

function offerUpdate(i, manual) {
    var latest = appLatest(i);
    if (!latest.code) {
      if (manual) toast(selfUpdating() ? 'Non trovo ancora una versione pubblicata dell\'app' : 'Sul PC non c\'è un APK: avvia strumenti/sviluppo/«Compila APK.bat»');
      return;
    }
    var mine = +tvCall('getVersion') || 0;
    var canUpdate = !OLD_TV_APP && typeof tvApp.update === 'function';
    if (canUpdate && latest.code <= mine) { if (manual) toast('L\'' + appLabel(true) + ' è già aggiornata'); return; }
    if (!manual) {
      if (updateLater === latest.code) return;
      // Non si sovrappone a un film o a un'altra finestra: riprova tra poco
      if (player || !modal.hidden || /^#\/play/.test(location.hash)) { setTimeout(checkUpdate, 20000); return; }
    }
    var name = latest.name ? ' (versione ' + latest.name + ')' : '';
    if (!canUpdate) {
      // App installata prima che esistesse l'aggiornamento automatico: l'ultima volta a mano.
      var told = '';
      try { told = localStorage.getItem('fpOldApp') || ''; } catch (e) {}
      if (!manual && told === String(latest.code)) return;
      try { localStorage.setItem('fpOldApp', String(latest.code)); } catch (e) {}
      openPicker(OLD_TV_APP
        ? 'È arrivata la nuova app BunkerPlex per la TV' + name + ' e sostituisce questa, che non riceverà più aggiornamenti. ' +
          'Installala con l\'app «Downloader», aprendo http://' + location.host + '/BunkerPlex.apk, poi disinstalla questa dalle impostazioni della TV.'
        : 'C\'è una versione più nuova dell\'app BunkerPlex' + name + '. Quella installata su questa TV non sa ancora aggiornarsi da sola: ' +
          'installa la nuova un\'ultima volta con l\'app «Downloader», aprendo http://' + location.host + '/BunkerPlex.apk. Dalla prossima farà tutto da sé.',
        [{ value: 'ok', label: 'Ho capito' }], 'ok', function () {});
      return;
    }
    // Senza un server aperto (impostazioni dell'app dall'accesso) non si sa quale API abbia
    var needs = i.api && (latest.min_api || 1) > i.api ? ' Richiede anche di aggiornare il server.' : '';
    openPicker('È disponibile un aggiornamento dell\'' + appLabel(true) + ' BunkerPlex' + name + ', l\'app installata su ' + (TV ? 'questa TV' : 'questo dispositivo') + '.' + needs + ' Vuoi installarlo adesso?',
      [{ value: 'yes', label: 'Aggiorna ora' }, { value: 'no', label: 'Più tardi' }], 'yes', function (answer) {
        if (answer === 'yes') startUpdate();
        else {
          updateLater = latest.code;
          try { sessionStorage.setItem('fpUpdateLater', String(latest.code)); } catch (e) { /* niente */ }
          toast('Puoi aggiornare l\'' + appLabel(true) + ' quando vuoi da Impostazioni → ' + appLabel());
        }
      });
}

// Notifica «Aggiornamento disponibile» toccata con l'app gia' aperta: si propone subito
window.fpOfferUpdate = function () { checkUpdate(true); };

// L'app Android racconta qui come procede l'aggiornamento
window.fpUpdate = function (state, value) {
  var mine = modalState && modalState.update;
  if (state === 'progress') {
    if (mine) modal.querySelector('h3').textContent = 'Scarico l\'aggiornamento dell\'' + appLabel(true) + '… ' + value + '%';
    return;
  }
  if (mine) closeModal(true);
  var managed = tvCall('installsBySession') === true;   // app che segue da sola permesso e installazione
  if (managed && state === 'install') { toast('Conferma «Installa» o «Aggiorna» nella finestra della TV'); return; }
  if (state === 'cancel') { toast('Aggiornamento annullato: puoi rifarlo da Impostazioni'); return; }
  if (state === 'permission') {
    toast('Consenti a BunkerPlex di installare app, poi torna indietro: l\'aggiornamento riparte da solo');
    return;
  }
  if (!modal.hidden || player) {   // c'e' altro sullo schermo: basta un avviso
    toast(state === 'install' ? 'Aggiornamento pronto: conferma l\'installazione' : 'Aggiornamento non riuscito');
    return;
  }
  if (state === 'denied') {
    openPicker('Per aggiornarsi da sola, BunkerPlex ha bisogno del permesso «Installa app sconosciute» della TV. ' +
      'Premi «Riprova» e attivalo nella schermata che si apre.',
      [{ value: 'retry', label: 'Riprova' }, { value: 'no', label: 'Chiudi' }], 'retry', function (answer) {
        if (answer === 'retry') startUpdate();
      });
    return;
  }
  if (state === 'install') {
    openPicker('Aggiornamento scaricato: conferma «Installa» o «Aggiorna» nella finestra della TV. ' +
      'Se la TV chiede il permesso di installare app sconosciute, consentilo per BunkerPlex e poi premi «Riprova».',
      [{ value: 'ok', label: 'Chiudi' }, { value: 'retry', label: 'Riprova' }], 'ok', function (answer) {
        if (answer === 'retry') startUpdate();
      });
  } else {
    openPicker('Aggiornamento non riuscito: ' + value + '. ' +
      (selfUpdating() ? 'Controlla la connessione a Internet e riprova.' : 'Controlla che il PC sia acceso e riprova.'),
      [{ value: 'retry', label: 'Riprova' }, { value: 'no', label: 'Chiudi' }], 'retry', function (answer) {
        if (answer === 'retry') startUpdate();
      });
  }
};

// ---------------------------------------------------------------- Aggiornamento di BunkerPlex (da GitHub)
// Il server sul PC controlla da solo ogni 12 ore. Da qui (PC o TV) si vede
// l'avviso, si controlla a mano e si lancia l'installazione: il server scarica
// i file nuovi e si riavvia. Le app si aggiornano per conto loro (release su GitHub).

var serverUpdating = false;

function updateWhat(u) {
  if (u.docker && !u.code) return ' (il server sul PC va riallineato)';
  return '';
}

function updateTime(seconds) {
  if (!seconds) return '';
  try {
    return new Date(seconds * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}

// Le novita' delle ultime 5 release del server, la piu' nuova prima
function changelogPanel(u) {
  var list = (u && u.changelog) || [];
  if (!list.length) return '';
  var rows = list.map(function (r) {
    var here = u.release && r.version === u.release;
    var d = '';
    try { d = r.date ? new Date(r.date + 'T12:00:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' }) : ''; } catch (e) { d = r.date || ''; }
    return '<div class="folder"><div class="where"><b>Versione <span class="num">' + esc(r.version) + '</span>' +
      (here ? ' · installata' : '') + '</b><small>' + esc(d) + '</small>' +
      (r.changes && r.changes.length ? '<ul style="margin:.4rem 0 0 1.1rem;padding:0">' + r.changes.map(function (c) {
        return '<li>' + esc(c) + '</li>';
      }).join('') + '</ul>' : '') + '</div></div>';
  }).join('');
  return '<div class="panel"><h2>Novità delle ultime versioni</h2><div class="lib">' + rows + '</div></div>';
}

// Il server si aggiorna solo dalle sue impostazioni aperte in casa: dal browser del PC
// del server o di un dispositivo nella stessa rete. Mai dalle app (Android, TV, Samsung),
// dalla PWA dell'account o da fuori casa: li' si vede solo lo stato, e per il resto
// il server si aggiorna da solo (aggiornamento automatico).
// Collegati in locale (questo PC o rete di casa) il proprietario gestisce tutto, anche
// gli aggiornamenti, da qualsiasi app (browser, PWA, Android, iPhone, TV). Fuori casa
// (indirizzo pubblico) no: il server lo controlla comunque da se' (home_client).
function serverUpdatesHere(u) {
  var k = hereReach();
  return (k === 'pc' || k === 'lan') && !(u && u.local === false);
}

// ---- La pagina del server nel browser (http://<PC>:32500) ----------------------------
// Il server non e' piu' un'app da guardare: nel browser mostra l'adozione (se e' nuovo)
// o, dopo l'accesso, di chi e', nome e versione. Il proprietario vede anche l'avviso di
// una versione nuova con «Aggiorna server» (se l'aggiornamento e' manuale, solo in casa)
// e «Cedi il server». Tutto il resto sta nell'app. Restano com'erano: le app Android e
// Samsung, le smart TV e l'ingresso senza Internet (auth.home).
// Solo aperta da casa: http://localhost:<porta> sul PC del server o http://<IP di casa>:<porta>.
// Dall'indirizzo pubblico (fuori casa) il server si apre come sempre.
function serverPageOnly() {
  var k = reachOf(location.href);
  return (k === 'pc' || k === 'lan') && !CENTRAL && !APP && !TV_WRAP && !SMART_TV && !!(auth && auth.cloud && !auth.setup) &&
    !(auth.user && auth.user.home);
}

function serverHomePage() {
  var d = cache.srvHome;
  if (!d) {
    Promise.all([api('/info').catch(function () { return {}; }), api('/update').catch(function () { return null; })])
      .then(function (r) { cache.srvHome = { i: r[0] || {}, u: r[1] }; render(); });
    return authShell('<h1>' + esc(auth.pc || 'Server') + '</h1><p class="authsub">Un momento…</p>');
  }
  var i = d.i, u = d.u;
  var owner = !!(u && u.can_update !== false && auth.user && !auth.user.guest && !kidsNow());
  var ver = serverVer(i) || '';
  var banner = '';
  var install = !!(u && (owner || u.can_install) && !kidsNow());
  if (install && u.enabled && u.available && !u.phase) {
    banner = '<div class="srvbanner"><b>È disponibile una nuova versione' + updateWhat(u) + '</b>' +
      (u.auto ? '<span>Si installa da sola appena nessuno guarda un video. Puoi anche farlo adesso.</span>' : '') +
      (serverUpdatesHere(u) ? '<button class="btn primary f" data-act="updinstall" data-key="updinstall">Aggiorna server</button>'
        : '<span>Per aggiornarlo apri questa pagina in casa: sul PC del server o nella stessa rete.</span>') + '</div>';
  } else if (install && u.phase) {
    banner = '<div class="srvbanner"><b>Aggiornamento in corso…</b><span>Il server si riavvia da solo tra poco.</span></div>';
  }
  var sent = cache.relSent && cache.relSent.sid === 'here' ? cache.relSent : null;
  var release = !owner ? '' : sent
    ? '<p class="authnote">Ti abbiamo scritto a <b>' + esc(sent.to) + '</b>: apri l\'email e tocca <b>Conferma e cedi il server</b>. Fino ad allora il server resta tuo.</p>'
    : '<button class="authlink f" data-act="srvreleasehere" data-key="srvrel">Cedi il server (togli il tuo account da proprietario)</button>';
  var app = auth.central ? '<a class="btn primary block f" href="' + esc(auth.central) + '" data-key="srvapp">Apri BunkerPlex</a>' : '';
  return authShell('<h1>' + esc(auth.pc || 'Server') + '</h1>' +
    '<p class="authsub">Server BunkerPlex' + (ver ? ' · versione <b class="num">' + esc(ver) + '</b>' : '') + '</p>' +
    '<p class="authnote">' + (owner ? 'È il tuo server.' : 'Questo server è di <b>' + esc(auth.owner || '?') + '</b>.') +
    ' Film, serie e impostazioni si aprono dall\'app BunkerPlex, da qualsiasi dispositivo.</p>' +
    banner + app +
    // Le app sulle TV di casa (Android TV e Samsung): le installa e aggiorna questo server
    (owner ? '<a class="btn block f" href="#/installa-tv" data-key="srvtv">Installa l\'app su TV e telefoni di casa</a>' : '') +
    // Automatico o manuale: lo sceglie il proprietario, qui in casa
    (owner && u && u.enabled && serverUpdatesHere(u) ? '<div class="srvauto">' + swRow('Aggiornamento automatico', !!u.auto,
      'data-act="updauto" data-arg="' + (u.auto ? '0' : '1') + '" data-key="updauto"',
      u.auto ? 'Si aggiorna da solo quando nessuno guarda un video' : 'Manuale: quando c\'è una versione nuova la installi da qui') + '</div>' : '') +
    '<div class="srvfoot">' + release +
    '<button class="authlink f" data-act="logout" data-key="srvout">Esci</button></div>');
}

// Dalla pagina del server (in casa, solo il proprietario): installare e aggiornare l'app
// sulle TV della rete di casa, Android TV (adb) e Samsung (sdb), come da «App per TV e telefono»
function serverOwnerHere() {
  return !!(auth && auth.user && !auth.user.guest && !kidsNow());
}

async function serverTvPage() {
  return authShell('<a class="authlink f" href="#/home" data-key="srvtvback">‹ Indietro</a>' +
    '<h1>App sui dispositivi di casa</h1>' +
    '<p class="authsub">Da qui il server installa e aggiorna l\'app BunkerPlex sulle TV nella sua stessa rete; i telefoni Android la scaricano dal QR.</p>' +
    '<p class="authnote"><b>TV Samsung:</b> nella Modalità sviluppatore della TV (App → <b>1 2 3 4 5</b>) come <b>IP del PC host</b> ' +
      'scrivi quello di questo PC' + (location.hostname && location.hostname !== 'localhost' ? ' (<b class="num">' + esc(location.hostname) + '</b>)' : '') +
      ' e spegni e riaccendi la TV. Così poi l\'app si aggiorna anche dalla TV stessa (Impostazioni → App TV).</p>' +
    await samsungPanel() + await tvPanel() + await apkPanel('App Android per telefoni e tablet'), true);
}

// Cedere il server (solo il proprietario, dall'app con l'account): arriva un'email
// con il link di conferma; dopo la conferma il server esce dall'account e sul PC torna
// la schermata di adozione, per il prossimo padrone.
function releasePanel() {
  if (!CENTRAL || C.role !== 'owner' || !C.sid || kidsNow()) return '';
  var sent = cache.relSent && cache.relSent.sid === C.sid ? cache.relSent : null;
  return '<div class="panel"><h2>Cedi il server</h2>' +
    '<p>Vuoi dare questo server a un\'altra persona, o cambiarne il titolare? Lo togli dal tuo account e chi è davanti al PC lo adotta con il suo. ' +
    'I video e le raccolte restano sul PC; i tuoi visti restano nel tuo account.</p>' +
    (sent ? '<p>' + dot(true) + ' Ti abbiamo scritto a <b>' + esc(sent.to) + '</b>: apri l\'email e tocca <b>Conferma e cedi il server</b>. Fino ad allora il server resta tuo.</p>'
      : '<p class="snote">Per sicurezza ti mandiamo un\'email: il server si cede solo dopo che confermi dal link.</p>' +
        '<div class="actions"><button class="btn danger f" data-act="srvrelease" data-key="srvrelease">Cedi il server…</button></div>') + '</div>';
}

// Backup del server (solo il proprietario): ogni giorno visti, raccolte, profili e
// impostazioni, mai i video. Una copia sul PC e una, cifrata, nell'account. Si
// ripristina solo dalle impostazioni aperte in casa.
async function backupPanel() {
  var d = await api('/backup').catch(function () { return null; });
  if (!d || d.detail) return '';
  var when = function (t) { return updateTime(t) || '—'; };
  var state = d.running ? dot(false) + ' Backup in corso…'
    : d.error ? dot(false) + ' ' + esc(d.error)
    : d.last ? dot(true) + ' Ultimo backup: <b>' + esc(when(d.last)) + '</b>' + (d.last_size ? ' (' + esc(fmtSize(d.last_size)) + ')' : '') + '.'
    : 'Il primo backup parte una decina di minuti dopo l\'avvio del server.';
  var cloud = d.cloud_error ? dot(false) + ' Copia nell\'account non riuscita: ' + esc(d.cloud_error) + '.'
    : d.cloud_last ? dot(true) + ' Copia cifrata nel tuo account: ' + esc(when(d.cloud_last)) + '.' : '';
  var restoreBtn = function (kind, arg, key) {
    return d.home ? '<button class="btn f" data-act="bkrestore" data-arg="' + kind + ':' + esc(arg) + '" data-key="' + key + '">Ripristina</button>' : '';
  };
  var row = function (title, sub, btn) {
    return '<div class="lib"><div class="head"><div class="name"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></div>' + btn + '</div></div>';
  };
  var local = (d.local || []).slice(0, 6).map(function (b, n) {
    var before = /prima-del-ripristino/.test(b.name);
    return row(when(b.t), (before ? 'Com\'era prima di un ripristino · ' : '') + fmtSize(b.size) + ' · sul PC', restoreBtn('l', b.name, 'bkl-' + n));
  }).join('');
  var inCloud = (d.cloud || []).slice(0, 6).map(function (b) {
    return row(when(b.t), (b.here ? 'Questo server' : 'Server «' + (b.server_name || b.sid) + '»') + ' · ' + fmtSize(b.size || 0) + ' · nell\'account',
      restoreBtn('c', b.id, 'bkc-' + b.id));
  }).join('');
  return '<div class="panel"><h2>Backup</h2>' +
    '<p>Ogni giorno il server salva da solo visti, punti di ripresa, profili, raccolte e impostazioni (i video no: restano sui dischi). ' +
    'Una copia resta sul PC, una va nel tuo account: se si rompe il disco o cambi computer, installi BunkerPlex, adotti il server e lo ripristini da qui.</p>' +
    '<p>' + state + (cloud ? '<br>' + cloud : '') + '</p>' +
    (d.restored ? '<p class="snote">Ultimo ripristino: ' + esc(when(d.restored)) + '.</p>' : '') +
    '<div class="actions"><button class="btn f" data-act="bknow" data-key="bknow">Fai un backup adesso</button></div>' +
    (local ? '<h3>Sul PC</h3>' + local : '') +
    (inCloud ? '<h3>Nel tuo account</h3>' + inCloud : d.cloud_list_error ? '<p class="snote">' + esc(d.cloud_list_error) + '</p>' : '') +
    (!d.home ? '<p class="snote">Per ripristinare un backup apri le impostazioni del server in casa: dal browser del PC del server ' +
      '(<b>http://localhost:32500</b>) o di un computer nella stessa rete.</p>' : '') + '</div>';
}

function updatesLabel() {
  return serverUpdatesHere() ? 'Aggiorna server' : 'Server e aggiornamenti';
}

function updatePanel(u, title) {
  if (!u || !u.enabled) return '';
  var state;
  if (u.access === false) state = dot(false) + ' Questo PC non ha ancora l\'accesso al repository privato degli aggiornamenti (<b>' + esc(u.repo) + '</b>).';
  else if (u.error) state = dot(false) + ' ' + esc(u.error);
  else if (u.phase === 'pc') state = dot(false) + ' Aggiornamento in corso sul PC: scarico le novità e riallineo Docker…';
  else if (u.phase === 'host') state = dot(false) + ' Aggiornamento scaricato: per completarlo rilancia <b>Installa BunkerPlex</b> sul computer.';
  else if (u.available) state = dot(false) + ' È disponibile un aggiornamento del server' + updateWhat(u) + '.';
  else if (u.checked_at) state = dot(true) + ' Il server è aggiornato.';
  else state = 'Il primo controllo parte un paio di minuti dopo l\'avvio.';
  var when = updateTime(u.checked_at);
  var hours = u.push ? 'appena esce una versione nuova'
    : u.check_hours === 24 ? 'una volta al giorno' : 'ogni ' + u.check_hours + ' ore';
  return '<div class="panel"><h2>' + esc(title || 'Aggiornamenti del server') + '</h2>' +
    '<p>' + state + (when ? ' Ultimo controllo: ' + esc(when) + '.' : '') + '</p>' +
    '<p>Il server controlla da solo ' + hours + (u.auto
      ? ' e installa le novità quando nessuno sta guardando un video.'
      : ': ti avvisa, e decidi tu quando installare.') +
      (u.agent
        ? ' Sul PC è acceso l\'aiutante degli aggiornamenti: si aggiorna tutto il server, Docker e pacchetti compresi' +
          (u.dev_copy ? ' (questa è la copia di sviluppo: il programma lo aggiorna git).' : '.')
        : (u.dev_copy ? ' Questa è la copia di sviluppo e l\'aiutante sul PC è spento: da qui arriva solo l\'app per la TV. Rilancia «Installa BunkerPlex» sul computer per riaccenderlo.'
                      : ' L\'aiutante sul PC è spento: le novità che toccano Docker si completano rilanciando «Installa BunkerPlex».')) + '</p>' +
    (u.can_update === false ? '<p>' + dot(false) + ' Solo il proprietario di questo server può aggiornarlo.</p>' : '') +
    (u.can_update !== false && !serverUpdatesHere(u)
      ? '<p class="snote">Da qui vedi solo lo stato. ' + (u.auto ? 'Il server si aggiorna da solo; ' : '') +
        'per controllare o installare a mano apri le impostazioni del server in casa: dal browser del PC del server ' +
        '(<b>http://localhost:32500</b>) o di un computer nella stessa rete, Impostazioni → Aggiorna server.</p>' : '') +
    (!serverUpdatesHere(u) ? '</div>' : '') +
    (!serverUpdatesHere(u) ? '' : (u.access === false && u.can_update !== false
      ? ('<p>Incolla qui un token di GitHub di sola lettura per quel repository (su GitHub: Settings → Developer settings → Fine-grained tokens, permesso Contents: Read-only). Resta salvato sul disco di BunkerPlex.</p>' +
              '<div class="inline" style="margin-bottom:.8rem"><input class="field f" id="ghtoken" data-key="ghtoken" data-enter="updtoken" autocomplete="off" placeholder="Token di GitHub">' +
              '<button class="btn f" data-act="updtoken" data-key="updtoken">Salva</button></div>')
      : '') +
    // Automatico (di base) o manuale: spento, arriva una notifica e si installa con «Aggiorna ora»
    (u.can_update !== false ? swRow('Aggiornamento automatico', !!u.auto,
      'data-act="updauto" data-arg="' + (u.auto ? '0' : '1') + '" data-key="updauto"',
      u.auto ? 'Installa da solo le versioni nuove, quando nessuno guarda un video: ti avviso quando esce e quando ha finito'
             : 'Manuale: ti avviso con una notifica e installi tu con «Aggiorna ora»') : '') +
    '<div class="actions">' +
      (u.available && !u.phase && u.can_update !== false ? '<button class="btn primary f" data-act="updinstall" data-key="updinstall">Aggiorna ora</button>' : '') +
      '<button class="btn f" data-act="updcheck" data-key="updcheck">Controlla adesso</button>' +
    '</div></div>');
}

// Segue l'installazione finche' il server non e' tornato su con la versione nuova
function watchServerUpdate() {
  serverUpdating = true;
  var down = false, tries = 0;
  openPicker('Aggiorno il server BunkerPlex sul PC… di solito basta un minuto, se c\'è da ricostruire Docker qualcuno in più. Il server si riaccende da solo.',
    [{ value: 'bg', label: 'Continua in sottofondo' }], '-', function () {});
  modalState.serverUpdate = true;
  var timer = setInterval(function () {
    tries++;
    fetch(apiUrl('/update'), apiOpt({ cache: 'no-store' })).then(function (r) {
      if (!r.ok) throw new Error('spento');
      return r.json();
    }).then(function (u) {
      if (down) { clearInterval(timer); location.reload(); return; }   // e' ripartito: si ricarica l'interfaccia nuova
      if (u.phase === 'restarting') { down = true; return; }
      if (u.phase === 'installing' || u.phase === 'checking' || u.phase === 'pc') return;
      clearInterval(timer);
      serverUpdating = false;
      if (modalState && modalState.serverUpdate) closeModal(true);
      if (u.phase === 'host') {
        openPicker('Aggiornamento scaricato. Per completarlo rilancia «Installa BunkerPlex» sul computer.',
          [{ value: 'ok', label: 'Ho capito' }], 'ok', function () {});
      } else if (u.error) {
        openPicker('Aggiornamento non riuscito: ' + u.error, [{ value: 'ok', label: 'Chiudi' }], 'ok', function () {});
      } else {
        toast('Il server BunkerPlex è aggiornato');
        if (/^#\/settings/.test(location.hash)) render();
        if (serverPageOnly()) { cache.srvHome = null; render(); }
      }
    }).catch(function () {
      down = true;
      // Una ricostruzione di Docker da zero puo' tenere spento il server per diversi minuti
      if (tries > 600) { clearInterval(timer); serverUpdating = false; }
    });
  }, 2000);
}

function startServerUpdate() {
  post('/update/install').then(watchServerUpdate, function (e) { toast(e.message); });
}

// Solo per seguire un aggiornamento gia' partito (da un altro dispositivo, o il server si e'
// appena riacceso a meta' lavoro). Quelli disponibili si vedono nella campanella.
function checkServerUpdate() {
  if (serverUpdating) return;
  api('/update').then(function (u) {
    // Aggiornamento gia' in corso (partito da un altro dispositivo, o il server si
    // e' appena riacceso a meta' lavoro): si segue fino alla fine
    if (!serverUpdatesHere(u) || u.can_update === false) return;     // da fuori casa no
    if (u.phase === 'pc' && !player && modal.hidden && !/^#\/play/.test(location.hash)) { watchServerUpdate(); return; }
    // Un aggiornamento disponibile non apre finestre: sta nella campanella
  }).catch(function () {});
}

function closeModal(silent) {
  if (modal.hidden) return false;
  var back = modalState && modalState.returnFocus, after = modalState && modalState.onClose;
  modal.hidden = true;
  modal.innerHTML = '';
  modal.classList.remove('corner', 'friendsnow');
  modalState = null;
  if (!silent && back && document.body.contains(back)) back.focus();
  if (after && !silent) after();
  return true;
}

// ---------------------------------------------------------------- Azioni (click / OK)

function libsChanged(message) {
  if (message) toast(message);
  scanWatch = true;
  return loadLibs(true);
}

function relocateFolder(lib, folder) {
  return post('/libraries/' + lib.id + '/folders/relocate', { path: folder.path, to: folder.moved_to }).then(function (r) {
    return libsChanged('Percorso aggiornato: ' + r.display);
  }, function (e) { toast(e.message); });
}

// Segnala (una volta per ogni situazione nuova) le cartelle che su questo PC
// non sono dove erano state scelte: disco scollegato o con un'altra lettera.
var pathWarned = '';
function warnPaths() {
  var bad = [];
  libs.forEach(function (l) {
    l.folders.forEach(function (f) { if (!f.online) bad.push({ lib: l, f: f }); });
  });
  var sig = bad.map(function (b) { return b.f.path + '>' + (b.f.moved_to || ''); }).join('|');
  if (sig === pathWarned) return;
  if (!sig) { pathWarned = ''; return; }
  if (player || !modal.hidden || /^#\/(settings|browse|play)/.test(location.hash)) return;
  pathWarned = sig;
  var moved = bad.filter(function (b) { return b.f.moved_to; });
  var text = 'Su questo PC ' + (bad.length === 1 ? 'una cartella non è' : bad.length + ' cartelle non sono') + ' dove me le aspettavo: ' +
    bad.map(function (b) {
      return b.f.display + (b.f.moved_to ? ' (ora è in ' + b.f.moved_display + ')' : ' (non raggiungibile: disco scollegato?)');
    }).join(', ') + '.';
  if (moved.length) {
    openPicker(text, [{ value: 'no', label: 'Non ora' }, { value: 'yes', label: 'Usa i nuovi percorsi' }], 'yes', function (answer) {
      if (answer !== 'yes') return;
      moved.reduce(function (p, b) { return p.then(function () { return relocateFolder(b.lib, b.f); }); }, Promise.resolve()).then(render);
    });
  } else {
    openPicker(text + ' I titoli restano in catalogo, ma i video non partono finché non colleghi il disco: appena lo colleghi tornano da soli.',
      [{ value: 'ok', label: 'Ho capito' }, { value: 'set', label: 'Apri Impostazioni' }], 'ok', function (answer) {
        if (answer === 'set') location.hash = '#/settings/libraries';
      });
  }
}

function addFolder(path) {
  var rep = cache.browseReplace && cache.browseReplace.lib === cache.browse.lib ? cache.browseReplace.display : '';
  cache.browseReplace = null;
  return post('/libraries/' + cache.browse.lib + '/folders', { path: path, replace: rep }).then(function (r) {
    return libsChanged(r.added.length ? 'Aggiunta ' + r.added[0] + ': la sto leggendo' : 'Questa cartella c\'era già');
  });
}

function fieldValue(id) { var el = document.getElementById(id); return el ? el.value : ''; }

// ---- Accesso: errori scritti sotto i campi (non un avviso che sparisce), il pulsante
// che gira mentre si entra, l'occhio per vedere la password e l'avviso del Bloc Maiusc.

// L'errore resta sulla pagina dov'e' nato, anche se la pagina si ridisegna
function authErr(msg) {
  cache.authErr = { msg: msg, hash: location.hash };
  showAuthErr();
}

function showAuthErr() {
  var a = cache.authErr;
  if (!a) return;
  if (a.hash !== location.hash) { cache.authErr = null; return; }
  var box = view.querySelector('.authcard, .panel.login, .panel');
  if (!box) return;
  var el = box.querySelector('.autherr');
  if (!el) {
    el = document.createElement('p');
    el.className = 'autherr';
    el.setAttribute('role', 'alert');
    var at = box.querySelector('.btn.primary');
    if (at && at.parentNode.classList.contains('actions')) at = at.parentNode;
    if (at) at.parentNode.insertBefore(el, at); else box.appendChild(el);
  }
  el.textContent = a.msg;
}

var EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
var EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.5 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

// L'occhio accanto ai campi password (non ai PIN), dopo ogni disegno della pagina
function enhancePasswords(root) {
  if (TV) return;                      // sulla TV la password non si scrive
  root.querySelectorAll('input.field[type="password"]').forEach(function (inp) {
    if (inp.closest('.pwwrap') || inp.inputMode === 'numeric' || inp.hasAttribute('data-noeye')) return;
    var wrap = document.createElement('span');
    wrap.className = 'pwwrap';
    wrap.style.marginBottom = inp.style.marginBottom;
    inp.style.marginBottom = '';
    inp.parentNode.insertBefore(wrap, inp);
    wrap.appendChild(inp);
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'pweye';
    b.tabIndex = -1;
    b.setAttribute('data-act', 'pweye');
    b.setAttribute('aria-label', 'Mostra la password');
    b.innerHTML = EYE;
    wrap.appendChild(b);
  });
}

// Bloc Maiusc acceso mentre si scrive una password: lo si dice sotto il campo
function capsCheck(e) {
  var t = e.target;
  if (!t || t.tagName !== 'INPUT' || !(t.type === 'password' || t.getAttribute('data-pw') === '1') || !e.getModifierState) return;
  var on = e.getModifierState('CapsLock');
  var host = t.closest('.pwwrap') || t;
  var note = host.nextElementSibling && host.nextElementSibling.classList.contains('capsnote') ? host.nextElementSibling : null;
  if (on && !note) {
    note = document.createElement('p');
    note.className = 'capsnote';
    note.textContent = 'Bloc Maiusc attivo';
    host.parentNode.insertBefore(note, host.nextSibling);
  } else if (!on && note) note.remove();
}
document.addEventListener('keyup', capsCheck);
document.addEventListener('keydown', capsCheck);

// Un'azione che torna una promessa: il pulsante gira finche' non ha finito
function runAction(name, arg, el) {
  var fn = actions[name];
  if (!fn) return false;
  if (name !== 'pweye') cache.authErr = null;
  var r = fn(arg, el);
  var btn = el && el.classList && el.classList.contains('btn') ? el
    : document.querySelector('.btn[data-act="' + name + '"]');
  if (r && typeof r.then === 'function' && btn) {
    btn.classList.add('busy');
    btn.setAttribute('aria-busy', 'true');
    var done = function () { btn.classList.remove('busy'); btn.removeAttribute('aria-busy'); };
    r.then(done, done);
  }
  return true;
}

function enterApp(r) {
  try { sessionStorage.removeItem('fpNoAuto'); sessionStorage.removeItem('fpPwLater'); } catch (e) { /* niente */ }
  var wasLocal = !!(auth && auth.user && !auth.user.linked);
  auth = null;
  cache.whoMode = '';
  libsLoadedAt = 0;
  return loadAuth().then(function () {
    if (auth.user && !auth.user.must_change) return afterLogin(r && r.conflicts);
  }).then(function () {
    if (r && r.offline) toast('Entrato senza Internet: si sincronizza appena torna la rete');
    else if (wasLocal && auth.user && auth.user.linked) toast('Fatto: sei entrato con il tuo account, sto sincronizzando');
    // Dalle impostazioni si resta li'; da «Chi guarda?» si va alla Home. afterLogin: la
    // pagina da cui si e' partiti (es. il QR della TV aperto sul telefono, poi Google)
    var next = cache.afterLogin;
    cache.afterLogin = '';
    if (next && auth.user) location.replace(next);
    else if (!/^#\/settings/.test(location.hash) || !auth.user) location.replace('#/home');
    render();
  });
}

var actions = {
  quizpick: function (v) {
    var st = quizState();
    quizNext(st);
    if (st.step >= QUIZ.length) return;
    st.a[QUIZ[st.step].k] = v || '';
    st.step++;
    render();
  },
  quizback: function () {
    var st = quizState();
    do { st.step--; } while (st.step > 0 && QUIZ[st.step].skip && QUIZ[st.step].skip(st.a));
    st.step = Math.max(0, st.step);
    render();
  },
  quizmore: function () { quizState().seed++; render(); },
  quizseen: function () { var st = quizState(); st.a.seen = !st.a.seen; render(); },
  quizreset: function () { cache.quiz = null; render(); },
  // --- account
  login: function () {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass');
    if (!name || !pass) {
      authErr(!name ? 'Scrivi il nome utente o l\'email' : 'Scrivi la password');
      var miss = byKey(!name ? 'lname' : 'lpass');
      if (miss) miss.focus();
      return;
    }
    cache.loginName = name;
    return post('/auth/login', { username: name, password: pass, device: devName(), trust: trustFor(name) }).then(enterApp, function (e) {
      if (loginFailed(e)) return;
      authErr(e.message);
      return loadAuth().then(render);
    });
  },
  asksend: function () {
    var a = cache.ask;
    if (!a) return;
    post('/auth/ask/' + a.ticket).then(function (r) {
      if (r.done) { cache.ask = null; enterApp(r); return; }
      a.status = r.status || 'sent';
      toast('Richiesta mandata a ' + a.owner);
      render();
    }, function (e) { toast(e.message); });
  },
  askback: function () {
    cache.ask = null;
    clearTimeout(cache.askTimer);
    location.replace('#/home');
    render();
  },
  srvpick: function (v) {
    setServer(v);
    dropCached();
    libsLoadedAt = 0;
    railSignature = '';
    cache.srvAdd = false;
    location.replace('#/home');
    render();
  },
  srvoff: function () { toast('Questo server ora non è raggiungibile: dev\'essere acceso'); },
  srvadd: function () { cache.srvAdd = true; render(); },
  srvaddsend: function () {
    var name = fieldValue('afname').trim();
    if (!name) { toast('Scrivi il nome dell\'account'); return; }
    post('/account-friends', { username: name }).then(function (r) {
      toast(r.status === 'ok' ? 'Ora vedi i server di ' + r.username : 'Richiesta mandata a ' + r.username + ': quando accetta, i suoi server compaiono qui');
      cache.srvAdd = false;
      cache.srvData = null;
      render();
    }, function (e) { toast(e.message); });
  },
  srvdecline: function (id) {
    send('DELETE', '/account-friends/' + id).then(function () {
      cache.srvData = null;
      render();
    }, function (e) { toast(e.message); });
  },
  srvaccept: function (id) {
    post('/account-friends/' + id + '/accept').then(function () {
      toast('Fatto: i suoi server compaiono tra poco');
      cache.srvData = null;
      libsLoadedAt = 0;
      render();
    }, function (e) { toast(e.message); });
  },
  setup: function () {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass');
    if (!name || !pass) { toast('Scrivi nome utente e password'); return; }
    if (pass !== fieldValue('lpass2')) { toast('Le due password non sono uguali'); return; }
    toast('Creo l\'account…');
    post('/auth/setup', { username: name, password: pass, device: devName() }).then(enterApp, function (e) { toast(e.message); });
  },
  profile: function (id) {
    post('/auth/profile', { id: +id, device: devName() }).then(enterApp, function (e) {
      // Sulla TV la password non si scrive: si entra dal telefono
      if (/password/.test(e.message)) { if (TVLOGIN) location.hash = '#/tvlogin'; else { cache.whoMode = 'pw:' + id; render(); } return; }
      toast(e.message);
      loadAuth().then(render);
    });
  },
  // --- «Chi guarda?» e «Gestisci profili» (vedi Profili dell'account)
  watcher: function (id) { whoChoose(+id, ''); },
  pinkey: function (k) {
    var input = document.getElementById('pin');
    if (!input) return;
    if (k === 'del') input.value = input.value.slice(0, -1);
    else if (input.value.length < 4) input.value += k;
    if (input.value.length === 4) actions.pinok();
  },
  pinok: function () {
    var a = cache.pinAsk, pin = fieldValue('pin').replace(/\D/g, '');
    if (!a) return;
    if (pin.length !== 4) { toast('Il PIN è di 4 cifre'); return; }
    whoChoose(a.id, pin);
  },
  pincancel: function () { cache.pinAsk = null; render(); },
  pedit: function (id) {
    var p = profById(+id);
    if (!p) return;
    cache.pEdit = { id: p.id, name: p.name, avatar: p.avatar || '', color: p.color || '', kids: !!p.kids, pin: !!p.pin, main: !!p.main, pinOp: '' };
    render();
  },
  pnew: function () {
    if (profList().length >= MAX_PROFILES) { toast('Al massimo ' + MAX_PROFILES + ' profili per account'); return; }
    cache.pEdit = { id: null, name: '', avatar: '', color: '', kids: false, pin: false, main: false, pinOp: '' };
    render();
  },
  pavatar: function (k) { pEditKeep(); cache.pEdit.avatar = k || ''; render(); },
  pcolor: function (c) { pEditKeep(); cache.pEdit.color = c || ''; render(); },
  pkids: function () { pEditKeep(); cache.pEdit.kids = !cache.pEdit.kids; render(); },
  ppin: function (op) { pEditKeep(); cache.pEdit.pinOp = cache.pEdit.pinOp === op ? '' : op; render(); },
  pcancel: function () { cache.pEdit = null; render(); },
  psave: function () { profileSave(); },
  pdel: function () {
    var ed = cache.pEdit;
    if (!ed || ed.id === null || ed.main) return;
    confirmBox('Togliere il profilo «' + ed.name + '»? Si perdono i suoi visti, la sua ripresa e la sua lista, su ogni server. L\'account e le raccolte non si toccano.',
      'Sì, togli il profilo', function () { profileDelete(ed.id); });
  },
  // --- collegamento di questo server a un account (codice, o direttamente)
  claimprep: function () { claimPrepare(); },
  claimpick: function (sid) {
    var st = cache.claimPrev;
    if (!st) return;
    st.name = claimPickName(st.same_machine || [], st.replace, sid, fieldValue('claimname'), (auth.claim || {}).name);
    st.replace = sid || '';
    render();
  },
  claimgo: function () { claimConfirm(); },
  claimhere: function () { cache.claimNoQr = true; clearInterval(cache.claimTimer); render(); },
  claimqr: function () { cache.claimNoQr = false; render(); },
  suggesttoggle: function (i) {
    var st = cache.suggest, f = st && st.folders && st.folders[+i];
    if (!f) return;
    st.off[f.path] = !st.off[f.path];
    render();
  },
  suggestgo: function () { suggestGo(); },
  suggestagain: function () { cache.suggest = null; render(); },
  claimcancel: function () { cache.claimPrev = null; render(); },
  whomode: function (mode) {
    cache.whoMode = cache.whoMode === mode ? '' : mode;
    render();
  },
  delprofile: function () {
    var u = auth.user, heir = (auth.profiles || []).filter(function (p) { return p.id !== u.id; })[0];
    confirmBox('Togliere l\'account «' + u.name + '» da questo PC? L\'account resta online con visti, ripresa e lista già sincronizzati. ' +
      'Le sue raccolte di qui passano a ' + (heir ? heir.name : 'un altro account') + ': i video non si toccano.',
      'Sì, togli l\'account', function () {
        send('DELETE', '/auth/profile').then(function () {
          try { sessionStorage.setItem('fpNoAuto', '1'); } catch (e) { /* niente */ }
          auth = null;
          conflicts = null;
          toast('Account tolto da questo PC');
          location.replace('#/home');
          render();
        }, function (e) { toast(e.message); });
      });
  },
  pcname: function () {
    post('/pc-name', { name: fieldValue('pcname') }).then(function (r) {
      toast('Questo PC ora si chiama «' + r.pc + '»');
      render();
    }, function (e) { toast(e.message); });
  },
  // --- amici dell'account
  afadd: function () {
    var name = fieldValue('afname').trim();
    if (!name) { toast('Scrivi il nome dell\'account'); return; }
    post('/account-friends', { username: name }).then(function (r) {
      toast(r.status === 'ok' ? 'Ora vedi i server di ' + r.username : 'Richiesta mandata a ' + r.username + ': aspetta che accetti');
      render();
    }, function (e) { toast(e.message); });
  },
  afaccept: function (id) {
    post('/account-friends/' + id + '/accept').then(function () {
      toast('Fatto: le sue raccolte compaiono tra poco');
      libsLoadedAt = 0;
      render();
    }, function (e) { toast(e.message); });
  },
  afremove: function (arg) {
    var parts = arg.split(':'), id = parts[0], name = parts.slice(1).join(':');
    var go = function () {
      send('DELETE', '/account-friends/' + id).then(function () { libsLoadedAt = 0; render(); }, function (e) { toast(e.message); });
    };
    if (name === 'no') { go(); return; }
    confirmBox('Togliere ' + name + ' dal tuo elenco? Non vedrete più le raccolte l\'uno dell\'altro.', 'Sì, togli', go);
  },
  noticeon: function (arg) {
    if (arg === 'push') {                    // PWA: notifiche push del browser
      pushOn().catch(function (e) { toast(e.message); render(); });
      return;
    }
    // App Android: il dispositivo nell'account, poi l'app chiede il permesso e collega Firebase
    noticeAutoOff(false);
    noticeApi('POST', '/notices/devices', { kind: 'android', label: noticeLabel('android'), open: location.origin + '/' }).then(function (r) {
      tvApp.noticesSet(r.url);
      toast('Notifiche attive su questo dispositivo');
      if (typeof tvApp.noticesPush === 'function' && tvCall('noticesPush')) noticeDropChrome();
      setTimeout(render, 1500);
    }, function (e) { toast(e.message); });
  },
  noticetest: function () {
    if (PHONE_APP) {
      if (typeof tvApp.noticesTest === 'function') { toast('Mando una prova…'); tvApp.noticesTest(); }
      return;
    }
    var dev = pushSaved();
    if (!dev || dev.off) return;
    toast('Mando una prova…');
    pushCall(dev, '/test', 'POST').then(function () { window.fpNoticeTest(''); }, function (e) { toast(e.message); });
  },
  // Toccato un avviso: si segna letto e si apre quello che dice (il titolo, le Richieste...)
  noticeread: function (arg) {
    var id = +arg, list = (act.info && act.info.notices) || [];
    var n = list.filter(function (x) { return x.id === id; })[0];
    var shown = document.querySelector('[data-act="noticeread"][data-arg="' + id + '"].unread');
    var go = n ? noticeTarget(n) : '';
    if (n ? !n.read : shown) {
      if (n) n.read = true;
      renderActivity();
      markShown(id);
      post('/notices/read', { ids: [id] }).catch(function (e) { if (n) n.read = false; renderActivity(); toast(e.message); });
    }
    if (go) noticeGo(go);
  },
  noticeall: function () {
    var list = (act.info && act.info.notices) || [];
    var unread = list.some(function (n) { return !n.read; });
    list.forEach(function (n) { n.read = true; });
    var seen = markSeen(activityState().notes.map(function (n) { return n.key; }));
    renderActivity();
    document.querySelectorAll('.nlist .unread').forEach(function (el) { el.classList.replace('unread', 'read'); });
    toast('Tutto segnato come letto');
    if (unread || seen.length || !act.info) {
      post('/notices/read', { all: true, seen: seen }).then(function () { seen.forEach(function (k) { act.seenAcct[k] = 1; }); },
        function (e) { toast(e.message); pollActivity(); });
    }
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
  },
  noteopen: function (key) {
    var n = activityState().notes.filter(function (x) { return x.key === key; })[0];
    var seen = markSeen([key]);
    renderActivity();
    if (seen.length && auth && auth.user && auth.user.linked) {
      post('/notices/read', { seen: seen }).then(function () { act.seenAcct[key] = 1; }, function () {});
    }
    if (n) actions.actgo(n.href);
  },
  noticeoff: function () {
    var done = function () { toast('Notifiche spente su questo dispositivo'); render(); };
    if (APP) {
      noticeAutoOff(true);                   // spente apposta: non si riaccendono da sole
      if (typeof tvApp.noticesSet === 'function') tvApp.noticesSet('');
      done();
      return;
    }
    pushOff().then(done, done);
  },
  noticeperm: function () { if (typeof tvApp.noticesSettings === 'function') tvApp.noticesSettings(); },
  noticepref: function (arg) {
    var p = String(arg).split(':'), body = {};
    body[p[0]] = p[1] === '1';
    noticeApi('PUT', '/notices/prefs', body).then(function () { render(); }, function (e) { toast(e.message); });
  },
  noticedel: function (arg) {
    noticeApi('DELETE', '/notices/devices/' + arg).then(function () { toast('Dispositivo tolto'); render(); }, function (e) { toast(e.message); });
  },
  afactivity: function (arg) {
    post('/account-friends/activity', { on: arg === '1' }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  guestq: function (arg) {
    post('/sharing', { guest_quality: arg }).then(function () { toast('Qualità per gli altri utenti salvata'); render(); }, function (e) { toast(e.message); });
  },
  afshare: function (arg) {
    toast(arg === '1' ? 'Apro la porta per gli altri utenti…' : 'Spengo la condivisione…');
    post('/account-friends/share', { on: arg === '1' }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  pwlater: function () {
    try { sessionStorage.setItem('fpPwLater', '1'); } catch (e) { /* niente */ }
    render();
  },
  // L'occhio del campo password: mostra o nasconde quello che si e' scritto
  pweye: function (arg, el) {
    var inp = el && el.parentNode.querySelector('input');
    if (!inp) return;
    var show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    inp.setAttribute('data-pw', '1');
    el.innerHTML = show ? EYE_OFF : EYE;
    el.setAttribute('aria-label', show ? 'Nascondi la password' : 'Mostra la password');
    inp.focus();
  },
  // «Entra con Google» dalla pagina di accesso: l'email gia' scritta va a Google
  ggo: function () {
    var v = fieldValue('lname').trim();
    cache.gHint = v.indexOf('@') > 0 ? v : '';
    location.hash = '#/google';
  },
  gnew: function () { cache.gflow = null; render(); },
  gopen: function (url) {
    if (APP && tvApp.openUrl) openOutside(url);
    else window.open(url, '_blank', 'noopener');
  },
  emailsave: function () {
    var email = fieldValue('uemail').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Email non valida'); return; }
    send('PUT', '/auth/email', { email: email }).then(function (j) {
      toast(j.email ? 'Ora puoi entrare anche con ' + j.email : 'Email tolta');
      auth = null;
      render();
    }, function (e) { toast(e.message); });
  },
  resetsend: function () {
    var email = (fieldValue('remail') || (cache.reset && cache.reset.email) || '').trim();
    if (email.indexOf('@') < 1) { toast('Scrivi l\'email del tuo account'); return; }
    toast('Mando il codice…');
    post('/auth/reset/start', { email: email }).then(function () {
      cache.reset = { email: email, sent: true };
      toast('Codice mandato: guarda la tua email');
      render();
    }, function (e) { toast(e.message); });
  },
  resetagain: function () {
    cache.reset = { email: cache.reset && cache.reset.email };
    actions.resetsend();
  },
  // Il codice della verifica in due passaggi (server di casa)
  s2fago: function () {
    var f = cache.s2fa, code = fieldValue('tfacode').trim();
    if (!f) return;
    if (!code) { authErr('Scrivi il codice dell\'app'); return; }
    return post('/auth/login/2fa', { t: f.t, code: code, remember: rememberChecked() }).then(function (r) {
      cache.s2fa = null;
      trustSave([f.user, cache.loginName], r.trust);
      return enterApp(r);
    }, function (e) {
      if (!/sbagliato/i.test(e.message)) cache.s2fa = null;   // scaduto: si ricomincia dalla password
      authErr(e.message);
      if (!cache.s2fa) render();
      var el = byKey('tfacode');
      if (el) { el.value = ''; el.focus(); }
    });
  },
  s2facancel: function () { cache.s2fa = null; cache.authErr = null; render(); },
  resetdone: function () {
    var r = cache.reset || {}, code = fieldValue('rcode').replace(/\D/g, ''), pw = fieldValue('pnew');
    if (code.length !== 6) { toast('Il codice ha 6 cifre: lo trovi nell\'email'); return; }
    if (!pw) { toast('Scegli la password nuova'); return; }
    if (pw !== fieldValue('pnew2')) { toast('Le due password nuove non sono uguali'); return; }
    toast('Salvo…');
    post('/auth/reset/finish', { email: r.email, code: code, password: pw, device: devName() }).then(function (res) {
      cache.reset = null;
      toast('Password cambiata: sei entrato');
      return enterApp(res);
    }, function (e) {
      if (loginFailed(e)) { cache.reset = null; location.replace('#/home'); return; }
      toast(e.message);
    });
  },
  gunlink: function () {
    confirmBox('Scollegare Google dal tuo account? Per entrare servirà di nuovo la password.', 'Sì, scollega', function () {
      send('DELETE', '/auth/google').then(function () {
        toast('Google scollegato');
        auth = null;
        render();
      }, function (e) { toast(e.message); });
    });
  },
  pairme: function (code) {
    post('/auth/pair/' + code, { session: 1 }).then(function (r) {
      cache.pairDone = { code: code, name: r.name };
      render();
    }, function (e) { toast(e.message); });
  },
  pairother: function (code) { cache.pairPw = code; render(); },
  homeoff: function (arg) {
    post('/auth/home-offline', { on: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Senza Internet, chi è in casa entra senza password' : 'Anche senza Internet serve il tuo account');
      auth = null;
      render();
    }, function (e) { toast(e.message); });
  },
  tvcodego: function () {
    var code = fieldValue('tvcode').toUpperCase().replace(/[^A-Z0-9]/g, '');
    // 8 caratteri: la TV e' entrata dalla PWA centrale (browser di una Samsung, l'app TV
    // senza il server di casa): si conferma li', con l'account
    if (code.length === 8 && auth && auth.central) { location.href = auth.central + '/tv/' + code; return; }
    if (code.length !== 6) { toast('Il codice della TV ha 6 caratteri (o 8)'); return; }
    location.hash = '#/pair/' + code;
  },
  pairsend: function (code) {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass'), pw = fieldValue('pnew');
    if (!name || !pass) { authErr(!name ? 'Scrivi l\'email o il nome utente' : 'Scrivi la password'); return; }
    if (cache.pairNeedNew === code) {
      if (!pw) { authErr('Scegli la password nuova'); return; }
      if (pw !== fieldValue('pnew2')) { authErr('Le due password nuove non sono uguali'); return; }
    }
    return post('/auth/pair/' + code, { username: name, password: pass, new: pw, code: fieldValue('pcode').trim() }).then(function (r) {
      cache.pairDone = { code: code, name: r.name };
      render();
    }, function (e) {
      authErr(e.message);
      if (e.data && e.data.need_2fa === 'pair' && cache.pair2fa !== code) { cache.pair2fa = code; render(); return; }
      if (/provvisoria/.test(e.message) && cache.pairNeedNew !== code) { cache.pairNeedNew = code; render(); }
    });
  },
  // Dal QR della TV, senza account qui: si entra con Google e si torna a collegare la TV
  pairgoogle: function (code) {
    cache.afterLogin = '#/pair/' + code;
    location.hash = '#/google';
  },
  changepw: function (forced) {
    var old = fieldValue('pold'), pw = fieldValue('pnew');
    var naming = forced && needsName(), name = naming ? fieldValue('pname').trim() : '';
    if (naming && !name) { toast('Scegli il tuo nome'); return; }
    if (!old || !pw) { toast('Scrivi la password attuale e quella nuova'); return; }
    if (pw !== fieldValue('pnew2')) { toast('Le due password nuove non sono uguali'); return; }
    // Ospite sul server di un amico: la password e' dell'account, si cambia nel servizio
    if (CENTRAL && C.token && guestHere() && !forced) {
      if (pw.length < 8) { toast('Almeno 8 caratteri'); return; }
      toast('Salvo…');
      Promise.all([cVerifier(C.user.username, old), cVerifier(C.user.username, pw)]).then(function (v) {
        return cloud('POST', '/password', { verifier: v[0], new_verifier: v[1] });
      }).then(function () { toast('Password cambiata'); history.back(); }, function (e) { toast(e.message); });
      return;
    }
    toast('Salvo…');
    post('/auth/password', naming ? { old: old, new: pw, name: name } : { old: old, new: pw }).then(function (r) {
      toast(naming ? 'Fatto, ' + name + '! Ora crea il tuo profilo' : 'Password cambiata');
      // Invitato: dal nome e dalla password si passa al pannello Profili per creare il suo
      if (naming) location.replace('#/settings/account');
      if (forced) return enterApp(r);
      history.back();
    }, function (e) { toast(e.message); });
  },
  logout: function () {
    if (CENTRAL) { cLogout(); return; }
    var who = auth && auth.user ? auth.user.id : '';
    post('/auth/logout').catch(function () {}).then(function () {
      try {
        sessionStorage.setItem('fpNoAuto', '1');
        sessionStorage.removeItem('fpServer:' + who);
      } catch (e) { /* niente */ }
      cache.srvData = null;
      cache.pinAsk = null; cache.pEdit = null; cache.claimPrev = null;
      auth = null;
      conflicts = null;
      location.replace('#/home');
      render();
    });
  },
  resolve: function (keep) {
    var list = conflicts || [];
    var hasServer = list.some(function (c) { return c.key !== 'prefs'; });
    var hasPrefs = list.some(function (c) { return c.key === 'prefs'; });
    (hasServer ? post('/auth/resolve', { keep: keep }) : Promise.resolve()).then(function () {
      if (hasPrefs) {
        if (keep === 'local') return sendPrefs();
        applyPrefs(cache.remotePrefs || {});
      }
    }).then(function () {
      conflicts = null;
      markAccount();
      toast(keep === 'local' ? 'Fatto: l\'account ora ha le impostazioni di qui' : 'Fatto: usi le impostazioni dell\'account');
      location.replace('#/home');
      render();
    }, function (e) { toast(e.message); });
  },
  dropmissing: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var m = lib && lib.missing && lib.missing[+parts[1]];
    if (!m) return;
    confirmBox('Togliere ' + m + ' dalla raccolta «' + lib.name + '» su tutti i PC del tuo account? I file non si toccano.', 'Sì, toglila dall\'account', function () {
      post('/libraries/' + lib.id + '/missing/remove', { display: m }).then(function () {
        return libsChanged('Cartella tolta dall\'account').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  pushlocal: function () {
    var away = 0, onlyAway = 0;
    libs.forEach(function (l) {
      if (l.mine === false) return;
      var n = (l.missing || []).length;
      if (n && !(l.folders || []).length) onlyAway++;
      else away += n;
    });
    var what = away || onlyAway
      ? ' Dall\'account (e dagli altri PC) ' + (away + onlyAway === 1 ? 'esce ' : 'escono ') + [away ? (away === 1 ? 'una cartella che qui non c\'è' : away + ' cartelle che qui non ci sono') : '',
          onlyAway ? (onlyAway === 1 ? 'una raccolta che qui non ha cartelle' : onlyAway + ' raccolte che qui non hanno cartelle') : ''].filter(Boolean).join(' e ') + '.'
      : ' Adesso l\'account e questo PC hanno già le stesse raccolte.';
    confirmBox('Le raccolte del tuo account diventano quelle di questo PC.' + what + ' Visti, punti di ripresa e liste non cambiano.',
      'Sì, sovrascrivi l\'account', function () {
        post('/libraries/push-local').then(function () {
          return libsChanged('Fatto: l\'account ha le raccolte di questo PC').then(render);
        }).catch(function (e) { toast(e.message); });
      });
  },
  activity: function () { openActivity(); },
  friendsnow: function () { openFriendsNow(); },
  actgo: function (href) {
    closeModal(true);
    if (location.hash === href) render(); else location.hash = href;
  },
  copysecret: function () {
    copyText(cache.secret || '').then(function (ok) { toast(ok ? 'Copiati negli appunti' : 'Non riesco a copiare: scrivili a mano'); });
  },
  closemodal: function () { closeModal(); },
  regenpass: function () {
    var input = document.getElementById('apass');
    if (input) input.value = tempPassword();
  },
  accadmin: function () {
    cache.newAdmin = !cache.newAdmin;
    var v = document.getElementById('accadminv');
    if (v) v.textContent = cache.newAdmin ? 'Amministratore' : 'Base';
  },
  admintab: function (tab) { cache.adminTab = tab; render(); },
  accrole: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var to = a.admin ? 'base' : 'admin';
    confirmBox(to === 'admin' ? 'Rendere «' + a.username + '» amministratore? Potrà gestire tutta BunkerPlex.'
      : 'Rendere «' + a.username + '» un utente base? Non potrà più gestire BunkerPlex.', 'Sì, cambia ruolo', function () {
      send('PUT', '/accounts/' + a.id + '/role', { role: to }).then(function () {
        toast(to === 'admin' ? a.username + ' ora è amministratore' : a.username + ' ora è un utente base'); render();
      }, function (e) { toast(e.message); });
    });
  },
  accactive: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var go = function () {
      send('PUT', '/accounts/' + a.id + '/active', { active: !!a.disabled }).then(function () {
        toast(a.disabled ? a.username + ' è di nuovo attivo' : a.username + ' è disattivato'); render();
      }, function (e) { toast(e.message); });
    };
    if (a.disabled) go();
    else confirmBox('Disattivare «' + a.username + '»? Esce da tutti i server e non può rientrare finché non lo riattivi.', 'Sì, disattiva', go);
  },
  accemail: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    cache.editEmail = cache.editEmail === a.id ? null : a.id;
    render();
  },
  accemailsave: function (id) {
    id = id || cache.editEmail;
    send('PUT', '/accounts/' + id + '/email', { email: fieldValue('acmail-' + id).trim() }).then(function () {
      cache.editEmail = null; toast('Email salvata'); render();
    }, function (e) { toast(e.message); });
  },
  admsess: function (id) {
    confirmBox('Chiudere questo accesso? Quel server dovrà rientrare con la password.', 'Sì, chiudi', function () {
      api('/admin/sessions/' + id, { method: 'DELETE' }).then(function () { toast('Accesso chiuso'); render(); }, function (e) { toast(e.message); });
    });
  },
  admlsess: function (id) {
    confirmBox('Chiudere questo accesso a questo server?', 'Sì, chiudi', function () {
      api('/admin/local-sessions/' + id, { method: 'DELETE' }).then(function () { toast('Accesso chiuso'); render(); }, function (e) { toast(e.message); });
    });
  },
  admluser: function (id) {
    confirmBox('Togliere questo account da questo server? Potrà rientrare.', 'Sì, togli', function () {
      api('/admin/local-users/' + id, { method: 'DELETE' }).then(function () { toast('Account tolto da questo server'); render(); }, function (e) { toast(e.message); });
    });
  },
  admsrv: function (arg) {
    var p = arg.split(':');
    confirmBox('Togliere questo server dalla rubrica? Se è acceso si ripubblica da solo.', 'Sì, togli', function () {
      api('/admin/servers/' + p[0] + '/' + encodeURIComponent(p[1]), { method: 'DELETE' }).then(function () { toast('Tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  admpcname: function () {
    post('/pc-name', { name: fieldValue('pcname') }).then(function () { toast('Nome salvato'); render(); }, function (e) { toast(e.message); });
  },
  acccreate: function () {
    var email = fieldValue('agoogle').trim(), pass = tempPassword();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Scrivi l\'email della persona da invitare'); return; }
    toast('Mando l\'invito…');
    post('/accounts', { email: email, password: pass, admin: !!cache.newAdmin }).then(function (r) {
      render().then(function () {
        if (r && r.mailed) toast('Invito mandato a ' + email);
        else showSecret('Invito creato', email, pass, 'Email');
      });
    }, function (e) { toast(e.message); });
  },
  accreset: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var invited = /^invito-[0-9a-f]{6}$/i.test(a.username), who = invited ? (a.email || a.username) : a.username;
    confirmBox(invited ? 'Rimandare l\'invito a ' + who + ' con una nuova password provvisoria?'
      : 'Dare a «' + a.username + '» una nuova password provvisoria? Uscirà da tutti i PC.', invited ? 'Sì, rimanda' : 'Sì, nuova password', function () {
      var pass = tempPassword();
      post('/accounts/' + a.id + '/password', { username: a.username, password: pass }).then(function (r) {
        render().then(function () {
          if (r && r.mailed) toast('Password provvisoria mandata a ' + (a.email || a.google));
          else showSecret(invited ? 'Invito' : 'Nuova password provvisoria', invited ? who : a.username, pass, invited ? 'Email' : 'Nome utente');
        });
      }, function (e) { toast(e.message); });
    });
  },
  accmenu: function (id) { accMenu(id); },
  // Il link di attivazione da mandare a mano (WhatsApp, messaggio...)
  acclink: function (id) {
    post('/accounts/' + id + '/link', {}).then(function (r) {
      return copyText(r.link).then(function (ok) {
        toast(ok ? 'Link copiato: mandalo alla persona (vale 14 giorni)' : 'Non riesco a copiare: ' + r.link);
      });
    }, function (e) { toast(e.message); });
  },
  accremove: function (id) {
    // Eliminare si fa dalla scheda, scrivendo il nome dell'account
    cache.udel = Number(id);
    location.hash = '#/settings/admin/u/' + id;
  },
  accopen: function (id) { location.hash = '#/settings/admin/u/' + id; },
  ulogall: function (id) { cache.ulogAll = Number(id); render(); },
  udelask: function (id) {
    var d = cache.udetail;
    if (d && d.user.invited) {
      confirmBox('Annullare l\'invito a ' + (d.user.email || d.user.username) + '?', 'Sì, annulla', function () { actions.udelgo(id); });
      return;
    }
    cache.udel = Number(id); render();
    setTimeout(function () { var el = document.getElementById('udelname'); if (el) el.focus(); }, 50);
  },
  udelgo: function (id) {
    var d = cache.udetail;
    id = id || (d && d.user.id);
    if (!d || String(d.user.id) !== String(id)) return;
    var typed = d.user.invited ? '' : fieldValue('udelname').trim();
    if (!d.user.invited && typed.toLowerCase() !== d.user.username.toLowerCase()) { toast('Scrivi esattamente «' + d.user.username + '» per confermare'); return; }
    var q = typed ? '?confirm=' + encodeURIComponent(typed) : '';
    admCall('DELETE', '/admin/users/' + id + q, '/accounts/' + id + q).then(function (r) {
      cache.udel = null; cache.udetail = null; cache.accounts = null;
      toast(d.user.invited ? 'Invito annullato' : 'Account eliminato' + (r && r.servers ? ': ' + r.servers + ' server scollegati' : ''));
      location.hash = '#/settings/admin';
    }, function (e) { toast(e.message); });
  },
  ulogoutall: function (id) {
    confirmBox('Chiudere tutti gli accessi di questo account? Dovrà rientrare con la password su ogni dispositivo.', 'Sì, esci ovunque', function () {
      admCall('POST', '/admin/users/' + id + '/logout-all', '/accounts/' + id + '/logout-all').then(function (r) {
        toast('Accessi chiusi: ' + (r.closed || 0)); render();
      }, function (e) { toast(e.message); });
    });
  },
  utotpoff: function (id) {
    confirmBox('Spegnere la verifica in due passaggi? Per entrare basterà la password (utile se ha perso il telefono).', 'Sì, spegni', function () {
      admCall('DELETE', '/admin/users/' + id + '/totp', '/accounts/' + id + '/totp').then(function () { toast('Verifica in due passaggi spenta'); render(); },
        function (e) { toast(e.message); });
    });
  },
  ucomdel: function (cid) {
    confirmBox('Togliere questo commento?', 'Sì, togli', function () {
      admCall('DELETE', '/admin/comments/' + cid, '/admin/comments/' + cid).then(function () { toast('Commento tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  libkids: function (arg) {
    var parts = arg.split(':');
    send('PATCH', '/libraries/' + parts[0], { kids: parts[1] === '1' }).then(function () {
      toast(parts[1] === '1' ? 'Ora la vedono anche i profili bambini' : 'I profili bambini non la vedono più');
      return loadLibs(true).then(render);
    }).catch(function (e) { toast(e.message); });
  },
  libshare: function (arg) {
    var parts = arg.split(':');
    send('PATCH', '/libraries/' + parts[0], { shared: parts[1] === '1' }).then(function () {
      toast(parts[1] === '1' ? 'Ora la vedono anche gli altri account di questo PC' : 'Ora la vedi solo tu');
      return loadLibs(true).then(render);
    }).catch(function (e) { toast(e.message); });
  },

  play: function (arg) { play(arg, false); },
  // Home: i pulsanti dell'anteprima grande agiscono sul titolo in primo piano
  stageplay: function () {
    var s = stageMap && stageMap[stageKey];
    if (!s) return;
    if (s.x.kind === 'show' || s.x.kind === 'collection') location.hash = stageHref(s.x);
    else play(s.x.id, false);
  },
  stageinfo: function () {
    var s = stageMap && stageMap[stageKey];
    if (s) location.hash = stageHref(s.x);
  },
  playstart: function (arg) { play(arg, true); },
  cast: function (id) { castPick(id, null); },
  together: function (id) { partyStart(id); },
  castmenu: function () { castMenu(); },
  // Episodio a caso, dall'inizio; se possibile diverso da quello da vedere adesso
  randomep: function (id) {
    var s = cache.show;
    if (!s || String(s.id) !== String(id)) return;
    var pool = shuffleEps(s), up = s.up_next;
    var others = pool.filter(function (e) { return !up || e.id !== up.id; });
    if (others.length) pool = others;
    if (!pool.length) return;
    play(pool[Math.floor(Math.random() * pool.length)].id, true);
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
  filter: openFilter,
  clearfilters: function (libId) {
    var q = parseQuery(location.hash), target = '#/lib/' + libId + buildQuery({ sort: q.sort });
    focusMemory[target] = 'filter-sort';
    location.replace(target);
  },
  season: function (arg) {
    var parts = arg.split(':'), target = '#/show/' + parts[0] + '?season=' + parts[1];
    focusMemory[target] = 'seasonpick';
    if (target !== location.hash) location.replace(target);
  },
  // Menu a tendina delle stagioni, con quanti episodi ha ciascuna e quanti restano da vedere
  seasons: function (arg) {
    var parts = arg.split(':'), id = parts[0], current = +parts[1];
    var s = cache.show;
    if (!s || String(s.id) !== id) return;
    openPicker('Stagioni', s.seasons.map(function (x) {
      var left = x.episodes.filter(function (e) { return !e.watched; }).length;
      return { value: x.season, label: x.season === 0 ? 'Speciali' : 'Stagione ' + x.season,
        count: x.episodes.length + ' ep.' + (left === 0 ? ' · visti' : left < x.episodes.length ? ' · ' + left + ' da vedere' : '') };
    }), current, function (n) { actions.season(id + ':' + n); });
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
  opt: function (arg) {
    var st = modalState;
    if (!st) return;
    var o = st.options[+arg];
    closeModal();
    st.onPick(o.value);
  },
  scan: function () {
    post('/scan').then(function () { toast('Controllo le cartelle…'); scanWatch = true; setTimeout(pollActivity, 400); });
  },
  saveos: function (arg) {
    function val(id) { var el = document.getElementById(id); return el ? el.value : ''; }
    var body = arg === 'remove' ? { remove: true }
      : { key: val('oskey').trim(), user: val('osuser').trim(), password: val('ospass') };
    toast(arg === 'remove' ? 'Tolgo l\'account…' : 'Provo l\'account su OpenSubtitles…');
    post('/settings/opensubtitles', body).then(function () {
      toast(arg === 'remove' ? 'Account OpenSubtitles tolto: i sottotitoli restano attivi' : 'Fatto: il tuo account OpenSubtitles è collegato');
      render();
    }, function (e) { toast(e.message); });
  },
  resetserver: function () { if (APP) tvApp.resetServer(); },

  // --- amici
  friendadd: function (arg) {
    function val(id) { var el = document.getElementById(id); return el ? el.value.trim() : ''; }
    var body = { name: val('fname'), url: val('furl'), my_url: val('fmy'), user: val('fuser'),
      password: (document.getElementById('fpass') || {}).value || '', register: arg === '1' };
    if (!body.url || !body.user || !body.password) { toast('Scrivi indirizzo, nome e password'); return; }
    toast('Contatto il server…');
    post('/friends', body).then(function (r) {
      toast(r.approved ? 'Collegato: le sue raccolte arrivano tra poco' : 'Richiesta inviata: ora deve accettarla lui');
      libsLoadedAt = 0;
      setTimeout(render, 2500);
    }, function (e) { toast(e.message); });
  },
  frienddel: function (n) {
    confirmBox('Togliere questo utente? Non vedrai più le sue raccolte e lui non vedrà più le tue.', 'Sì, toglilo', function () {
      api('/friends/' + n, { method: 'DELETE' }).then(function () {
        return libsChanged('Utente tolto').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  friendretry: function (n) {
    toast('Riprovo il collegamento…');
    post('/friends/' + n + '/refresh').then(function () {
      setTimeout(function () { libsLoadedAt = 0; render(); }, 3000);
    }, function (e) { toast(e.message); });
  },
  devdel: function (id) {
    confirmBox('Togli questo dispositivo dalla rete di BunkerPlex? Per rientrare dovrà avere un posto libero.', 'Togli', function () {
      send('DELETE', '/devices/' + id).then(function () { toast('Dispositivo tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  devreplace: function (id) {
    toast('Tolgo il dispositivo e faccio entrare questo PC…');
    post('/devices/replace', { id: id }).then(function () { toast('Fatto: questo PC è nella rete di BunkerPlex'); render(); },
      function (e) { toast(e.message); });
  },
  friendquality: function () {
    openPicker('Qualità dei video degli altri utenti', QUALITIES.map(function (q) { return { value: q[0], label: q[1] }; }), friendQuality, function (q) {
      post('/friends/quality', { quality: q }).then(function () { libsLoadedAt = 0; render(); }, function (e) { toast(e.message); });
    });
  },
  publicretry: function () {
    post('/public', {}).then(function () {
      toast('Riprovo ad accendere l\'indirizzo da fuori casa…');
      setTimeout(render, 4000);
    }, function (e) { toast(e.message); });
  },
  sharetoggle: function (arg) {
    post('/sharing', { on: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Condivisione attiva: chiedo al router di aprire la porta…' : 'Condivisione spenta');
      render();
      if (arg === '1') setTimeout(render, 4000);     // il tempo di parlare con il router
    }, function (e) { toast(e.message); });
  },
  shareport: function (arg) {
    post('/sharing', { auto_port: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Chiedo al router di aprire la porta…' : 'Porta richiusa sul router');
      setTimeout(render, arg === '1' ? 4000 : 1500);
    }, function (e) { toast(e.message); });
  },
  accapprove: function (arg) {
    var parts = arg.split(':');
    post('/sharing/accounts/' + parts[0], { approved: parts[1] === '1' }).then(function (r) {
      toast(parts[1] !== '1' ? 'Sospeso: non può più entrare' : (r.linked ? 'Accettato: ora vi vedete a vicenda' : 'Accettato'));
      libsLoadedAt = 0;
      setTimeout(render, r.linked ? 2500 : 0);
    }, function (e) { toast(e.message); });
  },
  accdel: function (id) {
    confirmBox('Togliere questo utente? Non potrà più vedere le tue raccolte, e le sue spariscono da qui.', 'Sì, toglilo', function () {
      api('/sharing/accounts/' + id, { method: 'DELETE' }).then(function () {
        return libsChanged('Fatto').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  checkupdate: function () { checkUpdate(true); },
  cappupdate: function () { startUpdate(); },
  // App Samsung: aggiornamento installato dal server di casa, controllo, lettore della TV
  tzupdate: function () {
    var ip = tzIp();
    if (!ip) { toast('Non trovo l\'indirizzo di questa TV: aggiornala dal telefono (Installa sulla TV → TV Samsung)'); return; }
    toast('Il server installa la nuova app: la TV la riapre da sola tra poco');
    post('/tv/samsung/install', { ip: ip }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  tzcheck: function () {
    tzCheck(true).then(function () {
      toast(tzOld() ? 'È uscita la versione ' + tzLatest.version + ' dell\'app' : 'L\'app è aggiornata');
      render();
    });
  },
  tzavplay: function () {
    var off = avplayOn();
    try { localStorage.setItem(AV_KEY, off ? 'off' : 'on'); } catch (e) { /* niente */ }
    toast(off ? 'Video con il lettore del browser' : 'Video con il lettore della TV');
    render();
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
  },
  updcheck: function () {
    toast('Controllo su GitHub…');
    post('/update/check').then(function (u) {
      toast(u.access === false ? 'Questo PC non ha l\'accesso al repository' : (u.error || (u.available ? 'C\'è un aggiornamento' + updateWhat(u) : 'BunkerPlex è già aggiornato')));
      render();
    }, function (e) { toast(e.message); });
  },
  updinstall: function () { startServerUpdate(); },
  bknow: function () {
    toast('Backup in corso…');
    post('/backup/now').then(function () { toast('Backup fatto'); render(); }, function (e) { toast(e.message); });
  },
  bkrestore: function (arg) {
    var kind = arg.slice(0, 1), val = arg.slice(2);
    openPicker('Ripristinare questo backup? Visti, raccolte, profili e impostazioni tornano come erano allora; ' +
      'com\'è adesso resta salvato in un backup a parte. Il server si riaccende e poi rientri.',
      [{ value: 'go', label: 'Ripristina' }, { value: 'no', label: 'Annulla' }], 'no', function (v) {
        if (v !== 'go') return;
        toast('Ripristino… il server si riaccende');
        post('/backup/restore', kind === 'l' ? { local: val } : { cloud: Number(val) }).then(function () {
          setTimeout(function () { location.reload(); }, 15000);
        }, function (e) { toast(e.message); });
      });
  },
  // --- app sulla TV dal PC
  tvscan: function () { tvSend('scan'); },
  ssscan: function () { ssSend('scan'); },
  ssinstall: function (ip) { ssSend('install', { ip: ip }); },
  ssaddrgo: function () {
    var ip = fieldValue('ssaddr').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { toast('Scrivi l\'indirizzo della TV, es. 192.168.1.180'); return; }
    ssSend('install', { ip: ip });
  },
  sscancel: function () { ssSend('cancel'); },
  tvconnect: function () {
    var v = (document.getElementById('tvaddr') || {}).value || '';
    if (!v.trim()) { toast('Scrivi l\'indirizzo della TV (Impostazioni → Rete sulla TV)'); return; }
    tvSend('connect', { target: v.trim() });
  },
  tvpair: function () {
    var a = (document.getElementById('tvpairaddr') || {}).value || '', c = (document.getElementById('tvpaircode') || {}).value || '';
    if (!a.trim() || !c.trim()) { toast('Scrivi indirizzo:porta e codice che mostra la TV'); return; }
    tvSend('pair', { target: a.trim(), code: c.trim() });
  },
  tvinstall: function (serial) { tvSend('install', { target: serial }); },
  sslogin: function () { if (ssCanLogin()) tvApp.ssLogin(); },
  phonetv: function () {
    if (!phoneTvOk()) return;
    // Il gettone dell'account all'app: con le TV Samsung che vogliono il certificato
    // il telefono lo chiede al servizio (e chi amministra entra in Samsung da li')
    if (CENTRAL && C.token && typeof tvApp.ssAccount === 'function') callSafe(function () { tvApp.ssAccount(C.token); });
    tvApp.openTvInstall();
  },
  tvcancel: function () { tvSend('cancel'); },
  tvcopylog: function () {
    api('/tv/log').then(function (r) { return copyText(r.text || ''); }).then(function (ok) {
      toast(ok ? 'Log copiato: incollalo in un messaggio a chi ti aiuta' : 'Non riesco a copiare il log');
    }, function (e) { toast(e.message); });
  },
  tvreplace: function (serial) {
    confirmBox('Togliere dalla TV la BunkerPlex che c\'è e mettere questa? Sulla TV andrà rifatto l\'accesso.', 'Sì, sostituiscila', function () {
      tvSend('install', { target: serial, replace: true });
    });
  },
  updauto: function (arg) {
    post('/update/auto', { auto: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Aggiornamento automatico attivo' : 'Aggiornamento manuale: ti avviso quando ce n\'è uno');
      cache.srvHome = null;
      render();
    }, function (e) { toast(e.message); });
  },
  updtoken: function () {
    var input = document.getElementById('ghtoken');
    if (!input || !input.value.trim()) { toast('Incolla prima il token'); return; }
    toast('Verifico il token…');
    post('/update/token', { token: input.value.trim() }).then(function () {
      toast('Token salvato');
      render();
    }, function (e) { toast(e.message); });
  },
  goback: function () { history.back(); },
  refreshmenu: refreshMenu,

  // --- lista, lettere, scelta a caso
  fav: function (arg) {
    var parts = arg.split(':');
    setFav(parts[0], parts[1], parts[2] === '1');
  },
  lists: function (arg) {
    var parts = arg.split(':');
    listsPicker(parts[0], parts[1]);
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
      { value: 'srv', label: 'Scegli un altro server' },
      reqOn() ? { value: 'ask', label: 'Chiedilo a tutti' } : null,
      { value: 'rm', label: 'Togli dalla lista' },
      { value: 'no', label: 'Chiudi' }
    ].filter(Boolean), 'srv', function (v) {
      if (v === 'srv') location.hash = '#/server';
      if (v === 'ask') reqAsk({ k: i.k, title: i.title, year: i.year });
      if (v === 'rm') listToggle(listId, i, false).then(function () { toast('Tolto dalla lista'); render(); }, function (e) { toast(e.message); });
    });
  },
  showwatched: function (arg) {
    var parts = arg.split(':');
    post('/shows/' + parts[0] + '/watched', { watched: parts[1] === '1' }).then(render, function (e) { toast(e.message); });
  },
  seasonwatched: function (arg) {
    var parts = arg.split(':');
    post('/shows/' + parts[0] + '/watched', { season: +parts[1], watched: parts[2] === '1' })
      .then(render, function (e) { toast(e.message); });
  },
  letters: openLetters,
  letter: function (arg) { closeModal(true); goToCard(+arg); },
  lucky: lucky,
  voice: function () { voiceStart(); },
  searchfor: function (text) {
    if (!cache.searchRun) return;
    cache.searchRun(text);
    var first = view.querySelector('#grid .card');
    if (first && kb) first.focus();
  },

  // --- questo dispositivo
  devanim: function () {
    openPicker('Animazioni', ANIMS.map(function (a) {
      return { value: a[0], label: a[1] + (a[0] === '' ? ' (si riducono da sole se il dispositivo è lento)' : '') };
    }), device.anim || '', function (value) {
      device.anim = value;
      if (value === 'full') device.slow = false;
      saveDevicePrefs(device); applyDevice(); render();
    });
  },
  devposters: function () {
    openPicker('Locandine nelle raccolte', POSTERS.map(function (a) { return { value: a[0], label: a[1] }; }), device.posters || '', function (value) {
      device.posters = value;
      saveDevicePrefs(device); applyDevice(); render();
    });
  },
  devtv: function () {
    device.tv = !TVLOOK;               // sulla smart TV anche «spento» si ricorda
    saveDevicePrefs(device);
    location.replace(location.pathname + '#/settings/device');
    location.reload();
  },
  refreshall: function () {
    confirmBox('Riscaricare locandine e schede di tutto il catalogo?', 'Sì, riscarica tutto', function () { forceRefresh({ all: true }); });
  },

  // --- raccolte
  idea: function (name) {
    var input = document.getElementById('libname');
    input.value = name;
    var go = view.querySelector('[data-act=createlib]');
    if (go) go.focus();
  },
  createlib: function () {
    var input = document.getElementById('libname');
    if (!input || !input.value.trim()) { toast('Scrivi un nome per la raccolta'); if (input) input.focus(); return; }
    post('/libraries', { name: input.value.trim() }).then(function (r) {
      return libsChanged('Raccolta creata: ora scegli le cartelle').then(function () {
        location.replace('#/browse/' + r.id);
      });
    }).catch(function (e) { toast(e.message); });
  },
  renamelib: function () {
    var input = document.getElementById('libname');
    if (!input || !input.value.trim()) { toast('Scrivi un nome'); return; }
    send('PATCH', '/libraries/' + cache.rename, { name: input.value.trim() }).then(function () {
      return loadLibs(true).then(function () { toast('Nome cambiato'); history.back(); });
    }).catch(function (e) { toast(e.message); });
  },
  dellib: function (id) {
    var lib = libById(id);
    confirmBox('Eliminare la raccolta «' + (lib ? lib.name : '') + '»?', 'Sì, elimina (i file restano sul PC)', function () {
      api('/libraries/' + id, { method: 'DELETE' }).then(function () {
        return libsChanged('Raccolta eliminata').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  relocate: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var folder = lib && lib.folders[+parts[1]];
    if (folder) relocateFolder(lib, folder).then(render);
  },
  delfolder: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var folder = lib && lib.folders[+parts[1]];
    if (!folder) return;
    confirmBox('Togliere ' + folder.display + ' dalla raccolta?', 'Sì, toglila (i file restano sul PC)', function () {
      post('/libraries/' + lib.id + '/folders/remove', { path: folder.path }).then(function () {
        return libsChanged('Cartella tolta').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  browse: function (path) {
    var target = '#/browse/' + cache.browse.lib + '?path=' + encodeURIComponent(path);
    location.replace(target);
  },
  usefolder: function () {
    addFolder(cache.browse.path).then(function () { history.back(); }, function (e) { toast(e.message); });
  },
  pastefolder: function () {
    var input = document.getElementById('pastepath');
    if (!input || !input.value.trim()) { toast('Incolla prima il percorso'); return; }
    addFolder(input.value.trim()).then(function () { history.back(); }, function (e) { toast(e.message); });
  },

  matchsearch: matchSearch,
  posterpick: function (arg) {
    toast('Cambio la locandina…');
    post('/poster', { kind: cache.posters.kind, id: +cache.posters.id, path: arg })
      .then(function () { toast('Locandina cambiata'); history.back(); }, function (e) { toast(e.message); });
  },
  matchpick: function (arg) {
    toast('Aggiorno la scheda…');
    post('/match', { kind: cache.match.kind, id: +cache.match.id, tmdb_id: +arg })
      .then(function () { toast('Scheda aggiornata'); history.back(); }, function (e) { toast(e.message); });
  }
};

document.addEventListener('click', function (e) {
  if (e.target === modal) { closeModal(); return; }
  var more = e.target.closest ? e.target.closest('[data-menu]') : null;
  if (more) {
    e.preventDefault();
    var owner = more.closest('.card');
    if (owner) openCardMenu(owner.getAttribute('data-key'));
    return;
  }
  var el = e.target.closest ? e.target.closest('[data-act]') : null;
  if (!el) return;
  if (actions[el.getAttribute('data-act')]) { e.preventDefault(); runAction(el.getAttribute('data-act'), el.getAttribute('data-arg'), el); }
});

// ---------------------------------------------------------------- Navigazione con le frecce

function isVisible(el) {
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function byKey(key) {
  if (!key) return null;
  var all = document.querySelectorAll('[data-key]');
  for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-key') === key) return all[i];
  return null;
}

function focusView() {
  // Nelle Impostazioni dalla barra dell'app si arriva sulla voce aperta dell'elenco
  var sc = settingsCols();
  if (sc) { var it = settingsCurrent(sc.col); if (it) { it.focus(); return; } }
  var el = byKey(focusMemory[currentHash]);
  if (!el || !view.contains(el)) el = view.querySelector('[data-autofocus]') || view.querySelector('.f');
  if (el) el.focus();
}

function focusRail() {
  var el = rail.querySelector('.railitem.on') || rail.querySelector('.railitem');
  if (el) el.focus();
}

// ---- Impostazioni a due colonne (TV e PC): il fuoco sta nell'elenco delle aree o
// nell'area aperta. Dall'elenco OK o destra entra nell'area; dall'area sinistra (al
// bordo) o Indietro torna alla voce aperta; dall'elenco sinistra o Indietro va alla
// barra dell'app. Su e giu' restano nella colonna.
var settingsEnter = false;

function settingsCols() {
  var col = view.querySelector('.settings .scol'), main = view.querySelector('.settings .smain');
  return col && main && isVisible(col) ? { col: col, main: main } : null;
}

function settingsFirst(main) {
  var list = main.querySelectorAll('.f:not(.sup)');
  for (var i = 0; i < list.length; i++) if (isVisible(list[i]) && !list[i].disabled) return list[i];
  return null;
}

function settingsCurrent(col) {
  return col.querySelector('.snav.on') || col.querySelector('.snav');
}

// Entra nell'area di una voce dell'elenco: se e' gia' aperta ci va il fuoco, se no si apre
function settingsOpen(item) {
  var c = settingsCols();
  if (!c) return;
  if (item.classList.contains('on')) {
    var f = settingsFirst(c.main);
    if (f) { f.focus(); scrollToEl(f); }
    return;
  }
  settingsEnter = true;
  location.hash = item.getAttribute('href');
}

// La piu' vicina nella direzione, tra quelle di una colonna
function nearestIn(scope, cur, dir) {
  var a = cur.getBoundingClientRect(), best = null, bestD = Infinity;
  Array.prototype.forEach.call(scope.querySelectorAll('.f'), function (el) {
    if (el === cur || !isVisible(el) || el.disabled || el.classList.contains('sup')) return;
    var b = el.getBoundingClientRect();
    var ok = dir === 'up' ? b.bottom <= a.top + 2 : dir === 'down' ? b.top >= a.bottom - 2
      : dir === 'left' ? b.right <= a.left + 2 && b.bottom > a.top && b.top < a.bottom
      : b.left >= a.right - 2 && b.bottom > a.top && b.top < a.bottom;
    if (!ok) return;
    var dx = (b.left + b.width / 2) - (a.left + a.width / 2), dy = (b.top + b.height / 2) - (a.top + a.height / 2);
    var d = (dir === 'up' || dir === 'down') ? Math.abs(dy) * 1000 + Math.abs(dx) : Math.abs(dx) * 1000 + Math.abs(dy);
    if (d < bestD) { bestD = d; best = el; }
  });
  return best;
}

function settingsMove(cur, dir) {
  var c = settingsCols();
  if (!c || !modal.hidden) return false;
  var inCol = c.col.contains(cur), inMain = c.main.contains(cur);
  if (!inCol && !inMain) return false;
  if (inCol) {
    if (dir === 'right') { settingsOpen(cur); return true; }
    if (dir === 'left') { focusRail(); return true; }
  } else if (dir === 'left') {
    var l = nearestIn(c.main, cur, 'left');
    var back = l || settingsCurrent(c.col);
    if (back) back.focus();
    return true;
  }
  var next = nearestIn(inCol ? c.col : c.main, cur, dir);
  if (next) { next.focus(); scrollToEl(next); }
  return true;
}

// Indietro nelle Impostazioni: dall'area all'elenco, dall'elenco alla barra dell'app
function settingsBack() {
  var c = settingsCols();
  var cur = document.activeElement;
  if (!c || !cur || !modal.hidden) return false;
  if (c.main.contains(cur)) { var it = settingsCurrent(c.col); if (it) { it.focus(); return true; } }
  if (c.col.contains(cur)) { focusRail(); return true; }
  return false;
}

function move(dir) {
  var cur = document.activeElement;
  if (cur && settingsMove(cur, dir)) return;
  var inModal = !modal.hidden;
  if (!cur || !cur.classList || !cur.classList.contains('f') || (inModal && !modal.contains(cur))) {
    if (inModal) { var first = modal.querySelector('.f'); if (first) first.focus(); }
    else focusView();
    return;
  }
  var inRail = rail.contains(cur);
  // La campanella in alto sta fuori dalla pagina ma si raggiunge come un suo elemento
  // (con accanto il pulsante degli amici: si passa dall'uno all'altro con le frecce)
  var tops = Array.prototype.filter.call(document.querySelectorAll('#activity:not([hidden]) .actbtn'),
    function (el) { return el.getBoundingClientRect().width; });
  var bell = tops.length ? tops[tops.length - 1] : null;
  if (cur.closest('#activity') && !bell) { focusView(); return; }
  if (inRail && dir === 'right') { focusView(); return; }
  if (inRail && dir === 'left') return;
  // Ogni zona si naviga per conto suo: finestra di scelta, barra laterale, pagina
  var scope = inModal ? modal : (inRail ? rail : view);
  var a = cur.getBoundingClientRect();
  var horizontal = dir === 'left' || dir === 'right';
  var cands = [];
  // A destra e a sinistra dentro una fila (o una griglia) si guardano solo le sue schede:
  // misurare tutte quelle della pagina a ogni pressione rallentava le TV
  var line = horizontal && scope === view && cur.parentNode && cur.parentNode.classList &&
    (cur.parentNode.classList.contains('row') || cur.parentNode.id === 'grid') ? cur.parentNode : null;
  var list = Array.prototype.slice.call((line || scope).querySelectorAll('.f'));
  if (scope === view && !line) list = list.concat(tops);
  // Su e giu' in una griglia lunga: bastano le locandine vicine (qualche riga sopra e
  // sotto) e quello che sta fuori dalla griglia, come i filtri
  var grid = !horizontal && scope === view && cur.parentNode && cur.parentNode.id === 'grid' ? cur.parentNode : null;
  if (grid && grid.children.length > 120) {
    var at = Array.prototype.indexOf.call(grid.children, cur);
    list = Array.prototype.slice.call(grid.children, Math.max(0, at - 40), at + 41)
      .concat(list.filter(function (el) { return el.parentNode !== grid; }));
  }
  // Home: l'anteprima e le tessere stanno ferme in alto, le file scorrono sotto (quelle gia'
  // passate restano nascoste dietro l'anteprima). Dalle file si sale prima nelle file; dall'alto
  // si va a destra/sinistra solo tra anteprima e tessere, e in giu' solo nelle file in vista.
  var stageEl = scope === view && document.getElementById('stage'), rowsEl = stageEl && document.getElementById('rows');
  if (stageEl && rowsEl) {
    var rowsTop = rowsEl.getBoundingClientRect().top;
    // dalle tessere a sinistra: ai pulsanti dell'anteprima (non al menu)
    if (dir === 'left' && cur.closest('.htiles')) {
      var hb = stageEl.querySelectorAll('.hacts .f');
      if (hb.length) { hb[hb.length - 1].focus(); return; }
    }
    if (stageEl.contains(cur)) {
      var inHero = cur.closest('.htile');
      list = list.filter(function (el) {
        if (inHero && dir === 'up') return inHero.contains(el);
        return horizontal ? stageEl.contains(el) : !rowsEl.contains(el) || el.getBoundingClientRect().bottom > rowsTop + 4;
      });
    } else if (rowsEl.contains(cur) && dir === 'up') {
      var inRows = list.filter(function (el) { return rowsEl.contains(el); });
      if (inRows.some(function (el) { return el !== cur && el.getBoundingClientRect().bottom <= a.top + 4; })) list = inRows;
    }
  }
  for (var i = 0; i < list.length; i++) {
    var el = list[i];
    if (el === cur) continue;
    var b = el.getBoundingClientRect();
    if (!b.width || !b.height) continue;
    var main, cross;
    if (horizontal) {
      if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= Math.min(a.height, b.height) * 0.25) continue;
      main = dir === 'right' ? b.left - a.right : a.left - b.right;
      if (main < -4) continue;
      cross = Math.abs((b.top + b.bottom) / 2 - (a.top + a.bottom) / 2);
    } else {
      main = dir === 'down' ? b.top - a.bottom : a.top - b.bottom;
      if (main < -4) continue;
      var overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      cross = overlap > 0
        ? Math.abs((b.left + b.right) / 2 - (a.left + a.right) / 2) / 1000
        : Math.min(Math.abs(b.left - a.right), Math.abs(a.left - b.right)) + 1;
    }
    cands.push({ el: el, main: Math.max(0, main), cross: cross });
  }
  if (!cands.length) {
    if (dir === 'up' && scope === view && bell && cur !== bell) { bell.focus(); return; }
    if (dir === 'left' && !inRail && !inModal) focusRail();   // dal bordo sinistro si entra nel menu
    return;
  }
  // Prima la riga/colonna piu' vicina, poi l'elemento piu' allineato
  var nearest = Math.min.apply(null, cands.map(function (c) { return c.main; }));
  var tol = horizontal ? 8 : Math.max(24, a.height * 0.4);
  var best = null;
  cands.forEach(function (c) {
    if (c.main > nearest + tol) return;
    if (!best || c.cross < best.cross || (c.cross === best.cross && c.main < best.main)) best = c;
  });
  var target = best.el;
  if (!horizontal) {   // entrando in una fila si torna dove si era rimasti
    var row = target.closest('.row');
    if (row && row !== cur.closest('.row') && row._last && row.contains(row._last) && isVisible(row._last)) target = row._last;
  }
  target.focus();
}

// Scorrimento: morbido dove il dispositivo regge, immediato con le animazioni ridotte
// Freccia tenuta premuta (telecomando): si salta dritti, senza scorrimento morbido.
// Ogni nuova locandina farebbe ripartire l'animazione dall'inizio: sulle TV lente
// le animazioni si accavallano e il catalogo scatta.
var held = false;
// Sulle TV lente le ripetizioni della freccia tenuta si accodano e il fuoco continua a
// correre dopo che si e' lasciato il tasto: si scartano quelle rimaste in attesa troppo a
// lungo o arrivate troppo ravvicinate, cosi' il fuoco si ferma quando ci si ferma.
var lastMove = 0;
function keyLate(e) {   // da quanto aspetta il tasto (timeStamp: dall'avvio, o in ms dal 1970 sui browser vecchi)
  var t = e.timeStamp;
  if (!t) return 0;
  var now = t > 1e12 ? Date.now() : (window.performance && performance.now ? performance.now() : 0);
  return now ? now - t : 0;
}

function scrollBox(box, pos) {
  pos.behavior = held ? 'auto' : smooth;
  try { box.scrollTo(pos); }
  catch (e) {   // browser vecchi: niente opzioni
    if (pos.left !== undefined) box.scrollLeft = pos.left;
    if (pos.top !== undefined) { if (box === window) window.scrollTo(0, pos.top); else box.scrollTop = pos.top; }
  }
  if (pos.behavior === 'smooth') probeFrames();
}

function scrollToEl(el) {
  if (el.closest('#activity')) return;
  // Impostazioni a due colonne: scorre solo la colonna dell'elemento (elenco o area)
  var pane = document.body.classList.contains('spane') && el.closest('.settings .scol, .settings .smain');
  if (pane && pane.scrollHeight > pane.clientHeight) { paneScroll(pane, el); return; }
  if (rail.contains(el) || modal.contains(el)) {
    if (modal.contains(el)) el.scrollIntoView({ behavior: smooth, block: 'center' });
    return;
  }
  var row = el.closest('.row');
  if (row) {   // la scheda selezionata resta sempre allineata a sinistra, la fila scorre sotto
    scrollBox(row, { left: Math.max(0, el.offsetLeft - parseFloat(getComputedStyle(row).paddingLeft)) });
  }
  var rows = el.closest('.rows');
  if (rows) {  // Home: la fila selezionata resta alla stessa altezza, sotto l'anteprima
    var sec = el.closest('.section');
    if (sec) scrollBox(rows, { top: Math.max(0, sec.offsetTop) });
    return;
  }
  if (el.closest('.toolbar') || el.closest('.filters')) { scrollBox(window, { top: 0 }); return; }
  // Scheda: si resta in cima finche' l'elemento ci sta; i dettagli piu' in basso si vanno a prendere
  if (el.closest('.hero') && el.getBoundingClientRect().bottom + window.pageYOffset <= window.innerHeight - 8) { scrollBox(window, { top: 0 }); return; }
  var grid = el.parentNode;   // prima riga di una griglia: si rivedono titolo e filtri
  if (grid && grid.id === 'grid' && grid.firstElementChild && el.offsetTop === grid.firstElementChild.offsetTop &&
      grid.getBoundingClientRect().top + window.pageYOffset < window.innerHeight * 0.5) { scrollBox(window, { top: 0 }); return; }
  el.scrollIntoView({ behavior: held ? 'auto' : smooth, block: 'center', inline: 'nearest' });
}

// Porta in vista un elemento nella sua colonna delle Impostazioni con un po' di margine;
// finche' ci sta dall'inizio la colonna resta in cima (si vedono titolo e spiegazione)
function paneScroll(pane, el) {
  var pr = pane.getBoundingClientRect(), r = el.getBoundingClientRect();
  var m = Math.min(pr.height * 0.18, 90), top = pane.scrollTop;
  if (r.bottom - pr.top + top <= pr.height - 8) top = 0;
  else if (r.top < pr.top + m) top += r.top - pr.top - m;
  else if (r.bottom > pr.bottom - m) top += r.bottom - pr.bottom + m;
  else return;
  scrollBox(pane, { top: Math.max(0, top) });
}

// Misura quanto e' fluido lo scorrimento. Se il dispositivo perde troppi fotogrammi,
// le animazioni si riducono da sole (e la scelta resta, finche' non la si cambia).
var probe = { busy: false, runs: 0, slow: 0 };
function probeFrames() {
  if (probe.busy || device.anim || device.slow || probe.runs >= 12 || !window.requestAnimationFrame) return;
  probe.busy = true;
  var last = 0, n = 0, late = 0;
  function tick(t) {
    if (last && t - last > 40) late++;
    last = t;
    if (++n < 14) { requestAnimationFrame(tick); return; }
    probe.busy = false;
    probe.runs++;
    if (late >= 5) probe.slow++;
    if (probe.runs >= 6 && probe.slow >= probe.runs * 0.6) {
      device.slow = true;
      saveDevicePrefs(device);
      applyDevice();
    }
  }
  requestAnimationFrame(tick);
}

document.addEventListener('focusin', function (e) {
  var el = e.target;
  if (!el.classList || !el.classList.contains('f')) return;
  var key = el.getAttribute('data-key');
  if (view.contains(el)) {
    if (modal.hidden && currentHash && key) focusMemory[currentHash] = key;
    var row = el.closest('.row');
    if (row) row._last = el;
    if (key) setStage(key);
    // Verso il fondo di una griglia lunga: si preparano le locandine successive
    if (chunk && chunk.shown < chunk.list.length && el.parentNode && el.parentNode.id === 'grid') {
      var kids = el.parentNode.children, at = Array.prototype.indexOf.call(kids, el);
      if (at >= kids.length - 16) growGrid();
    }
  }
  if (kb) scrollToEl(el);
});

view.addEventListener('mouseover', function (e) {
  if (!stageMap || !e.target.closest) return;
  var card = e.target.closest('.card');
  if (card) setStage(card.getAttribute('data-key'));
});

document.addEventListener('contextmenu', function (e) {
  var card = e.target.closest ? e.target.closest('.card') : null;
  if (card && cardData[card.getAttribute('data-key')]) {
    e.preventDefault();
    openCardMenu(card.getAttribute('data-key'));
  }
});

var KEYCODES = { 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 13: 'Enter', 27: 'Escape', 8: 'Backspace', 32: ' ',
  // telecomando Samsung (Tizen): Indietro e i tasti dei video
  10009: 'Escape', 10252: 'MediaPlayPause', 415: 'MediaPlay', 19: 'MediaPause', 413: 'MediaStop', 417: 'MediaFastForward', 412: 'MediaRewind' };

// I tasti che l'app Samsung ha ricevuto lei (la cornice) arrivano qui come messaggio
if (TV_WRAP) {
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent || !e.data || typeof e.data.bpKey !== 'string') return;
    var el = document.activeElement || document.body;
    var ev;
    try { ev = new KeyboardEvent('keydown', { key: e.data.bpKey, bubbles: true, cancelable: true }); } catch (err) { return; }
    el.dispatchEvent(ev);
  });
}

document.addEventListener('keydown', function (e) {
  var key = e.key;
  // Indietro sul telecomando Samsung: per il browser e' «XF86Back» o niente
  if (e.keyCode === 10009) key = 'Escape';
  if (!key || key === 'Unidentified') key = KEYCODES[e.keyCode] || '';
  var t = e.target;
  var typing = t.tagName === 'INPUT' && t.type !== 'range';
  setKb(true);

  if (player && modal.hidden) {   // con il menu Opzioni aperto i tasti servono al menu
    if (key === 'Enter' && t.tagName === 'BUTTON') return;
    if (player.key(key)) e.preventDefault();
    return;
  }

  var dir = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[key];
  if (dir) {
    // (col cursore in fondo, freccia destra porta al microfono accanto a Cerca)
    if (typing && (dir === 'left' || dir === 'right') && t.value &&
        !(dir === 'right' && t.selectionStart === t.value.length && t.nextElementSibling && t.nextElementSibling.id === 'micbtn')) return;
    e.preventDefault();   // anche per le ripetizioni scartate: niente scorrimento del browser
    var now = Date.now();
    // (quelle in ritardo si scartano solo se il fuoco si e' mosso da poco: anche sulla TV
    // piu' lenta, a tasto tenuto, il fuoco avanza almeno ogni 150 ms)
    if (e.repeat && TVLOOK && (now - lastMove < 40 || (keyLate(e) > 40 && now - lastMove < 150))) return;
    lastMove = now;
    held = !!e.repeat;
    move(dir);
    return;
  }
  if (key === 'Enter') {
    // OK ancora tenuto dopo l'apertura del menu: i tasti ripetuti non devono scegliere niente
    if (press) { e.preventDefault(); return; }
    if (typing) {
      // Invio in un campo: come il pulsante con la stessa azione (anche il suo data-arg)
      var en = t.getAttribute('data-enter');
      if (en) {
        var eb = document.querySelector('[data-act="' + en + '"][data-arg]');
        runAction(en, eb ? eb.getAttribute('data-arg') : null, null);
      }
      return;
    }
    var a = document.activeElement;
    // OK su una voce dell'elenco delle Impostazioni: si entra nell'area (fuoco a destra)
    if (a && a.classList && a.classList.contains('snav') && modal.hidden && settingsCols()) {
      e.preventDefault();
      if (!e.repeat) settingsOpen(a);
      return;
    }
    if (a && a.classList && a.classList.contains('f')) {
      e.preventDefault();
      if (modal.hidden && a.classList.contains('card') && cardData[a.getAttribute('data-key')]) {
        // Sulle schede: OK breve apre, OK tenuto premuto mostra le azioni
        if (!e.repeat && !press) {
          var p = { el: a, done: false };
          p.timer = setTimeout(function () { p.done = true; openCardMenu(a.getAttribute('data-key')); }, 550);
          press = p;
        }
        return;
      }
      if (!e.repeat) a.click();
    }
    return;
  }
  if (key === 'ContextMenu' && !typing) {
    var c = document.activeElement;
    if (c && c.classList && c.classList.contains('card')) { e.preventDefault(); openCardMenu(c.getAttribute('data-key')); }
    return;
  }
  if (key === 'Escape' || (key === 'Backspace' && !typing)) {
    e.preventDefault();
    if (closeModal()) return;
    if (settingsBack()) return;
    if (rail.contains(document.activeElement) || (document.activeElement && document.activeElement.closest && document.activeElement.closest('#activity'))) { focusView(); return; }
    // Nell'app Samsung, dalla Home o dall'accesso (scelta del server compresa) l'app si chiude
    if ((TV_WRAP || TIZEN_APP) && (currentHash === '#/home' || currentHash === '#/login')) {
      if (TIZEN_APP) appExit(); else window.parent.postMessage({ bp: 'exit' }, '*');
    }
    else if (currentHash !== '#/home') history.back();
  }
});

// Nell'app: i tasti che arrivano a schermo dopo piu' di 300 ms finiscono nel registro di
// Android (adb logcat -s BunkerPlex) con dove si perde il tempo: prima di arrivare alla
// pagina (attesa), nel codice, o nel disegno. Anche i blocchi lunghi della pagina.
if (APP && window.performance && performance.now) {
  document.addEventListener('keydown', function (e) {
    var t0 = performance.now(), late = keyLate(e), key = e.key || e.keyCode, page = currentHash;
    setTimeout(function () {
      var js = performance.now() - t0;
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        var tot = late + performance.now() - t0;
        if (tot > 300) console.warn('[lag] tasto ' + key + (e.repeat ? ' (tenuto)' : '') + ': attesa ' + Math.round(late) +
          ' ms, codice ' + Math.round(js) + ' ms, a schermo ' + Math.round(tot) + ' ms ' + page);
      }); });
    }, 0);
  }, true);
  try {
    new PerformanceObserver(function (l) {
      l.getEntries().forEach(function (x) { if (x.duration > 200) console.warn('[lag] pagina bloccata ' + Math.round(x.duration) + ' ms ' + currentHash); });
    }).observe({ entryTypes: ['longtask'] });
  } catch (e) {}
}

document.addEventListener('keyup', function (e) {
  var key = e.key;
  if (!key || key === 'Unidentified') key = KEYCODES[e.keyCode] || '';
  if (held) {   // freccia rilasciata: l'ultima locandina si porta al suo posto con calma
    held = false;
    var a = document.activeElement;
    if (kb && a && a.classList && a.classList.contains('f') && view.contains(a)) scrollToEl(a);
  }
  if (key !== 'Enter' || !press) return;
  var p = press;
  press = null;
  clearTimeout(p.timer);
  if (!p.done && document.activeElement === p.el) p.el.click();
  // Il rilascio di OK dopo una pressione lunga non deve attivare la voce del menu appena aperto
  if (p.done) { okRelease = true; setTimeout(function () { okRelease = false; }, 300); }
});
document.addEventListener('click', function (e) {
  if (okRelease && e.isTrusted) { e.preventDefault(); e.stopPropagation(); }
}, true);

document.addEventListener('mousedown', function () { setKb(false); });
document.addEventListener('touchstart', function () { setKb(false); }, { passive: true });
// Scorrimento: il lavoro si fa una volta per fotogramma, non a ogni evento. Mentre la
// pagina scorre (rotella, dito) le locandine non reagiscono al passaggio del mouse:
// ingrandimenti e ombre ridisegnati a ogni riga che passa sotto il puntatore sono la
// prima causa degli scatti nello scorrimento veloce.
var scrollTick = false, scrollIdle = 0;
window.addEventListener('scroll', function () {
  if (!kb && !scrollIdle) document.body.classList.add('scrolling');
  clearTimeout(scrollIdle);
  scrollIdle = setTimeout(function () { scrollIdle = 0; document.body.classList.remove('scrolling'); }, 140);
  if (scrollTick) return;
  scrollTick = true;
  requestAnimationFrame(function () {
    scrollTick = false;
    if (currentHash) scrollMemory[currentHash] = window.pageYOffset;
    if (chunk && chunk.shown < chunk.list.length &&
        window.pageYOffset + window.innerHeight * 2.5 > document.documentElement.scrollHeight) growGrid();
  });
}, { passive: true });

// Orologio in alto a destra (solo con l'aspetto da TV)
var clockEl = document.getElementById('clock');
function tickClock() {
  var d = new Date(), m = d.getMinutes();
  clockEl.textContent = d.getHours() + ':' + (m < 10 ? '0' : '') + m;
}
if (TVLOOK && clockEl) { tickClock(); setInterval(tickClock, 20000); }

// ---------------------------------------------------------------- Pagine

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

var statsActions = {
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
};

// ---- Amici (15/12/2026): tutti gli account sono amici di tutti. «Attività» = cosa
// stanno guardando adesso e cosa hanno finito di vedere (con i «mi piace»), «Persone» =
// tutti gli account col loro livello; ogni nome porta al profilo (#/utente/<id>) con
// livello, titoli, visti di recente, film e serie viste. Tutto dal servizio account.
// Si entra in Utenti sempre su Persone; Attività solo se la si sceglie (resta scelta
// finché si va e si torna da un profilo)
var SOCIAL = { tab: 'people', open: {} };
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
  var likeTxt = e.likes ? e.likes + (e.likers && e.likers.length ? ' · ' + esc(e.likers.join(', ')) + (e.likes > e.likers.length ? ' e altri' : '') : '') : '';
  var like = who.me ? (e.likes ? '<span class="solikes">♥ ' + likeTxt + '</span>' : '')
    : '<button class="solike f' + (e.liked ? ' on' : '') + '" aria-pressed="' + (e.liked ? 'true' : 'false') + '" data-act="soclike" data-arg="' + esc(e.id) + '" data-key="sol-' + esc(e.id) + '">' +
      (e.liked ? '♥' : '♡') + ' ' + (e.likes ? likeTxt : 'Mi piace') + '</button>';
  return '<div class="soev" data-ev="' + esc(e.id) + '">' + socialArt(e, 'soe' + i) + '<div class="sotxt">' +
    (solo ? '' : '<a class="sowho f" href="#/utente/' + who.id + '" data-key="sow-' + i + '">' + face(who.username, '', who.avatar) + '<b>' + esc(who.username) + (who.me ? ' (tu)' : '') + '</b></a>') +
    '<p>' + what + '<b>' + esc(e.title || '') + '</b>' + (e.year ? ' <small>(' + e.year + ')</small>' : '') + '</p>' +
    '<small>' + [socialEps(e), socialWhen(e.day, e.hour)].filter(Boolean).join(' · ') + '</small>' +
    '<div class="soacts">' + like + '</div></div></div>';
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
    ? '<p class="sohint">Hai nascosto cosa guardi: gli altri non vedono le tue visioni. <a class="f" href="#/settings/friends" data-key="soc-priv">Cambia</a></p>' : '';
  return '<div class="page wstats social">' + head + priv + body + '</div>';
}

async function profilePage(id, evRaw) {
  if (!socialOn()) return '<div class="page"><div class="empty"><p>I profili si vedono con il tuo account BunkerPlex.</p></div></div>';
  // Da un avviso (commento, mi piace): quella visione, aperta sui commenti
  var ev = '';
  try { ev = evRaw ? decodeURIComponent(evRaw) : ''; } catch (e) { ev = ''; }
  if (ev) SOCIAL.open[ev] = true;
  var html = await profileHtml(id);
  return { html: html, mount: function () {
    if (!ev) return;
    var el = [].filter.call(view.querySelectorAll('.soev[data-ev]'), function (x) { return x.getAttribute('data-ev') === ev; })[0];
    if (!el) return;
    el.classList.add('sofocus');
    el.scrollIntoView({ block: 'center' });
    var f = el.querySelector('input.field') || el.querySelector('.f');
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
    [c.shows, c.shows === 1 ? 'serie' : 'serie diverse'], [c.likes, c.likes === 1 ? 'mi piace ricevuto' : 'mi piace ricevuti']].map(function (x) {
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

var socialActions = {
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
  soclike: function (arg, el) {
    var on = !(el && el.classList.contains('on'));
    cloud(on ? 'POST' : 'DELETE', '/social/likes/' + encodeURIComponent(arg), {}).then(function () { render(); }, function (e) { toast(e.message); });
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
};

var routes = [
  [/^#\/stats$/, statsPage],
  [/^#\/stats\/(\d+)$/, statsPage],
  [/^#\/utenti$/, socialPage],
  [/^#\/amici$/, function () { location.replace('#/utenti'); return ''; }],
  [/^#\/utente\/(\d+)(?:\?ev=([^&]*))?$/, profilePage],
  [/^#\/home$/, home],
  [/^#\/lib\/(\d+)(?:\?.*)?$/, libraryPage],
  [/^#\/show\/(\d+)(?:\?.*)?$/, show],
  [/^#\/item\/(\d+)$/, item],
  [/^#\/play\/(\d+)$/, playRoute],
  [/^#\/cast$/, castRemotePage],
  [/^#\/search$/, search],
  [/^#\/stasera$/, quizPage],
  [/^#\/sagas$/, sagasPage],
  [/^#\/mylist$/, myListPage],
  [/^#\/richieste$/, reqPage],
  [/^#\/lista\/(watch|\d+)$/, listPage],
  [/^#\/saga\/(\d+)$/, sagaPage],
  [/^#\/settings$/, settings],
  [/^#\/newlib$/, newLibPage],
  [/^#\/scegli$/, suggestPage],
  [/^#\/rename\/(\d+)$/, renamePage],
  [/^#\/browse\/(\d+)(?:\?.*)?$/, browsePage],
  [/^#\/match\/(movie|show)\/(\d+)$/, matchPage],
  [/^#\/posters\/(movie|show)\/(\d+)$/, postersPage],
  [/^#\/settings\/admin\/u\/(\d+)$/, adminUserPage],
  [/^#\/settings\/(\w+)$/, settingsArea],
  [/^#\/accounts$/, function () { location.replace('#/settings/people'); return ''; }],
  [/^#\/pair\/([A-Za-z0-9]+)$/, phonePairPage],
  [/^#\/news$/, newsPage],
  [/^#\/notifiche$/, allNoticesPage],
  [/^#\/doppioni$/, duplicatesPage],
  [/^#\/google(\/link)?$/, function (l) {
    if (!auth.google || TVLOGIN) { location.replace('#/settings/account'); return ''; }
    if (l && auth.user.linked) return googlePage(true);
    if (auth.user.linked && auth.user.online) { location.replace('#/settings/account'); return ''; }
    return googlePage(false);
  }],
  [/^#\/reset$/, function () {
    if (!auth.reset) { location.replace('#/settings/account'); return ''; }
    return resetPage();
  }],
  [/^#\/tvlogin$/, function () {
    if (!auth.cloud || auth.user.linked) { location.replace('#/settings/account'); return ''; }
    return tvLoginPage();
  }],
  // «Cambia profilo» e «Gestisci profili»: li mostra gate(); se no si torna alla Home
  [/^#\/(chi|profili)$/, function () { location.replace('#/home'); return ''; }],
  // Accesso e scelta del server: le mostra gate(); qui si arriva solo gia' fatto
  [/^#\/(login|server)$/, function () { location.replace('#/home'); return ''; }],
  // Sicurezza dell'accesso: la mostra gate() nella PWA centrale; altrove alla Home
  [/^#\/sicurezza$/, function () { location.replace('#/home'); return ''; }],
  // Impostazioni dell'app: le mostra gate() nella PWA centrale dell'app; altrove alla Home
  [/^#\/app$/, function () { location.replace('#/home'); return ''; }],
  // I link delle email: li legge gate() (vedi cMailLink); qui si arriva solo gia' fatto
  [/^#\/(attiva|reset|entra)\?/, function () { location.replace('#/home'); return ''; }],
  [/^#\/tv$/, tvCodePage],
  // Il QR della TV (nella PWA centrale lo legge gate(); qui il codice e' di un altro tipo)
  [/^#\/tv\/[A-Za-z0-9-]+$/, function () { location.replace('#/tv'); return ''; }],
  [/^#\/password$/, function () {
    return settingsShell('account', 'Cambia password', 'Gli altri PC dove sei entrato ti chiederanno la password nuova.',
      '<div class="panel">' +
      '<label class="flabel" for="pold">Password attuale</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="pold" data-key="pold" data-autofocus type="password" autocomplete="current-password">' +
      '<label class="flabel" for="pnew">Password nuova (almeno 8 caratteri)</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="pnew" data-key="pnew" type="password" autocomplete="new-password">' +
      '<label class="flabel" for="pnew2">Ripeti la password nuova</label>' +
      '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="changepw">' +
      '<div class="actions"><button class="btn primary f" data-act="changepw" data-arg="" data-key="changepw">Salva</button>' +
      '<button class="btn f" data-act="goback" data-key="cancel">Annulla</button></div></div>');
  }]
];

// Prima di ogni pagina: chi guarda? (scelta dell'account, password provvisoria da cambiare,
// impostazioni diverse da confrontare). Mai una pagina che chieda Internet per andare avanti.
async function gate() {
  // Android dall'indirizzo pubblico, nel browser: al posto di BunkerPlex l'app da installare
  if (getAppOnly()) { lockScreen(true); return getAppPage(); }
  if (CENTRAL) {
    var cg = await cGate();
    if (cg) return cg;
  }
  if (!auth) await loadAuth();
  markOffline();
  markMe();
  setTimeout(renderActivity, 0);
  if (!auth.user) {
    // Un solo account che si apre senza password: si entra da soli (non dopo «Esci»)
    var noAuto = false;
    try { noAuto = sessionStorage.getItem('fpNoAuto') === '1'; } catch (e) { /* niente */ }
    var only = auth.profiles && auth.profiles.length === 1 ? auth.profiles[0] : null;
    // Senza Internet, dalla rete di casa: si entra senza password (vedi /api/auth/home)
    if (!noAuto && auth.home && !gate.homeTried) {
      gate.homeTried = true;
      try {
        await post('/auth/home', { device: devName() });
        await loadAuth();
        if (auth.user) { toast('Senza Internet: entrato da casa come ' + auth.user.name); await afterLogin([]); }
      } catch (e) { /* si entra come sempre */ }
    }
    if (!noAuto && !auth.user && only && only.quick && !gate.tried) {
      gate.tried = true;
      try {
        await post('/auth/profile', { id: only.id, device: devName() });
        await loadAuth();
        if (auth.user) await afterLogin([]);
      } catch (e) { /* si mostra «Chi guarda?» */ }
    }
    if (!auth.user) {
      lockScreen(true);
      if (cache.ask) return askPage();
      if (location.hash === '#/google' && auth.google && !TVLOGIN) return googlePage(false);
      if (location.hash === '#/reset' && auth.reset) return resetPage();
      if (!auth.cloud || auth.setup) return profilesPage();
      // La TV entra sempre dal telefono (QR e codice): mai password o Google col telecomando
      if (TVLOGIN) return tvLoginPage();
      return location.hash === '#/tvlogin' ? tvLoginPage() : loginPage();
    }
  }
  cache.ask = null;
  if (!CENTRAL && claimOpen() && claimCanLink() && !cache.claimAuto) claimAuto();
  if (auth.user.must_change && (needsName() || !pwLater())) { lockScreen(true); return passwordPage(true); }
  if (conflicts) { lockScreen(true); return conflictsPage(); }
  // La pagina del server aperta nel browser: solo chi e' il padrone, versione e (per lui)
  // aggiornamento e «Cedi il server». Si guarda e si configura dall'app (PWA dell'account).
  if (serverPageOnly() && location.hash === '#/installa-tv' && serverOwnerHere()) { lockScreen(true); return serverTvPage(); }
  if (serverPageOnly() && location.hash !== '#/scegli') { lockScreen(true); return serverHomePage(); }
  // Quale server: a ogni apertura (e da «Cambia server»)
  if (needServer() || (location.hash === '#/server' && auth.cloud)) { lockScreen(true); return serversPage(); }
  // «Gestisci profili» e «Chi guarda?» dei profili dell'account: dopo il login, mai al posto
  // della password (nella PWA centrale li mostra cGate, con i profili del servizio)
  var cp = CENTRAL && C.profiles;
  if (!cp && location.hash === '#/profili' && canManageProfiles()) { lockScreen(true); return profilesManagePage(); }
  if (!cp && (needWatcher() || (location.hash === '#/chi' && profList().length))) { lockScreen(true); return whoPage(); }
  // Profilo bambini: niente impostazioni e niente pagine che cambiano le raccolte (il server dice comunque no)
  if (kidsNow() && /^#\/(settings|newlib|rename|browse|match|posters|password|tv$|doppioni|accounts|profili)/.test(location.hash)) {
    location.replace('#/home');
    return '<div class="page"></div>';
  }
  lockScreen(false);
  return null;
}

// ---------------------------------------------------------------- Profili dell'account
// Come Netflix: un account ha fino a 6 profili (il principale, id 0, e fino a 5 aggiunti),
// ognuno con visti, ripresa e liste suoi, avatar, colore, PIN facoltativo e
// «bambini» (solo le raccolte per bambini, niente impostazioni). Con l'account i profili
// stanno nel servizio account e sono gli stessi su ogni server, TV e telefono (stessi id).
// Si sceglie in «Chi guarda?», sempre dopo essere entrati con l'account: nella PWA
// centrale con i profili del servizio (POST /profiles/:id/open da' un biglietto che si
// passa ai server, vedi cWhoOpen), servita dal server con /api/profiles.
// Ogni dispositivo ricorda il suo finche' non si cambia o si esce.
var MAX_PROFILES = 6;
var PROFILE_AVATARS = { cat: '🐱', fox: '🦊', panda: '🐼', frog: '🐸', lion: '🦁', penguin: '🐧', octopus: '🐙',
  unicorn: '🦄', rocket: '🚀', ball: '⚽', game: '🎮', film: '🎬' };
var PROFILE_COLORS = ['#e50914', '#f5a623', '#2ecc71', '#1abc9c', '#3498db', '#9b59b6', '#e84393', '#7f8c8d'];
var LOCK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
var PEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';

// Il volto di un profilo: l'avatar (emoji) o l'iniziale, sul suo colore o sulla tinta del nome
function pface(p, cls) {
  var emo = PROFILE_AVATARS[p.avatar] || '';
  var col = PROFILE_COLORS.indexOf(p.color) >= 0 ? p.color : '';
  return '<i class="uface' + (cls ? ' ' + cls : '') + (emo ? ' emo' : '') + (col ? ' pc' : '') + '" style="--h:' + hue(p.name) +
    (col ? ';--pc:' + col : '') + '" aria-hidden="true">' + (emo || esc(personInitial(p.name))) + '</i>';
}

// I profili: nella PWA centrale quelli del servizio (se raggiungibile), se no quelli del server
function profList() {
  if (CENTRAL && C.profiles) return C.profiles;
  var u = auth && auth.user;
  return (u && u.watchers) || [];
}

// Il profilo scelto (id; null = ancora da scegliere)
function profCur() {
  if (CENTRAL && C.profiles) return C.pid;
  var u = auth && auth.user;
  return u ? u.watcher : null;
}

function profById(id) {
  if (id === null || id === undefined) return null;
  return profList().filter(function (p) { return String(p.id) === String(id); })[0] || null;
}

function curProfile() { return profById(profCur()); }

// Sta guardando un profilo bambini?
function kidsNow() {
  return false;           // niente profili bambini (Francesco 09/12)
}

function hasWatchers() { return profList().length > 1; }

// Aggiungere, cambiare, togliere profili: mai da un profilo bambini ne' da ospite
function canManageProfiles() {
  if (kidsNow()) return false;
  if (CENTRAL && C.profiles) return true;
  var u = auth && auth.user;
  return !!(u && !u.guest && !u.friend);
}

// Servita dal server: con piu' profili (o uno solo con il PIN) si chiede finche' la
// sessione di questo dispositivo non ha un profilo; poi resta, anche chiudendo l'app
function needWatcher() {
  if (CENTRAL && C.profiles) return false;
  var u = auth && auth.user, list = profList();
  if (!u || !list.length) return false;
  if (list.length === 1 && !list[0].pin) return false;
  return u.watcher === null || u.watcher === undefined;
}

function watcherName() {
  var p = curProfile();
  if (p) return p.name;
  var u = auth && auth.user;
  return u ? u.name : (C.user && C.user.username) || '';
}

function whoPage() {
  var list = profList(), cur = profCur(), ask = cache.pinAsk;
  var askP = ask ? profById(ask.id) : null;
  if (askP) return pinPage(askP, ask.err);
  cache.pinAsk = null;
  var chosen = !!profById(cur);
  var cards = list.map(function (p, n) {
    var me = chosen && String(p.id) === String(cur);
    return '<button class="profile f' + (me ? ' on' : '') + '"' + (me || (!chosen && n === 0) ? ' data-autofocus' : '') +
      ' data-act="watcher" data-arg="' + p.id + '" data-key="watch-' + p.id + '"' +
      ' aria-label="' + esc(p.name + (p.pin ? ', con PIN' : '') + '') + '">' +
      '<i class="pfwrap">' + pface(p, 'big') + (p.pin ? '<i class="plock">' + LOCK_ICON + '</i>' : '') + '</i>' +
      '<span>' + esc(p.name) + '</span></button>';
  }).join('');
  var need = CENTRAL && C.profiles ? cNeedWho() : needWatcher();
  // Nella PWA centrale il server si sceglie dopo il profilo; servita dal server, prima
  var server = CENTRAL ? !need : !!(auth && auth.cloud);
  return authShell('<h1>Chi guarda?</h1><p class="authsub">Ognuno ha i suoi visti, la sua ripresa e la sua lista</p>' +
    '<div class="profiles whopick">' + cards + '</div>' +
    '<div class="authrow">' +
      (canManageProfiles() ? '<a class="authlink f" href="#/profili" data-key="watch-manage">Gestisci profili</a>' : '') +
      (need ? '' : '<a class="authlink f" href="#/home" data-key="watch-back">Indietro</a>') +
      (server ? '<a class="authlink f" href="#/server" data-key="watch-server">Cambia server</a>' : '') +
      '<button class="authlink f" data-act="logout" data-key="watch-logout">Esci</button></div>', 'grid');
}

// Il PIN di un profilo: campo (tastiera del telefono o del PC) e tastierino per il telecomando
function pinPage(p, err) {
  var pad = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'].map(function (k) {
    if (k === 'ok') return '<button class="f pinok" data-act="pinok" data-key="pin-ok">OK</button>';
    if (k === 'del') return '<button class="f" data-act="pinkey" data-arg="del" data-key="pin-del" aria-label="Cancella">⌫</button>';
    return '<button class="f"' + (TVLOOK && k === '1' ? ' data-autofocus' : '') + ' data-act="pinkey" data-arg="' + k + '" data-key="pin-' + k + '">' + k + '</button>';
  }).join('');
  return { html: authShell('<div class="pinhead"><i class="pfwrap">' + pface(p, 'big') + '<i class="plock">' + LOCK_ICON + '</i></i></div>' +
    '<h1>' + esc(p.name) + '</h1>' +
    '<p class="authsub">' + (err ? '<span class="nodot">' + esc(err) + '</span>' : 'Scrivi il PIN del profilo') + '</p>' +
    '<input class="field f num pinfield" id="pin" data-key="pin"' + (TVLOOK ? '' : ' data-autofocus') +
      ' type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" data-enter="pinok" aria-label="PIN di 4 cifre">' +
    '<div class="pinpad">' + pad + '</div>' +
    '<button class="authlink f" data-act="pincancel" data-key="pin-cancel">Annulla</button>'),
    mount: function () {
      var input = document.getElementById('pin');
      if (!input) return;
      input.value = '';
      // Alla quarta cifra si prova da solo
      input.addEventListener('input', function () {
        var v = input.value.replace(/\D/g, '').slice(0, 4);
        if (v !== input.value) input.value = v;
        if (v.length === 4) actions.pinok();
      });
    } };
}

// Sceglie il profilo (con il PIN, se ne ha uno). Errori: 412 serve il PIN, 401 sbagliato,
// 429 troppi tentativi (5 minuti)
function whoChoose(id, pin) {
  var p = profById(id);
  if (!p) return;
  if (p.pin && !pin) { cache.pinAsk = { id: p.id, err: '' }; render(); return; }
  if (whoChoose.busy) return;
  whoChoose.busy = true;
  var cloudSide = CENTRAL && C.profiles;
  var go = cloudSide ? cWhoOpen(p.id, pin)
    : post('/profiles/select', pin ? { id: p.id, pin: pin } : { id: p.id }).then(watcherChanged);
  go.then(function () {
    whoChoose.busy = false;
    cache.pinAsk = null;
    toast('Ciao ' + p.name);
    if (location.hash === '#/home') render(); else location.replace('#/home');
  }, function (e) {
    whoChoose.busy = false;
    if (e.status === 412 || e.status === 401 || e.status === 429) {
      var err = e.status === 412 ? '' : e.status === 429 ? 'Troppi PIN sbagliati: riprova tra qualche minuto' : (e.message || 'PIN sbagliato');
      cache.pinAsk = { id: p.id, err: err };
      if (err) toast(err);
      render().then(function () {
        var i = document.getElementById('pin');
        if (i) { i.value = ''; if (!TVLOOK) i.focus(); }
      });
      return;
    }
    toast(e.message);
    if (!cloudSide) loadAuth().then(render);
  });
}

// «Gestisci profili»: i volti con la matita; uno si apre per cambiarlo
function profilesManagePage() {
  if (cache.pEdit) return profileEditPage(cache.pEdit);
  var list = profList();
  var cards = list.map(function (p, n) {
    return '<button class="profile f"' + (n === 0 ? ' data-autofocus' : '') + ' data-act="pedit" data-arg="' + p.id + '" data-key="pman-' + p.id + '"' +
      ' aria-label="Modifica ' + esc(p.name) + '">' +
      '<i class="pfwrap">' + pface(p, 'big') + '<i class="ppen">' + PEN_ICON + '</i>' + (p.pin ? '<i class="plock">' + LOCK_ICON + '</i>' : '') + '</i>' +
      '<span>' + esc(p.name) + '</span>' + (p.main ? '<em class="pmain">Principale</em>' : '') + '</button>';
  }).join('');
  if (list.length < MAX_PROFILES) {
    cards += '<button class="profile addp f" data-act="pnew" data-key="pman-new"><i class="pfwrap"><i class="uface big">' + PLUS_ICON + '</i></i>' +
      '<span>Aggiungi profilo</span></button>';
  }
  var linked = (CENTRAL && C.profiles) || (auth && auth.user && auth.user.linked);
  return authShell('<h1>Gestisci profili</h1><p class="authsub">' +
      (linked ? 'I profili sono del tuo account: valgono su ogni server, TV e telefono.' : 'Senza account i profili restano su questo PC.') +
      ' Al massimo ' + MAX_PROFILES + '.</p>' +
    '<div class="profiles whopick">' + cards + '</div>' +
    '<div class="authrow"><a class="authlink f" href="' + (hasWatchers() ? '#/chi' : '#/home') + '" data-key="pman-done">Fatto</a></div>', 'grid');
}

// Un profilo da creare (id null) o da cambiare: nome, avatar, colore, bambini, PIN
function profileEditPage(ed) {
  // Il PIN si controlla nel servizio account: senza account non c'e'
  var linked = (CENTRAL && C.profiles) || (auth && auth.user && auth.user.linked);
  var avatars = [''].concat(Object.keys(PROFILE_AVATARS)).map(function (k) {
    return '<button class="pav f' + (ed.avatar === k ? ' on' : '') + '" data-act="pavatar" data-arg="' + k + '" data-key="pav-' + (k || 'none') + '"' +
      ' aria-pressed="' + (ed.avatar === k) + '" aria-label="' + (k ? 'Avatar ' + k : 'Iniziale del nome') + '">' +
      (k ? PROFILE_AVATARS[k] : '<b>' + esc(personInitial(ed.name || '?')) + '</b>') + '</button>';
  }).join('');
  var colors = [''].concat(PROFILE_COLORS).map(function (c) {
    return '<button class="pcol f' + (ed.color === c ? ' on' : '') + '" style="--pc:' + (c || 'hsl(' + hue(ed.name || '?') + ' 26% 30%)') + '"' +
      ' data-act="pcolor" data-arg="' + c + '" data-key="pcol-' + (c ? c.slice(1) : 'auto') + '"' +
      ' aria-pressed="' + (ed.color === c) + '" aria-label="' + (c ? 'Colore ' + c : 'Tinta dal nome') + '"></button>';
  }).join('');
  var pin = '';
  if (linked) {
    pin = '<p class="flabel">PIN</p><p class="pnote">' +
        (ed.pinOp === 'del' ? 'Il PIN si toglie quando salvi.' : ed.pin ? 'Per aprire questo profilo serve un PIN di 4 cifre.'
          : 'Nessun PIN: chi usa l\'account apre il profilo con un tocco.') + '</p>' +
      (ed.pinOp === 'set' ? '<div class="pinnew">' +
        '<input class="field f num" id="pfpin" data-key="pfpin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" placeholder="PIN nuovo (4 cifre)" value="' + esc(ed.pin1 || '') + '">' +
        '<input class="field f num" id="pfpin2" data-key="pfpin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" data-enter="psave" placeholder="Ripeti il PIN" value="' + esc(ed.pin2 || '') + '"></div>' : '') +
      '<div class="actions">' +
        '<button class="btn f" data-act="ppin" data-arg="set" data-key="ppin-set">' + (ed.pinOp === 'set' ? 'Non cambiare il PIN' : ed.pin ? 'Cambia PIN' : 'Metti un PIN') + '</button>' +
        (ed.pin ? '<button class="btn f" data-act="ppin" data-arg="del" data-key="ppin-del">' + (ed.pinOp === 'del' ? 'Tieni il PIN' : 'Togli il PIN') + '</button>' : '') +
      '</div>';
  }
  return authShell('<h1>' + (ed.id === null ? 'Nuovo profilo' : 'Modifica profilo') + '</h1>' +
    '<div class="pedit"><div class="pedhead">' + pface({ name: ed.name || '?', avatar: ed.avatar, color: ed.color }, 'big') + '</div>' +
    '<label class="flabel" for="pfname">Nome</label>' +
    '<input class="field f" id="pfname" data-key="pfname"' + (ed.id === null ? ' data-autofocus' : '') + ' maxlength="24" autocomplete="off" data-enter="psave" value="' + esc(ed.name) + '">' +
    '<p class="flabel">Avatar</p><div class="pavatars">' + avatars + '</div>' +
    '<p class="flabel">Colore</p><div class="pcolors">' + colors + '</div>' +
    (ed.main ? '<p class="pnote">Profilo principale: è l\'account, non si toglie.</p>' : '') +
    pin +
    '<div class="actions pactions"><button class="btn primary f" data-act="psave" data-key="psave">Salva</button>' +
      '<button class="btn f" data-act="pcancel" data-key="pcancel">Annulla</button>' +
      (ed.id !== null && !ed.main ? '<button class="btn danger f" data-act="pdel" data-key="pdel">Togli il profilo</button>' : '') + '</div></div>', true);
}

// Quello che si sta scrivendo resta quando la pagina si ridisegna (avatar, colore…)
function pEditKeep() {
  var ed = cache.pEdit;
  if (!ed) return;
  var n = document.getElementById('pfname'), a = document.getElementById('pfpin'), b = document.getElementById('pfpin2');
  if (n) ed.name = n.value;
  if (a) ed.pin1 = a.value;
  if (b) ed.pin2 = b.value;
}

async function profileSave() {
  pEditKeep();
  var ed = cache.pEdit;
  if (!ed) return;
  var name = String(ed.name || '').trim();
  if (!name) { toast('Scrivi il nome del profilo'); return; }
  var body = { name: name, avatar: ed.avatar || '', color: ed.color || '' };
  if (!ed.main) body.kids = false;
  if (ed.pinOp === 'set') {
    if (!/^\d{4}$/.test(ed.pin1 || '')) { toast('Il PIN è di 4 cifre'); return; }
    if (ed.pin1 !== ed.pin2) { toast('I due PIN non sono uguali'); return; }
    body.pin = ed.pin1;
  } else if (ed.pinOp === 'del') {
    body.pin = '';
  }
  try {
    if (CENTRAL && C.profiles) {
      // Direttamente nel servizio; poi il tuo server aperto li rilegge
      var r = ed.id === null ? await cloud('POST', '/profiles', body) : await cloud('PUT', '/profiles/' + ed.id, body);
      C.profiles = r.profiles || C.profiles;
      await cServerProfiles();
    } else {
      if (ed.id === null) await post('/profiles', body); else await send('PUT', '/profiles/' + ed.id, body);
      await watcherChanged();
    }
    cache.pEdit = null;
    toast(ed.id === null ? 'Profilo «' + name + '» aggiunto' : 'Profilo salvato');
    render();
  } catch (e) { toast(e.message); }
}

async function profileDelete(id) {
  try {
    if (CENTRAL && C.profiles) {
      var r = await cloud('DELETE', '/profiles/' + id);
      C.profiles = r.profiles || C.profiles;
      cTicketSet(id, '');
      if (C.pid === id) { C.pid = null; cSave(); }
      await cServerProfiles();
    } else {
      await send('DELETE', '/profiles/' + id);
      await watcherChanged();
    }
    cache.pEdit = null;
    toast('Profilo tolto');
    render();
  } catch (e) { toast(e.message); }
}

// Dopo una modifica fatta nel servizio: il tuo server aperto la rilegge subito
async function cServerProfiles() {
  if (!C.base || C.role !== 'owner' || !auth || !auth.user) return;
  await post('/profiles/refresh').catch(function () {});
  await watcherChanged();
}

// Impostazioni → Account: i profili dell'account e i pulsanti per gestirli
function watchersPanel(u) {
  if (!canManageProfiles()) return '';
  var cur = profCur();
  var faces = profList().map(function (p) {
    return '<span class="pmini">' + pface(p, 'mid') + '<b>' + esc(p.name) + '</b>' +
      (p.pin ? '<i class="plock sm" title="Con il PIN">' + LOCK_ICON + '</i>' : '') +
      (cur !== null && cur !== undefined && String(p.id) === String(cur) ? '<small>in uso qui</small>' : '') + '</span>';
  }).join('');
  var linked = (CENTRAL && C.profiles) || u.linked;
  return '<div class="panel"><h2>Profili</h2>' +
    '<p>Chi usa il tuo account può avere il suo profilo, con visti, ripresa e liste suoi, un PIN e, per i più piccoli, solo le raccolte per bambini. ' +
    (linked ? 'I profili sono dell\'account: valgono su ogni server, TV e telefono.' : 'Senza account restano su questo PC.') + '</p>' +
    '<div class="pminis">' + faces + '</div>' +
    '<div class="actions"><a class="btn primary f" href="#/profili" data-key="pmanage">Gestisci profili</a>' +
      (hasWatchers() ? '<a class="btn f" href="#/chi" data-key="watchswitch">Cambia profilo</a>' : '') + '</div></div>';
}

function watcherChanged(r) {
  dropCached();
  libsLoadedAt = 0;
  return loadAuth().then(function () { markMe(); return r; });
}

// ---------------------------------------------------------------- Collegamento all'account
// Un server entra in un account quando lo si crea: si entra qui con l'account e lo si
// collega con un tocco (GET/POST /api/server/claim). Dopo si puo' solo togliere
// («Togli dall'elenco» nella scelta dei server). Nessun codice da scrivere altrove.
function claimOpen() {
  var c = auth && auth.claim;
  return !!(c && !c.claimed);
}

function claimCanLink() {
  var u = auth && auth.user;
  return !!(u && u.linked && !u.guest && !kidsNow());
}

// Il riquadro: nella pagina di accesso e (panel) in Impostazioni → Account
function claimBox(panel) {
  if (!claimOpen() || kidsNow()) return '';
  var c = auth.claim, body;
  if (claimCanLink()) {
    var st = cache.claimPrev;
    if (!st) {
      body = '<p>Collegalo al tuo account: lo ritrovi tra i tuoi server su ogni dispositivo, anche fuori casa.</p>' +
        '<div class="actions"><button class="btn primary f" data-act="claimprep" data-key="claimprep">Collega al mio account</button></div>';
    } else if (st.taken) {
      body = '<p>Questo server risulta già collegato a un altro account.</p>' +
        '<div class="actions"><button class="btn f" data-act="claimcancel" data-key="claimcancel">Chiudi</button></div>';
    } else {
      body = '<label class="flabel" for="claimname">Nome del server</label>' +
        '<input class="field f" id="claimname" data-key="claimname" maxlength="40" autocomplete="off" data-enter="claimgo" value="' + esc(st.name) + '">' +
        sameMachineHtml(st.same_machine || [], st.replace, 'claimpick') +
        '<div class="actions"><button class="btn primary f" data-act="claimgo" data-key="claimgo">' + (st.replace ? 'Sostituisci e collega' : 'Collega') + '</button>' +
        '<button class="btn f" data-act="claimcancel" data-key="claimcancel">Annulla</button></div>';
    }
  } else {
    // Non si e' ancora entrati con l'account (o con uno che non puo' collegarlo)
    if (auth.user) return '';
    body = '<p>Entra qui sopra con il tuo account BunkerPlex: il server si collega da solo e lo ritrovi su ogni dispositivo.</p>' +
      (cache.claimNoQr ? '<div class="actions"><button class="btn f" data-act="claimqr" data-key="claimqr">Usa il QR dal telefono</button></div>' : '');
  }
  return '<div class="' + (panel ? 'panel ' : '') + 'claimbox"><h2>Questo server non è collegato a un account</h2>' + body + '</div>';
}

function claimPanel() { return claimBox(true); }

// I tuoi server sulla stessa macchina: quelli spenti si possono sostituire, quelli accesi restano a parte
function sameMachineHtml(same, sel, act) {
  var off = same.filter(function (s) { return !s.online; });
  var on = same.filter(function (s) { return s.online; });
  var html = '';
  if (off.length) {
    html += '<p class="flabel">Sulla stessa macchina</p><div class="cpicks">' + off.map(function (s) {
      return '<button class="cpick f' + (sel === s.sid ? ' on' : '') + '" data-act="' + act + '" data-arg="' + esc(s.sid) + '" data-key="cl-' + esc(s.sid) + '" aria-pressed="' + (sel === s.sid) + '">' +
        'Sostituisce «' + esc(s.name) + '» (stessa macchina, spento)<small>Prende il suo posto: nome, aspetto e condivisione' +
        (s.seen ? ' · visto ' + esc(ago(s.seen)) : '') + (s.version ? ' · ' + esc(srvVersion(s.version)) : '') + '</small></button>';
    }).join('') +
      '<button class="cpick f' + (!sel ? ' on' : '') + '" data-act="' + act + '" data-arg="" data-key="cl-new" aria-pressed="' + !sel + '">Tienilo come nuovo server' +
      '<small>' + (off.length === 1 ? '«' + esc(off[0].name) + '» resta nell\'elenco, spento' : 'Quelli di prima restano nell\'elenco, spenti') + '</small></button></div>';
  }
  return html + on.map(function (s) {
    return '<p class="claimwarn">Sulla stessa macchina c\'è già «' + esc(s.name) + '» acceso: saranno due server separati.</p>';
  }).join('');
}

// Il nome proposto segue la scelta (quello del server sostituito o quello nuovo), se non l'hai cambiato tu
function claimPickName(same, oldSel, newSel, typed, fresh) {
  function def(sid) {
    var s = same.filter(function (x) { return x.sid === sid; })[0];
    return s ? s.name : (fresh || '');
  }
  return typed && typed !== def(oldSel) ? typed : def(newSel);
}

function claimPrepare() {
  api('/server/claim').then(function (r) {
    if (r.claimed) { auth = null; render(); return; }
    // Proposta: sostituire il primo tuo server spento sulla stessa macchina (prende il suo nome)
    var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
    cache.claimPrev = { same_machine: r.same_machine || [], taken: !!r.taken, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    render();
  }, function (e) { toast(e.message); });
}

function claimConfirm() {
  var st = cache.claimPrev;
  if (!st) return;
  var name = fieldValue('claimname').trim();
  if (!name) { toast('Dai un nome al server'); return; }
  toast('Collego il server…');
  post('/server/claim', st.replace ? { name: name, replace: st.replace } : { name: name }).then(function (c) {
    cache.claimPrev = null;
    toast(c.claimed ? 'Fatto: «' + (c.name || name) + '» è nel tuo account' : 'Collegamento in corso…');
    auth = null;
    render();
  }, function (e) { toast(e.message); });
}

// Entrato qui con l'account su un server non ancora collegato: si collega da solo, con
// il nome proposto (e al posto del tuo server spento sulla stessa macchina, se c'e').
// Se qualcosa non va resta il riquadro con «Collega al mio account» (vedi claimBox).
function claimAuto() {
  cache.claimAuto = true;
  api('/server/claim').then(function (r) {
    if (r.claimed) { auth = null; render(); return; }
    var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
    var st = { same_machine: r.same_machine || [], taken: !!r.taken, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    if (st.taken || !st.name) { cache.claimPrev = st; render(); return; }
    return post('/server/claim', st.replace ? { name: st.name, replace: st.replace } : { name: st.name }).then(function (c) {
      if (!c.claimed) return;
      toast('Fatto: «' + (c.name || st.name) + '» è nel tuo account');
      auth = null;
      if (location.hash === '' || location.hash === '#/' || location.hash === '#/home') location.hash = '#/scegli';
      render();
    });
  }).catch(function () { /* resta il riquadro in Impostazioni → Account */ });
}

// Il segno di questo browser per il QR: chi lo inquadra e conferma fa entrare questo browser
function claimPcSign() {
  if (!cache.claimPc) {
    var a = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(a);
    cache.claimPc = Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  return cache.claimPc;
}

// Server appena installato, non ancora di nessuno: a sinistra il QR da inquadrare col
// telefono (dove sei gia' entrato in BunkerPlex), a destra il codice; sotto si entra
// anche qui con l'account e il server si collega da solo. Intanto si chiede se e' fatto.
async function claimLoginPage() {
  var pc = claimPcSign();
  var r;
  try {
    r = await api('/auth/claim-screen?pc=' + pc);
  } catch (e) {
    cache.claimNoQr = true;            // senza Internet o servizio: solo l'accesso qui
    return loginPage();
  }
  if (r.claimed) { claimDone(r); return '<div class="page"></div>'; }
  var here = location.hash;
  clearInterval(cache.claimTimer);
  cache.claimTimer = setInterval(function () {
    if (location.hash !== here || (auth && auth.user) || !claimOpen()) { clearInterval(cache.claimTimer); return; }
    api('/auth/claim-screen?pc=' + pc).then(function (x) {
      if (!x.claimed) {
        if (x.code !== r.code) { clearInterval(cache.claimTimer); render(); }    // codice nuovo
        return;
      }
      clearInterval(cache.claimTimer);
      claimDone(x);
    }, function () { /* rete: si riprova */ });
  }, 3000);
  var site = (auth.central || '').replace(/^https?:\/\//, '');
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questo server al tuo account</h1>' +
    '<p class="authsub">Un passo solo: poi <b>' + esc(r.name || auth.pc || 'questo server') + '</b> compare tra i tuoi server su ogni dispositivo.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa della conferma…</span></div>' +
    '<div class="tvcols">' +
      (r.svg ? '<div class="tvcol"><div class="qrtile big" role="img" aria-label="Codice QR per collegare il server">' + r.svg + '</div>' +
        '<b>Inquadra il QR</b><small>con il telefono dove usi BunkerPlex e premi <b>Aggiungi ai miei server</b>: questa pagina entra da sola</small></div>' +
        '<div class="tvor"><span>oppure</span></div>' : '') +
      '<div class="tvcol"><small class="tvstep">In BunkerPlex, su <b>Cosa guardi oggi?</b> → <b>Aggiungi il tuo server</b>' +
        (site ? ' (o su <span class="num">' + esc(site) + '</span>)' : '') + ', scrivi</small>' +
        '<div class="tvcode num">' + esc(r.code.slice(0, 4)) + '<i></i>' + esc(r.code.slice(4)) + '</div>' +
        '<small>Il codice cambia da solo ogni 15 minuti</small></div>' +
    '</div>' +
    '<div class="tvmore"><button class="btn f" data-act="claimhere" data-key="claimhere">Oppure entra qui con il tuo account</button></div>' +
    '</div></div>';
}

// Collegato (dal telefono): se questo browser ha mostrato il QR e' entrato come
// proprietario (cookie gia' messo). Niente scelta del server: subito i video.
function claimDone(x) {
  clearInterval(cache.claimTimer);
  auth = null;
  if (!x.entered) { setTimeout(render, 0); return; }
  toast('Fatto: «' + (x.name || '') + '» è nel tuo account');
  loadAuth().then(function () {
    try { sessionStorage.setItem(serverKey(), 'here'); } catch (e) { /* niente */ }
    location.hash = '#/scegli';
    render();
  }, function () { render(); });
}

// «Scegli i tuoi video»: le cartelle con video trovate sui dischi, gia' spuntate
function suggestPage() {
  var st = cache.suggest;
  if (!st) {
    st = cache.suggest = { loading: true, off: {} };
    api('/setup/suggest').then(function (r) {
      st.loading = false;
      st.folders = r.folders || [];
      if (location.hash === '#/scegli') render();
    }, function (e) { st.loading = false; st.error = e.message; if (location.hash === '#/scegli') render(); });
  }
  var body;
  if (st.loading) {
    body = '<div class="authwait"><i class="spinner"></i><span>Cerco i video sui dischi del PC…</span></div>';
  } else if (st.error || !st.folders.length) {
    body = '<p>' + esc(st.error || 'Non ho trovato cartelle con video sui dischi collegati.') + ' Scegli tu la cartella: se i video sono su un disco esterno, collegalo prima.</p>' +
      '<div class="actions"><a class="btn primary f" href="#/newlib" data-key="sgmanual">Scegli una cartella</a>' +
      '<button class="btn f" data-act="suggestagain" data-key="suggestagain">Cerca di nuovo</button></div>';
  } else {
    var n = st.folders.filter(function (f) { return !st.off[f.path]; }).length;
    body = '<div class="cpicks">' + st.folders.map(function (f, i) {
      var on = !st.off[f.path];
      return '<button class="cpick f' + (on ? ' on' : '') + '" data-act="suggesttoggle" data-arg="' + i + '" data-key="sg-' + i + '" aria-pressed="' + on + '">' +
        (on ? '✓ ' : '') + esc(f.where) + '<small>' + f.count + ' video · ' + (f.kind === 'shows' ? 'sembrano serie TV' : 'sembrano film') +
        ' · raccolta «' + esc(f.name) + '»</small></button>';
    }).join('') + '</div>' +
      '<div class="actions"><button class="btn primary f" data-act="suggestgo" data-key="suggestgo"' + (n ? '' : ' disabled') + '>' +
        (n ? 'Aggiungi ' + (n === 1 ? 'questa cartella' : 'queste ' + n + ' cartelle') : 'Scegli almeno una cartella') + '</button>' +
      '<a class="btn f" href="#/newlib" data-key="sgmanual">Un\'altra cartella</a></div>';
  }
  return '<div class="page"><div class="panel" style="max-width:44rem;margin:2rem auto"><h1>Scegli i tuoi video</h1>' +
    '<p>Ho guardato nei dischi del PC: queste cartelle hanno dei video. Togli la spunta a quelle che non vuoi. ' +
    'BunkerPlex legge soltanto, non tocca mai i tuoi file; locandine e trame arrivano da sole.</p>' + body +
    '<p class="kvnote" style="margin-top:1rem"><a class="f" href="#/home" data-key="sgskip">Lo faccio dopo</a></p></div></div>';
}

function suggestGo() {
  var st = cache.suggest;
  if (!st || !st.folders) return;
  var byName = {}, order = [];
  st.folders.forEach(function (f) {
    if (st.off[f.path]) return;
    if (!byName[f.name]) { byName[f.name] = []; order.push(f.name); }
    byName[f.name].push(f.path);
  });
  if (!order.length) return;
  toast('Aggiungo le raccolte…');
  order.reduce(function (p, name) {
    return p.then(function () { return post('/libraries', { name: name, folders: byName[name] }); });
  }, Promise.resolve()).then(function () {
    cache.suggest = null;
    toast(order.length === 1 ? 'Raccolta «' + order[0] + '» aggiunta: i titoli compaiono tra poco' : order.length + ' raccolte aggiunte: i titoli compaiono tra poco');
    location.hash = '#/home';
  }, function (e) { toast(e.message); cache.suggest = null; render(); });
}

// Impostazioni a due colonne: la voce aperta dell'elenco resta in vista nella sua
// colonna (scorre solo l'elenco, l'area a destra e la pagina restano ferme)
function showActiveTab() {
  var on = view.querySelector('.scol .snav.on');
  if (!on) return;
  var col = on.parentNode;
  if (col.scrollHeight <= col.clientHeight) return;
  var top = on.offsetTop - col.offsetTop, pad = on.offsetHeight;
  if (top - pad < col.scrollTop) col.scrollTop = Math.max(0, top - pad);
  else if (top + on.offsetHeight + pad > col.scrollTop + col.clientHeight) col.scrollTop = top + on.offsetHeight + pad - col.clientHeight;
}

// Dove erano scorsi l'elenco delle aree e l'area aperta, prima di ridisegnare
function settingsScroll() {
  var col = view.querySelector('.settings .scol'), main = view.querySelector('.settings .smain');
  return col && main ? { col: col.scrollTop, main: main.scrollTop } : null;
}

// Sagome grigie al posto della pagina che sta arrivando
function skeleton(h) {
  function boxes(n, cls) { var b = ''; for (var i = 0; i < n; i++) b += '<div class="card ' + cls + '"><div class="art skel"></div></div>'; return b; }
  if (h === '#/home') {
    return '<div class="home"><div class="stage"></div><div class="rows">' +
      [0, 1, 2].map(function () { return '<section class="section"><h2><i class="skel line"></i></h2><div class="row">' + boxes(8, 'poster') + '</div></section>'; }).join('') +
      '</div></div>';
  }
  if (/^#\/(lib\/|sagas|mylist|lista\/|search)/.test(h)) {
    return '<div class="page"><div class="toolbar"><i class="skel title"></i></div><div class="grid">' + boxes(18, 'poster') + '</div></div>';
  }
  if (/^#\/(show|item|saga)\//.test(h)) {
    return '<header class="hero"><div class="in"><div class="txt"><i class="skel title"></i><i class="skel line"></i><i class="skel line"></i><i class="skel line short"></i></div></div></header>';
  }
  return '';
}

// Browser vecchi delle smart TV (Samsung fino al 2021, Chromium < 84): il 'gap' dei flex
// non esiste e testi e icone restavano attaccati. Si rifa' con i margini, a ogni pagina.
var FLEX_GAP = (function () {
  try {
    var d = document.createElement('div');
    d.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
    d.appendChild(document.createElement('div')); d.appendChild(document.createElement('div'));
    document.documentElement.appendChild(d);
    var ok = d.scrollHeight === 1;
    d.parentNode.removeChild(d);
    return ok;
  } catch (e) { return true; }
})();
function fixGaps(root) {
  if (FLEX_GAP || !root || !root.querySelectorAll) return;
  var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
  all.forEach(function (el) {
    if (el.__gap) return;
    el.__gap = true;
    var cs = getComputedStyle(el);
    if (cs.display !== 'flex' && cs.display !== 'inline-flex') return;
    var cg = parseFloat(cs.columnGap) || 0, rg = parseFloat(cs.rowGap) || 0;
    if (!cg && !rg) return;
    var col = /column/.test(cs.flexDirection), wrap = cs.flexWrap !== 'nowrap';
    var kids = Array.prototype.filter.call(el.children, function (k) {
      var ks = getComputedStyle(k);
      return ks.display !== 'none' && ks.position !== 'absolute' && ks.position !== 'fixed';
    });
    kids.forEach(function (k, n) {
      if (wrap) {           // a capo: spazio a destra e sotto di ognuno
        if (cg && !col) k.style.marginRight = cg + 'px';
        if (rg) k.style.marginBottom = rg + 'px';
        return;
      }
      if (!n) return;
      if (col) { if (rg && !parseFloat(getComputedStyle(k).marginTop)) k.style.marginTop = rg + 'px'; }
      else if (cg && !parseFloat(getComputedStyle(k).marginLeft)) k.style.marginLeft = cg + 'px';
    });
  });
}
if (!FLEX_GAP && window.MutationObserver) {
  var gapTimer = 0;
  new MutationObserver(function () {
    if (gapTimer) return;
    gapTimer = requestAnimationFrame(function () { gapTimer = 0; fixGaps(document.body); });
  }).observe(document.documentElement, { childList: true, subtree: true });
}

async function render() {
  var token = ++renderToken;
  ssPending();
  if (CENTRAL && C.token) pollOnline();
  var h = location.hash;
  if (!h || h === '#' || h === '#/') h = '#/home';
  // Da una notifica (#/avviso/<dove>): si tiene da parte e si apre appena si è entrati
  var nw = /^#\/avviso\/(.+)$/.exec(h);
  if (nw) {
    try { noticeWait = decodeURIComponent(nw[1]); } catch (e) { noticeWait = ''; }
    h = '#/home';
    history.replaceState(null, '', location.pathname + location.search + h);
  }
  closeModal(true);
  stopPlayer();

  var match = null, handler = null;
  for (var i = 0; i < routes.length; i++) {
    match = h.match(routes[i][0]);
    if (match) { handler = routes[i][1]; break; }
  }
  if (!handler) { location.replace('#/home'); return; }

  // Se la pagina tarda (prima volta, rete lenta) si mostra subito la sua sagoma
  var skel = h !== currentHash ? setTimeout(function () {
    if (token !== renderToken) return;
    var shape = skeleton(h);
    if (!shape) return;
    view.classList.remove('enter');
    document.body.classList.remove('spane');
    view.innerHTML = shape;
    lastHtml = '';
  }, 180) : 0;
  var out;
  try {
    // Il telefono che entra per la TV non deve scegliere un account per se'
    var pairing = handler === phonePairPage;
    out = pairing ? null : await gate();
    if (pairing) {
      lockScreen(true);
      out = await phonePairPage(match[1].toUpperCase());
    } else if (out) {
      h = '#/login';
    } else {
      // Il menu delle raccolte si aggiorna in sottofondo: la pagina non lo aspetta
      if (libsLoadedAt) loadLibs().then(function () { markRail(currentHash); }).catch(function () {});
      else await loadLibs();
      cache.navLib = null;
      // Stessa pagina che si ridisegna: restano a schermo tante locandine quante ce n'erano
      cache.keepShown = chunk && currentHash === h ? chunk.shown : 0;
      chunk = null;
      out = await handler.apply(null, match.slice(1));
    }
  } catch (e) {
    out = '<div class="page"><div class="empty center"><h2>Qualcosa non va</h2><p>' + esc(e.message) +
      '</p><div class="actions"><a class="btn f" href="#/home">Torna alla Home</a></div></div></div>';
  }
  clearTimeout(skel);
  if (token !== renderToken) return;   // nel frattempo si e' cambiata pagina
  if (typeof out === 'string') out = { html: out };
  var samePage = currentHash === h;
  // Aggiornamento in sottofondo senza novita': la pagina resta com'e', senza sfarfallii
  if (samePage && out.html === lastHtml && view.firstChild) return;
  lastHtml = out.html;
  var keepScroll = window.pageYOffset;
  var keepPanes = settingsScroll();
  var hadFocusInRail = rail.contains(document.activeElement);
  currentHash = h;
  press = null;
  stageMap = null;
  stageKey = '';
  view.classList.remove('enter');
  view.innerHTML = out.html;
  // Impostazioni a due colonne: la pagina sta ferma, scorrono per conto loro l'elenco
  // delle aree (resta dov'era anche cambiando area) e l'area aperta (da capo se nuova)
  var panes = settingsScroll();
  document.body.classList.toggle('spane', !!panes);
  if (panes && keepPanes) {
    view.querySelector('.settings .scol').scrollTop = keepPanes.col;
    if (samePage) view.querySelector('.settings .smain').scrollTop = keepPanes.main;
  }
  markLoadedImages(view);            // gia' pronte (dalla cache): subito, senza dissolvenza
  popKeys.forEach(function (k) { var p = byKey(k); if (p && view.contains(p)) p.classList.add('popped'); });
  popKeys = [];
  if (!samePage) {   // pagina nuova: entra con un movimento breve (solo opacita' e spostamento)
    void view.offsetWidth;
    view.classList.add('enter');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(function () { view.classList.remove('enter'); }, 500);
  }
  if (out.mount) out.mount();
  if (h !== '#/login') setTimeout(voicePending, 0);
  setTimeout(function () { noticePending(h); }, 0);
  enhancePasswords(view);
  showAuthErr();
  markRail(h);
  markGetApp();
  showActiveTab();
  setTimeout(warnPaths, 0);

  var key = focusMemory[h];
  var el = byKey(key);
  if (el && !view.contains(el)) el = null;
  // Nelle Impostazioni il primo fuoco va al contenuto, non al menu laterale ne' a «‹ Impostazioni»
  if (!el && !player) el = view.querySelector('[data-autofocus]') || view.querySelector('.f:not(.sup):not(.snav)') || view.querySelector('.f') || rail.querySelector('.railitem.on');
  // Impostazioni a due colonne: aperta un'area il fuoco resta sull'elenco (sulla sua voce),
  // o va nel contenuto se ci si e' entrati con OK o freccia destra
  var sc = !samePage && !player ? settingsCols() : null;
  if (sc) el = (settingsEnter && settingsFirst(sc.main)) || settingsCurrent(sc.col);
  if (!samePage) settingsEnter = false;
  if (samePage && hadFocusInRail) el = null;   // un aggiornamento in sottofondo non sposta chi sta usando il menu
  if (kb) {
    if (!key && !samePage) window.scrollTo(0, 0);
    if (el) el.focus();
  } else {
    if (el) { try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); } }
    window.scrollTo(0, samePage ? keepScroll : (scrollMemory[h] || 0));
  }
  // L'anteprima della Home parte subito, anche se la finestra non ha ancora il fuoco
  if (stageMap) setStage(el && stageMap[el.getAttribute('data-key')] ? el.getAttribute('data-key') : stageFeat[0] || Object.keys(stageMap)[0]);
}

window.addEventListener('hashchange', render);
// «Guarda su»: se una TV sta gia' trasmettendo (avviata da qui o da un altro dispositivo), la barra-telecomando
window.addEventListener('hashchange', function () { renderCastBar(); });
setTimeout(castPoll, 1500);

// L'app Android chiama queste due funzioni
window.fpBack = function () {
  if (closeModal()) return true;
  if (player && player.leaveRow && player.leaveRow()) return true;   // Indietro esce dai comandi del video
  if (!player && settingsBack()) return true;                         // Impostazioni: area → elenco → barra
  // Dalla Home Indietro chiude l'app: prima si chiede conferma (serve un'app che
  // sappia chiudersi su richiesta; con una versione vecchia si esce come prima)
  if (!player && currentHash === '#/home' && APP && typeof tvApp.exit === 'function') {
    confirmBox('Vuoi uscire da BunkerPlex?', 'Esci', function () { tvApp.exit(); });
    return true;
  }
  if (rail.contains(document.activeElement)) { focusView(); return true; }
  return false;
};
window.fpRefresh = function () { libsLoadedAt = 0; dropCached(); render(); };

// Mentre il server legge le cartelle la pagina si aggiorna da sola quando ha finito
setInterval(function () {
  if (!scanWatch || player) return;
  api('/info').then(function (i) {
    var msg = document.getElementById('scanmsg');
    if (msg) msg.innerHTML = scanStatus(i);
    var idle = !(document.activeElement && document.activeElement.tagName === 'INPUT') && modal.hidden;
    if (i.scanning && idle && /^#\/(home|lib\/|sagas)/.test(currentHash) && Date.now() - lastAutoRefresh > 30000) {
      lastAutoRefresh = Date.now();
      libsLoadedAt = 0;
      render();
    }
    if (!i.scanning) {
      scanWatch = false;
      var a = document.activeElement;
      if (!(a && a.tagName === 'INPUT') && modal.hidden) { libsLoadedAt = 0; render(); }
    }
  }).catch(function () {});
}, 3000);

// Amici: ogni minuto si guarda se e' arrivata una richiesta di condivisione e
// se le raccolte di un amico sono comparse (o lui si e' spento). Tutto in locale.
function watchFriends() {
  if (player) return;
  api('/info').then(function (i) {
    var n = i.share_requests || 0;
    if (n > shareRequests) toast(n === 1 ? 'Qualcuno chiede di condividere le raccolte: apri Impostazioni' : n + ' richieste di condivisione: apri Impostazioni');
    shareRequests = n;
    markRequests();
    if (friends.length) loadLibs(true).then(function () { markRail(location.hash); }).catch(function () {});
  }).catch(function () {});
}
setTimeout(watchFriends, 4000);
setInterval(watchFriends, 60000);

// Ogni mezzo minuto: e' andata via (o tornata) la rete? Si aggiorna il segnale «Offline»
// e, se e' cambiato qualcosa (account collegato, password da ridare...), la pagina
setInterval(function () {
  if (!auth || player) return;
  var sig = function () { var u = auth.user; return JSON.stringify([auth.offline, !!u, u && u.linked, u && u.online, u && u.must_change]); };
  var before = sig();
  loadAuth().then(function () {
    markOffline();
    markMe();
    var after = sig();
    var typing = document.activeElement && document.activeElement.tagName === 'INPUT';
    if (after !== before && !typing && modal.hidden) render();
  });
}, 30000);

// Sulla TV: all'avvio (cioe' appena collegata al server) e poi ogni mezz'ora,
// perche' l'app puo' restare aperta per giorni.
if (APP) {
  setTimeout(checkUpdate, 2500);
  setInterval(checkUpdate, 30 * 60 * 1000);
}

// Su PC e TV: c'e' un aggiornamento di BunkerPlex trovato dal server su GitHub?
setTimeout(checkServerUpdate, 1500);
setInterval(checkServerUpdate, 30 * 60 * 1000);

// Interfaccia nuova: quando il server si aggiorna da solo (o la PWA centrale cambia)
// le schede gia' aperte tengono in memoria quella vecchia. Ogni 5 minuti, e quando si
// torna sulla scheda, si guarda se app.js e' cambiato (ETag / Last-Modified): se si',
// si ricarica la pagina, ma mai durante un video, con una finestra aperta o mentre si scrive.
var uiStamp = { url: '', first: '', stale: false };
(function () {
  var s = document.currentScript && document.currentScript.src;
  if (s && /^https?:/.test(s)) uiStamp.url = s.split('#')[0];
})();

function uiBusy() {
  var a = document.activeElement;
  // Si sta scrivendo: un campo con dentro qualcosa (il cursore in un campo vuoto non conta)
  var typing = a && (((a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.value) || a.isContentEditable);
  return !!player || serverUpdating || !modal.hidden || typing || document.body.classList.contains('playing');
}

function checkUiStamp() {
  if (!uiStamp.url) return;
  if (uiStamp.stale) { if (!uiBusy()) location.reload(); return; }
  fetch(uiStamp.url, { method: 'HEAD', cache: 'no-store' }).then(function (r) {
    if (!r.ok) return;
    var tag = r.headers.get('ETag') || r.headers.get('Last-Modified') || '';
    if (!tag) return;
    if (!uiStamp.first) { uiStamp.first = tag; return; }
    if (tag !== uiStamp.first) {
      uiStamp.stale = true;
      if (!uiBusy()) location.reload();
    }
  }).catch(function () {});
}
setTimeout(checkUiStamp, 3000);
setInterval(checkUiStamp, 5 * 60 * 1000);
document.addEventListener('visibilitychange', function () { if (!document.hidden) checkUiStamp(); });
// Rimandata (video, finestra aperta...): appena si cambia pagina
window.addEventListener('hashchange', function () { if (uiStamp.stale) setTimeout(checkUiStamp, 0); });

// ---------------------------------------------------------------- Attivita' (in alto a destra)
// Un solo posto per sapere cosa sta facendo il server e cosa va guardato: la
// lettura dei titoli in corso (con la sua percentuale), un aggiornamento, e le
// notifiche (richieste degli amici, cartelle non raggiungibili, account offline...).
// Ogni notifica porta all'area delle impostazioni che la risolve.

var act = { info: null, upd: null, lastUpd: 0, timer: 0, seen: {}, seenAcct: {} };
try { act.seen = JSON.parse(localStorage.getItem('fpSeen')) || {}; } catch (e) { act.seen = {}; }

// Segnalazioni aperte: valgono per l'account (le tiene il servizio account, ogni dispositivo
// le vede uguali); qui restano anche in locale, per chi non e' collegato a un account.
function markSeen(keys) {
  keys = keys.filter(function (k) { return !act.seen[k] || !act.seenAcct[k]; });
  keys.forEach(function (k) { act.seen[k] = 1; });
  try { localStorage.setItem('fpSeen', JSON.stringify(act.seen)); } catch (e) { /* niente */ }
  return keys;
}

// Quello che arriva dal server: le viste dagli altri dispositivi, e le nostre ancora da mandare
function syncSeen(i) {
  if (!i || !Array.isArray(i.notices_seen) || !(auth && auth.user && auth.user.linked)) return;
  act.seenAcct = {};
  i.notices_seen.forEach(function (k) { act.seen[k] = 1; act.seenAcct[k] = 1; });
  var mine = activityState().notes.filter(function (n) { return act.seen[n.key] && !act.seenAcct[n.key]; })
    .map(function (n) { return n.key; });
  if (mine.length && !act.seenSending && !act.seenOff) {
    act.seenSending = true;
    post('/notices/read', { seen: mine }).then(function () { mine.forEach(function (k) { act.seenAcct[k] = 1; }); },
      function () { act.seenOff = true; })        // niente account raggiungibile: restano solo qui
      .then(function () { act.seenSending = false; });
  }
}

function activityState() {
  var i = act.info, u = act.upd, ops = [], notes = [];
  if (!i || i.login) return { ops: ops, notes: notes };
  if (i.scanning) {
    ops.push({ key: 'scan', title: 'Lettura dei titoli', text: scanLabel(i.message), pct: scanProgress(i.message), href: '#/settings/catalog' });
  }
  var srv = auth && auth.pc ? ' · ' + auth.pc : '';
  // Del server solo due avvisi: «aggiornamento disponibile» e «aggiornato» (sotto)
  if (i.update && !(u && u.phase)) {
    notes.push({ key: 'upd', title: 'Server BunkerPlex: aggiornamento disponibile', href: '#/settings/updates',
      text: 'Server' + srv + (i.update_auto ? ': si installa da solo appena nessuno guarda'
        : serverUpdatesHere(u) ? ': installalo da Impostazioni → Aggiorna server' : ': installalo dalle impostazioni del server, aperte in casa') });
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
  if (i.devices_full) {
    notes.push({ key: 'devfull', href: '#/settings/pcs', title: 'Troppi dispositivi nell\'account',
      text: 'Questo PC non raggiunge gli altri server e i tuoi PC: togli un dispositivo in Impostazioni → PC e dispositivi' });
  }
  if (i.friend_requests) {
    notes.push({ key: 'freq' + i.friend_requests, href: '#/settings/friends', text: 'Accetta o rifiuta in Impostazioni → Utenti e privacy',
      title: i.friend_requests === 1 ? 'Una richiesta di accesso' : i.friend_requests + ' richieste di accesso' });
  }
  if (i.share_requests) {
    notes.push({ key: 'share' + i.share_requests, href: '#/settings/friends', text: 'Accetta o rifiuta in Impostazioni → Utenti e privacy',
      title: i.share_requests === 1 ? 'Qualcuno chiede di condividere le raccolte' : i.share_requests + ' richieste di condivisione' });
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
  var s = syncState();
  if (s && s.state === 'warn') notes.push({ key: 'sync:' + s.text, title: 'Account', text: s.text, href: '#/settings/account' });
  if (tzOld()) {
    notes.push({ key: 'tzapp:' + tzLatest.version, title: 'App per TV Samsung: aggiornamento disponibile',
      text: 'Versione ' + tzLatest.version + ': aggiornala da Impostazioni → App TV', href: '#/settings/app' });
  }
  if (appOld(i)) {
    notes.push({ key: 'tvapp:' + appLatest(i).code, title: appLabel() + ' BunkerPlex: aggiornamento disponibile', text: (appLatest(i).name ? 'Versione ' + appLatest(i).name + ' per ' : 'Per ') + (TV ? 'questa TV' : 'questo dispositivo') + ': aggiornala da Impostazioni → ' + appLabel(), href: '#/settings/app' });
  }
  return { ops: ops, notes: notes, news: i.notices || [] };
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
  return { watchlist: '#/lista/watch', samsung: '#/settings/device', health: '#/server', titles: '#/home',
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
  if (activityOpen()) closeModal(true);
  toast('Mi collego a ' + (s.name || 'PC') + '…');
  cDrop();
  try {
    await cOpen(s);
    C.sid = s.sid; C.owner = s.owner.id; C.name = s.name || 'PC'; C.role = s.role; C.error = '';
    cSave();
    return true;
  } catch (e) {
    cDrop();
    C.error = (s.name || 'PC') + ': ' + e.message;
    location.replace('#/home');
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
    socialActions.socopen('notice');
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
// La notifica toccata con BunkerPlex già aperto (service worker della PWA)
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener('message', function (e) {
    var d = e.data || {};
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
  var i = await api('/info');
  act.info = i;
  syncSeen(i);
  var st = activityState();
  var ops = opRows(st.ops), notes = noteRows(st.notes, 'pgnote-'), news = noticeRows(st.news, 'pgn-');
  var unread = unseenNotes(st).length + unreadNotices(st.news);
  return '<div class="page"><div class="panel"><h1>Notifiche</h1>' +
    (unread ? '<div class="actions"><button class="btn f" data-act="noticeall" data-key="pgall">Segna tutte come lette</button></div>' : '<p>Hai letto tutto.</p>') +
    '</div>' +
    (ops ? '<div class="panel"><h2>In corso</h2><div class="nlist">' + ops + '</div></div>' : '') +
    (notes ? '<div class="panel"><h2>Da sistemare</h2><div class="nlist">' + notes + '</div></div>' : '') +
    '<div class="panel"><h2>Avvisi</h2>' + (news ? '<div class="nlist">' + news + '</div>' : '<p>Ancora nessun avviso.</p>') +
    (auth && auth.user && auth.user.linked && !TV ? '<div class="actions"><a class="btn f" href="#/settings/notices" data-key="pgnset">Impostazioni delle notifiche</a></div>' : '') +
    '</div></div>';
}

function activityOpen() { return !modal.hidden && modal.classList.contains('corner'); }

// ---- Amici, accanto alla campanella: chi e' acceso adesso, e le sue raccolte a un clic.
// Ci sono anche i tuoi altri PC e gli amici spenti (con le raccolte, ma senza video).
var accountFriends = [];             // gli amici dell'account (anche quelli che non condividono)
var friendsWatching = {};            // posto dell'amico -> [cosa sta guardando adesso]
var friendsWatchingAt = 0;

function loadFriendsWatching() {
  friendsWatchingAt = Date.now();
  if (cFriendsSheet()) {
    return cloud('GET', '/friends').then(function (r) {
      cache.cfn = r.friends || [];
      renderActivity();
    }, function () {});
  }
  return api('/friends/now').then(function (r) {
    friendsWatching = (r && r.now) || {};
    renderActivity();
  }, function () {});
}

// «Sta guardando Breaking Bad · S1 · E2» (o «ha in pausa ...»), con il titolo da aprire se e' nelle sue raccolte
function watchingRows(fr) {
  return (friendsWatching[fr.n] || []).map(function (w, i) {
    var isEp = w.kind === 'episode';
    var name = isEp && w.show ? w.show : w.title;
    var sub = isEp ? (w.season != null ? 'S' + w.season + ' · E' + w.episode + (w.title ? ' · ' + w.title : '') : w.title)
      : (w.year || '');
    var left = w.duration > 0 ? Math.max(0, Math.round((w.duration - w.position) / 60)) : 0;
    var note = (w.paused ? 'In pausa' : 'Sta guardando') + (left ? ' · mancano ' + left + ' min' : '');
    var body = '<span class="wplay" aria-hidden="true">' + (w.paused ? IC.pause : IC.play) + '</span>' +
      '<span class="acttxt"><small>' + esc(note) + '</small><b>' + esc(name) + '</b>' + (sub ? '<small>' + esc(String(sub)) + '</small>' : '') + '</span>';
    var href = w.show_id ? '#/show/' + w.show_id : w.id ? '#/item/' + w.id : '';
    return href
      ? '<button class="actrow watching f" data-act="actgo" data-arg="' + href + '" data-key="frw-' + fr.n + '-' + i + '">' + body + CHEVRON + '</button>'
      : '<div class="actrow watching">' + body + '</div>';
  }).join('');
}

// Con l'account (PWA centrale) gli amici sono quelli dell'account e i loro server si
// aprono direttamente: il riquadro parla solo col servizio, come «Cosa guardi oggi?».
function cFriendsSheet() { return !!(CENTRAL && C.token); }

function cFriendServers(f) {
  var out = [];
  (C.list || []).forEach(function (s, idx) {
    if (s.role === 'friend' && s.owner && s.owner.id === f.id) out.push({ s: s, idx: idx });
  });
  return out;
}

function cWatchingRows(f) {
  return (f.now || []).map(function (w) {
    var isEp = w.kind === 'episode';
    var name = isEp && w.show ? w.show : w.title;
    var sub = isEp ? (w.season != null ? 'S' + w.season + ' · E' + w.episode + (w.title ? ' · ' + w.title : '') : w.title) : (w.year || '');
    var left = w.duration > 0 ? Math.max(0, Math.round((w.duration - w.position) / 60)) : 0;
    var note = (w.paused ? 'In pausa' : 'Sta guardando') + (left ? ' · mancano ' + left + ' min' : '') + (w.server ? ' · su ' + w.server : '');
    return '<div class="actrow watching"><span class="wplay" aria-hidden="true">' + (w.paused ? IC.pause : IC.play) + '</span>' +
      '<span class="acttxt"><small>' + esc(note) + '</small><b>' + esc(name) + '</b>' + (sub ? '<small>' + esc(String(sub)) + '</small>' : '') + '</span></div>';
  }).join('');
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
    return cFriendServers(f).map(function (x) {
      var up = x.s.online !== false, here = C.sid === x.s.sid;
      return up ? '<button class="frchip f' + (here ? ' here' : '') + '" data-act="cpick" data-arg="' + x.idx + '" data-key="cfn-' + esc(x.s.sid) + '">' +
          '<i class="odot" aria-hidden="true"></i>' + esc(x.s.name || f.username) + (here ? ' · aperto' : '') + '</button>'
        : '<span class="frchip off"><i class="odot off" aria-hidden="true"></i>' + esc(x.s.name || f.username) + ' · spento</span>';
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
    var up = cFriendServers(f).filter(function (x) { return x.s.online !== false; });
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

function friendsNowRows() {
  if (cFriendsSheet()) return cFriendsNowRows();
  var on = friends.filter(function (f) { return f.online !== false; });
  var off = friends.filter(function (f) { return f.online === false; });
  // Amici dell'account senza un PC collegato qui: ci sono, ma non condividono
  var names = friends.map(function (f) { return String(f.name).toLowerCase(); });
  var quiet = accountFriends.filter(function (f) {
    return f.status === 'ok' && names.indexOf(String(f.username).toLowerCase()) < 0;
  });
  off = off.concat(quiet.map(function (f) { return { n: 'a' + f.id, name: f.username, libraries: [], quiet: true }; }));
  function rows(list, offline) {
    return list.map(function (fr) {
      var who = (fr.self ? 'Tuo PC · ' : '') + fr.name;
      var libsHtml = fr.libraries.map(function (l) {
        var n = [l.movies ? l.movies + ' film' : '', l.shows ? l.shows + ' serie' : '']
          .filter(Boolean).join(' · ');
        return '<button class="actrow f" data-act="actgo" data-arg="#/lib/' + l.id + '" data-key="frnow-' + fr.n + '-' + l.id + '">' +
          avatar(l.name) + '<span class="acttxt"><b>' + esc(l.name) + '</b><small>' + esc(n || 'raccolta') + '</small></span>' + CHEVRON + '</button>';
      }).join('');
      var now = offline ? '' : watchingRows(fr);
      return '<div class="frnow' + (offline ? ' off' : '') + '"><p class="frwho"><span class="odot' + (offline ? ' off' : '') + '" aria-hidden="true"></span>' +
        esc(who) + '<small>' + (fr.quiet ? 'non condivide' : offline ? 'spento o non raggiungibile' : 'online') + '</small></p>' +
        now + (libsHtml || (fr.quiet ? '' : '<p class="actempty">Nessuna raccolta condivisa.</p>')) + '</div>';
    }).join('');
  }
  return '<div class="sheet actsheet" role="dialog" aria-label="Utenti"><h3>Utenti</h3><div class="actbody">' +
    (on.length ? '<div class="actgroup"><h4>Online</h4>' + rows(on, false) + '</div>' : '') +
    (off.length ? '<div class="actgroup"><h4>Offline</h4>' + rows(off, true) + '</div>' : '') +
    (on.length || off.length ? '' : '<p class="actempty">Nessun altro utente, per ora.</p>') +
    '<div class="actgroup"><button class="actrow f" data-act="actgo" data-arg="#/settings/friends" data-key="frnow-add">' +
    '<span class="acttxt"><b>Utenti</b><small>Attività e profili</small></span>' + CHEVRON + '</button></div></div></div>';
}

// Il server su cui stai guardando: un pulsante a se', accanto agli amici, che porta alla scelta
var ICON_SERVER = '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';

function serverName() {
  var src = serverSrc(), only = /^f\d+$/.test(src) ? +src.slice(1) : 0;
  if (!only) return auth.pc || 'Questo server';
  for (var i = 0; i < friends.length; i++) if (friends[i].n === only) return friends[i].name;
  return 'Server';
}

function renderServerButton(btn) {
  if (!btn) return;
  var show = !!(auth && auth.cloud && auth.user);
  btn.hidden = !show;
  if (!show) return;
  var name = serverName();
  // Locale / online: come arriva questo dispositivo al server aperto (non a quello di un
  // amico sfogliato da qui, che passa comunque da questo server)
  var k = /^f\d+$/.test(serverSrc()) ? '' : hereReach();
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
  // Con l'account: quanti altri utenti sono online adesso (vedi pollOnline)
  var on = cFriendsSheet() ? (C.online || []).length
    : friends.filter(function (f) { return f.online !== false; }).length;
  var show = cFriendsSheet() || friends.length > 0 || !!(auth && auth.cloud);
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
  btn.setAttribute('aria-label', on ? 'Utenti, ' + on + ' online' : 'Utenti');
}

// Utenti online: ogni minuto si dice al servizio che ci sei e si chiede chi c'e'.
// Il numero va sull'icona Utenti (menu a sinistra e in alto)
function pollOnline() {
  if (pollOnline.started) return;
  pollOnline.started = true;
  var tick = function () {
    clearTimeout(pollOnline.timer);
    pollOnline.timer = setTimeout(tick, 60000);
    if (document.hidden || !(CENTRAL && C.token)) return;
    cloud('GET', '/social/online').then(function (r) {
      var list = r.online || [];
      if (JSON.stringify(list) === JSON.stringify(C.online || [])) return;
      C.online = list;
      renderOnlineBadge();
      var fb = document.querySelector('.friendsbtn');
      if (fb) renderFriendsButton(fb);
      if (activityOpen() && modal.classList.contains('friendsnow')) renderActivity();
    }, function () { /* niente: si riprova tra un minuto */ });
  };
  document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
  tick();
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
  modal.innerHTML = friendsNowRows();
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
  // Lo stato degli amici, fresco; e quelli dell'account che non condividono
  if (cFriendsSheet()) { loadFriendsWatching(); return; }
  Promise.all([loadLibs(true), auth && auth.cloud ? api('/account-friends').then(function (af) {
    accountFriends = (af && af.friends) || [];
  }, function () {}) : null]).then(renderActivity, function () {});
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
      'La versione del server e i suoi aggiornamenti sono in Impostazioni → Aggiorna server.</p>' +
      '<div class="actions"><a class="btn f" href="#/settings/updates" data-key="news-upd">Impostazioni → Aggiorna server</a></div></div></div>';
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
    var fresh = modal.classList.contains('friendsnow') ? friendsNowRows() : activityRows(st);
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
  if (player) return;
  if (activityOpen() && modal.classList.contains('friendsnow') && Date.now() - friendsWatchingAt > 15000) loadFriendsWatching();
  api('/info').then(function (i) {
    var wasScanning = act.info && act.info.scanning;
    act.info = i;
    syncSeen(i);
    if (i.devices_full && !act.devAsked && modal.hidden) { act.devAsked = true; openDevicesPopup(); }
    if (wasScanning && !i.scanning) libsLoadedAt = 0;      // finita la lettura: raccolte e menu da rileggere
    announceUpdate(i.updated);
    var want = !i.login && (i.update || (act.upd && act.upd.phase)) && Date.now() - act.lastUpd > 15000;
    return want ? api('/update').then(function (u) { act.upd = u; act.lastUpd = Date.now(); }, function () {}) : null;
  }).then(renderActivity, function () { /* server spento un attimo: si riprova */ });
}

if (CENTRAL) Object.assign(actions, cActions(), cAuthActions());
Object.assign(actions, secActions());
Object.assign(actions, statsActions);
Object.assign(actions, socialActions);
Object.assign(actions, reqActions);
// Dall'indirizzo pubblico del server (*.ts.net) in un browser: c'e' un solo BunkerPlex,
// la PWA centrale, che si apre con questo server gia' scelto (Francesco 09/12). Le app
// (Android, Samsung) restano dove sono; senza servizio account si resta qui.
function toCentral() {
  if (CENTRAL || APP || TIZEN_APP || TV_WRAP || !PUBLIC_HOST) return Promise.resolve(false);
  return fetch('/api/info', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (i) {
    if (!i || !i.cloud || !/^[0-9a-f]{8}$/.test(i.sid || '')) return false;
    location.replace(String(i.cloud).replace(/\/+$/, '') + '/#/apri/' + i.sid);
    return true;
  }, function () { return false; });
}
toCentral().then(function (gone) { return gone ? new Promise(function () {}) : loadAuth(); }).then(function () {
  // Il riquadro in alto a destra parte insieme alla pagina, non dopo
  if (!CENTRAL) pollActivity();
  if (auth.user && !auth.user.must_change) return afterLogin([]).then(render);
  render();
}).then(function () {
  if (!act.timer) pollActivity();
  // Nell'app Android (telefono e TV dal browser dell'app): a ogni apertura si controlla
  // se c'e' una versione nuova e la si propone (l'app chiede a GitHub, vedi Releases.check)
  if (APP) setTimeout(checkUpdate, 2500);
});
})();
