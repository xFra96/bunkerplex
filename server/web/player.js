// ---- Velocita' della linea fino al server aperto ------------------------------------
// Si misura in sottofondo appena aperto un server da fuori casa e vale mezz'ora, o finche' il
// dispositivo non cambia rete: quando si preme Play si sa gia' se ci passa il file originale.
var line = { base: null, at: 0, bw: 0, run: null };
function lineNow() { return line.base === C.base && Date.now() - line.at < 30 * 60000 ? line.bw : 0; }     // Mbit/s (0: non si sa)
function lineSpeed(again) {
  if (!again && lineNow()) return Promise.resolve(line.bw);
  if (!line.run) {
    var base = C.base;
    line.run = measureBw().then(function (bw) {
      line.run = null;
      if (bw) { line.base = base; line.at = Date.now(); line.bw = bw; }
      return bw;
    });
  }
  return line.run;
}
window.addEventListener('online', function () { line.at = 0; });

// Mbit/s (0 se non riesce). Conta la seconda meta' di quello che arriva: all'inizio ogni
// collegamento va piano e poi accelera. Bastano 1,5 MB in un secondo, al massimo 2,5 secondi.
function measureBw() {
  return new Promise(function (resolve) {
    if (!window.fetch || !window.AbortController || !window.performance) { resolve(0); return; }
    var ctl = new AbortController(), t0 = performance.now(), got = 0, seen = [], timer = 0;
    function done() {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      ctl.abort();
      var half = seen.filter(function (x) { return x.got >= got / 2; })[0];
      var sec = half ? (seen[seen.length - 1].t - half.t) / 1000 : 0;
      resolve(sec > 0.01 ? (got - half.got) * 8 / 1e6 / sec : 0);
    }
    timer = setTimeout(done, 2500);
    ask('/bwtest?kb=4096&r=' + Date.now(), { signal: ctl.signal, cache: 'no-store' }).then(function (r) {
      if (!r.ok || !r.body || !r.body.getReader) { done(); return; }
      var rd = r.body.getReader();
      (function pump() {
        rd.read().then(function (x) {
          if (x.value) { got += x.value.length; seen.push({ t: performance.now(), got: got }); }
          if (x.done || (got > 1.5e6 && performance.now() - t0 > 1000)) done(); else if (timer) pump();
        }, done);
      })();
    }).catch(done);
  });
}

// Aperto un server da fuori casa: la linea e il lettore delle qualita' adattive sono gia' pronti
// quando si preme Play. Dopo un attimo, per non rallentare la Home.
function warmPlayer() {
  var base = C.base;
  if (hereReach() !== 'net' || (navigator.connection && navigator.connection.saveData)) return;
  setTimeout(function () {
    if (C.base !== base || player) return;
    lineSpeed();
    if (hlsJsOk() && !nativeHls()) hlsJs().catch(function () {});
  }, 2000);
}

