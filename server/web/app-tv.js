// ---------------------------------------------------------------- App sulla TV dal PC (adb)
// Il server cerca le TV di casa con il debug acceso, si collega e installa l'app
// con un clic (server/tvinstall.py). Il pannello si aggiorna da solo mentre lavora.
var tvPoll = null;

function tvStateText(d, t) {
  var busy = t.phase && t.target === d.serial;
  if (busy) return '<span class="nodot">' + (t.step === 'confirm' ? 'In attesa di conferma sulla TV…' : t.step === 'install' ? 'Installo l\'app…' : 'Mi collego…') + '</span>';
  if (d.state === 'unauthorized') return '<span class="nodot">In attesa di conferma sulla TV</span>';
  if (d.state === 'offline' || d.state === 'found') return 'Debug acceso, non ancora collegata';
  if (!d.installed) return 'Collegata · BunkerPlex non installata';
  if (t.apk_version && d.installed < t.apk_version) return '<span class="nodot">Collegata · app da aggiornare</span>';
  return '<span class="okdot">Collegata · app aggiornata</span>';
}

function tvDeviceRow(d, t, many) {
  var label = d.name || 'TV o dispositivo Android';
  var btn = '';
  if (!t.phase) {
    var again = d.state === 'device' && d.installed && !(t.apk_version && d.installed < t.apk_version);
    btn = '<button class="btn' + (again ? '' : ' primary') + ' f" data-act="tvinstall" data-arg="' + esc(d.serial) + '" data-key="tvi-' + esc(d.ip) + '">' +
      (again ? 'Reinstalla' : (d.installed ? 'Aggiorna l\'app' : (many && d.state !== 'device' ? 'Installa su questa' : 'Installa l\'app'))) + '</button>';
  }
  return '<dt>' + esc(label) + '<small class="num">' + esc(d.ip) + '</small></dt><dd>' + tvStateText(d, t) +
    (btn ? '<div class="actions" style="justify-content:flex-end;margin-top:.4rem">' + btn + '</div>' : '') + '</dd>';
}

// I passi, con quello di adesso in evidenza
var TV_STEPS = [['debug', 'Debug acceso sulla TV'], ['scan', 'Cerco le TV'], ['choose', 'Scegli la TV'],
  ['confirm', 'Conferma sulla TV'], ['install', 'Installo l\'app'], ['done', 'Fatto']];

function tvSteps(t) {
  var step = t.step || 'debug';
  if (step === 'connect') step = 'confirm';
  var now = TV_STEPS.map(function (x) { return x[0]; }).indexOf(step);
  if (now < 0) now = 0;
  var failed = !!t.error && !t.phase;
  return '<ol class="tvsteps">' + TV_STEPS.map(function (x, n) {
    var cls = n < now || step === 'done' ? 'done' : (n === now ? (failed ? 'now fail' : 'now') : '');
    return '<li class="' + cls + '"><span>' + (n < now || step === 'done' ? '✓' : n + 1) + '</span>' + esc(x[1]) + '</li>';
  }).join('') + '</ol>';
}

// Il racconto di quello che succede. Le righe "dbg" sono i comandi adb con la
// risposta esatta: piccole e grigie, ma visibili, e finiscono in «Copia il log».
function tvLog(t) {
  var log = t.log || [];
  if (!log.length) return '';
  return '<div class="tvlog" role="log" aria-live="polite">' + log.map(function (l) {
    var d = new Date(l.at * 1000);
    var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
    if (l.kind === 'sep') return '<div class="sep"><time class="num">' + hh + '</time>' + esc(l.text) + '</div>';
    return '<div class="' + esc(l.kind) + '"><time class="num">' + hh + '</time><span>' + esc(l.text) + '</span></div>';
  }).join('') + (t.phase ? '<div class="wait spin"><time></time>…</div>' : '') + '</div>';
}

