// ---------------------------------------------------------------- PWA centrale
// La stessa interfaccia, servita dal servizio account (<meta name="bp-central">):
// si entra con l'account (qui, non su un server), si sceglie il server dall'elenco
// del servizio e ci si collega direttamente, prima per la rete di casa (nome https
// con certificato valido), poi su questo PC (localhost). Il server da' una sessione
// in cambio del gettone d'accesso (/api/auth/access, intestazione X-BP-Session);
// video e immagini portano una chiave nel percorso (/k/<chiave>/api/...).
// I server degli amici si aprono dal proprio server, come prima (src = f<n>).
var CENTRAL = !!document.querySelector('meta[name="bp-central"]');
// profiles: i profili dell'account (GET /profiles, null = non ancora letti o servizio
// irraggiungibile); pid: il profilo scelto in «Chi guarda?» su questo dispositivo
var C = { token: '', user: null, sid: '', owner: 0, name: '', role: '', base: '', session: '', mkey: '', mexp: 0, reads: false, list: null, friends: [], error: '',
  profiles: null, pid: null };
var C_SAVED = ['token', 'user', 'pid'];
// Il server aperto vale solo finche' l'app (o la scheda) resta aperta: a ogni nuova
// apertura si parte dall'elenco dei server (Francesco 18/12)
var C_OPEN = ['sid', 'owner', 'name', 'role'];

function cSave() {
  var o = {}, w = {};
  C_SAVED.forEach(function (k) { o[k] = C[k]; });
  C_OPEN.forEach(function (k) { w[k] = C[k]; });
  try {
    localStorage.setItem('bpCentral', JSON.stringify(o));
    sessionStorage.setItem('bpCentralOpen', JSON.stringify(w));
  } catch (e) { /* niente */ }
  cShareToken();
}

// Il gettone dell'account all'app Android del telefono: l'installazione sulle TV Samsung
// lo usa per chiedere il certificato anche quando poi si guarda dal server di casa
// (dove la pagina non ce l'ha). Subito, prima di passare al server.
function cShareToken() {
  if (!APP || !C.token || typeof tvApp.ssAccount !== 'function' || cShareToken.sent === C.token) return;
  cShareToken.sent = C.token;
  callSafe(function () { tvApp.ssAccount(C.token); });
}

function cLoad() {
  try {
    var o = JSON.parse(localStorage.getItem('bpCentral')) || {};
    C_SAVED.forEach(function (k) { if (o[k] !== undefined) C[k] = o[k]; });
    var w = JSON.parse(sessionStorage.getItem('bpCentralOpen')) || {};
    C_OPEN.forEach(function (k) { if (w[k] !== undefined) C[k] = w[k]; });
  } catch (e) { /* niente */ }
}
if (CENTRAL) { cLoad(); cShareToken(); }

// Sessione su un server, per non crearne una nuova a ogni apertura
function cSessKey(sid) { return 'bpSess:' + sid; }
function cSessGet(sid) {
  try { return JSON.parse(localStorage.getItem(cSessKey(sid))) || null; } catch (e) { return null; }
}
function cSessSet(sid, v) {
  try { if (v) localStorage.setItem(cSessKey(sid), JSON.stringify(v)); else localStorage.removeItem(cSessKey(sid)); } catch (e) { /* niente */ }
}

// Chiamata al servizio account (stesso indirizzo della pagina)
function cloud(method, path, body) {
  if (method === 'GET') return once('cloud ' + C.token + path, function () { return cloudText(method, path); }).then(parsed);
  var end = function () { asked = {}; };
  end();
  var req = cloudText(method, path, body);
  req.then(end, end);
  return req.then(parsed);
}
function cloudText(method, path, body) {
  var h = { Accept: 'application/json' };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (C.token) h.Authorization = 'Bearer ' + C.token;
  return fetch(path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }).catch(function () {
    cOffline();
    throw new Error('Il servizio account non risponde: controlla la connessione');
  }).then(function (r) {
    return r.text().then(function (text) {
      // (un PIN sbagliato e' 401 ma non vuol dire che l'accesso e' scaduto)
      if (r.status === 401 && C.token && !/^\/(login|resolve|lookup|activate|magic|google|reset|profiles\/\d+\/open)/.test(path)) {
        cForget();
        setTimeout(render, 0);
      }
      if (r.ok) return text;
      var j = parsed(text) || {};
      var err = new Error(j.detail || ('Errore ' + r.status));
      err.data = j;
      err.status = r.status;
      throw err;
    });
  });
}

// La password non lascia mai il dispositivo: al servizio va l'impronta (come dal server)
async function cVerifier(username, password) {
  var enc = new TextEncoder();
  var key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  var bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 200000,
    salt: enc.encode('bunkerplex:' + String(username).trim().toLowerCase()) }, key, 256);
  return Array.prototype.map.call(new Uint8Array(bits), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
}

async function cUsername(name) {
  name = String(name || '').trim();
  return name.indexOf('@') > 0 ? (await cloud('POST', '/resolve', { email: name })).username : name;
}

function cEntered(r, offer) {
  // Verifica in due passaggi: la password andava bene, ora il codice (vedi c2faPage)
  if (r && r.need_2fa) {
    cache.c2fa = { ticket: r.ticket, user: (r.user && r.user.username) || '', offer: offer };
    C.error = '';
    return;
  }
  C.token = r.token;
  C.user = r.user;
  C.error = '';
  cSave();
  if (PHONE_APP) setTimeout(noticeAuto, 2000);   // notifiche del telefono accese da sole
}

// Via dal server scelto (non dall'account)
function cDrop() {
  C.base = ''; C.session = ''; C.mkey = ''; C.mexp = 0; C.reads = false;
  auth = null;
  conflicts = null;
  dropCached();
  libsLoadedAt = 0;
  railSignature = '';
}

// Via anche dall'account (su questo dispositivo)
function cForget() {
  cDrop();
  C.token = ''; C.user = null; C.sid = ''; C.list = null; C.friends = []; C.profiles = null; C.pid = null;
  cache.pinAsk = null; cache.pEdit = null;
  cSave();
}

// Il biglietto di un profilo (POST /profiles/:id/open, 30 giorni): si tiene per
// profilo e si ripassa a ogni server, cosi' il PIN si chiede solo quando si sceglie
function cTicketKey(pid) { return 'bpTicket:' + (C.user && (C.user.id || C.user.username) || '') + ':' + pid; }
function cTicketGet(pid) {
  if (pid === null || pid === undefined) return '';
  try {
    var t = JSON.parse(localStorage.getItem(cTicketKey(pid)));
    return t && t.ticket && t.exp - Date.now() / 1000 > 300 ? t.ticket : '';
  } catch (e) { return ''; }
}
function cTicketSet(pid, ticket, exp) {
  try {
    if (ticket) localStorage.setItem(cTicketKey(pid), JSON.stringify({ ticket: ticket, exp: exp || 0 }));
    else localStorage.removeItem(cTicketKey(pid));
  } catch (e) { /* niente */ }
}