// Da un episodio al prossimo restano lo schermo intero, la velocita' scelta e lo spegnimento
// automatico; riaprendo lo stesso titolo anche la lingua e i sottotitoli
var sitting = null;
// La finestra sopra le altre resta aperta: ci sta l'ultimo fotogramma dell'episodio finito, finche' non
// parte quello dopo. (Il suo <video> non si puo' togliere dalla pagina ne' spostare: si chiuderebbe,
// e per riaprirla il browser vuole un tocco.)  {v, drop: lascia il collegamento col PC}
var pipLeft = null;
function pipPass(v) {
  var old = pipLeft;
  pipLeft = null;
  if (!old) return;
  var end = function () {
    var box = old.v.parentNode;
    old.drop();
    if (box && box.parentNode) box.parentNode.removeChild(box);
  };
  (document.pictureInPictureElement === old.v ? v.requestPictureInPicture() : Promise.resolve()).then(end, end);
}
// La pagina del player nuovo si mette accanto a quel <video>, che resta li' da solo e nascosto
function pipPage(html) {
  if (!pipLeft) return false;
  if (!/^#\/play\//.test(currentHash)) { pipLeft.drop(); pipLeft = null; return false; }
  var box = pipLeft.v.parentNode;
  function only(el, keep) { Array.prototype.slice.call(el.childNodes).forEach(function (e) { if (e !== keep) el.removeChild(e); }); }
  only(view, box);
  only(box, pipLeft.v);
  box.removeAttribute('id');
  box.style.display = 'none';
  view.insertAdjacentHTML('beforeend', html);
  return true;
}
// L'ultima volta che qualcuno ha toccato qualcosa: tasti, dito, mouse, comandi dal telefono
var handAt = Date.now(), ALONE_MS = 3 * 3600e3;
function hand() { handAt = Date.now(); }
['keydown', 'pointerdown', 'mousemove', 'touchstart'].forEach(function (n) { document.addEventListener(n, hand, true); });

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
    // Safari a volte dice «nessuna Apple TV» anche se c'e' (capitava sugli episodi delle serie):
    // vista una volta negli ultimi 30 giorni, il bottone resta; se non c'e' Safari lo dice nella scelta
    var airSeen = function () { try { return Date.now() - (+localStorage.getItem('bp_airplay') || 0) < 30 * 864e5; } catch (e) { return false; } };
    airBtn.hidden = !airSeen();
    v.addEventListener('webkitplaybacktargetavailabilitychanged', function (e) {
      if (e.availability === 'available') { try { localStorage.setItem('bp_airplay', String(Date.now())); } catch (x) { /* niente */ } }
      airBtn.hidden = e.availability !== 'available' && !airSeen();
    });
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
  var was = sitting || { rate: 1, sleepAt: 0 };
  var st = {
    id: p.id, v: v, offset: 0, late: 0, transcoding: !p.browser_direct, loaded: false, dragging: false, sub: forcedSub(p.subs), done: false,
    audio: 0, audios: [], rate: was.rate, at: p.start || 0, pending: null, loadId: 0,
    height: 0, bw: 0, got: [], stalls: [], qcool: 0, lastLoad: 0, opening: true,
    lastT: -1, lastMove: Date.now(), recov: 0, recovAt: 0, fatal: false, endAt: null, sleepAt: was.sleepAt, sleepEnd: false,
    introOn: false, introOff: false, card: false, cardOff: false, cardLeft: 10
  };
  p.intro_start = p.intro_start || 0; p.intro_end = p.intro_end || 0; p.credits = p.credits || 0;
  p.recap_start = p.recap_start || 0; p.recap_end = p.recap_end || 0;
  st.subLabel = function () { return st.sub >= 0 ? p.subs[st.sub].label : ''; };
  // Sottotitoli scelti negli altri episodi della serie (o film della saga)
  var memo = p.group ? langMemo()[p.group] || {} : {};
  if (memo.sub) {
    var ms = memoSub(p.subs, memo.sub);
    if (ms >= 0) st.sub = ms;
    else if (p.subs_online) {
      setTimeout(function () {
        if (player === st) toast('Sottotitoli in ' + (memo.sub.name || memo.sub.lang) + ' non presenti: li trovi su internet dal menu');
      }, 2500);
    }
  }
  // Lo stesso titolo riaperto (vedi reopen): lingua e sottotitoli restano quelli
  if (was.id === p.id) st.sub = p.subs.map(function (s) { return s.label; }).indexOf(was.sub);
  function noteSub() {
    var s = st.sub >= 0 ? p.subs[st.sub] : null;
    rememberLang(p.group, 'sub', s && s.lang && !s.forced
      ? { lang: s.lang, forced: false, online: !!s.online, label: s.label, name: s.label.split(' · ')[0] } : null);
  }
  // La lingua audio scelta negli altri episodi della serie (o film della saga), -1 se non c'e'
  function rememberedAudio() { return memo.audio && st.audios.length > 1 ? memoAudio(st.audios, memo.audio) : -1; }
  // Se questo dispositivo sa decodificare il video originale (es. H.265), il PC lo
  // copia cosi' com'e' invece di ricodificarlo: quasi nessun lavoro per il processore.
  st.vcopy = v.isAvplay ? /^(h264|hevc|vp9|av1)$/.test(p.vcodec || '') : canDecode(v, p.vcodec, p.bits, p.quality === '4K');
  st.hlsId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  // Qualita' adattiva online: se il lettore del dispositivo legge l'HLS da se' (Safari,
  // Chrome su Android, lettore delle TV Samsung) gli si da' l'elenco con piu' qualita' e
  // sceglie lui, pezzo per pezzo, quella che la connessione regge: niente pause.
  function abrOk() {
    return !!p.abr && hereReach() === 'net' && !st.abrOff &&
      (v.isAvplay || nativeHls() || hlsJsOk());
  }
  // Online l'originale, se questo dispositivo ne sa leggere il video: il file com'e', o con il
  // video copiato dal PC in un contenitore che il browser legge (quasi nessun lavoro, e parte prima)
  function canOrig() {
    return !!p.orig_ok && p.kbps > 0 && !v.isAvplay &&
      (!!p.browser_direct || st.vcopy || (p.vcodec === 'h264' && p.bits === 8 && p.quality !== '4K'));
  }
  // Il video passa dal PC: contenitore, lingua o misura diversi da quelli del file
  function viaPc() { return !p.browser_direct || st.audio > 0 || st.height > 0 || !!st.forced; }
  // Qualita' scelta a mano per questa visione: '' automatica, 'orig' originale, '720' 720p fisso
  function setPick(k) {
    var at = pos();
    st.pick = k;
    dropHls();
    st.orig = false;
    st.abr = false;
    st.stalls = [];
    st.ostalls = [];
    if (k === 'orig') {
      st.origOff = false;
      st.height = 0;
      st.orig = true;
      st.transcoding = viaPc();
    } else if (k === '720') {
      setHeight(720);
    } else {
      st.abrOff = false;
      st.origOff = false;
      fitLine(st.bw);
    }
    st.loaded = false;
    showQuality();
    load(at);
  }
  // Se la qualita' adattiva non va: il percorso di sempre
  function abrFallback(why) {
    playlog(why || 'elenco delle qualità non leggibile', 'percorso di sempre');
    dropHls();
    st.abr = false;
    st.abrOff = true;
    st.transcoding = viaPc();
    st.loaded = false;
    showQuality();
    load(st.at);
  }
  // Il server parte a convertire gia' da qui, se sa la linea e il punto
  function abrUrl(id, at) {
    return p.abr + '/' + st.hlsId + '-' + id + '/master.m3u8?audio=' + st.audio +
      (st.bw ? '&bw=' + Math.round(st.bw * 1000) : '') + (at ? '&at=' + at : '');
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
  // Il punto da mostrare: mentre il video si apre e' quello chiesto, non ancora quello del lettore
  function shown() { return st.dragging ? +seek.value : st.pending !== null ? st.pending : st.opening ? st.at : pos(); }
  // Fin dove il video e' gia' arrivato, a partire da 't' (tempi del lettore; 0: 't' non c'e')
  function loadedTo(t) {
    var b = v.buffered, end = 0;
    for (var i = 0; i < b.length; i++) if (b.start(i) <= t + 1 && b.end(i) > Math.max(t, end)) end = b.end(i);
    return end;
  }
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
    var d = dur();
    if (d) bufEl.style.width = Math.min(100, ((st.transcoding ? st.offset : 0) + loadedTo(v.currentTime)) / d * 100) + '%';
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
    var t = f * dur(), name = partName(t);
    tipEl.lastChild.innerHTML = esc(fmtTime(t)) + (name ? '<small>' + name + '</small>' : '');
    st.tip = f;
    placeTip();
    track.classList.add('hover');
    askFrame(Math.round(t / 10) * 10);
  }
  function placeTip() {
    var w = track.clientWidth, half = tipEl.offsetWidth / 2;
    tipEl.style.left = Math.max(half, Math.min(w - half, st.tip * w)) + 'px';
  }
  // Com'e' il video in quel punto: un'immagine alla volta, poi quella dell'ultimo punto chiesto
  var frame = { el: tipEl.querySelector('img'), at: -1, want: -1, busy: false, bad: 0 };
  function askFrame(t) {
    frame.want = t;
    frame.el.classList.toggle('old', t !== frame.at);
    if (!p.frame || frame.busy || frame.bad > 1 || t === frame.at) return;
    var im = new Image();
    im.onload = im.onerror = function (e) {
      var ok = e.type === 'load';
      frame.busy = false;
      frame.at = t;
      frame.bad = ok ? 0 : frame.bad + 1;
      frame.el.hidden = !ok;
      if (ok) frame.el.src = im.src;
      if (player === st && track.classList.contains('hover')) { placeTip(); askFrame(frame.want); }
    };
    frame.busy = true;
    im.src = p.frame + '?t=' + t;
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
    root.className = root.className.replace(/\s*sub[scbf]-\w+/g, '') + Object.keys(SUB_STYLE).map(function (k) {
      return prefs[k] ? ' ' + SUB_STYLE[k].cls + '-' + prefs[k] : '';
    }).join('');
    v.volume = prefs.volume === undefined ? 1 : prefs.volume;
    v.muted = !!prefs.muted;
    vol.value = v.muted ? 0 : Math.round(v.volume * 100);
    vol.style.setProperty('--v', vol.value + '%');
    muteBtn.innerHTML = v.muted || !v.volume ? IC.mute : IC.vol;
    rateEl.hidden = st.rate === 1;
    rateEl.textContent = st.rate + '×';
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
    root.classList.toggle('busy', !st.fatal && (st.waiting || v.paused && v.seeking || t === LOADING || t === CONVERTING || t === RECONNECT));
  }

  // Con lo stesso punto chiesto per il video: da dove riparte davvero lo sa il server
  function subUrl(s) {
    return s.url + (st.transcoding ? '?offset=' + (st.offset + st.late).toFixed(1) + (st.vcopy ? '&vcopy=1' : '') +
      (st.height ? '&height=' + st.height : '') : '');
  }

  function showSubs() {
    if (v.isAvplay) {          // lettore della TV: i sottotitoli li disegna avVideo
      v.subs(p.subs[st.sub] ? subUrl(p.subs[st.sub]) : '', { cache: 'no-store' });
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
      var src = subUrl(s);
      if (i === st.sub) t.default = true;
      v.appendChild(t);
      // App web: il server sta su un altro indirizzo e il browser rifiuta i sottotitoli
      // di un altro sito («Unsafe attempt to load URL»). Si scaricano a parte e il
      // <track> li legge da una copia locale (blob:), che e' dello stesso sito.
      if (CENTRAL && /^https?:/.test(src) && src.indexOf(location.origin + '/') !== 0) {
        var load = st.loadId;
        fetch(src, { cache: 'no-store' }).then(function (r) {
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

  // In pausa, o ci andra' (st.still) appena c'e' l'immagine: un video che si sta aprendo parte
  // muto e si ferma subito, cosi' si vede dove si e'
  function halted() { return v.paused || !!st.still; }
  function halt() {
    if (st.opening) st.still = v.muted = true; else v.pause();
  }
  function goOn() {
    if (gone()) { reopen(); return; }
    st.still = false;
    v.muted = !!prefs.muted;
    st.lastMove = Date.now();
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () { /* intanto si e' rimesso in pausa, o si e' riaperto */ });
  }

  // Apre (o riapre) il video al secondo 'at'. Nel file originale basta spostarsi;
  // in conversione il flusso riparte da li'. Se era in pausa ci resta (tranne con 'go')
  function load(at, go) {
    at = Math.max(0, Math.min(at, Math.max(0, dur() - 3)));
    if (gone()) { st.at = at; reopen(); return; }
    st.still = !go && !v.ended && !st.hold && (!!st.still || !st.opening && v.paused);
    // Le qualita' adattive arrivano a pezzi di 2 secondi: partendo dall'inizio del suo ne basta uno
    if (st.abr && !(st.loaded && loadedTo(at))) at = Math.floor(at / 2) * 2;
    clearTimeout(st.seekTimer);
    st.pending = null;
    st.at = at;
    st.late = 0;
    st.lastMove = Date.now();
    var id = ++st.loadId;
    st.lastLoad = Date.now();
    st.opening = st.opening || !st.loaded || st.transcoding;
    if (st.still && st.opening) v.muted = true;
    st.got = [];
    if (st.opening) showTime();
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
        var h = st.hls = new H(Object.assign({ maxBufferLength: 30, maxMaxBufferLength: 90, startPosition: at > 1 ? at : -1 },
          st.bw ? { abrEwmaDefaultEstimate: st.bw * 1e6 } : {}));
        // Si parte dalla prima dell'elenco, che il server sta gia' convertendo. (Di suo hls.js chiede
        // un pezzo a 480p solo per misurare la linea, e lo butta: due conversioni invece di una.)
        h.on(H.Events.MANIFEST_PARSED, function () { h.startLevel = h.firstLevel; });
        h.on(H.Events.ERROR, function (e, d) {
          if (!d || !d.fatal || player !== st || st.hls !== h) return;
          if (d.type === H.ErrorTypes.NETWORK_ERROR && !(d.response && d.response.code)) { recover(); return; }      // nessuna risposta
          if (d.type === H.ErrorTypes.NETWORK_ERROR && (st.hlsRetry = (st.hlsRetry || 0) + 1) <= 3) { h.startLoad(); return; }
          if (d.type === H.ErrorTypes.MEDIA_ERROR && !st.hlsMedia) { st.hlsMedia = true; h.recoverMediaError(); return; }
          abrFallback('hls.js ' + d.details + (d.response && d.response.code ? ' HTTP ' + d.response.code : ''));
        });
        h.on(H.Events.FRAG_LOADED, function () { st.hlsRetry = 0; if (player === st) showQuality(); });
        h.loadSource(abrUrl(id, at));
        h.attachMedia(v);
        tracks();
        v.defaultPlaybackRate = st.rate;
        v.playbackRate = st.rate;
        var pr2 = v.play();
        if (pr2 && pr2.catch) pr2.catch(function () { if (id === st.loadId && v.paused && st.opening) setNote('Premi Play per avviare'); });
      }).catch(function () { if (player === st && id === st.loadId) abrFallback(); });
      return;
    }
    if (st.abr && !st.loaded) {
      st.offset = 0;
      v.src = abrUrl(id, v.isAvplay ? 0 : at);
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
      // Il video copiato parte dal fotogramma chiave prima del punto chiesto, anche 10 secondi: quale
      // lo sa il server. Da li' si conta l'orario, che se no era avanti rispetto alla scena
      if (at > 0) {
        api('/keyframe/' + p.id + q).then(function (r) {
          if (player !== st || id !== st.loadId) return;
          st.late = at - r.start;
          st.offset = r.start;
          seek.value = shown();
          showTime();
        }, function () {});           // un server di prima: resta il punto chiesto
      }
      setNote(CONVERTING);
      // Smart TV (browser): se il flusso MP4 non parte entro 8 s si riprova in HLS (e la TV lo ricorda)
      if (TV_HLS && !HLS && !v.isAvplay) {
        setTimeout(function () {
          if (player === st && id === st.loadId && !st.fatal && v.readyState < 2 && useTvHls()) load(st.at);
        }, 8000);
      }
    } else if (!st.loaded) {
      v.src = p.url;
      st.indexed = p.mkv === false;       // l'indice degli altri file si legge all'apertura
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
    if (st.waitSrc === id || st.still && !st.opening) return;
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () { if (id === st.loadId && v.paused && st.opening) setNote('Premi Play per avviare'); });
  }

  // Salto: dalla barra si va subito. Coi tasti di solito se ne preme piu' d'uno: si aspetta che si
  // smetta e vale l'ultimo punto, se no ogni pressione farebbe ripartire la conversione sul PC
  // (dove il video e' gia' arrivato, e in casa nel file originale, si va subito anche con quelli).
  // Il primo salto in un MKV non va interrotto: Chrome intanto ne legge l'indice, e se lo perde,
  // per arrivare al punto si scarica tutto il film che c'e' in mezzo.
  function seekTo(t, keys) {
    t = Math.max(0, Math.min(t, Math.max(0, dur() - 3)));
    if (st.party && !st.partyQuiet) partyAct({ act: 'seek', pos: t, playing: !!st.hold || !halted() });
    clearTimeout(st.seekTimer);
    var file = !st.transcoding && !st.abr, limit = Date.now() + 6000;
    var ready = !st.opening && !st.transcoding && (file && hereReach() !== 'net' || loadedTo(t));
    st.pending = t;
    seek.value = t;
    (function go(wait) {
      if (!wait && file && !st.opening && !st.indexed && v.seeking && Date.now() < limit) wait = 100;
      if (wait) { st.seekTimer = setTimeout(go, wait); return; }
      if (st.opening) st.loaded = false;                      // si apre direttamente nel punto nuovo
      load(t);
    })(keys && !ready ? 450 : 0);
    showTime();
    checkMarks(t);
  }

  // «Salta intro», «Ricomincia dall'inizio»: ci si va per guardare, anche da fermo
  function playFrom(t) {
    if (halted()) action('toggle');
    seekTo(t);
  }

  // Il problema finisce nel registro del server («Problemi di riproduzione»)
  function playlog(error, next) {
    post('/playlog/' + p.id, {
      mode: (st.abr ? 'qualità automatica' : st.orig || !st.transcoding ? 'file originale' : 'conversione' + (st.vcopy ? ' (video copiato)' : '')) +
        (st.height ? ' ' + st.height + 'p' : '') + (v.isAvplay ? ' · lettore Samsung' : HLS ? ' · HLS' : ''),
      error: error, next: next, fatal: !next, at: Math.round(st.at || 0),
      device: UA.os + (UA.browser ? ' · ' + UA.browser : '') + (UA.model ? ' · ' + UA.model : '') + (TIZEN_VER ? ' · Tizen ' + TIZEN_VER : ''),
      screen: Math.round(screen.width * (window.devicePixelRatio || 1)) + 'x' + Math.round(screen.height * (window.devicePixelRatio || 1))
    }).catch(function () {});
  }

  // Il collegamento di prima non vale piu': il server risponde da un'altra parte, o e' caduto in
  // pausa, o dopo un'ora di pausa il suo indirizzo pubblico si e' spento (PUBLIC_IDLE nel server)
  function gone() { return st.stale || v.paused && Date.now() - st.pausedAt > 3600000; }

  // Allora si riapre tutto da capo, dal punto in cui si era: indirizzo, file, qualita' e conversione
  // si scelgono di nuovo. Guardando insieme il punto e' quello della sala (vedi playRoute)
  function reopen() {
    if (st.finding) return;
    st.finding = true;
    st.fatal = false;
    setNote(RECONNECT);
    (party ? Promise.resolve(null) : api('/play/' + p.id)).then(function (n) {
      if (player !== st) return;
      if (n) n.start = st.at;
      cache.pendingPlay = n;
      currentHash = '';                // la pagina e' la stessa, ma va rifatta
      stopPlayer();
      render();
    }).catch(function (e) {
      st.finding = false;
      if (player === st) stuck(e.message + '. Premi Play per riprovare.');
    });
  }
  st.moved = function () { st.stale = true; if (!halted()) reopen(); };

  // Fermo con un messaggio: al Play si riapre tutto
  function stuck(text) {
    st.fatal = st.stale = true;
    v.pause();
    setNote(text);
  }

  // Riapre il video dal punto in cui era: per quando si blocca o cade il collegamento.
  function recover(why) {
    if (st.finding) return;            // si sta gia' cercando il server
    if (v.paused && !v.ended && !st.opening) { st.stale = true; return; }      // in pausa: al Play
    if (why) playlog(why, 'riprova');
    if (st.recov >= 3) {
      playlog('fermo dopo 3 tentativi');
      stuck('Il video non riparte. Controlla che il PC sia acceso e il disco collegato, poi premi Play.');
      return;
    }
    st.recov++;
    st.recovAt = Date.now();
    st.loaded = false;
    setNote(RECONNECT);
    // Prima si guarda dove risponde il server: se e' da un'altra parte si riapre tutto
    st.finding = true;
    cLost();
    cReady().then(function () {
      st.finding = false;
      if (player !== st) return;
      if (st.stale) st.moved(); else load(st.at);
    }, function () {
      st.finding = false;
      st.recov = 3;
      if (player === st) recover();
    });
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

  // L'episodio dopo parte da solo? Non se l'hai spento, se ti vuoi fermare a fine video o se
  // nessuno tocca niente da ore: chi si e' addormentato non ritrova mezza serie «vista»
  function alone() { return Date.now() - handAt > ALONE_MS; }
  function autoNext() { return !!p.next && prefs.autoplay !== false && !st.sleepEnd && !alone(); }
  // Scheda dei titoli di coda: «Guarda i titoli» o «Episodio successivo», che parte
  // da solo dopo 10 s di video. Film e fine aspettano la scelta
  function showCard() {
    st.card = true;
    st.cardLeft = 10;
    card.hidden = false;
    card.classList.toggle('auto', autoNext());
    if (p.next && alone()) card.querySelector('small').textContent = 'Stai ancora guardando?';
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
    // Dopo «Salta intro» un video copiato riparte poco prima della fine: il pulsante non deve tornare
    var zone = skipZone(t === undefined ? pos() + st.late : t);
    if (t === undefined) t = pos();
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
        if ((m.marks_pending || m.recap_pending) && n < 30) fetchMarks(n + 1);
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
    // In avanti si conta dal punto chiesto prima: un video copiato riparte da piu' indietro, e un
    // salto corto resterebbe sempre li'
    seekTo(shown() + dir * size + (dir > 0 && st.pending === null && !st.opening ? st.late : 0), true);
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

  function openNext(id, resume) {
    return api('/play/' + id).then(function (n) {
      if (!resume) n.start = 0;
      // Insieme: l'episodio dopo vale per tutti
      if (st.party && party && party.code === st.party) {
        party.item = n.id; partySave();
        partyAct({ act: 'item', item: n.id, title: n.title, subtitle: n.subtitle || '', pos: n.start });
      }
      cache.pendingPlay = n; location.replace('#/play/' + n.id);
    });
  }
  function goTo(id, resume) {
    if (!id) return;
    report();
    st.done = true;
    if (st.card) hideCard();
    setIntro(false);
    openNext(id, resume).catch(function (e) { st.done = false; toast(e.message); });
  }
  function goNext() { goTo(p.next || (p.saga && p.saga.id)); }
  function sagaLabel() { return '«' + p.saga.title + '»' + (p.saga.year ? ' (' + p.saga.year + ')' : ''); }

  function setRate(r) {
    if (st.party) { toast('Guardando insieme la velocità è uguale per tutti'); return; }
    st.rate = r;
    v.defaultPlaybackRate = r;
    v.playbackRate = r;
    applyLook();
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
    if (st.abr) { st.audio = index; st.loaded = false; load(st.at); return; }     // la lingua la sceglie il PC
    // Lettore della TV sul file originale: cambia traccia da se', niente conversione
    if (v.isAvplay && !st.transcoding && v.selectAudio(index)) { st.audio = index; return; }
    st.audio = index;
    // La prima lingua si puo' leggere dal file originale; le altre le prepara il PC
    st.transcoding = viaPc();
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

  // La qualita' piu' alta che sta nella banda misurata (0 = originale)
  function pickRung(bw) {
    if (!bw) return st.height;
    var usable = bw * 1000 * 0.75;                          // kbit/s, con un po' di margine
    if (p.kbps ? p.kbps * 1.2 <= usable : usable >= 30000) return 0;
    for (var i = 1; i < LADDER.length; i++) if (RUNG_KBPS[LADDER[i]] <= usable) return LADDER[i];
    return 480;
  }

  // Imposta l'altezza e dice se serve riaprire il video (true)
  function setHeight(h) {
    if (h === st.height) return false;
    st.height = h;
    st.transcoding = viaPc();
    st.loaded = false;
    return true;
  }

  // Come mandare il video su una linea da 'bw' Mbit/s. Da fuori casa l'originale se ci passa con
  // margine, altrimenti l'elenco a piu' qualita'; in casa la qualita' piu' alta che ci sta.
  function fitLine(bw) {
    st.bw = bw;
    if (abrOk()) {
      st.orig = canOrig() && !st.origOff && bw * 1000 >= p.kbps * 1.5 + 2000;
      st.abr = !st.orig;
      st.transcoding = st.orig && viaPc();
    } else {
      st.transcoding = viaPc();
      setHeight(pickRung(bw));
    }
  }

  // La linea non regge piu' l'originale: la sua velocita' (Mbit/s) la dice il video arrivato negli
  // ultimi secondi (st.got, uno al secondo). Con prudenza: ripartire in basso e salire e' un attimo
  function arrived() {
    var n = st.got.length - 1;
    return p.kbps / 1000 * 0.6 * Math.min(1, Math.max(0.1, n > 1 ? (st.got[n] - st.got[0]) / n : 1));
  }

  // Auto: il video si ferma 3 volte in 40 secondi -> si misura di nuovo e si scende
  function noteStall() {
    // Originale online: alla seconda pausa in un minuto si passa alla qualita' adattiva
    if (st.orig && !v.paused && !v.seeking && Date.now() - st.lastLoad > 10000) {
      var t = Date.now();
      st.ostalls = (st.ostalls || []).filter(function (x) { return t - x < 60000; }).concat([t]);
      if (st.ostalls.length >= 2) {
        if (st.pick === 'orig') { st.pick = ''; toast('L\'originale si ferma troppo: torno alla qualità automatica'); }
        var at = pos();
        st.orig = false;
        st.origOff = true;
        st.bw = line.bw = arrived();
        if (abrOk()) { st.abr = true; st.transcoding = false; st.loaded = false; showQuality(); load(at); }
        else showQuality();
      }
      return;
    }
    if (st.abr || st.pick || v.paused || v.seeking || st.pending !== null) return;
    var now = Date.now();
    if (now - st.lastLoad < 10000) return;                  // appena (ri)aperto: normale che aspetti
    st.stalls = st.stalls.filter(function (t) { return now - t < 40000; });
    st.stalls.push(now);
    if (st.stalls.length < 3 || now - st.qcool < 20000) return;
    st.qcool = now;
    st.stalls = [];
    lineSpeed(true).then(function (bw) {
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
      st.abr ? 'Convertito sul PC, la qualità segue la connessione' : !st.transcoding ? 'Riproduzione diretta del file' :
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
          // La prima volta li sceglie BunkerPlex: il migliore che combacia con l'audio
          if (!had) { getSubs({ auto: true, lang: lang }); return; }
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
          rows.unshift({ value: -2, label: 'Il migliore, scelto in automatico', count: 'prova i più adatti e tiene il primo che combacia con l\'audio', stack: true });
          if (head) rows.unshift({ value: -3, label: 'Fonti', count: esc(head), stack: true, info: true });
          // Quelli scaricati sono sbagliati: si possono anche togliere del tutto
          if (had) rows.push({ value: -1, label: 'Togli quelli scaricati da internet', stack: true });
          choose(had ? 'Cambia i sottotitoli' : 'Scegli i sottotitoli', rows, cur >= 0 ? cur : null, function (i) {
            if (i === -3) return;
            if (i === -2) getSubs({ auto: true, lang: lang });
            else if (i === -1) dropSubs(lang); else if (i !== cur) getSubs(r.results[i]);
          });
        }, function (e) { toast(e.message); });
      });
  }

  function getSubs(s) {
    toast(s.auto ? 'Cerco il sottotitolo migliore e lo confronto con l\'audio…' : 'Scarico i sottotitoli…');
    post('/subs-online/' + p.id, s.auto ? { auto: true, lang: s.lang } :
      { file_id: s.file_id, lang: s.lang, release: s.release || '' }).then(function (r) {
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
      toast((s.auto ? 'Messo il migliore (per cambiarlo: Sottotitoli → Cambia o cerca altri). ' : '') +
        'Sottotitoli: ' + p.subs[st.sub].label +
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

  // Sottotitoli: quali (o nessuno), cercarne su internet e come si vedono.
  // Dal bottone «Sottotitoli» (tasto S) e dalle Opzioni.
  function subsMenu() {
    var list = [{ value: -1, label: 'Nessuno' }].concat(p.subs.map(function (s, i) {
      return { value: i, label: s.label };
    }));
    // Quelli da internet sono sbagliati, o ne servono altri: si cercano da qui
    if (p.subs_online) list.push({ value: -2, label: p.subs.some(function (s) { return s.online; }) ? 'Cambia o cerca altri su internet…' : 'Cerca su internet…' });
    if (p.subs.length) list.push({ value: -3, label: 'Stile dei sottotitoli…' });
    choose('Sottotitoli', list, st.sub, function (i) {
      if (i === -2) { findSubs(); return; }
      if (i === -3) { subStyle(); return; }
      st.sub = i; showSubs(); noteSub();
    });
  }

  // Dimensione, colore, sfondo e carattere: si vede subito e il menu resta aperto
  function subStyle() {
    var rows = Object.keys(SUB_STYLE).map(function (k) {
      return { value: k, label: SUB_STYLE[k].name, count: labelOf(SUB_STYLE[k].list, prefs[k] || '') };
    });
    var changed = Object.keys(SUB_STYLE).some(function (k) { return prefs[k]; });
    if (changed) rows.push({ value: 'reset', label: 'Come all\'inizio' });
    if (st.sub < 0) toast('Accendi dei sottotitoli per vedere come cambiano');
    choose('Stile dei sottotitoli', rows, null, function (k) {
      if (k === 'reset') {
        Object.keys(SUB_STYLE).forEach(function (x) { delete prefs[x]; });
        savePlayerPrefs(prefs); applyLook(); subStyle();
        return;
      }
      var o = SUB_STYLE[k];
      choose(o.name + ' dei sottotitoli', o.list.map(function (x) { return { value: x[0], label: x[1] }; }), prefs[k] || '', function (val) {
        if (val) prefs[k] = val; else delete prefs[k];
        savePlayerPrefs(prefs); applyLook(); subStyle();
      });
    });
  }

  // Gli episodi della serie, dalla stagione che si guarda: se ne sceglie un altro senza uscire
  function episodes() {
    api('/shows/' + p.show_id).then(function (s) {
      if (player !== st) return;
      (function list(x) {
        var rows = x.episodes.map(function (e) {
          return { value: e.id, label: e.episode + '. ' + e.title, count: e.offline ? esc(offWhy(e)) : e.watched ? 'visto' :
            e.position > 20 ? 'mancano ' + fmtDur(e.duration - e.position) : fmtDur(e.duration) };
        });
        if (s.seasons.length > 1) rows.push({ value: 0, label: 'Altre stagioni…' });
        choose(s.title + ' · ' + seasonName(x.season), rows, p.id, function (id) {
          if (id && id !== p.id) goTo(id, true);
          if (!id) pickSeason(s, x.season, function (n) { list(s.seasons.filter(function (y) { return y.season === n; })[0]); });
        });
      })(s.seasons.filter(function (x) { return x.episodes.some(function (e) { return e.id === p.id; }); })[0] || s.seasons[0]);
    }).catch(function (e) { toast(e.message); });
  }

  // Solo quello che serve durante la visione; cio' che si sceglie una volta sola sta in
  // «Preferenze». Niente doppioni dei bottoni (Successivo, Finestra, il tempo sulla barra).
  function menu() {
    var o = [];
    function add(label, value, fn) { o.push({ value: String(o.length), label: label, count: value, fn: fn }); }
    if (p.show_id) add('Episodi', undefined, episodes);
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
    if (p.subs.length || p.subs_online) add('Sottotitoli', st.sub >= 0 ? esc(p.subs[st.sub].label) : 'No', subsMenu);
    if (p.subs.length) add('Stile dei sottotitoli', undefined, subStyle);
    // Qualita': sempre automatica; fuori casa si puo' forzare per questa visione (se la
    // scelta automatica sbaglia). Non si ricorda: il video dopo riparte in automatico.
    if (!hereLocal(p) && (abrOk() || canOrig() || st.abr || st.orig)) {
      var picks = [{ value: '', label: 'Automatica' }];
      if (canOrig()) picks.push({ value: 'orig', label: 'Originale (serve una linea veloce)' });
      picks.push({ value: '720', label: '720p (linea lenta)' });
      add('Qualità', st.pick === 'orig' ? 'Originale' : st.pick === '720' ? '720p' : 'Automatica', function () {
        choose('Qualità di questa visione', picks, st.pick || '', setPick);
      });
    }
    add('Formato immagine', labelOf(FITS, prefs.fit || 'contain').split(' (')[0], function () {
      choose('Formato immagine', FITS.map(function (f) { return { value: f[0], label: f[1] }; }),
        prefs.fit || 'contain', function (f) { prefs.fit = f; savePlayerPrefs(prefs); applyLook(); });
    });
    if (!st.party) add('Velocità', st.rate === 1 ? 'Normale' : st.rate + '×', function () {
      choose('Velocità', SPEEDS.map(function (s) { return { value: s, label: s === 1 ? 'Normale' : s + '×' }; }), st.rate, setRate);
    });
    var left = st.sleepAt ? Math.max(1, Math.round((st.sleepAt - Date.now()) / 60000)) + ' min' : (st.sleepEnd ? 'a fine video' : 'No');
    add('Spegnimento automatico', left, function () {
      choose('Metti in pausa da solo dopo…', [{ value: 0, label: 'Mai' }].concat([15, 30, 45, 60, 90].map(function (m) {
        return { value: m, label: m + ' minuti' };
      })).concat([{ value: -1, label: 'Alla fine di questo video' }]), st.sleepEnd ? -1 : 0, function (m) {
        st.sleepEnd = m === -1;
        st.sleepAt = m > 0 ? Date.now() + m * 60000 : 0;
        toast(m > 0 ? 'Pausa automatica tra ' + m + ' minuti' : (m ? 'Mi fermo alla fine di questo video' : 'Spegnimento automatico disattivato'));
      });
    });
    add('Ricomincia dall\'inizio', undefined, function () { playFrom(0); });
    // Il film dopo nella collezione non ha un bottone (l'episodio successivo si')
    if (!p.next && p.saga) add('Film successivo della collezione', esc(p.saga.title), goNext);
    // La finestra sopra le altre ha il bottone solo su PC: sul telefono sta qui
    var pipBtn = root.querySelector('.ctl [data-p=pip]');
    if (pipBtn && !pipBtn.offsetParent) add('Finestra sopra le altre', undefined, togglePip);
    add('Preferenze', undefined, playerSettings);
    add('Informazioni sul video', undefined, info);
    openPicker('Opzioni', o, null, function (value) { o[+value].fn(); wake(); });
  }

  // Si scelgono una volta e valgono per tutti i video su questo dispositivo
  function playerSettings() {
    choose('Preferenze', [
      { value: 'step', label: 'Durata dei salti', count: '−' + steps()[0] + ' s / +' + steps()[1] + ' s' },
      { value: 'auto', label: 'Episodio successivo da solo', count: prefs.autoplay === false ? 'No' : 'Sì' }
    ], null, function (k) {
      if (k === 'step') {
        choose('Durata dei salti (frecce ← →)', Object.keys(SEEK_STEPS).map(function (x) {
          return { value: x, label: 'Indietro ' + SEEK_STEPS[x][0] + ' s · avanti ' + SEEK_STEPS[x][1] + ' s' };
        }), prefs.step || 'normal', function (x) { prefs.step = x; savePlayerPrefs(prefs); applyLook(); });
        return;
      }
      prefs.autoplay = prefs.autoplay === false;
      savePlayerPrefs(prefs);
      toast(prefs.autoplay ? 'A fine episodio parte il successivo' : 'A fine episodio si torna alla scheda');
    });
  }

  function action(name) {
    hand();
    wake();
    if (name === 'exit') history.back();
    else if (name === 'toggle') {
      var on = st.fatal || halted();
      if (on) goOn(); else halt();
      flash(on ? IC.play : IC.pause);
      if (st.party) partyAct({ act: on ? 'play' : 'pause', pos: pos() });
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
      castPick(p.id, shown(), function () { location.replace('#/cast'); });
    }
    else if (name === 'intro') { if (st.introOn) { setIntro(false); playFrom(st.skipEnd || p.intro_end); } }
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
    } else if (name === 'subs' && (p.subs.length || p.subs_online)) {
      subsMenu();
    }
  }

  v.addEventListener('error', function () {
    if (player !== st || !v.getAttribute('src')) return;
    var code = v.error ? v.error.code : 0;
    var early = v.currentTime < 1;
    var why = 'errore ' + code + (v.error && v.error.message ? ' ' + v.error.message : '');
    if (code === 2 || (!early && st.recov < 2)) {
      // Collegamento caduto (o intoppo a meta' video): si riprova dallo stesso punto
      setTimeout(function () { if (player === st) recover(why); }, 800);
    } else if (st.abr) {              // l'elenco adattivo non va: il percorso di sempre
      abrFallback(why);
    } else if (st.orig) {             // l'originale online non va: qualita' adattiva
      playlog(why, 'qualità automatica');
      st.orig = false;
      st.origOff = true;
      st.abr = abrOk();
      st.transcoding = !st.abr;
      st.loaded = false;
      showQuality();
      load(st.at);
    } else if (!st.transcoding) {     // il browser non legge il file: si passa alla conversione
      playlog(why, 'conversione');
      st.transcoding = true;
      st.forced = true;
      load(st.at);
    } else if (st.vcopy) {            // la copia del video non va: conversione completa
      playlog(why, 'conversione completa');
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
      playlog(why);
      stuck('Impossibile riprodurre questo video.');
      // Sulle smart TV: cosa si e' provato, per capire il perche' (anche da una foto)
      if (SMART_TV) {
        var tried = (v.isAvplay ? 'Lettore della TV: ' + avplayLog.slice(-8).join(' · ')
          : 'Browser' + (TIZEN_APP ? ' (lettore TV ' + (window.webapis ? (webapis.avplay ? 'spento' : 'assente') : 'non caricato') + ')' : '') +
            ' · ' + (HLS ? 'HLS' : 'MP4') + ' · errore ' + (v.error ? v.error.code + (v.error.message ? ' ' + v.error.message : '') : '?')) +
          ' · ' + (p.vcodec || '?') + ' ' + (p.bits || '') + ' bit / ' + (p.acodec || '?') + (TIZEN_VER ? ' · Tizen ' + TIZEN_VER : '');
        note.insertAdjacentHTML('beforeend', '<small style="display:block;margin-top:.6rem;opacity:.75;font-size:.8em">' + esc(tried) + '</small>');
      }
    }
  });
  v.addEventListener('seeking', busy);
  v.addEventListener('seeked', function () { st.indexed = true; if (v.paused) st.waiting = false; busy(); });
  v.addEventListener('playing', function () {
    st.opening = st.waiting = false;
    setNote('');
    pipPass(v);
    if (st.still) { v.pause(); st.still = false; v.muted = !!prefs.muted; return; }      // c'e' l'immagine: resta in pausa
    setToggle(false);
    wake();
  });
  v.addEventListener('waiting', function () { st.waiting = true; busy(); noteStall(); });
  v.addEventListener('canplay', function () {
    st.waiting = false;
    var t = note.textContent;
    if (t === LOADING || t === CONVERTING) setNote(''); else busy();
  });
  v.addEventListener('pause', function () { st.pausedAt = Date.now(); setToggle(true); root.classList.remove('idle'); report(); });
  v.addEventListener('progress', showBuffer);
  v.addEventListener('loadedmetadata', drawMarks);
  v.addEventListener('timeupdate', function () {
    if (v.currentTime > 0 && !v.seeking && st.pending === null) st.at = pos();
    if (!st.dragging && st.pending === null) seek.value = shown();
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
    if (st.card && autoNext()) {
      st.done = true;
      hideCard();
      openNext(p.next).catch(function () { history.back(); });
      return;
    }
    st.done = true;
    setIntro(false);
    if (st.card) hideCard();
    if (autoNext()) {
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
      partyEnd();              // insieme a qualcuno: gli altri vanno avanti
      v.pause();
      toast('Spegnimento automatico: video in pausa');
    }
    // Scheda dei titoli di coda: il riempimento conta solo mentre il video va
    if (st.card) card.classList.toggle('auto', autoNext());
    if (st.card && autoNext() && !st.done && !v.paused && modal.hidden) {
      st.cardLeft--;
      cardFill.style.transform = 'scaleX(' + (10 - st.cardLeft) / 10 + ')';
      if (st.cardLeft <= 0) goNext();
    }
    mediaPos(!halted(), dur(), shown(), st.rate);
    if (v.paused || v.ended || st.done || st.fatal || st.pending !== null || st.dragging) {
      if (v.paused && !st.dragging) showTime();    // in pausa l'ora di fine si sposta in avanti
      st.lastMove = now; st.lastT = v.currentTime;
      return;
    }
    st.got = st.got.concat(Math.max(v.currentTime, loadedTo(v.currentTime))).slice(-10);
    if (v.currentTime !== st.lastT) {
      st.lastT = v.currentTime; st.lastMove = now;
      if (st.recov && now - st.recovAt > 30000) st.recov = 0;
      return;
    }
    if (now - st.lastMove > 3000 && !note.textContent) setNote(LOADING);
    // Fermo da 5 secondi: il server risponde ancora li'? (Se e' da un'altra parte il video si riapre)
    if (now - st.lastMove > 5000 && st.looked !== st.lastMove) { st.looked = st.lastMove; cLost(); }
    if (now - st.lastMove > (st.transcoding ? 25000 : 15000)) recover();
  }, 1000);

  mediaKeys({ title: p.title, artist: p.subtitle || '', poster: p.poster }, {
    play: function () { if (halted()) action('toggle'); },
    pause: function () { if (!halted()) action('toggle'); },
    seekbackward: function () { action('back'); },
    seekforward: function () { action('fwd'); },
    seekto: function (d) { if (d && typeof d.seekTime === 'number') seekTo(d.seekTime); },
    nexttrack: p.next ? goNext : null
  });

  // (in pausa col telefono in tasca no: nessuno sta guardando)
  st.timer = setInterval(function () { if (!document.hidden || !v.paused) report(); }, 10000);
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
    else if (k === 'MediaPlay') { if (halted()) action('toggle'); else wake(); }
    else if (k === 'MediaPause') { if (!halted()) action('toggle'); else wake(); }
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
    else if (k === 'i' && (skipZone(pos()) || p.intro_end > 0)) { playFrom((skipZone(pos()) || { end: p.intro_end }).end); wake(); }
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
  // Sottotitoli del file ancora da preparare: si chiedono al PC a video partito (rilegge tutto il
  // file) e compaiono appena pronti
  if (p.esubs_pending) (function waitEsubs(n) {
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
    }, n ? 15000 : 3000);
  })(0);
  // La lingua ricordata per questa serie o saga: si parte gia' con quella (il server dice le
  // tracce col video, da 3.107). Il lettore della TV la cambia da se', dopo la partenza.
  if (p.audios && !v.isAvplay) {
    st.audios = p.audios;
    st.audio = was.id === p.id ? was.audio : Math.max(0, rememberedAudio());
  }
  // Si parte subito quando la velocita' della linea non serve a decidere: in casa (tranne un file
  // molto pesante su un Wi-Fi che potrebbe non reggerlo), o se l'originale qui non si legge
  if (lineNow() || (abrOk() ? !canOrig() : hereReach() !== 'net' && p.kbps < 20000)) begin(lineNow());
  else { setNote(LOADING); lineSpeed().then(begin); }
  function begin(bw) {
    if (player !== st) return;
    fitLine(bw);
    showQuality();
    load(p.start || 0);
    if (st.audio > 0) toast('Audio: ' + st.audios[st.audio].label);
  }
  showQuality();
  // Con l'elenco HLS letto dal lettore del dispositivo (Safari, TV) la velocita' non si
  // vede: una misura leggera poco dopo la partenza, solo per il riquadro della qualita'
  setTimeout(function () {
    if (player !== st || st.bw || st.hls || hereLocal(p)) return;
    lineSpeed().then(function (bw) { if (player === st && bw) { st.bw = bw; showQuality(); } });
  }, 6000);
  wake();
  if (p.marks_pending || p.recap_pending) fetchMarks(1);
  // Le lingue disponibili: servono solo al menu, quindi si chiedono senza far aspettare il video
  if (!st.audios.length) api('/tracks/' + p.id).then(function (t) {
    if (player !== st) return;
    st.audios = t.audio || [];
    var ai = rememberedAudio();
    if (ai >= 0 && ai !== st.audio) { setAudio(ai); toast('Audio: ' + st.audios[ai].label); }
  }).catch(function () {});

  // «Trasmetti»: sulla TV Samsung con l'app (o nel browser della TV) questo player si
  // fa vivo col server come quello dell'app Android: dice a che punto e', con lingue,
  // sottotitoli e volume, e prende i comandi dal telefono.
  if (castId && !APP) {
    var castBody = function (state) {
      var ai = 0;
      for (var i = 0; i < st.audios.length; i++) if (st.audios[i].index === st.audio) ai = i;
      return { id: castId, name: tvName(), ip: tvLanIp(), source: 'player', item: p.id, title: p.title, subtitle: p.subtitle || '',
        state: state || (!st.loaded ? 'loading' : halted() ? 'paused' : 'playing'),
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
      hand();
      wake();
      if (c.cmd === 'pause') { if (!halted()) action('toggle'); }
      else if (c.cmd === 'play') { if (halted()) action('toggle'); }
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
  // Guardare insieme: ogni secondo e mezzo si dice alla sala dove si e', e ci si mette come lei:
  // stesso episodio, play o pausa, stesso punto
  if (party && String(party.item) === String(p.id)) {
    st.party = party.code;
    var pill = document.createElement('span');
    pill.className = 'pparty';
    pill.hidden = true;
    root.querySelector('.top').insertBefore(pill, endsEl);
    // room: la sala all'ultima risposta. lag: quanto ci mette qui il video a ripartire da un altro
    // punto. Per raggiungere gli altri si mira piu' avanti di tanto; chi e' pronto prima li aspetta
    var room = null, lag = 2, aimAt = Date.now(), aimed = false, waitT = 0, stillAt = -1, went = 0;
    var there = function () { return room.pos + (room.runs ? (Date.now() - room.at) / 1000 : 0); };
    // Quanto si e' lontani da un punto. Un video copiato non ci arriva preciso: vale anche quello chiesto
    var away = function (t) { return Math.min(Math.abs(t - pos()), Math.abs(t - pos() - st.late)); };
    v.addEventListener('playing', function () {
      if (!aimAt || partyBusy) return;
      if (aimed) lag = Math.min(15, (Date.now() - aimAt) / 1000);
      aimAt = 0;
      var early = room && room.runs ? pos() - there() : 0;
      if (early < .2 || early > 15) return;
      st.hold = true;
      v.pause();
      setNote('Mi metto pari con gli altri…');
      waitT = setTimeout(function () { waitT = 0; st.hold = false; if (player === st && v.paused) v.play(); }, early * 1000);
    });
    // Un filo piu' svelto o piu' piano: le piccole differenze si recuperano senza perdere una battuta
    var pace = function (k) { if (v.playbackRate !== st.rate * k) v.playbackRate = st.rate * k; };
    var follow = function (r) {
      var fresh = r.ver > party.ver;
      if (fresh) {
        party.ver = r.ver; party.item = r.item; partySave();
        if (r.by !== party.me) { toast(r.by_name + ' ' + partyVerb(r)); wake(); }
        clearTimeout(waitT); waitT = 0; st.hold = false;
      }
      if (r.item !== p.id) {
        // Un altro episodio per tutti: lo si apre qui, dal punto della sala
        if (went === r.ver) return;
        went = r.ver;
        report(); st.done = true;
        api('/play/' + r.item).then(function (n) {
          if (player !== st) return;
          n.start = r.pos; cache.pendingPlay = n; location.replace('#/play/' + n.id);
        }).catch(function (e) { toast(e.message); });
        return;
      }
      if (waitT || st.done || st.fatal || !st.loaded || st.pending !== null) return;
      if (!r.playing) {
        aimAt = 0;
        if (!halted()) { halt(); if (fresh) flash(IC.pause); }
        // Sullo stesso fotogramma (un video convertito va riaperto: solo se il punto e' un altro)
        if (r.pos !== stillAt && away(r.pos) > (st.transcoding ? 3 : .3)) {
          stillAt = r.pos;
          if (st.transcoding) load(r.pos); else v.currentTime = r.pos;
        }
        return;
      }
      stillAt = -1;
      if (halted()) { goOn(); if (fresh) flash(IC.play); }
      if (r.lead) { pace(1); return; }               // l'orologio della sala segue questo video
      if (aimAt && !fresh) return;                   // si sta ancora aprendo
      var gap = there() - pos(), far = Math.abs(gap);
      var here = !st.transcoding && loadedTo(there()) > there() + 1;
      // Oltre 3 secondi un salto: subito dopo un comando o appena aperto, poi al massimo ogni 12 secondi
      if (away(there()) > 3 && (fresh || here || !aimed || Date.now() - st.lastLoad > 12000)) {
        if (!here) { aimAt = Date.now(); aimed = true; }
        st.partyQuiet = true;
        seekTo(there() + (here || !room.runs ? 0 : lag));
        st.partyQuiet = false;
      } else if (far < .15) pace(1);
      else if (far > .4) pace(gap > 0 ? 1.05 : .95);
    };
    (function tick() {
      if (player !== st) return;
      if (!party || party.code !== st.party) { st.party = null; pace(1); return; }
      var sent = Date.now();
      var state = halted() && st.loaded && st.pending === null ? 'paused'
        : !st.loaded || st.pending !== null || v.readyState < 3 ? 'loading' : 'playing';
      cloud('POST', '/party/' + party.code + '/tick', { item: p.id, pos: pos(), state: state, ver: party.ver }).then(function (r) {
        if (player !== st || !party) return;
        var names = partyPeople(r);
        pill.hidden = !names.length;
        pill.textContent = 'Insieme a ' + names.join(', ');
        if (!partyBusy && r.ver >= party.ver) {
          room = { pos: r.pos, runs: r.playing && !r.hold, at: (sent + Date.now()) / 2 };
          follow(r);
        }
        setTimeout(tick, 1500);
      }, function (e) {
        pace(1);
        if (e.status === 403 || e.status === 404) { pill.hidden = true; partyEnd('La visione insieme è finita'); return; }
        setTimeout(tick, 4000);
      });
    })();
  }
}

function stopPlayer() {
  if (!player) return;
  var st = player, goesOn = /^#\/play\//.test(location.hash);      // un altro episodio, o si esce?
  player = null;
  sitting = goesOn ? { id: st.id, rate: st.rate, sleepAt: st.sleepAt, audio: st.audio, sub: st.subLabel() } : null;
  castMedia.sig = '';           // se c'e' una TV collegata si riprende i comandi
  mediaKeys();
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
  var drop = function () {
    if (st.hls) { try { st.hls.destroy(); } catch (e) { /* niente */ } st.hls = null; }
    try { st.v.removeAttribute('src'); st.v.load(); } catch (e) { /* niente */ }
    if (st.v.destroy) st.v.destroy();
  };
  var pip = document.pictureInPictureElement;
  st.v.pause();
  if (goesOn && pip && pip === st.v) {
    pipLeft = { v: st.v, drop: drop };
    if (st.hls) st.hls.stopLoad();
  } else drop();
  if (!goesOn && pip) document.exitPictureInPicture().catch(function () {});
  if (!goesOn && document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
  document.body.classList.remove('playing');
}
