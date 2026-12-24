// ---------------------------------------------------------------- Amministrazione
// Due ruoli per tutta BunkerPlex: base (guarda e gestisce le sue cose) e amministratore
// (gestisce tutto). Sono cose degli account: si chiedono al servizio account, qualunque server
// sia aperto. Quelle di un server stanno nel suo gruppo delle impostazioni (condivisione.js).
// Ogni scheda: nome, e cosa si chiede
var ADMIN_TABS = [['home', 'Riepilogo', '/admin/overview'], ['users', 'Utenti', '/admin/users'], ['stats', 'Statistiche', '/admin/stats?days='],
  ['access', 'Accessi', '/admin/sessions'], ['net', 'Server e rete', '/admin/overview']];

function when(sec) {
  return sec ? new Date(sec * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

function deviceLabel(d) {
  d = String(d || '');
  return { tv: 'TV', browser: 'Browser', phone: 'Telefono', app: 'App' }[d] || d || 'Dispositivo';
}

// Pezzi di Amministrazione: un numero grande con la sua piastrella, una sezione (titolo,
// una riga di spiegazione, elenco), lo stato di un servizio
function akpi(area, value, label, sub) {
  return '<div class="akpi">' + stile(area) + '<b class="num">' + esc(value) + '</b><span>' + esc(label) + '</span>' +
    (sub ? '<small>' + esc(sub) + '</small>' : '') + '</div>';
}

function asection(title, note, rows, empty) {
  return '<div class="panel asec"><h2>' + title + '</h2>' + (note ? '<p class="anote">' + note + '</p>' : '') +
    (rows ? '<div class="accts">' + rows + '</div>' : '<p class="aempty">' + esc(empty || 'Nessuno.') + '</p>') + '</div>';
}

function astate(on, yes, no) {
  return '<span class="achip ' + (on ? 'ok' : 'warn') + '">' + esc(on ? yes : no) + '</span>';
}

function accountOf(id) {
  return (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
}
// Un invito non ancora accettato ha un nome provvisorio: si riconosce dall'email
function isInvite(a) { return /^invito-[0-9a-f]{6}$/i.test(a.username); }
function accName(a) { return isInvite(a) && a.email || a.username; }

// Le azioni su un account, tutte in un menu: la riga resta pulita (e col telecomando
// e' una pressione sola per arrivarci)
function accMenu(id) {
  var a = accountOf(id);
  if (!a) return;
  var isMe = a.id === C.user.id, invited = isInvite(a);
  var opts = [{ value: 'accopen', label: 'Apri la scheda (registro, visioni, server…)' }];
  if (!isMe) opts.push({ value: 'accrole', label: a.admin ? 'Rendi base' : 'Rendi amministratore' });
  if (!isMe) opts.push({ value: 'accactive', label: a.disabled ? 'Riattiva' : 'Disattiva' });
  opts.push({ value: 'accemail', label: a.email ? 'Cambia email' : 'Aggiungi email' });
  if (a.must_change && (a.email || a.google)) opts.push({ value: 'acclink', label: 'Copia link di attivazione' });
  if (!isMe) opts.push({ value: 'accreset', label: invited ? 'Rimanda l\'invito' : 'Nuova password provvisoria' });
  if (!isMe) opts.push({ value: 'accremove', label: invited ? 'Annulla invito' : 'Elimina account' });
  openPicker(accName(a), opts, null, function (v) { actions[v](a.id); });
}

async function adminArea() {
  if (!adminHere()) { location.replace('#/settings'); return ''; }
  var tab = cache.adminTab || 'home', d;
  var tabs = '<div class="atabs" role="tablist">' + ADMIN_TABS.map(function (t) {
    return '<button class="atab f' + (t[0] === tab ? ' on' : '') + '" role="tab" aria-selected="' + (t[0] === tab) + '" data-act="admintab" data-arg="' + t[0] + '" data-key="atab-' + t[0] + '">' + esc(t[1]) + '</button>';
  }).join('') + '</div>';
  try {
    var ask = ADMIN_TABS.filter(function (t) { return t[0] === tab; })[0][2];
    d = await cloud('GET', ask + (tab === 'stats' ? ADMST.days : ''));
  } catch (e) {
    return settingsShell('admin', 'Amministrazione', '', tabs + '<div class="panel"><p>' + dot(false) + ' ' + esc(e.message) + '</p></div>');
  }
  var body = '';

  if (tab === 'stats') body = adminStatsHtml(d);
  if (tab === 'home') {
    var n = d.counts;
    // Cosa chiede attenzione: righe gialle che portano dove si sistema
    var todo = [];
    if (n.temp) todo.push(n.temp === 1 ? 'Un account con la password provvisoria' : n.temp + ' account con la password provvisoria');
    if (n.disabled) todo.push(n.disabled === 1 ? 'Un account disattivato' : n.disabled + ' account disattivati');
    var todoHtml = todo.length ? '<div class="atodo">' + todo.map(function (t, k) {
      return '<button class="atodorow f" data-act="admintab" data-arg="users" data-key="atodo-' + k + '"><span class="salic">!</span><span>' + esc(t) + '</span>' + CHEVRON + '</button>';
    }).join('') + '</div>' : '';
    body = '<div class="akpis">' +
        akpi('people', n.users, 'Account', n.admins + (n.admins === 1 ? ' amministratore' : ' amministratori') + ' · ' + n.base + ' base') +
        akpi('active', n.active, 'Attivi', 'negli ultimi 7 giorni') +
        akpi('pcs', n.servers, 'Server', 'pubblicati') +
        akpi('device', n.devices, 'Dispositivi', 'nella rete') +
      '</div>' + todoHtml +
      '<div class="panel asec"><h2>Servizi</h2><dl class="kv">' +
        '<dt>Entra con Google</dt><dd>' + astate(d.services.google, 'Attivo', 'Non configurato') + '</dd>' +
        '<dt>Rete Tailscale di BunkerPlex</dt><dd>' + astate(d.services.tailscale, 'Attiva', 'Non configurata') + '</dd>' +
        '<dt>Accessi aperti</dt><dd class="num">' + n.sessions + '</dd>' +
      '</dl></div>' +
      '<div class="actions"><button class="btn primary f" data-act="admintab" data-arg="users" data-key="adm-invite">Invita una persona</button></div>';
  }

  if (tab === 'users') {
    var list = cache.accounts = d.users;
    var rows = list.map(function (a) {
      var isMe = a.id === C.user.id, invited = isInvite(a), title = accName(a);
      // Lo stato piu' importante in una pastiglia; il resto in una riga piccola
      var status = a.disabled ? '<span class="achip warn">Disattivato</span>'
        : invited ? '<span class="achip warn">Invitato</span>'
        : a.must_change ? '<span class="achip warn">Password provvisoria</span>' : '';
      var meta = [a.last_seen ? 'Ultimo accesso ' + ago(a.last_seen) : (invited ? 'Non ha ancora attivato l\'account' : 'Non è ancora entrato')];
      if (a.email && !invited) meta.push(a.email);
      if (a.google) meta.push(a.google_linked ? 'Google collegato' : 'Google da collegare');
      if (a.servers) meta.push(a.servers + (a.servers === 1 ? ' accesso aperto' : ' accessi aperti'));
      return '<div class="acct urow' + (a.disabled ? ' off' : '') + '">' + face(title, 'mid') +
        '<div class="ptext"><b>' + esc(title) + '</b>' +
          (isMe ? '<span class="achip">Tu</span>' : '') +
          '<span class="achip' + (a.admin ? ' admin' : '') + '">' + (a.admin ? 'Amministratore' : 'Base') + '</span>' + status +
          '<small>' + esc(meta.join(' · ')) + '</small></div>' +
        '<div class="pacts"><a class="btn primary f" href="#/settings/admin/u/' + a.id + '" data-key="accs-' + a.id + '">Scheda</a>' +
          '<button class="btn f" data-act="accmenu" data-arg="' + a.id + '" data-key="accm-' + a.id + '">Gestisci</button></div>' +
        (cache.editEmail === a.id ? '<div class="joined aedit"><input class="field f" id="acmail-' + a.id + '" data-key="acmail-' + a.id + '" type="email" autocapitalize="none" maxlength="120" placeholder="Vuota per toglierla" value="' + esc(a.email || '') + '" data-enter="accemailsave">' +
          '<button class="btn f" data-act="accemailsave" data-arg="' + a.id + '" data-key="acmails-' + a.id + '">Salva</button></div>' : '') +
        '</div>';
    }).join('');
    cache.newAdmin = false;
    body = '<div class="panel asec ainvite"><h2>Invita una persona</h2>' +
        '<p class="anote">' + (auth.reset ? 'Le arriva un link per attivare l\'account' : 'Ti mostro una password provvisoria da comunicare') +
          ': sceglie nome e password (o entra con Google) ed è dentro. Il link puoi anche copiarlo da «Gestisci».</p>' +
        '<div class="inline"><input class="field f" id="agoogle" data-key="agoogle" type="email" autocomplete="off" autocapitalize="none" placeholder="nome@esempio.it" data-enter="acccreate">' +
          '<button class="btn primary f" data-act="acccreate" data-key="acccreate">Manda l\'invito</button></div>' +
        '<button class="setting f" data-act="accadmin" data-key="accadmin">Ruolo<small id="accadminv">Base</small></button></div>' +
      asection(list.length + ' account',
        '<b>Base</b> guarda e gestisce le sue cose; <b>Amministratore</b> gestisce tutta BunkerPlex. Un account disattivato non entra più finché non lo riattivi.',
        rows, 'Nessun account.');
  }

  if (tab === 'access') {
    body = asection('Accessi degli account', 'App, TV, browser e server in cui un account è entrato. Chiudendone uno, lì si deve rientrare.', d.sessions.map(function (x) {
      return '<div class="acct">' + face(x.username, 'mid') + '<div class="ptext"><b>' + esc(x.username) + '</b><span class="pill">' + (UKIND[x.kind] || 'Server') + '</span>' +
        '<small>' + (x.device ? esc(x.device) + ' · ' : '') + 'entrato il ' + when(x.created) + ' · ultimo uso ' + ago(x.last_seen) + '</small></div>' +
        '<div class="pacts">' + sessBtn(x) + '</div></div>';
    }).join(''), 'Nessun accesso aperto.');
  }

  if (tab === 'net') {
    var srvRows = d.servers.map(function (x) {
      return '<div class="acct"><div class="ptext"><b>' + esc(x.name || x.sid) + '</b><span class="pill">' + esc(x.username) + '</span>' +
        (x.friends ? '<span class="pill">Condiviso con tutti</span>' : '<span class="pill">Solo i suoi PC</span>') +
        '<small>' + [x.url, x.lan && 'in casa ' + x.lan, 'aggiornato ' + ago(x.t)].filter(Boolean).map(esc).join(' · ') + '</small></div>' +
        '<div class="pacts"><button class="btn danger f" data-act="admsrv" data-arg="' + x.user_id + ':' + esc(x.sid) + '" data-key="asrv-' + esc(x.sid) + '-' + x.user_id + '">Togli dalla rubrica</button></div></div>';
    }).join('');
    var devRows = d.devices.map(function (x) {
      return '<div class="acct"><div class="ptext"><b>' + esc(x.label || x.host) + '</b><span class="pill">' + esc(x.username || '—') + '</span>' +
        '<span class="pill">' + (x.kind === 'app' ? 'App' : 'PC') + '</span><small>' + esc(x.host) + ' · entrato ' + ago(x.t) + '</small></div></div>';
    }).join('');
    body = asection('Server pubblicati', 'I server che si fanno trovare da tutti gli altri account o dagli altri PC dello stesso account.', srvRows, 'Nessuno.') +
      asection('Dispositivi nella rete', 'PC e app entrati nella rete Tailscale di BunkerPlex (al massimo 4 per account).', devRows, 'Nessuno.');
  }

  return settingsShell('admin', 'Amministrazione', 'Gestisci tutta BunkerPlex. Sei <b>amministratore</b>.', tabs + body);
}

// L'accesso che si sta usando non si chiude da qui
function sessBtn(x) {
  return x.here ? '<span class="achip ok">Questo dispositivo</span>'
    : '<button class="btn danger f" data-act="admsess" data-arg="' + x.id + '" data-key="asess-' + x.id + '">Chiudi</button>';
}

// Amministrazione → Utenti → scheda di un account: tutto quello che serve per gestirlo
var ULOG = { login: ['Entrato', 'ok'], login_fail: ['Password sbagliata', 'warn'], locked: ['Bloccato', 'warn'],
  logout: ['Uscito', ''], password: ['Password', ''], admin: ['Amministrazione', 'admin'] };

var UKIND = { server: 'Server', pwa: 'App web', tv: 'TV', app: 'App', browser: 'Browser' };
function ustamp(sec) {
  if (!sec) return '—';
  return new Date(sec * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function uhours(secs) {
  var h = secs / 3600;
  return h >= 10 ? Math.round(h) + ' h' : h >= 1 ? fmtDec(h) + ' h' : Math.round(secs / 60) + ' min';
}
function uline(title, pills, small, act) {
  return '<div class="acct"><div class="ptext"><b>' + esc(title) + '</b>' + (pills || []).map(function (p) {
    return '<span class="pill' + (p[1] ? ' ' + p[1] : '') + '">' + esc(p[0]) + '</span>';
  }).join('') + (small ? '<small>' + esc(small) + '</small>' : '') + '</div>' + (act ? '<div class="pacts">' + act + '</div>' : '') + '</div>';
}
function uwatchTitle(w) {
  if (w.kind === 'episode' && w.show) return w.show + (w.season != null ? ' · S' + w.season + 'E' + w.episode : '') + (w.title && w.title !== w.show ? ' · ' + w.title : '');
  return w.title || w.k;
}

async function adminUserPage(id) {
  if (!adminHere()) { location.replace('#/settings'); return ''; }
  var d;
  try {
    var res = await Promise.all([cloud('GET', '/admin/users/' + id + '/detail'), cloud('GET', '/admin/users')]);
    d = res[0];
    cache.accounts = res[1].users;
  } catch (e) {
    return settingsShell('admin', 'Utente', '', '<div class="panel"><p>' + dot(false) + ' ' + esc(e.message) + '</p></div>' +
      '<div class="actions"><a class="btn f" href="#/settings/admin" data-key="ub-back">Torna agli utenti</a></div>');
  }
  cache.adminTab = 'users';
  cache.udetail = d;
  var u = d.user, isMe = u.id === C.user.id;
  var title = u.invited ? (u.email || u.username) : u.username;
  var chips = (isMe ? '<span class="achip">Tu</span>' : '') +
    '<span class="achip' + (u.admin ? ' admin' : '') + '">' + (u.admin ? 'Amministratore' : 'Base') + '</span>' +
    (u.disabled ? '<span class="achip warn">Disattivato</span>' : u.invited ? '<span class="achip warn">Invitato</span>'
      : u.must_change ? '<span class="achip warn">Password provvisoria</span>' : '<span class="achip ok">Attivo</span>') +
    (u.locked_until ? '<span class="achip warn">Bloccato per password sbagliate</span>' : '');
  var lastLogin = (d.log.filter(function (x) { return x.ev === 'login'; })[0] || {}).t || 0;
  var lastSeen = d.sessions.reduce(function (m, x) { return Math.max(m, x.last_seen || 0); }, 0);
  var head = '<div class="panel asec uhead">' + face(title, 'big', u.avatar) + '<div class="ptext"><b class="uname">' + esc(title) + '</b>' + chips +
    (u.bio ? '<small>«' + esc(u.bio) + '»</small>' : '') + '</div></div>';

  var info = '<div class="panel asec"><h2>Account</h2><dl class="kv">' +
    '<dt>Email</dt><dd>' + esc(u.email || '—') + '</dd>' +
    '<dt>Google</dt><dd>' + esc(u.google ? u.google + (u.google_linked ? ' (collegato)' : ' (da collegare)') : '—') + '</dd>' +
    '<dt>Creato il</dt><dd>' + ustamp(u.created) + '</dd>' +
    '<dt>Ultimo ingresso</dt><dd>' + (lastLogin ? ustamp(lastLogin) : '—') + '</dd>' +
    '<dt>Ultima attività</dt><dd>' + (lastSeen ? ago(lastSeen) : '—') + '</dd>' +
    '<dt>Verifica in due passaggi</dt><dd>' + astate(u.totp, 'Attiva', 'Spenta') + (u.totp_trusted ? ' <small>' + u.totp_trusted + ' dispositivi ricordati</small>' : '') + '</dd>' +
    '<dt>Entra solo con Google</dt><dd>' + (u.no_password ? 'Sì' : 'No') + '</dd>' +
    '<dt>Mostra cosa guarda</dt><dd>' + astate(u.share_activity, 'Sì', 'No') + '</dd>' +
    (u.fails ? '<dt>Password sbagliate di fila</dt><dd class="num">' + u.fails + '</dd>' : '') +
    '</dl>' +
    (cache.editEmail === u.id ? '<div class="joined aedit"><input class="field f" id="acmail-' + u.id + '" data-key="acmail-' + u.id + '" type="email" autocapitalize="none" maxlength="120" placeholder="Vuota per toglierla" value="' + esc(u.email || '') + '" data-enter="accemailsave">' +
      '<button class="btn f" data-act="accemailsave" data-arg="' + u.id + '" data-key="acmails-' + u.id + '">Salva</button></div>' : '') +
    '</div>';

  var w = d.watch;
  var kpis = '<div class="akpis">' +
    akpi('active', uhours(w.secs), 'Guardato', w.first ? 'dal ' + new Date(w.first).toLocaleDateString('it-IT') : 'ancora niente') +
    akpi('catalog', w.movies, 'Film finiti', w.episodes + ' episodi finiti') +
    akpi('device', d.sessions.length, 'Accessi aperti', d.devices.push.length + ' con le notifiche') +
    akpi('pcs', d.servers.length, 'Server suoi', d.servers.filter(function (x) { return x.online; }).length + ' accesi adesso') + '</div>';

  var acts = [];
  if (!isMe) acts.push('<button class="btn f" data-act="accrole" data-arg="' + u.id + '" data-key="ua-role">' + (u.admin ? 'Rendi base' : 'Rendi amministratore') + '</button>');
  if (!isMe) acts.push('<button class="btn f" data-act="accactive" data-arg="' + u.id + '" data-key="ua-active">' + (u.disabled ? 'Riattiva' : 'Disattiva') + '</button>');
  acts.push('<button class="btn f" data-act="accemail" data-arg="' + u.id + '" data-key="ua-email">' + (u.email ? 'Cambia email' : 'Aggiungi email') + '</button>');
  if (!isMe) acts.push('<button class="btn f" data-act="accreset" data-arg="' + u.id + '" data-key="ua-reset">' + (u.invited ? 'Rimanda l\'invito' : 'Nuova password provvisoria') + '</button>');
  if (u.must_change && (u.email || u.google)) acts.push('<button class="btn f" data-act="acclink" data-arg="' + u.id + '" data-key="ua-link">Copia link di attivazione</button>');
  if (!isMe && d.sessions.length) acts.push('<button class="btn f" data-act="ulogoutall" data-arg="' + u.id + '" data-key="ua-out">Esci ovunque</button>');
  if (u.totp) acts.push('<button class="btn f" data-act="utotpoff" data-arg="' + u.id + '" data-key="ua-totp">Spegni verifica in due passaggi</button>');
  var actions = '<div class="panel asec"><h2>Gestisci</h2><div class="actions uacts">' + acts.join('') + '</div></div>';

  // Registro: i primi 40, poi «Mostra tutto»
  var logAll = cache.ulogAll === u.id;
  var logRows = d.log.slice(0, logAll ? d.log.length : 40).map(function (x) {
    var l = ULOG[x.ev] || [x.ev, ''];
    return '<div class="ulog"><span class="ulogt">' + ustamp(x.t) + '</span><span class="pill ' + l[1] + '">' + esc(l[0]) + '</span>' +
      '<span class="ulogd">' + esc(x.detail || '') + '</span><small>' + esc([x.place, x.ip].filter(Boolean).join(' · ')) + '</small></div>';
  }).join('');
  var log = '<div class="panel asec"><h2>Registro<small> · ' + d.log.length + (d.log.length >= 300 ? '+' : '') + '</small></h2>' +
    '<p class="anote">Ingressi, password sbagliate, uscite e azioni dell\'amministratore, con la rete da cui arrivano (spesso è la casa del server da cui entra). Si tiene da metà dicembre 2026.</p>' +
    (logRows ? '<div class="ulogs">' + logRows + '</div>' : '<p class="aempty">Ancora niente.</p>') +
    (!logAll && d.log.length > 40 ? '<div class="actions"><button class="btn f" data-act="ulogall" data-arg="' + u.id + '" data-key="ua-logall">Mostra tutto</button></div>' : '') + '</div>';

  var sess = d.sessions.map(function (x) {
    return uline(x.device || 'Dispositivo', [[UKIND[x.kind] || 'Server']], 'Entrato il ' + ustamp(x.created) + ' · ultimo uso ' + ago(x.last_seen), sessBtn(x));
  }).join('');

  var dv = d.devices;
  var devs = dv.network.map(function (x) { return uline(x.label || x.host, [['Rete BunkerPlex'], [x.kind === 'pc' ? 'PC' : 'App']], x.host + ' · entrato ' + ago(x.t)); }).join('') +
    dv.push.map(function (x) { return uline(x.label || 'Dispositivo', [['Notifiche'], [deviceLabel(x.kind)]], 'Dal ' + when(x.created) + (x.last_seen ? ' · visto ' + ago(x.last_seen) : '')); }).join('') +
    dv.cast.map(function (x) { return uline(x.name, [['TV per Trasmetti']], 'Vista ' + ago(x.t)); }).join('') +
    dv.samsung.map(function (x) { return uline(x.name || x.model || 'Samsung', [['TV Samsung']], (x.model || '') + ' · ' + ago(x.t)); }).join('');

  var srvs = d.servers.map(function (x) {
    var pills = [[x.online ? 'Acceso' : 'Spento', x.online ? '' : 'warn']];
    if (x.shared !== null) pills.push([x.shared ? 'Condiviso con tutti' : 'Non condiviso']);
    if (x.disk_low) pills.push(['Disco quasi pieno', 'warn']);
    return uline(x.name, pills, [x.version ? 'Versione ' + x.version : '', 'adottato il ' + when(x.created), x.last_seen ? 'ultimo segnale ' + ago(x.last_seen) : ''].filter(Boolean).join(' · '));
  }).join('') + d.published.map(function (x) {
    return uline(x.name || x.sid, [['Solo in rubrica']], x.url + ' · ' + ago(x.t),
      '<button class="btn danger f" data-act="admsrv" data-arg="' + u.id + ':' + esc(x.sid) + '" data-key="up-' + esc(x.sid) + '">Togli</button>');
  }).join('');

  var nowW = d.watching.map(function (a) {
    return a.items.map(function (it) {
      var t = it.show ? it.show + (it.season != null ? ' · S' + it.season + 'E' + it.episode : '') : it.title;
      return uline(t || 'Titolo', [[it.paused ? 'In pausa' : 'In onda', it.paused ? 'warn' : ''], [a.server]],
        (it.duration ? fmtTime(it.position || 0) + ' di ' + fmtTime(it.duration) + ' · ' : '') + ago(a.t));
    }).join('');
  }).join('');

  var seen = w.recent.map(function (x) {
    return uline(uwatchTitle(x), [[x.kind === 'movie' ? 'Film' : 'Episodio'], x.done ? ['Finito'] : null].filter(Boolean),
      new Date(x.day).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' }) + ' alle ' + x.hour + ':00 · ' + uhours(x.secs));
  }).join('');

  var lib = d.library;
  var libHtml = '<div class="panel asec"><h2>Visti e liste</h2><dl class="kv">' +
    '<dt>Titoli visti</dt><dd class="num">' + lib.seen + '</dd>' +
    '<dt>Iniziati</dt><dd class="num">' + lib.started + '</dd>' +
    '<dt>In «Da vedere»</dt><dd class="num">' + lib.watchlist + '</dd>' +
    (lib.profile_items ? '<dt>Righe dei profili</dt><dd class="num">' + lib.profile_items + '</dd>' : '') +
    lib.lists.map(function (l) { return '<dt>Lista «' + esc(l.name) + '»</dt><dd class="num">' + l.n + '</dd>'; }).join('') +
    '<dt>Profili «Chi guarda?»</dt><dd>' + (d.profiles.length ? esc(d.profiles.map(function (p) { return p.name || 'Principale'; }).join(', ')) : 'Solo il principale') + '</dd>' +
    '<dt>Backup dei suoi server</dt><dd>' + (d.backups.n ? d.backups.n + ' · ultimo ' + ago(d.backups.last) : '—') + '</dd>' +
    '</dl></div>';

  var STATE = { open: 'Aperta', done: 'Aggiunto', no: 'Rifiutata' };
  var reqs = d.requests.sent.map(function (r) { return uline(r.title || r.k, [['Chiesta a tutti' + (r.who ? ' · inserita da ' + r.who : '')], [STATE[r.state] || r.state, r.state === 'open' ? 'warn' : '']], ustamp(r.created)); }).join('') +
    d.requests.received.map(function (r) { return uline(r.title || r.k, [['Presa in carico · chiesta da ' + (r.who || '—')], [STATE[r.state] || r.state, r.state === 'open' ? 'warn' : '']], ustamp(r.created)); }).join('');

  var nots = d.notices.map(function (n) { return uline(n.title || n.kind || 'Avviso', [[n.kind || 'avviso']], ustamp(n.t) + (n.body ? ' · ' + String(n.body).slice(0, 120) : '')); }).join('');

  var danger = '';
  if (!isMe) {
    var ask = cache.udel === u.id;
    danger = '<div class="panel asec udanger"><h2>' + (u.invited ? 'Annulla l\'invito' : 'Elimina l\'account') + '</h2>' +
      (u.invited ? '<p class="anote">L\'invito non vale più e l\'email si può invitare di nuovo.</p>'
        : '<p class="anote">Si cancella <b>tutto</b>, per sempre: accessi su ogni dispositivo, profili, visti e ripresa, liste, statistiche, richieste, avvisi, foto e registro. ' +
          (d.servers.length ? 'I suoi <b>' + d.servers.length + ' server</b> vengono scollegati: tornano alla pagina di adozione e chi è davanti al PC li può adottare (i video restano lì). ' : '') +
          'Non si può annullare.</p>') +
      (ask && !u.invited ? '<label class="flabel" for="udelname">Per confermare scrivi <b>' + esc(u.username) + '</b></label>' +
          '<div class="joined"><input class="field f" id="udelname" data-key="udelname" autocomplete="off" autocapitalize="none" data-enter="udelgo">' +
          '<button class="btn danger f" data-act="udelgo" data-arg="' + u.id + '" data-key="udelgo">Elimina per sempre</button></div>'
        : '<div class="actions"><button class="btn danger f" data-act="udelask" data-arg="' + u.id + '" data-key="udelask">' + (u.invited ? 'Annulla invito' : 'Elimina account…') + '</button></div>') +
      '</div>';
  }

  var body = '<div class="actions"><a class="btn f" href="#/settings/admin" data-key="ub-back">‹ Tutti gli utenti</a>' +
    '<a class="btn primary f" href="#/stats/' + id + '" data-key="ub-stats">Statistiche</a></div>' +
    head + kpis + actions + info +
    (nowW ? asection('Sta guardando adesso', '', nowW) : '') +
    log +
    asection('Accessi aperti', 'App, TV, browser e server in cui è entrato. Chiudendone uno, lì si deve rientrare.', sess, 'Nessun accesso aperto.') +
    asection('Dispositivi', 'Nella rete di BunkerPlex, con le notifiche, TV per Trasmetti.', devs, 'Nessuno.') +
    asection('Server', 'I server che ha adottato (e quelli solo nella sua rubrica).', srvs, 'Nessun server: guarda quelli degli altri.') +
    asection('Visioni recenti', 'Ora per ora, dalle statistiche (le ultime 150 righe).', seen, 'Nessuna visione registrata.') +
    libHtml +
    asection('Richieste', '', reqs, 'Nessuna richiesta.') +
    asection('Avvisi ricevuti', 'Gli ultimi 60.', nots, 'Nessun avviso.') +
    danger;
  return settingsShell('admin', title, 'Scheda dell\'utente · tutto quello che serve per gestirlo.', body);
}

Object.assign(actions, {
  regenpass: function () {
    var input = document.getElementById('apass');
    if (input) input.value = tempPassword();
  },
  accadmin: function () {
    cache.newAdmin = !cache.newAdmin;
    var v = document.getElementById('accadminv');
    if (v) v.textContent = cache.newAdmin ? 'Amministratore' : 'Base';
  },
  admintab: function (tab) { cache.adminTab = tab; render(); },
  accrole: function (id) {
    var a = accountOf(id);
    if (!a) return;
    var to = a.admin ? 'base' : 'admin', who = accName(a);
    confirmBox(to === 'admin' ? 'Rendere «' + who + '» amministratore? Potrà gestire tutta BunkerPlex.'
      : 'Rendere «' + who + '» un utente base? Non potrà più gestire BunkerPlex.', 'Sì, cambia ruolo', function () {
      cloud('PUT', '/admin/users/' + a.id + '/role', { role: to }).then(function () {
        toast(who + (to === 'admin' ? ' ora è amministratore' : ' ora è un utente base')); render();
      }, function (e) { toast(e.message); });
    });
  },
  accactive: function (id) {
    var a = accountOf(id);
    if (!a) return;
    var go = function () {
      cloud('PUT', '/admin/users/' + a.id + '/active', { active: !!a.disabled }).then(function () {
        toast(accName(a) + (a.disabled ? ' è di nuovo attivo' : ' è disattivato')); render();
      }, function (e) { toast(e.message); });
    };
    if (a.disabled) go();
    else confirmBox('Disattivare «' + accName(a) + '»? Entro pochi minuti esce da tutti i server, e non può rientrare finché non lo riattivi.', 'Sì, disattiva', go);
  },
  accemail: function (id) {
    var a = accountOf(id);
    if (!a) return;
    cache.editEmail = cache.editEmail === a.id ? null : a.id;
    render();
  },
  accemailsave: function (id) {
    id = id || cache.editEmail;
    cloud('PUT', '/admin/users/' + id + '/email', { email: fieldValue('acmail-' + id).trim() }).then(function () {
      cache.editEmail = null; toast('Email salvata'); render();
    }, function (e) { toast(e.message); });
  },
  admsess: function (id) {
    confirmBox('Chiudere questo accesso? Su quel dispositivo si dovrà rientrare.', 'Sì, chiudi', function () {
      cloud('DELETE', '/admin/sessions/' + id).then(function () { toast('Accesso chiuso'); render(); }, function (e) { toast(e.message); });
    });
  },
  admsrv: function (arg) {
    var p = arg.split(':');
    confirmBox('Togliere questo server dalla rubrica? Se è acceso si ripubblica da solo.', 'Sì, togli', function () {
      cloud('DELETE', '/admin/servers/' + p[0] + '/' + encodeURIComponent(p[1])).then(function () { toast('Tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  // Invito: l'account nasce con un nome provvisorio, la persona sceglie il suo al primo accesso
  acccreate: async function () {
    var email = fieldValue('agoogle').trim(), pass = tempPassword();
    var name = 'invito-' + ('00000' + Math.floor(Math.random() * 0x1000000).toString(16)).slice(-6);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Scrivi l\'email della persona da invitare'); return; }
    toast('Mando l\'invito…');
    try {
      var r = await cloud('POST', '/admin/users', { username: name, verifier: await cVerifier(name, pass), email: email, password: pass, admin: !!cache.newAdmin });
      await render();
      if (r.mailed) toast('Invito mandato a ' + email);
      else showSecret('Invito creato', email, pass, 'Email');
    } catch (e) { toast(e.message); }
  },
  accreset: function (id) {
    var a = accountOf(id);
    if (!a) return;
    var invited = isInvite(a), who = accName(a);
    confirmBox(invited ? 'Rimandare l\'invito a ' + who + ' con una nuova password provvisoria?'
      : 'Dare a «' + a.username + '» una nuova password provvisoria? Uscirà da tutti i dispositivi.', invited ? 'Sì, rimanda' : 'Sì, nuova password', async function () {
      var pass = tempPassword();
      try {
        var r = await cloud('POST', '/admin/users/' + a.id + '/password', { verifier: await cVerifier(a.username, pass), password: pass });
        await render();
        if (r.mailed) toast('Password provvisoria mandata a ' + (a.email || a.google));
        else showSecret(invited ? 'Invito' : 'Nuova password provvisoria', who, pass, invited ? 'Email' : 'Nome utente');
      } catch (e) { toast(e.message); }
    });
  },
  accmenu: function (id) { accMenu(id); },
  // Il link di attivazione da mandare a mano (WhatsApp, messaggio...)
  acclink: function (id) {
    cloud('POST', '/admin/users/' + id + '/link', {}).then(function (r) {
      return copyText(r.link).then(function (ok) {
        toast(ok ? 'Link copiato: mandalo alla persona (vale 14 giorni)' : 'Non riesco a copiare: ' + r.link);
      });
    }, function (e) { toast(e.message); });
  },
  accremove: function (id) {
    // Eliminare si fa dalla scheda, scrivendo il nome dell'account
    cache.udel = Number(id);
    location.hash = '#/settings/admin/u/' + id;
  },
  accopen: function (id) { location.hash = '#/settings/admin/u/' + id; },
  ulogall: function (id) { cache.ulogAll = Number(id); render(); },
  udelask: function (id) {
    var d = cache.udetail;
    if (d && d.user.invited) {
      confirmBox('Annullare l\'invito a ' + (d.user.email || d.user.username) + '?', 'Sì, annulla', function () { actions.udelgo(id); });
      return;
    }
    cache.udel = Number(id); render();
    setTimeout(function () { var el = document.getElementById('udelname'); if (el) el.focus(); }, 50);
  },
  udelgo: function (id) {
    var d = cache.udetail;
    id = id || (d && d.user.id);
    if (!d || String(d.user.id) !== String(id)) return;
    var typed = d.user.invited ? '' : fieldValue('udelname').trim();
    if (!d.user.invited && typed.toLowerCase() !== d.user.username.toLowerCase()) { toast('Scrivi esattamente «' + d.user.username + '» per confermare'); return; }
    var q = typed ? '?confirm=' + encodeURIComponent(typed) : '';
    cloud('DELETE', '/admin/users/' + id + q).then(function (r) {
      cache.udel = null; cache.udetail = null; cache.accounts = null;
      toast(d.user.invited ? 'Invito annullato' : 'Account eliminato' + (r && r.servers ? ': ' + r.servers + ' server scollegati' : ''));
      location.hash = '#/settings/admin';
    }, function (e) { toast(e.message); });
  },
  ulogoutall: function (id) {
    confirmBox('Chiudere tutti gli accessi di questo account? Dovrà rientrare con la password su ogni dispositivo.', 'Sì, esci ovunque', function () {
      cloud('POST', '/admin/users/' + id + '/logout-all', {}).then(function (r) {
        toast('Accessi chiusi: ' + (r.closed || 0)); render();
      }, function (e) { toast(e.message); });
    });
  },
  utotpoff: function (id) {
    confirmBox('Spegnere la verifica in due passaggi? Per entrare basterà la password (utile se ha perso il telefono).', 'Sì, spegni', function () {
      cloud('DELETE', '/admin/users/' + id + '/totp').then(function () { toast('Verifica in due passaggi spenta'); render(); },
        function (e) { toast(e.message); });
    });
  }
});
