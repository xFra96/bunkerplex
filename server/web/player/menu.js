  // ---- «Opzioni»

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
