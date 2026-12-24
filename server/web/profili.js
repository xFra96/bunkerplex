// ---------------------------------------------------------------- Profili dell'account
// Come Netflix: un account ha fino a 6 profili (il principale, id 0, e fino a 5 aggiunti),
// ognuno con visti, ripresa e liste suoi, avatar, colore e PIN facoltativo. Con l'account i profili
// stanno nel servizio account e sono gli stessi su ogni server, TV e telefono (stessi id).
// Si sceglie in «Chi guarda?», sempre dopo essere entrati con l'account: nella PWA
// centrale con i profili del servizio (POST /profiles/:id/open da' un biglietto che si
// passa ai server, vedi cWhoOpen), servita dal server con /api/profiles.
// Ogni dispositivo ricorda il suo finche' non si cambia o si esce.
var MAX_PROFILES = 6;
var PROFILE_AVATARS = { cat: '🐱', fox: '🦊', panda: '🐼', frog: '🐸', lion: '🦁', penguin: '🐧', octopus: '🐙',
  unicorn: '🦄', rocket: '🚀', ball: '⚽', game: '🎮', film: '🎬' };
var PROFILE_COLORS = ['#e50914', '#f5a623', '#2ecc71', '#1abc9c', '#3498db', '#9b59b6', '#e84393', '#7f8c8d'];
var LOCK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
var PEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>';

// Il volto di un profilo: l'avatar (emoji) o l'iniziale, sul suo colore o sulla tinta del nome
function pface(p, cls) {
  var emo = PROFILE_AVATARS[p.avatar] || '';
  var col = PROFILE_COLORS.indexOf(p.color) >= 0 ? p.color : '';
  return '<i class="uface' + (cls ? ' ' + cls : '') + (emo ? ' emo' : '') + (col ? ' pc' : '') + '" style="--h:' + hue(p.name) +
    (col ? ';--pc:' + col : '') + '" aria-hidden="true">' + (emo || esc(personInitial(p.name))) + '</i>';
}

// I profili: nella PWA centrale quelli del servizio (se raggiungibile), se no quelli del server
function profList() {
  if (CENTRAL && C.profiles) return C.profiles;
  var u = auth && auth.user;
  return (u && u.watchers) || [];
}

// Il profilo scelto (id; null = ancora da scegliere)
function profCur() {
  if (CENTRAL && C.profiles) return C.pid;
  var u = auth && auth.user;
  return u ? u.watcher : null;
}

function profById(id) {
  if (id === null || id === undefined) return null;
  return profList().filter(function (p) { return String(p.id) === String(id); })[0] || null;
}

function curProfile() { return profById(profCur()); }

function hasWatchers() { return profList().length > 1; }

// Aggiungere, cambiare, togliere profili: mai da ospite
function canManageProfiles() {
  if (CENTRAL && C.profiles) return true;
  var u = auth && auth.user;
  return !!(u && !u.guest);
}

// Servita dal server: con piu' profili (o uno solo con il PIN) si chiede finche' la
// sessione di questo dispositivo non ha un profilo; poi resta, anche chiudendo l'app
function needWatcher() {
  if (CENTRAL && C.profiles) return false;
  var u = auth && auth.user, list = profList();
  if (!u || !list.length) return false;
  if (list.length === 1 && !list[0].pin) return false;
  return u.watcher === null || u.watcher === undefined;
}

function watcherName() {
  var p = curProfile();
  if (p) return p.name;
  var u = auth && auth.user;
  return u ? u.name : (C.user && C.user.username) || '';
}

