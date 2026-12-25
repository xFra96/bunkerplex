// ---------------------------------------------------------------- Raggiungere un server
// Un server ha piu' indirizzi: questo PC, la rete di casa, Internet. Va bene il primo che
// risponde, con la precedenza a quelli di casa (piu' veloci, e vanno anche senza Internet). Quale
// sia dipende da dove ci si trova, e puo' cambiare con l'app aperta: si passa sempre da cFind.

function pause(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }

function anyOf(list) {
  return new Promise(function (ok, ko) {
    var left = list.length;
    if (!left) { ko(new Error('nessun indirizzo')); return; }
    list.forEach(function (p) { p.then(ok, function () { if (--left === 0) ko(new Error('non raggiungibile')); }); });
  });
}

// Risponde, ed e' proprio quel server (sid)? (Nell'interfaccia servita dal server non c'e' da chiederselo)
function cProbe(base, sid, wait) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var t = setTimeout(function () { if (ctl) ctl.abort(); }, Math.max(wait || 0, 3500));
  return fetch(base + '/api/info', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      clearTimeout(t);
      if (j.app !== 'bunkerplex' || sid && j.sid !== sid) throw new Error('un altro server');
      return base;
    }, function (e) { clearTimeout(t); throw e; });
}

// ---- La rete di casa

function cLocalCandidates(s) {
  var out = [], a = s.addresses || {};
  if (a.secure_lan) out.push(lanUrl(a.secure_lan));
  // Indirizzo di casa in http: nelle app passa dall'app; Chrome lo permette con il
  // permesso «Accesso alla rete locale» (un browser senza quel permesso lo blocca, e si va online).
  // I server di prima mandano https://IP:32501: se ne prende solo l'IP
  var lan = /^https?:\/\/([\d.]+):\d+$/.exec(a.lan || '');
  if (lan) out.push(lanUrl('http://' + lan[1] + ':32500'));
  // Il server su questo stesso PC: solo da un computer (su telefono e TV non c'e')
  if (s.role === 'owner' && !APP && UA.computer) out.push('http://localhost:32500');
  return out;
}

// Chrome chiede il permesso prima di lasciar parlare un sito su Internet (questa app)
// con la rete di casa o con questo PC («Accesso alla rete locale»). Senza quel permesso
// il collegamento locale non parte e si passa da Internet.
//   'granted' | 'prompt' (ancora da chiedere) | 'denied' | '' (browser senza permesso: va da se')
var lnaCache = { at: 0, v: '' };
function lnaState() {
  if (APP || !CENTRAL || !navigator.permissions || !navigator.permissions.query) return Promise.resolve('');
  if (Date.now() - lnaCache.at < 3000) return Promise.resolve(lnaCache.v);
  function q(name) {
    return navigator.permissions.query({ name: name }).then(function (p) { return p.state; }, function () { return ''; });
  }
  return Promise.all([q('local-network-access'), q('local-network'), q('loopback-network')]).then(function (st) {
    var known = st.filter(Boolean);
    // Il piu' permissivo vince: basta che uno dei due (rete o questo PC) sia permesso
    var v = known.indexOf('granted') >= 0 ? 'granted' : known.indexOf('prompt') >= 0 ? 'prompt' : known.length ? 'denied' : '';
    lnaCache = { at: Date.now(), v: v };
    return v;
  });
}

// Prova gli indirizzi locali: entro wait ms (con il permesso da chiedere si aspetta
// la risposta di chi guarda, fino a un minuto)
function cLocalTry(s, wait) {
  var c = cLocalCandidates(s);
  if (!c.length) return Promise.reject(new Error('nessun indirizzo locale'));
  var probes = c.map(function (b) { return cProbe(b, s.sid, wait); });
  var pc = c.indexOf('http://localhost:32500');
  return Promise.race([anyOf(probes), pause(wait).then(function () { throw new Error('locale non raggiungibile'); })])
    .then(function (base) {
      // Sul PC del server risponde anche l'IP di casa: si preferisce localhost
      if (pc < 0 || base === c[pc]) return base;
      return Promise.race([probes[pc], pause(800).then(function () { return base; })]).catch(function () { return base; });
    })
    .then(function (base) { s.local = true; s.localBase = base; s.reach = reachOf(base); return base; });
}

