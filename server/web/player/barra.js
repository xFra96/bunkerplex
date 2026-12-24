  // ---- Il tempo, la barra, i simboli sullo schermo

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

  // Tacche sulla barra: i capitoli del file, inizio e fine della sigla, inizio dei titoli di coda
  function drawMarks() {
    all('.rail .cut').forEach(function (c) { c.parentNode.removeChild(c); });
    var d = dur();
    if (!d) return;
    p.chapters.map(function (c) { return c[0]; }).concat([p.intro_end > 0 && p.intro_start > 1 ? p.intro_start : 0, p.intro_end,
     p.recap_end > 0 && p.recap_start > 1 ? p.recap_start : 0, p.recap_end, p.credits]).forEach(function (t) {
      if (t > 0 && t < d) railEl.insertAdjacentHTML('beforeend', '<i class="cut" style="left:' + (t / d * 100) + '%"></i>');
    });
  }
  function partName(t) {
    if (p.intro_end > 0 && t >= p.intro_start && t < p.intro_end) return 'Sigla';
    if (p.recap_end > 0 && t >= p.recap_start && t < p.recap_end) return 'Riassunto';
    if (p.credits > 0 && t >= p.credits) return 'Titoli di coda';
    return chapterName(chapterAt(t));
  }
  // Il capitolo di quel punto (-1: nessuno)
  function chapterAt(t) {
    var i = p.chapters.length - 1;
    while (i >= 0 && p.chapters[i][0] > t) i--;
    return i;
  }
  function chapterName(i) { return i < 0 ? '' : p.chapters[i][1] || 'Capitolo ' + (i + 1); }
  function showTip(f) {
    var t = f * dur(), name = partName(t);
    tipEl.lastChild.innerHTML = esc(fmtTime(t)) + (name ? '<small>' + esc(name) + '</small>' : '');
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
