// ---- Notifiche su telefoni e tablet
// Gli avvisi dell'account (nuovi titoli, amici, aggiornamenti) li manda il servizio
// account, e arrivano dentro BunkerPlex: basta permettere le notifiche.
//  - App Android: Firebase Cloud Messaging (l'app chiede il permesso e manda il suo
//    gettone al servizio). APK senza Firebase: l'app controlla ogni 15 minuti circa.
//  - PWA (iPhone e iPad dalla schermata Home, browser dei PC): notifiche push del
//    browser, ricevute dal service worker di BunkerPlex (sw.js).
// La vecchia pagina «BP Avvisi» continua a funzionare per chi l'aveva, ma non si propone piu'.
var NOTICE_KINDS = [['titles', 'Nuovi film ed episodi sui tuoi PC'], ['friends_titles', 'Novità sui server degli altri utenti'],
  ['watchlist', 'Titoli della tua lista «Da vedere» arrivati sui server degli altri'],
  ['releases', 'Nuovi episodi delle tue serie e nuovi film delle saghe usciti'],
  ['friends', 'Utenti: richieste di titoli, guardare insieme'], ['update', 'Aggiornamenti del server'],
  ['health', 'Server spento o disco quasi pieno'],
  ['samsung', 'TV Samsung in attesa del certificato', 'admin']];

