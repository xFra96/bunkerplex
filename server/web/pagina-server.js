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

// Il registro della riproduzione (solo il proprietario): quanto ci mettono i video a partire, e i
// problemi con chi guardava, che dispositivo, cosa si e' provato e l'errore vero. Lo scrivono i
// player e il server (registro.py).
async function playlogPanel() {
  var d = await api('/playlog').catch(function () { return null; });
  if (!d || !d.rows) return '';
  var start = function (x) {
    return '<div class="lib"><div class="head"><div class="name"><b>' + esc(x.device) + ' · ' + (x.net ? 'da Internet' : 'in casa') + '</b>' +
      '<small>' + fmtDec(x.seconds) + ' s' + (x.count > 1 ? ' di solito, ' + fmtDec(x.worst) + ' s la volta peggiore · ' + x.count + ' avvii' : ' · un avvio') +
      '</small></div></div></div>';
  };
  var row = function (x) {
    var sub = [ago(x.t), x.user, x.device, x.screen ? 'schermo ' + x.screen : '', x.video,
      x.mode || (x.height ? x.height + 'p' : ''), x.at ? 'al minuto ' + Math.floor(x.at / 60) : '', x.seconds ? x.seconds + ' s di attesa' : ''];
    var why = [x.error, x.ffmpeg, x.code ? 'codice ' + x.code : '', x.next ? 'poi: ' + x.next : ''];
    return '<div class="lib"><div class="head"><div class="name"><b>' + esc(x.title) + '</b>' +
      '<small>' + esc(x.ev) + ' · ' + esc(sub.filter(Boolean).join(' · ')) + '</small>' +
      '<small>' + esc(why.filter(Boolean).join(' · ')) + '</small></div></div></div>';
  };
  return (d.starts && d.starts.length ? '<div class="panel"><h2>Avvio dei video</h2>' +
      '<p>Quanto passa dal tocco su Play alla prima immagine, negli ultimi 30 giorni.</p>' + d.starts.map(start).join('') + '</div>' : '') +
    '<div class="panel"><h2>Problemi di riproduzione</h2>' +
    (d.rows.length ? '<p>I video che non sono partiti, si sono fermati o ci hanno messo troppo, con il dispositivo e l\'errore.</p>' + d.rows.slice(0, 20).map(row).join('')
      : '<p>' + dot(true) + ' Nessun problema registrato.</p>') + '</div>';
}

Object.assign(actions, {
  bknow: function () {
    toast('Backup in corso…');
    post('/backup/now').then(function () { toast('Backup fatto'); render(); }, function (e) { toast(e.message); });
  },
  bkrestore: function (arg) {
    var kind = arg.slice(0, 1), val = arg.slice(2);
    openPicker('Ripristinare questo backup? Visti, raccolte, profili e impostazioni tornano come erano allora; ' +
      'com\'è adesso resta salvato in un backup a parte. Il server si riaccende e poi rientri.',
      [{ value: 'go', label: 'Ripristina' }, { value: 'no', label: 'Annulla' }], 'no', function (v) {
        if (v !== 'go') return;
        toast('Ripristino… il server si riaccende');
        post('/backup/restore', kind === 'l' ? { local: val } : { cloud: Number(val) }).then(function () {
          setTimeout(function () { location.reload(); }, 15000);
        }, function (e) { toast(e.message); });
      });
  }
});
