// ---------------------------------------------------------------- Trasmetti (Guarda su)
// Come nelle app di streaming: in alto c'e' sempre l'icona per trasmettere. Toccandola
// si sceglie dove: Chromecast / Google TV, TV DLNA (Samsung, LG...) o una TV con l'app
// BunkerPlex aperta. Da quel momento il telefono resta collegato a quella TV: ogni
// Play manda il video li', e il telefono fa da telecomando (barra in basso mentre
// navighi, telecomando a tutto schermo con lingua, sottotitoli e volume). Il server
// comanda le TV (server/cast.py). Dentro l'app della TV non serve: si guarda gia' li'.

// Telefoni e TV si trovano attraverso il server solo nella sua rete di casa, e solo se si e' di
// casa: da ospite o da fuori (Internet) le TV di quella casa non sono le tue, mai.
// Il server lo controlla anche lui (cast_here): se dice here:false l'icona sparisce.
function castHome() { return !(CENTRAL && C.role === 'friend') && !guestHere() && hereReach() !== 'net'; }
function castPlace() { return !TV && !TVLOOK && castHome(); }
// Le TV le trova e le comanda il server (quelle della sua casa)...
function castServer() { return castPlace() && castState.here !== false; }
// ...o, dove il server non c'entra (server di un amico, fuori casa), il telefono:
// l'app Android cerca le TV della sua Wi-Fi e le comanda lei (PhoneCast.kt); dal server
// solo il video, con un biglietto (/api/cast/phone). Ognuno vede sempre le sue TV.
function castViaPhone() {
  return PHONE_APP && !TVLOOK && typeof tvApp.pcCall === 'function' && !castServer();
}
// ...o, ovunque, con l'account: le TV con l'app BunkerPlex aperta sullo stesso account
// si fanno vive col servizio account e da li' prendono i comandi (anche da iPhone,
// fuori casa, sul server di un amico, senza un server tuo)
function castAcct() { return CENTRAL && !!C.token && !TV && !TVLOOK; }
function canCast() { return castServer() || castViaPhone() || castAcct(); }
function isAcct(dev) { return /^acct:/.test(String(dev || '')); }

function castBtn(id) {
  return canCast() && !castOn() && id && (castServer() || castViaPhone() || castState.avail) ? sheetBtn(IC.cast, 'Guarda su…', 'cast', id, 'cast') : '';
}

// tvs: le TV dell'account accese, dal servizio (vedi live; null finche' non si sa)
// session: quello che sta andando sulla TV collegata (null: niente, o nessuna TV)
// turn: cresce a ogni giro di castPoll e quando ci si scollega, e una risposta di un giro vecchio non vale piu'
var castState = { session: null, timer: 0, turn: 0, dragging: false, target: null, avail: false, here: null, tvs: null };
// Ci si collega a mano (Francesco 09/12): la TV scelta vale finche' l'app resta aperta
// (anche ricaricando la pagina), riaprendola si parte scollegati, anche a TV spenta.
// Se una TV della stessa rete sta gia' guardando qualcosa, una barretta propone di
// collegarsi a lei con un tocco (castOffer, scelta del 18/12 al posto del collegamento da solo).
try { localStorage.removeItem('bp_cast_target'); castState.target = JSON.parse(sessionStorage.getItem('bp_cast_target')) || null; } catch (e) { /* niente */ }

// La TV a cui il telefono e' collegato (null: nessuna, i video partono qui). Una TV
// scelta col telefono vale solo finche' si trasmette col telefono, e viceversa.
function castOn() {
  var t = castState.target;
  return canCast() && !!t && (t.acct ? castAcct() : t.phone ? castViaPhone() : castServer());
}

function setCastTarget(d, auto) {
  var acct = !!d && isAcct(d.id);
  if (!d) castState.session = null;
  castState.target = d ? { id: d.id, name: d.name, kind: d.kind, wake: /si apre/.test(d.label || ''), phone: !acct && castViaPhone(), acct: acct, auto: !!auto } : null;
  try {
    if (d) sessionStorage.setItem('bp_cast_target', JSON.stringify(castState.target));
    else sessionStorage.removeItem('bp_cast_target');
  } catch (e) { /* niente */ }
  renderCastButton();
  renderCastRemote();
  if (acct) live();                  // da telecomando si aspetta di meno
}

function castKindIcon(kind) {
  return kind === 'chromecast' ? 'Chromecast / Google TV' : kind === 'app' ? 'App BunkerPlex' : kind === 'acct' ? 'App BunkerPlex · col tuo account' : 'TV';
}

// L'icona in alto a destra: vuota se non sei collegato, piena (verde) se lo sei
function renderCastButton() {
  var b = document.querySelector('#activity .castbtn');
  if (!b) return;
  var on = castOn();
  // Come nelle app di streaming: l'icona c'e' solo se in casa c'e' una TV a cui trasmettere
  b.hidden = !canCast() || !auth || !auth.user || !(on || castState.avail);
  b.classList.toggle('on', on);
  b.setAttribute('aria-label', on ? 'Collegato a ' + castState.target.name : 'Trasmetti su una TV');
  b.title = on ? 'Collegato a ' + castState.target.name : 'Trasmetti';
  if (!b.innerHTML) b.innerHTML = IC.cast;
}

// C'e' qualche TV accesa? Ogni 30 s (con l'app in primo piano) lo si chiede al server; quelle
// dell'account le dice il servizio, appena cambiano (acctTvs)
function castAvail() {
  clearTimeout(castAvail.t);
  castAvail.t = setTimeout(castAvail, 30000);
  if (!auth || !auth.user || document.visibilityState !== 'visible') return;
  var wasServer = castServer(), live = [];
  // null: le TV non sono del server, le cerca il telefono
  var srv = castPlace() ? api('/cast/available').then(function (r) {
    castState.here = r.here !== false;
    if (castState.here) live = (r.playing || []).map(function (x) { return { id: x.device, name: x.name, kind: x.kind, item: x.item, title: x.title || '' }; });
    return castState.here ? !!r.any : null;
  }, function () { return castState.avail; }) : Promise.resolve(null);
  srv.then(function (any) {
    if (any !== null) return any;
    return castViaPhone() ? pcDo('available').then(function (r) { return !!r.any; }, function () { return false; }) : false;
  }).then(function (any) {
    // La TV comandata con l'account ora la vede anche il server di casa: da li' si fa prima
    var t = castState.target, home = t && t.acct && live.filter(function (x) { return x.id === 'app-' + t.id.slice(5); })[0];
    if (home) post('/cast/attach', { device: home.id }).then(function (r) {
      if (!r.session || castState.target !== t) return;
      setCastTarget(home, t.auto);
      castNow(r.session);
      castPoll();
    }, function () { /* si resta con l'account */ });
    var tvs = castAcct() ? castState.tvs || [] : [];
    tzOffer(tvs);
    tvs.forEach(function (tv) {
      // Solo le TV della stessa rete (il servizio lo capisce dall'indirizzo): una TV
      // dell'account in un'altra casa non si prende da sola
      if (tv.near && tv.source === 'player' && tv.item && (tv.state === 'playing' || tv.state === 'paused') &&
          !live.some(function (x) { return x.id === 'app-' + tv.id; })) live.push({ id: 'acct:' + tv.id, name: tv.name, kind: 'acct', item: tv.item, title: tv.title || '' });
    });
    castOffer(live);
    any = any || tvs.length > 0;
    if (wasServer !== castServer()) castPoll();
    else if (any === castState.avail) return;
    castState.avail = any;
    renderCastButton();
    renderCastBar();
  });
}
setTimeout(castAvail, 1500);
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') castAvail(); });

// Le TV dell'account, come le dice il servizio (news: e' cambiato qualcosa)
function acctTvs(tvs, news) {
  castState.tvs = tvs.map(function (tv) {
    tv.at = Date.now() - tv.age * 1000;
    // Detto prima dell'ultimo comando dato da qui: per qualche secondo vale quello che si e' chiesto
    var mine = acctTv('acct:' + tv.id);
    return mine && mine.guess > tv.at && Date.now() - mine.guess < 6000 ? mine : tv;
  });
  if (castState.target) castPoll(); else if (news) castAvail();
}
function acctTv(dev) { return (castState.tvs || []).filter(function (x) { return 'acct:' + x.id === dev; })[0]; }
// Un comando appena dato si vede subito, senza aspettare che la TV lo confermi
function acctGuess(dev, now) {
  var tv = acctTv(dev);
  if (tv) Object.assign(tv, now, { at: Date.now(), guess: Date.now() });
}