function noticeWhen(t) {
  return new Date(t * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

var NOTICE_INTRO = '<p>Ricevi un avviso appena arrivano film ed episodi nuovi, da te o dagli altri utenti, e per gli aggiornamenti. ' +
  'Funziona anche fuori casa.</p>';

function noticeHereHtml() {
  if (PHONE_APP && typeof tvApp.noticesState === 'function') return noticeAppHtml();
  // Sulla TV (o con un'app di prima) le notifiche non si mostrano: arrivano sul telefono
  if (APP) return '<p>Su questo dispositivo le notifiche non si mostrano: arrivano sul telefono e sul PC.</p>';
  return noticePwaHtml();
}

// App Android
function noticeAppHtml() {
  var st = tvCall('noticesState');
  var fresh = typeof tvApp.noticesPush === 'function';   // APK con le notifiche dentro l'app (Firebase)
  var fcm = fresh && tvCall('noticesPush');
  var test = fresh ? '<button class="btn f" data-act="noticetest" data-key="noticetest">Manda una prova</button>' : '';
  var off = '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni su questo dispositivo</button>';
  if (st === 'push') {
    return '<p>' + dot(true) + ' Attive su questo dispositivo: gli avvisi arrivano subito, anche con l\'app chiusa.</p>' +
      '<div class="actions">' + test + off + '</div>';
  }
  if (st === 'denied') {
    return '<p>' + dot(false) + ' Android non permette all\'app di mostrare notifiche.</p>' +
      '<div class="actions"><button class="btn primary f" data-act="noticeperm" data-key="noticeperm">Apri le impostazioni di Android</button>' +
      '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni</button></div>';
  }
  if (st === 'on') {
    return '<p>' + dot(true) + ' Attive su questo dispositivo: per ora l\'app controlla gli avvisi ogni 15 minuti circa, ' +
      'e Android per risparmiare batteria a volte li fa arrivare più tardi.</p>' +
      (fcm ? '<p><small>Diventano istantanee da sole appena il servizio account è pronto.</small></p>'
        : '<p><small>' + (fresh ? 'Questa versione dell\'app è senza notifiche istantanee.' : 'Aggiorna l\'app per riceverli subito.') + '</small></p>') +
      '<div class="actions">' + test + off + '</div>';
  }
  return NOTICE_INTRO +
    '<div class="actions"><button class="btn primary f" data-act="noticeon" data-arg="android" data-key="noticeon">Attiva le notifiche</button></div>';
}

// PWA: il browser riceve le notifiche push nel service worker di BunkerPlex.
// Il suo indirizzo degli avvisi (…/avvisi/<gettone>) e la chiave VAPID restano qui
// (off: spente con «Spegni», si riaccendono con lo stesso dispositivo dell'account).
function pushSaved() {
  try {
    var d = JSON.parse(localStorage.getItem('bpPush'));
    return d && d.url && d.key ? d : null;
  } catch (e) { return null; }
}
function pushSave(d) {
  try { if (d) localStorage.setItem('bpPush', JSON.stringify(d)); else localStorage.removeItem('bpPush'); } catch (e) { /* niente */ }
}
function pushSupported() {
  return !APP && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
function pushWhat() {
  if (!IOS) return 'dispositivo';
  return UA.apple;
}

function noticePwaHtml() {
  if (!pushSupported()) {
    if (IOS && !STANDALONE) {
      return '<p>Su ' + pushWhat() + ' le notifiche arrivano a BunkerPlex aggiunto alla schermata Home (serve iOS 16.4 o più recente):</p>' +
        '<ol class="steps"><li>In Safari tocca <b>Condividi</b> → <b>Aggiungi alla schermata Home</b></li>' +
        '<li>Apri <b>BunkerPlex</b> dalla schermata Home</li>' +
        '<li>Torna qui e tocca «Attiva le notifiche»</li></ol>';
    }
    return '<p>' + dot(false) + ' Questo browser non riceve notifiche' + (window.isSecureContext ? '' : ' da questo indirizzo (serve https)') + '.</p>' +
      '<p><small>Sul telefono Android le attivi dall\'app BunkerPlex; su iPhone e iPad da BunkerPlex sulla schermata Home.</small></p>';
  }
  var perm = Notification.permission;
  if (perm === 'denied') {
    return '<p>' + dot(false) + ' Il browser blocca le notifiche di BunkerPlex.</p><p><small>' +
      (IOS ? 'Riattivale da Impostazioni → Notifiche → BunkerPlex.' : 'Riattivale dalle impostazioni del sito (il lucchetto accanto all\'indirizzo), poi torna qui.') +
      '</small></p>';
  }
  var dev = pushSaved();
  if (perm === 'granted' && dev && !dev.off) {
    return '<p>' + dot(true) + ' Attive su questo ' + pushWhat() + ': gli avvisi arrivano subito, anche con BunkerPlex chiuso.</p>' +
      '<div class="actions"><button class="btn f" data-act="noticetest" data-key="noticetest">Manda una prova</button>' +
      '<button class="btn f" data-act="noticeoff" data-key="noticeoff">Spegni su questo dispositivo</button></div>';
  }
  return NOTICE_INTRO +
    '<div class="actions"><button class="btn primary f" data-act="noticeon" data-arg="push" data-key="noticeon">Attiva le notifiche</button></div>';
}

// Le chiamate del dispositivo al servizio account (vale il gettone nell'indirizzo)
function pushCall(dev, path, method, body) {
  return fetch(dev.url + path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined }).catch(function () {
    throw new Error('Il servizio account non risponde: controlla la connessione');
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok) {
        var err = new Error(j.detail || ('Errore ' + r.status));
        err.status = r.status;
        throw err;
      }
      return j;
    });
  });
}

// Il permesso (nelle versioni vecchie di Safari si chiede con una funzione di ritorno)
function pushAsk() {
  return new Promise(function (done) {
    var p = Notification.requestPermission(done);
    if (p && p.then) p.then(done, function () { done('denied'); });
  });
}

function pushKeyBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), function (c) { return c.charCodeAt(0); });
}

// L'iscrizione del browser con la chiave del servizio (una vecchia con un'altra chiave si rifà)
async function pushSubscribe(reg, key) {
  var bytes = pushKeyBytes(key);
  var sub = await reg.pushManager.getSubscription();
  var had = sub && sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (sub && had && (had.length !== bytes.length || had.some(function (b, i) { return b !== bytes[i]; }))) {
    await sub.unsubscribe();
    sub = null;
  }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
}

async function pushNewDevice() {
  var kind = IOS ? 'ios' : 'web';
  var r = await noticeApi('POST', '/notices/devices', { kind: kind, label: noticeLabel(kind), open: location.origin + '/' });
  if (!r.key) throw new Error('Il servizio account va aggiornato per le notifiche dentro BunkerPlex');
  return { url: r.url, key: r.key };
}

