// ---- La TV entra dal telefono
// La TV mostra un QR (#/tv/<codice>) e il codice da scrivere a mano (#/tv). Il codice
// resta da parte mentre qui si entra con l'account (password, Google, link...), poi
// si conferma: la TV riceve il gettone dal servizio (vedi /tv/start nel Worker).
function cTvPending() {
  try { return sessionStorage.getItem('bpTvCode'); } catch (e) { return cache.cTvCode === undefined ? null : cache.cTvCode; }
}

function cTvSet(code) {
  // La TV lo dice subito: «Codice aperto sul telefono» (dal QR o scritto a mano)
  if (code && code !== cache.cTvCode) fetch('/tv/' + code + '/seen', { method: 'POST' }).catch(function () { /* niente */ });
  cache.cTvCode = code;
  try {
    if (code === null) sessionStorage.removeItem('bpTvCode'); else sessionStorage.setItem('bpTvCode', code);
  } catch (e) { /* resta in cache */ }
}

function cTvClean(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

async function cTvPage(code) {
  var who = C.user ? C.user.username : '';
  var cancel = '<button class="authlink f" data-act="ctvclose" data-key="ctvclose">Annulla</button>';
  if (cache.cTvDone) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Fatto</h1>' +
      '<p class="authsub"><b>' + esc(cache.cTvDone) + '</b> sta entrando come <b>' + esc(who) + '</b>. Lì scegli il server e chi guarda.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="ctvclose" data-key="ctvclose">Apri BunkerPlex qui</button>');
  }
  var err = '';
  if (code) {
    try {
      var r = await cloud('GET', '/tv/' + code);
      if (r.done) { cache.cTvDone = r.device; return cTvPage(code); }
      return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Collega la TV</h1>' +
        '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 4) + '-' + code.slice(4)) + '</b> · ' + esc(r.device) + '</p>' +
        '<p class="authsub">La TV entra con il tuo account, <b>' + esc(who) + '</b>. Se il codice non è quello che vedi sulla TV, annulla.</p>' +
        '<button class="btn primary block f" data-autofocus data-act="ctvok" data-arg="' + esc(code) + '" data-key="ctvok">Collega come ' + esc(who) + '</button>' +
        '<button class="authlink f" data-act="logout" data-key="ctvother">Usa un altro account</button>' + cancel);
    } catch (e) { err = e.message; }
  }
  return authShell('<h1>Collega una TV</h1><p class="authsub">Scrivi il codice che vedi sulla TV</p>' +
    '<input class="field f num" id="ctvcode" data-key="ctvcode" data-autofocus maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="ctvgo" placeholder="XXXX-XXXX">' +
    '<button class="btn primary block f" data-act="ctvgo" data-key="ctvgo">Continua</button>' +
    (err ? '<p class="authnote">' + esc(err) + '</p>' : '') +
    // Le TV senza l'app (Samsung, LG...): BunkerPlex si apre nel loro browser, da qui
    '<p class="authsub">TV Samsung, LG o altre? Niente da installare: sulla TV apri il browser (<b>Internet</b> sulle Samsung), ' +
      'vai su <b class="num">' + esc(location.host) + '</b> e aggiungilo ai preferiti. Il codice compare lì.</p>' + cancel);
}

// ---- Aggiungere un server tuo: si scarica BunkerPlex sul PC, lo si installa e alla fine
// il PC mostra un QR e un codice (vedi claimLoginPage sul server). Lo si conferma qui:
// dal QR (#/collega/<codice>/<segno del browser del PC>, e il PC entra da solo) o
// scrivendo il codice. Il codice resta in sospeso durante l'accesso, come quello della TV.
// Il server da aprire subito (arrivati dal suo indirizzo pubblico), finche' non si entra
function cOpenPending() {
  try { return sessionStorage.getItem('bpOpen'); } catch (e) { return cache.cOpenSid === undefined ? null : cache.cOpenSid; }
}

function cOpenSet(v) {
  cache.cOpenSid = v;
  try {
    if (v === null) sessionStorage.removeItem('bpOpen'); else sessionStorage.setItem('bpOpen', v);
  } catch (e) { /* resta in cache */ }
}

