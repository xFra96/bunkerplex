// ---- Lettore nativo delle TV Samsung (AVPlay) --------------------------------------
// Nell'app Samsung (TIZEN_APP) il video lo legge il lettore della TV, come ExoPlayer
// nell'app Android: MKV, H.265/HDR, AC3/E-AC3 partono dal file originale, senza che il
// PC converta niente. Il lettore disegna il video sotto la pagina (la pagina diventa
// trasparente) e il player di BunkerPlex resta quello di sempre: avVideo() gli presenta
// AVPlay come se fosse un <video> (tempo, play/pausa, eventi), e i sottotitoli li
// disegna lui leggendo il WebVTT. Si spegne da Collegamento e visione (bpAvplay = 'off').
var AV_KEY = 'bpAvplay';
var avplayLog = [];                  // cosa ha provato il lettore della TV (si vede se il video non parte)
var avplayFrom = true;               // il lettore della TV accetta il punto di partenza prima di aprire (vedi open)
function avplayOn() {
  if (!TIZEN_APP) return false;
  try { if (localStorage.getItem(AV_KEY) === 'off') return false; } catch (e) { /* niente */ }
  return !!(window.webapis && webapis.avplay);
}

// Il file originale va al lettore della TV? (DTS e TrueHD le Samsung recenti non li leggono)
function avplayDirect(p) {
  var vc = p.vcodec || '', ac = p.acodec;
  if (vc && !/^(h264|hevc|mpeg4|mpeg2video|vp9|av1|vc1|msmpeg4v3|mjpeg)$/.test(vc)) return false;
  return !(ac && /^(dts|truehd|mlp)$/.test(ac));
}