// Quanto aspettare il locale: con il permesso gia' dato basta poco (o risponde subito
// o non siamo in casa); da chiedere, il tempo di rispondere a Chrome, ma solo se il
// servizio dice che siamo nella stessa rete (fuori casa niente domande inutili)
function cLocalWait(s, st) {
  if (st === 'denied') return 0;
  if (st === 'prompt') return s.local || cache.lnaAsk ? 60000 : 0;
  return 1500;
}

// I server dell'elenco che rispondono nella rete di casa: i propri, e quelli degli altri
// quando si e' nella loro rete (a casa loro)
function cLocalProbe(list) {
  var mine = list.filter(function (s) { return (s.role === 'owner' || s.netLocal) && s.online !== false; });
  return lnaState().then(function (st) {
    cache.lna = st;
    return Promise.all(mine.map(function (s) {
      var wait = cLocalWait(s, st);
      if (!wait) return null;
      // Il servizio aveva detto «stessa rete» ma il locale non risponde: si va online
      return cLocalTry(s, wait).catch(function () {
        s.local = false; s.localBase = ''; s.localMiss = st;
      });
    }));
  }).then(function () { return lnaState(); }).then(function (st) { cache.lna = st; });
}

// Come si arriva da qui a un server dell'elenco: locale (stessa rete o questo PC),
// online (indirizzo pubblico, che si accende quando serve) o '' (spento, o senza indirizzo pubblico)
function cReach(s) {
  if (s.online === false) return '';
  if (s.local && (s.localBase || APP)) return s.reach === 'pc' ? 'pc' : 'lan';
  return s.addresses && s.addresses.public ? 'net' : '';
}

// ---- Da fuori casa
// L'indirizzo pubblico del server (Funnel) si accende solo quando serve. Si chiede al servizio
// di svegliarlo e si aspetta che il server dica «acceso» PRIMA di cercarne il nome: a Funnel
// spento il nome non esiste, e il telefono si ricorda «inesistente» per minuti (un amico da
// iPhone ha aspettato 5 minuti, 20/12). Il servizio risponde appena e' acceso, o dopo 7
// secondi: allora si richiede, come quando manca Internet, finche' over() non dice basta.
// Un server di prima della 3.104.1 non lo dice (on: null): si prova subito. Se non risponde
// si ricomincia dalla domanda: puo' essersi appena spento, o il server lo sta riavviando.
async function cWake(s, over) {
  var pub = lanUrl(s.addresses && s.addresses.public);
  if (!pub) throw new Error('nessun indirizzo');
  while (!over()) {
    var w = await cloud('POST', '/servers/' + s.sid + '/wake?wait=7').catch(function (e) {
      if (!e.down) throw e;                            // non e' piu' tra quelli che si possono aprire
      return e.status ? { on: null } : pause(1000);    // il servizio e' fermo (l'indirizzo puo' essere acceso), o manca Internet
    });
    if (!w || w.on === false) continue;
    if (w.fresh) await pause(4000);     // il nome appena acceso fa il giro di Internet
    try { return await cProbe(pub, s.sid, 5000); } catch (e) { await pause(1500); }
  }
  throw new Error('da fuori casa non risponde');
}