// Il riquadro grande: cosa fare adesso
function tvNow(t, devs) {
  var msg = '', cls = '';
  if (t.phase && t.step === 'confirm') {
    cls = 'wait';
    msg = '<b>Guarda la TV</b>: è comparsa la richiesta «Consentire il debug?». Metti la spunta su <b>Consenti sempre da questo computer</b> e premi <b>OK</b> col telecomando.' +
      '<p class="tvnohint"><small><b>Sulla TV non compare niente?</b> Premi il tasto <b>Home</b> del telecomando: su alcune TV (per esempio TCL) la richiesta si vede solo dalla schermata Home. ' +
      'Se ancora niente, premi «Interrompi»; sulla TV, in Opzioni sviluppatore, scegli <b>Revoca autorizzazioni debug USB</b>, spegni e riaccendi <b>Debug USB</b> e riprova, ' +
      'oppure usa <b>Debug wireless</b> con il codice (passi in fondo).</small></p>';
  } else if (t.phase) {
    cls = 'busy';
    msg = esc(t.message || 'Un attimo…');
  } else if (t.error === 'INCOMPATIBILE') {
    cls = 'err';
    msg = 'Sulla TV c\'è una BunkerPlex con una firma diversa (compilata su un altro PC): va tolta prima di mettere questa. Il server della TV andrà riscelto (lo trova da solo).' +
      '<div class="actions"><button class="btn primary f" data-act="tvreplace" data-arg="' + esc(t.target) + '" data-key="tvreplace">Togli quella e installa</button></div>';
  } else if (t.error) {
    cls = 'err';
    msg = esc(t.error);
  } else if (t.step === 'done') {
    cls = 'ok';
    msg = 'Fatto: BunkerPlex è installata e si è aperta sulla TV. Da qui in poi si aggiorna da sola.';
  } else if (t.step === 'choose' && devs.length > 1) {
    cls = 'wait';
    msg = 'Ho trovato <b>' + devs.length + ' TV</b>. Scegli qui sotto su quale installare l\'app: il nome o l\'indirizzo lo trovi sulla TV in Impostazioni → Rete.';
  } else if (t.step === 'install') {
    cls = 'ok';
    msg = 'TV collegata: premi <b>Installa l\'app</b> qui sotto.';
  } else if (t.scanned_at && !devs.length) {
    cls = 'err';
    msg = 'Nessuna TV con il debug acceso. Segui i passi qui sotto, poi premi di nuovo <b>Cerca le TV</b>, oppure scrivi l\'indirizzo della TV.';
  } else {
    msg = 'Accendi il debug sulla TV (passi qui sotto, una volta sola), poi premi <b>Cerca le TV</b>.';
  }
  if (t.phase) {
    msg += '<div class="actions"><button class="btn f" data-act="tvcancel" data-key="tvcancel">Interrompi</button></div>';
  }
  return '<div class="tvnow ' + cls + '">' + msg + '</div>';
}

function tvGuide() {
  return '<details class="tvguide"' + '><summary class="f" data-key="tvguide">Come si accende il debug sulla TV (una volta sola)</summary>' +
    '<ol class="steps">' +
    '<li><b>Google TV / Android TV</b>: Impostazioni → Sistema → Info → premi 7 volte su <b>Build del sistema operativo Android TV</b> (compare «Ora sei uno sviluppatore»)</li>' +
    '<li>torna in Impostazioni → Sistema → <b>Opzioni sviluppatore</b> e attiva <b>Debug USB</b> (se c\'è, anche <b>Debug di rete</b> / <b>ADB in rete</b>)</li>' +
    '<li><b>Fire TV</b>: Impostazioni → La mia Fire TV → Informazioni → premi 7 volte sul nome del dispositivo, poi Opzioni sviluppatore → <b>Debug ADB</b> attivo. Vanno tutte le Fire TV con Fire OS; non le più nuove con Vega OS (Fire TV Stick 4K Select e gli Stick 2026: in Informazioni la versione inizia con 1 o 2), che non accettano app da fuori dallo store</li>' +
    '<li>porta la TV sulla <b>schermata Home</b> (su alcune TV la richiesta compare solo lì), premi <b>Cerca le TV</b> qui sotto; quando la TV chiede «Consentire il debug?» metti la spunta su <b>Consenti sempre</b> e premi <b>OK</b></li></ol>' +
    '<p><small>Se la TV ha solo <b>Debug wireless</b> (con codice di associazione): aprilo, scegli «Associa dispositivo con codice» e scrivi qui sotto indirizzo:porta e codice che mostra.</small></p>' +
    '<div class="tvpair"><input class="field f num" id="tvpairaddr" data-key="tvpairaddr" placeholder="192.168.1.180:37123">' +
    '<input class="field f num" id="tvpaircode" data-key="tvpaircode" inputmode="numeric" maxlength="6" placeholder="Codice" data-enter="tvpair">' +
    '<button class="btn f" data-act="tvpair" data-key="tvpair">Associa</button></div>' +
    '<p><small>Dopo l\'associazione scrivi nel campo «Indirizzo della TV» l\'indirizzo:porta di «Debug wireless» (non quello del codice) e premi Collega.</small></p></details>';
}

