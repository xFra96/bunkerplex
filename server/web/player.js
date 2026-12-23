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
  // La lingua audio scelta negli altri episodi della serie (o film della saga), -1 se non c'e'
  function rememberedAudio() { return memo.audio && st.audios.length > 1 ? memoAudio(st.audios, memo.audio) : -1; }
  // Se questo dispositivo sa decodificare il video originale (es. H.265), il PC lo
  // copia cosi' com'e' invece di ricodificarlo: quasi nessun lavoro per il processore.
  st.vcopy = v.isAvplay ? /^(h264|hevc|vp9|av1)$/.test(p.vcodec || '') : canDecode(v, p.vcodec, p.bits, p.quality === '4K');
  st.hlsId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  st.abr = false;
  document.body.classList.add('playing');

  // ---- Il resto, sempre dentro questa funzione: un file per argomento (cartella player/, elenco in interfaccia.py)
  //@player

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
