// ---- La pagina del server nel browser (http://<PC>:32500) ----------------------------
// Il server non e' piu' un'app da guardare: nel browser mostra l'adozione (se e' nuovo)
// o, dopo l'accesso, di chi e', nome e versione. Il proprietario vede anche l'avviso di
// una versione nuova con «Aggiorna server» (se l'aggiornamento e' manuale, solo in casa)
// e «Cedi il server». Tutto il resto sta nell'app. Restano com'erano: le app Android e
// Samsung, le smart TV e l'ingresso senza Internet (auth.home).
// Solo aperta da casa: http://localhost:<porta> sul PC del server o http://<IP di casa>:<porta>.
// Dall'indirizzo pubblico (fuori casa) il server si apre come sempre.
function serverPageOnly() {
  var k = reachOf(location.href);
  return (k === 'pc' || k === 'lan') && !CENTRAL && !APP && !TV_WRAP && !SMART_TV && !!(auth && auth.cloud && !auth.setup) &&
    !(auth.user && auth.user.home);
}

function serverHomePage() {
  var d = cache.srvHome;
  if (!d) {
    Promise.all([api('/info').catch(function () { return {}; }), api('/update').catch(function () { return null; })])
      .then(function (r) { cache.srvHome = { i: r[0] || {}, u: r[1] }; render(); });
    return authShell('<h1>' + esc(auth.pc || 'Server') + '</h1><p class="authsub">Un momento…</p>');
  }
  var i = d.i, u = d.u;
  var owner = !!(u && u.can_update);
  var ver = serverVer(i) || '';
  var banner = '';
  if (owner && u.enabled && u.available && !u.phase) {
    banner = '<div class="srvbanner"><b>È disponibile una nuova versione' + updateWhat(u) + '</b>' +
      (u.auto ? '<span>Si installa da sola appena nessuno guarda un video. Puoi anche farlo adesso.</span>' : '') +
      (serverUpdatesHere(u) ? '<button class="btn primary f" data-act="updinstall" data-key="updinstall">Aggiorna server</button>'
        : '<span>Per aggiornarlo apri questa pagina in casa: sul PC del server o nella stessa rete.</span>') + '</div>';
  } else if (owner && u.phase) {
    banner = '<div class="srvbanner"><b>Aggiornamento in corso…</b><span>Il server si riavvia da solo tra poco.</span></div>';
  }
  var sent = cache.relSent && cache.relSent.sid === 'here' ? cache.relSent : null;
  var release = !owner ? '' : sent
    ? '<p class="authnote">Ti abbiamo scritto a <b>' + esc(sent.to) + '</b>: apri l\'email e tocca <b>Conferma e cedi il server</b>. Fino ad allora il server resta tuo.</p>'
    : '<button class="authlink f" data-act="srvreleasehere" data-key="srvrel">Cedi il server (togli il tuo account da proprietario)</button>';
  var app = auth.central ? '<a class="btn primary block f" href="' + esc(auth.central) + '" data-key="srvapp">Apri BunkerPlex</a>' : '';
  return authShell('<h1>' + esc(auth.pc || 'Server') + '</h1>' +
    '<p class="authsub">Server BunkerPlex' + (ver ? ' · versione <b class="num">' + esc(ver) + '</b>' : '') + '</p>' +
    '<p class="authnote">' + (owner ? 'È il tuo server.' : 'Questo server è di <b>' + esc(auth.owner || '?') + '</b>.') +
    ' Film, serie e impostazioni si aprono dall\'app BunkerPlex, da qualsiasi dispositivo.</p>' +
    banner + app +
    // Le app sulle TV di casa (Android TV e Samsung): le installa e aggiorna questo server
    (owner ? '<a class="btn block f" href="#/installa-tv" data-key="srvtv">Installa l\'app su TV e telefoni di casa</a>' : '') +
    // Automatico o manuale: lo sceglie il proprietario, qui in casa
    (owner && u && u.enabled && serverUpdatesHere(u) ? '<div class="srvauto">' + swRow('Aggiornamento automatico', !!u.auto,
      'data-act="updauto" data-arg="' + (u.auto ? '0' : '1') + '" data-key="updauto"',
      u.auto ? 'Si aggiorna da solo quando nessuno guarda un video' : 'Manuale: quando c\'è una versione nuova la installi da qui') + '</div>' : '') +
    '<div class="srvfoot">' + release +
    '<button class="authlink f" data-act="logout" data-key="srvout">Esci</button></div>');
}