function whoPage() {
  var list = profList(), cur = profCur(), ask = cache.pinAsk;
  var askP = ask ? profById(ask.id) : null;
  if (askP) return pinPage(askP, ask.err);
  cache.pinAsk = null;
  var chosen = !!profById(cur);
  var cards = list.map(function (p, n) {
    var me = chosen && String(p.id) === String(cur);
    return '<button class="profile f' + (me ? ' on' : '') + '"' + (me || (!chosen && n === 0) ? ' data-autofocus' : '') +
      ' data-act="watcher" data-arg="' + p.id + '" data-key="watch-' + p.id + '"' +
      ' aria-label="' + esc(p.name + (p.pin ? ', con PIN' : '') + '') + '">' +
      '<i class="pfwrap">' + pface(p, 'big') + (p.pin ? '<i class="plock">' + LOCK_ICON + '</i>' : '') + '</i>' +
      '<span>' + esc(p.name) + '</span></button>';
  }).join('');
  var need = CENTRAL && C.profiles ? cNeedWho() : needWatcher();
  // Nella PWA centrale il server si sceglie dopo il profilo
  var server = CENTRAL && !need;
  return authShell('<h1>Chi guarda?</h1><p class="authsub">Ognuno ha i suoi visti, la sua ripresa e la sua lista</p>' +
    '<div class="profiles whopick">' + cards + '</div>' +
    '<div class="authrow">' +
      (canManageProfiles() ? '<a class="authlink f" href="#/profili" data-key="watch-manage">Gestisci profili</a>' : '') +
      (need ? '' : '<a class="authlink f" href="#/home" data-key="watch-back">Indietro</a>') +
      (server ? '<a class="authlink f" href="#/server" data-key="watch-server">Cambia server</a>' : '') +
      '<button class="authlink f" data-act="logout" data-key="watch-logout">Esci</button></div>', 'xwide');
}

// Il PIN di un profilo: campo (tastiera del telefono o del PC) e tastierino per il telecomando
function pinPage(p, err) {
  var pad = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'].map(function (k) {
    if (k === 'ok') return '<button class="f pinok" data-act="pinok" data-key="pin-ok">OK</button>';
    if (k === 'del') return '<button class="f" data-act="pinkey" data-arg="del" data-key="pin-del" aria-label="Cancella">⌫</button>';
    return '<button class="f"' + (TVLOOK && k === '1' ? ' data-autofocus' : '') + ' data-act="pinkey" data-arg="' + k + '" data-key="pin-' + k + '">' + k + '</button>';
  }).join('');
  return { html: authShell('<div class="pinhead"><i class="pfwrap">' + pface(p, 'big') + '<i class="plock">' + LOCK_ICON + '</i></i></div>' +
    '<h1>' + esc(p.name) + '</h1>' +
    '<p class="authsub">' + (err ? '<span class="nodot">' + esc(err) + '</span>' : 'Scrivi il PIN del profilo') + '</p>' +
    '<input class="field f num pinfield" id="pin" data-key="pin"' + (TVLOOK ? '' : ' data-autofocus') +
      ' type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" data-enter="pinok" aria-label="PIN di 4 cifre">' +
    '<div class="pinpad">' + pad + '</div>' +
    '<button class="authlink f" data-act="pincancel" data-key="pin-cancel">Annulla</button>'),
    mount: function () {
      var input = document.getElementById('pin');
      if (!input) return;
      input.value = '';
      // Alla quarta cifra si prova da solo
      input.addEventListener('input', function () {
        var v = input.value.replace(/\D/g, '').slice(0, 4);
        if (v !== input.value) input.value = v;
        if (v.length === 4) actions.pinok();
      });
    } };
}

// Sceglie il profilo (con il PIN, se ne ha uno). Errori: 412 serve il PIN, 401 sbagliato,
// 429 troppi tentativi (5 minuti)
function whoChoose(id, pin) {
  var p = profById(id);
  if (!p) return;
  if (p.pin && !pin) { cache.pinAsk = { id: p.id, err: '' }; render(); return; }
  if (whoChoose.busy) return;             // il PIN parte da solo alla quarta cifra
  whoChoose.busy = true;
  var cloudSide = CENTRAL && C.profiles;
  var go = cloudSide ? cWhoOpen(p.id, pin)
    : post('/profiles/select', pin ? { id: p.id, pin: pin } : { id: p.id }).then(watcherChanged);
  return go.then(function () {
    whoChoose.busy = false;
    cache.pinAsk = null;
    toast('Ciao ' + p.name);
    if (location.hash === '#/home') render(); else location.replace('#/home');
  }, function (e) {
    whoChoose.busy = false;
    if (e.status === 412 || e.status === 401 || e.status === 429) {
      var err = e.status === 412 ? '' : e.status === 429 ? 'Troppi PIN sbagliati: riprova tra qualche minuto' : (e.message || 'PIN sbagliato');
      cache.pinAsk = { id: p.id, err: err };
      if (err) toast(err);
      render().then(function () {
        var i = document.getElementById('pin');
        if (i) { i.value = ''; if (!TVLOOK) i.focus(); }
      });
      return;
    }
    toast(e.message);
    if (!cloudSide) loadAuth().then(render);
  });
}