// Una TV della stessa rete sta gia' guardando qualcosa (avviato dalla TV o da un altro
// telefono): in basso compare «<TV> sta trasmettendo <titolo> · Collega». Con un tocco ci
// si collega (icona verde e barra col telecomando, niente a tutto schermo); con × la si
// lascia stare. Chi chiude o si scollega da quella visione (castSkip) non la rivede
// finche' sulla TV non parte un altro titolo.
function castSkip(k) {
  try {
    if (k === undefined) return sessionStorage.getItem('bp_cast_skip') || '';
    if (k) sessionStorage.setItem('bp_cast_skip', k); else sessionStorage.removeItem('bp_cast_skip');
  } catch (e) { /* niente */ }
  return '';
}
var castNear = null;                 // la visione proposta nella barretta
// La stessa TV ha un nome dal server di casa (app-…) e uno dall'account (acct:…)
function castMark(dev, item) { return dev.replace(/^(app-|acct:)/, '') + '|' + item; }
function castOffer(live) {
  var skip = castSkip();
  var d = castState.target || !auth || !auth.user || !canCast() || (CENTRAL && !C.base) || location.hash.indexOf('#/play/') === 0 ? null
    : (live || []).filter(function (x) { return skip !== castMark(x.id, x.item) && (x.kind === 'acct' ? castAcct() : castServer()); })[0] || null;
  castNear = d;
  var bar = document.getElementById('castnear');
  if (!d) { if (bar) bar.hidden = true; return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'castnear';
    bar.className = 'castnear';
    bar.setAttribute('role', 'status');
    document.body.appendChild(bar);
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b || !castNear) return;
      if (b.getAttribute('data-near') === 'go') castJoin(castNear);
      else castSkip(castMark(castNear.id, castNear.item));
      bar.hidden = true;
    });
  }
  bar.innerHTML = '<span class="cicon">' + IC.cast + '</span><span class="ntxt"><b>' + esc(d.name) + '</b> sta trasmettendo' +
    (d.title ? ' <i>' + esc(d.title) + '</i>' : '') + '</span>' +
    '<button class="btn primary f" data-near="go" data-key="near-go">Collega</button>' +
    '<button class="nx f" data-near="no" data-key="near-no" aria-label="Non ora">×</button>';
  bar.hidden = false;
}
function castJoin(d) {
  setCastTarget(d, true);
  if (d.kind === 'acct') { castPoll(); return; }
  post('/cast/attach', { device: d.id }).then(function (r) {
    if (!castState.target || castState.target.id !== d.id) return;
    if (r.device) setCastTarget(r.device, true);
    castState.session = r.session || null;
    renderCastBar();
    castPoll();
  }, function () { setCastTarget(null); toast('La TV non risponde'); });
}

function castMenu() {
  if (!castOn()) { castPick(null, null); return; }
  var s = castState.session;
  var o = [];
  if (s) o.push({ value: 'remote', label: 'Telecomando', count: esc(s.title) + ' · ' + castStateLabel(s) });
  else o.push({ value: 'none', label: 'Scegli un titolo e premi Play', count: 'partirà su ' + esc(castState.target.name) });
  if (s) o.push({ value: 'here', label: 'Guarda qui', count: 'la TV si ferma' });
  o.push({ value: 'switch', label: 'Trasmetti su un\'altra TV' });
  if (s) o.push({ value: 'leave', label: 'Scollega questo telefono', count: 'la TV continua' });
  o.push({ value: 'stop', label: s ? 'Interrompi la trasmissione' : 'Scollega' });
  openPicker('Collegato a ' + castState.target.name, o, '', function (v) {
    if (v === 'remote') location.hash = '#/cast';
    else if (v === 'here') castHere();
    else if (v === 'switch') castPick(s ? s.item : null, s ? s.position : null);
    else if (v === 'leave') castLeave();
    else if (v === 'stop') castDisconnect();
  });
}

// Non si e' piu' collegati a nessuna TV: via la barra, la notifica, quello che era in viaggio e il telecomando
// (si torna alla pagina da cui lo si era aperto; chi aspetta va avanti da li')
function castDrop() {
  var t = castState.target;
  clearTimeout(castState.timer);
  castState.turn++;
  if (t && !t.phone && !t.acct) api('/cast/status' + castWho() + '&bye=1').catch(function () {});   // la TV non lo conta piu'
  setCastTarget(null);
  castPaint();
  return location.hash !== '#/cast' ? Promise.resolve() : new Promise(function (ok) {
    window.addEventListener('hashchange', ok, { once: true });
    setTimeout(ok, 500);           // (aperto da solo: prima non c'e' niente)
    goBack();
  });
}

// Si scollega solo il telefono: la TV continua a guardare, e non ci si ricollega da soli
// a quella visione (castOffer) finche' non parte un altro titolo
function castLeave(quiet) {
  var t = castState.target, s = castState.session;
  if (!t) return;
  if (s && !quiet) castSkip(castMark(s.device, s.item));
  castDrop();
  if (!quiet) toast('Scollegato da ' + t.name + ': la TV continua');
}

// Si sceglie il server (Francesco 18/12): niente resta collegato a una TV, la barra sparisce.
// La TV continua; rientrando nel server ci si puo' ricollegare (barretta «Collega»)
function castOff() {
  var bar = document.getElementById('castnear');
  if (bar) bar.hidden = true;
  castNear = null;
  castLeave(true);
}

// Si scollega: ferma la TV (se sta trasmettendo) e i video tornano a partire qui. moved: la visione che continua qui
function castDisconnect(moved) {
  var t = castState.target, s = moved || castState.session, gone = castDrop();
  if (!s) { if (t) toast('Scollegato da ' + t.name); return gone; }
  acctGuess(s.device, { state: 'stopped' });
  castCtl({ device: s.device, action: 'stop' }).then(function () {
    if (!moved) toast('Trasmissione interrotta');
  }, function (e) { toast(e.message); });
  return gone;
}

// «Guarda qui»: il video passa dalla TV a questo dispositivo, dal punto in cui e'
async function castHere() {
  var s = castState.session;
  if (!s || !(await cOpenFor(s.sid))) return;
  await castDisconnect(s);
  play.at = 0;
  play(s.item, false, s.position);
}

// La scelta della TV. Con un titolo (id) parte subito li', da 'at' secondi o dalla
// ripresa; senza, il telefono si collega e basta: partira' col prossimo Play.
function castPick(id, at, done) {
  var first = !castPick.known;
  if (first) toast(castViaPhone() ? 'Cerco le TV nella Wi-Fi del telefono…' : castServer() ? 'Cerco le TV nella rete di casa…' : 'Cerco le tue TV…');
  castDevices(false).then(function (r) {
    castPick.known = true;
    castDevicePicker(id, at, done, r);
  }, function (e) { toast(e.message); });
}