// ---- Dove risponde
// La rete di casa parte con `head` millisecondi di vantaggio, poi si chiede anche da Internet, e
// va bene il primo che risponde. Finche' si cerca, in casa si riprova: il server puo' essersi
// appena riavviato. Chi non ha un indirizzo pubblico si puo' cercare solo in casa: si insiste
// se era gia' aperto (e' caduto il Wi-Fi, o si riavvia), se no si dice subito che non c'e'.
async function cSearch(s, head) {
  var pub = s.addresses && s.addresses.public, open = C.base && C.sid === s.sid;
  var end = Date.now() + (pub ? 75000 : open ? 20000 : 0), done = false;
  var over = function () { return done || Date.now() > end; };
  var lna = await lnaState(), asks = lna === 'prompt';      // (da chiedere: si aspetta la risposta di chi guarda)
  // Appena provato dall'elenco senza risposta, con lo stesso permesso: non si riprova
  var wait = s.localMiss === lna && !asks ? 0 : cLocalWait(s, lna);
  var first = wait ? cLocalTry(s, wait) : Promise.reject(new Error('non in casa'));
  var again = function (e) {
    if (!wait || asks || over()) throw e;
    return pause(500).then(function () { return cLocalTry(s, wait); }).catch(again);
  };
  var net = Promise.race([first.catch(function () {}), pause(asks ? wait : head)])
    .then(function (base) { return base || cWake(s, over); })
    .catch(function (e) { if (e.status) done = true; throw e; });
  try {
    return await anyOf([first.catch(again), net]);
  } catch (e) {
    e = new Error('non raggiungibile');
    e.net = true;
    throw e;
  } finally { done = true; }
}

// La stessa ricerca vale per tutti quelli che la chiedono, e per un minuto dopo: il server che
// si aprira' si cerca gia' mentre si sceglie (cPrepare), e quando lo si tocca e' gia' trovato.
var cFound = {};
function cFind(s, head) {
  var f = cFound[s.sid];
  if (!f || Date.now() > f.until) {
    // Per il servizio siamo nella sua rete: gli si da' il tempo di rispondere da li'
    f = cFound[s.sid] = { until: Infinity, run: cSearch(s, head === undefined ? (s.local ? 2500 : 400) : head) };
    f.run.then(function () { f.until = Date.now() + 60000; }, function () { f.until = 0; });
  }
  return f.run;
}

// Appena aperta l'app, col primo elenco dal servizio: il server che quasi di sicuro si aprira'
// (quello gia' scelto, l'ultimo aperto da qui, il proprio, o l'unico che c'e'). Da fuori casa il suo
// indirizzo pubblico si accende intanto che si sceglie (Francesco 23/12). Solo quello: gli altri a chi li tocca.
function cPrepare(list) {
  var sid = cOpenPending() || C.sid || C.last;
  var one = function (ok) { return list.filter(ok)[0]; };
  var s = one(function (x) { return x.sid === sid; }) || one(function (x) { return x.role === 'owner' || list.length === 1; });
  if (s && s.online !== false && !C.base) cFind(s).catch(function () {});
}

// Se dura piu' di un attimo lo si dice a chi aspetta (un server scelto, una pagina), finche' dura
function cTell(name, run) {
  var n = 0;
  var say = function () {
    if (!cOpening && !pageWaits) return;
    n++;
    toast(n > 4 ? name + ' non risponde: continuo a provare…' : 'Mi collego a ' + name + (n > 1 ? ': ancora qualche secondo…' : '…'));
  };
  var first = setTimeout(say, 900), more = setInterval(say, 2500);
  var end = function () { clearTimeout(first); clearInterval(more); };
  run.then(function () { end(); if (n) toastOff(); }, end);
  return run;
}

// ---- Il server aperto, quando cambia qualcosa
// Il server aperto puo' non rispondere piu' dove rispondeva: si e' usciti di casa (o rientrati),
// il suo indirizzo pubblico si e' spento, si sta riavviando. Allora lo si cerca di nuovo prima di
// chiedergli altro: le richieste aspettano (cReady, da answer), e chi guarda non deve fare niente.
var cSure = true;            // e' dove si sa
var cSeek = null;            // lo si sta cercando
var cHead = 0;               // quanto aspettare la rete di casa prima di provare anche da Internet