function tvPanelBody(t) {
  if (!t) return '<p>Il server non risponde in questo momento.</p>';
  if (!t.apk) return '<p>Sul PC non c\'è ancora l\'app da installare: arriva con il prossimo aggiornamento.</p>';
  var devs = t.devices || [];
  var html = '<p>Con il debug acceso sulla TV, il PC installa e aggiorna l\'app da solo: niente Downloader né chiavette.</p>' +
    tvSteps(t) + tvNow(t, devs);
  if (devs.length) {
    html += '<dl class="kv">' + devs.map(function (d) { return tvDeviceRow(d, t, devs.length > 1); }).join('') + '</dl>';
  }
  html += '<div class="actions" style="margin-top:.8rem"><button class="btn' + (devs.length ? '' : ' primary') + ' f" data-act="tvscan" data-key="tvscan"' + (t.phase ? ' disabled' : '') + '>' +
    (t.scanned_at ? 'Cerca di nuovo' : 'Cerca le TV') + '</button>' +
    '<input class="field f num tvaddr" id="tvaddr" data-key="tvaddr" placeholder="Indirizzo della TV, es. 192.168.1.180" data-enter="tvconnect">' +
    '<button class="btn f" data-act="tvconnect" data-key="tvconnect"' + (t.phase ? ' disabled' : '') + '>Collega</button></div>';
  if ((t.log || []).length) {
    html += '<div class="tvlogtitle"><h3>Cosa sta succedendo</h3>' +
      '<button class="btn f" data-act="tvcopylog" data-key="tvcopylog" title="Tutto il registro, con versioni e risposte di adb: incollalo a chi ti aiuta">Copia il log</button></div>' + tvLog(t);
  }
  return html + tvGuide();
}

function tvNeedsPoll(t) {
  return t && (t.phase || (t.devices || []).some(function (d) { return d.state === 'unauthorized'; }));
}

function tvShow(t) {
  var el = document.getElementById('tvpanel');
  if (!el) { clearTimeout(tvPoll); tvPoll = null; return; }
  // Non si perde quello che si sta scrivendo nei campi
  var keep = {};
  ['tvaddr', 'tvpairaddr', 'tvpaircode'].forEach(function (id) { var i = document.getElementById(id); if (i) keep[id] = i.value; });
  var open = !!el.querySelector('details[open]');
  var focused = document.activeElement && document.activeElement.getAttribute('data-key');
  el.innerHTML = '<h2>Installa sulla TV dal PC</h2>' + tvPanelBody(t);
  Object.keys(keep).forEach(function (id) { var i = document.getElementById(id); if (i) i.value = keep[id]; });
  if (open) { var dt = el.querySelector('details'); if (dt) dt.open = true; }
  if (focused) { var f = el.querySelector('[data-key="' + focused + '"]'); if (f && !f.disabled) f.focus(); }
  var lg = el.querySelector('.tvlog'); if (lg) lg.scrollTop = lg.scrollHeight;
  clearTimeout(tvPoll);
  tvPoll = tvNeedsPoll(t) ? setTimeout(tvRefresh, 2000) : null;
}