function castDevicePicker(id, at, done, r) {
  var devs = r.devices || [];
  castState.avail = devs.some(function (d) { return d.online; });
  renderCastButton();
  var cur = castState.target ? castState.target.id : '';
  var opts = devs.map(function (d) {
    return { value: d.id, label: d.name, count: d.online ? castKindIcon(d.kind) + (d.busy ? ' · sta trasmettendo' : '') : 'spenta o non raggiungibile' };
  });
  opts.push({ value: '__scan', label: devs.length ? 'Cerca di nuovo' : 'Cerca le TV' });
  var title = devs.length ? 'Trasmetti su' : (r.error || 'Nessuna TV trovata: accendila e controlla che sia nella rete di casa');
  openPicker(title, opts, cur, function (dev) {
    if (dev === '__scan') {
      toast(castViaPhone() ? 'Cerco le TV nella Wi-Fi del telefono…' : 'Cerco le TV nella rete di casa…');
      castDevices(true).then(function (r2) { castDevicePicker(id, at, done, r2); }, function (e) { toast(e.message); });
      return;
    }
    var d = devs.filter(function (x) { return x.id === dev; })[0];
    if (!d) return;
    var old = castState.session;
    setCastTarget(d);
    castAudioStart();
    // Stava trasmettendo su un'altra TV: quella si ferma, il video passa a questa
    if (old && old.device !== d.id) {
      castCtl({ device: old.device, action: 'stop' }).catch(function () {});
      if (!id) { id = old.item; at = old.position; }
    }
    if (id) { castSend(id, at, done); return; }
    if (d.kind === 'acct') { toast('Collegato a ' + d.name + ': scegli cosa guardare'); castPoll(); return; }
    if (castViaPhone()) {
      // Collegandosi a mano il Chromecast apre il lettore e accende la TV
      if (d.kind === 'chromecast') toast('Accendo ' + d.name + '…');
      (d.kind === 'chromecast' ? pcDo('wake', { device: d.id }) : Promise.resolve()).then(function () {
        toast('Collegato a ' + d.name + ': scegli cosa guardare');
      }, function (e) { toast(e.message); });
      castPoll();
      return;
    }
    // Collegandosi l'app si apre sulla TV (se c'e'); se sta gia' guardando qualcosa
    // il telefono si aggancia e fa da telecomando
    if (d.kind === 'app' && !d.busy) toast('Apro BunkerPlex su ' + d.name + '…');
    else if (d.kind === 'chromecast' && !d.busy) toast('Accendo ' + d.name + '…');
    post('/cast/attach', { device: d.id, wake: true }).then(function (r) {
      if (!castState.target || castState.target.id !== d.id) return;
      if (r.device) setCastTarget(r.device);
      castState.session = r.session || null;
      toast('Collegato a ' + d.name + (r.session ? '' : ': scegli cosa guardare'));
      if (r.session) location.hash = '#/cast';
      castPoll();
    }, function () { toast('Collegato a ' + d.name + ': scegli cosa guardare'); castPoll(); });
  });
}

// Manda un titolo alla TV collegata e apre il telecomando
async function castSend(id, at, done) {
  castWay();
  var t = castState.target;
  if (!t) return;
  if (castSend.id === +id && Date.now() - castSend.at < 2500) return;     // un tocco doppio manda un video solo
  castSend.id = +id;
  castSend.at = Date.now();
  if (at === undefined) at = null;                                        // dalla ripresa
  castAudioStart();          // comandi sulla schermata di blocco (iPhone) e nei media del browser
  toast(t.wake ? 'Apro BunkerPlex su ' + t.name + '…' : 'Mando il video a ' + t.name + '…');
  var s = null;
  try {
    if (t.acct) await acctStart(t, +id, at);
    else {
      // Alla TV senza la nostra app lingua e sottotitoli li dice il telefono, come se si guardasse qui
      var go = t.kind === 'app' ? {} : await castTracksOf(id);
      if (t.phone) await pcStart(t, +id, at, go.audio, go.sub);
      else s = await post('/cast/start', { device: t.id, item: +id, at: at, audio: go.audio, sub: go.sub });
    }
  } catch (e) {
    castSend.at = 0;
    toast(e.message);
    // La TV non c'e' piu' (o il server e' un altro): si sceglie di nuovo
    if (/non trovat/i.test(e.message)) castDrop().then(function () { castPick(id, at, done); });
    return;
  }
  if (!castOn()) return;                                                  // scollegato intanto
  if (s) castState.session = s;
  castPaint();
  castPoll();
  if (done) done();
  if (location.hash !== '#/cast') location.hash = '#/cast';
}

// La stessa TV ha due strade: il server di casa (app-…) e l'account (acct:…). Se il server non risponde
// piu' in casa (il telefono e' uscito o e' passato al 4G, il server si e' fermato) si va avanti con
// l'account. Quando il server di casa rivede la TV, castAvail torna a lui
function castWay() {
  var t = castState.target, s = castState.session;
  var tv = t && !t.acct && !t.phone && castAcct() && !(castServer() && cSure) && acctTv(t.id.replace(/^app-/, 'acct:'));
  if (!tv) return;
  setCastTarget({ id: 'acct:' + tv.id, name: t.name, kind: 'acct' }, t.auto);
  if (!s) return;
  castState.acctHint = s;
  if (tv.item !== s.item) castState.acctWait = Date.now();        // il servizio non sa ancora di questo video: vale quello che diceva il server
  castState.session = Object.assign({}, s, { device: castState.target.id, kind: 'acct', sid: C.sid });
}
// Il server aperto risponde, qui o da un'altra parte (vedi cAgain)
function castMoved() {
  if (castMoved.base !== C.base) castState.here = null;           // le TV di questo server: lo si richiede
  castMoved.base = C.base;
  castPoll();
  castAvail();
}

function castPoll() {
  clearTimeout(castState.timer);
  castWay();
  var t = castState.target, turn = ++castState.turn;
  if (!t) return;
  if (!castOn()) {                       // da qui non la si comanda (fuori casa): la barra torna quando si torna
    castState.session = null;
    castPaint();
    return;
  }
  if (t.acct) { acctPoll(); return; }
  if (t.phone) { pcPoll(); return; }
  // La TV e' ferma: se intanto ci si mette a guardare qualcosa (dal suo telecomando o da un altro
  // telefono) ti agganci da solo
  var check = !castState.session && document.visibilityState === 'visible'
    ? post('/cast/attach', { device: t.id }).catch(function () { /* niente */ }) : Promise.resolve();
  check.then(function () { return turn === castState.turn ? api('/cast/status' + castWho()) : null; }).then(function (r) {
    if (turn !== castState.turn) return;
    var all = r.sessions || [];              // (un server di prima da' anche quelle sulle altre TV)
    castNow(all.filter(function (x) { return x.device === t.id; })[0] || all[0] || null);
    if (castOn()) castState.timer = setTimeout(castPoll, !castState.session ? 5000 : location.hash === '#/cast' ? 1000 : 2000);
  }, function () {
    if (turn === castState.turn) castState.timer = setTimeout(castPoll, 5000);
  });
}

// Quello che va adesso sulla TV collegata, detto dal server o dal servizio account
function castNow(s, waiting) {
  var t = castState.target;
  if (castState.session && !s) toast('Trasmissione finita');
  castState.session = s;
  // Collegato con «Collega» e la TV ha finito: il telefono torna libero (il prossimo Play parte qui)
  if (!s && t.auto && !waiting) { castDrop(); return; }
  // La stessa TV, ora con l'app aperta: per il server ha un altro nome
  if (s && s.device !== t.id) setCastTarget({ id: s.device, name: s.device_name, kind: s.kind }, t.auto);
  castPaint();
}
function castPaint() {
  renderCastBar();
  renderCastRemote();
  castNotify();
  castMedia();
}

// Questo telefono, per la TV: lo conta tra i telefoni collegati
var castClient = (function () {
  try {
    var k = localStorage.getItem('bp_cast_client');
    if (!k) { k = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('bp_cast_client', k); }
    return k;
  } catch (e) { return Math.random().toString(36).slice(2, 10); }
})();
function castWho() {
  var t = castState.target;
  return t ? '?device=' + encodeURIComponent(t.id) + '&client=' + castClient : '';
}

