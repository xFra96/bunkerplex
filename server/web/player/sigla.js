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
    readyNext();
    st.card = true;
    st.cardLeft = 10;
    card.hidden = false;
    card.classList.toggle('auto', autoNext());
    if (p.next && alone()) card.querySelector('small').textContent = 'Stai ancora guardando?';
    cardFill.style.transform = 'scaleX(0)';
    if (st.nav) leaveRow();
    // Con una scena nei titoli il pulsante pronto e' «Guarda i titoli di coda»
    card.querySelector(p.stinger ? '.pcb' : '.go').focus();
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