async function pushOn() {
  // Il permesso subito, dentro il tocco (Safari lo chiede)
  var perm = await pushAsk();
  if (perm !== 'granted') { render(); return; }
  toast('Attivo le notifiche…');
  await navigator.serviceWorker.register('sw.js');
  var reg = await navigator.serviceWorker.ready;
  var dev = pushSaved();
  dev = dev ? { url: dev.url, key: dev.key } : await pushNewDevice();
  var sub = await pushSubscribe(reg, dev.key);
  try {
    await pushCall(dev, '/push', 'POST', sub.toJSON());
  } catch (e) {
    if (e.status !== 401) throw e;
    dev = await pushNewDevice();             // dispositivo tolto dall'account: uno nuovo
    await pushCall(dev, '/push', 'POST', sub.toJSON());
  }
  pushSave(dev);
  toast('Notifiche attive su questo dispositivo');
  render();
}

async function pushOff() {
  var dev = pushSaved();
  if (dev) pushSave({ url: dev.url, key: dev.key, off: true });
  try {
    var reg = await navigator.serviceWorker.getRegistration();
    var sub = reg && await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch (e) { /* niente */ }
  if (dev) await pushCall(dev, '/push', 'DELETE').catch(function () {});
}

// All'apertura: l'iscrizione del browser e' ancora quella che conosce il servizio
// (il browser puo' cambiarla, il servizio la toglie se scade)
function pushSync() {
  var dev = pushSaved();
  if (!dev || dev.off || !pushSupported() || Notification.permission !== 'granted') return;
  navigator.serviceWorker.ready.then(function (reg) { return pushSubscribe(reg, dev.key); })
    .then(function (sub) { return pushCall(dev, '/push', 'POST', sub.toJSON()); })
    .catch(function (e) { if (e && e.status === 401) { pushSave(null); render(); } });
}
if (pushSupported()) setTimeout(pushSync, 5000);

// Prima le notifiche dell'app Android arrivavano dalla pagina «BP Avvisi» aperta in Chrome
// (dispositivo «… · Chrome»): ora arrivano all'app, e quel dispositivo di questo telefono si
// toglie, se no ogni avviso arriverebbe due volte. Solo se ce n'e' uno: non si indovina.
function noticeDropChrome() {
  var had = false;
  try { had = localStorage.getItem('bpChromePush') === '1'; localStorage.removeItem('bpChromePush'); } catch (e) { /* niente */ }
  if (!had) return;
  noticesData().then(function (d) {
    var old = (d.devices || []).filter(function (v) { return v.kind === 'web' && / · Chrome$/.test(v.label || ''); });
    if (old.length === 1) return noticeApi('DELETE', '/notices/devices/' + old[0].id);
  }).catch(function () { /* resta nell'elenco: si toglie a mano */ });
}

// App Android sul telefono e sul tablet: le notifiche dell'account si accendono da sole
// appena si e' entrati. Prima andava toccato «Attiva le notifiche» su ogni telefono, e dopo
// una reinstallazione (o con dati dell'app cancellati) restavano spente senza che nessuno
// se ne accorgesse: una richiesta di amicizia si vedeva solo aprendo l'app.
// Chi le spegne con «Spegni su questo dispositivo» resta spento (bpNoticeOff).
function noticeAutoOff(v) {
  try { if (v == null) return localStorage.getItem('bpNoticeOff') === '1'; if (v) localStorage.setItem('bpNoticeOff', '1'); else localStorage.removeItem('bpNoticeOff'); } catch (e) { /* niente */ }
  return false;
}
function noticeAuto() {
  if (!PHONE_APP || typeof tvApp.noticesSet !== 'function' || !noticesLinked() || noticeAutoOff()) return;
  if (tvCall('noticesState') !== 'off' || noticeAuto.busy) return;
  noticeAuto.busy = true;
  var label = noticeLabel('android');
  noticesData().then(function (d) {
    // Lo stesso telefono con l'installazione di prima: si toglie, se no resta un doppione muto
    var old = label === 'Telefono Android' ? [] : (d.devices || []).filter(function (v) { return v.kind === 'android' && v.label === label; });
    return Promise.all(old.map(function (v) { return noticeApi('DELETE', '/notices/devices/' + v.id).catch(function () {}); }));
  }).then(function () {
    return noticeApi('POST', '/notices/devices', { kind: 'android', label: label, open: location.origin + '/' });
  }).then(function (r) {
    if (r && r.url && tvCall('noticesState') === 'off' && !noticeAutoOff()) tvApp.noticesSet(r.url);
  }).catch(function () { /* si riprova alla prossima apertura */ }).then(function () { noticeAuto.busy = false; });
}
if (PHONE_APP) setTimeout(noticeAuto, 4000);

// L'app Android avvisa quando cambia lo stato (permesso dato, Firebase pronto) o com'e' andata la prova
window.fpNoticePerm = function () { if (/^#\/(app|settings\/notices)/.test(location.hash)) render(); };
window.fpNoticeTest = function (err) { toast(err || 'Prova partita: tra poco arriva la notifica'); };

// Gli avvisi stanno nel servizio account. Nella PWA centrale (e nell'app, che la usa)
// si chiedono a lui direttamente con il gettone dell'account: funziona anche prima di
// scegliere un server, dentro il server di un amico e con un server di casa vecchio.
// Dal server di casa (browser) passano dal server, come prima.
function noticeApi(method, path, body) {
  if (CENTRAL) return cloud(method, path, body);
  return method === 'GET' ? api(path) : send(method, path, body);
}

function noticesLinked() {
  return CENTRAL ? !!C.token : !!(auth && auth.user && auth.user.linked);
}

async function noticesData() {
  if (!CENTRAL) return api('/notices');
  if (!C.token) return { linked: false };
  var r = await Promise.all([cloud('GET', '/notices/prefs'), cloud('GET', '/notices/devices'),
    cloud('GET', '/notices').catch(function () { return {}; })]);
  return { linked: true, prefs: r[0].prefs || {}, devices: r[1].devices || [], notices: r[2].notices || [] };
}

function noticesError(e) {
  return '<div class="panel"><p>' + dot(false) + ' ' + esc(e.message) + '</p></div>';
}

async function noticesArea() {
  var d;
  try { d = await noticesData(); } catch (e) {
    return settingsShell('notices', 'Notifiche', '', noticesError(e));
  }
  if (!d.linked) { location.replace('#/settings/account'); return ''; }
  return settingsShell('notices', 'Notifiche', 'Avvisi sul telefono e sul tablet, anche fuori casa.', noticesPanels(d, true));
}

// I pannelli delle notifiche (full: anche l'elenco degli avvisi)
function noticesPanels(d, full) {
  var prefs = d.prefs || {};
  // Ogni tipo di avviso: una riga con l'interruttore a destra, come nelle app del telefono
  // Le TV Samsung in attesa riguardano solo chi amministra (l'accesso a Samsung e' suo)
  var isAdmin = (C.user && C.user.admin) || (auth && auth.user && auth.user.admin);
  // Aggiornamenti del server: solo per il proprietario di questo server (d.updates === false per gli altri)
  var kinds = NOTICE_KINDS.filter(function (k) {
    return (k[2] !== 'admin' || isAdmin) && !(k[0] === 'update' && d.updates === false);
  }).map(function (k) {
    var on = prefs[k[0]] !== false;
    return swRow(k[1], on, 'data-act="noticepref" data-arg="' + k[0] + ':' + (on ? 0 : 1) + '" data-key="npref-' + k[0] + '"');
  }).join('');
  var devs = (d.devices || []).map(function (v) {
    var what = v.kind === 'android' ? 'App Android' : v.kind === 'ios' ? 'iPhone / iPad' : 'Browser';
    var st = v.kind === 'android' ? (v.fcm ? 'notifiche istantanee' : v.last_seen ? 'controllo ogni 15 minuti circa, ultimo ' + noticeWhen(v.last_seen)
      : 'in attesa del primo controllo') : v.push ? 'notifiche attive' : 'spente';
    return '<div class="lib"><div class="head">' + avatar(v.label || what) + '<div class="name"><b>' + esc(v.label || what) + '</b><small>' +
      esc(what + ' · ' + st) + '</small></div><button class="btn danger f" data-act="noticedel" data-arg="' + v.id + '" data-key="ndel-' + v.id + '">Togli</button></div></div>';
  }).join('');
  var news = d.notices || [];
  var list = noticeRows(news, 'pgn-');
  return '<div class="panel"><h2>Su questo dispositivo</h2>' + noticeHereHtml() + '</div>' +
    '<div class="panel"><h2>Cosa ti avvisa</h2>' + kinds + '</div>' +
    '<div class="panel"><h2>Dispositivi con le notifiche</h2>' + (devs || '<p>Ancora nessuno.</p>') +
      ((d.devices || []).length > 1 ? '<p><small>Se un avviso arriva due volte, togli il dispositivo che non usi più ' +
        '(per esempio la vecchia pagina «BP Avvisi» o Chrome sul telefono).</small></p>' : '') + '</div>' +
    (full ? '<div class="panel"><h2>Avvisi' + (unreadNotices(news) ? ' · ' + unreadNotices(news) + ' da leggere' : '') + '</h2>' +
      (unreadNotices(news) ? '<div class="actions"><button class="btn f" data-act="noticeall" data-key="pgnall">Segna tutte come lette</button></div>' : '') +
      (list ? '<div class="nlist">' + list + '</div>' : '<p>Ancora nessun avviso.</p>') + '</div>' : '');
}

// Il nome del dispositivo nell'elenco delle notifiche (deviceLabel e' quello di Amministrazione)
function noticeLabel(kind) {
  if (kind === 'android') return UA.model || 'Telefono Android';
  if (kind === 'ios') return UA.apple;
  return UA.browser || 'Browser';
}

function accountArea(i) {
  var u = auth.user, s = syncState();
  if (CENTRAL && C.token) return cAccountArea(u);
  var many = (auth.profiles || []).length > 1;
  var who = claimPanel() + '<div class="panel who">' + face(u.name, 'big') +
    '<div class="whotext"><h2>' + esc(u.name) + '</h2>' +
    '<p>' + (u.linked ? (u.admin ? 'Account amministratore' : 'Account') : 'Su questo PC, senza account') + ' · ' + esc(auth.server || 'BunkerPlex') + '</p>' +
    '<p class="sync ' + s.state + '">' + esc(s.text) + '</p></div></div>';
  // Esci / togli: solo dove c'e' un altro account in cui entrare (o il servizio per entrarci)
  var leave = !auth.cloud ? '' : '<div class="panel"><h2>Su questo dispositivo</h2><div class="actions">' +
      '<button class="btn f" data-act="logout" data-key="logout">' + (many ? 'Cambia account' : 'Esci') + '</button>' +
      (many ? '<button class="btn danger f" data-act="delprofile" data-key="delprofile">Togli l\'account da questo PC</button>' : '') +
    '</div></div>';
  if (!u.linked) {
    var join = !auth.cloud ? '' : '<div class="panel"><h2>Entra con un account</h2>' +
      '<p>Sei entrato senza account perché il server non raggiungeva Internet. BunkerPlex si usa con il tuo account: entra e visti, lista e raccolte ti seguono su ogni dispositivo, ' +
      'e riprendi esattamente da dove eri:</p>' +
      '<dl class="kv"><dt>Impostazioni e chiavi</dt><dd>TMDB, sottotitoli, preferenze di visione</dd>' +
      '<dt>Visti, ripresa e liste</dt><dd>Anche quelli fatti senza Internet, appena torna la rete</dd>' +
      '<dt>Raccolte</dt><dd>Nomi e cartelle, ritrovate da sole sugli altri PC</dd>' +
      '<dt>Condivisione</dt><dd>La condivisione delle raccolte</dd></dl>' +
      '<p class="kvnote">Quello che hai già qui non si perde: si unisce a quello dell\'account, e per ogni voce vince la modifica più recente.</p>' +
      (auth.offline ? '<p><span class="nodot">●</span> Ora il PC non raggiunge il servizio account: per entrare serve Internet.</p>' :
        // Sulla TV la password non si scrive: si entra dal telefono
        (TVLOGIN ? '<div class="actions"><a class="btn primary f" href="#/tvlogin" data-key="tvlogin">Entra dal telefono</a></div>'
          : accountForm('', false))) +
      '</div>';
    return settingsShell('account', 'Account', '', who + watchersPanel(u) + join);
  }

  // Entrati da casa senza Internet non c'e' niente da ridare: si aspetta la rete
  var relogin = u.online || u.home ? '' : '<div class="panel"><h2>Ridai la password</h2>' +
    '<p>L\'account è stato aperto con una password diversa (cambiata su un altro PC, o nuova provvisoria). ' +
    'Qui funziona tutto lo stesso; per riprendere la sincronizzazione ' + (TVLOGIN ? 'rientra dal telefono.</p>' +
      '<div class="actions"><a class="btn primary f" href="#/tvlogin" data-key="tvrelogin">Entra dal telefono</a></div>'
      : 'scrivi la password.</p>' + accountForm(u.name, true)) + '</div>';
  var tvlink = TVLOGIN || u.guest ? '' : '<div class="panel"><h2>Collega una TV</h2><p>Sulla TV compare un codice: scrivilo qui e la TV entra con il tuo account. ' +
    'Anche Samsung, LG e le altre senza Android, dal loro browser: in <b>Collega una TV</b> trovi come.</p>' +
    '<div class="actions"><a class="btn primary f" href="#/tv" data-key="totv">Collega una TV</a></div></div>';
  // Cosa segue l'account (chiavi, preferenze, visti, raccolte) lo dice la riga sotto il
  // nome; Amministrazione sta nella Panoramica: qui solo quello che si fa con l'account
  return settingsShell('account', 'Account', '', who + relogin + watchersPanel(u) + tvlink +
    '<div class="panel"><h2>Accesso</h2>' +
      '<p class="kvnote">Ogni dispositivo (browser, telefono, TV) entra con la sua password. Chiavi, preferenze, visti, liste e raccolte ti seguono su ogni PC.</p>' +
      '<div class="actions">' +
        (TVLOGIN || !u.online ? '' : '<a class="btn f" href="#/password" data-key="pwchange">Cambia password</a>') +
      '</div>' + emailPanel(u) + googlePanel(u) + bioPanel() + (u.linked && !TVLOGIN ? secBox() : '') +
      (u.manager ? '<h2 style="margin-top:1.2rem">Senza Internet</h2>' +
        swRow('Chi è in casa entra senza password', auth.home_offline !== false,
          'data-act="homeoff" data-arg="' + (auth.home_offline !== false ? 0 : 1) + '" data-key="homeoff"',
          'Solo quando questo PC non raggiunge Internet, solo dalla rete di casa, e senza cambiare le impostazioni') : '') +
      '</div>' + leave);
}

// Email dell'account: per entrare con email e password al posto del nome utente
function emailPanel(u) {
  if (!u.online && !u.email) return '';
  var head = '<h2 style="margin-top:1.2rem">Email</h2>' +
    (u.email ? '<p>Puoi entrare anche con <b>' + esc(u.email) + '</b> e la tua password.</p>'
      : '<p>Aggiungi la tua email: poi su ogni PC, TV e telefono entri con email e password, oltre che col nome utente.</p>');
  if (!u.online || TVLOGIN) return head;
  return head + '<div class="joined"><input class="field f" id="uemail" data-key="uemail" type="email" autocomplete="email" autocapitalize="none" maxlength="120" placeholder="nome@esempio.it" value="' + esc(fieldValue('uemail') || u.email || '') + '">' +
    '<button class="btn f" data-act="emailsave" data-key="emailsave">Salva</button></div>';
}

// Accesso con Google dell'account: collegato o da collegare
function googlePanel(u) {
  if (!auth.google && !u.google) return '';
  if (u.google) {
    return '<h2 style="margin-top:1.2rem">Google</h2><p>Puoi entrare con <b>' + esc(u.google) + '</b>, senza password.</p>' +
      '<div class="actions"><button class="btn f" data-act="gunlink" data-key="gunlink">Scollega Google</button></div>';
  }
  if (!u.online || TVLOGIN) return '';
  return '<h2 style="margin-top:1.2rem">Google</h2><p>Collega il tuo account Google: poi su ogni PC, TV e telefono entri con quello, senza scrivere la password.</p>' +
    '<div class="actions"><a class="btn f" href="#/google/link" data-key="glink">Collega Google</a></div>';
}