// La notifica di Trasmetti sul telefono (app Android), con pausa, salto e Interrompi:
// si vede nella barra delle notifiche finche' la TV trasmette per te
// Come YouTube e Spotify: locandina, barra che scorre (si trascina), −10 / Pausa / +30,
// episodio dopo e Interrompi; anche sulla schermata di blocco. La barra la fa scorrere
// Android da solo: la posizione si rimanda solo quando cambia stato o salta.
function castNotify() {
  if (!APP || !tvApp || typeof tvApp.castNote !== 'function') return;
  var s = castState.session;
  if (!s) {
    if (castNotify.last === '') return;
    castNotify.last = '';
    castNotify.sig = '';
    callSafe(function () { tvApp.castNote(''); });
    return;
  }
  var poster = '';
  try { poster = s.poster ? new URL(small(s.poster, 342), location.href).href : ''; } catch (e) { poster = ''; }
  var info = { title: s.title, sub: s.subtitle || '', tv: s.device_name, state: s.state, remotes: s.remotes || 1,
    poster: poster, duration: Math.round(s.duration || 0), next: !!s.next_item, phone: !!castState.phone };
  var sig = JSON.stringify(info);
  var pos = Math.max(0, s.position || 0);
  // Dove dovrebbe essere la barra, se nel frattempo il video e' andato avanti da solo
  var exp = castNotify.pos + (castNotify.state === 'playing' ? (Date.now() - castNotify.at) / 1000 : 0);
  if (sig === castNotify.sig && Math.abs(pos - exp) < 4) return;
  castNotify.sig = sig;
  castNotify.pos = pos;
  castNotify.state = s.state;
  castNotify.at = Date.now();
  info.position = Math.round(pos);
  var j = JSON.stringify(info);
  castNotify.last = j;
  callSafe(function () { tvApp.castNote(j); });
}
// Browser e iPhone: niente notifica dell'app, ma i comandi multimediali del sistema
// (schermata di blocco e Centro di Controllo su iPhone, notifica multimediale di Chrome
// su Android, pannello dei media sul PC). Il sistema li mostra solo se la pagina sta
// suonando qualcosa: un audio muto in loop, avviato da un tocco, che segue la TV.
var castAudio = null;
function castSilence() {
  // 1 secondo di silenzio (WAV 8 kHz, 8 bit, mono)
  var n = 8000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
  function str(o, t) { for (var i = 0; i < t.length; i++) b[o + i] = t.charCodeAt(i); }
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); str(36, 'data'); v.setUint32(40, n, true);
  b.fill(128, 44);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
// Tasti multimediali, schermata di blocco, finestrella del browser: titolo, locandina e comandi
// di quello che si guarda qui o sulla TV. L'app Android ha i suoi, sulle TV c'e' il telecomando.
var MEDIA = !APP && !TIZEN_APP && window.MediaMetadata && navigator.mediaSession;
// Senza `now` si lasciano liberi
function mediaKeys(now, keys) {
  if (!MEDIA) return;
  try {
    MEDIA.metadata = now ? new MediaMetadata({ title: now.title, artist: now.artist, album: 'BunkerPlex',
      artwork: now.poster ? [{ src: new URL(small(now.poster, 342), location.href).href, sizes: '342x513', type: 'image/jpeg' }] : [] }) : null;
    if (!now) MEDIA.playbackState = 'none';
  } catch (e) { /* niente */ }
  ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'stop', 'nexttrack'].forEach(function (a) {
    try { MEDIA.setActionHandler(a, (keys || {})[a] || null); } catch (e) { /* non c'e' in questo browser */ }
  });
}
function mediaPos(playing, duration, position, rate) {
  if (!MEDIA) return;
  try {
    MEDIA.playbackState = playing ? 'playing' : 'paused';
    if (duration > 0 && MEDIA.setPositionState) MEDIA.setPositionState({ duration: duration, position: Math.min(duration, Math.max(0, position || 0)), playbackRate: rate || 1 });
  } catch (e) { /* niente */ }
}
function castMediaOk() { return MEDIA && !player && canCast(); }
// Da chiamare dentro un tocco: il browser lascia partire l'audio solo cosi'
function castAudioStart() {
  if (!castMediaOk()) return;
  try {
    if (!castAudio) {
      castAudio = new Audio(castSilence());
      castAudio.loop = true;
      castAudio.setAttribute('playsinline', '');
    }
    if (castAudio.paused) castAudio.play().catch(function () {});
  } catch (e) { /* niente */ }
}
function castMedia() {
  if (!castMediaOk()) return;
  var s = castState.session;
  if (!s) {
    if (castAudio && !castAudio.paused) castAudio.pause();
    if (castMedia.sig) mediaKeys();
    castMedia.sig = '';
    return;
  }
  var sig = [s.title, s.subtitle, s.poster, s.device_name, s.next_item].join('|');
  if (castMedia.sig !== sig) {
    castMedia.sig = sig;
    mediaKeys({ title: s.title, artist: (s.subtitle ? s.subtitle + ' · ' : '') + 'su ' + s.device_name, poster: s.poster }, {
      play: function () { castAudioStart(); castControl('play'); },
      pause: function () { castControl('pause'); },
      seekbackward: function () { castControl('back'); },
      seekforward: function () { castControl('fwd'); },
      seekto: function (d) { if (d && typeof d.seekTime === 'number') castControl('seek', Math.round(d.seekTime)); },
      stop: function () { castControl('stop'); },
      nexttrack: s.next_item ? function () { castControl('next'); } : null
    });
  }
  var playing = s.state === 'playing' || s.state === 'loading';
  mediaPos(playing, s.duration, s.position);
  if (castAudio) {
    // L'audio muto segue la TV: in pausa anche lui, cosi' il sistema mostra il tasto giusto
    if (playing && castAudio.paused) castAudio.play().catch(function () {});
    else if (!playing && !castAudio.paused) castAudio.pause();
  }
}
// Collegato da solo (aggancio, altra scheda): l'audio parte al primo tocco sulla pagina
document.addEventListener('pointerdown', function () {
  if (castMediaOk() && castState.session && (!castAudio || castAudio.paused)) { castAudioStart(); castMedia(); }
}, true);

// I tasti della notifica
window.fpCastAction = function (a) {
  var s = castState.session;
  if (!s) return;
  a = String(a || '');
  if (a === 'toggle') castControl(s.state === 'playing' ? 'pause' : 'play');
  else if (/^(back|fwd|play|pause|stop)$/.test(a)) castControl(a);
  else if (a === 'next') { if (s.next_item) castControl('next'); }
  else if (/^seek:\d+$/.test(a)) castControl('seek', +a.slice(5));
  else if (a === 'open') location.hash = '#/cast';
  // La barra della notifica segue subito il comando, senza aspettare la TV
  castNotify.sig = '';
  setTimeout(castNotify, 50);
};

// ---- Trasmetti dal telefono (app Android): le TV della Wi-Fi dove sta il telefono
var pcWait = {}, pcSeq = 0;
window.bpPcDone = function (n, txt) {
  var w = pcWait[n];
  delete pcWait[n];
  if (!w) return;
  var j;
  try { j = JSON.parse(txt); } catch (e) { j = { error: 'La TV non risponde' }; }
  if (j.error) w[1](new Error(j.error)); else w[0](j);
};
function pcDo(cmd, body) {
  return new Promise(function (ok, ko) {
    var n = ++pcSeq;
    pcWait[n] = [ok, ko];
    try { tvApp.pcCall(String(n), cmd, JSON.stringify(body || {})); } catch (e) { delete pcWait[n]; ko(e); }
  });
}

function castDevices(refresh) {
  var base = castViaPhone() ? pcDo('devices', { refresh: !!refresh }).then(function (r) { return { devices: r.devices || [], error: r.why || '' }; })
    : castServer() ? api('/cast/devices' + (refresh ? '?refresh=1' : '')) : Promise.resolve({ devices: [] });
  if (!castAcct()) return base;
  return base.catch(function (e) { return { devices: [], error: e.message }; }).then(function (r) {
    return cloud('GET', '/cast/tvs').then(function (a) {
      var devs = (r.devices || []).slice();
      acctTvs(a.tvs);
      a.tvs.forEach(function (tv) {
        // La stessa TV trovata anche dal server di casa: si usa quella (fa di piu')
        if (devs.some(function (d) { return d.id === 'app-' + tv.id; })) return;
        devs.push({ id: 'acct:' + tv.id, name: tv.name, kind: 'acct', online: true, label: '',
          busy: tv.source === 'player' && tv.state !== 'stopped' });
      });
      return { devices: devs, error: devs.length ? '' : r.error };
    }, function () { return r; });
  });
}

function castCtl(body) {
  if (isAcct(body.device)) return acctCtl(body);
  if (castViaPhone()) return pcControl(body);
  // Un comando non aspetta che il server si ritrovi: arriverebbe alla TV quando non lo si vuole piu'
  return Promise.race([cReady(), pause(4000).then(function () { throw noAnswer(); })]).then(function () { return post('/cast/control', body); });
}

// ---- Trasmetti con l'account: comandi e stato passano dal servizio account
function acctCmd(dev, body) { return cloud('POST', '/cast/tvs/' + encodeURIComponent(String(dev).replace(/^acct:/, '')) + '/cmd', body); }