function tvRefresh() {
  return api('/tv').then(tvShow, function () { tvShow(null); });
}

function tvSend(path, body) {
  return post('/tv/' + path, body).then(tvShow, function (e) { toast(e.message); });
}

async function tvPanel() {
  var t = await api('/tv').catch(function () { return null; });
  setTimeout(function () { if (tvNeedsPoll(t)) tvShow(t); }, 0);
  return '<div class="panel" id="tvpanel"><h2>Installa sulla TV dal PC</h2>' + tvPanelBody(t) + '</div>';
}

// ---------------------------------------------------------------- App sulle TV Samsung dal PC (sdb)
// Le Samsung (Tizen) non prendono l'APK: il server installa l'app Tizen con la
// Modalita' sviluppatore della TV (server/samsunginstall.py). Senza installare
// niente, BunkerPlex si usa comunque dal browser della TV.
var ssPoll = null;

function ssRow(tv, t, pc) {
  var name = tv.name || 'TV Samsung';
  var state, btn = '';
  if (t.phase && t.target === tv.ip) state = '<span class="nodot">' + esc(t.message || 'Un attimo…') + '</span>';
  else if (!tv.dev) state = '<span class="nodot">Modalità sviluppatore spenta</span>';
  else if (pc && tv.dev_ip && tv.dev_ip !== pc) state = '<span class="nodot">IP del PC host sulla TV: <span class="num">' + esc(tv.dev_ip) + '</span>, deve essere <span class="num">' + esc(pc) + '</span></span>';
  else if (tv.installed) state = '<span class="okdot">App installata</span>';
  else state = 'Pronta per l\'app';
  if (!t.phase && tv.dev) {
    btn = '<div class="actions" style="justify-content:flex-end;margin-top:.4rem"><button class="btn' + (tv.installed ? '' : ' primary') +
      ' f" data-act="ssinstall" data-arg="' + esc(tv.ip) + '" data-key="ssi-' + esc(tv.ip) + '">' + (tv.installed ? 'Reinstalla' : 'Installa l\'app') + '</button></div>';
  }
  return '<dt>' + esc(name) + '<small class="num">' + esc((tv.model ? tv.model + ' · ' : '') + tv.ip + (tv.duid ? ' · DUID ' + tv.duid : '')) +
    '</small></dt><dd>' + state + btn + '</dd>';
}

function ssBody(t) {
  if (!t) return '<p>Il server non risponde in questo momento.</p>';
  var pc = t.pc || '';
  var tvs = t.tvs || [];
  var html = '<p>Le Samsung non hanno Android. BunkerPlex si usa già dal <b>browser della TV</b> (Internet), senza installare niente; ' +
    'l\'app aggiunge l\'icona tra le App e il PC la installa da qui.</p>' +
    '<ol class="steps"><li>Sulla TV apri <b>App</b>, scrivi <b>1 2 3 4 5</b> col telecomando e accendi <b>Modalità sviluppatore</b>. ' +
      'Come <b>IP del PC host</b> scrivi <b class="num">' + esc(pc || 'l\'IP di questo PC') + '</b>, poi spegni e riaccendi la TV.</li>' +
    '<li>Cerca la TV qui sotto e premi <b>Installa l\'app</b>.</li></ol>' +
    '<p class="kvnote">Lascia sulla TV questo IP del PC host: così l\'app si aggiorna anche dalla TV stessa (Impostazioni → App TV → Aggiorna l\'app).</p>';
  if (t.phase && !t.target) html += '<p class="nodot">' + esc(t.message || 'Cerco…') + '</p>';
  else if (t.error) html += '<p class="nodot">' + esc(t.error) + '</p>';
  else if (t.step === 'done') html += '<p class="okdot">' + esc((t.log || []).slice(-1)[0] ? t.log.slice(-1)[0].text : 'Fatto') + '</p>';
  if (tvs.length) html += '<dl class="kv">' + tvs.map(function (tv) { return ssRow(tv, t, pc); }).join('') + '</dl>';
  else if (t.scanned_at && !t.phase) html += '<p>Nessuna TV Samsung trovata nella rete di casa: controlla che sia accesa e sulla stessa rete del PC.</p>';
  html += '<div class="actions" style="margin-top:.8rem">' +
    (t.phase ? '<button class="btn f" data-act="sscancel" data-key="sscancel">Interrompi</button>'
      : '<button class="btn' + (tvs.length ? '' : ' primary') + ' f" data-act="ssscan" data-key="ssscan">' + (t.scanned_at ? 'Cerca di nuovo' : 'Cerca le TV Samsung') + '</button>' +
        '<input class="field f num tvaddr" id="ssaddr" data-key="ssaddr" placeholder="Indirizzo della TV, es. 192.168.1.180" data-enter="ssaddrgo">' +
        '<button class="btn f" data-act="ssaddrgo" data-key="ssaddrgo">Installa</button>') + '</div>';
  if ((t.log || []).length) html += '<div class="tvlogtitle"><h3>Cosa sta succedendo</h3></div>' + tvLog(t);
  html += '<p class="kvnote">Le TV più nuove (dal 2024 circa) possono rifiutare l\'app: vogliono un certificato Samsung fatto per loro. ' +
    'Il browser della TV va bene con tutte.</p>';
  return html;
}