// I profili dell'account dal servizio: una volta per apertura (e dopo ogni modifica)
async function cProfiles(force) {
  if (C.profiles && !force) return C.profiles;
  // Non riuscito da poco (servizio irraggiungibile o di prima): non si richiede a ogni pagina
  if (!force && Date.now() - (cProfiles.failed || 0) < 60000) return C.profiles;
  try {
    var r = await cloud('GET', '/profiles');
    C.profiles = r.profiles || [];
    if (C.pid !== null && !C.profiles.some(function (p) { return p.id === C.pid; })) { C.pid = null; cSave(); }
  } catch (e) {
    // Servizio irraggiungibile (o di prima, senza profili): C.profiles resta null e
    // «Chi guarda?» lo chiede il server, come prima
    cProfiles.failed = Date.now();
  }
  return C.profiles;
}

// Si chiede «Chi guarda?» (come Netflix): con piu' profili, o con un solo profilo con il PIN.
// Una volta per dispositivo: il profilo scelto resta (anche chiudendo l'app) finche' non
// si cambia da «Cambia profilo», finche' esiste e, se ha il PIN, finche' vale il suo biglietto.
function cNeedWho() {
  var list = C.profiles || [];
  if (!list.length) return false;
  if (list.length === 1 && !list[0].pin) {
    if (C.pid !== list[0].id) { C.pid = list[0].id; cSave(); }
    return false;
  }
  if (C.pid === null || !profById(C.pid)) return true;
  return !!((profById(C.pid) || {}).pin && !cTicketGet(C.pid));
}

// Apre un profilo nel servizio (con il PIN, se ne ha uno): biglietto per i server.
// Se c'e' gia' un tuo server aperto, il profilo cambia anche li'.
async function cWhoOpen(id, pin) {
  var r = await cloud('POST', '/profiles/' + id + '/open', pin ? { pin: pin } : {});
  cTicketSet(id, r.ticket, r.exp);
  C.pid = id;
  cSave();
  if (C.base && C.role === 'owner' && auth && auth.user) {
    try { await post('/profiles/select', { id: id, ticket: r.ticket }); } catch (e) { toast(e.message); }
    await watcherChanged();
  }
}

// Sul tuo server aperto il profilo e' un altro (sessione ripresa): si porta quello scelto
async function cSyncProfile() {
  if (!C.profiles || C.pid === null || C.role !== 'owner' || !auth || !auth.user || auth.user.watcher === C.pid) return;
  var t = cTicketGet(C.pid);
  if (!t && C.pid !== 0) return;
  try {
    await post('/profiles/select', t ? { id: C.pid, ticket: t } : { id: C.pid });
    await loadAuth();
  } catch (e) { /* il server chiedera' lui chi guarda */ }
}

function anyOf(list) {
  return new Promise(function (ok, ko) {
    var left = list.length;
    if (!left) { ko(new Error('nessun indirizzo')); return; }
    list.forEach(function (p) { p.then(ok, function () { if (--left === 0) ko(new Error('non raggiungibile')); }); });
  });
}

// Risponde, ed e' proprio quel server (sid)?
function cProbe(base, sid, wait) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var t = setTimeout(function () { if (ctl) ctl.abort(); }, Math.max(wait || 0, 3500));
  return fetch(base + '/api/info', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      clearTimeout(t);
      if (j.app !== 'bunkerplex' || j.sid !== sid) throw new Error('un altro server');
      return base;
    }, function (e) { clearTimeout(t); throw e; });
}

// Gli indirizzi per arrivare a un server: prima quelli locali (questo PC, rete di casa),
// poi Internet. In locale e' piu' veloce e va anche senza Internet.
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
  return Promise.race([anyOf(probes),
    new Promise(function (ok, ko) { setTimeout(function () { ko(new Error('locale non raggiungibile')); }, wait); })])
    .then(function (base) {
      // Sul PC del server risponde anche l'IP di casa: si preferisce localhost
      if (pc < 0 || base === c[pc]) return base;
      return Promise.race([probes[pc], new Promise(function (ok, ko) { setTimeout(ko, 800); })])
        .then(function (b) { return b; }, function () { return base; });
    })
    .then(function (base) { s.local = true; s.localBase = base; s.reach = reachOf(base); return base; });
}

// Quanto aspettare il locale: con il permesso gia' dato basta poco (o risponde subito
// o non siamo in casa); da chiedere, il tempo di rispondere a Chrome, ma solo se il
// servizio dice che siamo nella stessa rete (fuori casa niente domande inutili)
function cLocalWait(s, st) {
  if (st === 'denied') return 0;
  if (st === 'prompt') return s.local || cache.lnaAsk ? 60000 : 0;
  return 2500;
}

// La scadenza si conta con l'orologio di QUESTO dispositivo (quanto manca, non l'ora
// del server): con l'orologio della TV indietro la chiave sembrava buona ma il server
// la rifiutava, e tutte le locandine restavano vuote finche' non si riapriva l'app.
var mkeyAsk = null;            // una richiesta alla volta, per tutti quelli che l'aspettano
function cMediaKey(force) {
  if (!C.session || (!force && C.mkey && C.mexp - Date.now() / 1000 > 1800)) return Promise.resolve();
  if (!mkeyAsk) {
    var session = C.session, done = function () { mkeyAsk = null; };
    mkeyAsk = fetch(C.base + '/api/access/media', { method: 'POST', headers: { 'X-BP-Session': session } }).then(function (r) {
      return r.ok ? r.json() : {};
    }).then(function (k) {
      if (k.key && session === C.session) Object.assign(C, cKey(k));
    });
    mkeyAsk.then(done, done);
  }
  return mkeyAsk;
}
function cKey(k) { return { mkey: k.key, mexp: Date.now() / 1000 + (k.ttl || 6 * 3600), reads: !!k.reads }; }