function acctCtl(b) {
  var a = b.action, c = { cmd: a };
  if (a === 'seek') c.to = +b.to || 0;
  else if (a === 'volume') { c.cmd = 'volume'; c.by = +b.to || 0; }
  else if (a === 'audio' || a === 'sub') c.i = +b.to;
  else if (a === 'next') {
    var s = castState.session;
    if (!s || !s.next_item) return Promise.resolve({});
    c = { cmd: 'load', sid: s.sid || C.sid, item: s.next_item, at: 0 };
  } else if (['play', 'pause', 'stop'].indexOf(a) < 0) return Promise.resolve({});
  return acctCmd(b.device, c).catch(function (e) {
    var tv = acctTv(b.device);           // non e' arrivato: quello che si era dato per fatto non vale (acctGuess)
    if (tv) tv.guess = 0;
    live.seen = '';
    live();
    throw e;
  });
}

// La TV parte subito; titolo e locandina per il telecomando arrivano intanto
async function acctStart(t, id, at) {
  var info = api('/play/' + id).catch(function () { return {}; });
  await acctCmd(t.id, { cmd: 'load', sid: C.sid, item: id, at: at === null ? null : +at });
  castState.acctWait = Date.now();
  acctGuess(t.id, { source: 'player', state: 'loading', sid: C.sid, item: id, title: '', subtitle: '',
    position: at || 0, duration: 0, audios: [], audio: 0, subs: [], sub: -1 });
  var p = await info;
  castState.acctHint = { item: id, title: p.title || '', subtitle: p.subtitle || '', poster: p.poster || '' };
}

function acctSession(tv) {
  var h = castState.acctHint || {};
  var mine = h.item === tv.item;
  // Mentre va, la posizione la stima il telefono: la TV si fa sentire quando cambia qualcosa
  var pos = tv.position + (tv.state === 'playing' ? (Date.now() - tv.at) / 1000 : 0);
  if (tv.duration > 0) pos = Math.min(pos, tv.duration);
  return { device: 'acct:' + tv.id, device_name: tv.name, kind: 'acct', item: tv.item, sid: tv.sid || '',
    title: tv.title || (mine ? h.title : '') || 'Video', subtitle: tv.subtitle || (mine ? h.subtitle : ''),
    poster: mine ? h.poster : '', state: tv.state === 'idle' ? 'loading' : tv.state, position: pos, duration: tv.duration || 0,
    seekable: true, error: '', next: '', next_item: castShow(tv).next || 0, audios: tv.audios || [], audio: tv.audio || 0, subs: tv.subs || [],
    sub: tv.sub === undefined ? -1 : tv.sub, volume: typeof tv.volume === 'number' ? tv.volume : null, remotes: 1 };
}

// Collegati a una TV dell'account: cosa sta facendo lo dice castState.tvs, qui si tiene in pari quello
// che si vede (la barra che scorre)
function acctPoll() {
  if (castState.tvs) acctShow(castState.target, acctTv(castState.target.id));
  if (castState.target) castState.timer = setTimeout(castPoll, location.hash === '#/cast' ? 1000 : 2000);
}
function acctShow(t, tv) {
  var on = tv && tv.source === 'player' && tv.item && tv.state !== 'stopped';
  var waiting = Date.now() - (castState.acctWait || 0) < 40000;
  if (on) castState.acctWait = 0;
  if (tv || waiting) { castNow(on ? acctSession(tv) : waiting ? castState.session : null, waiting); return; }
  toast(t.name + ' non risponde: forse BunkerPlex è chiuso');
  castDrop();
}

// Il server che si sta guardando, come lo apre la TV (non attraverso l'app)
function castBase() {
  var b = CENTRAL ? C.base : location.origin;
  if (LAN_VIA_APP && b.indexOf(LAN_VIA_APP) === 0) b = 'http://' + b.slice(LAN_VIA_APP.length);
  var net = LAN_VIA_APP.replace(/__lan\/$/, '__net/');
  if (LAN_VIA_APP && b.indexOf(net) === 0) b = 'https://' + b.slice(net.length);
  return b.replace(/\/+$/, '');
}
function pcUrl(p, start, sub) {
  p = String(p || '');
  return castBase() + p.slice(p.indexOf('/api/cast/media/')).replace('{start}', Math.floor(start || 0)).replace('{sub}', sub);
}

// Manda alla TV il titolo 'item' da 'at' secondi (null: dalla ripresa), con lingua e sottotitoli (il loro
// numero nell'elenco). I sottotitoli dentro il file la prima volta il PC li deve preparare: il video va senza, e appena ci sono pcPoll lo richiama con 'on' (il video che sta andando)
async function pcStart(t, item, at, audio, sub, on) {
  var m = await post('/cast/phone', { item: item, audio: audio, sub: sub, kind: t.kind === 'dlna' ? 'dlna' : 'chromecast' });
  sub = m.sub_index === undefined ? (sub >= 0 ? sub : -1) : m.sub_index;        // (un server di prima)
  var wait = sub >= 0 && m.sub_ready === false;
  if (!castState.target || castState.target.id !== t.id || (on && (castState.phone !== on || wait))) return;
  var start = at === null || at === undefined ? (m.resume || 0) : Math.max(0, +at);
  var off = m.seekable ? 0 : start;        // in conversione il video parte gia' da li'
  var old = castState.phone;
  if (old && old.media.item !== item) pcSave(old, false);
  // Da adesso si segue questo. Finche' la TV non l'ha aperto (opening) non le si chiede niente: parlerebbe ancora di quello di prima
  var p = castState.phone = { device: t.id, name: t.name, kind: t.kind, media: m, offset: off, audio: m.audio || 0, sub: sub, wait: wait, asked: Date.now(),
    state: 'loading', opening: true, position: start, duration: m.duration || 0, volume: old && old.device === t.id ? old.volume : null,
    saved: Date.now(), playing: false, at: 0, fails: 0 };
  castState.session = pcSession();
  castPaint();
  try {
    await pcDo('load', { device: t.id, url: pcUrl(m.video, off), mime: m.mime, seekable: !!m.seekable,
      title: m.title, subtitle: m.subtitle || '', poster: /^https?:/.test(m.poster || '') ? m.poster : '',
      sub_url: sub >= 0 && !wait ? pcUrl(m.sub, off, sub) : '', start: m.seekable ? start : 0, size: m.size || 0, duration: m.duration || 0 });
  } catch (e) {
    if (castState.phone !== p) return;     // intanto se n'e' chiesto un altro, o si e' interrotto
    pcFailed(t, item, e.message);
    // Quello di prima di solito e' gia' chiuso: ci si torna se la TV proprio non risponde (magari va ancora)
    var r = old && !old.opening ? await pcDo('status', { device: t.id }).catch(function () { return null; }) : {};
    if (castState.phone === p) castState.phone = r ? null : old;
    castPoll();
    throw e;
  }
  if (!castState.phone) return pcDo('stop', { device: t.id });       // interrotto mentre si apriva
  p.opening = false;
  p.at = p.saved = Date.now();
  // L'orario si conta da dove parte davvero (vedi load nel player)
  if (off && m.keyframe) api(m.keyframe.replace('{start}', Math.floor(off))).then(function (r) { p.offset = r.start; }, function () {});
}

// Una trasmissione che non va lascia una riga tra i problemi di riproduzione, come un video che non va qui
function pcFailed(t, item, why) {
  post('/playlog/' + item, { fatal: true, mode: 'Trasmetti dal telefono · ' + castKindIcon(t.kind), error: why }).catch(function () {});
}

function pcSession() {
  var p = castState.phone;
  if (!p) return null;
  var m = p.media;
  return { device: p.device, device_name: p.name, kind: p.kind, item: m.item, title: m.title, subtitle: m.subtitle || '',
    poster: m.poster_path || '', state: p.state, position: p.position, duration: p.duration, seekable: true, error: '',
    next: m.next_title || '', next_item: m.next_item || 0, audios: m.audios || [], audio: p.audio, subs: m.subs || [],
    sub: p.sub, sub_wait: p.wait, volume: p.volume, remotes: 1 };
}