function cClaimPending() {
  try { return sessionStorage.getItem('bpClaim'); } catch (e) { return cache.cClaimCode === undefined ? null : cache.cClaimCode; }
}

function cClaimSet(v) {
  cache.cClaimCode = v;
  try {
    if (v === null) sessionStorage.removeItem('bpClaim'); else sessionStorage.setItem('bpClaim', v);
  } catch (e) { /* resta in cache */ }
}

// Una TV o un server in sospeso hanno la loro pagina (#/tv, #/collega): dopo l'accesso ci si
// torna da soli, chi invece ne esce con Indietro la lascia
function cPendingAt(page, leave) {
  if (location.hash !== page) {
    if (cache.cPending === page) { cache.cPending = ''; leave(); return false; }
    location.replace(page);
  }
  cache.cPending = page;
  return true;
}

function cTvLeave() { cTvSet(null); cache.cTvDone = null; }
function cClaimLeave() { cClaimSet(null); cache.cClaim = null; C.list = null; }

async function cAddServerPage() {
  var phone = !UA.computer && !TV;
  var site = location.host;
  var dl = phone
    ? '<p class="authsub">Fallo dal <b>PC dove tieni i video</b> (Windows o Mac): lì apri <b class="num">' + esc(site) + '/scarica</b>.</p>' +
      (navigator.share ? '<button class="btn block f" data-act="caddshare" data-key="caddshare">Manda il link al PC</button>' : '')
    : '<a class="btn primary block f" href="/scarica" download data-key="caddget">Scarica BunkerPlex</a>';
  return authShell('<a class="authlink f" href="#/home" data-key="caddback">‹ Indietro</a>' +
    '<h1>Aggiungi il tuo server</h1>' +
    '<p class="authsub">Un server serve a condividere i tuoi film e serie con gli altri utenti o ad averli tutti tuoi. Per guardare quelli degli altri non serve.</p>' +
    '<ol class="steps">' +
      '<li><b>Scarica BunkerPlex</b> sul PC e scompattalo.</li>' +
      '<li>Apri la cartella <b>Windows</b> (o <b>macOS</b>) e fai doppio clic su <b>Installa BunkerPlex</b>. Fa tutto da solo, anche Docker: se serve riavvia il PC e riparte da sé.</li>' +
      '<li>Alla fine sul PC compare un <b>QR</b>: inquadralo con il telefono e premi <b>Aggiungi ai miei server</b>. Oppure scrivi qui sotto il codice.</li>' +
    '</ol>' + dl +
    '<label class="flabel" for="cclcode" style="margin-top:1.4rem">Codice che vedi sul PC</label>' +
    '<input class="field f num" id="cclcode" data-key="cclcode" maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="cclgo" placeholder="XXXX-XXXX">' +
    '<button class="btn block f" data-act="cclgo" data-key="cclgo">Collega</button>', true);
}

async function cClaimPage(pending) {
  var parts = String(pending).split('/'), code = parts[0], pc = parts[1] || '';
  var cancel = '<button class="authlink f" data-act="cclclose" data-key="cclclose">Annulla</button>';
  var st = cache.cClaim;
  if (st && st.done) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Fatto</h1>' +
      '<p class="authsub"><b>' + esc(st.done) + '</b> è tra i tuoi server.' + (pc ? ' Sul PC la pagina entra da sola: lì scegli le cartelle dei video.' : ' Sul PC entra con il tuo account per scegliere le cartelle dei video.') + '</p>' +
      '<button class="btn primary block f" data-autofocus data-act="cclclose" data-key="cclclose">Continua</button>');
  }
  if (!st || st.code !== code) {
    try {
      var r = await cloud('GET', '/claim/' + code);
      var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
      st = cache.cClaim = { code: code, r: r, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    } catch (e) {
      return authShell('<h1>Aggiungi il tuo server</h1><p class="authnote">' + esc(e.message) + '</p>' + cancel);
    }
  }
  var who = C.user ? C.user.username : '';
  if (st.r.mine) {
    return authShell('<div class="authico">' + SRV_ICON + '</div><h1>È già tuo</h1><p class="authsub">Questo server è già tra i tuoi.</p>' +
      '<button class="btn primary block f" data-autofocus data-act="cclclose" data-key="cclclose">Continua</button>');
  }
  if (st.r.taken) {
    return authShell('<h1>Server di un altro account</h1><p class="authsub">Questo server è già collegato a un altro account BunkerPlex.</p>' + cancel);
  }
  return authShell('<div class="authico">' + SRV_ICON + '</div><h1>Aggiungi ai tuoi server</h1>' +
    '<p class="authsub">Codice <b class="num">' + esc(code.slice(0, 4) + '-' + code.slice(4)) + '</b> · il server diventa di <b>' + esc(who) + '</b>. Se il codice non è quello che vedi sul PC, annulla.</p>' +
    '<label class="flabel" for="cclname">Nome del server (lo vedono anche gli altri utenti)</label>' +
    '<input class="field f" id="cclname" data-key="cclname" maxlength="40" autocomplete="off" data-enter="cclok" value="' + esc(st.name) + '">' +
    sameMachineHtml(st.r.same_machine || [], st.replace, 'cclpick') +
    '<button class="btn primary block f" data-autofocus data-act="cclok" data-key="cclok">' + (st.replace ? 'Sostituisci e aggiungi' : 'Aggiungi ai miei server') + '</button>' +
    '<button class="authlink f" data-act="logout" data-key="cclother">Usa un altro account</button>' + cancel);
}

