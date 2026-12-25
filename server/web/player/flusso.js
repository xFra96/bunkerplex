  // ---- Aprire il video, saltare, riaprirlo quando si ferma

  function pos() { return !v.getAttribute('src') ? st.at : st.transcoding ? st.offset + v.currentTime : v.currentTime; }

  // In pausa, o ci andra' (st.still) appena c'e' l'immagine: un video che si sta aprendo parte
  // muto e si ferma subito, cosi' si vede dove si e'
  function halted() { return v.paused || !!st.still; }
  function halt() {
    if (st.opening) st.still = v.muted = true; else v.pause();
  }
  // Era finito, ma non si va via: e' di nuovo in corso
  function notOver() { if (v.ended) st.done = false; }
  function goOn() {
    if (gone()) { reopen(); return; }
    notOver();
    st.still = false;
    v.muted = !!prefs.muted;
    st.lastMove = Date.now();
    var pr = v.play();
    if (pr && pr.catch) pr.catch(function () { /* intanto si e' rimesso in pausa, o si e' riaperto */ });
  }

  // hls.js, sopra il lettore del browser. Il primo pezzo lo scarica anche prima di avere un <video> (vedi readyNext)
  function openHls(H, url, at) {
    var h = new H({ maxBufferLength: 30, maxMaxBufferLength: 90, startPosition: at > 1 ? at : -1, preserveManualLevelOnError: true, startFragPrefetch: true });
    // Si parte dalla prima dell'elenco, che il server sta gia' convertendo; poi decide pieceIn (qualita.js)
    h.on(H.Events.MANIFEST_PARSED, function () { h.loadLevel = h.firstLevel; });
    h.loadSource(url);
    return h;
  }

  // Apre (o riapre) il video al secondo 'at'. Nel file originale basta spostarsi;
  // in conversione il flusso riparte da li'. Se era in pausa ci resta (tranne con 'go')
  function load(at, go) {
    at = Math.max(0, Math.min(at, Math.max(0, dur() - 3)));
    if (gone()) { st.at = at; reopen(); return; }
    st.still = !go && !v.ended && !st.hold && (!!st.still || !st.opening && v.paused);
    // Le qualita' adattive arrivano a pezzi di 2 secondi: partendo dall'inizio del suo ne basta uno. (Un decimo dopo:
    // il primo fotogramma puo' stare 4 centesimi piu' in la', e hls.js chiederebbe anche il pezzo prima)
    if (st.abr && !(st.loaded && loadedTo(at))) at = Math.floor(at / 2) * 2 + 0.1;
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
    if (!st.abr || !st.loaded && !st.kept) dropHls();
    st.kept = false;
    var way = st.abr ? 'abr' : st.transcoding ? 'pc' : 'file';
    if (way !== st.way) freePc();
    st.way = way;
    if (st.abr && !st.loaded && !nativeHls()) {
      // Chrome, Edge, Firefox sul computer: l'HLS lo legge hls.js (sopra il lettore del browser)
      st.offset = 0;
      st.loaded = true;
      setNote(LOADING);
      showQuality();
      hlsJs().then(function (H) {
        if (player !== st || id !== st.loadId) return;
        if (!H.isSupported()) throw new Error('hls');
        var h = st.hls = st.hls || openHls(H, abrUrl(p.abr, pcName(id), st.audio, at), at);
        h.on(H.Events.ERROR, function (e, d) {
          if (!d || !d.fatal || player !== st || st.hls !== h) return;
          if (d.type === H.ErrorTypes.NETWORK_ERROR && !(d.response && d.response.code)) { recover(); return; }      // nessuna risposta
          // Un pezzo si richiede. L'elenco no: hls.js non lo rilegge
          if (d.type === H.ErrorTypes.NETWORK_ERROR && !/^manifest/.test(d.details) && (st.hlsRetry = (st.hlsRetry || 0) + 1) <= 3) {
            h.startLoad();
            return;
          }
          if (d.type === H.ErrorTypes.MEDIA_ERROR && !st.hlsMedia) {
            var still = halted();
            st.hlsMedia = true;
            h.recoverMediaError();             // (svuota il lettore, e cosi' lo mette in pausa)
            if (!still) goOn();
            return;
          }
          abrFallback('hls.js ' + d.details + (d.response && d.response.code ? ' HTTP ' + d.response.code : ''));
        });
        h.on(H.Events.FRAG_LOADING, function (e, d) { st.piece = d.frag; });
        h.on(H.Events.FRAG_LOADED, function (e, d) {
          st.hlsRetry = 0;
          if (player !== st || st.hls !== h) return;
          pieceIn(h, d.frag);
          showQuality();
        });
        h.attachMedia(v);
        tracks();
        v.defaultPlaybackRate = st.rate;
        v.playbackRate = st.rate;
        begun(id, v.play());
      }).catch(function () { if (player === st && id === st.loadId) abrFallback(); });
      return;
    }
    if (st.abr && !st.loaded) {
      st.offset = 0;
      v.src = abrUrl(p.abr, pcName(id), st.audio, !v.isAvplay || v.startAt(at) ? at : 0);
      tracks();
      setNote(LOADING);
      v.addEventListener('loadedmetadata', function once() {
        v.removeEventListener('loadedmetadata', once);
        if (id === st.loadId && at > 1) v.currentTime = at;
      });
      showQuality();
    } else if (st.abr) {
      // Un punto non ancora arrivato e' comunque una conversione da capo: gia' con la qualita' giusta per la linea di adesso
      if (st.hls && st.load.ms && !loadedTo(at)) st.hls.loadLevel = best(st.hls);
      v.currentTime = at;
    } else if (st.transcoding) {
      st.offset = at;
      var q = '?start=' + at.toFixed(1) + (st.vcopy ? '&vcopy=1' : '') + (st.audio ? '&audio=' + st.audio : '') +
        (st.height ? '&height=' + st.height : '');
      // Safari (iPhone, iPad, Mac) non legge un MP4 senza lunghezza: lo stesso flusso in HLS
      var src = HLS || v.isAvplay ? p.transcode.replace('/api/transcode/', '/api/hls/') + pcName(id) + '/index.m3u8' + q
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
      if (v.isAvplay) v.startAt(at);
      v.src = p.url;
      if (v.isAvplay && st.audio > 0) v.selectAudio(st.audio);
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
    begun(id, v.play());
  }
  // Certi browser non fanno partire un video da solo: aspettano un tocco (e l'avvio non si misura piu')
  function begun(id, pr) {
    if (pr && pr.catch) pr.catch(function () {
      if (id !== st.loadId || !v.paused || !st.opening) return;
      p.pressed = 0;
      setNote('Premi Play per avviare');
    });
  }

  // Salto: dalla barra si va subito. Coi tasti di solito se ne preme piu' d'uno: si aspetta che si
  // smetta e vale l'ultimo punto, se no ogni pressione farebbe ripartire la conversione sul PC
  // (dove il video e' gia' arrivato, e in casa nel file originale, si va subito anche con quelli).
  // Il primo salto in un MKV non va interrotto: Chrome intanto ne legge l'indice, e se lo perde,
  // per arrivare al punto si scarica tutto il film che c'e' in mezzo.
  function seekTo(t, keys) {
    notOver();
    t = Math.max(0, Math.min(t, Math.max(0, dur() - 3)));
    if (st.party && !st.partyQuiet) partyAct({ act: 'seek', pos: t, playing: !!st.hold || !halted() || v.ended });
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

  // Al registro del server: che dispositivo e' questo e in che modo gli arriva il video
  function tell(path, more) {
    post('/playlog/' + p.id + path, Object.assign({
      mode: (st.abr ? 'qualità automatica' : !st.transcoding ? 'file originale' : 'conversione' + (copied() && !st.height ? ' (video copiato)' : '')) +
        (st.height ? ' ' + st.height + 'p' : '') + (v.isAvplay ? ' · lettore Samsung' : HLS ? ' · HLS' : ''),
      device: UA.os + (UA.browser ? ' · ' + UA.browser : '') + (UA.model ? ' · ' + UA.model : '') + (TIZEN_VER ? ' · Tizen ' + TIZEN_VER : ''),
      screen: Math.round(screen.width * (window.devicePixelRatio || 1)) + 'x' + Math.round(screen.height * (window.devicePixelRatio || 1))
    }, more)).catch(function () {});
  }

  // Un problema («Problemi di riproduzione»)
  function playlog(error, next) {
    tell('', { error: error, next: next, fatal: !next, at: Math.round(st.at || 0) });
  }

  // C'e' l'immagine: quanto ci ha messo dal tocco su Play («Avvio dei video»)
  function started() {
    if (p.pressed && !document.hidden) tell('/start', { seconds: (Date.now() - p.pressed) / 1000, net: hereReach() === 'net' });
    p.pressed = 0;
  }

  // Il collegamento di prima non vale piu': il server risponde da un'altra parte, o e' caduto in
  // pausa, o dopo un'ora di pausa il suo indirizzo pubblico si e' spento (PUBLIC_IDLE nel server)
  function gone() { return st.stale || asleep(); }
  function asleep() { return v.paused && Date.now() - st.pausedAt > 3600000; }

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

  // Riapre il video dal punto in cui era: per quando si blocca o cade il collegamento. Tre tentativi,
  // senza contare quelli in cui il server non rispondeva (away): li' si aspetta che torni
  function recover(why, away) {
    if (st.finding) return;            // si sta gia' cercando il server
    if (v.paused && !v.ended && !st.opening) { st.stale = true; return; }      // in pausa: al Play
    if (why) playlog(why, 'riprova');
    if (st.recov >= 3 && !away) {
      playlog('fermo dopo 3 tentativi');
      stuck('Il video non riparte. Controlla che il PC sia acceso e il disco collegato, poi premi Play.');
      return;
    }
    if (!away) st.recov++;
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
    if (st.orig && !v.paused && !st.ostalls.length && lineNow()) lineIs(lineNow());       // il file com'e' arriva senza pause: la linea e' ancora quella
    post('/progress/' + p.id, { position: pos(), duration: dur(), ended: !!ended }).catch(function () {});
  }