function pcControl(b) {
  var p = castState.phone;
  if (!p || p.device !== b.device) return b.action === 'stop' ? pcDo('stop', b) : Promise.reject(new Error('Niente in onda su questa TV'));
  var t = { id: p.device, name: p.name, kind: p.kind };
  // In conversione (e per lingua e sottotitoli) il video riparte da li' con un indirizzo nuovo
  if (b.action === 'seek' && (p.opening || !p.media.seekable)) return pcStart(t, p.media.item, b.to, p.audio, p.sub);
  if (b.action === 'audio') return pcStart(t, p.media.item, p.position, b.to, p.sub);
  if (b.action === 'sub') {
    if (b.to === p.sub) return Promise.resolve({});
    p.sub = b.to;
    p.wait = b.to >= 0;
    p.asked = Date.now();
    return pcStart(t, p.media.item, p.position, p.audio, b.to, p);
  }
  if (b.action === 'next') return p.media.next_item ? pcNext(p) : Promise.resolve({});
  if (b.action === 'stop') { pcSave(p, false); castState.phone = castState.session = null; }
  if (p.opening && b.action !== 'volume') return Promise.resolve({});      // (lo stop lo da' pcStart, appena il video e' aperto)
  if (b.action === 'volume') return pcDo('volume', { device: b.device, by: b.to });
  if (b.action === 'seek') return pcDo('seek', { device: b.device, to: b.to - p.offset });
  return pcDo(b.action, { device: b.device });
}

function pcNext(p) {
  var next = p.media.next_item;
  return castTracksOf(next).then(function (go) {
    return pcStart({ id: p.device, name: p.name, kind: p.kind }, next, 0, go.audio, go.sub);
  });
}

// La ripresa la salva il telefono, come fa il player
function pcSave(p, ended) {
  if (!p || !p.playing) return;
  p.saved = Date.now();
  post('/progress/' + p.media.item, { position: p.position, duration: p.duration, ended: !!ended }).catch(function () {});
}

function pcPoll() {
  var p = castState.phone, turn = castState.turn;
  if (p && p.device !== castState.target.id) p = castState.phone = null;      // il video di un'altra TV, lasciata
  function show() { castState.session = pcSession(); castPaint(); }
  if (!p || p.opening) { show(); return; }
  pcDo('status', { device: p.device }).then(function (r) {
    if (castState.phone !== p || castState.turn !== turn) return;
    p.fails = 0;
    if (r.state === 'playing') p.playing = true;
    // Finito il video la TV dice «ferma, a 0»: vale l'ultimo punto visto
    if (r.state !== 'stopped' && (r.state !== 'loading' || r.position > 0)) p.position = p.offset + (r.position || 0);
    if (r.duration > 0 && p.media.seekable) p.duration = r.duration;
    p.state = r.state === 'stopped' && !p.playing ? 'loading' : r.state;
    var ended = r.state === 'stopped' && p.playing;
    if (!ended && !p.playing && Date.now() - p.at > 45000) {
      castState.phone = null;
      toast('La TV non riesce ad aprire il video');
      pcFailed(p, p.media.item, 'La TV non riesce ad aprire il video');
    } else if (ended) {
      var last = r.done !== false && p.duration > 0 && p.duration - p.position < 90;      // (chiuso sui titoli di coda: basta cosi')
      pcSave(p, last);
      if (last && p.media.next_item) {
        // Barra e notifica restano fino all'altro: tolta la notifica, col telefono in tasca Android ferma l'app
        p.state = 'loading';
        p.opening = true;
        p.playing = false;
        toast('Episodio successivo…');
        pcNext(p).then(castPoll, function (e) { toast(e.message); if (castState.phone === p) castState.phone = null; castPoll(); });
      } else {
        castState.phone = null;
        toast('Trasmissione finita');
      }
    } else if (p.playing && Date.now() - p.saved > 15000) pcSave(p, false);
    if (p.wait && r.state === 'playing' && Date.now() - p.asked > 4000) {
      p.asked = Date.now();
      pcStart({ id: p.device, name: p.name, kind: p.kind }, p.media.item, p.position, p.audio, p.sub, p).then(castPoll, function () {});
    }
    show();
    if (castState.phone) castState.timer = setTimeout(castPoll, location.hash === '#/cast' ? 1000 : 2000);
  }, function () {
    if (castState.phone !== p || castState.turn !== turn) return;
    if (++p.fails < 8) { show(); castState.timer = setTimeout(castPoll, 5000); return; }
    pcSave(p, false);
    castState.phone = null;
    toast('«' + p.name + '» non risponde più');
    show();
  });
}

function castStateLabel(s) {
  return s.state === 'loading' ? 'si apre sulla TV…' : (s.state === 'paused' ? 'in pausa' : 'in onda') + (s.sub_wait ? ' · preparo i sottotitoli' : '');
}

function castBar() {
  var bar = document.getElementById('castbar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'castbar';
    bar.hidden = true;
    document.body.appendChild(bar);
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cast]');
      if (b) { castControl(b.getAttribute('data-cast')); return; }
      if (e.target.closest('.cinfo')) location.hash = '#/cast';      // il telecomando a tutto schermo
    });
    bar.addEventListener('input', function (e) {
      if (!e.target.classList.contains('cseek')) return;
      castState.dragging = true;
      var t = bar.querySelector('.ctime');
      if (t) t.textContent = fmtTime(+e.target.value) + ' / ' + fmtTime(+e.target.max);
    });
    bar.addEventListener('change', function (e) {
      if (!e.target.classList.contains('cseek')) return;
      castState.dragging = false;
      castControl('seek', +e.target.value);
    });
  }
  return bar;
}

function renderCastBar() {
  renderCastButton();
  var s = castState.session;
  var bar = castBar();
  var hide = !s || /^#\/(play\/|cast$)/.test(location.hash);
  document.body.classList.toggle('crem', location.hash === '#/cast');
  bar.hidden = hide;
  document.body.classList.toggle('casting', !hide);
  if (hide || castState.dragging) return;
  var playing = s.state === 'playing';
  var dur = s.duration || 0;
  var html = '<div class="cinfo" role="button" aria-label="Apri il telecomando">' +
      (s.poster ? '<img src="' + esc(small(s.poster, 342)) + '" alt="">' : '<span class="cicon">' + IC.cast + '</span>') +
      '<div class="ctxt"><b>' + esc(s.title) + '</b><span>' + (s.subtitle ? esc(s.subtitle) + ' · ' : '') +
        'su ' + esc(s.device_name) + ' · ' + castStateLabel(s) + '</span></div></div>' +
    '<div class="cctl">' +
      '<button class="pbtn" data-cast="back" aria-label="Indietro di 10 secondi" title="Indietro di 10 secondi">' + castSkipIcon('rew', 10) + '</button>' +
      '<button class="pbtn main" data-cast="' + (playing ? 'pause' : 'play') + '" aria-label="' + (playing ? 'Pausa' : 'Riprendi') + '">' + (playing ? IC.pause : IC.play) + '</button>' +
      '<button class="pbtn" data-cast="fwd" aria-label="Avanti di 30 secondi" title="Avanti di 30 secondi">' + castSkipIcon('fwd', 30) + '</button>' +
      '<button class="pbtn" data-cast="stop" aria-label="Interrompi la trasmissione" title="Interrompi">' + IC.stop + '</button>' +
    '</div>' +
    '<div class="cline"><input class="cseek" type="range" min="0" max="' + Math.round(dur) + '" step="1" value="' + Math.round(s.position || 0) + '"' +
      (dur ? '' : ' disabled') + ' aria-label="Posizione"><span class="ctime num">' + fmtTime(s.position || 0) + (dur ? ' / ' + fmtTime(dur) : '') + '</span></div>';
  bar.innerHTML = html;
}

function castSkipIcon(kind, n) { return '<span class="sk">' + PIC[kind] + '<b>' + n + '</b></span>'; }

