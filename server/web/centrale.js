// ---------------------------------------------------------------- PWA centrale
// La stessa interfaccia, servita dal servizio account (<meta name="bp-central">):
// si entra con l'account (qui, non su un server), si sceglie il server dall'elenco
// del servizio e ci si collega direttamente, prima per la rete di casa (nome https
// con certificato valido), poi su questo PC (localhost). Il server da' una sessione
// in cambio del gettone d'accesso (/api/auth/access, intestazione X-BP-Session);
// video e immagini portano una chiave nel percorso (/k/<chiave>/api/...).
var CENTRAL = !!document.querySelector('meta[name="bp-central"]');
// profiles: i profili dell'account (GET /profiles, null = non ancora letti o servizio
// irraggiungibile); pid: il profilo scelto in «Chi guarda?» su questo dispositivo
// server: quello aperto, com'e' nell'elenco; last: l'ultimo aperto da questo dispositivo (sid)
var C = { token: '', user: null, sid: '', owner: 0, name: '', role: '', base: '', session: '', mkey: '', mexp: 0, reads: false, list: null, down: false, friends: [], error: '',
  profiles: null, pid: null, server: null, last: '' };
var C_SAVED = ['token', 'user', 'pid', 'last'];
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
    C.error = w.why || '';                  // perche' si e' dovuti uscire (cForget)
  } catch (e) { /* niente */ }
}
if (CENTRAL) {
  cLoad();
  cShareToken();
  // Le schede aperte nello stesso browser stanno tutte nello stesso account: se in una si esce o si
  // entra con un altro, le altre ripartono
  window.addEventListener('storage', function (e) {
    if (e.key !== 'bpCentral' || ((parsed(e.newValue) || {}).token || '') === C.token) return;
    cClean(sessionStorage);
    location.reload();
  });
}

// Sessione su un server, per non crearne una nuova a ogni apertura. E' dell'account che l'ha aperta:
// chi entra dopo di lui su questo dispositivo ne apre una sua
function cSessKey(sid) { return 'bpSess:' + (C.user ? C.user.id : '') + ':' + sid; }
function cSessGet(sid) {
  try { return JSON.parse(localStorage.getItem(cSessKey(sid))) || null; } catch (e) { return null; }
}
function cSessSet(sid, v) {
  try { if (v) localStorage.setItem(cSessKey(sid), JSON.stringify(v)); else localStorage.removeItem(cSessKey(sid)); } catch (e) { /* niente */ }
}

// Chiamata al servizio account (stesso indirizzo della pagina). Se vuole prima «Conferma che sei tu»
// la chiede (askSure) e riprova: chi chiama non se ne accorge
function cloud(method, path, body) {
  if (method === 'GET') return once('cloud ' + C.token + path, function () { return cloudText(method, path); }).then(parsed);
  var end = function () { asked = {}; };
  end();
  var req = cloudText(method, path, body).catch(function (e) {
    if (!(e.data && e.data.reauth)) throw e;
    return askSure(e.data.reauth).then(function () { return cloudText(method, path, body); });
  });
  req.then(end, end);
  return req.then(parsed);
}
function cloudText(method, path, body) {
  var h = { Accept: 'application/json' };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (C.token) { h.Authorization = 'Bearer ' + C.token; h['X-Device'] = encodeURIComponent(devLabel()); }
  var go = function () { return fetch(path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); };
  return (method === 'GET' ? cAsk(path, go) : go()).catch(function () {
    if (!cKept()) cOffline();
    throw cDown();
  }).then(function (r) {
    return r.text().then(function (text) {
      if (r.ok) return text;
      // Senza un motivo (detail) non ha risposto il servizio, ma chi gli sta davanti: e' fermo
      var j = parsed(text) || {}, err = j.detail ? new Error(j.detail) : cDown();
      if (j.expired && h.Authorization === 'Bearer ' + C.token) cForget(j.detail);      // (non per chi e' entrato nel frattempo)
      if (r.status >= 500) err.down = true;
      err.data = j;
      err.status = r.status;
      throw err;
    });
  });
}
// Il Wi-Fi c'e' ma Internet no: una domanda puo' restare appesa per minuti. Si aspetta poco per
// quello che si ha gia' da parte (vedi cKept), se no 12 secondi, piu' quelli chiesti con ?wait=;
// poi per altri 10 non ci si riprova
var cStuck = 0;
function cAsk(path, go) {
  var t = Date.now(), wait = /[?&]wait=(\d+)/.exec(path);
  var limit = /^\/(servers|profiles)$/.test(path) && cKept() ? 4000 : 12000 + (wait ? wait[1] * 1000 : 0);
  if (t - cStuck < 10000) return Promise.reject();
  return Promise.race([go(), pause(limit)]).then(function (r) {
    if (r) return r;
    if (Date.now() - t < limit + 3000) cStuck = Date.now();        // (piu' tardi: il telefono dormiva)
    throw new Error('tempo scaduto');
  });
}
function cDown() {
  var e = new Error('Il servizio account non risponde: controlla la connessione');
  e.down = true;
  return e;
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
  setTimeout(noticeAuto, 2000);
}

