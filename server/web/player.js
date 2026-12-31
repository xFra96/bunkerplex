// ---- Il registro dei video, sul server -------------------------------------------------
// Una riga che non arriva, perche' il server non risponde, parte con la prossima (o al prossimo video):
// se no proprio delle fermate piu' lunghe non resterebbe scritto niente
var untold = [];
function tellServer(path, row) {
  if (path) untold.push({ sid: C.sid, path: path, row: row, at: Date.now() });
  untold.splice(0).forEach(function (x) {
    if (x.sid !== C.sid) return;                 // (intanto si e' aperto un altro server)
    x.row.late = Math.round((Date.now() - x.at) / 1000);
    post(x.path, x.row).catch(function (e) { if (e.net) untold.push(x); });
  });
}

// ---- Velocita' della linea fino al server aperto ------------------------------------
// Si misura in sottofondo appena aperto un server da fuori casa (e quando si torna nell'app) e vale mezz'ora,
// o finche' il dispositivo non cambia rete: quando si preme Play si sa gia' se ci passa il file originale.
// Poi la dice il video che arriva: la puntata dopo parte senza misurarla di nuovo
var line = { base: null, at: 0, bw: 0, run: null };
function lineIs(bw, base) { line.base = base || C.base; line.at = Date.now(); line.bw = bw; }
function lineNow() { return line.base === C.base && Date.now() - line.at < 30 * 60000 ? line.bw : 0; }     // Mbit/s (0: non si sa)
function lineSpeed(again) {
  if (!again && lineNow()) return Promise.resolve(line.bw);
  if (!line.run) {
    var base = C.base;
    line.run = measureBw().then(function (bw) {
      line.run = null;
      if (bw) lineIs(bw, base);
      return bw;
    });
  }
  return line.run;
}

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
      // In 2,5 secondi e' arrivato poco o niente: la linea si sa com'e', lentissima
      var least = performance.now() - t0 > 2400 ? Math.max(0.1, got * 8 / 1e6 / 2.5) : 0;
      resolve(sec > 0.01 ? (got - half.got) * 8 / 1e6 / sec : least);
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

