// ---------------------------------------------------------------- Account
// Ogni account e' una persona, con la sua collezione: niente profili. Finche' su
// questo PC non e' entrato nessun account c'e' solo l'utente di questo PC, in cui
// si entra da soli, senza password e anche senza Internet. Il primo account che
// entra lo prende con tutto quello che ha. Con piu' account, «Chi guarda?».
// Le preferenze di visione seguono l'account su ogni dispositivo, tranne cio' che
// dipende dal dispositivo stesso (lento o no, aspetto da TV).
var auth = null;                     // {cloud, user, profiles, offline, setup}
var LOCAL_ONLY = ['slow', 'tv'];             // dipendono dal dispositivo
var PLAYER_LOCAL = ['volume', 'muted'];      // il volume di una TV non va sul PC
var prefsTimer = 0;
var conflicts = null;                // primo accesso: impostazioni di qui diverse da quelle dell'account

function loadAuth() {
  if (CENTRAL && !C.base) {
    auth = { cloud: true, central: true, user: null, profiles: [] };
    return Promise.resolve(auth);
  }
  return api('/auth/state').then(function (a) { auth = a; return a; });      // (non risponde: chi era entrato lo resta)
}

function without(obj, keys) {
  var out = {};
  Object.keys(obj || {}).forEach(function (k) { if (keys.indexOf(k) < 0 && obj[k] !== undefined && obj[k] !== '') out[k] = obj[k]; });
  return out;
}

function sharedPrefs() {
  return { device: without(device, LOCAL_ONLY), player: without(playerPrefs(), PLAYER_LOCAL) };
}

function sendPrefs() {
  return post('/me/prefs', sharedPrefs()).catch(function () {});
}

function pushPrefs() {
  if (!auth || !auth.user || conflicts) return;
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(sendPrefs, 1200);
}

// Le preferenze dell'account prendono il posto di quelle di questo dispositivo
function applyPrefs(p) {
  if (p.device && Object.keys(p.device).length) {
    var dev = without(p.device, LOCAL_ONLY);
    LOCAL_ONLY.forEach(function (k) { if (device[k] !== undefined) dev[k] = device[k]; });
    device = dev;
    try { localStorage.setItem('fpDevice', JSON.stringify(device)); } catch (e) { /* niente */ }
    applyDevice();
  }
  if (p.player && Object.keys(p.player).length) {
    var pl = without(p.player, PLAYER_LOCAL), mine = playerPrefs();
    PLAYER_LOCAL.forEach(function (k) { if (mine[k] !== undefined) pl[k] = mine[k]; });
    try { localStorage.setItem('fpPlayer', JSON.stringify(pl)); } catch (e) { /* niente */ }
  }
}

function sorted(o) {
  return JSON.stringify(Object.keys(o || {}).sort().map(function (k) { return [k, o[k]]; }));
}

var PREF_LABELS = { anim: 'animazioni', posters: 'locandine', subsize: 'sottotitoli', subcolor: 'colore sottotitoli', subbg: 'sfondo sottotitoli', subfont: 'carattere sottotitoli', fit: 'formato', step: 'salti', autoplay: 'episodio successivo', oslang: 'lingua dei sottotitoli' };
function prefsSummary(p) {
  var parts = [];
  [p.device || {}, p.player || {}].forEach(function (o) {
    Object.keys(o).sort().forEach(function (k) {
      var v = o[k];
      if (k === 'anim') v = labelOf(ANIMS, v);
      else if (k === 'posters') v = labelOf(POSTERS, v);
      else if (SUB_STYLE[k]) v = labelOf(SUB_STYLE[k].list, v);
      else if (k === 'fit') v = labelOf(FITS, v).split(' (')[0];
      else if (typeof v === 'boolean') v = v ? 'sì' : 'no';
      parts.push((PREF_LABELS[k] || k) + ' ' + String(v).toLowerCase());
    });
  });
  return parts.join(', ') || 'nessuna';
}

function seenAccount() {
  try { return localStorage.getItem('fpAccount') || ''; } catch (e) { return ''; }
}
function markAccount() {
  try { localStorage.setItem('fpAccount', String(auth.user.id)); } catch (e) { /* niente */ }
}

