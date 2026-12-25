// ---------------------------------------------------------------- Un video pronto prima del Play
// Da fuori casa il primo pezzo di un video costa secondi: il PC lo converte, la linea lo porta. Allora si chiede prima:
// la puntata dopo mentre passano i titoli di coda (readyNext, nel player), un titolo mentre se ne legge la pagina,
// quello lasciato a meta' mentre si guarda la Home

// Le conversioni a pezzi hanno un nome, che cambia a ogni modo di leggere il video. Uscendo, o passando
// a un altro modo, si dice al PC che non servono piu': se no va avanti per nessuno
function newName() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
// (non cambia niente nel catalogo: con post() si buttavano le pagine gia' viste)
function pcStop(name) { if (name) ask('/hls/' + name + '/stop', { method: 'POST' }).catch(function () {}); }

// Le qualita' adattive arrivano a pezzi di 2 secondi: partendo dall'inizio del suo ne basta uno. (Un decimo dopo:
// il primo fotogramma puo' stare 4 centesimi piu' in la', e hls.js chiederebbe anche il pezzo prima)
function pieceAt(at) { return Math.floor(at / 2) * 2 + 0.1; }

// L'elenco delle qualita'. Il server parte a convertire gia' da qui, se sa la linea (bw) e il punto (at)
function abrUrl(p, name, audio, at, bw) {
  return p.abr + name + '/master.m3u8?audio=' + audio + (bw ? '&bw=' + Math.round(bw * 1000) : '') + (at ? '&at=' + at : '');
}

// hls.js, sopra il lettore del browser. Il primo pezzo lo scarica anche prima di avere un <video>
function openHls(H, url, at) {
  var h = new H({ maxBufferLength: 30, maxMaxBufferLength: 90, startPosition: at > 1 ? at : -1, preserveManualLevelOnError: true, startFragPrefetch: true });
  // Si parte dalla prima dell'elenco, che il server sta gia' convertendo; poi decide pieceIn (qualita.js)
  h.on(H.Events.MANIFEST_PARSED, function () { h.loadLevel = h.firstLevel; });
  h.loadSource(url);
  return h;
}

// Il video p (la risposta di /play) dal secondo at, aperto adesso: {at, audio, onPc: il nome della conversione, hls: col
// primo pezzo}. Dove non lo legge hls.js (H) si chiede solo l'elenco: il PC intanto lo converte
function readyVideo(p, at, H) {
  var x = { at: pieceAt(at), audio: startTracks(p).audio, onPc: newName(), since: Date.now() };
  var url = abrUrl(p, '/' + x.onPc + '-1', x.audio, x.at, lineNow()) + '&ready=1';
  if (H) {
    x.hls = openHls(H, url, x.at);
    x.hls.on(H.Events.ERROR, function (e, d) { if (d.fatal && !x.used) dropReady(x); });
  } else fetch(url).catch(function () {});
  return x;
}
// Da qui in poi e' del player
function takeReady(x) {
  if (!x || x.used) return null;
  x.used = true;
  return x;
}
function dropReady(x) {
  if (!x || x.used) return;
  x.used = true;
  if (x.hls) x.hls.destroy();
  pcStop(x.onPc);
}

// La pagina aperta fara' partire, quasi di sicuro, il video id. (L'app Android il video lo legge da se': qui lo si fa solo
// preparare al PC, che poi da' la stessa conversione anche a lei). Linea ancora da misurare: il server si e' appena
// aperto, prima le immagini
var pageVideo = null;            // {id, video}
function readyPage(id) {
  var here = location.hash;
  setTimeout(function () {
    if (location.hash !== here || player || castOn() || !canPrepare() || pageVideo && pageVideo.id === id) return;
    dropPage();
    var x = pageVideo = { id: id };
    Promise.all([api('/play/' + id + '?ready=1'), lineSpeed(), hlsJsOk() && !nativeHls() && hlsJs()]).then(function (r) {
      var p = r[0], bw = lineNow();
      if (pageVideo !== x || !p.abr || !bw || !(r[2] || APP || TIZEN_APP || nativeHls())) return;
      var orig = APP || origOk(p, canDecode(document.createElement('video'), p.vcodec, p.bits, p.quality === '4K'));
      if (!orig || !origFits(p, bw)) x.video = readyVideo(p, p.start || 0, r[2]);
    }).catch(function () {});
  }, lineNow() ? 600 : 2000);
}
// Si va alla pagina h. Quella del titolo stesso (dalla Home alla sua scheda) lo tiene
function dropPage(h) {
  var x = pageVideo;
  if (x && h === '#/item/' + x.id) return;
  pageVideo = null;
  if (x) dropReady(x.video);
}
// Al Play: quello preparato, se c'e' e il PC ce l'ha ancora (chi non chiede piu' niente lo tiene 5 minuti)
function pageReady(id) {
  var x = pageVideo;
  return x && x.id === id && x.video && Date.now() - x.video.since < 240000 ? takeReady(x.video) : null;
}
