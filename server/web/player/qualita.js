  // ---- Che file arriva, e a che risoluzione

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
  // Il video passa dal PC: contenitore, lingua o misura diversi da quelli del file (la lingua il lettore
  // delle TV Samsung la cambia da se')
  function viaPc() { return !p.browser_direct || st.audio > 0 && !v.isAvplay || st.height > 0 || !!st.forced; }
  // Qualita' scelta a mano per questa visione: '' automatica, 'orig' originale, '720' 720p fisso
  function setPick(k) {
    var at = pos();
    st.pick = k;
    dropHls();
    st.orig = k === 'orig';
    st.abr = false;
    st.height = k === '720' ? 720 : 0;
    st.transcoding = viaPc();
    st.stalls = [];
    st.ostalls = [];
    if (!k) {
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
  // Le conversioni a pezzi hanno un nome, che cambia a ogni modo di leggere il video. Uscendo, o passando
  // a un altro modo, si dice al PC che non servono piu': se no va avanti per nessuno
  function pcName(id) {
    st.onPc = st.onPc || Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return '/' + st.onPc + '-' + id;
  }
  function freePc() {
    if (st.onPc) post('/hls/' + st.onPc + '/stop', {}).catch(function () {});
    st.onPc = '';
  }
  // Il server parte a convertire gia' da qui, se sa la linea e il punto
  function abrUrl(id, at) {
    return p.abr + pcName(id) + '/master.m3u8?audio=' + st.audio +
      (st.bw ? '&bw=' + Math.round(st.bw * 1000) : '') + (at ? '&at=' + at : '');
  }
  function dropHls() {
    if (!st.hls) return;
    try { st.hls.destroy(); } catch (e) { /* niente */ }
    st.hls = null;
  }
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