function avVideo(el, root) {
  var av = webapis.avplay, on = {}, subBox = document.createElement('div');
  var s = { src: '', state: 'none', ended: false, seeking: false, t: 0, dur: NaN,
    ready: 0, err: null, want: false, seekTo: -1, w: 0, h: 0, vol: 1, muted: false, cues: [], gen: 0, lastTick: 0, audio: 0, heard: true,
    next: 0, from: 0 };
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
    try { av.play(); s.state = 'playing'; emit('play'); emit('playing'); } catch (e) { fail(4, 'play ' + (e && (e.name || e.message) || e)); }
  }
  function fail(code, why) {
    s.err = { code: code, message: String(why || '') };
    avplayLog.push('errore ' + (why || code));
    emit('error');
  }
  // La TV cambia lingua solo mentre il video va: chiesta prima (o in pausa) si mette appena parte.
  // Se non ci riesce lo dice ('nolang')
  function pickAudio() {
    if (s.heard || s.state !== 'playing') return;
    s.heard = true;
    try {
      av.setSelectTrack('AUDIO', av.getTotalTrackInfo().filter(function (t) { return t.type === 'AUDIO'; })[s.audio].index);
    } catch (e) {
      avplayLog.push('lingua ' + (s.audio + 1) + ': ' + (e && (e.name || e.message) || e));
      emit('nolang');
    }
  }
  function showSub() {
    var t = s.t, txt = '';
    for (var i = 0; i < s.cues.length; i++) {
      var c = s.cues[i];
      if (c.a <= t && t < c.b) txt += (txt ? '<br>' : '') + c.x;
      else if (c.a > t) break;
    }
    if (txt) txt = '<span>' + txt + '</span>';   // lo sfondo scelto segue le righe
    if (subBox.innerHTML !== txt) subBox.innerHTML = txt;
  }
  function open(url) {
    stop();
    var gen = s.gen, from = s.from = s.next, wrong = 0;
    s.next = 0;
    if (url !== s.src) s.audio = 0;
    s.heard = !s.audio;                // la prima e' quella con cui la TV parte da se'
    s.src = url; s.err = null; s.ended = s.want = false; s.t = from; s.dur = NaN; s.seekTo = -1;
    if (!url) return;
    avplayLog.push((/\/api\/hls\//.test(url) ? 'conversione' : 'originale') + (/vcopy=1/.test(url) ? ' (video copiato)' : ''));
    // Col punto di partenza non si e' aperto: si riapre dall'inizio, e ci si va appena aperto
    function lost(code, why) {
      if (!from) { fail(code, why); return; }
      var want = s.want;
      avplayFrom = false;
      avplayLog.push(why);
      open(url);
      s.want = want;
    }
    try {
      av.open(url);
      rect();
      // 4K: il lettore lo vuole sapere prima (sulle TV che non lo sono, non cambia niente)
      try { av.setStreamingProperty('SET_MODE_4K', 'TRUE'); } catch (e) { /* niente */ }
      // Quanti secondi di video mette da parte prima di partire, e dopo un salto: di suo 10, ne bastano 4 (il
      // minimo). Dopo un salto solo in casa: da fuori, se si e' fermato, e' meglio che ne raccolga di piu'
      try {
        av.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4);
        if (hereLocal()) av.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4);
      } catch (e) { /* aspetta i suoi 10 */ }
      // Da dove riprende si dice prima di aprire: dopo, avrebbe gia' raccolto l'inizio del film, da buttare
      if (from) av.seekTo(Math.round(from * 1000));
      av.setListener({
        onbufferingstart: function () { if (gen === s.gen) { s.ready = 2; emit('waiting'); } },
        onbufferingcomplete: function () { if (gen === s.gen) { s.ready = 4; emit('canplay'); if (s.state === 'playing') emit('playing'); } },
        oncurrentplaytime: function (ms) {
          if (gen !== s.gen) return;
          if (from && ms / 1000 < from - 30) {
            if (++wrong < 3) return;
            avplayFrom = false;                     // la TV e' partita lo stesso dall'inizio
            avplayLog.push('partito dall\'inizio');
            o.currentTime = from;
            from = 0;
            return;
          }
          from = 0;
          s.t = ms / 1000;
          s.seeking = false;
          pickAudio();
          showSub();
          var now = Date.now();
          if (now - s.lastTick > 240) { s.lastTick = now; emit('timeupdate'); }
        },
        onstreamcompleted: function () {
          if (gen !== s.gen) return;
          s.ended = true; s.want = false;
          try { av.stop(); } catch (e) { /* niente */ }
          emit('pause'); emit('ended');
        },
        onerror: function (type) {
          if (gen === s.gen) (s.state === 'preparing' ? lost : fail)(/NETWORK|CONNECTION/i.test(String(type)) ? 2 : 4, type);
        },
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
      }, function (e) { if (gen === s.gen) lost(4, 'prepare ' + (e && (e.name || e.message) || e)); });
    } catch (e) { lost(4, 'open ' + (e && (e.name || e.message) || e)); }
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
      if (!s.want) return;
      s.want = false;
      if (s.state === 'playing') {
        try { av.pause(); } catch (e) { /* niente */ }
        s.state = 'paused';
      }
      emit('pause');
    },
    // Da chiamare prima di src: il video parte gia' da li'? (per i primi secondi non vale la pena)
    startAt: function (at) { s.next = avplayFrom && at > 40 ? at : 0; return s.next > 0; },
    // Lingua audio dal file originale: l'n-esima traccia audio (come -map 0:a:n sul PC)
    selectAudio: function (n) { s.audio = n; s.heard = false; pickAudio(); },
    // Sottotitoli: un testo WebVTT, disegnato sopra il video; '' li toglie
    subs: function (text) {
      subBox.innerHTML = '';
      s.cues = parseVtt(text);
      showSub();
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
      if (s.state === 'preparing' || s.state === 'none') { s.seekTo = t === s.from ? -1 : t; return; }
      var gen = s.gen;
      s.seeking = true; s.t = t; s.ended = false;
      emit('seeking'); emit('waiting');
      try {
        av.seekTo(Math.round(t * 1000), function () { if (gen === s.gen) { s.seeking = false; emit('seeked'); if (s.state === 'playing') emit('playing'); } },
          function () { if (gen === s.gen) s.seeking = false; });
      } catch (e) { s.seeking = false; }
    }
  });
  [['duration', function () { return s.dur; }], ['paused', function () { return !s.want; }],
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

// Chi legge l'elenco a piu' qualita': il browser da se' (Safari, o dove hls.js non va) oppure
// hls.js. Chrome lo saprebbe leggere, ma parte sempre da 480p: ogni cambio e' una conversione in piu'
function nativeHls() {
  return HLS || (!hlsJsOk() && !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl'));
}