// «Gestisci profili»: i volti con la matita; uno si apre per cambiarlo
function profilesManagePage() {
  if (cache.pEdit) return profileEditPage(cache.pEdit);
  var list = profList();
  var cards = list.map(function (p, n) {
    return '<button class="profile f"' + (n === 0 ? ' data-autofocus' : '') + ' data-act="pedit" data-arg="' + p.id + '" data-key="pman-' + p.id + '"' +
      ' aria-label="Modifica ' + esc(p.name) + '">' +
      '<i class="pfwrap">' + pface(p, 'big') + '<i class="ppen">' + PEN_ICON + '</i>' + (p.pin ? '<i class="plock">' + LOCK_ICON + '</i>' : '') + '</i>' +
      '<span>' + esc(p.name) + '</span>' + (p.main ? '<em class="pmain">Principale</em>' : '') + '</button>';
  }).join('');
  if (list.length < MAX_PROFILES) {
    cards += '<button class="profile addp f" data-act="pnew" data-key="pman-new"><i class="pfwrap"><i class="uface big">' + PLUS_ICON + '</i></i>' +
      '<span>Aggiungi profilo</span></button>';
  }
  var linked = (CENTRAL && C.profiles) || (auth && auth.user && auth.user.linked);
  return authShell('<h1>Gestisci profili</h1><p class="authsub">' +
      (linked ? 'I profili sono del tuo account: valgono su ogni server, TV e telefono.' : 'Senza account i profili restano su questo PC.') +
      ' Al massimo ' + MAX_PROFILES + '.</p>' +
    '<div class="profiles whopick">' + cards + '</div>' +
    '<div class="authrow"><a class="authlink f" href="' + (hasWatchers() ? '#/chi' : '#/home') + '" data-key="pman-done">Fatto</a></div>', 'xwide');
}

// Un profilo da creare (id null) o da cambiare: nome, avatar, colore, PIN
function profileEditPage(ed) {
  // Il PIN si controlla nel servizio account: senza account non c'e'
  var linked = (CENTRAL && C.profiles) || (auth && auth.user && auth.user.linked);
  var avatars = [''].concat(Object.keys(PROFILE_AVATARS)).map(function (k) {
    return '<button class="pav f' + (ed.avatar === k ? ' on' : '') + '" data-act="pavatar" data-arg="' + k + '" data-key="pav-' + (k || 'none') + '"' +
      ' aria-pressed="' + (ed.avatar === k) + '" aria-label="' + (k ? 'Avatar ' + k : 'Iniziale del nome') + '">' +
      (k ? PROFILE_AVATARS[k] : '<b>' + esc(personInitial(ed.name || '?')) + '</b>') + '</button>';
  }).join('');
  var colors = [''].concat(PROFILE_COLORS).map(function (c) {
    return '<button class="pcol f' + (ed.color === c ? ' on' : '') + '" style="--pc:' + (c || 'hsl(' + hue(ed.name || '?') + ' 26% 30%)') + '"' +
      ' data-act="pcolor" data-arg="' + c + '" data-key="pcol-' + (c ? c.slice(1) : 'auto') + '"' +
      ' aria-pressed="' + (ed.color === c) + '" aria-label="' + (c ? 'Colore ' + c : 'Tinta dal nome') + '"></button>';
  }).join('');
  var pin = '';
  if (linked) {
    pin = '<p class="flabel">PIN</p><p class="pnote">' +
        (ed.pinOp === 'del' ? 'Il PIN si toglie quando salvi.' : ed.pin ? 'Per aprire questo profilo serve un PIN di 4 cifre.'
          : 'Nessun PIN: chi usa l\'account apre il profilo con un tocco.') + '</p>' +
      (ed.pinOp === 'set' ? '<div class="pinnew">' +
        '<input class="field f num" id="pfpin" data-key="pfpin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" placeholder="PIN nuovo (4 cifre)" value="' + esc(ed.pin1 || '') + '">' +
        '<input class="field f num" id="pfpin2" data-key="pfpin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" data-enter="psave" placeholder="Ripeti il PIN" value="' + esc(ed.pin2 || '') + '"></div>' : '') +
      '<div class="actions">' +
        '<button class="btn f" data-act="ppin" data-arg="set" data-key="ppin-set">' + (ed.pinOp === 'set' ? 'Non cambiare il PIN' : ed.pin ? 'Cambia PIN' : 'Metti un PIN') + '</button>' +
        (ed.pin ? '<button class="btn f" data-act="ppin" data-arg="del" data-key="ppin-del">' + (ed.pinOp === 'del' ? 'Tieni il PIN' : 'Togli il PIN') + '</button>' : '') +
      '</div>';
  }
  return authShell('<h1>' + (ed.id === null ? 'Nuovo profilo' : 'Modifica profilo') + '</h1>' +
    '<div class="pedit"><div class="pedhead">' + pface({ name: ed.name || '?', avatar: ed.avatar, color: ed.color }, 'big') + '</div>' +
    '<label class="flabel" for="pfname">Nome</label>' +
    '<input class="field f" id="pfname" data-key="pfname"' + (ed.id === null ? ' data-autofocus' : '') + ' maxlength="24" autocomplete="off" data-enter="psave" value="' + esc(ed.name) + '">' +
    '<p class="flabel">Avatar</p><div class="pavatars">' + avatars + '</div>' +
    '<p class="flabel">Colore</p><div class="pcolors">' + colors + '</div>' +
    (ed.main ? '<p class="pnote">Profilo principale: è l\'account, non si toglie.</p>' : '') +
    pin +
    '<div class="actions pactions"><button class="btn primary f" data-act="psave" data-key="psave">Salva</button>' +
      '<button class="btn f" data-act="pcancel" data-key="pcancel">Annulla</button>' +
      (ed.id !== null && !ed.main ? '<button class="btn danger f" data-act="pdel" data-key="pdel">Togli il profilo</button>' : '') + '</div></div>', true);
}