// Via dal server scelto (non dall'account)
function cDrop() {
  dropPage();
  C.base = ''; C.session = ''; C.mkey = ''; C.mexp = 0; C.reads = false;
  cKnown(true); cSeek = null;
  auth = null;
  conflicts = null;
  dropCached();
  libsLoadedAt = 0;
  railSignature = '';
}

// Quello che sul dispositivo e' dell'account: chi entra dopo non deve trovarlo
function cClean() {
  prefsSet({ device: {}, player: {}, langs: {} });
  [localStorage, sessionStorage].forEach(function (box) {
    Object.keys(box).forEach(function (k) {
      if (/^(bpCentral|bpServers|bpSess:|bpTicket:|bpParty|bp_cast_target|fpKnown|fpSeen)/.test(k)) box.removeItem(k);
    });
  });
}

// Via anche dall'account, su questo dispositivo: non resta niente di suo e la pagina riparte da zero.
// why: il motivo, per la pagina d'accesso; bye: quello che deve partire prima. Chi lo aspetta
// (await) non va oltre
function cForget(why, bye) {
  if (!cForget.going) {
    castOff();
    bye = [bye, noticeLeave(), C.session && fetch(C.base + '/api/auth/logout', { method: 'POST', headers: { 'X-BP-Session': C.session } })]
      .map(function (x) { return Promise.resolve(x).catch(function () { /* niente */ }); });
    cForget.going = Promise.race([Promise.all(bye), pause(1500)]).then(function () {
      try {
        cClean();
        if (why) sessionStorage.setItem('bpCentralOpen', JSON.stringify({ why: why }));
      } catch (e) { /* niente */ }
      location.reload();
      return new Promise(function () {});
    });
  }
  return cForget.going;
}
function cLogout() {
  toast('Esco…');
  return cForget('', cloud('POST', '/logout', {}));
}

// Il biglietto di un profilo (POST /profiles/:id/open, 30 giorni): si tiene per
// profilo e si ripassa a ogni server, cosi' il PIN si chiede solo quando si sceglie
// (pin: da quando c'era il PIN con cui si e' aperto; messo o cambiato dopo, si richiede)
function cTicketKey(pid) { return 'bpTicket:' + (C.user && (C.user.id || C.user.username) || '') + ':' + pid; }
function cTicketGet(pid) {
  if (pid === null || pid === undefined) return '';
  try {
    var t = JSON.parse(localStorage.getItem(cTicketKey(pid))), p = C.profiles && profById(pid);
    if (p && (p.pin_at || 0) !== (t.pin || 0)) return '';
    return t && t.ticket && t.exp - Date.now() / 1000 > 300 ? t.ticket : '';
  } catch (e) { return ''; }
}
function cTicketSet(pid, ticket, exp, pin) {
  try {
    if (ticket) localStorage.setItem(cTicketKey(pid), JSON.stringify({ ticket: ticket, exp: exp || 0, pin: pin || 0 }));
    else localStorage.removeItem(cTicketKey(pid));
  } catch (e) { /* niente */ }
}