// Al primo accesso da questo dispositivo: se le sue preferenze sono diverse da quelle
// dell'account si chiede quali tenere; altrimenti valgono quelle dell'account.
function checkPrefs() {
  return api('/me/prefs').then(function (remote) {
    mergeLangMemo(remote.langs);          // non c'e' niente da chiedere: per ogni serie vale la scelta piu' recente
    remote = { device: without(remote.device, LOCAL_ONLY), player: without(remote.player, PLAYER_LOCAL) };
    var local = sharedPrefs();
    var localEmpty = !Object.keys(local.device).length && !Object.keys(local.player).length;
    var remoteEmpty = !Object.keys(remote.device).length && !Object.keys(remote.player).length;
    var first = seenAccount() !== String(auth.user.id);
    if (remoteEmpty) { markAccount(); if (!localEmpty) sendPrefs(); return null; }
    // Senza account: valgono le sue, senza domande
    if (!first || localEmpty || !auth.user.linked) { applyPrefs(remote); markAccount(); return null; }
    if (sorted(local.device) === sorted(remote.device) && sorted(local.player) === sorted(remote.player)) { markAccount(); return null; }
    cache.remotePrefs = remote;
    return { key: 'prefs', label: 'Preferenze di visione (animazioni, locandine, player)',
      local: prefsSummary(local), cloud: prefsSummary(remote) };
  }).catch(function () { return null; });
}

// Dopo l'accesso: impostazioni del server da confrontare (r.conflicts) e preferenze di questo dispositivo
function afterLogin(serverConflicts) {
  return checkPrefs().then(function (pref) {
    var list = (serverConflicts || []).slice();
    if (pref) list.push(pref);
    conflicts = list.length ? list : null;
  });
}

function conflictsPage() {
  return '<div class="page"><div class="panel login wide"><h1>Impostazioni diverse</h1>' +
    '<p>Qui ci sono impostazioni diverse da quelle salvate nel tuo account. Quali vuoi tenere?</p>' +
    '<div class="lib">' + conflicts.map(function (c) {
      return '<div class="folder"><div class="where"><b>' + esc(c.label) + '</b><small>Questo ' + (APP ? 'dispositivo' : 'PC') + ': ' + esc(c.local) +
        '<br>Account: ' + esc(c.cloud) + '</small></div></div>';
    }).join('') + '</div>' +
    '<div class="actions"><button class="btn primary f" data-autofocus data-act="resolve" data-arg="cloud" data-key="keepcloud">Usa quelle dell\'account</button>' +
    '<button class="btn f" data-act="resolve" data-arg="local" data-key="keeplocal">Tieni quelle di qui (sovrascrivi l\'account)</button></div>' +
    '<p style="margin-top:1rem">Le impostazioni che non scegli vengono sostituite.</p></div></div>';
}

function lockScreen(on) {
  document.body.classList.toggle('locked', on);
}

function devName() { return TV ? 'tv' : PHONE_APP ? 'phone' : 'browser'; }

// Il modulo per entrare con un account (o per creare l'amministratore, la prima volta)
function accountForm(name, fixed) {
  if (cache.s2fa) return twoFaForm(cache.s2fa.user, 's2fago', 's2facancel');
  if (auth.setup) {
    return '<p>Sul servizio account non c\'è ancora nessuno: crea l\'account <b>amministratore</b>, è il tuo. ' +
      'Con questo poi crei quelli degli altri, con una password provvisoria da cambiare al primo accesso.</p>' +
      '<input class="field f" style="margin-bottom:.6rem" id="lname" data-key="lname" autocomplete="username" maxlength="32" placeholder="Nome utente (lettere, numeri, . - _)">' +
      '<input class="field f" style="margin-bottom:.6rem" id="lpass" data-key="lpass" type="password" autocomplete="new-password" placeholder="Password (almeno 8 caratteri)">' +
      '<input class="field f" id="lpass2" data-key="lpass2" type="password" autocomplete="new-password" data-enter="setup" placeholder="Ripeti la password">' +
      '<div class="actions"><button class="btn primary f" data-act="setup" data-key="setup">Crea l\'account</button></div>';
  }
  return (fixed ? '<input type="hidden" id="lname" value="' + esc(name) + '">'
      : '<input class="field f" style="margin-bottom:.6rem" id="lname" data-key="lname" autocomplete="username" autocapitalize="none" maxlength="120" placeholder="Nome utente o email" value="' + esc(name || '') + '">') +
    '<input class="field f" id="lpass" data-key="lpass" type="password" autocomplete="current-password" data-enter="login"' + (fixed ? ' data-autofocus' : '') + ' placeholder="Password">' +
    '<div class="actions"><button class="btn primary f" data-act="login" data-key="login">Entra</button>' + googleButton() + '</div>' +
    (auth.reset ? '<p style="margin-top:.8rem"><a class="link f" href="#/reset" data-key="forgot">Password dimenticata?</a></p>' : '');
}