// Locandine che non arrivano dal server scelto. A passi, tre al massimo per ogni
// apertura (se un'immagine manca davvero, nessun giro infinito):
// 1. chiave nuova e si ridisegna (chiave scaduta: TV in standby, server riavviato);
// 2. ci si ricollega da capo, buttando la sessione salvata (come «svuota i dati»);
// 3. si dice cosa risponde il server, per capire il perche'.
var mkeyHeal = { busy: false, step: 0 };
function imgStatus(src) {
  return fetch(src, { cache: 'no-store' }).then(function (r) {
    var ct = r.headers.get('Content-Type') || '';
    return r.ok ? (ct.indexOf('image/') === 0 ? 'ok' : 'tipo ' + (ct || '?')) : 'errore ' + r.status;
  }, function (e) { return 'rete: ' + (e && e.message || 'non raggiungibile'); });
}
function cHealMedia(src) {
  if (!CENTRAL || !C.session || mkeyHeal.busy || mkeyHeal.step >= 3) return;
  mkeyHeal.busy = true;
  var step = ++mkeyHeal.step;
  var old = C.mkey;
  var done = function () { mkeyHeal.busy = false; };
  if (step === 1) {
    cMediaKey(true).then(function () {
      if (C.mkey && C.mkey !== old) { dropCached(); if (modal.hidden && !player) render(); }
    }).catch(function () {}).then(done);
    return;
  }
  imgStatus(src).then(function (st) {
    if (st === 'ok') return;           // ora arriva: era un intoppo passeggero
    console.warn('Locandine dal server:', st, src);
    if (step === 2) {
      toast('Locandine non arrivate (' + st + '): mi ricollego al server…');
      cSessSet(C.sid, null);
      cDrop();
      return cResume().then(function () { render(); });
    }
    toast('Le locandine non arrivano dal server (' + st + ')');
  }).catch(function () {}).then(done);
}
document.addEventListener('error', function (e) {
  var t = e.target;
  if (!t || t.tagName !== 'IMG' || !C.base) return;
  var src = t.currentSrc || t.src || '';
  if (src.indexOf(C.base + '/k/') === 0 || src.indexOf(C.base + '/api/') === 0) cHealMedia(src);
}, true);
// Tornando all'app dopo un po' (standby della TV): chiave rinnovata se sta per scadere
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && CENTRAL && C.session && C.mexp - Date.now() / 1000 <= 1800) cMediaKey(true).catch(function () {});
});