function ssShow(t) {
  var el = document.getElementById('sspanel');
  if (!el) { clearTimeout(ssPoll); ssPoll = null; return; }
  var addr = document.getElementById('ssaddr');
  var keep = addr ? addr.value : '';
  var focused = document.activeElement && document.activeElement.getAttribute('data-key');
  el.innerHTML = '<h2>Installa sulla TV Samsung dal PC</h2>' + ssBody(t);
  addr = document.getElementById('ssaddr');
  if (addr) addr.value = keep;
  if (focused) { var f = el.querySelector('[data-key="' + focused + '"]'); if (f && !f.disabled) f.focus(); }
  var lg = el.querySelector('.tvlog'); if (lg) lg.scrollTop = lg.scrollHeight;
  clearTimeout(ssPoll);
  ssPoll = t && t.phase ? setTimeout(function () { api('/tv/samsung').then(ssShow, function () { ssShow(null); }); }, 1500) : null;
}

function ssSend(path, body) {
  return post('/tv/samsung/' + path, body).then(ssShow, function (e) { toast(e.message); });
}

async function samsungPanel() {
  var t = await api('/tv/samsung').catch(function () { return null; });
  setTimeout(function () { if (t && t.phase) ssShow(t); }, 0);
  return '<div class="panel" id="sspanel"><h2>Installa sulla TV Samsung dal PC</h2>' + ssBody(t) + '</div>';
}

// ---- App Samsung: versione, aggiornamento e lettore della TV ---------------------
// Un'app Samsung non puo' installarsi da sola: l'aggiornamento lo installa il server di
// casa (sdb, server/samsunginstall.py), come «Installa sulla TV Samsung dal PC». La TV
// lo accetta solo se nella sua Modalita' sviluppatore come «IP del PC host» c'e' quello
// del PC del server. L'ultima versione la dice la release samsung-tv di GitHub.
var TZ_LATEST_URL = 'https://github.com/xFra96/bunkerplex/releases/download/samsung-tv/BunkerPlex-samsung.json';
var tzLatest = { version: '', at: 0, busy: false };
function tzVersion() {
  try { return String(tizen.application.getAppInfo().version || ''); } catch (e) { return ''; }
}
function verNum(v) {
  return String(v || '').split('.').map(function (x) { return parseInt(x, 10) || 0; });
}
function verNewer(a, b) {           // a piu' nuova di b?
  var x = verNum(a), y = verNum(b);
  for (var i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}
function tzCheck(force) {
  if (!TIZEN_APP || tzLatest.busy || (!force && Date.now() - tzLatest.at < 6 * 3600 * 1000)) return Promise.resolve(tzLatest);
  tzLatest.busy = true;
  return fetch(TZ_LATEST_URL + '?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (j) { tzLatest.version = String(j.version || ''); }, function () { /* si riprova piu' tardi */ })
    .then(function () { tzLatest.busy = false; tzLatest.at = Date.now(); return tzLatest; });
}
if (TIZEN_APP) setTimeout(function () { tzCheck(false); }, 4000);
function tzOld() {
  return TIZEN_APP && !!tzLatest.version && verNewer(tzLatest.version, tzVersion());
}
// L'indirizzo di questa TV nella rete di casa (per il server che la aggiorna)
function tzIp() {
  try { return String(webapis.network.getIp() || ''); } catch (e) { return ''; }
}
// Si puo' aggiornare da qui: collegati in locale a un server di cui si e' proprietari
function tzCanUpdate() {
  return TIZEN_APP && /^(pc|lan)$/.test(hereReach()) && !!(auth && auth.user) && !guestHere();
}