// I profili dell'account dal servizio: una volta per apertura, e dopo ogni modifica (vedi cSyncProfile)
async function cProfiles(force) {
  if (C.profiles && !force) return C.profiles;
  // Non riuscito da poco (servizio irraggiungibile o di prima): non si richiede a ogni pagina
  if (!force && Date.now() - (cProfiles.failed || 0) < 60000) return C.profiles;
  try {
    var r = await cloud('GET', '/profiles');
    C.profiles = r.profiles || [];
    if (C.pid !== null && !profById(C.pid)) { C.pid = null; cSave(); toast('Questo profilo non c\'è più'); }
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
  cTicketSet(id, r.ticket, r.exp, r.profile && r.profile.pin_at);
  C.pid = id;
  cSave();
  if (C.base && C.role === 'owner' && auth && auth.user) {
    try { await post('/profiles/select', { id: id, ticket: r.ticket }); } catch (e) { toast(e.message); }
    await watcherChanged();
  }
}

// Il tuo server aperto guarda col profilo scelto qui? Se la sessione e' ripresa con un altro gli si porta il tuo; se
// un altro dispositivo ha cambiato i profili (uno tolto, un PIN messo) si rileggono, e se serve si torna a «Chi
// guarda?» (cNeedWho): da un profilo tolto si guarderebbe coi visti del principale
async function cSyncProfile() {
  if (!C.profiles || C.pid === null || C.role !== 'owner' || !auth || !auth.user) return;
  var had = cSyncProfile.had, has = cSyncProfile.had = JSON.stringify(auth.user.watchers);
  if (had && had !== has) await cProfiles(true);
  if (C.pid === null || auth.user.watcher === C.pid) return;
  var t = cTicketGet(C.pid);
  if (!t && C.pid !== 0) return;
  try {
    await post('/profiles/select', t ? { id: C.pid, ticket: t } : { id: C.pid });
    await loadAuth();
  } catch (e) {
    if (e.status === 404) await cProfiles(true);
  }
}

// La scadenza si conta con l'orologio di QUESTO dispositivo (quanto manca, non l'ora
// del server): con l'orologio della TV indietro la chiave sembrava buona ma il server
// la rifiutava, e tutte le locandine restavano vuote finche' non si riapriva l'app.
// Ne restano sempre almeno 5 ore: un video aperto adesso arriva in fondo con la sua.
var mkeyAsk = null;            // una richiesta alla volta (a ogni indirizzo), per tutti quelli che l'aspettano
function cMediaKey(force) {
  if (!C.session || (!force && C.mkey && C.mexp - Date.now() / 1000 > 5 * 3600)) return Promise.resolve();
  if (!mkeyAsk || mkeyAsk.base !== C.base) {
    var session = C.session, now = mkeyAsk = { base: C.base }, done = function () { if (mkeyAsk === now) mkeyAsk = null; };
    now.run = fetch(C.base + '/api/access/media', { method: 'POST', headers: { 'X-BP-Session': session } }).then(function (r) {
      return r.ok ? r.json() : {};
    }).then(function (k) {
      if (k.key && session === C.session) Object.assign(C, cKey(k));
    });
    now.run.then(done, done);
  }
  return mkeyAsk.run;
}
function cKey(k) { return { mkey: k.key, mexp: Date.now() / 1000 + (k.ttl || 6 * 3600), reads: !!k.reads }; }

// Locandine che non arrivano dal server scelto. Prima si guarda cosa risponde: se l'immagine non
// c'e' proprio (404: film rovinato, disco staccato) non c'e' niente da curare. Se no a passi, tre
// al massimo per ogni apertura (nessun giro infinito):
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
  if (!CENTRAL || !C.session || mkeyHeal.busy || mkeyHeal.step >= 3 || !cSure) return;
  mkeyHeal.busy = true;
  imgStatus(src).then(function (st) {
    if (st === 'ok' || st === 'errore 404') return;           // ora arriva (un intoppo passeggero), o non c'e'
    var step = ++mkeyHeal.step;
    if (step === 1) {
      return cMediaKey(true).then(function () {
        if (src.indexOf(C.mkey) < 0) { dropCached(); redraw(); }       // aveva quella di prima
      }, function () {             // non e' la chiave: il server non risponde piu' li' (vedi answer)
        mkeyHeal.step = 0;
        missed = true;
        pollActivity();
      });
    }
    console.warn('Locandine dal server:', st, src);
    if (step === 2) {
      toast('Locandine non arrivate (' + st + '): mi ricollego al server…');
      cSessSet(C.sid, null);
      cDrop();
      return cResume().then(function () { render(); });
    }
    toast('Le locandine non arrivano dal server (' + st + ')');
  }).catch(function () {}).then(function () { mkeyHeal.busy = false; });
}
document.addEventListener('error', function (e) {
  var t = e.target;
  if (!t || t.tagName !== 'IMG' || !C.base) return;
  var src = t.currentSrc || t.src || '';
  if (src.indexOf(C.base + '/k/') === 0 || src.indexOf(C.base + '/api/') === 0) cHealMedia(src);
}, true);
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
  if (C.sid !== s.sid) forgetPlaces();
  cDrop();
  C.server = s; C.name = name;
  try {
    await cTell(name, cOpenNow(s));
    C.sid = C.last = s.sid; C.owner = s.owner.id; C.role = s.role; C.error = '';
    cSave();
  } catch (e) {
    cDrop();
    delete cFound[s.sid];
    if (C.down) cOffline();
    // Il consiglio sull'indirizzo pubblico solo se il server non si raggiunge
    C.error = e.message = name + ': ' + e.message + (!e.net ? ''
      : s.role === 'owner' ? ' (da fuori casa non risponde: guarda sul PC, Impostazioni → Rete e indirizzi)'
        : ' (da fuori casa il server di ' + s.owner.username + ' non risponde: forse è spento o senza Internet)');
    throw e;
  } finally {
    cOpening = '';
  }
}

