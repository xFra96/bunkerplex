// ---------------------------------------------------------------- Aggiornamento dell'app per la TV
// L'APK nuovo sta sul PC: l'app sulla TV confronta la propria versione con
// quella del server e, se e' piu' vecchia, propone di aggiornarsi da sola.

var updateLater = 0;                 // versione per cui si e' risposto "Più tardi" (fino al prossimo avvio)
try { updateLater = +sessionStorage.getItem('fpUpdateLater') || 0; } catch (e) { /* niente */ }

function tvCall(name) {
  try { return typeof tvApp[name] === 'function' ? tvApp[name]() : null; }
  catch (e) { return null; }
}

function startUpdate() {
  openPicker('Scarico l\'aggiornamento dell\'' + appLabel(true) + '… 0%', [{ value: 'bg', label: 'Continua in sottofondo' }], '-', function () {});
  modalState.update = true;
  tvApp.update();
}

function checkUpdate(manual) {
  if (!APP) return;
  if (selfUpdating()) {
    // L'app chiede a GitHub (subito se a mano, se no al massimo ogni 6 ore), poi risponde in fpLatest
    window.fpLatest = function (error) {
      window.fpLatest = null;
      if (error && manual) { toast('Non riesco a controllare gli aggiornamenti: ' + error); return; }
      api('/info').then(function (i) { offerUpdate(i, manual); }).catch(function () { offerUpdate({}, manual); });
    };
    tvApp.checkLatest(!!manual);
    return;
  }
  api('/info').then(function (i) { offerUpdate(i, manual); }).catch(function (e) { if (manual) toast(e.message); });
}