async function samsungAppPanel() {
  if (!TIZEN_APP) return '';
  await tzCheck(false);
  var mine = tzVersion(), old = tzOld();
  var t = tzCanUpdate() ? await api('/tv/samsung').catch(function () { return null; }) : null;
  var pc = t && t.pc ? t.pc : 'l\'IP del PC del server';
  var html = '<div class="panel" id="tzpanel"><h2>App per TV Samsung<small> · questa TV</small></h2>' +
    '<dl class="kv"><dt>Versione installata</dt><dd><b class="num">' + esc(mine || '?') + '</b>' +
      (old ? ' · <span class="nodot">è uscita la ' + esc(tzLatest.version) + '</span>' : (tzLatest.version ? ' · aggiornata' : '')) + '</dd></dl>' +
    '<p class="kvnote">Le pagine di BunkerPlex arrivano sempre nuove da sole: si aggiorna a parte solo l\'app installata sulla TV. ' +
      'La installa il <b>server di casa</b>: sulla TV, nella <b>Modalità sviluppatore</b> (App → <b>1 2 3 4 5</b>), come <b>IP del PC host</b> ' +
      'deve esserci <b class="num">' + esc(pc) + '</b>, poi la TV va spenta e riaccesa. Basta farlo una volta.</p>';
  if (t && t.phase) html += '<p class="nodot">' + esc(t.message || 'Aggiorno…') + '</p>';
  else if (t && t.error && t.target === tzIp()) html += '<p class="nodot">' + esc(t.error) + '</p>';
  if (!tzCanUpdate()) {
    html += '<p class="kvnote">Per aggiornare da qui la TV dev\'essere collegata <b>in locale</b> al tuo server. ' +
      'Senza server: apri l\'app BunkerPlex sul telefono Android, nella stessa Wi-Fi, con la TV accesa su BunkerPlex: ' +
      'quando esce una versione nuova ti propone lui di aggiornarla. Nella Modalità sviluppatore della TV, come IP del PC host, ' +
      'deve esserci quello del telefono.</p>';
  }
  html += swRow('Lettore della TV', avplayOn() || (!localStorageGet(AV_KEY) && !!(window.webapis && webapis.avplay)), 'data-act="tzavplay" data-key="tzavplay"',
    'Legge i file originali (MKV, H.265, Dolby) senza conversione. Spegnilo solo se un video non parte.');
  html += '<div class="actions">' +
    (tzCanUpdate() ? '<button class="btn' + (old ? ' primary' : '') + ' f" data-act="tzupdate" data-key="tzupdate"' + (t && t.phase ? ' disabled' : '') + '>' +
      (old ? 'Aggiorna l\'app' : 'Reinstalla l\'app') + '</button>' : '') +
    '<button class="btn f" data-act="tzcheck" data-key="tzcheck">Controlla aggiornamenti</button></div></div>';
  if (t && t.phase) setTimeout(function () { if (document.getElementById('tzpanel')) render(); }, 2000);
  return html;
}
function localStorageGet(k) {
  try { return localStorage.getItem(k); } catch (e) { return null; }
}

