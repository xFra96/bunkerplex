var routes = [
  [/^#\/stats$/, statsPage],
  [/^#\/stats\/(\d+)$/, statsPage],
  [/^#\/utenti$/, socialPage],
  [/^#\/amici$/, function () { location.replace('#/utenti'); return ''; }],
  [/^#\/utente\/(\d+)(?:\?ev=([^&]*))?$/, profilePage],
  [/^#\/home$/, home],
  [/^#\/lib\/(\d+)(?:\?.*)?$/, libraryPage],
  [/^#\/show\/(\d+)(?:\?.*)?$/, show],
  [/^#\/item\/(\d+)$/, item],
  [/^#\/play\/(\d+)$/, playRoute],
  [/^#\/cast$/, castRemotePage],
  [/^#\/search$/, search],
  [/^#\/stasera$/, quizPage],
  [/^#\/sagas$/, sagasPage],
  [/^#\/mylist$/, myListPage],
  [/^#\/richieste$/, reqPage],
  [/^#\/lista\/(watch|\d+)$/, listPage],
  [/^#\/saga\/(\d+)$/, sagaPage],
  [/^#\/settings$/, settings],
  [/^#\/newlib$/, newLibPage],
  [/^#\/scegli$/, suggestPage],
  [/^#\/rename\/(\d+)$/, renamePage],
  [/^#\/browse\/(\d+)(?:\?.*)?$/, browsePage],
  [/^#\/match\/(movie|show)\/(\d+)$/, matchPage],
  [/^#\/posters\/(movie|show)\/(\d+)$/, postersPage],
  [/^#\/settings\/admin\/u\/(\d+)$/, adminUserPage],
  [/^#\/settings\/(\w+)$/, settingsArea],
  [/^#\/accounts$/, function () { location.replace('#/settings/people'); return ''; }],
  [/^#\/pair\/([A-Za-z0-9]+)$/, phonePairPage],
  [/^#\/news$/, newsPage],
  [/^#\/notifiche$/, allNoticesPage],
  [/^#\/doppioni$/, duplicatesPage],
  [/^#\/google(\/link)?$/, function (l) {
    if (!auth.google || TVLOGIN) { location.replace('#/settings/account'); return ''; }
    if (l && auth.user.linked) return googlePage(true);
    if (auth.user.linked && auth.user.online) { location.replace('#/settings/account'); return ''; }
    return googlePage(false);
  }],
  [/^#\/reset$/, function () {
    if (!auth.reset) { location.replace('#/settings/account'); return ''; }
    return resetPage();
  }],
  [/^#\/tvlogin$/, function () {
    if (!auth.cloud || auth.user.linked) { location.replace('#/settings/account'); return ''; }
    return tvLoginPage();
  }],
  // «Cambia profilo» e «Gestisci profili»: li mostra gate(); se no si torna alla Home
  [/^#\/(chi|profili)$/, function () { location.replace('#/home'); return ''; }],
  // Accesso e scelta del server: le mostra gate(); qui si arriva solo gia' fatto
  [/^#\/(login|server)$/, function () { location.replace('#/home'); return ''; }],
  // Sicurezza dell'accesso: la mostra gate() nella PWA centrale; altrove alla Home
  [/^#\/sicurezza$/, function () { location.replace('#/home'); return ''; }],
  // Impostazioni dell'app: le mostra gate() nella PWA centrale dell'app; altrove alla Home
  [/^#\/app$/, function () { location.replace('#/home'); return ''; }],
  // I link delle email: li legge gate() (vedi cMailLink); qui si arriva solo gia' fatto
  [/^#\/(attiva|reset|entra)\?/, function () { location.replace('#/home'); return ''; }],
  [/^#\/tv$/, tvCodePage],
  // Il QR della TV (nella PWA centrale lo legge gate(); qui il codice e' di un altro tipo)
  [/^#\/tv\/[A-Za-z0-9-]+$/, function () { location.replace('#/tv'); return ''; }],
  [/^#\/password$/, function () {
    return settingsShell('account', 'Cambia password', 'Gli altri PC dove sei entrato ti chiederanno la password nuova.',
      '<div class="panel">' +
      '<label class="flabel" for="pold">Password attuale</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="pold" data-key="pold" data-autofocus type="password" autocomplete="current-password">' +
      '<label class="flabel" for="pnew">Password nuova (almeno 8 caratteri)</label>' +
      '<input class="field f" style="margin-bottom:1rem" id="pnew" data-key="pnew" type="password" autocomplete="new-password">' +
      '<label class="flabel" for="pnew2">Ripeti la password nuova</label>' +
      '<input class="field f" id="pnew2" data-key="pnew2" type="password" autocomplete="new-password" data-enter="changepw">' +
      '<div class="actions"><button class="btn primary f" data-act="changepw" data-arg="" data-key="changepw">Salva</button>' +
      '<button class="btn f" data-act="goback" data-key="cancel">Annulla</button></div></div>');
  }]
];

// Prima di ogni pagina: chi guarda? (scelta dell'account, password provvisoria da cambiare,
// impostazioni diverse da confrontare). Mai una pagina che chieda Internet per andare avanti.
async function gate() {
  // Android dall'indirizzo pubblico, nel browser: al posto di BunkerPlex l'app da installare
  if (getAppOnly()) { lockScreen(true); return getAppPage(); }
  if (CENTRAL) {
    var cg = await cGate();
    if (cg) return cg;
  }
  if (!auth) await loadAuth();
  markOffline();
  markMe();
  setTimeout(renderActivity, 0);
  if (!auth.user) {
    // Un solo account che si apre senza password: si entra da soli (non dopo «Esci»)
    var noAuto = false;
    try { noAuto = sessionStorage.getItem('fpNoAuto') === '1'; } catch (e) { /* niente */ }
    var only = auth.profiles && auth.profiles.length === 1 ? auth.profiles[0] : null;
    // Senza Internet, dalla rete di casa: si entra senza password (vedi /api/auth/home)
    if (!noAuto && auth.home && !gate.homeTried) {
      gate.homeTried = true;
      try {
        await post('/auth/home', { device: devName() });
        await loadAuth();
        if (auth.user) { toast('Senza Internet: entrato da casa come ' + auth.user.name); await afterLogin([]); }
      } catch (e) { /* si entra come sempre */ }
    }
    if (!noAuto && !auth.user && only && only.quick && !gate.tried) {
      gate.tried = true;
      try {
        await post('/auth/profile', { id: only.id, device: devName() });
        await loadAuth();
        if (auth.user) await afterLogin([]);
      } catch (e) { /* si mostra «Chi guarda?» */ }
    }
    if (!auth.user) {
      lockScreen(true);
      if (location.hash === '#/google' && auth.google && !TVLOGIN) return googlePage(false);
      if (location.hash === '#/reset' && auth.reset) return resetPage();
      if (!auth.cloud || auth.setup) return profilesPage();
      // La TV entra sempre dal telefono (QR e codice): mai password o Google col telecomando
      if (TVLOGIN) return tvLoginPage();
      return location.hash === '#/tvlogin' ? tvLoginPage() : loginPage();
    }
  }
  if (!CENTRAL && claimOpen() && claimCanLink() && !cache.claimAuto) claimAuto();
  if (auth.user.must_change && (needsName() || !pwLater())) { lockScreen(true); return passwordPage(true); }
  if (conflicts) { lockScreen(true); return conflictsPage(); }
  // La pagina del server aperta nel browser: solo chi e' il padrone, versione e (per lui)
  // aggiornamento e «Cedi il server». Si guarda e si configura dall'app (PWA dell'account).
  if (serverPageOnly() && location.hash === '#/installa-tv' && serverOwnerHere()) { lockScreen(true); return serverTvPage(); }
  if (serverPageOnly() && location.hash !== '#/scegli') { lockScreen(true); return serverHomePage(); }
  // «Gestisci profili» e «Chi guarda?» dei profili dell'account: dopo il login, mai al posto
  // della password (nella PWA centrale li mostra cGate, con i profili del servizio)
  var cp = CENTRAL && C.profiles;
  if (!cp && location.hash === '#/profili' && canManageProfiles()) { lockScreen(true); return profilesManagePage(); }
  if (!cp && (needWatcher() || (location.hash === '#/chi' && profList().length))) { lockScreen(true); return whoPage(); }
  lockScreen(false);
  return null;
}