// Dalla pagina del server (in casa, solo il proprietario): installare e aggiornare l'app
// sulle TV della rete di casa, Android TV (adb) e Samsung (sdb), come da «App per TV e telefono»
function serverOwnerHere() {
  return !!(auth && auth.user && !auth.user.guest);
}

async function serverTvPage() {
  return authShell('<a class="authlink f" href="#/home" data-key="srvtvback">‹ Indietro</a>' +
    '<h1>App sui dispositivi di casa</h1>' +
    '<p class="authsub">Da qui il server installa e aggiorna l\'app BunkerPlex sulle TV nella sua stessa rete; i telefoni Android la scaricano dal QR.</p>' +
    '<p class="authnote"><b>TV Samsung:</b> nella Modalità sviluppatore della TV (App → <b>1 2 3 4 5</b>) come <b>IP del PC host</b> ' +
      'scrivi quello di questo PC' + (location.hostname && location.hostname !== 'localhost' ? ' (<b class="num">' + esc(location.hostname) + '</b>)' : '') +
      ' e spegni e riaccendi la TV. Così poi l\'app si aggiorna anche dalla TV stessa (Impostazioni → App TV).</p>' +
    await samsungPanel() + await tvPanel() + await apkPanel('App Android per telefoni e tablet'), true);
}

// Cedere il server (solo il proprietario, dall'app con l'account): arriva un'email
// con il link di conferma; dopo la conferma il server esce dall'account e sul PC torna
// la schermata di adozione, per il prossimo padrone.
function releasePanel() {
  if (!CENTRAL || C.role !== 'owner' || !C.sid) return '';
  var sent = cache.relSent && cache.relSent.sid === C.sid ? cache.relSent : null;
  return '<div class="panel"><h2>Cedi il server</h2>' +
    '<p>Vuoi dare questo server a un\'altra persona, o cambiarne il titolare? Lo togli dal tuo account e chi è davanti al PC lo adotta con il suo. ' +
    'I video e le raccolte restano sul PC; i tuoi visti restano nel tuo account.</p>' +
    (sent ? '<p>' + dot(true) + ' Ti abbiamo scritto a <b>' + esc(sent.to) + '</b>: apri l\'email e tocca <b>Conferma e cedi il server</b>. Fino ad allora il server resta tuo.</p>'
      : '<p class="snote">Per sicurezza ti mandiamo un\'email: il server si cede solo dopo che confermi dal link.</p>' +
        '<div class="actions"><button class="btn danger f" data-act="srvrelease" data-key="srvrelease">Cedi il server…</button></div>') + '</div>';
}

