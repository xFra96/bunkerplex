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
  function canOrig() { return !!p.orig_ok && p.kbps > 0 && !v.isAvplay && (!!p.browser_direct || copied()); }
  // Convertendo, il PC puo' lasciare il video com'e' e cambiare solo contenitore e audio
  function copied() { return st.vcopy || p.vcodec === 'h264' && p.bits === 8 && p.quality !== '4K'; }
  // Il video passa dal PC: contenitore, lingua o misura diversi da quelli del file (la lingua il lettore
  // delle TV Samsung la cambia da se')
  function viaPc() { return !p.browser_direct || st.audio > 0 && !v.isAvplay || st.height > 0 || !!st.forced; }
  // Qualita' scelta a mano per questa visione: '' automatica, 'orig' originale, '720' automatica fino a 720p
  function setPick(k) {
    var at = pos();
    st.pick = k;
    st.stalls = [];
    st.ostalls = [];
    st.abrOff = st.origOff = false;
    st.height = 0;
    fitLine(bwNow());
    st.loaded = false;
    showQuality();
    load(at);
  }
  // Se la qualita' adattiva non va: il percorso di sempre
  function abrFallback(why) {
    playlog(why || 'elenco delle qualità non leggibile', 'percorso di sempre');
    st.abrOff = true;
    fitLine(bwNow());
    st.loaded = false;
    showQuality();
    load(st.at);
  }
  // Le conversioni a pezzi hanno un nome, che cambia a ogni modo di leggere il video. Uscendo, o passando
  // a un altro modo, si dice al PC che non servono piu': se no va avanti per nessuno
  function newName() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  function pcName(id) {
    st.onPc = st.onPc || newName();
    return '/' + st.onPc + '-' + id;
  }
  function pcStop(name) { if (name) post('/hls/' + name + '/stop', {}).catch(function () {}); }
  function freePc() { pcStop(st.onPc); st.onPc = ''; }
  // Il server parte a convertire gia' da qui, se sa la linea e il punto
  function abrUrl(abr, name, audio, at) {
    return abr + name + '/master.m3u8?audio=' + audio +
      (bwNow() ? '&bw=' + Math.round(bwNow() * 1000) : '') + (at ? '&at=' + at : '') + (st.pick ? '&top=' + st.pick : '');
  }
  // ---- Che qualita' chiedere, un pezzo dopo l'altro (dove il video lo legge hls.js)
  // La sceglie BunkerPlex. hls.js crede i pezzi gia' pronti: il tempo che il PC ci mette a convertire lo prende per
  // una linea lenta, e cambia. Ma ogni cambio e' una conversione da capo, e cosi' via.
  // st.load, gli ultimi pezzi (piu' sono vecchi meno contano). La linea: bits arrivati in ms, o in net se non si conta
  // l'attesa del primo byte. La qualita' di adesso (level): own bits per sec secondi di video, e pc millisecondi
  // d'attesa del PC per made secondi di video
  function ahead() { return Math.max(0, loadedTo(v.currentTime) - v.currentTime); }
  // In quanti millisecondi arriva un secondo di video a quella qualita': il peso sulla linea, piu' l'attesa del PC.
  // Il peso: al massimo quanto dice l'elenco, ma quasi tutti i film stanno molto sotto, e quanto lo dice la qualita'
  // di adesso (79 titoli veri, 25/12/2026). Il PC: a una misura piu' piccola fatica meno, ma non in proporzione ai
  // punti (un 4K HDR a 1080p va a 1,8 volte il tempo reale, a 360p a 3,8). Si sa dal secondo pezzo misurato
  function takes(h, i) {
    var w = st.load, L = h.levels, weight = L[i].bitrate, pc = 0;
    if (w.sec) {
      var more = L[i].height / L[w.level].height;
      if (i === w.level || i && L[i].height > L[i - 1].height) weight = Math.min(weight, w.own / w.sec * Math.pow(more, 1.6));
      if (w.made > 3) pc = w.pc / w.made * more;
    }
    return weight * w.ms / w.bits + pc;
  }
  // La piu' alta che arriva in tempo, con margine
  function best(h) {
    var i = h.levels.length - 1;
    while (i > 0 && !(takes(h, i) < 870)) i--;
    return i;
  }
  // Un pezzo e' arrivato. Si scende se i pezzi arrivano in ritardo e la scorta sta per finire: tanto prima quanto piu'
  // tardano. Si sale con 6 secondi di scorta, sapendo quanto ci mette il PC, e se cambia qualcosa: a pari altezza solo
  // se questa qualita' taglia le scene piene. (Numeri scelti su migliaia di visioni simulate, coi pesi di quei titoli)
  function pieceIn(h, f) {
    var w = st.load, t = f.stats.loading, bits = f.stats.loaded * 8, now = h.loadLevel;
    var wait = Math.max(0, t.first - t.start - 300), ms = t.end - t.start - wait, old = Math.pow(0.5, ms / 2000);
    w.bits = w.bits * old + bits;
    w.ms = w.ms * old + ms;
    w.net = w.net * old + t.end - t.first;
    if (w.level !== f.level) w.own = w.sec = w.pc = w.made = 0;
    else if (w.sn === f.sn - 1) {      // (il primo pezzo di una conversione si aspetta sempre: non conta)
      w.pc = w.pc * 0.9 + wait;
      w.made = w.made * 0.9 + f.duration;
    }
    w.own = w.own * 0.9 + bits;
    w.sec = w.sec * 0.9 + f.duration;
    w.level = f.level;
    w.sn = f.sn;
    var i = best(h), L = h.levels, late = takes(h, now) - 950;
    var down = i < now && late > 0 && ahead() < 4 + late / 50;
    var up = i > now && w.made > 3 && ahead() > 6 && (L[i].height > L[now].height || w.own / w.sec > L[now].bitrate * 0.8);
    if (down || up) h.loadLevel = i;
    lineIn(t.end - t.first);
  }
  // Quanto va la linea, anche per il prossimo video: non meno di bits / ms e non piu' di bits / net. Un pezzo arrivato
  // in un attimo pero' dice solo il minimo
  function lineIn(ms) {
    var w = st.load, least = w.bits / w.ms / 1000, most = w.bits / w.net / 1000, known = lineNow();
    if (ms > 500) lineIs(known > least && known < most ? known : most);
    else if (least > known) lineIs(least);
  }
  // La linea e' crollata a meta' di un pezzo, e finirlo prende piu' della scorta: se ne chiede subito uno leggero
  // (sotto i 3 secondi no: il PC lo deve fare, e poi deve arrivare). Si guarda l'ultimo secondo: la media del pezzo se
  // ne accorge tardi. Con 5 secondi di scorta si aspetta: la linea puo' tornare
  function pieceLate() {
    var h = st.hls, f = st.piece, s = h && f && f.stats, t = s && s.loading;
    if (!t || !t.first || t.end || s.aborted || !s.loaded || v.paused) return;
    var now = performance.now(), was = f.was || [t.first, 0], ms = now - was[0], bits = (s.loaded - was[1]) * 8;
    if (ms < 900) return;
    f.was = [now, s.loaded];
    if (ahead() > 5 || (s.total - s.loaded) * 8 / bits * ms < Math.max(3000, ahead() * 1000)) return;
    st.load.bits = bits;
    st.load.ms = st.load.net = ms;
    var i = best(h);
    if (i >= h.loadLevel) return;
    h.stopLoad();
    h.loadLevel = i;
    h.startLoad();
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
    return [360, 480, 720, 1080, 2160].reduce(function (a, b) { return Math.abs(b - h) < Math.abs(a - h) ? b : a; });
  }
  function bwNow() { return st.abr && lineNow() || st.bw; }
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
    st.load = { bits: bw * 3e5, ms: bw ? 300 : 0, net: bw ? 300 : 0, own: 0, sec: 0, pc: 0, made: 0 };
    st.orig = st.pick === 'orig' || !st.pick && abrOk() && canOrig() && !st.origOff && bw * 1000 >= p.kbps * 1.5 + 2000;
    st.abr = !st.orig && abrOk();
    st.height = st.orig || st.abr ? 0 : +st.pick || pickRung(bw);
    st.transcoding = !st.abr && viaPc();
  }

  // L'originale non si legge, o la linea non lo regge: qualita' automatica
  function leaveOrig(bw, at) {
    st.origOff = true;
    if (st.pick === 'orig') st.pick = '';
    fitLine(bw);
    st.loaded = false;
    showQuality();
    load(at);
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
      st.ostalls = st.ostalls.filter(function (x) { return t - x < 60000; }).concat([t]);
      if (st.ostalls.length >= 2) {
        if (st.pick === 'orig') toast('L\'originale si ferma troppo: torno alla qualità automatica');
        line.bw = arrived();
        leaveOrig(line.bw, pos());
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
