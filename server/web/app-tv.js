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
    '<ol><li>Sulla TV apri <b>App</b>, scrivi <b>1 2 3 4 5</b> col telecomando e accendi <b>Modalità sviluppatore</b>. ' +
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

// L'indirizzo di questo PC nella rete di casa
function lanPanel(n) {
  if (!n) return '';
  return '<div class="panel"><h2>Indirizzo di questo PC</h2><dl class="kv">' +
    '<dt>IP privato ' + reachTag('lan') + '<small>nella rete di casa: lo usano TV e telefoni</small></dt><dd class="num">' +
      (n.private ? esc(n.private) + '<small>porta ' + n.port + '</small>' : '<span class="nodot">non lo conosco ancora</span><small>rilancia «Installa BunkerPlex»</small>') + '</dd>' +
    '</dl></div>';
}

// Una riga dell'elenco sul telefono: piastrella colorata, nome e com'e' adesso
function srowHtml(r, first) {
  var inner = (r.face ? face(r.face, 'mid', myAvatar()) : stile(r.area)) +
    '<span class="stext"><b>' + esc(r.label) + '</b>' + (r.desc ? '<small>' + esc(r.desc) + '</small>' : '') + '</span>' +
    (r.tag ? '<span class="sval">' + r.tag + '</span>'
      : r.value ? '<span class="sval' + (r.state ? ' ' + r.state : '') + '">' + esc(r.value) + '</span>' : '');
  // Una riga che fa qualcosa (Esci) e' un pulsante, senza freccia
  if (r.act) {
    return '<button class="srow f act-' + r.area + '"' + (first ? ' data-autofocus' : '') + ' data-act="' + r.act + '" data-key="srow-' + r.area + '">' + inner + '</button>';
  }
  return '<a class="srow f' + (r.face ? ' lead' : '') + '"' + (first ? ' data-autofocus' : '') + ' href="' + (r.href || '#/settings/' + r.area) + '" data-key="srow-' + r.area + '">' +
    inner + CHEVRON + '</a>';
}

// Telefono: le due colonne non ci stanno, l'elenco e' una pagina a se'
function settingsPhone() {
  return !TVLOOK && !!(window.matchMedia && matchMedia('(max-width: 720px)').matches);
}

async function settings() {
  // TV e PC: niente pagina iniziale, subito le due colonne sull'ultima area aperta
  if (!settingsPhone()) {
    var areas = settingsAreas();
    var last = cache.settingsArea;
    if (!areas.some(function (a) { return a[0] === last; })) last = areas.length ? areas[0][0] : 'device';
    location.replace('#/settings/' + last);
    return '';
  }
  var res = await settingsData();
  // Un gruppo per volta: l'account, il server aperto, questo dispositivo, gli altri
  var group = null;
  var html = settingsRows(res[0], res[2], res[3]).map(function (r, n) {
    var head = r.group === group ? '' : (n ? '</div></section>' : '') + '<section class="sblock">' +
      (r.group ? '<h2 class="shead sgh ' + r.group + '">' + groupHead(r.group) + '</h2>' : '') + '<div class="sgroup">';
    group = r.group;
    return head + srowHtml(r, !n);
  }).join('') + '</div></section>';
  return '<div class="page settings"><div class="soverview">' +
    '<h1 class="stitle">Impostazioni</h1>' + html + '</div></div>';
}