// Da fuori casa la linea e il lettore delle qualita' adattive sono gia' pronti quando si preme Play. Aperto
// un server si aspetta un attimo, per non rallentare la Home; tornando nell'app la pagina c'e' gia'.
function canPrepare() { return hereReach() === 'net' && !(navigator.connection && navigator.connection.saveData); }
function warmPlayer(wait) {
  var base = C.base;
  if (canPrepare()) setTimeout(function () {
    if (C.base !== base || player) return;
    lineSpeed();
    if (hlsJsOk() && !nativeHls()) hlsJs().catch(function () {});
  }, wait);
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
    p.browser_direct = p.orig_ok !== false && avplayDirect(p);
  }
  // Safari e Firefox non aprono gli MKV: lo si sa prima, senza provarci a vuoto (Chrome li apre anche quando non lo dice)
  if (p.mkv && (UA.safari || UA.browser === 'Firefox') && !v.canPlayType('video/x-matroska')) p.browser_direct = false;
  var all = function (sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)); };
  var prefs = playerPrefs();
  var LOADING = 'Caricamento…', CONVERTING = 'Conversione in corso…', RECONNECT = 'Riprendo il collegamento…';
  var was = sitting || { rate: 1, sleepAt: 0 };
  var st = {
    id: p.id, v: v, offset: 0, late: 0, transcoding: !p.browser_direct, loaded: false, dragging: false, sub: -1, done: false,
    audio: 0, audios: p.audios || [], rate: was.rate, at: p.start || 0, pending: null, loadId: 0,
    height: 0, bw: 0, got: [], stalls: [], ostalls: [], qcool: 0, lastLoad: 0, opening: true,
    lastT: -1, lastMove: Date.now(), recov: 0, recovAt: 0, fatal: false, endAt: null, sleepAt: was.sleepAt, sleepEnd: false,
    introOn: false, introOff: false, card: false, cardOff: false, cardLeft: 10
  };
  p.intro_start = p.intro_start || 0; p.intro_end = p.intro_end || 0; p.credits = p.credits || 0;
  p.recap_start = p.recap_start || 0; p.recap_end = p.recap_end || 0;
  p.chapters = p.chapters || [];                       // (un server di prima non li dice)
  st.subLabel = function () { return st.sub >= 0 ? p.subs[st.sub].label : ''; };
  // Lingua e sottotitoli: si parte gia' con quelli giusti. Lo stesso titolo riaperto (vedi reopen) tiene i suoi
  var from = startTracks(p);
  st.audio = was.id === p.id ? was.audio : from.audio;
  // L'inizio e' gia' pronto (anticipo.js): vale se si parte da li', nella stessa lingua
  if (p.ready) {
    st.hls = p.ready.hls || null;
    st.onPc = p.ready.onPc;
    st.way = 'abr';
    st.kept = pieceAt(st.at) === p.ready.at && p.ready.audio === st.audio;
  }
  st.sub = was.id === p.id ? p.subs.map(function (s) { return s.label; }).indexOf(was.sub) : from.sub;
  if (from.missing && p.subs_online) {
    setTimeout(function () {
      if (player === st) toast('Sottotitoli in ' + (from.missing.name || from.missing.lang) + ' non presenti: li trovi su internet dal menu');
    }, 2500);
  }
  // Se questo dispositivo sa decodificare il video originale (es. H.265), il PC lo
  // copia cosi' com'e' invece di ricodificarlo: quasi nessun lavoro per il processore.
  st.vcopy = v.isAvplay ? /^(h264|hevc|vp9|av1)$/.test(p.vcodec || '') : canDecode(v, p.vcodec, p.bits, p.quality === '4K');
  st.abr = false;
  document.body.classList.add('playing');

  // ---- Il resto, sempre dentro questa funzione: un file per argomento (cartella player/, elenco in interfaccia.py)
  //@player

  // Un errore: il file, che questo dispositivo non sa leggere, o il collegamento, caduto proprio allora?
  // Il browser non lo dice (all'apertura sono lo stesso errore). Se il server non risponde e' il
  // collegamento. Se risponde si riprova una volta, due se in questo modo il video si era gia' visto,
  // e solo dopo si cambia modo
  v.addEventListener('error', function () {
    if (player !== st || !v.getAttribute('src')) return;
    // Con l'errore Chrome mette anche in pausa, ma non l'ha chiesto nessuno: se andava, si riapre andando
    if (st.going) { st.opening = true; st.loaded = false; }
    var id = st.loadId, code = v.error ? v.error.code : 0;
    var why = 'errore ' + code + (v.error && v.error.message ? ' ' + v.error.message : '');
    var same = function () { return player === st && id === st.loadId; };
    cProbe(C.base, C.sid, 3500).then(function () {
      if (code !== 2 && st.recov >= (st.seen === st.way ? 2 : 1)) { if (same()) unreadable(why); return; }
      setTimeout(function () { if (same()) recover(why); }, st.recov * 800);
    }, function () { if (same()) recover(why, true); });
  });
  // In questo modo il video qui non si legge: si passa al prossimo
  function unreadable(why) {
    if (st.abr) {                     // l'elenco adattivo non va: il percorso di sempre
      abrFallback(why);
    } else if (st.orig) {             // l'originale online non va: qualita' adattiva
      playlog(why, 'qualità automatica');
      st.forced = true;
      leaveOrig(st.bw, st.at);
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
  }
  v.addEventListener('seeking', busy);
  v.addEventListener('seeked', function () { st.indexed = true; if (v.paused) st.waiting = false; busy(); });
  v.addEventListener('playing', function () {
    st.opening = st.waiting = false;
    st.going = true;
    st.seen = st.way;
    started();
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
  v.addEventListener('pause', function () { st.going = false; st.pausedAt = Date.now(); setToggle(true); root.classList.remove('idle'); report(); });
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
      recover('flusso finito prima del film');
      return;
    }
    report(true);
    // Scheda dei titoli di coda ancora aperta: si va dritti al prossimo episodio
    if (st.card && autoNext()) {
      st.done = true;
      hideCard();
      openNext(p.next).catch(function () { goBack(); });
      return;
    }
    st.done = true;
    setIntro(false);
    if (st.card) hideCard();
    if (autoNext()) {
      // Conto alla rovescia: il prossimo episodio parte da solo, ma si puo' fermare
      readyNext();
      var left = 10;
      var startNext = function () {
        clearInterval(st.countdown);
        openNext(p.next).catch(function () { goBack(); });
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
        if (answer === 'go') startNext(); else if (answer === 'no') goBack();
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
        if (answer !== 'go') { goBack(); return; }
        openNext(p.saga.id).catch(function () { goBack(); });
      });
    } else goBack();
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
    if (st.castSee) st.castSee();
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
    // In pausa da un'ora, da fuori casa: l'indirizzo pubblico si spegne. Da solo il browser continuerebbe
    // a cercarlo, e poi se lo ricorderebbe «inesistente» (vedi cWake). Al Play si riapre tutto
    if (asleep() && hereReach() === 'net' && v.getAttribute('src')) { dropHls(); v.removeAttribute('src'); v.load(); }
    pieceLate();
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
    var still = now - st.lastMove;
    if (still > 3000 && !note.textContent) setNote(LOADING);
    // Fermo da 5 secondi: il server risponde ancora li'? (Se e' da un'altra parte il video si riapre)
    if (still > 5000 && st.looked !== st.lastMove) { st.looked = st.lastMove; cLost(); }
    // Mai partito in questo modo, e un altro c'e': certi lettori restano fermi senza dare errore (un iPad, 29/12/2026).
    // L'originale online si lascia subito, la qualita' automatica parte prima; gli altri si riprovano una volta
    var other = st.seen !== st.way && (st.orig || st.recov && (st.abr || !st.transcoding || st.vcopy));
    if (still > (other && st.orig ? 12000 : st.transcoding || st.abr ? 25000 : 15000)) {
      (other ? unreadable : recover)('Fermo da ' + Math.round(still / 1000) + ' s' + waitsFor());
    }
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
  st.freePc = freePc;
  st.dropNext = dropNext;
  player = st;
  applyLook();
  setToggle(false);
  drawMarks();
  // Si parte subito quando la velocita' della linea non serve a decidere: in casa (tranne un file
  // molto pesante su un Wi-Fi che potrebbe non reggerlo), o se l'originale qui non si legge
  if (lineNow() || (abrOk() ? !canOrig() : hereReach() !== 'net' && p.kbps < 20000)) begin(lineNow());
  else { setNote(LOADING); lineSpeed().then(begin); }
  function begin(bw) {
    if (player !== st) return;
    fitLine(bw);
    showQuality();
    load(p.start || 0);
    if (st.audio !== (p.audio || 0)) toast('Audio: ' + st.audios[st.audio].label);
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
  // Un server di prima della 3.107 le lingue non le dice col video: si chiedono, senza farlo aspettare
  if (!p.audios) api('/tracks/' + p.id).then(function (t) {
    if (player !== st) return;
    st.audios = p.audios = t.audio || [];
    var ai = startTracks(p).audio;
    if (ai !== st.audio) { setAudio(ai); toast('Audio: ' + st.audios[ai].label); }
  }).catch(function () {});

  // «Trasmetti»: sulla TV Samsung con l'app (o nel browser della TV) questo player si
  // fa vivo col server come quello dell'app Android: dice a che punto e', con lingue,
  // sottotitoli e volume, e prende i comandi dal telefono.
  if (castId && !APP) {
    var castBody = function (state) {
      return { id: castId, name: tvName(), ip: tvLanIp(), source: 'player', item: p.id, title: p.title, subtitle: p.subtitle || '',
        state: state || (!st.loaded ? 'loading' : halted() ? 'paused' : 'playing'),
        position: pos(), duration: dur(), audio: st.audio, sub: st.sub, volume: Math.round((v.muted ? 0 : v.volume) * 100),
        audios: st.audios.map(function (a) { return a.label; }), subs: p.subs.map(function (x) { return x.label; }) };
    };
    var castSid = C.sid;
    st.castStop = function () {
      if (castHome()) post('/cast/app/poll', Object.assign(castBody('stopped'), { wait: 0 })).catch(function () {});
      if (acctTvOk()) cloud('POST', '/cast/tv', Object.assign(castBody('stopped'), { sid: castSid })).catch(function () {});
    };
    // Anche col servizio account: i telefoni dello stesso account la comandano da ovunque. La chiamata
    // aspetta i comandi; se intanto qui cambia qualcosa (castSee) se ne fa una nuova: vale l'ultima
    if (acctTvOk()) {
      var told;
      var acctLink = function () {
        if (player !== st) return;
        var me = told = castBody(), t0 = me.at = Date.now();
        var again = function (ms) { setTimeout(function () { if (told === me) acctLink(); }, ms); };
        cloud('POST', '/cast/tv?wait=15', Object.assign({ sid: castSid }, me)).then(function (r) {
          if (player !== st) return;
          r.commands.forEach(castCmd);
          again(askAgain(t0, 1500));
        }, function () { again(5000); });
      };
      st.castSee = function () {
        var me = castBody(), there = told.position + (told.state === 'playing' ? (Date.now() - told.at) / 1000 * (st.rate || 1) : 0);
        if (Math.abs(me.position - there) > 3 || ['state', 'audio', 'sub', 'volume', 'audios', 'subs'].some(function (k) {
          return String(me[k]) !== String(told[k]);
        })) acctLink();
      };
      acctLink();
    }
    (function link() {
      if (player !== st || !castHome()) return;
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
      else if (c.cmd === 'stop') goBack();
      else if (c.cmd === 'load') { play.at = 0; play(c.item, false, c.at); }
      else if (c.cmd === 'audio' && st.audios[c.i]) { keepAudio(p, c.i); setAudio(c.i); toast('Audio: ' + st.audios[c.i].label); }
      else if (c.cmd === 'sub') {
        st.sub = c.i >= 0 && c.i < p.subs.length ? c.i : -1;
        showSubs();
        keepSub(p, st.sub);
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
    var wait = function (least) {
      var early = room && room.runs ? pos() - there() : 0;
      if (early < least || early > 15) return;
      st.hold = true;
      v.pause();
      setNote('Mi metto pari con gli altri…');
      waitT = setTimeout(function () { waitT = 0; st.hold = false; if (player === st && v.paused) v.play(); }, early * 1000);
    };
    v.addEventListener('playing', function () {
      if (!aimAt) return;
      if (aimed) lag = Math.min(15, (Date.now() - aimAt) / 1000);
      aimAt = 0;
      if (!partyBusy) wait(.2);      // (se no dove sono gli altri lo dice la prossima risposta)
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
          n.start = r.pos;
          goInto(n);
        }).catch(function (e) { toast(e.message); });
        return;
      }
      // Qui era finito, ma qualcuno e' tornato indietro: niente prossimo episodio, si riprende con lui
      if (fresh && v.ended) { if (modalState && modalState.countdown) closeModal(true); notOver(); }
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
      var gap = there() - pos(), here = !st.transcoding && loadedTo(there()) > there() + 1;
      // Chi e' indietro salta avanti se quel punto e' gia' arrivato. Oltre 3 secondi si salta comunque: subito
      // dopo un comando o appena aperto, poi al massimo ogni 12 secondi. Se no chi e' indietro (un video
      // convertito, che per saltare va riaperto) va piu' svelto, e chi e' avanti aspetta
      if (here && gap > 1.5 || away(there()) > 3 && (fresh || here || !aimed || Date.now() - st.lastLoad > 12000)) {
        if (!here) { aimAt = Date.now(); aimed = true; }
        st.partyQuiet = true;
        seekTo(there() + (here || !room.runs ? 0 : lag));
        st.partyQuiet = false;
      } else {
        if (gap > 1.2) pace(1.25); else if (Math.abs(gap) > .4) pace(gap > 0 ? 1.05 : .95); else if (Math.abs(gap) < .15) pace(1);
        wait(1.2);
      }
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
        setTimeout(tick, 1500);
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
  st.freePc();
  st.dropNext();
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