// Quello che si sta scrivendo resta quando la pagina si ridisegna (avatar, colore…)
function pEditKeep() {
  var ed = cache.pEdit;
  if (!ed) return;
  var n = document.getElementById('pfname'), a = document.getElementById('pfpin'), b = document.getElementById('pfpin2');
  if (n) ed.name = n.value;
  if (a) ed.pin1 = a.value;
  if (b) ed.pin2 = b.value;
}

// Una modifica ai profili nel servizio. Se non riesce si rileggono: la risposta puo' essersi persa per strada, o li
// ha cambiati un altro dispositivo (tolto due volte: va bene lo stesso)
function profileDo(method, path, body) {
  return cloud(method, '/profiles' + path, body).then(function (r) { C.profiles = r.profiles || C.profiles; }, function (e) {
    return cProfiles(true).then(function () { if (method !== 'DELETE' || e.status !== 404) throw e; });
  });
}

async function profileSave() {
  pEditKeep();
  var ed = cache.pEdit;
  if (!ed) return;
  var name = String(ed.name || '').trim();
  if (!name) { toast('Scrivi il nome del profilo'); return; }
  var body = { name: name, avatar: ed.avatar || '', color: ed.color || '' };
  if (ed.pinOp === 'set') {
    if (!/^\d{4}$/.test(ed.pin1 || '')) { toast('Il PIN è di 4 cifre'); return; }
    if (ed.pin1 !== ed.pin2) { toast('I due PIN non sono uguali'); return; }
    body.pin = ed.pin1;
  } else if (ed.pinOp === 'del') {
    body.pin = '';
  }
  if (CENTRAL && C.profiles) {
    // Direttamente nel servizio; poi il tuo server aperto li rilegge
    await (ed.id === null ? profileDo('POST', '', body) : profileDo('PUT', '/' + ed.id, body));
    if (body.pin && ed.id === C.pid) await cWhoOpen(ed.id, body.pin);        // chi l'ha appena messo e' gia' dentro
    await cServerProfiles();
  } else {
    if (ed.id === null) await post('/profiles', body); else await send('PUT', '/profiles/' + ed.id, body);
    await watcherChanged();
  }
  cache.pEdit = null;
  toast(ed.id === null ? 'Profilo «' + name + '» aggiunto' : 'Profilo salvato');
  render();
}

async function profileDelete(id) {
  if (CENTRAL && C.profiles) {
    await profileDo('DELETE', '/' + id);
    cTicketSet(id, '');
    if (C.pid === id) { C.pid = null; cSave(); }
    await cServerProfiles();
  } else {
    await send('DELETE', '/profiles/' + id);
    await watcherChanged();
  }
  cache.pEdit = null;
  toast('Profilo tolto');
  render();
}

// Dopo una modifica fatta nel servizio: il tuo server aperto la rilegge subito
async function cServerProfiles() {
  if (!C.base || C.role !== 'owner' || !auth || !auth.user) return;
  await post('/profiles/refresh').catch(function () {});
  await watcherChanged();
}