// Sottotitoli da internet (Subdl + OpenSubtitles): un riquadro di «Schede e sottotitoli».
// Funzionano da soli con le chiavi comuni del servizio; l'account OpenSubtitles e' facoltativo.
function subsPanel(i, inAccount) {
  var own = i.subs_user || i.subs_own;
  return '<div class="panel" id="subtitles"><h2>Sottotitoli da internet</h2>' +
    '<p>' + (i.subs_online
      ? dot(true) + ' Attivi, non devi fare niente: durante un film apri Opzioni → «Cerca sottotitoli su internet».'
      : 'Non ancora attivi su questo server: si accendono da soli appena il server è collegato al tuo account.') + '</p>' +
    (i.subs_online && loadSubsQuota() === undefined ? '<div id="subsquota" class="subsquota"><p>Controllo quanti se ne possono scaricare oggi…</p></div>' : '') +
    '<details class="tvguide" id="osaccount"' + (own ? ' open' : '') + '><summary class="f" data-key="osacct">Hai un account OpenSubtitles? (facoltativo)</summary>' +
    '<p>Non serve, ma resta una seconda fonte in più. Con un account gratuito (anche nuovo, su <b>opensubtitles.com</b>) scrivi qui nome e password: scarichi 20 sottotitoli al giorno solo per te. ' +
      (inAccount ? 'Restano nel tuo account: li ritrovi su ogni PC dove entri.' : 'Restano solo su questo PC.') +
      (TV ? ' È più comodo farlo dal PC: apri <b>http://' + esc(location.host) + '</b> nel browser.' : '') + '</p>' +
    '<label class="flabel" for="osuser">Nome utente</label>' +
    '<input class="field f" style="margin-bottom:1rem" id="osuser" data-key="osuser" autocomplete="off" value="' + esc(i.subs_user || '') + '">' +
    '<label class="flabel" for="ospass">Password</label>' +
    '<input class="field f" style="margin-bottom:1rem" id="ospass" data-key="ospass" type="password" autocomplete="new-password" data-enter="saveos" placeholder="' +
      (i.subs_user ? 'Lascia vuoto per tenere quella di adesso' : '') + '">' +
    (i.subs_shared && !i.subs_own ? '' :
      '<label class="flabel" for="oskey">Chiave API (facoltativa)</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="oskey" data-key="oskey" autocomplete="off" placeholder="' +
        (i.subs_own ? 'Lascia vuoto per tenere quella di adesso' : 'Solo se ne hai una tua') + '">') +
    '<div class="actions"><button class="btn primary f" data-act="saveos" data-key="saveos">Salva</button>' +
      (own ? '<button class="btn danger f" data-act="saveos" data-arg="remove" data-key="osremove">Togli il mio account</button>' : '') +
    '</div></details></div>';
}

// Quanti sottotitoli si possono ancora scaricare oggi, sito per sito. Subdl finito:
// pallino rosso e si propone l'account OpenSubtitles personale (seconda fonte).
function loadSubsQuota() {
  setTimeout(function () {
    var box = document.getElementById('subsquota');
    if (!box || box.dataset.loaded) return;
    box.dataset.loaded = '1';
    api('/subs-online-quota').then(function (r) {
      var q = (r && r.quota) || {}, rows = [], sdOut = false;
      function mark(ok) { return ok ? dot(true) : '<span class="reddot">●</span>'; }
      if (q.subdl) {
        sdOut = q.subdl.remaining === 0;
        rows.push('<li>' + mark(!sdOut) + ' <b>Subdl</b> (per tutti gli utenti di BunkerPlex): ' +
          (sdOut ? 'finiti per oggi' : 'ancora <b>' + q.subdl.remaining + '</b> su ' + q.subdl.limit + ' oggi') + '</li>');
      }
      if (q.opensubtitles) {
        var o = q.opensubtitles, oOut = o.remaining === 0;
        rows.push('<li>' + mark(!oOut) + ' <b>OpenSubtitles</b> ' + (o.account ? '(il tuo account)' : '(senza account, per la tua casa)') + ': ' +
          (oOut ? 'finiti per oggi' : typeof o.remaining === 'number' ? 'ancora <b>' + o.remaining + '</b>' + (o.limit ? ' su ' + o.limit : '') + ' oggi' : 'fino a ' + o.limit + ' al giorno') + '</li>');
      }
      box.innerHTML = rows.length ? '<ul class="quotas">' + rows.join('') + '</ul>' +
        '<p><small>I conti ripartono ogni notte all\'1:00.</small></p>' +
        (sdOut && !r.own ? '<p>' + mark(false) + ' Quelli comuni sono finiti: con un tuo account gratuito su <b>opensubtitles.com</b> (nome e password qui sotto) ne scarichi altri 20 al giorno solo per te.</p>' : '')
        : '';
      if (sdOut && !r.own) { var d = document.getElementById('osaccount'); if (d) d.open = true; }
    }, function () { box.innerHTML = ''; });
  }, 0);
}

