if (CENTRAL) Object.assign(actions, cActions(), cAuthActions());
Object.assign(actions, secActions());
Object.assign(actions, statsActions);
Object.assign(actions, socialActions);
Object.assign(actions, reqActions);
// Dall'indirizzo pubblico del server (*.ts.net) in un browser: c'e' un solo BunkerPlex,
// la PWA centrale, che si apre con questo server gia' scelto (Francesco 09/12). Le app
// (Android, Samsung) restano dove sono; senza servizio account si resta qui.
function toCentral() {
  if (CENTRAL || APP || TIZEN_APP || TV_WRAP || !PUBLIC_HOST) return Promise.resolve(false);
  return fetch('/api/info', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (i) {
    if (!i || !i.cloud || !/^[0-9a-f]{8}$/.test(i.sid || '')) return false;
    location.replace(String(i.cloud).replace(/\/+$/, '') + '/#/apri/' + i.sid);
    return true;
  }, function () { return false; });
}
toCentral().then(function (gone) { return gone ? new Promise(function () {}) : loadAuth(); }).then(function () {
  // Il riquadro in alto a destra parte insieme alla pagina, non dopo
  if (!CENTRAL) pollActivity();
  if (auth.user && !auth.user.must_change) return afterLogin([]).then(render);
  render();
}, render).then(function () {
  if (!act.timer) pollActivity();
  // Nell'app Android (telefono e TV dal browser dell'app): a ogni apertura si controlla
  // se c'e' una versione nuova e la si propone (l'app chiede a GitHub, vedi Releases.check)
  if (APP) setTimeout(checkUpdate, 2500);
});