// «Password dimenticata?»: un codice all'email dell'account, poi la password nuova
function resetPage() {
  var r = cache.reset || { email: fieldValue('lname').indexOf('@') > 0 ? fieldValue('lname').trim() : '' };
  cache.reset = r;
  var back = auth && auth.user ? '#/settings/account' : '#/home';
  var head = '<div class="page"><div class="panel login"><h1>Password dimenticata</h1>';
  if (!r.sent) {
    return head + '<p>Scrivi l\'email del tuo account: ti mando un codice per scegliere una password nuova.</p>' +
      '<input class="field f" id="remail" data-key="remail" data-autofocus type="email" autocomplete="email" autocapitalize="none" maxlength="120"' +
      ' data-enter="resetsend" placeholder="Email" value="' + esc(r.email || '') + '">' +
      '<div class="actions"><button class="btn primary f" data-act="resetsend" data-key="resetsend">Mandami il codice</button>' +
      '<a class="btn f" href="' + back + '" data-key="resetback">Indietro</a></div>' +
      '<p style="margin-top:1rem"><small>Vale l\'email impostata in Impostazioni → Account (o quella data dall\'amministratore).</small></p></div></div>';
  }
  return head + '<p>Se <b>' + esc(r.email) + '</b> è l\'email di un account, ti è arrivato un codice di 6 cifre (guarda anche nella posta indesiderata). Vale 15 minuti.</p>' +
    '<input class="field f num" style="margin-bottom:.6rem" id="rcode" data-key="rcode" data-autofocus inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="Codice">' +
    '<input class="field f" style="margin-bottom:.6rem" id="pnew" data-key="pnew" type="password" autocomplete="new-password" placeholder="Password nuova (almeno 8 caratteri)">' +
    '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="resetdone" placeholder="Ripeti la password nuova">' +
    '<div class="actions"><button class="btn primary f" data-act="resetdone" data-key="resetdone">Salva ed entra</button>' +
    '<button class="btn f" data-act="resetagain" data-key="resetagain">Mandalo di nuovo</button>' +
    '<a class="btn f" href="' + back + '" data-key="resetback">Indietro</a></div></div></div>';
}

// «Entra con Google» (se il servizio account lo offre)
function googleButton() {
  return auth && auth.google ? '<button class="btn f" data-act="ggo" data-key="google">' + GOOGLE_G + ' Entra con Google</button>' : '';
}

// «Chi guarda?»: gli account gia' entrati su questo PC. Si entra senza password
// (tranne gli account che l'hanno chiesta); da qui si entra con un altro account.
function profilesPage() {
  var a = auth, mode = cache.whoMode || '';
  var list = (a.profiles || []).map(function (p, n) {
    return '<button class="profile f"' + (n === 0 && !mode ? ' data-autofocus' : '') + ' data-act="profile" data-arg="' + p.id + '" data-key="prof-' + p.id + '">' +
      face(p.name, 'big') + '<span>' + esc(p.name) + '</span></button>';
  }).join('');
  var body = '';
  if (mode === 'login') {
    body = '<h2>Entra con un account</h2><p>Visti, lista, raccolte e impostazioni sono del tuo account e ti seguono su ogni PC e TV.</p>' + accountForm('', false);
  } else if (/^pw:/.test(mode)) {
    var p = (a.profiles || []).filter(function (x) { return String(x.id) === mode.slice(3); })[0];
    if (p) body = '<h2>Password di ' + esc(p.name) + '</h2><p>Questo account si apre con la sua password.</p>' + accountForm(p.name, true);
  }
  var more = '<div class="actions" style="margin-top:1.4rem">' +
    (a.cloud ? (TVLOGIN ? '<a class="btn f" href="#/tvlogin" data-key="who-phone">Entra con un account dal telefono</a>'
      : '<button class="btn f" data-act="whomode" data-arg="login" data-key="who-login">Entra con un account</button>' +
      (mode === 'login' ? '' : googleButton())) : '') +
    (APP ? '<button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button>' : '') + '</div>';
  return '<div class="page"><div class="panel login wide"><h1>Chi guarda?</h1>' +
    '<div class="profiles">' + list + '</div>' + (body ? '<div style="margin-top:1.4rem">' + body + '</div>' : '') + more + '</div></div>';
}