// Il server di qualcosa scelto altrove (un avviso, un consiglio, il telefono, la visione insieme, la TV), se non e'
// gia' quello aperto. false: non si puo', e si e' gia' detto perche'
async function cOpenSid(sid) {
  if (C.base && C.sid === sid) return true;
  if (!C.token) return false;
  var list = await cServers(true).catch(function () { return C.list || []; });
  var s = list.filter(function (x) { return x.sid === sid; })[0];
  if (!s) { toast('Questo server non è più tra quelli che puoi aprire'); return false; }
  if (s.online === false) { toast((s.name || 'Il server') + ' ora è spento'); return false; }
  if (cOpenBusy()) return false;
  var ok = await cOpen(s).then(function () { return true; }, function () { return false; });
  history.replaceState(null, '', location.pathname + location.search + '#/home');      // la pagina di prima era di un altro server
  if (!ok) render();             // l'errore si legge sopra l'elenco dei server
  return ok;
}
// ...e dietro al video che sta per partire resta la sua Home
async function cOpenFor(sid) {
  if (!sid || (C.base && C.sid === sid)) return true;
  if (!(await cOpenSid(sid))) return false;
  await render();
  return true;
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
  castMoved();
  // Notifiche e stato del server appena aperto: subito, non al prossimo giro
  act.info = null; act.upd = null;
  pollActivity();
  warmPlayer(2000);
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

// Entra con un ingresso, salvato o nuovo. Si chiede tutto insieme: chi sei e, se l'ingresso e'
// gia' sul profilo scelto, le raccolte e la Home (chi le disegna subito dopo le trova gia' in
// viaggio). false: l'ingresso non vale piu'
async function cEnter(s, base, sess) {
  C.base = base; C.role = s.role;
  C.session = sess.session; C.mkey = sess.mkey || ''; C.mexp = sess.mexp || 0; C.reads = !!sess.reads;
  auth = null;
  await cMediaKey(false).catch(function () {});
  var skip = function () {};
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

// Il servizio account e' fermo, o manca Internet: in casa si guarda lo stesso. Sul dispositivo
// resta l'ultimo elenco; valgono i server di cui c'e' gia' un ingresso (per farne uno nuovo serve
// il servizio). null: nessuno
function cKept() {
  var r = parsed(localStorageGet('bpServers') || ''), list = (r.servers || []).filter(function (s) { return cSessGet(s.sid); });
  list.forEach(function (s) { delete s.online; });          // adesso non si sa
  return list.length ? { servers: list, friends: r.friends } : null;
}

// L'elenco dei server: prima quello in casa (stessa rete), poi gli accesi, i tuoi
// prima di quelli degli altri, in fondo gli spenti. Con l'elenco arrivano anche gli altri
// utenti. down: il servizio e' fermo, e' quello di prima
async function cServers(force) {
  if (!C.list || force) {
    var r = await cloud('GET', '/servers').then(function (r) {
      C.down = false;
      C.user = r.me;                        // il ruolo o l'email possono essere cambiati altrove
      cSave();
      try { localStorage.setItem('bpServers', JSON.stringify(r)); } catch (e) { /* niente */ }
      return r;
    }, function (e) {
      var old = e.down && cKept();
      if (!old) throw e;
      C.down = true;
      return old;
    });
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

// Un server dell'elenco, com'e' scritto sui pulsanti: l'elenco si riordina da solo, il posto non basta
function cRef(s) { return s.sid + ':' + s.owner.id; }
function cByRef(ref) { return (C.list || []).filter(function (s) { return cRef(s) === ref; })[0]; }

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
  // C'e' gia' un account aperto su questo dispositivo: il link e' per qualcun altro. La pagina
  // riparte e il link si apre da capo
  if (C.token && p.email && !/^#\/reset/.test(h)) await cLogout();
  // Link per entrare: dritti dentro
  if (/^#\/entra/.test(h)) {
    if (p.email && p.t) {
      try {
        cEntered(await cloud('POST', '/magic/finish', { email: p.email, token: p.t, device: devLabel(), kind: 'pwa' }));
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

// La password dell'account: quella provvisoria di un invito, da cambiare al primo accesso (con il
// nome, se serve), o una nuova quando si vuole (#/password)
function cPasswordPage() {
  var first = C.user.must_change, named = first && C.user.needs_name;
  return authShell('<h1>' + (first ? 'Scegli la tua password' : 'Cambia password') + '</h1>' +
    '<p class="authsub">' + (first ? 'Quella che hai ricevuto è provvisoria' : 'Gli altri dispositivi dove sei entrato ti chiederanno quella nuova') + '</p>' +
    (named ? '<input class="field f" id="cname" data-key="cname" data-autofocus autocapitalize="none" maxlength="32" placeholder="Il tuo nome utente">' : '') +
    '<input class="field f" id="cold" data-key="cold" type="password" autocomplete="current-password"' + (named ? '' : ' data-autofocus') + ' placeholder="Password ' + (first ? 'provvisoria' : 'attuale') + '">' +
    '<input class="field f" id="cnew" data-key="cnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="cnew2" data-key="cnew2" type="password" autocomplete="new-password" data-enter="cpwsave" placeholder="Ripeti la password">' +
    '<button class="btn primary block f" data-act="cpwsave" data-key="cpwsave">Salva</button>' +
    (first ? '<button class="authlink f" data-act="logout" data-key="clogout">Esci</button>'
      : '<button class="authlink f" data-act="goback" data-key="cancel">Annulla</button>'));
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
    var card = srvCard({ act: edit ? 'clook' : !friend && off ? 'csrvoff' : 'cpick', arg: edit ? s.sid : cRef(s), key: 'csrv-' + s.sid + '-' + (friend ? s.owner.id : 0),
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
    ? '<p class="authnote">Vuoi condividere i tuoi film? <a class="link f" href="#/nuovo-server" data-key="cnewsrv2">Aggiungi il tuo server</a>: tre passi, fa quasi tutto da solo.</p>' : '';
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
    lnaNote = '<p class="authnote">Sei in casa o sul PC del server? <button class="link f" data-act="clna" data-key="clna">Collegati in locale</button>: più veloce, e va anche senza Internet. Chrome ti chiede il permesso per la rete locale: tocca «Consenti».</p>';
  } else if (notLocal && cache.lna === 'denied') {
    lnaNote = '<p class="authnote">Per collegarti in locale quando sei in casa (più veloce, e va anche senza Internet) permetti a BunkerPlex la <b>rete locale</b>: tocca l\'icona a sinistra dell\'indirizzo, poi <b>Impostazioni sito</b> e metti <b>Consenti</b> su «Accesso alla rete locale» (e su «App su questo dispositivo»). Poi <button class="link f" data-act="crefresh" data-key="clnare">aggiorna l\'elenco</button>.</p>';
  }
  return { html: authShell('<h1>Cosa guardi oggi?</h1><p class="authsub">' + (ownNone ? 'I server degli altri utenti' : 'Scegli il server: i tuoi e quelli degli altri utenti') + '</p>' + reachLegend(kinds) +
    (C.down ? '<p class="authnote">Il servizio account non risponde: questi sono i server dell\'ultima volta. In casa si guarda lo stesso. ' +
      '<button class="link f" data-act="crefresh" data-key="crefresh">Riprova</button></p>' : '') +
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

// Mentre si guarda l'elenco dei server: ogni 30 secondi si richiede al servizio, cosi' un
// server che si accende compare da solo (ogni 5 minuti se nessuno tocca niente da 5). Non mentre si scrive.
function cServersSig(list) {
  return JSON.stringify((list || []).map(function (s) { return [s.sid, s.online, s.role, s.owner && s.owner.id]; }));
}
// Solo sull'elenco: da un'altra pagina (sicurezza, app...) ci si ferma, l'elenco riparte da se'
function cChoosing() { return CENTRAL && C.token && !C.base && ['', '#', '#/', '#/home'].indexOf(location.hash) >= 0; }
function cPollServers() {
  clearTimeout(cache.cSrvPoll);
  cache.cSrvPoll = setTimeout(function () {
    if (!cChoosing()) return;
    if (document.hidden || cache.cEdit) cPollServers(); else cRefresh().then(cPollServers, cPollServers);
  }, Date.now() - handAt > 300000 ? 300000 : 30000);
}
function cRefresh() {
  var before = cServersSig(C.list);
  return cServers(true).then(function (list) {
    if (cChoosing() && cServersSig(list) !== before) redraw();
    return list;
  });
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
    cAccess(me) + '</div>';
  var leave = '<div class="panel"><h2>Su questo dispositivo</h2><div class="actions">' +
    '<a class="btn f" href="#/server" data-key="gsrv">Cambia server</a>' +
    '<button class="btn f" data-act="logout" data-key="logout">Esci</button></div></div>';
  return settingsShell('account', 'Account', '', who + watchersPanel(u || {}) + tv + access + leave);
}

// Telefoni, PC e TV in cui l'account e' aperto. Compaiono appena il servizio risponde: intanto si vede
// l'elenco dell'ultima volta
function cDevices(me) {
  cloud('GET', '/devices').then(function (r) {
    cache.cdevs = r.devices;
    var el = document.getElementById('cdevs');
    if (el) el.innerHTML = cDevRows();
  }, function () { /* resta quello che c'era */ });
  return '<h2 style="margin-top:1.2rem">Dove sei entrato</h2>' +
    '<p>Telefoni, PC e TV in cui il tuo account è aperto. Se non ne riconosci uno, fallo uscire' +
    (me.no_password ? '' : ' e cambia la password') + '.</p><div id="cdevs">' + cDevRows() + '</div>';
}

// Questo per primo, poi gli ultimi usati (i server no: stanno nel loro elenco)
function cDevRows() {
  var list = (cache.cdevs || []).filter(function (d) { return d.kind !== 'server'; }).sort(function (a, b) {
    return b.current - a.current || b.seen - a.seen;
  });
  var all = cache.cdevAll || list.length < 6;
  return list.slice(0, all ? list.length : 5).map(function (d) {
    return uline(deviceLabel(d.label), [], 'Entrato il ' + when(d.created) + (d.current ? '' : ' · ultimo uso ' + ago(d.seen)),
      d.current ? '<span class="achip ok">Questo dispositivo</span>'
        : '<button class="btn f" data-act="cdevout" data-arg="' + d.id + '" data-key="cdev-' + d.id + '">Fai uscire</button>');
  }).join('') + (all ? '' : '<div class="actions"><button class="btn f" data-act="cdevall" data-key="cdevall">Mostra tutti (' + list.length + ')</button></div>');
}

// Come si entra nell'account: password, email, Google, impronta, verifica in due passaggi, e dove si e' entrati.
// Lo stesso riquadro in Impostazioni → Account e prima di scegliere un server (#/sicurezza)
function cAccess(me) {
  return (TVLOGIN || me.no_password ? '' : '<div class="actions"><a class="btn f" href="#/password" data-key="pwchange">Cambia password</a></div>') +
    cEmailPanel(me) + cGooglePanel(me) + bioPanel() + (TVLOGIN ? '' : secBox() + cDevices(me));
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

// Nell'app Android senza Internet, e senza un server che si apra lo stesso (vedi cKept): la
// ricerca del server sulla rete di casa, con l'indirizzo da scrivere solo se non lo trova
// Un intoppo solo (rete mobile che cambia, telefono appena sveglio) non basta: si riprova.
function cOffline() {
  if (!(APP && tvApp.resetServer) || cOffline.done || cOffline.busy) return;
  cOffline.busy = true;
  setTimeout(function () {
    fetch('/', { cache: 'no-store' }).then(function () { cOffline.busy = false; },
      function () { cOffline.busy = false; cOffline.done = true; tvApp.resetServer(); });
  }, 4000);
}