// ---- Certificato Samsung delle TV (chi amministra)
// Le Samsung piu' nuove vogliono l'app firmata da Samsung con la TV nel certificato:
// chi installa manda il codice della TV, GitHub rifa' il certificato da solo, ma serve
// un accesso all'account Samsung di chi amministra. Lo fa l'app Android del telefono
// (ascolta dove Samsung rimanda, come Tizen Studio) e lo passa a questa pagina, che lo
// manda al servizio: dal server di casa (con la sua credenziale) o dal servizio stesso.
function ssCanLogin() { return PHONE_APP && typeof tvApp.ssLogin === 'function'; }

function ssCertCall(method, path, body) {
  if (CENTRAL && C.token && !C.base) return cloud(method, '/samsung' + (path === '/cert' ? '/admin' : path), body);
  return method === 'GET' ? api('/tv/samsung' + path) : send(method, '/tv/samsung' + path, body);
}

async function samsungCertPanel() {
  var me = (auth && auth.user) || C.user;
  if (!me || !me.admin || TV) return '';
  var a = await ssCertCall('GET', '/cert').catch(function () { return null; });
  if (!a) return '';
  var when = function (t) { return new Date(t * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }); };
  var waiting = (a.tvs || []).filter(function (x) { return !x.ready; });
  var login = a.login ? dot(true) + ' Accesso a Samsung attivo' + (a.login.email ? ' (' + esc(a.login.email) + ')' : '') + ' fino al ' + when(a.login.exp) + '.'
    : dot(false) + ' Serve un accesso a Samsung per mettere nel certificato le TV nuove.';
  var cert = a.cert && a.cert.tvs ? 'Nel certificato: ' + a.cert.tvs + ' TV' + (a.cert.until ? ', vale fino al ' + when(a.cert.until) : '') + '.'
    : 'Ancora nessuna TV nel certificato.';
  var err = a.cert && a.cert.error && a.cert.error !== 'token' ? '<p class="nodot">Ultimo giro non riuscito: ' + esc(a.cert.detail || a.cert.error) + '</p>' : '';
  return '<div class="panel" id="sscert"><h2>Certificato Samsung</h2>' +
    '<p>Le TV Samsung più nuove installano BunkerPlex solo firmata da Samsung, con la TV nel certificato. Chi installa manda il codice ' +
      'della TV e GitHub rifà il certificato da solo (qualche minuto), finché il tuo accesso a Samsung vale.</p>' +
    '<p>' + login + '<br>' + cert + (waiting.length ? '<br>In attesa: ' + waiting.map(function (x) {
      return esc((x.name || x.model || 'TV') + (x.who ? ' di ' + x.who : ''));
    }).join(', ') + '.' : '') + '</p>' + err +
    (ssCanLogin() ? '<div class="actions"><button class="btn' + (a.login ? '' : ' primary') + ' f" data-act="sslogin" data-key="sslogin">' +
      (a.login ? 'Rifai l\'accesso a Samsung' : 'Accedi a Samsung') + '</button></div>'
      : '<p class="kvnote">L\'accesso a Samsung si fa dall\'app BunkerPlex per Android sul telefono.</p>') + '</div>';
}