// Sulla TV, alla prima configurazione: a sinistra il QR da inquadrare col telefono,
// a destra il codice da scrivere in BunkerPlex sul telefono o sul PC (Collega una TV).
// Intanto la TV chiede al server se qualcuno ha confermato.
async function tvLoginPage() {
  var p = cache.pair;
  if (!p || Date.now() - p.at > (p.ttl - 60) * 1000) {
    p = await post('/auth/pair');
    p.at = Date.now();
    cache.pair = p;
  }
  var here = location.hash;
  clearInterval(cache.pairTimer);
  cache.pairTimer = setInterval(function () {
    if (location.hash !== here || (auth && auth.user)) { clearInterval(cache.pairTimer); return; }
    // Scaduto: un codice nuovo prima che la TV mostri un codice che non vale piu'
    if (Date.now() - p.at > (p.ttl - 60) * 1000) { clearInterval(cache.pairTimer); cache.pair = null; render(); return; }
    api('/auth/pair/' + p.code).then(function (r) {
      if (!r.done) {
        var st = document.getElementById('gstatus');
        if (st && !!r.seen !== st.classList.contains('ok')) {
          st.className = 'gstatus' + (r.seen ? ' ok' : '');
          st.lastChild.textContent = r.seen ? 'Codice aperto sul telefono: accedi lì e la TV entra da sola' : 'In attesa del telefono…';
        }
        return;
      }
      clearInterval(cache.pairTimer);
      cache.pair = null;
      toast('Entrato come ' + r.user.name);
      enterApp(r);
    }, function () { clearInterval(cache.pairTimer); cache.pair = null; render(); });   // scaduto: codice nuovo
  }, 2000);
  var site = p.base ? p.base.replace(/^https?:\/\//, '') + '/#/tv' : '';
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questa TV</h1><p class="authsub">Accedi una volta dal telefono: la TV entra da sola' + (auth.pc ? ' su <b>' + esc(auth.pc) + '</b>' : '') + '.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa del telefono…</span></div>' +
    '<div class="tvcols">' +
      '<div class="tvcol">' + (p.svg ? '<div class="qrtile big" role="img" aria-label="Codice QR per collegare la TV">' + p.svg + '</div>' : '') +
        '<b>Inquadra il QR</b><small>con la fotocamera del telefono, sulla rete di casa</small></div>' +
      '<div class="tvor"><span>oppure</span></div>' +
      '<div class="tvcol"><small class="tvstep">Apri BunkerPlex sul telefono o sul PC, vai in <b>Impostazioni → Collega una TV</b>' + (site ? ' (o su <span class="num">' + esc(site) + '</span>)' : '') + ' e scrivi</small>' +
        '<div class="tvcode num">' + esc(p.code.slice(0, 3)) + '<i></i>' + esc(p.code.slice(3)) + '</div>' +
        '<small>Il codice cambia ogni 10 minuti</small></div>' +
    '</div>' +
    // Sulla TV si entra solo dal telefono (QR o codice): niente password o Google qui
    (APP ? '<div class="tvmore"><button class="btn f" data-act="resetserver" data-key="resetserver">Cambia server</button></div>' : '') +
    '</div></div>';
}

// Le TV senza Android (Samsung, LG...): niente da installare, BunkerPlex si apre nel
// loro browser dalla PWA centrale, con l'aspetto da TV e l'accesso dal telefono
function smartTvHowto(central) {
  if (!central) return '';
  return '<div class="panel"><h2>TV Samsung, LG e altre</h2>' +
    '<p>Non serve installare niente. Sulla TV apri il browser (<b>Internet</b> sulle Samsung), vai su ' +
      '<b class="num">' + esc(central.replace(/^https?:\/\//, '')) + '</b> e aggiungilo ai preferiti: la prossima volta è a un clic.</p>' +
    '<p>La TV mostra un codice: scrivilo qui sopra. Poi si usa col telecomando, come l\'app.</p>' +
    '<p class="kvnote">A casa del server c\'è anche <b>Guarda su</b>: dal telefono mandi un film alla TV, senza aprire niente sulla TV.</p></div>';
}

// «Collega una TV» dal telefono o dal PC gia' entrati: si scrive il codice della TV
function tvCodePage() {
  return settingsShell('account', 'Collega una TV', 'Scrivi il codice che vedi sulla TV: entra con il tuo account, senza password.',
    '<div class="panel"><label class="flabel" for="tvcode">Codice della TV</label>' +
    '<div class="inline"><input class="field f num" id="tvcode" data-key="tvcode" data-autofocus maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" data-enter="tvcodego" placeholder="ABC 123">' +
    '<button class="btn primary f" data-act="tvcodego" data-key="tvcodego">Collega</button></div></div>' + smartTvHowto(auth && auth.central));
}

// «Entra con Google» (link: collega Google all'account). Google si apre nel browser
// (dentro l'app con il browser del telefono: Google non accetta le finestre delle app);
// sulla TV si inquadra il QR col telefono. Intanto si chiede al server se ha finito.
async function googlePage(link) {
  var g = cache.gflow;
  if (!g || g.link !== link || Date.now() - g.at > (g.ttl - 60) * 1000) {
    // hint: l'email gia' scritta (Google propone quell'account); back: dove tornare dopo
    g = await post('/auth/google', { link: link, device: devName(), hint: cache.gHint || '',
      back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/home' });
    g.at = Date.now();
    g.link = link;
    cache.gflow = g;
  }
  var here = location.hash;
  clearInterval(cache.gTimer);
  cache.gTimer = setInterval(function () {
    if (location.hash !== here) { clearInterval(cache.gTimer); return; }
    // Scaduto: un codice nuovo, da solo
    if (Date.now() - g.at > (g.ttl - 60) * 1000) { clearInterval(cache.gTimer); cache.gflow = null; render(); return; }
    api('/auth/google/' + g.id).then(function (r) {
      if (!r.done) {
        if (r.seen !== g.seen || r.note !== g.note || !!r.offline !== !!g.offline) {
          // L'errore di prima resta finche' il telefono non riapre il codice
          if (r.seen && !g.seen) g.hard = false;
          g.seen = r.seen; g.offline = r.offline;
          if (!g.hard || r.note) g.note = r.note;
          gStatusShow(g);
        }
        return;
      }
      clearInterval(cache.gTimer);
      cache.gflow = null;
      cache.gHint = '';
      if (r.linked) {
        toast('Google collegato: d\'ora in poi puoi entrare con ' + (r.google || 'Google'));
        auth = null;
        location.replace('#/settings/account');
        return;
      }
      toast('Entrato come ' + r.user.name);
      enterApp(r);
    }, function (e) {
      clearInterval(cache.gTimer);
      cache.gflow = null;
      if (location.hash !== here) return;
      if (e.status !== 404) cache.gError = e.message;   // 404: scaduto, solo un codice nuovo
      render();
    });
  }, 2000);
  var err = cache.gError;
  cache.gError = '';
  if (err) { g.note = err; g.hard = true; }
  var canOpen = !APP || (tvApp && typeof tvApp.openUrl === 'function');
  var back = link || (auth && auth.user) ? '#/settings/account' : '#/home';
  var addr = g.short.replace(/^https:\/\//, '');
  var codeHtml = esc(g.code.slice(0, 4)) + '<i></i>' + esc(g.code.slice(5));
  var status = '<div class="gstatus" id="gstatus"><i></i><span></span></div>';
  setTimeout(function () { gStatusShow(g); }, 0);

  var openBtn = canOpen ? '<button class="gbtn f" data-autofocus data-act="gopen" data-arg="' + esc(g.url) + '" data-key="gopen">' + GOOGLE_G +
    '<span>' + (link ? 'Scegli l\'account da collegare' : 'Scegli l\'account Google') + '</span></button>' : '';
  var other = '<div class="gqr">' + (g.svg ? '<div class="qrtile" role="img" aria-label="Codice QR per entrare con Google">' + g.svg + '</div>' : '') +
    '<p>' + (canOpen ? 'Oppure inquadra il QR col telefono, o apri ' : 'Inquadra il QR col telefono, oppure apri ') +
    '<b class="num">' + esc(addr) + '</b> e scrivi</p><div class="tvcode small num">' + codeHtml + '</div></div>';
  if (!link && !(auth && auth.user)) {
    return authShell('<h1>Continua con Google</h1>' +
      '<p class="authsub">Con l\'account Google collegato al tuo BunkerPlex (da Impostazioni → Account) o indicato dall\'amministratore</p>' +
      status + openBtn + (canOpen ? '<div class="author"><span>oppure dal telefono</span></div>' : '') + other +
      '<a class="authlink f"' + (canOpen ? '' : ' data-autofocus') + ' href="#/home" data-key="gback">Torna all\'accesso</a>', false);
  }
  return '<div class="page"><div class="panel login wide"><h1>' + (link ? 'Collega Google' : 'Entra con Google') + '</h1>' +
    '<p>' + (link ? 'Scegli l\'account Google da collegare: poi entri con quello, senza password, su ogni PC, TV e telefono.'
      : 'Scegli il tuo account Google: deve essere già collegato al tuo account BunkerPlex (da Impostazioni → Account) o indicato dall\'amministratore.') + '</p>' +
    status + openBtn + other +
    '<div class="actions"><a class="btn f"' + (canOpen ? '' : ' data-autofocus') + ' href="' + back + '" data-key="gback">Indietro</a></div></div></div>';
}

// La riga di stato di «Entra con Google»: in attesa, aperto, non riuscito (si riprova lì)
function gStatusShow(g) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  var away = TV || !(!APP || (tvApp && typeof tvApp.openUrl === 'function'));
  var text, kind = '';
  if (g.note) { text = (g.hard ? '' : away ? 'Sul telefono: ' : 'Non riuscito: ') + g.note; kind = 'warn'; }
  else if (g.offline) { text = 'Il server non raggiunge il servizio account: riprovo…'; kind = 'warn'; }
  else if (g.seen) { text = away ? 'Codice aperto sul telefono: scegli lì l\'account Google' : 'Scegli l\'account Google nella finestra di Google'; kind = 'ok'; }
  else text = away ? 'In attesa del telefono…' : 'In attesa di Google…';
  el.className = 'gstatus' + (kind ? ' ' + kind : '');
  el.lastChild.textContent = text;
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
  var relogin = u.password || u.home ? '' : '<div class="panel"><h2>Ridai la password</h2>' +
    '<p>Qui la password del tuo account non è mai stata scritta, o è cambiata su un altro dispositivo. Funziona tutto lo stesso; ' +
    'per cambiare da qui password, email e accesso con Google ' + (TVLOGIN ? 'rientra dal telefono.</p>' +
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
        (TVLOGIN || !u.password ? '' : '<a class="btn f" href="#/password" data-key="pwchange">Cambia password</a>') +
      '</div>' + emailPanel(u) + googlePanel(u) + bioPanel() + (u.linked && !TVLOGIN ? secBox() : '') +
      (u.manager ? '<h2 style="margin-top:1.2rem">Senza Internet</h2>' +
        swRow('Chi è in casa entra senza password', auth.home_offline !== false,
          'data-act="homeoff" data-arg="' + (auth.home_offline !== false ? 0 : 1) + '" data-key="homeoff"',
          'Solo quando questo PC non raggiunge Internet, solo dalla rete di casa, e senza cambiare le impostazioni') : '') +
      '</div>' + leave);
}

// Email dell'account: per entrare con email e password al posto del nome utente
function emailPanel(u) {
  if (!u.password && !u.email) return '';
  var head = '<h2 style="margin-top:1.2rem">Email</h2>' +
    (u.email ? '<p>Puoi entrare anche con <b>' + esc(u.email) + '</b> e la tua password.</p>'
      : '<p>Aggiungi la tua email: poi su ogni PC, TV e telefono entri con email e password, oltre che col nome utente.</p>');
  if (!u.password || TVLOGIN) return head;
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
  if (!u.password || TVLOGIN) return '';
  return '<h2 style="margin-top:1.2rem">Google</h2><p>Collega il tuo account Google: poi su ogni PC, TV e telefono entri con quello, senza scrivere la password.</p>' +
    '<div class="actions"><a class="btn f" href="#/google/link" data-key="glink">Collega Google</a></div>';
}

// Segnale fisso in basso: account, ma il servizio non si raggiunge
function markOffline() {
  var on = !!(auth && auth.user && auth.user.linked && auth.offline);
  var el = document.getElementById('offpill');
  if (on && !el) {
    el = document.createElement('div');
    el.id = 'offpill';
    document.body.appendChild(el);
  }
  if (el) {
    el.hidden = !on;
    el.textContent = 'Offline · si sincronizza quando torna la rete';
  }
}

Object.assign(actions, {
  setup: function () {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass');
    if (!name || !pass) { toast('Scrivi nome utente e password'); return; }
    if (pass !== fieldValue('lpass2')) { toast('Le due password non sono uguali'); return; }
    toast('Creo l\'account…');
    post('/auth/setup', { username: name, password: pass, device: devName() }).then(enterApp, function (e) { toast(e.message); });
  },
  profile: function (id) {
    post('/auth/profile', { id: +id, device: devName() }).then(enterApp, function (e) {
      // Sulla TV la password non si scrive: si entra dal telefono
      if (/password/.test(e.message)) { if (TVLOGIN) location.hash = '#/tvlogin'; else { cache.whoMode = 'pw:' + id; render(); } return; }
      toast(e.message);
      loadAuth().then(render);
    });
  },
  whomode: function (mode) {
    cache.whoMode = cache.whoMode === mode ? '' : mode;
    render();
  },
  emailsave: function () {
    var email = fieldValue('uemail').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Email non valida'); return; }
    send('PUT', '/auth/email', { email: email }).then(function (j) {
      toast(j.email ? 'Ora puoi entrare anche con ' + j.email : 'Email tolta');
      auth = null;
      render();
    }, function (e) { toast(e.message); });
  },
  resetsend: function () {
    var email = (fieldValue('remail') || (cache.reset && cache.reset.email) || '').trim();
    if (email.indexOf('@') < 1) { toast('Scrivi l\'email del tuo account'); return; }
    toast('Mando il codice…');
    post('/auth/reset/start', { email: email }).then(function () {
      cache.reset = { email: email, sent: true };
      toast('Codice mandato: guarda la tua email');
      render();
    }, function (e) { toast(e.message); });
  },
  resetagain: function () {
    cache.reset = { email: cache.reset && cache.reset.email };
    actions.resetsend();
  },
  resetdone: function () {
    var r = cache.reset || {}, code = fieldValue('rcode').replace(/\D/g, ''), pw = fieldValue('pnew');
    if (code.length !== 6) { toast('Il codice ha 6 cifre: lo trovi nell\'email'); return; }
    if (!pw) { toast('Scegli la password nuova'); return; }
    if (pw !== fieldValue('pnew2')) { toast('Le due password nuove non sono uguali'); return; }
    toast('Salvo…');
    post('/auth/reset/finish', { email: r.email, code: code, password: pw, device: devName() }).then(function (res) {
      cache.reset = null;
      toast('Password cambiata: sei entrato');
      return enterApp(res);
    }, function (e) {
      if (loginFailed(e)) { cache.reset = null; location.replace('#/home'); return; }
      toast(e.message);
    });
  },
  gunlink: function () {
    confirmBox('Scollegare Google dal tuo account? Per entrare servirà di nuovo la password.', 'Sì, scollega', function () {
      send('DELETE', '/auth/google').then(function () {
        toast('Google scollegato');
        auth = null;
        render();
      }, function (e) { toast(e.message); });
    });
  },
  resolve: function (keep) {
    var list = conflicts || [];
    var hasServer = list.some(function (c) { return c.key !== 'prefs'; });
    var hasPrefs = list.some(function (c) { return c.key === 'prefs'; });
    (hasServer ? post('/auth/resolve', { keep: keep }) : Promise.resolve()).then(function () {
      if (hasPrefs) {
        if (keep === 'local') return sendPrefs();
        applyPrefs(cache.remotePrefs || {});
      }
    }).then(function () {
      conflicts = null;
      markAccount();
      toast(keep === 'local' ? 'Fatto: l\'account ora ha le impostazioni di qui' : 'Fatto: usi le impostazioni dell\'account');
      location.replace('#/home');
      render();
    }, function (e) { toast(e.message); });
  },
  logout: function () {
    if (CENTRAL) { cLogout(); return; }
    var who = auth && auth.user ? auth.user.id : '';
    post('/auth/logout').catch(function () {}).then(function () {
      try {
        sessionStorage.setItem('fpNoAuto', '1');
        sessionStorage.removeItem('fpServer:' + who);
      } catch (e) { /* niente */ }
      cache.srvData = null;
      cache.pinAsk = null; cache.pEdit = null; cache.claimPrev = null;
      auth = null;
      conflicts = null;
      location.replace('#/home');
      render();
    });
  }
});