// Il browser di una smart TV (Samsung, LG...) nella PWA centrale: come l'app TV, la TV
// chiede un codice al servizio (/tv/start) e lo si conferma dal telefono (#/tv/<codice>);
// intanto la TV domanda se e' fatto (/tv/poll) e riceve il gettone dell'account.
function smartTvName() {
  return TV ? 'TV Android' : UA.tvBrand;
}

// La riga di stato della TV: in attesa, codice aperto sul telefono ('ok'), rete assente ('net')
function cTvStatus(kind) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  el.className = 'gstatus' + (kind === 'ok' ? ' ok' : kind === 'net' ? ' warn' : '');
  el.lastChild.textContent = kind === 'ok' ? 'Codice aperto sul telefono: entra lì e la TV entra da sola'
    : kind === 'net' ? 'Rete assente: riprovo…' : 'In attesa del telefono…';
}

async function cTvLoginPage() {
  var t = cache.cTvLogin;
  if (!t || Date.now() - t.at > (t.ttl - 60) * 1000) {
    t = await cloud('POST', '/tv/start', { device: smartTvName() });
    t.at = Date.now();
    cache.cTvLogin = t;
  }
  clearInterval(cache.cTvTimer);
  cache.cTvTimer = setInterval(function () {
    if (C.token || cache.cTvLogin !== t) { clearInterval(cache.cTvTimer); return; }
    // Scaduto: un codice nuovo prima che la TV ne mostri uno che non vale piu'
    if (Date.now() - t.at > (t.ttl - 60) * 1000) { clearInterval(cache.cTvTimer); cache.cTvLogin = null; render(); return; }
    cloud('POST', '/tv/poll', { poll: t.poll }).then(function (r) {
      if (cache.cTvLogin !== t) return;
      if (!r.done) { cTvStatus(r.seen ? 'ok' : ''); return; }
      clearInterval(cache.cTvTimer);
      cache.cTvLogin = null;
      cEntered(r);
      toast('Entrato come ' + r.user.username);
      location.replace('#/home');
      render();
    }, function (e) {
      if (cache.cTvLogin !== t) return;
      if (!e.status) { cTvStatus('net'); return; }           // rete: il codice resta buono, si riprova
      clearInterval(cache.cTvTimer); cache.cTvLogin = null; render();   // scaduto: codice nuovo
    });
  }, 2500);
  var site = t.short.replace(/^https?:\/\//, '');
  if (!t.svg) { try { t.svg = qrSvgRows(qrRows(t.url)); } catch (e) { t.svg = ''; } }
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questa TV</h1><p class="authsub">Accedi una volta dal telefono: la TV entra da sola e la prossima volta si apre già pronta.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa del telefono…</span></div>' +
    '<div class="tvcols">' +
      (t.svg ? '<div class="tvcol"><div class="qrtile big" role="img" aria-label="Codice QR per collegare la TV">' + t.svg + '</div>' +
        '<b>Inquadra il QR</b><small>con la fotocamera del telefono: si apre BunkerPlex, entri e la TV è collegata</small></div>' +
        '<div class="tvor"><span>oppure</span></div>' : '') +
      '<div class="tvcol"><small class="tvstep">Sul telefono apri <span class="num">' + esc(site) + '</span><br>' +
        '(o nell\'app BunkerPlex: <b>Impostazioni → Collega una TV</b>) e scrivi</small>' +
      '<div class="tvcode num">' + esc(t.code.slice(0, 4)) + '<i></i>' + esc(t.code.slice(4)) + '</div>' +
      '<small>Il codice cambia da solo ogni 10 minuti</small></div></div>' +
    // Sulla TV si entra solo dal telefono: niente email, password o Google col telecomando
    (APP ? '<div class="tvmore"><a class="btn f" href="#/app" data-key="capp">Impostazioni dell\'app</a></div>' : '') +
    (C.error ? '<p class="authnote">' + esc(C.error) + '</p>' : '') +
    '</div></div>';
}

// Prima di ogni pagina, nella PWA centrale: account, poi server, poi come sempre
async function cGate() {
  if (APP && !cGate.probed) {
    cGate.probed = true;
    fetch('/', { headers: { Accept: 'application/json' }, cache: 'no-store' }).catch(function () { if (!cKept()) cOffline(); });
  }
  // Il QR (o il codice) di un server appena installato: si conferma dopo l'accesso
  var clm = /^#\/collega\/([A-Za-z0-9-]{8,9})(?:\/([0-9a-f]{32}))?$/.exec(location.hash);
  if (clm) {
    cClaimSet(cTvClean(clm[1]) + (clm[2] ? '/' + clm[2] : ''));
    cache.cClaim = null;
    location.replace('#/collega');
  }
  // Dall'indirizzo pubblico di un server (*.ts.net): si arriva qui con quel server gia' scelto
  var opm = /^#\/apri\/([0-9a-f]{8})$/.exec(location.hash);
  if (opm) {
    cOpenSet(opm[1]);
    location.replace('#/home');
  }
  var tvm = /^#\/tv(?:\/([A-Za-z0-9-]{1,12}))?$/.exec(location.hash);
  if (tvm && (tvm[1] || cTvPending() === null)) {
    cTvSet(cTvClean(tvm[1]));
    cache.cTvDone = null;
    location.replace('#/tv');
  }
  await cMailLink();
  if (APP && location.hash === '#/app') { lockScreen(true); return cAppPage(); }
  if (!C.token) {
    cache.cPending = '';
    lockScreen(true);
    if (cgLoad()) return cGooglePage(cache.cg);
    if (cache.c2fa) return c2faPage();
    if (location.hash.indexOf('#/reset') === 0) return cResetPage();
    return TVLOGIN ? cTvLoginPage() : cLoginPage();
  }
  if (C.user && C.user.must_change) { lockScreen(true); return C.user.google && C.user.needs_name ? cNamePage() : cPasswordPage(); }
  if (cgLoad() && cache.cg.link) { lockScreen(true); return cGooglePage(cache.cg); }
  var tv = cTvPending();
  if (tv !== null && cPendingAt('#/tv', cTvLeave)) { lockScreen(true); return cTvPage(tv); }
  var cl = cClaimPending();
  if (cl !== null && cPendingAt('#/collega', cClaimLeave)) { lockScreen(true); return cClaimPage(cl); }
  if (location.hash === '#/nuovo-server' && !TVLOGIN) { lockScreen(true); return cAddServerPage(); }
  if (location.hash === '#/sicurezza' && !TVLOGIN) { lockScreen(true); return secPage(); }
  if (location.hash === '#/password' && !TVLOGIN && !C.user.no_password) { lockScreen(true); return cPasswordPage(); }
  // «Chi guarda?» subito dopo l'accesso, con i profili dell'account (come Netflix), poi il server
  // (l'elenco dei server serve subito dopo: parte insieme, e intanto si cerca quello di sempre)
  if (!C.base && !C.list) cloud('GET', '/servers').then(function (r) { cPrepare(r.servers || []); }, function () {});
  if (!prefsAt) prefsSync(true);
  await cProfiles(false);
  if (C.profiles) {
    if (location.hash === '#/profili' || location.hash === '#/chi') {
      lockScreen(true);
      return location.hash === '#/profili' ? profilesManagePage() : whoPage();
    }
    if (cNeedWho()) { lockScreen(true); return whoPage(); }
  }
  if (location.hash === '#/server') {
    cDrop();
    C.sid = '';
    cSave();
    location.replace('#/home');
  }
  var want = cOpenPending();
  if (want !== null) {
    cOpenSet(null);
    if (want !== C.sid || !C.base) { cDrop(); C.sid = want; C.owner = ''; cSave(); }
  }
  if (!C.base) await cResume();
  // Gli amici e i loro profili si vedono anche senza un server aperto (o senza server)
  // (e le Richieste, che arrivano spesso da un avviso)
  var um = /^#\/(?:utenti|richieste|utente\/(\d+)(?:\?ev=([^&]*))?)$/.exec(location.hash);
  if (!C.base && um) {
    lockScreen(true);
    var reqs = location.hash === '#/richieste';
    var sp = um[1] ? await profilePage(um[1], um[2]) : reqs ? await reqPage() : await socialPage();
    if (typeof sp === 'string') sp = { html: sp };
    return { html: '<div class="sobar"><a class="btn f" href="#/home" data-key="so-back">‹ Cosa guardi oggi?</a>' +
      (um[1] || reqs ? '<a class="btn f" href="#/utenti" data-key="so-all">Utenti</a>' : '') + '</div>' + sp.html, mount: sp.mount };
  }
  if (!C.base) { castOff(); lockScreen(true); return cServersPage(); }
  return null;
}

// Personalizza un tuo server: un'icona tra poche, o un'immagine (dal telefono o dal PC)
function cLookSheet(sid) {
  var s = (C.list || []).filter(function (x) { return x.sid === sid && x.role === 'owner'; })[0];
  if (!s) return;
  var look = s.look || {};
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet srvlook"><h3>' + esc(s.name || 'PC') + '</h3>' +
    '<p class="secretnote">Come lo vedete tu e gli altri utenti quando scegliete il server.</p>' +
    '<div class="lookicons">' +
      '<button class="lookico f' + (!look.icon && !look.image ? ' on' : '') + '" data-act="clookset" data-arg="' + sid + ':" data-key="lk-none"><b>' +
        esc((String(s.name || '?').trim()[0] || '?').toUpperCase()) + '</b></button>' +
      Object.keys(SRV_LOOK_ICONS).map(function (k) {
        return '<button class="lookico f' + (look.icon === k && !look.image ? ' on' : '') + '" data-act="clookset" data-arg="' + sid + ':' + k + '" data-key="lk-' + k + '">' + srvLookIcon(k) + '</button>';
      }).join('') + '</div>' +
    '<div class="actions">' + (TVLOOK ? '' : '<button class="btn primary f" data-act="clookimg" data-arg="' + sid + '" data-key="lk-img">' + (look.image ? 'Cambia immagine' : 'Usa un\'immagine') + '</button>') +
      (look.image ? '<button class="btn f" data-act="clookset" data-arg="' + sid + ':' + (look.icon || '') + ':noimg" data-key="lk-noimg">Togli l\'immagine</button>' : '') +
      '<button class="btn f" data-act="closemodal" data-key="lk-done">Fatto</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.lookico.on') || modal.querySelector('.f');
  if (first) first.focus();
}