// L'app ha ricevuto l'accesso a Samsung (anche mentre si era nella pagina «Installa
// sulla TV»): lo si manda al servizio e si avvisa
function ssDeliver(code) {
  if (!code) return;
  ssCertCall('POST', '/login', { code: code }).then(function () {
    toast('Accesso a Samsung fatto: le TV in attesa ricevono il certificato in pochi minuti');
    if (/^#\/settings\/device/.test(location.hash)) render();
  }, function (e) { toast('Accesso a Samsung non riuscito: ' + e.message); });
}

function ssPending() {
  if (!APP || typeof tvApp.ssPendingCode !== 'function') return;
  if (!((auth && auth.user) || (CENTRAL && C.token))) return;
  var code = callSafe(function () { return tvApp.ssPendingCode(); });
  if (typeof code === 'string' && code) ssDeliver(code);
}
window.ssSamsungCheck = ssPending;

// Dall'app Android sul telefono: installa l'app BunkerPlex sulle TV di casa con adb,
// senza PC (la pagina e' nell'app, tvinstall.html)
function phoneTvOk() {
  try { return PHONE_APP && typeof tvApp.tvInstallSupported === 'function' && tvApp.tvInstallSupported(); } catch (e) { return false; }
}

function phoneTvPanel() {
  if (!phoneTvOk()) return '';
  return '<div class="panel"><h2>App sulla TV</h2>' +
    '<p>Installa BunkerPlex sulla TV direttamente da questo telefono, anche a casa d\'altri: sulle TV Android basta accendere una volta il debug, ' +
      'sulle <b>Samsung</b> la Modalità sviluppatore (scheda «TV Samsung»).</p>' +
    '<div class="actions"><button class="btn primary f" data-act="phonetv" data-key="phonetv">Installa sulla TV</button></div></div>';
}

Object.assign(actions, {
  tvscan: function () { tvSend('scan'); },
  tvconnect: function () {
    var v = (document.getElementById('tvaddr') || {}).value || '';
    if (!v.trim()) { toast('Scrivi l\'indirizzo della TV (Impostazioni → Rete sulla TV)'); return; }
    tvSend('connect', { target: v.trim() });
  },
  tvpair: function () {
    var a = (document.getElementById('tvpairaddr') || {}).value || '', c = (document.getElementById('tvpaircode') || {}).value || '';
    if (!a.trim() || !c.trim()) { toast('Scrivi indirizzo:porta e codice che mostra la TV'); return; }
    tvSend('pair', { target: a.trim(), code: c.trim() });
  },
  tvinstall: function (serial) { tvSend('install', { target: serial }); },
  tvcancel: function () { tvSend('cancel'); },
  tvcopylog: function () {
    api('/tv/log').then(function (r) { return copyText(r.text || ''); }).then(function (ok) {
      toast(ok ? 'Log copiato: incollalo in un messaggio a chi ti aiuta' : 'Non riesco a copiare il log');
    }, function (e) { toast(e.message); });
  },
  tvreplace: function (serial) {
    confirmBox('Togliere dalla TV la BunkerPlex che c\'è e mettere questa? Sulla TV andrà rifatto l\'accesso.', 'Sì, sostituiscila', function () {
      tvSend('install', { target: serial, replace: true });
    });
  },
  phonetv: function () {
    if (!phoneTvOk()) return;
    // Il gettone dell'account all'app: con le TV Samsung che vogliono il certificato
    // il telefono lo chiede al servizio (e chi amministra entra in Samsung da li')
    if (CENTRAL && C.token && typeof tvApp.ssAccount === 'function') callSafe(function () { tvApp.ssAccount(C.token); });
    tvApp.openTvInstall();
  },
  ssscan: function () { ssSend('scan'); },
  ssinstall: function (ip) { ssSend('install', { ip: ip }); },
  ssaddrgo: function () {
    var ip = fieldValue('ssaddr').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { toast('Scrivi l\'indirizzo della TV, es. 192.168.1.180'); return; }
    ssSend('install', { ip: ip });
  },
  sscancel: function () { ssSend('cancel'); },
  sslogin: function () { if (ssCanLogin()) tvApp.ssLogin(); },
  // App Samsung: aggiornamento installato dal server di casa, controllo, lettore della TV
  tzupdate: function () {
    var ip = tzIp();
    if (!ip) { toast('Non trovo l\'indirizzo di questa TV: aggiornala dal telefono (Installa sulla TV → TV Samsung)'); return; }
    toast('Il server installa la nuova app: la TV la riapre da sola tra poco');
    post('/tv/samsung/install', { ip: ip }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  tzcheck: function () {
    tzCheck(true).then(function () {
      toast(tzOld() ? 'È uscita la versione ' + tzLatest.version + ' dell\'app' : 'L\'app è aggiornata');
      render();
    });
  },
  tzavplay: function () {
    var off = avplayOn();
    try { localStorage.setItem(AV_KEY, off ? 'off' : 'on'); } catch (e) { /* niente */ }
    toast(off ? 'Video con il lettore del browser' : 'Video con il lettore della TV');
    render();
  }
});