function castControl(what, to) {
  castWay();
  var s = castState.session;
  if (!s) return;
  if (what !== 'stop' && what !== 'pause') castAudioStart();
  var body = { device: s.device, action: what };
  if (what === 'back' || what === 'fwd') {
    body.action = 'seek';
    body.to = Math.max(0, (s.position || 0) + (what === 'back' ? -10 : 30));
  } else if (what === 'volup' || what === 'voldown') {
    body.action = 'volume';
    body.to = what === 'volup' ? 5 : -5;
  } else if (what === 'next') body.to = s.next_item;
  else if (to !== undefined) body.to = to;
  if (what === 'stop') { castDisconnect(); return; }
  if (body.action === 'seek') s.position = body.to;
  if (what === 'pause') s.state = 'paused';
  if (what === 'play') s.state = 'playing';
  if (what === 'next') toast('Episodio successivo…');
  renderCastBar();
  renderCastRemote();
  if (isAcct(body.device)) {
    var now = { state: s.state, position: s.position };
    if (body.action === 'volume' && s.volume !== null) now.volume = Math.max(0, Math.min(100, s.volume + body.to));
    if (body.action === 'audio' || body.action === 'sub') now[body.action] = body.to;
    acctGuess(body.device, now);
  }
  castCtl(body).then(function (r) {
    if (r && castState.session && castState.session.device === r.device) {
      castState.session = r;
      renderCastRemote();
    }
    if (body.action === 'volume' && r && typeof r.volume === 'number') {
      if (castState.phone) castState.phone.volume = r.volume;
      toast('Volume ' + r.volume + '%');
    }
    castPoll();
  }, function (e) { toast(e.message); castPoll(); });
}

// Con che lingua e sottotitoli parte un titolo sulla TV: vedi startTracks (se il server non risponde, decide lui)
function castTracksOf(id) { return playInfo(id).then(startTracks, function () { return {}; }); }

// Lingua audio e sottotitoli della TV, dal telefono. Quelli scelti si ricordano come nel player
// (la TV con l'app li ricorda da se')
function castTracks() {
  var s = castState.session;
  if (!s) return;
  var audios = s.audios || [], subs = s.subs || [];
  function keep(how, i) { if (s.kind !== 'app' && !isAcct(s.device)) playInfo(s.item).then(function (p) { how(p, i); }, function () {}); }
  function pickAudio() {
    openPicker('Lingua audio', audios.map(function (a, i) { return { value: String(i), label: a }; }), String(s.audio || 0),
      function (v) { castControl('audio', +v); keep(keepAudio, +v); toast('Audio: ' + audios[+v]); });
  }
  function pickSub() {
    openPicker('Sottotitoli', [{ value: '-1', label: 'Nessuno' }].concat(subs.map(function (x, i) { return { value: String(i), label: x }; })),
      String(s.sub === undefined ? -1 : s.sub), function (v) {
        castControl('sub', +v);
        keep(keepSub, +v);
        toast(+v >= 0 ? 'Sottotitoli: ' + subs[+v] : 'Sottotitoli disattivati');
      });
  }
  if (audios.length < 2 && !subs.length) { toast('Nessuna altra lingua o sottotitolo per questo video'); return; }
  if (audios.length < 2) { pickSub(); return; }
  if (!subs.length) { pickAudio(); return; }
  openPicker('Audio e sottotitoli', [
    { value: 'a', label: 'Lingua audio', count: esc(audios[s.audio || 0] || '') },
    { value: 's', label: 'Sottotitoli', count: s.sub >= 0 ? esc(subs[s.sub] || '') : 'No' }
  ], '', function (v) { if (v === 'a') pickAudio(); else pickSub(); });
}

// Quello che va sulla TV e' l'episodio di una serie? Si chiede una volta per titolo al server aperto
// (se e' il suo): nel telecomando compaiono «Episodi» e, con l'account, «Successivo»
function castShow(s) {
  if (s.sid && s.sid !== C.sid) return {};
  var c = castShow.last;
  if (c && c.item === s.item) return c;
  c = castShow.last = { item: s.item, show: 0, next: 0 };
  api('/items/' + s.item).then(function (x) {
    c.show = x.show_id || 0;
    c.next = x.next || 0;
    renderCastRemote();
  }, function () {
    setTimeout(function () { if (castShow.last === c) castShow.last = null; }, 15000);      // si riprova piu' tardi
  });
  return c;
}

function castEpisodes() {
  var s = castState.session;
  if (!s) return;
  api('/shows/' + castShow(s).show).then(function (x) {
    pickEpisode(x, s.item, function (id) { if (id !== s.item) castSend(id, null); });
  }).catch(function (e) { toast(e.message); });
}

// Il telecomando a tutto schermo (#/cast): locandina, barra, play/pausa, salti,
// lingua e sottotitoli, volume, episodi, interrompi
function castRemotePage() {
  if (!castOn()) { setTimeout(function () { location.replace('#/home'); }, 0); return ''; }
  return {
    html: '<div class="castremote" id="castremote"></div>',
    mount: function () {
      var box = document.getElementById('castremote');
      box.addEventListener('click', function (e) {
        var b = e.target.closest('[data-cr]');
        if (!b) return;
        var what = b.getAttribute('data-cr');
        if (what === 'close') goBack();
        else if (what === 'menu') castMenu();
        else if (what === 'tracks') castTracks();
        else if (what === 'episodes') castEpisodes();
        else if (what === 'here') castHere();
        else castControl(what);
      });
      box.addEventListener('input', function (e) {
        if (!e.target.classList.contains('crseek')) return;
        castState.dragging = true;
        var t = box.querySelector('.crcur');
        if (t) t.textContent = fmtTime(+e.target.value);
      });
      box.addEventListener('change', function (e) {
        if (!e.target.classList.contains('crseek')) return;
        castState.dragging = false;
        castControl('seek', +e.target.value);
      });
      renderCastRemote(true);
      castPoll();
    }
  };
}

function renderCastRemote(force) {
  var box = document.getElementById('castremote');
  if (!box || (castState.dragging && !force)) return;
  var t = castState.target, s = castState.session;
  if (!t) return;
  var head = '<div class="crtop"><button class="pbtn" data-cr="close" aria-label="Chiudi il telecomando">' + IC.back + '</button>' +
    '<span class="crdev">' + IC.cast + '<span>' + esc(t.name) + '</span>' +
      (s && s.remotes > 1 ? '<em class="crcount" title="Telefoni collegati">' + s.remotes + '</em>' : '') + '</span>' +
    '<button class="pbtn" data-cr="menu" aria-label="Opzioni di trasmissione">' + IC.dots + '</button></div>';
  if (!s) {
    box.innerHTML = head + '<div class="crempty">' + IC.cast + '<h2>Collegato a ' + esc(t.name) + '</h2>' +
      '<p>Scegli un film o un episodio e premi Play: partirà sulla TV e da qui lo comandi.</p>' +
      '<a class="btn primary f" href="#/home">Scegli cosa guardare</a></div>';
    return;
  }
  var playing = s.state === 'playing', dur = s.duration || 0, pos = s.position || 0;
  var pct = dur ? Math.max(0, Math.min(100, pos / dur * 100)) : 0;
  var hasTracks = (s.audios || []).length > 1 || (s.subs || []).length > 0, show = castShow(s).show;
  var sig = JSON.stringify([s.title, s.subtitle, s.poster, s.state, Math.round(pos), dur, s.audio, s.sub, s.sub_wait, s.volume, s.next_item, show, t.name, s.remotes]);
  if (!force && box.getAttribute('data-sig') === sig) return;
  box.setAttribute('data-sig', sig);
  box.style.setProperty('--crbg', s.poster ? 'url("' + small(s.poster, 342).replace(/"/g, '%22') + '")' : 'none');
  box.innerHTML = head +
    '<div class="crart">' + (s.poster ? '<img src="' + esc(s.poster) + '" alt="">' : '<span class="cicon">' + IC.cast + '</span>') + '</div>' +
    '<div class="crinfo"><b>' + esc(s.title) + '</b>' + (s.subtitle ? '<span>' + esc(s.subtitle) + '</span>' : '') +
      '<small>' + (s.error ? esc(s.error) : 'In riproduzione su ' + esc(s.device_name) + ' · ' + castStateLabel(s)) + '</small></div>' +
    '<div class="crline"><input class="crseek" type="range" min="0" max="' + Math.round(dur) + '" step="1" value="' + Math.round(pos) + '"' +
      (dur ? '' : ' disabled') + ' style="--crp:' + pct.toFixed(1) + '%" aria-label="Posizione">' +
      '<div class="crtimes num"><span class="crcur">' + fmtTime(pos) + '</span><span>' + (dur ? '−' + fmtTime(Math.max(0, dur - pos)) : '') + '</span></div></div>' +
    '<div class="crctl">' +
      '<button class="pbtn" data-cr="back" aria-label="Indietro di 10 secondi">' + castSkipIcon('rew', 10) + '</button>' +
      '<button class="pbtn main" data-cr="' + (playing ? 'pause' : 'play') + '" aria-label="' + (playing ? 'Pausa' : 'Riprendi') + '">' + (playing ? IC.pause : IC.play) + '</button>' +
      '<button class="pbtn" data-cr="fwd" aria-label="Avanti di 30 secondi">' + castSkipIcon('fwd', 30) + '</button></div>' +
    '<div class="crrow">' +
      '<button class="crbtn" data-cr="tracks"' + (hasTracks ? '' : ' disabled') + '>' + PIC.subs + '<span>Audio e sottotitoli</span></button>' +
      '<span class="crvol"><button class="pbtn" data-cr="voldown" aria-label="Abbassa il volume">−</button>' +
        '<span class="num">' + IC.vol + (typeof s.volume === 'number' ? ' ' + s.volume + '%' : '') + '</span>' +
        '<button class="pbtn" data-cr="volup" aria-label="Alza il volume">+</button></span>' +
      (show ? '<button class="crbtn" data-cr="episodes">' + PIC.eps + '<span>Episodi</span></button>' : '') +
      (s.next_item ? '<button class="crbtn" data-cr="next">' + IC.next + '<span>Successivo</span></button>' : '') +
      '<button class="crbtn" data-cr="here">' + PIC.here + '<span>Guarda qui</span></button>' +
      '<button class="crbtn" data-cr="stop">' + IC.stop + '<span>Interrompi</span></button>' +
    '</div>';
}

// Dal player nativo del telefono («Trasmetti»): si sceglie la TV e il video continua li'
window.fpCastFrom = function (o) {
  if (!o || !o.id || !canCast()) return;
  if (castOn()) castSend(o.id, o.at); else castPick(o.id, o.at);
};

// La TV con l'app e' a sua volta una destinazione: mentre e' aperta si fa viva col
// server ogni paio di secondi e, se dal telefono arriva un titolo, lo apre nel suo
// player (che poi prende da solo pausa, salti, lingua, sottotitoli, volume e stop).
// Vale per l'app Android TV e per la TV Samsung con l'app (o il browser della TV).
var castId = (function () {
  if (!TVLOOK) return '';
  try {
    var k = localStorage.getItem('bp_cast_id');
    if (!k) { k = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); localStorage.setItem('bp_cast_id', k); }
    return k;
  } catch (e) { return ''; }
})();

