// Le pagine e i loro indirizzi. Quelle di gate() (accesso, server, profili, QR, link delle
// email) non stanno qui: vedi render()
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
  [/^#\/google$/, function () {
    if (!auth.google || TVLOGIN || auth.user.linked) { location.replace('#/settings/account'); return ''; }
    return googlePage();
  }],
  [/^#\/reset$/, function () {
    if (!auth.reset) { location.replace('#/settings/account'); return ''; }
    return resetPage();
  }],
  [/^#\/tvlogin$/, function () {
    if (!auth.cloud || auth.user.linked) { location.replace('#/settings/account'); return ''; }
    return tvLoginPage();
  }],
  [/^#\/tv$/, tvCodePage],
  // Il QR della TV (nella PWA centrale lo legge gate(); qui il codice e' di un altro tipo)
  [/^#\/tv\/[A-Za-z0-9-]+$/, function () { location.replace('#/tv'); return ''; }]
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
      if (location.hash === '#/google' && auth.google && !TVLOGIN) return googlePage();
      if (location.hash === '#/reset' && auth.reset) return resetPage();
      if (!auth.cloud || auth.setup) return profilesPage();
      // La TV entra sempre dal telefono (QR e codice): mai password o Google col telecomando
      if (TVLOGIN) return tvLoginPage();
      return location.hash === '#/tvlogin' ? tvLoginPage() : loginPage();
    }
  }
  if (!CENTRAL && auth.user.must_change && (needsName() || !pwLater())) { lockScreen(true); return passwordPage(); }
  // (con la password provvisoria il servizio non collega niente)
  if (!CENTRAL && claimOpen() && claimCanLink() && !auth.user.must_change && !cache.claimAuto) claimAuto();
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