// Impostazioni → Account: i profili dell'account e i pulsanti per gestirli
function watchersPanel(u) {
  if (!canManageProfiles()) return '';
  var cur = profCur();
  var faces = profList().map(function (p) {
    return '<span class="pmini">' + pface(p, 'mid') + '<b>' + esc(p.name) + '</b>' +
      (p.pin ? '<i class="plock sm" title="Con il PIN">' + LOCK_ICON + '</i>' : '') +
      (cur !== null && cur !== undefined && String(p.id) === String(cur) ? '<small>in uso qui</small>' : '') + '</span>';
  }).join('');
  var linked = (CENTRAL && C.profiles) || u.linked;
  return '<div class="panel"><h2>Profili</h2>' +
    '<p>Chi usa il tuo account può avere il suo profilo, con visti, ripresa e liste suoi, e un PIN se vuole. ' +
    (linked ? 'I profili sono dell\'account: valgono su ogni server, TV e telefono.' : 'Senza account restano su questo PC.') + '</p>' +
    '<div class="pminis">' + faces + '</div>' +
    '<div class="actions"><a class="btn primary f" href="#/profili" data-key="pmanage">Gestisci profili</a>' +
      (hasWatchers() ? '<a class="btn f" href="#/chi" data-key="watchswitch">Cambia profilo</a>' : '') + '</div></div>';
}

function watcherChanged(r) {
  forgetPlaces();
  dropCached();
  libsLoadedAt = 0;
  return loadAuth().then(function () { markMe(); return r; });
}

Object.assign(actions, {
  watcher: function (id) { return whoChoose(+id, ''); },
  pinkey: function (k) {
    var input = document.getElementById('pin');
    if (!input) return;
    if (k === 'del') input.value = input.value.slice(0, -1);
    else if (input.value.length < 4) input.value += k;
    if (input.value.length === 4) actions.pinok();
  },
  pinok: function () {
    var a = cache.pinAsk, pin = fieldValue('pin').replace(/\D/g, '');
    if (!a) return;
    if (pin.length !== 4) { toast('Il PIN è di 4 cifre'); return; }
    return whoChoose(a.id, pin);
  },
  pincancel: function () { cache.pinAsk = null; render(); },
  pedit: function (id) {
    var p = profById(+id);
    if (!p) return;
    cache.pEdit = { id: p.id, name: p.name, avatar: p.avatar || '', color: p.color || '', pin: !!p.pin, main: !!p.main, pinOp: '' };
    render();
  },
  pnew: function () {
    if (profList().length >= MAX_PROFILES) { toast('Al massimo ' + MAX_PROFILES + ' profili per account'); return; }
    cache.pEdit = { id: null, name: '', avatar: '', color: '', pin: false, main: false, pinOp: '' };
    render();
  },
  pavatar: function (k) { pEditKeep(); cache.pEdit.avatar = k || ''; render(); },
  pcolor: function (c) { pEditKeep(); cache.pEdit.color = c || ''; render(); },
  ppin: function (op) { pEditKeep(); cache.pEdit.pinOp = cache.pEdit.pinOp === op ? '' : op; render(); },
  pcancel: function () { cache.pEdit = null; render(); },
  psave: profileSave,
  pdel: function () {
    var ed = cache.pEdit;
    if (!ed || ed.id === null || ed.main) return;
    confirmBox('Togliere il profilo «' + ed.name + '»? Si perdono i suoi visti, la sua ripresa e la sua lista, su ogni server. L\'account e le raccolte non si toccano.',
      'Sì, togli il profilo', function () { return profileDelete(ed.id); });
  },
  delprofile: function () {
    var u = auth.user, heir = (auth.profiles || []).filter(function (p) { return p.id !== u.id; })[0];
    confirmBox('Togliere l\'account «' + u.name + '» da questo PC? L\'account resta online con visti, ripresa e lista già sincronizzati. ' +
      'Le sue raccolte di qui passano a ' + (heir ? heir.name : 'un altro account') + ': i video non si toccano.',
      'Sì, togli l\'account', function () {
        return send('DELETE', '/auth/profile').then(function () {
          try { sessionStorage.setItem('fpNoAuto', '1'); } catch (e) { /* niente */ }
          auth = null;
          conflicts = null;
          toast('Account tolto da questo PC');
          location.replace('#/home');
          render();
        });
      });
  }
});