// Backup del server (solo il proprietario): ogni giorno visti, raccolte, profili e
// impostazioni, mai i video. Una copia sul PC e una, cifrata, nell'account. Si
// ripristina solo dalle impostazioni aperte in casa.
async function backupPanel() {
  var d = await api('/backup').catch(function () { return null; });
  if (!d || d.detail) return '';
  var when = function (t) { return updateTime(t) || '—'; };
  var state = d.running ? dot(false) + ' Backup in corso…'
    : d.error ? dot(false) + ' ' + esc(d.error)
    : d.last ? dot(true) + ' Ultimo backup: <b>' + esc(when(d.last)) + '</b>' + (d.last_size ? ' (' + esc(fmtSize(d.last_size)) + ')' : '') + '.'
    : 'Il primo backup parte una decina di minuti dopo l\'avvio del server.';
  var cloud = d.cloud_error ? dot(false) + ' Copia nell\'account non riuscita: ' + esc(d.cloud_error) + '.'
    : d.cloud_last ? dot(true) + ' Copia cifrata nel tuo account: ' + esc(when(d.cloud_last)) + '.' : '';
  var restoreBtn = function (kind, arg, key) {
    return d.home ? '<button class="btn f" data-act="bkrestore" data-arg="' + kind + ':' + esc(arg) + '" data-key="' + key + '">Ripristina</button>' : '';
  };
  var row = function (title, sub, btn) {
    return '<div class="lib"><div class="head"><div class="name"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></div>' + btn + '</div></div>';
  };
  var local = (d.local || []).slice(0, 6).map(function (b, n) {
    var before = /prima-del-ripristino/.test(b.name);
    return row(when(b.t), (before ? 'Com\'era prima di un ripristino · ' : '') + fmtSize(b.size) + ' · sul PC', restoreBtn('l', b.name, 'bkl-' + n));
  }).join('');
  var inCloud = (d.cloud || []).slice(0, 6).map(function (b) {
    return row(when(b.t), (b.here ? 'Questo server' : 'Server «' + (b.server_name || b.sid) + '»') + ' · ' + fmtSize(b.size || 0) + ' · nell\'account',
      restoreBtn('c', b.id, 'bkc-' + b.id));
  }).join('');
  return '<div class="panel"><h2>Backup</h2>' +
    '<p>Ogni giorno il server salva da solo visti, punti di ripresa, profili, raccolte e impostazioni (i video no: restano sui dischi). ' +
    'Una copia resta sul PC, una va nel tuo account: se si rompe il disco o cambi computer, installi BunkerPlex, adotti il server e lo ripristini da qui.</p>' +
    '<p>' + state + (cloud ? '<br>' + cloud : '') + '</p>' +
    (d.restored ? '<p class="snote">Ultimo ripristino: ' + esc(when(d.restored)) + '.</p>' : '') +
    '<div class="actions"><button class="btn f" data-act="bknow" data-key="bknow">Fai un backup adesso</button></div>' +
    (local ? '<h3>Sul PC</h3>' + local : '') +
    (inCloud ? '<h3>Nel tuo account</h3>' + inCloud : d.cloud_list_error ? '<p class="snote">' + esc(d.cloud_list_error) + '</p>' : '') +
    (!d.home ? '<p class="snote">Per ripristinare un backup apri le impostazioni del server in casa: dal browser del PC del server ' +
      '(<b>http://localhost:32500</b>) o di un computer nella stessa rete.</p>' : '') + '</div>';
}

// Registro dei problemi di riproduzione (solo il proprietario): chi, con che dispositivo,
// cosa si e' provato e l'errore vero. Lo scrivono i player e il server (registro.py).
async function playlogPanel() {
  var d = await api('/playlog').catch(function () { return null; });
  if (!d || !d.rows) return '';
  var row = function (x) {
    var sub = [ago(x.t), x.user, x.device, x.screen ? 'schermo ' + x.screen : '', x.video,
      x.mode || (x.height ? x.height + 'p' : ''), x.at ? 'al minuto ' + Math.floor(x.at / 60) : '', x.seconds ? x.seconds + ' s di attesa' : ''];
    var why = [x.error, x.ffmpeg, x.code ? 'codice ' + x.code : '', x.next ? 'poi: ' + x.next : ''];
    return '<div class="lib"><div class="head"><div class="name"><b>' + esc(x.title) + '</b>' +
      '<small>' + esc(x.ev) + ' · ' + esc(sub.filter(Boolean).join(' · ')) + '</small>' +
      '<small>' + esc(why.filter(Boolean).join(' · ')) + '</small></div></div></div>';
  };
  return '<div class="panel"><h2>Problemi di riproduzione</h2>' +
    (d.rows.length ? '<p>I video che non sono partiti, si sono fermati o ci hanno messo troppo, con il dispositivo e l\'errore.</p>' + d.rows.slice(0, 20).map(row).join('')
      : '<p>' + dot(true) + ' Nessun problema registrato.</p>') + '</div>';
}