// Finche' non lo si sa (body.lost) aspettano anche le immagini non ancora caricate: chiederle a un
// indirizzo spento lo farebbe ricordare «inesistente» (vedi cWake)
function cKnown(yes) {
  if (cSure && !yes) setTimeout(function () { if (!cSure) castPoll(); }, 700);      // il telecomando intanto passa dall'account (castWay)
  cSure = yes;
  document.body.classList.toggle('lost', !yes);
}

function noAnswer() {
  var e = new Error((CENTRAL && C.name || 'Il server') + ' non risponde: controlla la connessione, e che il PC sia acceso');
  e.net = true;
  return e;
}

function cReady() {
  if (!cSure && !cSeek && C.base) {
    var run = cSeek = cAgain(), end = function () { if (cSeek === run) cSeek = null; };
    run.then(end, end);
  }
  return cSeek || Promise.resolve();
}

// In casa un server lento a rispondere resta quello di casa: gli si danno 3 secondi. Se si e'
// appena tornati, o e' cambiata la rete, molto meno: probabilmente si e' fuori.
function cLost(head) {
  if (!C.base) return;
  cKnown(false);
  if (!cSeek) { cFound = {}; cHead = head || 3000; }
  cReady().catch(function () {});
}

async function cAgain() {
  var was = C.base;
  delete C.server.localMiss;           // «non in casa» valeva per dove si era prima
  var base = await cTell(C.name, cFind(C.server, hereReach() === 'net' ? 0 : cHead)).catch(function () { throw noAnswer(); });
  if (C.base !== was) return;          // intanto se n'e' scelto un altro
  cKnown(true);
  C.base = base;
  castMoved();
  if (base === was) return;
  renderActivity();
  if (player) player.moved(); else redraw();
}

// Una richiesta al server aperto, dovunque risponda: se non risponde piu' li' lo si ritrova e la
// si ripete. Una scrittura solo se adesso risponde da un'altra parte: se no forse era arrivata.
async function cCall(send, read) {
  for (var again = false; ; again = true) {
    await cReady();
    var base = C.base;
    if (!base) throw new Error('Scegli un server');
    try {
      return await cStill(base, cMediaKey(false).catch(function () {}).then(send));
    } catch (e) {
      if (e.net || again) throw noAnswer();
    }
    if (C.base === base) { cLost(); await cReady(); }
    if (C.base === base && !read) throw noAnswer();
  }
}

// La risposta tarda: il server e' ancora li'? Si guarda ogni 5 secondi, senza lasciare la
// richiesta. Se intanto risponde da un'altra parte (o da nessuna) non la si aspetta piu'.
function cStill(base, run) {
  var done = false, end = function () { done = true; };
  var look = function () {
    if (done) return run;
    if (C.base === base) cLost();
    return cReady().then(function () {
      if (C.base !== base) throw new Error('risponde da un\'altra parte');
      return wait();
    });
  };
  var wait = function () { return Promise.race([run, pause(5000).then(look)]); };
  run.then(end, end);
  return wait();
}

// Si torna nell'app dopo un minuto o piu' (telefono in tasca, TV in standby), o cambia la rete
function cBack() {
  if (!CENTRAL || !C.token) return;
  cFound = {};
  cLost(TVLOGIN ? 3000 : 400);         // una TV non esce di casa: la rete ci mette un po' a tornare
  cReady().then(function () { warmPlayer(0); }, function () {});
  live();
  cRefresh().then(cPrepare).catch(function () {});
}
var hiddenAt = 0;
document.addEventListener('visibilitychange', function () {
  if (document.hidden) hiddenAt = Date.now();
  else if (Date.now() - hiddenAt > 60000) cBack();
});
function netChanged() { line.at = 0; cBack(); }         // e con la rete la velocita' della linea
window.addEventListener('online', netChanged);
if (navigator.connection && navigator.connection.addEventListener) {
  var netType = navigator.connection.type;          // (cambia anche per la sola velocita': conta il tipo)
  navigator.connection.addEventListener('change', function () {
    if (navigator.connection.type === netType) return;
    netType = navigator.connection.type;
    netChanged();
  });
}