// Da fuori casa: l'indirizzo pubblico del server (Funnel) si accende solo quando serve.
// Si chiede al servizio di svegliarlo e si aspetta che il server dica «acceso» PRIMA di
// cercarne il nome: a Funnel spento il nome non esiste, e il telefono si ricorda
// «inesistente» per minuti (un amico da iPhone ha aspettato 5 minuti, 20/12).
// Il servizio risponde appena e' acceso, o dopo 20 secondi: allora si richiede.
// Un server di prima della 3.104.1 non lo dice (on: null): si prova subito come prima.
async function cWake(host, pub) {
  var wake = function () { return cloud('POST', '/servers/' + host.sid + '/wake?wait=20').catch(function () { return {}; }); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var telling = setInterval(function () { toast('Apro ' + (host.name || 'il server') + ' da fuori casa: qualche secondo…'); }, 2500);
  try {
    var w = await wake(), fresh = w.fresh, until = Date.now() + 70000;
    while (w.on === false) {
      if (Date.now() > until) throw new Error('il server non accende l\'indirizzo da fuori casa');
      w = await wake();
    }
    if (fresh) await sleep(4000);       // il nome appena acceso fa il giro di Internet
    for (until = Date.now() + 60000; ;) {
      try { return await cProbe(pub, host.sid, 5000); } catch (e) {
        if (Date.now() > until) throw e;
      }
      await sleep(3000);
    }
  } finally { clearInterval(telling); }
}

// Un server alla volta: un secondo tocco mentre si apre non ricomincia da capo
var cOpening = '';
function cOpenBusy() {
  if (cOpening) toast('Sto già aprendo ' + cOpening + '…');
  return !!cOpening;
}

// Apre un server e lo tiene come quello scelto: si passa sempre da qui (elenco, consigli,
// avvisi, visione insieme, video mandato dal telefono). Se non va non resta aperto niente,
// e l'errore dice quale server e perche'.
async function cOpen(s) {
  var name = cOpening = s.name || 'PC';
  if (activityOpen()) closeModal(true);
  // Di solito basta meno di mezzo secondo: lo si dice solo se serve di piu'
  var slow = setTimeout(function () { toast('Mi collego a ' + name + '…'); }, 900);
  cDrop();
  try {
    await cOpenNow(s);
    C.sid = s.sid; C.owner = s.owner.id; C.name = name; C.role = s.role; C.error = '';
    cSave();
    toastOff();
  } catch (e) {
    cDrop();
    // Il consiglio sull'indirizzo pubblico solo se il server non si raggiunge
    C.error = e.message = name + ': ' + e.message + (!e.net ? ''
      : s.role === 'owner' ? ' (da fuori casa non risponde: guarda sul PC, Impostazioni → Rete e indirizzi)'
        : ' (da fuori casa il server di ' + s.owner.username + ' non risponde: forse è spento o senza Internet)');
    throw e;
  } finally {
    clearTimeout(slow);
    cOpening = '';
  }
}

// Collegamento al server scelto: indirizzo, sessione, chiave dei video.
// Anche il server di un amico si apre direttamente: il servizio da' un gettone
// «friend» e quel server fa entrare l'amico come ospite (le raccolte condivise).
async function cOpenNow(s) {
  var sess = cSessGet(s.sid);
  // Senza un ingresso salvato serve un gettone del servizio: si chiede subito, mentre si
  // cerca l'indirizzo (se non va, lo dice chi lo usa)
  var pass = sess ? null : cPass(s);
  if (pass) pass.catch(function () {});
  var base = await cFind(s);
  if (!sess || !(await cEnter(s, base, sess))) {
    sess = await cNewSession(s, base, pass || cPass(s));
    if (!(await cEnter(s, base, sess))) throw new Error('Il server non ha accettato l\'accesso');
  }
  if (APP && tvApp.rememberServer && s.role === 'owner') tvApp.rememberServer(base);     // senza Internet l'app lo ritrova
  castState.here = null;   // le TV di questo server: lo richiede subito (vedi castAvail)
  setTimeout(castAvail, 0);
  if (auth.user && !auth.user.must_change) await afterLogin([]);
  // Notifiche e stato del server appena aperto: subito, non al prossimo giro
  act.info = null; act.upd = null;
  pollActivity();
  warmPlayer();
}

// L'indirizzo: prima in locale (questo PC, rete di casa); Internet solo se il locale non risponde
async function cFind(s) {
  var base = '';
  if (s.localBase) base = await cProbe(s.localBase, s.sid).catch(function () { return ''; });
  if (!base) {
    var lst = await lnaState();
    // Appena provato dall'elenco senza risposta, con lo stesso permesso: non si riaspetta
    var wait = s.localMiss === lst && lst !== 'prompt' ? 0 : cLocalWait(s, lst);
    if (wait) base = await cLocalTry(s, wait).catch(function () { return ''; });
  }
  try {
    if (!base) {
      var pub = lanUrl(s.addresses && s.addresses.public);
      if (!pub) throw new Error('nessun indirizzo');
      base = await cWake(s, pub);
    }
  } catch (e) {
    var ne = new Error('non raggiungibile');
    ne.net = true;
    throw ne;
  }
  return base;
}

// Il gettone del servizio per entrare in un server. Per quello di un amico il servizio
// deve sapere di chi e' (senza, lo cerca tra i tuoi)
function cPass(s) {
  return cloud('POST', '/servers/' + s.sid + '/access', s.role === 'friend' && s.owner ? { owner: s.owner.id } : {});
}

// Un ingresso nuovo: gettone in cambio di una sessione, gia' sul profilo scelto in «Chi guarda?»
async function cNewSession(s, base, pass) {
  var body = { token: (await pass).token, device: devName() };
  if (s.role === 'owner' && C.profiles && C.pid !== null) { body.profile = C.pid; body.profile_ticket = cTicketGet(C.pid) || ''; }
  // Senza Content-Type: e' una richiesta «semplice», il browser non chiede prima il permesso
  var r = await fetch(base + '/api/auth/access', { method: 'POST', body: JSON.stringify(body) });
  var j = await r.json().catch(function () { return {}; });
  if (!r.ok || !j.session) {
    throw new Error(j.detail || 'Il server non ha accettato l\'accesso');
  }
  return Object.assign({ session: j.session, pid: j.profile }, j.media ? cKey(j.media) : {});
}

// Entra con un ingresso, salvato o nuovo. Si chiede tutto insieme: chi sei, le preferenze e,
// se l'ingresso e' gia' sul profilo scelto, le raccolte e la Home (chi le disegna subito
// dopo le trova gia' in viaggio). false: l'ingresso non vale piu'
async function cEnter(s, base, sess) {
  C.base = base; C.role = s.role;
  C.session = sess.session; C.mkey = sess.mkey || ''; C.mexp = sess.mexp || 0; C.reads = !!sess.reads;
  auth = null;
  await cMediaKey(false).catch(function () {});
  var skip = function () {};
  api('/me/prefs').catch(skip);
  if (s.role !== 'owner' || !C.profiles || C.pid === null || sess.pid === C.pid) {
    api('/libraries').catch(skip);
    if (/^(#\/(home|server)?)?$/.test(location.hash)) cached('/home').catch(skip);
  }
  await loadAuth();
  if (!auth.user) { cSessSet(s.sid, null); cDrop(); return false; }
  await cSyncProfile();
  cSessSet(s.sid, { session: C.session, pid: auth.user.watcher, mkey: C.mkey, mexp: C.mexp, reads: C.reads });
  return true;
}

// L'elenco dei server: prima quello in casa (stessa rete), poi gli accesi, i tuoi
// prima di quelli degli amici, in fondo gli spenti. Con l'elenco arrivano anche gli
// amici e le richieste (per aggiungerli da qui).
async function cServers(force) {
  if (!C.list || force) {
    var r = await cloud('GET', '/servers');
    var list = r.servers || [];
    list.forEach(function (s) { s.netLocal = !!s.local; });     // stessa rete secondo il servizio
    C.friends = r.friends || [];
    var sorted = C.list = cSort(list);
    // Il servizio riconosce la stessa rete dall'indirizzo pubblico; se non basta
    // (IPv4 e IPv6 diversi) si prova il tuo server sulla rete di casa, senza aspettare
    // Si cerca anche l'indirizzo locale giusto (questo PC o la rete di casa), cosi' poi
    // si apre in locale e non via Internet
    var before = list.map(cReach).join();
    cLocalProbe(list).then(function () {
      if (C.list === sorted && list.map(cReach).join() !== before) {
        C.list = cSort(C.list);
        if (!C.base) render();
      }
    });
  }
  return C.list;
}

function cSort(list) {
  function rank(s) {
    if (s.local) return 0;
    if (s.online === false) return 4;
    return s.role === 'owner' ? (s.online ? 1 : 3) : (s.online ? 2 : 3);
  }
  return list.map(function (s, i) { return { s: s, i: i }; })
    .sort(function (a, b) { return rank(a.s) - rank(b.s) || a.i - b.i; })
    .map(function (x) { return x.s; });
}

function cLocalProbe(list) {
  // I tuoi server, e quelli degli amici quando sei nella loro rete (a casa loro)
  var mine = list.filter(function (s) { return (s.role === 'owner' || s.netLocal) && s.online !== false; });
  return lnaState().then(function (st) {
    cache.lna = st;
    return Promise.all(mine.map(function (s) {
      var wait = cLocalWait(s, st);
      if (!wait) return null;
      // Il servizio aveva detto «stessa rete» ma il locale non risponde: si va online
      return cLocalTry(s, Math.min(wait, st === 'prompt' ? 60000 : 1500)).catch(function () {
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

// Il server scelto l'ultima volta (se c'e' ancora), altrimenti l'elenco
async function cResume() {
  if (C.base || !C.sid) return;
  var list;
  try { list = await cServers(true); } catch (e) {
    C.error = (C.name || 'Il server') + ': ' + e.message;
    C.sid = '';
    return;
  }
  // Senza proprietario: arrivati da #/apri/<sid> (il server scelto da fuori)
  var s = list.filter(function (x) { return x.sid === C.sid && (x.role === 'owner' || !C.owner || x.owner.id === C.owner); })[0];
  if (!s) { C.sid = ''; cSave(); return; }
  await cOpen(s).catch(function () { C.sid = ''; });      // l'errore si legge sopra l'elenco
}

// I parametri dopo «?» nell'indirizzo #/pagina?a=1&b=2 (i link delle email)
function hashParams() {
  var q = location.hash.split('?')[1] || '';
  var out = {};
  q.split('&').forEach(function (kv) {
    if (!kv) return;
    var i = kv.indexOf('=');
    try { out[decodeURIComponent(i < 0 ? kv : kv.slice(0, i))] = decodeURIComponent((i < 0 ? '' : kv.slice(i + 1)).replace(/\+/g, ' ')); } catch (e) {}
  });
  return out;
}

// Accesso a passi: prima l'email (o il nome utente), poi la password; per un account
// invitato (o con password provvisoria) i campi per attivarlo. Google resta com'e'.
function cLoginPage() {
  var L = cache.cLogin;
  var note = C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '';
  if (!L) {
    return authShell('<h1>Accedi</h1><p class="authsub">' + (cTvPending() !== null ? 'con il tuo account BunkerPlex, poi colleghi la TV' : 'con il tuo account BunkerPlex') + '</p>' +
      '<input class="field f" id="lname" data-key="lname" data-autofocus type="email" inputmode="email" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="120" data-enter="cnext" placeholder="Email" value="' + esc(fieldValue('lname')) + '">' +
      '<button class="btn primary block f" data-act="cnext" data-key="cnext">Continua</button>' +
      '<div class="author"><span>oppure</span></div>' +
      '<button class="gbtn f" data-act="cgoogle" data-key="google">' + GOOGLE_G + '<span>Continua con Google</span></button>' + note);
  }
  var who = '<p class="authsub"><b>' + esc(L.email) + '</b></p>';
  var back = '<button class="authlink f" data-act="cback" data-key="cback">Usa un\'altra email</button>';
  var byMail = L.email.indexOf('@') > 0;
  if (L.sent) {
    return authShell('<h1>Controlla la posta</h1>' + who +
      '<p class="authsub">Ti abbiamo mandato un link: aprilo ' + (L.activate ? 'per attivare l\'account' : 'ed entri') + ', senza password. Se non arriva, guarda nello spam.</p>' +
      '<button class="btn block f" data-act="cmagic" data-key="cmagic" data-autofocus>Mandalo di nuovo</button>' +
      back + note);
  }
  if (L.activate) {
    // Senza il link dell'email: il link si chiede con un tocco; la password provvisoria resta possibile
    if (!L.token && !L.manual) {
      return authShell('<h1>Attiva il tuo account</h1>' + who +
        '<p class="authsub">Ti mandiamo un link: lo apri, scegli nome e password e sei dentro.</p>' +
        '<button class="btn primary block f" data-act="cmagic" data-key="cmagic" data-autofocus>Mandami il link</button>' +
        '<div class="author"><span>oppure</span></div>' +
        '<button class="gbtn f" data-act="cgoogle" data-key="google">' + GOOGLE_G + '<span>Continua con Google</span></button>' +
        '<button class="authlink f" data-act="cmanual" data-key="cmanual">Ho la password provvisoria</button>' +
        back + note);
    }
    return authShell('<h1>' + (L.needs_name ? 'Attiva il tuo account' : 'Scegli la tua password') + '</h1>' + who +
      (L.needs_name ? '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" spellcheck="false" maxlength="32" placeholder="Il tuo nome utente">' : '') +
      (L.token ? '' : '<input class="field f" id="cold" data-key="cold" type="password" autocomplete="current-password"' + (L.needs_name ? '' : ' data-autofocus') + ' placeholder="Password provvisoria (dall\'email)">') +
      '<input class="field f" id="cnew" data-key="cnew" type="password" autocomplete="new-password"' + (!L.needs_name && L.token ? ' data-autofocus' : '') + ' placeholder="Password nuova (almeno 8 caratteri)">' +
      '<input class="field f" id="cnew2" data-key="cnew2" type="password" autocomplete="new-password" data-enter="cactivate" placeholder="Ripeti la password">' +
      '<button class="btn primary block f" data-act="cactivate" data-key="cactivate">' + (L.needs_name ? 'Crea il mio account' : 'Salva ed entra') + '</button>' +
      back + note);
  }
  return authShell('<h1>Bentornato</h1>' + who +
    '<input type="email" autocomplete="username" value="' + esc(L.email) + '" hidden>' +
    '<input class="field f" id="lpass" data-key="lpass" data-autofocus type="password" autocomplete="current-password" data-enter="clogin" placeholder="Password">' +
    '<button class="btn primary block f" data-act="clogin" data-key="login">Entra</button>' +
    (byMail ? '<button class="btn block f" data-act="cmagic" data-key="cmagic">Mandami un link per entrare</button>' : '') +
    '<a class="authlink f" href="#/reset" data-key="forgot">Password dimenticata?</a>' +
    back + note);
}

// Invitato entrato con Google: sceglie solo il nome, poi entra sempre con Google
function cNamePage() {
  return authShell('<h1>Come ti chiami?</h1><p class="authsub">Il nome con cui ti vedranno gli altri utenti su BunkerPlex</p>' +
    '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" spellcheck="false" maxlength="32" data-enter="cnamesave" placeholder="Il tuo nome utente">' +
    '<button class="btn primary block f" data-act="cnamesave" data-key="cnamesave">Continua</button>' +
    '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>');
}

function cResetPage() {
  var sent = cache.cReset;
  return authShell('<h1>Password dimenticata</h1>' +
    (sent ? '<p class="authsub">Ti abbiamo scritto a <b>' + esc(sent) + '</b>: scrivi il codice e la password nuova</p>' +
      '<input class="field f" id="rcode" data-key="rcode"' + (cache.cResetCode ? '' : ' data-autofocus') + ' inputmode="numeric" maxlength="6" placeholder="Codice di 6 cifre" value="' + esc(cache.cResetCode || fieldValue('rcode')) + '">' +
      '<input class="field f" id="rpass" data-key="rpass"' + (cache.cResetCode ? ' data-autofocus' : '') + ' type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
      '<input class="field f" id="rpass2" data-key="rpass2" type="password" autocomplete="new-password" data-enter="cresetdone" placeholder="Ripeti la password">' +
      '<button class="btn primary block f" data-act="cresetdone" data-key="cresetdone">Cambia la password</button>'
      : '<p class="authsub">Ti mandiamo un codice all\'email dell\'account</p>' +
      '<input class="field f" id="remail" data-key="remail" data-autofocus type="email" inputmode="email" autocapitalize="none" maxlength="120" data-enter="cresetgo" placeholder="Email" value="' + esc(fieldValue('remail') || (cache.cLogin && cache.cLogin.email.indexOf('@') > 0 ? cache.cLogin.email : '')) + '">' +
      '<button class="btn primary block f" data-act="cresetgo" data-key="cresetgo">Manda il codice</button>') +
    '<a class="authlink f" href="#/home" data-key="back">Torna all\'accesso</a>');
}

// I link delle email (#/attiva?email=…&t=… e #/reset?email=…&code=…): i dati vanno
// nella pagina e l'indirizzo torna pulito (il gettone non resta nella cronologia)
async function cMailLink() {
  var h = location.hash;
  if (!/^#\/(attiva|reset|entra)\?/.test(h)) return;
  var p = hashParams();
  // Link per entrare: dritti dentro
  if (/^#\/entra/.test(h)) {
    if (p.email && p.t) {
      if (C.token) cForget();
      try {
        cEntered(await cloud('POST', '/magic/finish', { email: p.email, token: p.t, device: devName(), kind: 'pwa' }));
      } catch (e) {
        cache.cLogin = { email: p.email, username: '', activate: false };
        try { cache.cLogin.username = (await cloud('POST', '/lookup', { email: p.email })).username; } catch (e2) {}
        C.error = e.message;
      }
    }
    location.replace('#/home');
    return;
  }
  // I dati prima, poi l'indirizzo pulito: il cambio di indirizzo ridisegna la pagina
  if (/^#\/reset/.test(h)) {
    if (!C.token && p.email) {
      cache.cReset = p.email;
      cache.cResetCode = /^\d{6}$/.test(p.code || '') ? p.code : '';
    }
    location.replace('#/reset');
    return;
  }
  if (p.email) {
    // Un altro account gia' aperto su questo dispositivo: il link e' per qualcun altro
    if (C.token) cForget();
    try {
      var r = await cloud('POST', '/lookup', { email: p.email });
      cache.cLogin = { email: p.email, username: r.username, activate: r.activate, needs_name: r.needs_name, token: r.activate ? (p.t || '') : '' };
      C.error = r.activate ? '' : 'Questo account è già attivo: entra con la tua password';
    } catch (e) {
      cache.cLogin = null;
      C.error = e.message;
    }
  }
  location.replace('#/home');
}

// Password provvisoria (account invitato): si cambia qui, con il nome se serve
function cPasswordPage() {
  var named = C.user && C.user.needs_name;
  return authShell('<h1>Scegli la tua password</h1><p class="authsub">Quella che hai ricevuto è provvisoria</p>' +
    (named ? '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" maxlength="32" placeholder="Il tuo nome utente">' : '') +
    '<input class="field f" id="cold" data-key="cold" type="password" autocomplete="current-password"' + (named ? '' : ' data-autofocus') + ' placeholder="Password provvisoria">' +
    '<input class="field f" id="cnew" data-key="cnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="cnew2" data-key="cnew2" type="password" autocomplete="new-password" data-enter="cpwsave" placeholder="Ripeti la password">' +
    '<button class="btn primary block f" data-act="cpwsave" data-key="cpwsave">Salva</button>' +
    '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>');
}

async function cServersPage() {
  var list;
  try {
    list = await cServers(!C.list);
  } catch (e) {
    return authShell('<h1>Cosa guardi oggi?</h1><p class="authnote">' + esc(e.message) + '</p>' +
      '<button class="btn primary f" data-act="crefresh" data-key="crefresh">Riprova</button>' +
      '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>', true);
  }
  var mine = [], theirs = [], kinds = [];
  // I tuoi server sulla stessa macchina (stessa impronta): raggruppati, per riconoscere
  // quello vecchio, spento, rimasto da un'installazione di prima
  var machines = {}, groups = {};
  list.forEach(function (s) { if (s.role === 'owner' && s.machine) machines[s.machine] = (machines[s.machine] || 0) + 1; });
  list.forEach(function (s, i) {
    var off = s.online === false;
    var friend = s.role === 'friend';
    var reach = cReach(s);
    if (reach) kinds.push(reach);
    // Nella sezione «I tuoi server» basta da dove si raggiunge; per gli amici anche di chi e'
    var where = off ? 'non raggiungibile' : REACH[reach] ? REACH[reach].how
      // Acceso ma l'indirizzo pubblico non e' ancora pronto (o non parte): per ora solo dalla sua rete
      : s.online ? 'acceso, da fuori casa non ancora' : '';
    // I tuoi: acceso o spento, e la versione
    var sub = friend ? 'di ' + esc(s.owner.username) + (where ? ' · ' + where : '')
      : (off ? 'Spento' : REACH[reach] ? REACH[reach].card : s.online ? 'Acceso, da fuori casa non ancora' : 'Il tuo server') +
        (s.version ? ' · ' + esc(srvVersion(s.version)) : '');
    var edit = !friend && cache.cEdit;
    var card = srvCard({ act: edit ? 'clook' : !friend && off ? 'csrvoff' : 'cpick', arg: edit ? s.sid : i, key: 'csrv-' + s.sid + '-' + (friend ? s.owner.id : 0),
      name: s.name || 'PC', sub: sub, icon: friend ? FRIEND_ICON : SRV_ICON, off: off && !edit, on: C.sid === s.sid,
      first: i === 0, reach: reach, find: friend ? s.owner.username : '', look: s.look, edit: edit });
    if (friend) theirs.push(card);
    else if (s.machine && machines[s.machine] > 1) (groups[s.machine] = groups[s.machine] || []).push(card);
    else mine.push(card);
  });
  var same = Object.keys(groups).map(function (m) {
    return { title: 'Stessa macchina', cards: groups[m] };
  });
  // Niente piu' amicizie da chiedere: tutti sono amici di tutti, qui ci sono i server che
  // gli altri condividono. Chi sono gli altri e cosa guardano sta in «Utenti» (#/utenti).
  var ownNone = !mine.length && !same.length;
  var welcome = !ownNone || theirs.length ? ''
    : '<p class="authnote">Con BunkerPlex guardi i film e le serie che gli altri utenti condividono. ' +
      'Quando qualcuno accende un server condiviso, compare qui da solo.</p>';
  var share = ownNone && !TVLOGIN
    ? '<p class="authnote">Vuoi condividere i tuoi film? <a class="f" href="#/nuovo-server" data-key="cnewsrv2">Aggiungi il tuo server</a>: tre passi, fa quasi tutto da solo.</p>' : '';
  var friendsSec = { title: 'Altri utenti', cards: cache.cEdit ? [] : theirs, extra: '' };
  var mineSecs = [{ title: 'I tuoi server', cards: mine,
    tool: (mine.length || same.length) ? '<button class="srvtool f" data-act="cedit" data-key="cedit">' + (cache.cEdit ? 'Fatto' : 'Personalizza') + '</button>' : '' }].concat(same);
  cPollServers();
  // Il tuo server e' acceso ma non si arriva in locale perche' Chrome non ha ancora
  // il permesso per la rete locale: si spiega come darlo (sullo stesso PC o in casa)
  var lnaNote = '';
  // Solo se il servizio dice che sei nella stessa rete del server (fuori casa niente avviso)
  var notLocal = list.some(function (s) { return s.role === 'owner' && s.online !== false && s.netLocal && !cReach(s).match(/pc|lan/); });
  if (notLocal && cache.lna === 'prompt') {
    lnaNote = '<p class="authnote">Sei in casa o sul PC del server? <button class="authlink inline f" data-act="clna" data-key="clna">Collegati in locale</button>: più veloce, e va anche senza Internet. Chrome ti chiede il permesso per la rete locale: tocca «Consenti».</p>';
  } else if (notLocal && cache.lna === 'denied') {
    lnaNote = '<p class="authnote">Per collegarti in locale quando sei in casa (più veloce, e va anche senza Internet) permetti a BunkerPlex la <b>rete locale</b>: tocca l\'icona a sinistra dell\'indirizzo, poi <b>Impostazioni sito</b> e metti <b>Consenti</b> su «Accesso alla rete locale» (e su «App su questo dispositivo»). Poi <button class="authlink inline f" data-act="crefresh" data-key="clnare">aggiorna l\'elenco</button>.</p>';
  }
  return { html: authShell('<h1>Cosa guardi oggi?</h1><p class="authsub">' + (ownNone ? 'I server degli altri utenti' : 'Scegli il server: i tuoi e quelli degli altri utenti') + '</p>' + reachLegend(kinds) +
    (C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '') + lnaNote + welcome +
    srvGrid(ownNone ? [friendsSec] : mineSecs.concat([friendsSec]),
      mine.length + theirs.length + same.reduce(function (n, g) { return n + g.cards.length; }, 0)) +
    share +
    srvActs([
      TVLOGIN ? null : { href: '#/nuovo-server', key: 'cnewsrv', icon: PLUS_ICON, label: 'Aggiungi il tuo server' },
      TVLOGIN ? null : { href: '#/tv', key: 'ctvlink', icon: TVSET_ICON, label: 'Collega una TV' },
      { href: '#/utenti', key: 'cutenti', icon: FRIEND_ICON, label: 'Utenti' },
      C.profiles && C.profiles.length > 1 ? { href: '#/chi', key: 'cwho', icon: FACE_ICON, label: 'Cambia profilo' } : null,
      TVLOGIN ? null : { href: '#/sicurezza', key: 'csec', icon: LOCK_ICON, label: 'Sicurezza dell\'accesso' }
    ]) +
    '<div class="srvfoot"><button class="authlink f" data-act="logout" data-key="clogout">Esci da ' + esc(C.user ? C.user.username : '') + '</button></div>', 'xwide'), mount: srvMount };
}

// Mentre si guarda l'elenco dei server: ogni 30 secondi si richiede al servizio, cosi'
// un amico che accetta (o un server che si accende) compare da solo. Non mentre si scrive.
function cServersSig(list) {
  return JSON.stringify([(list || []).map(function (s) { return [s.sid, s.online, s.role, s.owner && s.owner.id]; }),
    (C.friends || []).map(function (f) { return [f.id, f.status]; })]);
}
function cPollServers() {
  clearTimeout(cache.cSrvPoll);
  cache.cSrvPoll = setTimeout(function () {
    // Solo sull'elenco: da un'altra pagina (sicurezza, app...) ci si ferma, l'elenco riparte da se'
    if (!CENTRAL || !C.token || C.base || ['', '#', '#/', '#/home'].indexOf(location.hash) < 0) return;
    if (document.hidden || cache.cEdit) { cPollServers(); return; }
    var before = cServersSig(C.list);
    cServers(true).then(function (list) {
      if (C.base) return;
      if (cServersSig(list) !== before) render(); else cPollServers();
    }, function () { cPollServers(); });
  }, 30000);
}

// Le impostazioni dell'app (#/app), dall'accesso e dalla scelta del server: servono
// anche senza un server raggiungibile (fuori casa, server spento o vecchio, solo
// quello di un amico). La pagina arriva dal servizio account, come l'accesso.
// Si aprono dall'ingranaggio in alto a destra delle pagine prima del server.
var GEAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
function cAppLink() {
  if (!CENTRAL || !APP || location.hash === '#/app') return '';
  return '<a class="authgear f" href="#/app" data-key="capp" aria-label="Impostazioni dell\'app" title="Impostazioni dell\'app">' + GEAR_ICON + '<span class="gearlabel">Impostazioni</span></a>';
}

async function cAppPage() {
  // Solo l'app Android (APK) ha una versione da aggiornare: le pagine arrivano sempre nuove
  var app = appUpdatePanel({});
  var notes = '';
  if (PHONE_APP) {
    if (!C.token) {
      notes = '<div class="panel"><h2>Notifiche</h2><p>Entra con il tuo account per attivare e gestire le notifiche.</p>' +
        '<div class="actions"><a class="btn f" href="#/home" data-key="capplogin">Entra</a></div></div>';
    } else {
      try { notes = '<h2 class="capph">Notifiche</h2>' + noticesPanels(await noticesData(), false); } catch (e) { notes = noticesError(e); }
    }
  }
  return authShell('<a class="authlink f" href="#/home" data-act="cappback" data-key="cappback" data-autofocus>‹ Indietro</a>' +
    '<h1>Impostazioni dell\'app</h1><p class="authsub">Valgono solo su ' + (TV ? 'questa TV' : 'questo dispositivo') +
    ', anche senza entrare in un server. Quelle di un server (raccolte, condivisione, aggiornamenti del server) stanno nelle sue Impostazioni.</p>' + app + notes, true);
}

// Gli amici dell'account (servizio account): dal 15/12/2026 tutti sono amici di tutti,
// niente richieste. Qui chi condivide server e la scelta di mostrare cosa guardi.
async function cFriendsArea() {
  var r;
  try { r = await cloud('GET', '/friends'); } catch (e) {
    return settingsShell('friends', 'Utenti e privacy', '', '<div class="panel"><p>' + esc(e.message) + '</p></div>');
  }
  var list = r.friends || [];
  C.friends = list;
  var rows = list.map(function (f) {
    var n = (f.servers || []).length;
    var small = n ? 'condivide ' + (n === 1 ? esc(f.servers[0].name || 'un server') : n + ' server') : 'non condivide server';
    var w = (f.now || [])[0];
    if (w) small += ' · ' + (w.paused ? 'in pausa: ' : 'sta guardando ') + esc(w.kind === 'episode' && w.show ? w.show : w.title);
    return '<div class="folder"><div class="where"><b>' + esc(f.username) + '</b><small>' + small + '</small></div>' +
      '<a class="btn f" href="#/utente/' + f.id + '" data-key="cf-prof-' + f.id + '">Profilo</a></div>';
  }).join('');
  var shareOff = C.user && C.user.share_activity === false;
  return settingsShell('friends', 'Utenti e privacy',
    'Su BunkerPlex vedi tutti gli altri utenti e i server che condividono, da ogni dispositivo dove entri. Gli account li crea l\'amministratore.',
    '<div class="panel"><h2>Tutti gli utenti</h2>' +
    (rows ? '<div class="lib">' + rows + '</div>' : '<p>Ancora nessun altro account.</p>') +
    '<div class="actions"><a class="btn primary f" href="#/utenti" data-key="cf-social">Attività degli utenti</a></div>' +
    '<p class="kvnote">Vuoi che anche gli altri vedano i tuoi film? Installa BunkerPlex su un PC, entra con il tuo account e collegalo: poi accendi la condivisione nelle impostazioni del server.</p></div>' +
    '<div class="panel"><h2>Cosa stai guardando</h2>' +
    swRow('Mostra agli altri cosa stai guardando', !shareOff,
      'data-act="cactivity" data-arg="' + (shareOff ? 1 : 0) + '" data-key="cactivity"',
      shareOff ? 'Nessuno vede cosa guardi: niente attività e profilo con le tue visioni'
        : 'Gli altri utenti vedono cosa hai in riproduzione, le visioni finite, il tuo livello e i film e le serie che hai visto') + '</div>');
}

// L'account con il servizio (PWA centrale): sempre la stessa pagina, sul tuo server, su
// quello di un amico o prima di sceglierne uno. Tutto parla col servizio account, mai col
// server aperto: l'account non dipende da dove sei. Quello che vale per un server
// (condivisione, accesso senza Internet) sta nel suo gruppo, «Server · nome».
function cAccountArea(u) {
  var me = C.user || {};
  var name = me.username || (u && u.name) || '';
  var where = '';
  if (u && u.guest) where = 'Sei ospite sul server di ' + esc(auth.owner || 'un altro utente') + ': guardi quello che condivide.';
  else if (u && auth && auth.pc) where = 'Sei sul tuo server ' + esc(auth.pc) + '.';
  loadMyProfile();
  var mp = C.mp || {};
  var who = '<div class="panel who">' + face(name, 'big', mp.avatar) +
    '<div class="whotext"><h2>' + esc(name) + '</h2>' +
    (mp.bio ? '<p class="sobio">' + esc(mp.bio) + '</p>' : '') +
    '<p>' + (me.admin ? 'Account amministratore' : 'Il tuo account') + ' · ti segue su ogni server e dispositivo</p>' +
    (where ? '<p class="kvnote">' + where + '</p>' : '') +
    '<div class="actions"><button class="btn primary f" data-act="profedit" data-key="profedit">Modifica profilo</button>' +
    (me.id ? '<a class="btn f" href="#/utente/' + me.id + '" data-key="profsee">Il tuo profilo</a>' : '') + '</div></div></div>';
  var tv = TVLOGIN ? '' : '<div class="panel"><h2>Collega una TV</h2><p>Sulla TV compare un codice: scrivilo qui e la TV entra con il tuo account. ' +
    'Non serve un server tuo: la TV vede gli stessi server che vedi qui. Anche Samsung, LG e le altre senza Android, dal loro browser.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/tv" data-key="totv">Collega una TV</a></div></div>';
  var access = '<div class="panel"><h2>Accesso</h2>' +
    '<p class="kvnote">Ogni dispositivo (browser, telefono, TV) entra con il tuo account. Profili e sicurezza valgono ovunque.</p>' +
    (TVLOGIN || me.no_password ? '' : '<div class="actions"><a class="btn f" href="#/password" data-key="pwchange">Cambia password</a></div>') +
    cEmailPanel(me) + cGooglePanel(me) + bioPanel() + (TVLOGIN ? '' : secBox()) + '</div>';
  var leave = '<div class="panel"><h2>Su questo dispositivo</h2><div class="actions">' +
    '<a class="btn f" href="#/server" data-key="gsrv">Cambia server</a>' +
    '<button class="btn f" data-act="logout" data-key="logout">Esci</button></div></div>';
  return settingsShell('account', 'Account', '', who + watchersPanel(u || {}) + tv + access + leave);
}

// Email dell'account (dal servizio): per entrare con l'email e per ritrovare la password
function cEmailPanel(me) {
  var head = '<h2 style="margin-top:1.2rem">Email</h2>' +
    (me.email ? '<p>Puoi entrare anche con <b>' + esc(me.email) + '</b> e la tua password. Serve anche per ritrovare la password.</p>'
      : '<p>Aggiungi la tua email: entri anche con quella e, se dimentichi la password, ti arriva lì il codice.</p>');
  if (TVLOGIN) return head;
  return head + '<div class="joined"><input class="field f" id="cemail" data-key="cemail" type="email" autocomplete="email" autocapitalize="none" maxlength="120" placeholder="nome@esempio.it" value="' + esc(fieldValue('cemail') || me.email || '') + '">' +
    '<button class="btn f" data-act="cemailsave" data-key="cemailsave">Salva</button></div>';
}

// Google dell'account (dal servizio): collegato o da collegare
function cGooglePanel(me) {
  if (me.google) {
    return '<h2 style="margin-top:1.2rem">Google</h2><p>Puoi entrare con <b>' + esc(me.google) + '</b>, senza password.</p>' +
      (TVLOGIN || me.no_password ? '' : '<div class="actions"><button class="btn f" data-act="cgunlink" data-key="cgunlink">Scollega Google</button></div>');
  }
  if (TVLOGIN) return '';
  return '<h2 style="margin-top:1.2rem">Google</h2><p>Collega il tuo account Google: poi su ogni PC, TV e telefono entri con quello, senza scrivere la password.</p>' +
    '<div class="actions"><button class="btn f" data-act="cglink" data-key="cglink">Collega Google</button></div>';
}

// Nell'app Android senza servizio account (niente Internet): la ricerca del server
// sulla rete di casa, con l'indirizzo da scrivere solo se non lo trova
// Un intoppo solo (rete mobile che cambia, telefono appena sveglio) non basta: si riprova.
function cOffline() {
  if (!(APP && tvApp.resetServer) || cOffline.done || cOffline.busy) return;
  cOffline.busy = true;
  setTimeout(function () {
    fetch('/', { cache: 'no-store' }).then(function () { cOffline.busy = false; },
      function () { cOffline.busy = false; cOffline.done = true; tvApp.resetServer(); });
  }, 4000);
}