function offerUpdate(i, manual) {
    var latest = appLatest(i);
    if (!latest.code) {
      if (manual) toast(selfUpdating() ? 'Non trovo ancora una versione pubblicata dell\'app' : 'Sul PC non c\'è un APK: avvia strumenti/sviluppo/«Compila APK.bat»');
      return;
    }
    var mine = +tvCall('getVersion') || 0;
    var canUpdate = !OLD_TV_APP && typeof tvApp.update === 'function';
    if (canUpdate && latest.code <= mine) { if (manual) toast('L\'' + appLabel(true) + ' è già aggiornata'); return; }
    if (!manual) {
      if (updateLater === latest.code) return;
      // Non si sovrappone a un film o a un'altra finestra: riprova tra poco
      if (player || !modal.hidden || /^#\/play/.test(location.hash)) { setTimeout(checkUpdate, 20000); return; }
    }
    var name = latest.name ? ' (versione ' + latest.name + ')' : '';
    if (!canUpdate) {
      // App installata prima che esistesse l'aggiornamento automatico: l'ultima volta a mano.
      var told = '';
      try { told = localStorage.getItem('fpOldApp') || ''; } catch (e) {}
      if (!manual && told === String(latest.code)) return;
      try { localStorage.setItem('fpOldApp', String(latest.code)); } catch (e) {}
      openPicker(OLD_TV_APP
        ? 'È arrivata la nuova app BunkerPlex per la TV' + name + ' e sostituisce questa, che non riceverà più aggiornamenti. ' +
          'Installala con l\'app «Downloader», aprendo http://' + location.host + '/BunkerPlex.apk, poi disinstalla questa dalle impostazioni della TV.'
        : 'C\'è una versione più nuova dell\'app BunkerPlex' + name + '. Quella installata su questa TV non sa ancora aggiornarsi da sola: ' +
          'installa la nuova un\'ultima volta con l\'app «Downloader», aprendo http://' + location.host + '/BunkerPlex.apk. Dalla prossima farà tutto da sé.',
        [{ value: 'ok', label: 'Ho capito' }], 'ok', function () {});
      return;
    }
    // Senza un server aperto (impostazioni dell'app dall'accesso) non si sa quale API abbia
    var needs = i.api && (latest.min_api || 1) > i.api ? ' Richiede anche di aggiornare il server.' : '';
    openPicker('È disponibile un aggiornamento dell\'' + appLabel(true) + ' BunkerPlex' + name + ', l\'app installata su ' + (TV ? 'questa TV' : 'questo dispositivo') + '.' + needs + ' Vuoi installarlo adesso?',
      [{ value: 'yes', label: 'Aggiorna ora' }, { value: 'no', label: 'Più tardi' }], 'yes', function (answer) {
        if (answer === 'yes') startUpdate();
        else {
          updateLater = latest.code;
          try { sessionStorage.setItem('fpUpdateLater', String(latest.code)); } catch (e) { /* niente */ }
          toast('Puoi aggiornare l\'' + appLabel(true) + ' quando vuoi da Impostazioni → ' + appLabel());
        }
      });
}

// Notifica «Aggiornamento disponibile» toccata con l'app gia' aperta: si propone subito
window.fpOfferUpdate = function () { checkUpdate(true); };

// L'app Android racconta qui come procede l'aggiornamento
window.fpUpdate = function (state, value) {
  var mine = modalState && modalState.update;
  if (state === 'progress') {
    if (mine) modal.querySelector('h3').textContent = 'Scarico l\'aggiornamento dell\'' + appLabel(true) + '… ' + value + '%';
    return;
  }
  if (mine) closeModal(true);
  var managed = tvCall('installsBySession') === true;   // app che segue da sola permesso e installazione
  if (managed && state === 'install') { toast('Conferma «Installa» o «Aggiorna» nella finestra della TV'); return; }
  if (state === 'cancel') { toast('Aggiornamento annullato: puoi rifarlo da Impostazioni'); return; }
  if (state === 'permission') {
    toast('Consenti a BunkerPlex di installare app, poi torna indietro: l\'aggiornamento riparte da solo');
    return;
  }
  if (!modal.hidden || player) {   // c'e' altro sullo schermo: basta un avviso
    toast(state === 'install' ? 'Aggiornamento pronto: conferma l\'installazione' : 'Aggiornamento non riuscito');
    return;
  }
  if (state === 'denied') {
    openPicker('Per aggiornarsi da sola, BunkerPlex ha bisogno del permesso «Installa app sconosciute» della TV. ' +
      'Premi «Riprova» e attivalo nella schermata che si apre.',
      [{ value: 'retry', label: 'Riprova' }, { value: 'no', label: 'Chiudi' }], 'retry', function (answer) {
        if (answer === 'retry') startUpdate();
      });
    return;
  }
  if (state === 'install') {
    openPicker('Aggiornamento scaricato: conferma «Installa» o «Aggiorna» nella finestra della TV. ' +
      'Se la TV chiede il permesso di installare app sconosciute, consentilo per BunkerPlex e poi premi «Riprova».',
      [{ value: 'ok', label: 'Chiudi' }, { value: 'retry', label: 'Riprova' }], 'ok', function (answer) {
        if (answer === 'retry') startUpdate();
      });
  } else {
    openPicker('Aggiornamento non riuscito: ' + value + '. ' +
      (selfUpdating() ? 'Controlla la connessione a Internet e riprova.' : 'Controlla che il PC sia acceso e riprova.'),
      [{ value: 'retry', label: 'Riprova' }, { value: 'no', label: 'Chiudi' }], 'retry', function (answer) {
        if (answer === 'retry') startUpdate();
      });
  }
};

// ---------------------------------------------------------------- Aggiornamento di BunkerPlex (da GitHub)
// Il server sul PC controlla da solo ogni 12 ore. Da qui (PC o TV) si vede
// l'avviso, si controlla a mano e si lancia l'installazione: il server scarica
// i file nuovi e si riavvia. Le app si aggiornano per conto loro (release su GitHub).

var serverUpdating = false;

function updateWhat(u) {
  if (u.docker && !u.code) return ' (il server sul PC va riallineato)';
  return '';
}

function updateTime(seconds) {
  if (!seconds) return '';
  try {
    return new Date(seconds * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}

// Le novita' delle ultime 5 release del server, la piu' nuova prima
function changelogPanel(u) {
  var list = (u && u.changelog) || [];
  if (!list.length) return '';
  var rows = list.map(function (r) {
    var here = u.release && r.version === u.release;
    var d = '';
    try { d = r.date ? new Date(r.date + 'T12:00:00').toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' }) : ''; } catch (e) { d = r.date || ''; }
    return '<div class="folder"><div class="where"><b>Versione <span class="num">' + esc(r.version) + '</span>' +
      (here ? ' · installata' : '') + '</b><small>' + esc(d) + '</small>' +
      (r.changes && r.changes.length ? '<ul style="margin:.4rem 0 0 1.1rem;padding:0">' + r.changes.map(function (c) {
        return '<li>' + esc(c) + '</li>';
      }).join('') + '</ul>' : '') + '</div></div>';
  }).join('');
  return '<div class="panel"><h2>Novità delle ultime versioni</h2><div class="lib">' + rows + '</div></div>';
}

// Il server si aggiorna solo dalle sue impostazioni aperte in casa: dal browser del PC
// del server o di un dispositivo nella stessa rete. Mai dalle app (Android, TV, Samsung),
// dalla PWA dell'account o da fuori casa: li' si vede solo lo stato, e per il resto
// il server si aggiorna da solo (aggiornamento automatico).
// Collegati in locale (questo PC o rete di casa) il proprietario gestisce tutto, anche
// gli aggiornamenti, da qualsiasi app (browser, PWA, Android, iPhone, TV). Fuori casa
// (indirizzo pubblico) no: il server lo controlla comunque da se' (home_client).
function serverUpdatesHere(u) {
  var k = hereReach();
  return (k === 'pc' || k === 'lan') && !(u && u.local === false);
}