async function cLookSave(sid, patch) {
  var r = await cloud('PUT', '/servers/' + sid + '/look', patch);
  (C.list || []).forEach(function (x) { if (x.sid === sid) x.look = r.look; });
  lastHtml = '';
  closeModal(true);
  await render();
  cLookSheet(sid);
}

// L'immagine scelta: si sceglie la parte da vedere (cCropImage), poi 480x270 in JPEG: pochi KB
function cPickImage(size) {
  return new Promise(function (ok, ko) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = function () {
      var file = input.files && input.files[0];
      if (!file) { ko(new Error('Nessuna immagine')); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        cCropImage(img, size).then(function (data) { URL.revokeObjectURL(url); ok(data); },
          function (e) { URL.revokeObjectURL(url); ko(e); });
      };
      img.onerror = function () { URL.revokeObjectURL(url); ko(new Error('Questo file non è un\'immagine')); };
      img.src = url;
    };
    input.click();
  });
}

// Ritaglio: la cornice e' 16:9 come le schede dei server. L'immagine si sposta col dito
// o col mouse e si ingrandisce col pizzico, la rotella o il cursore (da tastiera: frecce,
// + e -). Lo stato e' il punto dell'immagine al centro della cornice (cx, cy, da 0 a 1)
// e l'ingrandimento z: 1 = l'immagine copre appena la cornice.
// size: {w, h, round} (la foto del profilo: quadrata, vista tonda); di base 480x270
function cCropImage(img, size) {
  return new Promise(function (ok, ko) {
    var OUT_W = size ? size.w : 480, OUT_H = size ? size.h : 270, ZMAX = 4;
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    var cx = 0.5, cy = 0.5, z = 1, done = false, dragAt = 0;
    var back = modalState && modalState.returnFocus;
    modalState = { options: [], onPick: function () {}, returnFocus: back || document.activeElement };
    modal.innerHTML = '<div class="sheet cropsheet"><h3>Scegli la parte da vedere</h3>' +
      '<p class="secretnote">Trascina per spostare l\'immagine; per ingrandire pizzica, usa la rotella o il cursore.</p>' +
      '<div class="cropbox f' + (size && size.round ? ' round' : '') + '" tabindex="0" data-key="crop-box" aria-label="Immagine: frecce per spostare, + e - per ingrandire"></div>' +
      '<input class="cropzoom f" type="range" min="1" max="' + ZMAX + '" step="0.05" value="1" data-key="crop-zoom" aria-label="Ingrandimento">' +
      '<div class="actions"><button class="btn primary f" data-key="crop-ok">Usa questa parte</button>' +
      '<button class="btn f" data-key="crop-no">Annulla</button></div></div>';
    modal.hidden = false;
    var box = modal.querySelector('.cropbox');
    var range = modal.querySelector('.cropzoom');
    var pic = document.createElement('img');
    pic.src = img.src;
    pic.alt = '';
    pic.draggable = false;
    box.appendChild(pic);

    // Misure attuali: cornice (W, H) e immagine a schermo (dw, dh, left, top)
    function frame() {
      var W = box.clientWidth, H = box.clientHeight;
      var s = Math.max(W / iw, H / ih) * z, dw = iw * s, dh = ih * s;
      // Mai un bordo vuoto: il centro resta dove l'immagine copre tutta la cornice
      var hx = W / 2 / dw, hy = H / 2 / dh;
      cx = Math.min(Math.max(cx, hx), 1 - hx);
      cy = Math.min(Math.max(cy, hy), 1 - hy);
      return { W: W, H: H, dw: dw, dh: dh, left: W / 2 - cx * dw, top: H / 2 - cy * dh };
    }
    function draw() {
      if (done) return;
      var f = frame();
      pic.style.width = f.dw + 'px';
      pic.style.height = f.dh + 'px';
      pic.style.transform = 'translate(' + f.left + 'px,' + f.top + 'px)';
      range.value = z;
    }
    function pan(dx, dy) {
      var f = frame();
      cx -= dx / f.dw;
      cy -= dy / f.dh;
      draw();
    }
    // Ingrandisce tenendo fermo il punto (px, py) della cornice (di base il centro)
    function zoomAt(nz, px, py) {
      var f = frame();
      if (px === undefined) { px = f.W / 2; py = f.H / 2; }
      var u = cx + (px - f.W / 2) / f.dw, v = cy + (py - f.H / 2) / f.dh;
      z = Math.min(Math.max(nz, 1), ZMAX);
      var g = frame();
      cx = u - (px - g.W / 2) / g.dw;
      cy = v - (py - g.H / 2) / g.dh;
      draw();
    }

    // Dito o mouse: uno sposta, due ingrandiscono (e spostano col punto di mezzo)
    var pts = {};
    function at(e) { var r = box.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    function pair() {
      var k = Object.keys(pts);
      if (k.length < 2) return null;
      var a = pts[k[0]], b = pts[k[1]];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
    box.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      box.focus();
      try { box.setPointerCapture(e.pointerId); } catch (x) { /* niente */ }
      pts[e.pointerId] = at(e);
    });
    box.addEventListener('pointermove', function (e) {
      var old = pts[e.pointerId];
      if (!old) return;
      var before = pair();
      pts[e.pointerId] = at(e);
      var now = pair();
      dragAt = Date.now();
      if (before && now) {
        if (before.d > 0) zoomAt(z * now.d / before.d, now.x, now.y);
        pan(now.x - before.x, now.y - before.y);
      } else if (!before) {
        pan(pts[e.pointerId].x - old.x, pts[e.pointerId].y - old.y);
      }
    });
    function lift(e) { delete pts[e.pointerId]; }
    box.addEventListener('pointerup', lift);
    box.addEventListener('pointercancel', lift);
    box.addEventListener('wheel', function (e) {
      e.preventDefault();
      var p = at(e);
      zoomAt(z * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
    }, { passive: false });
    range.addEventListener('input', function () { zoomAt(parseFloat(range.value)); });
    // Le frecce sul cursore lo muovono (non spostano il fuoco)
    range.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') e.stopPropagation();
    });
    box.addEventListener('keydown', function (e) {
      var step = box.clientWidth * 0.05;
      var k = e.key;
      if (k === 'ArrowLeft') pan(step, 0);
      else if (k === 'ArrowRight') pan(-step, 0);
      else if (k === 'ArrowUp') pan(0, step);
      else if (k === 'ArrowDown') pan(0, -step);
      else if (k === '+' || k === '=') zoomAt(z * 1.15);
      else if (k === '-' || k === '_') zoomAt(z / 1.15);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    // Un trascinamento finito fuori dalla finestra non la chiude
    function guard(e) { if (e.target === modal && Date.now() - dragAt < 400) e.stopPropagation(); }
    modal.addEventListener('click', guard, true);
    window.addEventListener('resize', draw);

    function finish() {
      done = true;
      window.removeEventListener('resize', draw);
      modal.removeEventListener('click', guard, true);
    }
    modal.querySelector('[data-key="crop-ok"]').addEventListener('click', function () {
      var f = frame(), k = OUT_W / f.W;
      var c = document.createElement('canvas');
      c.width = OUT_W; c.height = OUT_H;
      var ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, f.left * k, f.top * k, f.dw * k, f.dh * k);
      finish();
      closeModal(true);
      ok(c.toDataURL('image/jpeg', 0.82));
    });
    modal.querySelector('[data-key="crop-no"]').addEventListener('click', function () {
      finish();
      closeModal(true);
      ko(new Error('Nessuna immagine'));
    });
    draw();
    box.focus();
  });
}