async function settingsArea(area) {
  if (area === 'people') { cache.adminTab = 'users'; location.replace('#/settings/admin'); return ''; }
  if (area === 'admin') return adminArea();
  // Pagine accorpate: i vecchi indirizzi (link, segnalibri) portano a quelle nuove
  if (area === 'subtitles') { location.replace('#/settings/catalog'); return ''; }
  if (area === 'tvlink') { location.replace('#/tv'); return ''; }
  var res = await settingsData();
  var i = res[0];
  var inAccount = !!(auth && auth.user && auth.user.linked);
  var manyAccounts = !!(auth && auth.profiles && auth.profiles.length > 1);
  var known = SETTINGS_HIDDEN.indexOf(area) >= 0 || settingsAreas().some(function (a) { return a[0] === area; });
  if (!known) { location.replace('#/settings'); return ''; }

  if (area === 'account') return accountArea(i);
  if (area === 'notices') return noticesArea();

  if (area === 'libraries') {
    var libsHtml = libs.map(function (l) {
      var what = [l.movies ? l.movies + ' film' : '', l.shows ? l.shows + ' serie' : ''].filter(Boolean).join(' · ') || 'ancora vuota';
      var k = 'lib-' + l.id;
      if (l.mine === false) {       // raccolta di un altro account di questo PC, condivisa con te
        return '<div class="lib"><div class="head">' + avatar(l.name) +
          '<div class="name"><b>' + esc(l.name) + '</b><small>' + what + ' · condivisa da un altro account di questo PC</small></div></div></div>';
      }
      return '<div class="lib"><div class="head">' + avatar(l.name) +
        '<div class="name"><b>' + esc(l.name) + '</b><small>' + what + (manyAccounts && l.shared ? ' · la vedono anche gli altri account di questo PC' : '') + '</small></div>' +
        (manyAccounts ? '<button class="btn f" data-act="libshare" data-arg="' + l.id + ':' + (l.shared ? 0 : 1) + '" data-key="' + k + '-share">' + (l.shared ? 'Non condividere' : 'Condividi') + '</button>' : '') +
        '<a class="btn f" href="#/browse/' + l.id + '" data-key="' + k + '-add">+ Cartella</a>' +
        '<button class="btn f" data-act="refreshmenu" data-arg="' + l.id + '" data-key="' + k + '-upd">Aggiorna</button>' +
        '<a class="btn f" href="#/rename/' + l.id + '" data-key="' + k + '-ren">Rinomina</a>' +
        '<button class="btn danger f" data-act="dellib" data-arg="' + l.id + '" data-key="' + k + '-del">Elimina</button></div>' +
        (l.folders.length ? l.folders.map(function (f, n) {
          return '<div class="folder"><div class="where"><b>' + esc(f.display) + '</b><small>' +
            (f.online ? dot(true) + ' ' + f.count + ' video'
              : dot(false) + (f.moved_to ? ' il percorso è cambiato: ora la cartella è in <b>' + esc(f.moved_display) + '</b>' : ' non raggiungibile (disco scollegato?)') +
                ' · ' + f.count + ' video in catalogo') +
            '</small></div>' +
            (f.moved_to ? '<button class="btn primary f" style="margin-right:.5rem" data-act="relocate" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-m' + n + '">Usa il nuovo percorso</button>' : '') +
            '<button class="btn f" data-act="delfolder" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-f' + n + '">Togli</button></div>';
        }).join('') : (l.missing && l.missing.length ? '' : '<div class="folder"><div class="where"><small>Nessuna cartella: premi «+ Cartella».</small></div></div>')) +
        // Cartelle della raccolta che stanno su un altro PC dell'account
        (l.missing || []).map(function (m, n) {
          return '<div class="folder elsewhere"><div class="where"><b>' + esc(m) + '</b><small>Su un altro PC del tuo account: qui non la trovo</small></div>' +
            '<a class="btn f" style="margin-right:.5rem" href="#/browse/' + l.id + '?replace=' + encodeURIComponent(m) + '" data-key="' + k + '-x' + n + '">Scegli dove sta qui</a>' +
            '<button class="btn f" data-act="dropmissing" data-arg="' + l.id + ':' + n + '" data-key="' + k + '-y' + n + '">Togli dall\'account</button></div>';
        }).join('') +
        '</div>';
    }).join('');
    var elsewhere = libs.reduce(function (sum, l) { return sum + (l.mine === false ? 0 : (l.missing || []).length); }, 0);
    var accountPanelHtml = inAccount
      ? '<div class="panel"><h2>Raccolte nel tuo account</h2>' +
        '<p>Nomi e cartelle delle tue raccolte seguono il tuo account: sugli altri PC le ritrovi già create, e le cartelle con lo stesso percorso (anche su un disco con un\'altra lettera) si collegano da sole.' +
        (elsewhere ? ' Qui ' + (elsewhere === 1 ? 'manca una cartella che sta' : 'mancano ' + elsewhere + ' cartelle che stanno') + ' su altri PC.' : '') + '</p>' +
        '<p>Se l\'elenco online non ti torna, puoi rimetterlo uguale a quello di questo PC. Visti, punti di ripresa e liste non cambiano.</p>' +
        '<div class="actions" style="margin-top:.4rem"><button class="btn danger f" data-act="pushlocal" data-key="pushlocal">Sovrascrivi l\'account con le raccolte di questo PC</button></div></div>'
      : '';
    return settingsShell('libraries', 'Raccolte',
      'Le voci del menu (Film, Serie TV…) con le cartelle di questo PC. BunkerPlex legge soltanto: non tocca mai i tuoi file.',
      '<div class="panel">' + (libsHtml || '<p>Ancora nessuna raccolta su questo PC.</p>') +
      '<div class="actions" style="margin-top:.6rem"><a class="btn primary f" href="#/newlib" data-key="new-lib">+ Aggiungi raccolta</a></div></div>' +
      (i.broken && i.broken.length ? '<div class="panel"><h2>File rovinati</h2><p>' + offWhere({ broken: true }) + ' questi file. Appena li sostituisci tornano da soli tra i titoli da guardare.</p>' +
        i.broken.map(function (p) {
          var cut = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
          return '<div class="folder"><div class="where"><b>' + esc(p.slice(cut + 1)) + '</b><small>' + esc(p.slice(0, cut)) + '</small></div></div>';
        }).join('') + '</div>' : '') +
      accountPanelHtml);
  }

  if (area === 'catalog') {
    return settingsShell('catalog', 'Schede e sottotitoli', i.tmdb
      ? dot(true) + ' Locandine, trame, cast, generi e voti si scaricano da soli' + (i.tmdb_shared ? ' (chiave comune di BunkerPlex)' : i.tmdb_hint ? ' (chiave ' + esc(i.tmdb_hint) + ')' : '') + '.'
      : dot(false) + ' Schede non ancora attive: arrivano da sole appena il server è collegato al tuo account e a Internet.',
      '<div class="panel"><div class="stats">' +
        '<div class="stat"><b class="num">' + i.movies + '</b><span>film</span></div>' +
        '<div class="stat"><b class="num">' + i.shows + '</b><span>serie TV</span></div>' +
        '<div class="stat"><b class="num">' + i.episodes + '</b><span>episodi</span></div>' +
        (i.tmdb && i.unmatched ? '<div class="stat"><b class="num">' + i.unmatched + '</b><span>film senza scheda</span></div>' : '') +
      '</div>' +
      '<p id="scanmsg">' + scanStatus(i) + '</p>' +
      '<div class="actions" style="margin-top:0">' +
        '<button class="btn f" data-act="scan" data-key="scan">Cerca file nuovi</button>' +
        '<button class="btn f" data-act="refreshall" data-key="refreshall">Riscarica tutte le schede</button>' +
      '</div></div>' + (i.tmdb ? refreshPanel(i) : '') +
      subsPanel(i, inAccount));
  }

  // Amici: chi sono, le richieste, la qualita' dei loro video
  if (area === 'friends') {
    // Gli amici sono dell'account: con l'account (PWA centrale) sempre dal servizio,
    // che tu sia sul tuo server, su quello di un amico o senza server
    if (CENTRAL && C.token) return cFriendsArea();
    // Aperto dal server (senza Internet): gli amici sono dell'account e si vedono dall'app
    return settingsShell('friends', 'Utenti e privacy', '',
      '<div class="panel"><p>Gli altri utenti e i loro server si aprono dall\'app BunkerPlex, con il tuo account: servono Internet e l\'app (telefono, TV, computer).</p></div>');
  }

  // La condivisione di questo server: se gli altri lo vedono, con che nome, e come si entra
  // senza Internet. Valgono per il server, non per l'account.
  if (area === 'sharing') {
    return settingsShell('sharing', 'Condivisione e accesso',
      'Chi vede le raccolte di <b>' + esc(srvLabel()) + '</b>, e come entra chi è in casa.',
      serverSharePanel(res[3]) + serverAccessPanel(auth.user));
  }

  // Come si arriva a questo server. I posti nella rete servono solo al server per l'indirizzo
  // pubblico: si vedono se sono finiti.
  if (area === 'pcs') {
    var got = await Promise.all([auth.cloud ? api('/devices').catch(function () { return null; }) : null,
      api('/network').catch(function () { return null; }), publicPanel()]);
    return settingsShell('pcs', 'Rete e indirizzi',
      'Come si raggiunge questo server, in casa e fuori.',
      (got[0] && got[0].waiting ? devicesPanel(got[0]) : '') + lanPanel(got[1]) + got[2]);
  }

  // Aggiornamenti del server aperto (BunkerPlex sul PC). L'app Android di questo
  // dispositivo ha la sua area («App Android» / «App TV»); la PWA non si aggiorna.
  if (area === 'updates') {
    var u = res[2];
    return settingsShell('updates', updatesLabel(), (serverUpdatesHere(u) ? 'Qui si aggiorna' : 'Lo stato di') + ' BunkerPlex sul PC <b>' + esc(srvLabel()) + '</b>: ' +
        'versione <b class="num">' + esc(serverVer(i)) + '</b>.' +
        (i.updated ? ' <a class="link f" href="#/news" data-key="upd-news">Novità dell\'ultimo aggiornamento</a>' : ''),
      (APP ? '<p class="snote">L\'' + appLabel(true) + ' di ' + (TV ? 'questa TV' : 'questo dispositivo') + ' si aggiorna a parte: ' +
        '<a class="link f" href="#/settings/app" data-key="upd-app">' + deviceTitle() + ' → ' + appLabel() + '</a>' +
        (appOld(i) ? ' <span class="nodot">(c\'è una versione nuova)</span>' : '') + '.</p>' : '') +
      (u && u.enabled ? updatePanel(u, 'Server · ' + srvLabel()) : '<div class="panel"><p>Gli aggiornamenti automatici del server non sono configurati su questo PC.</p></div>') +
      changelogPanel(u) + (u && u.can_update !== false ? await backupPanel() + await playlogPanel() : '') + releasePanel());
  }

  // L'app Android installata qui (APK): versione e aggiornamento
  if (area === 'app' && TIZEN_APP) {
    return settingsShell('app', appLabel(), 'L\'app BunkerPlex installata su questa TV Samsung.', await samsungAppPanel());
  }
  if (area === 'app') {
    return settingsShell('app', appLabel(), 'L\'app BunkerPlex installata su ' + (TV ? 'questa TV' : 'questo dispositivo') + '.',
      appUpdatePanel(i));
  }

  if (area === 'apps' && guestHere()) {
    return settingsShell('apps', 'App per TV e telefono', '', installPanel() + apkWebPanel());
  }
  if (area === 'apps') {
    return settingsShell('apps', 'App per TV e telefono', 'L\'app per TV e telefoni Android arriva da questo PC e poi si aggiorna da sola.',
      installPanel() + (await Promise.all([tvPanel(), samsungPanel(), apkPanel('App Android per il telefono'), publicPanel()])).join(''));
  }

  // Questo dispositivo: come arriva al server (locale / online) e preferenze di visione
  // (l'app Android ha la sua area; sulla TV anche il QR per il telefono)
  return settingsShell('device', 'Collegamento e visione', '',
    connectionPanel(i) + devicePanel() +
    (!TV ? '' : guestHere() ? apkWebPanel() : await apkPanel('App sul telefono')) + phoneTvPanel() + await samsungCertPanel());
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

// Il collegamento di questo dispositivo al server aperto: quale, a che indirizzo,
// e se e' locale (stessa rete o questo PC, senza Internet) o online (via Internet)
function connectionPanel(i) {
  var k = hereReach();
  var base = CENTRAL ? C.base : location.origin;
  var change = APP && !CENTRAL ? '<button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button>'
    : CENTRAL ? '<a class="btn f" href="#/server" data-key="dev-server">Cambia server</a>' : '';
  return '<div class="panel"><h2>Collegamento</h2>' +
    '<dl class="kv"><dt>Server</dt><dd><b>' + esc(srvLabel()) + '</b><small class="num">' + esc(String(base).replace(/^https?:\/\//, '')) + '</small></dd>' +
    (REACH[k] ? '<dt>Come ci arrivi</dt><dd>' + reachTag(k) + ' ' + esc(REACH[k].how) + '</dd>' : '') + '</dl>' +
    (REACH[k] ? '<p class="kvnote">' + esc(REACH[k].note) + '</p>' : '') +
    (change ? '<div class="actions">' + change + '</div>' : '') + '</div>';
}

// L'app Android installata qui (APK): la sua versione e il suo aggiornamento. Si usa
// nelle impostazioni del server (area «App Android» / «App TV») e in quelle dell'app
// della PWA centrale (#/app, anche senza un server: i = {}).
function appUpdatePanel(i) {
  var latest = appLatest(i), old = appOld(i);
  var where = TV ? 'questa TV' : 'questo dispositivo';
  var can = old && !OLD_TV_APP && typeof tvApp.update === 'function';
  return '<div class="panel"><h2>' + appLabel() + '<small> · ' + where + '</small></h2>' +
    '<dl class="kv"><dt>Versione installata</dt><dd><b class="num">' + esc(appVer()) + '</b>' +
      (old ? ' · <span class="nodot">' + esc(appWhere().toLowerCase() + (latest.name || 'più nuova')) + '</span>' : (latest.code ? ' · aggiornata' : '')) + '</dd></dl>' +
    '<p class="kvnote">Qui si aggiorna solo l\'app installata su ' + where + ', non il server. ' +
      (selfUpdating() ? 'Le versioni nuove arrivano da sole, anche senza aggiornare il server. ' : 'La versione nuova arriva dal server sul PC. ') +
      'Le pagine di BunkerPlex invece non vanno aggiornate: arrivano sempre nuove.</p>' +
    (i.api && serverTooOld(i) ? '<p class="nodot">Questa app è più nuova del server: aggiorna il server (dalle sue impostazioni aperte in casa) per usare tutte le funzioni.</p>' : '') +
    '<div class="actions">' + (can ? '<button class="btn primary f" data-act="cappupdate" data-key="cappupdate">Aggiorna l\'app</button>' : '') +
      '<button class="btn' + (old && !can ? ' primary' : '') + ' f" data-act="checkupdate" data-key="checkupdate">Controlla aggiornamenti</button></div></div>';
}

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
