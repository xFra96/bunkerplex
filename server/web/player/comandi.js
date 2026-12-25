  // ---- I comandi: dito, mouse, tastiera, telecomando

  function wake() {
    root.classList.remove('idle');
    clearTimeout(st.idle);
    // Mentre si sceglie un bottone col telecomando, o il mouse e' sopra i comandi, restano visibili
    st.idle = setTimeout(function () { if (!v.paused && modal.hidden && !st.nav && !st.over) root.classList.add('idle'); }, 3200);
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

  // La puntata dopo sta per partire: intanto si chiede com'e' e, dove il video lo legge hls.js, se ne scarica l'inizio
  function readyNext() {
    if (st.next || !autoNext()) return;
    var x = st.next = { id: p.next, play: api('/play/' + p.next) };
    Promise.all([x.play, st.hls && !st.pick && hlsJs()]).then(function (r) {
      var n = r[0], H = r[1];
      if (!H || !n.abr || st.next !== x) return;
      x.audio = startTracks(n).audio;
      x.onPc = newName();
      x.hls = openHls(H, abrUrl(n.abr, '/' + x.onPc + '-1', x.audio, 0.1), 0.1);
      x.hls.on(H.Events.ERROR, function (e, d) { if (d.fatal && st.next === x) dropNext(); });
    }).catch(function () {});
  }
  function dropNext() {
    var x = st.next;
    st.next = null;
    if (x && x.hls) { x.hls.destroy(); pcStop(x.onPc); }
  }
  // Al video n (la risposta di /play), con quello che se ne e' gia' scaricato
  function goInto(n) {
    if (st.next && st.next.id === n.id) { n.ready = st.next; st.next = null; }
    cache.pendingPlay = n;
    location.replace('#/play/' + n.id);
  }
  function openNext(id, resume) {
    var now = Date.now(), ask = function () { return api('/play/' + id); };
    return (st.next && st.next.id === id ? st.next.play.catch(ask) : ask()).then(function (n) {
      if (player !== st) return;             // intanto si e' usciti dal video
      n.pressed = now;
      if (!resume) n.start = 0;
      // Insieme: l'episodio dopo vale per tutti
      if (st.party && party && party.code === st.party) {
        party.item = n.id; partySave();
        partyAct({ act: 'item', item: n.id, title: n.title, subtitle: n.subtitle || '', pos: n.start });
      }
      goInto(n);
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
    st.audio = index;
    if (v.isAvplay && !st.transcoding && !st.abr) { v.selectAudio(index); return; }      // la cambia il lettore della TV
    // La prima lingua si puo' leggere dal file originale; le altre le prepara il PC
    if (!st.abr) st.transcoding = viaPc();
    st.loaded = false;
    load(st.at);
  }
  // Il lettore della TV non ci riesce: la lingua la prepara il PC
  v.addEventListener('nolang', function () {
    if (player !== st) return;
    st.transcoding = st.forced = true;
    load(st.at);
  });

  function togglePip() {
    (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture())
      .catch(function () { toast('Non disponibile in questo browser'); });
  }

  function action(name) {
    hand();
    wake();
    if (name === 'exit') goBack();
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
      else { report(true); st.done = true; hideCard(); goBack(); }    // «Fine»: visto, si esce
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