function updatesLabel() {
  return serverUpdatesHere() ? 'Aggiorna server' : 'Server e aggiornamenti';
}

function updatePanel(u, title) {
  if (!u || !u.enabled) return '';
  var state;
  if (u.access === false) state = dot(false) + ' Questo PC non ha ancora l\'accesso al repository privato degli aggiornamenti (<b>' + esc(u.repo) + '</b>).';
  else if (u.error) state = dot(false) + ' ' + esc(u.error);
  else if (u.phase === 'pc') state = dot(false) + ' Aggiornamento in corso sul PC: scarico le novità e riallineo Docker…';
  else if (u.phase === 'host') state = dot(false) + ' Aggiornamento scaricato: per completarlo rilancia <b>Installa BunkerPlex</b> sul computer.';
  else if (u.available) state = dot(false) + ' È disponibile un aggiornamento del server' + updateWhat(u) + '.';
  else if (u.checked_at) state = dot(true) + ' Il server è aggiornato.';
  else state = 'Il primo controllo parte un paio di minuti dopo l\'avvio.';
  var when = updateTime(u.checked_at);
  var hours = u.push ? 'appena esce una versione nuova'
    : u.check_hours === 24 ? 'una volta al giorno' : 'ogni ' + u.check_hours + ' ore';
  return '<div class="panel"><h2>' + esc(title || 'Aggiornamenti del server') + '</h2>' +
    '<p>' + state + (when ? ' Ultimo controllo: ' + esc(when) + '.' : '') + '</p>' +
    '<p>Il server controlla da solo ' + hours + (u.auto
      ? ' e installa le novità quando nessuno sta guardando un video.'
      : ': ti avvisa, e decidi tu quando installare.') +
      (u.agent
        ? ' Sul PC è acceso l\'aiutante degli aggiornamenti: si aggiorna tutto il server, Docker e pacchetti compresi' +
          (u.dev_copy ? ' (questa è la copia di sviluppo: il programma lo aggiorna git).' : '.')
        : (u.dev_copy ? ' Questa è la copia di sviluppo e l\'aiutante sul PC è spento: da qui arriva solo l\'app per la TV. Rilancia «Installa BunkerPlex» sul computer per riaccenderlo.'
                      : ' L\'aiutante sul PC è spento: le novità che toccano Docker si completano rilanciando «Installa BunkerPlex».')) + '</p>' +
    (u.can_update === false ? '<p>' + dot(false) + ' Solo il proprietario di questo server può aggiornarlo.</p>' : '') +
    (u.can_update !== false && !serverUpdatesHere(u)
      ? '<p class="snote">Da qui vedi solo lo stato. ' + (u.auto ? 'Il server si aggiorna da solo; ' : '') +
        'per controllare o installare a mano apri le impostazioni del server in casa: dal browser del PC del server ' +
        '(<b>http://localhost:32500</b>) o di un computer nella stessa rete, Impostazioni → Aggiorna server.</p>' : '') +
    (!serverUpdatesHere(u) ? '</div>' : '') +
    (!serverUpdatesHere(u) ? '' : (u.access === false && u.can_update !== false
      ? ('<p>Incolla qui un token di GitHub di sola lettura per quel repository (su GitHub: Settings → Developer settings → Fine-grained tokens, permesso Contents: Read-only). Resta salvato sul disco di BunkerPlex.</p>' +
              '<div class="inline" style="margin-bottom:.8rem"><input class="field f" id="ghtoken" data-key="ghtoken" data-enter="updtoken" autocomplete="off" placeholder="Token di GitHub">' +
              '<button class="btn f" data-act="updtoken" data-key="updtoken">Salva</button></div>')
      : '') +
    // Automatico (di base) o manuale: spento, arriva una notifica e si installa con «Aggiorna ora»
    (u.can_update !== false ? swRow('Aggiornamento automatico', !!u.auto,
      'data-act="updauto" data-arg="' + (u.auto ? '0' : '1') + '" data-key="updauto"',
      u.auto ? 'Installa da solo le versioni nuove, quando nessuno guarda un video: ti avviso quando esce e quando ha finito'
             : 'Manuale: ti avviso con una notifica e installi tu con «Aggiorna ora»') : '') +
    '<div class="actions">' +
      (u.available && !u.phase && u.can_update !== false ? '<button class="btn primary f" data-act="updinstall" data-key="updinstall">Aggiorna ora</button>' : '') +
      '<button class="btn f" data-act="updcheck" data-key="updcheck">Controlla adesso</button>' +
    '</div></div>');
}