// «1.2» → «versione 1.2»
function srvVersion(v) {
  v = String(v || '');
  return /^\d/.test(v) ? 'versione ' + v : v;
}

// Un tuo server spento: com'era, chi c'e' sulla stessa macchina, provarlo o toglierlo dall'elenco
function cOffSheet(ref) {
  var s = cByRef(ref);
  if (!s) return;
  var twins = s.machine ? (C.list || []).filter(function (x) { return x !== s && x.role === 'owner' && x.machine === s.machine; }) : [];
  modalState = { options: [], onPick: function () {}, returnFocus: document.activeElement };
  modal.innerHTML = '<div class="sheet srvlook claimsheet"><h3>' + esc(s.name || 'PC') + '</h3>' +
    '<p class="secretnote">Spento o non raggiungibile' + (s.seen ? ' · visto ' + esc(ago(s.seen)) : '') +
      (s.version ? ' · ' + esc(srvVersion(s.version)) : '') + '.</p>' +
    (twins.length ? '<p class="secretnote">Sulla stessa macchina: ' + twins.map(function (t) {
      return '<b>' + esc(t.name || 'PC') + '</b> (' + (t.online === false ? 'spento' : 'acceso') + ')';
    }).join(', ') + '. Se l\'hai reinstallato, questo è quello di prima: puoi toglierlo.</p>' : '') +
    '<div class="actions"><button class="btn f" data-act="cpick" data-arg="' + esc(ref) + '" data-key="off-try">Prova a collegarti</button>' +
      '<button class="btn danger f" data-act="cforget" data-arg="' + esc(s.sid) + '" data-key="off-forget">Togli dall\'elenco</button>' +
      '<button class="btn f" data-act="closemodal" data-key="off-close">Chiudi</button></div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.f');
  if (first) first.focus();
}
