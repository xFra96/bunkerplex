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
  if (!TIZEN_APP) { window.parent.postMessage({ bp: 'exit' }, '*'); return; }       // l'app Samsung di prima: la pagina sta in un riquadro
  try { tizen.application.getCurrentApplication().exit(); } catch (e) { window.close(); }
}
// Che dispositivo e browser e': si legge UNA volta qui dall'userAgent e si usa UA.*
// ovunque, cosi' lo stesso dispositivo e' riconosciuto allo stesso modo in ogni pagina.
var UA = (function () {
  var ua = navigator.userAgent || '';
  var touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;     // iPad che si presenta come Mac
  var ipad = /iPad/.test(ua) || touchMac;
  var ios = ipad || /iPhone|iPod/.test(ua);
  var android = /Android/i.test(ua);
  var model = (/Android [\d.]+; ([^;)]+?)(?: Build\/|\))/.exec(ua) || [])[1] || '';
  model = model.trim();
  if (/^(wv|K)$/.test(model)) model = '';                                   // Android 10+ nasconde il modello
  var tvAndroid = android && /Android ?TV|Google ?TV|BRAVIA|\bAFT[A-Z]|\bMiTV|MIBOX|SHIELD Android TV|Chromecast|\bTV Build\b|SmartTV|SMART-TV/i.test(ua);
  var tvOther = /Tizen|Web0S|webOS|NetCast|HbbTV|VIDAA|Roku|PlayStation|Xbox|CrKey|SmartTV|SMART-TV/i.test(ua);
  var smartTv = /Tizen|Web0S|webOS|NetCast|HbbTV|VIDAA|SmartTV|SMART-TV/i.test(ua);
  var browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return {
    ios: ios,
    apple: ipad ? 'iPad' : 'iPhone',              // solo se ios
    iosOtherBrowser: /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua),
    android: android,
    model: model,                                  // modello Android ('' se nascosto)
    tvAndroid: tvAndroid,
    tvOther: tvOther,                              // TV e console che non sono Android
    smartTv: smartTv,                              // browser di una smart TV senza Android
    tvBrand: /Tizen/i.test(ua) ? 'TV Samsung' : /Web0S|webOS|NetCast/i.test(ua) ? 'TV LG' : /VIDAA/i.test(ua) ? 'TV Hisense' : 'Smart TV',
    tizenVer: parseFloat((/Tizen (\d+(?:\.\d+)?)/.exec(ua) || [])[1]) || 0,
    // telefono o tablet (non TV, non computer)
    handheld: !tvAndroid && !smartTv && (ios || android || /Mobi/i.test(ua)),
    // computer (Windows, Mac, Linux, Chromebook): ne' telefono/tablet ne' TV o console
    computer: !ios && !android && !tvOther && !/Mobi/i.test(ua),
    safari: ios || (/Safari\//.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg|OPR|Firefox/.test(ua)),
    os: ipad ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : android ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows'
      : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Dispositivo',
    browser: browser
  };
})();
// Il browser di una smart TV senza Android (Samsung con Tizen, LG con webOS, Hisense con
// VIDAA...): niente app da installare, ma aspetto da TV e accesso dal telefono come nell'app
var SMART_TV = !APP && (UA.smartTv ||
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
var rowMemory = {};                  // pagina e prima scheda di una fila -> quanto era scorsa di lato
var shownMemory = {};                // pagina -> quante locandine erano disegnate (griglie lunghe)
var currentHash = '';
var renderToken = 0;
var player = null;
var modalState = null;
var actions = {};                    // cosa fa ogni pulsante (data-act): ogni file ci mette i suoi
var cache = { pendingPlay: null, searchQuery: '', homeScroll: 0, navLib: null };
var libs = [];                       // le raccolte: [{id, name, movies, shows, folders}]
var libsLoadedAt = 0;
var railSignature = '';
var stageMap = null;                 // Home: scheda -> dati per l'anteprima grande
var stageKey = '';
var stageTimer = 0;
var stageFlip = false;
var stageFeat = [];                  // Home: i titoli in primo piano a rotazione
var stageRot = 0;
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
  trailer: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="4"/><path d="M10 9l5 3-5 3z"/></svg>',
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
  eye: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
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