// Segue l'installazione finche' il server non e' tornato su con la versione nuova
function watchServerUpdate() {
  serverUpdating = true;
  var down = false, tries = 0;
  openPicker('Aggiorno il server BunkerPlex sul PC… di solito basta un minuto, se c\'è da ricostruire Docker qualcuno in più. Il server si riaccende da solo.',
    [{ value: 'bg', label: 'Continua in sottofondo' }], '-', function () {});
  modalState.serverUpdate = true;
  var timer = setInterval(function () {
    tries++;
    ask('/update', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('spento');
      return r.json();
    }).then(function (u) {
      if (down) { clearInterval(timer); location.reload(); return; }   // e' ripartito: si ricarica l'interfaccia nuova
      if (u.phase === 'restarting') { down = true; return; }
      if (u.phase === 'installing' || u.phase === 'checking' || u.phase === 'pc') return;
      clearInterval(timer);
      serverUpdating = false;
      if (modalState && modalState.serverUpdate) closeModal(true);
      if (u.phase === 'host') {
        openPicker('Aggiornamento scaricato. Per completarlo rilancia «Installa BunkerPlex» sul computer.',
          [{ value: 'ok', label: 'Ho capito' }], 'ok', function () {});
      } else if (u.error) {
        openPicker('Aggiornamento non riuscito: ' + u.error, [{ value: 'ok', label: 'Chiudi' }], 'ok', function () {});
      } else {
        toast('Il server BunkerPlex è aggiornato');
        if (/^#\/settings/.test(location.hash)) render();
        if (serverPageOnly()) { cache.srvHome = null; render(); }
      }
    }).catch(function () {
      down = true;
      // Una ricostruzione di Docker da zero puo' tenere spento il server per diversi minuti
      if (tries > 600) { clearInterval(timer); serverUpdating = false; }
    });
  }, 2000);
}

function startServerUpdate() {
  post('/update/install').then(watchServerUpdate, function (e) { toast(e.message); });
}

// Solo per seguire un aggiornamento gia' partito (da un altro dispositivo, o il server si e'
// appena riacceso a meta' lavoro). Quelli disponibili si vedono nella campanella.
function checkServerUpdate() {
  if (serverUpdating || guestHere()) return;
  api('/update').then(function (u) {
    // Aggiornamento gia' in corso (partito da un altro dispositivo, o il server si
    // e' appena riacceso a meta' lavoro): si segue fino alla fine
    if (!serverUpdatesHere(u) || u.can_update === false) return;     // da fuori casa no
    if (u.phase === 'pc' && !player && modal.hidden && !/^#\/play/.test(location.hash)) { watchServerUpdate(); return; }
    // Un aggiornamento disponibile non apre finestre: sta nella campanella
  }).catch(function () {});
}

function closeModal(silent) {
  if (modal.hidden) return false;
  var back = modalState && modalState.returnFocus, after = modalState && modalState.onClose;
  modal.hidden = true;
  modal.innerHTML = '';
  modal.classList.remove('corner', 'friendsnow');
  modalState = null;
  if (!silent && back && document.body.contains(back)) back.focus();
  if (after && !silent) after();
  return true;
}