function tvName() {
  if (!TV) return smartTvName();
  return 'TV' + (UA.model ? ' · ' + UA.model : '');
}

// L'indirizzo della TV nella rete di casa (dall'app Android): il server la riconosce
// tra i Chromecast e trasmette sempre con l'app
function tvLanIp() {
  if (tvLanIp.v === undefined) tvLanIp.v = APP && typeof tvApp.lanIp === 'function' ? String(callSafe(function () { return tvApp.lanIp(); }) || '') : '';
  return tvLanIp.v === 'true' ? '' : tvLanIp.v;
}

// L'app va in secondo piano (o la TV la congela): lo dice subito al server, che
// allora la riapre lui quando un telefono trasmette, invece di aspettarla
function castGone() {
  if (!castId) return;
  if (auth && auth.user && castHome()) post('/cast/app/poll', { id: castId, name: tvName(), source: 'web', state: 'gone', ip: tvLanIp(), wait: 0 }).catch(function () {});
  if (acctTvOk() && !player) cloud('POST', '/cast/tv', { id: castId, source: 'web', state: 'gone' }).catch(function () {});
}
if (castId) {
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') castGone(); });
  window.addEventListener('pagehide', castGone);
}

// Sulla TV: l'icona Trasmetti col numero dei telefoni collegati (in alto a destra)
function castRemotesBadge(n) {
  var was = castRemotesBadge.n || 0;
  castRemotesBadge.n = n;
  var b = document.getElementById('castremotes');
  if (!n) { if (b) b.hidden = true; return; }
  if (!b) {
    b = document.createElement('div');
    b.id = 'castremotes';
    b.setAttribute('role', 'status');
  }
  // In fila coi pulsanti in alto a destra, per primo: cosi' non copre il server
  var bar = document.getElementById('activity');
  if (bar && b.parentNode !== bar) bar.insertBefore(b, bar.firstChild);
  b.hidden = false;
  b.title = n === 1 ? 'Un telefono collegato' : n + ' telefoni collegati';
  b.innerHTML = IC.cast + '<b class="num">' + n + '</b>';
  if (n > was) toast(n === 1 ? 'Telefono collegato' : 'Telefono collegato · ' + n + ' in tutto');
}

// (col video aperto i comandi li prende il player)
function castListen() {
  if (!castId) return;
  if (document.visibilityState !== 'visible' || player || !auth || !auth.user || !castHome()) { setTimeout(castListen, 1000); return; }
  post('/cast/app/poll', { id: castId, name: tvName(), source: 'web', state: 'idle', ip: tvLanIp() }).then(function (r) {
    castRemotesBadge(r.remotes || 0);
    (r.commands || []).forEach(function (c) {
      if (c.cmd === 'load') { toast('Arriva dal telefono…'); play.at = 0; play(c.item, false, c.at); }
    });
    setTimeout(castListen, 300);
  }, function () { setTimeout(castListen, 5000); });
}
setTimeout(castListen, 2000);

// TV Samsung dell'account con l'app vecchia: il telefono Android (che la installa) propone
// di aggiornarla da qui, una volta per versione. Serve la TV accesa con BunkerPlex aperto
// e, nella sua Modalita' sviluppatore, l'IP di questo telefono come IP del PC host.
function tzOffer(tvs) {
  if (!phoneTvOk() || typeof tvApp.ssInstall !== 'function' || modalState) return;
  var tv = tvs.filter(function (x) { return x.tz && x.tz.ip && x.tz.latest && verNewer(x.tz.latest, x.tz.ver); })[0];
  if (!tv) return;
  var key = 'bpTzAsked:' + tv.id + ':' + tv.tz.latest;
  if (localStorageGet(key)) return;
  try { localStorage.setItem(key, '1'); } catch (e) { /* chiede di nuovo */ }
  confirmBox('Sulla TV «' + tv.name + '» c\'è BunkerPlex ' + tv.tz.ver + ': è uscita la ' + tv.tz.latest + '. Aggiornarla da questo telefono?',
    'Aggiorna la TV', function () {
      if (C.token && typeof tvApp.ssAccount === 'function') callSafe(function () { tvApp.ssAccount(C.token); });
      callSafe(function () { tvApp.ssInstall(tv.tz.ip); });
      tvApp.openTvInstall();
    });
}

// La TV con l'app, con l'account: si fa viva anche col servizio account, cosi' la
// trovano i telefoni dello stesso account ovunque siano. Un titolo arrivato da li'
// puo' essere di un altro server (quello che il telefono sta guardando): la TV lo apre.
// Va bene anche ferma sull'elenco dei server: appena accesa la si trova, senza toccare il telecomando.
function acctTvOk() { return CENTRAL && TVLOOK && !!castId && !!C.token && (!!(auth && auth.user) || cChoosing()); }
function acctListen() {
  var later = function (ms) { setTimeout(acctListen, ms); };
  if (!acctTvOk() || document.visibilityState !== 'visible' || player || cOpening) { later(2000); return; }
  var me = { id: castId, name: tvName(), ip: tvLanIp(), source: 'web', state: 'idle', sid: C.sid || '' }, t0 = Date.now();
  if (TIZEN_APP) me.tz = { ver: tzVersion(), latest: tzLatest.version || '', ip: tzIp() };
  cloud('POST', '/cast/tv?wait=15', me).then(function (r) {
    r.commands.forEach(acctLoad);
    later(askAgain(t0, 4000));
  }, function () { later(15000); });
}
setTimeout(acctListen, 2500);

async function acctLoad(c) {
  if (c.cmd !== 'load' || !c.item) return;
  toast('Arriva dal telefono…');
  while (cOpening) await pause(200);          // se ne stava aprendo uno a mano
  if (!(await cOpenFor(c.sid))) return;
  play.at = 0;
  play(c.item, false, c.at);
}

Object.assign(actions, {
  cast: function (id) { castPick(id, null); },
  castmenu: function () { castMenu(); }
});
