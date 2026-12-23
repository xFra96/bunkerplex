// ---------------------------------------------------------------- Azioni (click / OK)

function libsChanged(message) {
  if (message) toast(message);
  scanWatch = true;
  return loadLibs(true);
}

function relocateFolder(lib, folder) {
  return post('/libraries/' + lib.id + '/folders/relocate', { path: folder.path, to: folder.moved_to }).then(function (r) {
    return libsChanged('Percorso aggiornato: ' + r.display);
  }, function (e) { toast(e.message); });
}

// Segnala (una volta per ogni situazione nuova) le cartelle che su questo PC
// non sono dove erano state scelte: disco scollegato o con un'altra lettera.
var pathWarned = '';
function warnPaths() {
  var bad = [];
  libs.forEach(function (l) {
    l.folders.forEach(function (f) { if (!f.online) bad.push({ lib: l, f: f }); });
  });
  var sig = bad.map(function (b) { return b.f.path + '>' + (b.f.moved_to || ''); }).join('|');
  if (sig === pathWarned) return;
  if (!sig) { pathWarned = ''; return; }
  if (player || !modal.hidden || /^#\/(settings|browse|play)/.test(location.hash)) return;
  pathWarned = sig;
  var moved = bad.filter(function (b) { return b.f.moved_to; });
  var text = 'Su questo PC ' + (bad.length === 1 ? 'una cartella non è' : bad.length + ' cartelle non sono') + ' dove me le aspettavo: ' +
    bad.map(function (b) {
      return b.f.display + (b.f.moved_to ? ' (ora è in ' + b.f.moved_display + ')' : ' (non raggiungibile: disco scollegato?)');
    }).join(', ') + '.';
  if (moved.length) {
    openPicker(text, [{ value: 'no', label: 'Non ora' }, { value: 'yes', label: 'Usa i nuovi percorsi' }], 'yes', function (answer) {
      if (answer !== 'yes') return;
      moved.reduce(function (p, b) { return p.then(function () { return relocateFolder(b.lib, b.f); }); }, Promise.resolve()).then(render);
    });
  } else {
    openPicker(text + ' I titoli restano in catalogo, ma i video non partono finché non colleghi il disco: appena lo colleghi tornano da soli.',
      [{ value: 'ok', label: 'Ho capito' }, { value: 'set', label: 'Apri Impostazioni' }], 'ok', function (answer) {
        if (answer === 'set') location.hash = '#/settings/libraries';
      });
  }
}

function addFolder(path) {
  var rep = cache.browseReplace && cache.browseReplace.lib === cache.browse.lib ? cache.browseReplace.display : '';
  cache.browseReplace = null;
  return post('/libraries/' + cache.browse.lib + '/folders', { path: path, replace: rep }).then(function (r) {
    return libsChanged(r.added.length ? 'Aggiunta ' + r.added[0] + ': la sto leggendo' : 'Questa cartella c\'era già');
  });
}

function fieldValue(id) { var el = document.getElementById(id); return el ? el.value : ''; }

// ---- Accesso: errori scritti sotto i campi (non un avviso che sparisce), il pulsante
// che gira mentre si entra, l'occhio per vedere la password e l'avviso del Bloc Maiusc.

// L'errore resta sulla pagina dov'e' nato, anche se la pagina si ridisegna
function authErr(msg) {
  cache.authErr = { msg: msg, hash: location.hash };
  showAuthErr();
}

function showAuthErr() {
  var a = cache.authErr;
  if (!a) return;
  if (a.hash !== location.hash) { cache.authErr = null; return; }
  var box = view.querySelector('.authcard, .panel.login, .panel');
  if (!box) return;
  var el = box.querySelector('.autherr');
  if (!el) {
    el = document.createElement('p');
    el.className = 'autherr';
    el.setAttribute('role', 'alert');
    var at = box.querySelector('.btn.primary');
    if (at && at.parentNode.classList.contains('actions')) at = at.parentNode;
    if (at) at.parentNode.insertBefore(el, at); else box.appendChild(el);
  }
  el.textContent = a.msg;
}

var EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
var EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.5 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

// L'occhio accanto ai campi password (non ai PIN), dopo ogni disegno della pagina
function enhancePasswords(root) {
  if (TV) return;                      // sulla TV la password non si scrive
  root.querySelectorAll('input.field[type="password"]').forEach(function (inp) {
    if (inp.closest('.pwwrap') || inp.inputMode === 'numeric' || inp.hasAttribute('data-noeye')) return;
    var wrap = document.createElement('span');
    wrap.className = 'pwwrap';
    wrap.style.marginBottom = inp.style.marginBottom;
    inp.style.marginBottom = '';
    inp.parentNode.insertBefore(wrap, inp);
    wrap.appendChild(inp);
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'pweye';
    b.tabIndex = -1;
    b.setAttribute('data-act', 'pweye');
    b.setAttribute('aria-label', 'Mostra la password');
    b.innerHTML = EYE;
    wrap.appendChild(b);
  });
}

// Bloc Maiusc acceso mentre si scrive una password: lo si dice sotto il campo
function capsCheck(e) {
  var t = e.target;
  if (!t || t.tagName !== 'INPUT' || !(t.type === 'password' || t.getAttribute('data-pw') === '1') || !e.getModifierState) return;
  var on = e.getModifierState('CapsLock');
  var host = t.closest('.pwwrap') || t;
  var note = host.nextElementSibling && host.nextElementSibling.classList.contains('capsnote') ? host.nextElementSibling : null;
  if (on && !note) {
    note = document.createElement('p');
    note.className = 'capsnote';
    note.textContent = 'Bloc Maiusc attivo';
    host.parentNode.insertBefore(note, host.nextSibling);
  } else if (!on && note) note.remove();
}
document.addEventListener('keyup', capsCheck);
document.addEventListener('keydown', capsCheck);

// Un'azione che torna una promessa: il pulsante gira finche' non ha finito
function runAction(name, arg, el) {
  var fn = actions[name];
  if (!fn) return false;
  if (name !== 'pweye') cache.authErr = null;
  var r = fn(arg, el);
  var btn = el && el.classList && el.classList.contains('btn') ? el
    : document.querySelector('.btn[data-act="' + name + '"]');
  if (r && typeof r.then === 'function' && btn) {
    btn.classList.add('busy');
    btn.setAttribute('aria-busy', 'true');
    var done = function () { btn.classList.remove('busy'); btn.removeAttribute('aria-busy'); };
    r.then(done, done);
  }
  return true;
}

function enterApp(r) {
  try { sessionStorage.removeItem('fpNoAuto'); sessionStorage.removeItem('fpPwLater'); } catch (e) { /* niente */ }
  var wasLocal = !!(auth && auth.user && !auth.user.linked);
  auth = null;
  cache.whoMode = '';
  libsLoadedAt = 0;
  return loadAuth().then(function () {
    if (auth.user && !auth.user.must_change) return afterLogin(r && r.conflicts);
  }).then(function () {
    if (r && r.offline) toast('Entrato senza Internet: si sincronizza appena torna la rete');
    else if (wasLocal && auth.user && auth.user.linked) toast('Fatto: sei entrato con il tuo account, sto sincronizzando');
    // Dalle impostazioni si resta li'; da «Chi guarda?» si va alla Home. afterLogin: la
    // pagina da cui si e' partiti (es. il QR della TV aperto sul telefono, poi Google)
    var next = cache.afterLogin;
    cache.afterLogin = '';
    if (next && auth.user) location.replace(next);
    else if (!/^#\/settings/.test(location.hash) || !auth.user) location.replace('#/home');
    render();
  });
}

var actions = {
  redraw: function () { render(); },
  quizpick: function (v) {
    var st = quizState();
    quizNext(st);
    if (st.step >= QUIZ.length) return;
    st.a[QUIZ[st.step].k] = v || '';
    st.step++;
    render();
  },
  quizback: function () {
    var st = quizState();
    do { st.step--; } while (st.step > 0 && QUIZ[st.step].skip && QUIZ[st.step].skip(st.a));
    st.step = Math.max(0, st.step);
    render();
  },
  quizmore: function () { quizState().seed++; render(); },
  quizseen: function () { var st = quizState(); st.a.seen = !st.a.seen; render(); },
  quizreset: function () { cache.quiz = null; render(); },
  // --- account
  login: function () {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass');
    if (!name || !pass) {
      authErr(!name ? 'Scrivi il nome utente o l\'email' : 'Scrivi la password');
      var miss = byKey(!name ? 'lname' : 'lpass');
      if (miss) miss.focus();
      return;
    }
    cache.loginName = name;
    return post('/auth/login', { username: name, password: pass, device: devName(), trust: trustFor(name) }).then(enterApp, function (e) {
      if (loginFailed(e)) return;
      authErr(e.message);
      return loadAuth().then(render);
    });
  },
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
  // --- «Chi guarda?» e «Gestisci profili» (vedi Profili dell'account)
  watcher: function (id) { whoChoose(+id, ''); },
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
    whoChoose(a.id, pin);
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
  psave: function () { profileSave(); },
  pdel: function () {
    var ed = cache.pEdit;
    if (!ed || ed.id === null || ed.main) return;
    confirmBox('Togliere il profilo «' + ed.name + '»? Si perdono i suoi visti, la sua ripresa e la sua lista, su ogni server. L\'account e le raccolte non si toccano.',
      'Sì, togli il profilo', function () { profileDelete(ed.id); });
  },
  // --- collegamento di questo server a un account (codice, o direttamente)
  claimprep: function () { claimPrepare(); },
  claimpick: function (sid) {
    var st = cache.claimPrev;
    if (!st) return;
    st.name = claimPickName(st.same_machine || [], st.replace, sid, fieldValue('claimname'), (auth.claim || {}).name);
    st.replace = sid || '';
    render();
  },
  claimgo: function () { claimConfirm(); },
  claimhere: function () { cache.claimNoQr = true; clearInterval(cache.claimTimer); render(); },
  claimqr: function () { cache.claimNoQr = false; render(); },
  suggesttoggle: function (i) {
    var st = cache.suggest, f = st && st.folders && st.folders[+i];
    if (!f) return;
    st.off[f.path] = !st.off[f.path];
    render();
  },
  suggestgo: function () { suggestGo(); },
  suggestagain: function () { cache.suggest = null; render(); },
  claimcancel: function () { cache.claimPrev = null; render(); },
  whomode: function (mode) {
    cache.whoMode = cache.whoMode === mode ? '' : mode;
    render();
  },
  delprofile: function () {
    var u = auth.user, heir = (auth.profiles || []).filter(function (p) { return p.id !== u.id; })[0];
    confirmBox('Togliere l\'account «' + u.name + '» da questo PC? L\'account resta online con visti, ripresa e lista già sincronizzati. ' +
      'Le sue raccolte di qui passano a ' + (heir ? heir.name : 'un altro account') + ': i video non si toccano.',
      'Sì, togli l\'account', function () {
        send('DELETE', '/auth/profile').then(function () {
          try { sessionStorage.setItem('fpNoAuto', '1'); } catch (e) { /* niente */ }
          auth = null;
          conflicts = null;
          toast('Account tolto da questo PC');
          location.replace('#/home');
          render();
        }, function (e) { toast(e.message); });
      });
  },
  pcname: function () {
    post('/pc-name', { name: fieldValue('pcname') }).then(function (r) {
      toast('Questo PC ora si chiama «' + r.pc + '»');
      render();
    }, function (e) { toast(e.message); });
  },
  noticeon: function (arg) {
    if (arg === 'push') {                    // PWA: notifiche push del browser
      pushOn().catch(function (e) { toast(e.message); render(); });
      return;
    }
    // App Android: il dispositivo nell'account, poi l'app chiede il permesso e collega Firebase
    noticeAutoOff(false);
    noticeApi('POST', '/notices/devices', { kind: 'android', label: noticeLabel('android'), open: location.origin + '/' }).then(function (r) {
      tvApp.noticesSet(r.url);
      toast('Notifiche attive su questo dispositivo');
      if (typeof tvApp.noticesPush === 'function' && tvCall('noticesPush')) noticeDropChrome();
      setTimeout(render, 1500);
    }, function (e) { toast(e.message); });
  },
  noticetest: function () {
    if (PHONE_APP) {
      if (typeof tvApp.noticesTest === 'function') { toast('Mando una prova…'); tvApp.noticesTest(); }
      return;
    }
    var dev = pushSaved();
    if (!dev || dev.off) return;
    toast('Mando una prova…');
    pushCall(dev, '/test', 'POST').then(function () { window.fpNoticeTest(''); }, function (e) { toast(e.message); });
  },
  // Toccato un avviso: si segna letto e si apre quello che dice (il titolo, le Richieste...)
  noticeread: function (arg) {
    var id = +arg, list = (act.info && act.info.notices) || [];
    var n = list.filter(function (x) { return x.id === id; })[0];
    var shown = document.querySelector('[data-act="noticeread"][data-arg="' + id + '"].unread');
    var go = n ? noticeTarget(n) : '';
    if (n ? !n.read : shown) {
      if (n) n.read = true;
      renderActivity();
      markShown(id);
      post('/notices/read', { ids: [id] }).catch(function (e) { if (n) n.read = false; renderActivity(); toast(e.message); });
    }
    if (go) noticeGo(go);
  },
  noticeall: function () {
    var list = (act.info && act.info.notices) || [];
    var unread = list.some(function (n) { return !n.read; });
    list.forEach(function (n) { n.read = true; });
    var seen = markSeen(activityState().notes.map(function (n) { return n.key; }));
    renderActivity();
    document.querySelectorAll('.nlist .unread').forEach(function (el) { el.classList.replace('unread', 'read'); });
    toast('Tutto segnato come letto');
    if (unread || seen.length || !act.info) {
      post('/notices/read', { all: true, seen: seen }).then(function () { seen.forEach(function (k) { act.seenAcct[k] = 1; }); },
        function (e) { toast(e.message); pollActivity(); });
    }
  },
  duptrash: function (arg) {
    var id = +arg, x = null;
    (cache.dups || []).forEach(function (g) { g.items.forEach(function (y) { if (y.id === id) x = y; }); });
    if (!x) return;
    confirmBox('Spostare nel Cestino di Windows «' + x.path + '»? L\'altra copia resta al suo posto.', 'Sposta nel Cestino', function () {
      toast('Sposto il file nel Cestino…');
      post('/duplicates/trash', { id: id }).then(function () { toast('File spostato nel Cestino'); render(); pollActivity(); },
        function (e) { toast(e.message); });
    });
  },
  dupignore: function (key) {
    post('/duplicates/ignore', { key: key }).then(function () { toast('Non lo segnalo più'); render(); pollActivity(); },
      function (e) { toast(e.message); });
  },
  noteopen: function (key) {
    var n = activityState().notes.filter(function (x) { return x.key === key; })[0];
    var seen = markSeen([key]);
    renderActivity();
    if (seen.length && auth && auth.user && auth.user.linked) {
      post('/notices/read', { seen: seen }).then(function () { act.seenAcct[key] = 1; }, function () {});
    }
    if (n) actions.actgo(n.href);
  },
  noticeoff: function () {
    var done = function () { toast('Notifiche spente su questo dispositivo'); render(); };
    if (APP) {
      noticeAutoOff(true);                   // spente apposta: non si riaccendono da sole
      if (typeof tvApp.noticesSet === 'function') tvApp.noticesSet('');
      done();
      return;
    }
    pushOff().then(done, done);
  },
  noticeperm: function () { if (typeof tvApp.noticesSettings === 'function') tvApp.noticesSettings(); },
  noticepref: function (arg) {
    var p = String(arg).split(':'), body = {};
    body[p[0]] = p[1] === '1';
    noticeApi('PUT', '/notices/prefs', body).then(function () { render(); }, function (e) { toast(e.message); });
  },
  noticedel: function (arg) {
    noticeApi('DELETE', '/notices/devices/' + arg).then(function () { toast('Dispositivo tolto'); render(); }, function (e) { toast(e.message); });
  },
  guestq: function (arg) {
    post('/sharing', { guest_quality: arg }).then(function () { toast('Qualità per gli altri utenti salvata'); render(); }, function (e) { toast(e.message); });
  },
  afshare: function (arg) {
    post('/sharing', { on: arg === '1' }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  pwlater: function () {
    try { sessionStorage.setItem('fpPwLater', '1'); } catch (e) { /* niente */ }
    render();
  },
  // L'occhio del campo password: mostra o nasconde quello che si e' scritto
  pweye: function (arg, el) {
    var inp = el && el.parentNode.querySelector('input');
    if (!inp) return;
    var show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    inp.setAttribute('data-pw', '1');
    el.innerHTML = show ? EYE_OFF : EYE;
    el.setAttribute('aria-label', show ? 'Nascondi la password' : 'Mostra la password');
    inp.focus();
  },
  // «Entra con Google» dalla pagina di accesso: l'email gia' scritta va a Google
  ggo: function () {
    var v = fieldValue('lname').trim();
    cache.gHint = v.indexOf('@') > 0 ? v : '';
    location.hash = '#/google';
  },
  gnew: function () { cache.gflow = null; render(); },
  // Un sito fuori dall'app: Google, YouTube
  gopen: function (url) {
    if (APP && tvApp.openUrl) openOutside(url);
    else window.open(url, '_blank', 'noopener');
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
  // Il codice della verifica in due passaggi (server di casa)
  s2fago: function () {
    var f = cache.s2fa, code = fieldValue('tfacode').trim();
    if (!f) return;
    if (!code) { authErr('Scrivi il codice dell\'app'); return; }
    return post('/auth/login/2fa', { t: f.t, code: code, remember: rememberChecked() }).then(function (r) {
      cache.s2fa = null;
      trustSave([f.user, cache.loginName], r.trust);
      return enterApp(r);
    }, function (e) {
      if (!/sbagliato/i.test(e.message)) cache.s2fa = null;   // scaduto: si ricomincia dalla password
      authErr(e.message);
      if (!cache.s2fa) render();
      var el = byKey('tfacode');
      if (el) { el.value = ''; el.focus(); }
    });
  },
  s2facancel: function () { cache.s2fa = null; cache.authErr = null; render(); },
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
  pairme: function (code) {
    post('/auth/pair/' + code, { session: 1 }).then(function (r) {
      cache.pairDone = { code: code, name: r.name };
      render();
    }, function (e) { toast(e.message); });
  },
  pairother: function (code) { cache.pairPw = code; render(); },
  homeoff: function (arg) {
    post('/auth/home-offline', { on: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Senza Internet, chi è in casa entra senza password' : 'Anche senza Internet serve il tuo account');
      auth = null;
      render();
    }, function (e) { toast(e.message); });
  },
  tvcodego: function () {
    var code = fieldValue('tvcode').toUpperCase().replace(/[^A-Z0-9]/g, '');
    // 8 caratteri: la TV e' entrata dalla PWA centrale (browser di una Samsung, l'app TV
    // senza il server di casa): si conferma li', con l'account
    if (code.length === 8 && auth && auth.central) { location.href = auth.central + '/tv/' + code; return; }
    if (code.length !== 6) { toast('Il codice della TV ha 6 caratteri (o 8)'); return; }
    location.hash = '#/pair/' + code;
  },
  pairsend: function (code) {
    var name = fieldValue('lname').trim(), pass = fieldValue('lpass'), pw = fieldValue('pnew');
    if (!name || !pass) { authErr(!name ? 'Scrivi l\'email o il nome utente' : 'Scrivi la password'); return; }
    if (cache.pairNeedNew === code) {
      if (!pw) { authErr('Scegli la password nuova'); return; }
      if (pw !== fieldValue('pnew2')) { authErr('Le due password nuove non sono uguali'); return; }
    }
    return post('/auth/pair/' + code, { username: name, password: pass, new: pw, code: fieldValue('pcode').trim() }).then(function (r) {
      cache.pairDone = { code: code, name: r.name };
      render();
    }, function (e) {
      authErr(e.message);
      if (e.data && e.data.need_2fa === 'pair' && cache.pair2fa !== code) { cache.pair2fa = code; render(); return; }
      if (/provvisoria/.test(e.message) && cache.pairNeedNew !== code) { cache.pairNeedNew = code; render(); }
    });
  },
  // Dal QR della TV, senza account qui: si entra con Google e si torna a collegare la TV
  pairgoogle: function (code) {
    cache.afterLogin = '#/pair/' + code;
    location.hash = '#/google';
  },
  changepw: function (forced) {
    var old = fieldValue('pold'), pw = fieldValue('pnew');
    var naming = forced && needsName(), name = naming ? fieldValue('pname').trim() : '';
    if (naming && !name) { toast('Scegli il tuo nome'); return; }
    if (!old || !pw) { toast('Scrivi la password attuale e quella nuova'); return; }
    if (pw !== fieldValue('pnew2')) { toast('Le due password nuove non sono uguali'); return; }
    // Ospite sul server di un amico: la password e' dell'account, si cambia nel servizio
    if (CENTRAL && C.token && guestHere() && !forced) {
      if (pw.length < 8) { toast('Almeno 8 caratteri'); return; }
      toast('Salvo…');
      Promise.all([cVerifier(C.user.username, old), cVerifier(C.user.username, pw)]).then(function (v) {
        return cloud('POST', '/password', { verifier: v[0], new_verifier: v[1] });
      }).then(function () { toast('Password cambiata'); history.back(); }, function (e) { toast(e.message); });
      return;
    }
    toast('Salvo…');
    post('/auth/password', naming ? { old: old, new: pw, name: name } : { old: old, new: pw }).then(function (r) {
      toast(naming ? 'Fatto, ' + name + '! Ora crea il tuo profilo' : 'Password cambiata');
      // Invitato: dal nome e dalla password si passa al pannello Profili per creare il suo
      if (naming) location.replace('#/settings/account');
      if (forced) return enterApp(r);
      history.back();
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
  dropmissing: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var m = lib && lib.missing && lib.missing[+parts[1]];
    if (!m) return;
    confirmBox('Togliere ' + m + ' dalla raccolta «' + lib.name + '» su tutti i PC del tuo account? I file non si toccano.', 'Sì, toglila dall\'account', function () {
      post('/libraries/' + lib.id + '/missing/remove', { display: m }).then(function () {
        return libsChanged('Cartella tolta dall\'account').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  pushlocal: function () {
    var away = 0, onlyAway = 0;
    libs.forEach(function (l) {
      if (l.mine === false) return;
      var n = (l.missing || []).length;
      if (n && !(l.folders || []).length) onlyAway++;
      else away += n;
    });
    var what = away || onlyAway
      ? ' Dall\'account (e dagli altri PC) ' + (away + onlyAway === 1 ? 'esce ' : 'escono ') + [away ? (away === 1 ? 'una cartella che qui non c\'è' : away + ' cartelle che qui non ci sono') : '',
          onlyAway ? (onlyAway === 1 ? 'una raccolta che qui non ha cartelle' : onlyAway + ' raccolte che qui non hanno cartelle') : ''].filter(Boolean).join(' e ') + '.'
      : ' Adesso l\'account e questo PC hanno già le stesse raccolte.';
    confirmBox('Le raccolte del tuo account diventano quelle di questo PC.' + what + ' Visti, punti di ripresa e liste non cambiano.',
      'Sì, sovrascrivi l\'account', function () {
        post('/libraries/push-local').then(function () {
          return libsChanged('Fatto: l\'account ha le raccolte di questo PC').then(render);
        }).catch(function (e) { toast(e.message); });
      });
  },
  activity: function () { openActivity(); },
  friendsnow: function () { openFriendsNow(); },
  actgo: function (href) {
    closeModal(true);
    if (location.hash === href) render(); else location.hash = href;
  },
  copysecret: function () {
    copyText(cache.secret || '').then(function (ok) { toast(ok ? 'Copiati negli appunti' : 'Non riesco a copiare: scrivili a mano'); });
  },
  closemodal: function () { closeModal(); },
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
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var to = a.admin ? 'base' : 'admin';
    confirmBox(to === 'admin' ? 'Rendere «' + a.username + '» amministratore? Potrà gestire tutta BunkerPlex.'
      : 'Rendere «' + a.username + '» un utente base? Non potrà più gestire BunkerPlex.', 'Sì, cambia ruolo', function () {
      send('PUT', '/accounts/' + a.id + '/role', { role: to }).then(function () {
        toast(to === 'admin' ? a.username + ' ora è amministratore' : a.username + ' ora è un utente base'); render();
      }, function (e) { toast(e.message); });
    });
  },
  accactive: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var go = function () {
      send('PUT', '/accounts/' + a.id + '/active', { active: !!a.disabled }).then(function () {
        toast(a.disabled ? a.username + ' è di nuovo attivo' : a.username + ' è disattivato'); render();
      }, function (e) { toast(e.message); });
    };
    if (a.disabled) go();
    else confirmBox('Disattivare «' + a.username + '»? Esce da tutti i server e non può rientrare finché non lo riattivi.', 'Sì, disattiva', go);
  },
  accemail: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    cache.editEmail = cache.editEmail === a.id ? null : a.id;
    render();
  },
  accemailsave: function (id) {
    id = id || cache.editEmail;
    send('PUT', '/accounts/' + id + '/email', { email: fieldValue('acmail-' + id).trim() }).then(function () {
      cache.editEmail = null; toast('Email salvata'); render();
    }, function (e) { toast(e.message); });
  },
  admsess: function (id) {
    confirmBox('Chiudere questo accesso? Quel server dovrà rientrare con la password.', 'Sì, chiudi', function () {
      api('/admin/sessions/' + id, { method: 'DELETE' }).then(function () { toast('Accesso chiuso'); render(); }, function (e) { toast(e.message); });
    });
  },
  admlsess: function (id) {
    confirmBox('Chiudere questo accesso a questo server?', 'Sì, chiudi', function () {
      api('/admin/local-sessions/' + id, { method: 'DELETE' }).then(function () { toast('Accesso chiuso'); render(); }, function (e) { toast(e.message); });
    });
  },
  admluser: function (id) {
    confirmBox('Togliere questo account da questo server? Potrà rientrare.', 'Sì, togli', function () {
      api('/admin/local-users/' + id, { method: 'DELETE' }).then(function () { toast('Account tolto da questo server'); render(); }, function (e) { toast(e.message); });
    });
  },
  admsrv: function (arg) {
    var p = arg.split(':');
    confirmBox('Togliere questo server dalla rubrica? Se è acceso si ripubblica da solo.', 'Sì, togli', function () {
      api('/admin/servers/' + p[0] + '/' + encodeURIComponent(p[1]), { method: 'DELETE' }).then(function () { toast('Tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  admpcname: function () {
    post('/pc-name', { name: fieldValue('pcname') }).then(function () { toast('Nome salvato'); render(); }, function (e) { toast(e.message); });
  },
  acccreate: function () {
    var email = fieldValue('agoogle').trim(), pass = tempPassword();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Scrivi l\'email della persona da invitare'); return; }
    toast('Mando l\'invito…');
    post('/accounts', { email: email, password: pass, admin: !!cache.newAdmin }).then(function (r) {
      render().then(function () {
        if (r && r.mailed) toast('Invito mandato a ' + email);
        else showSecret('Invito creato', email, pass, 'Email');
      });
    }, function (e) { toast(e.message); });
  },
  accreset: function (id) {
    var a = (cache.accounts || []).filter(function (x) { return String(x.id) === String(id); })[0];
    if (!a) return;
    var invited = /^invito-[0-9a-f]{6}$/i.test(a.username), who = invited ? (a.email || a.username) : a.username;
    confirmBox(invited ? 'Rimandare l\'invito a ' + who + ' con una nuova password provvisoria?'
      : 'Dare a «' + a.username + '» una nuova password provvisoria? Uscirà da tutti i PC.', invited ? 'Sì, rimanda' : 'Sì, nuova password', function () {
      var pass = tempPassword();
      post('/accounts/' + a.id + '/password', { username: a.username, password: pass }).then(function (r) {
        render().then(function () {
          if (r && r.mailed) toast('Password provvisoria mandata a ' + (a.email || a.google));
          else showSecret(invited ? 'Invito' : 'Nuova password provvisoria', invited ? who : a.username, pass, invited ? 'Email' : 'Nome utente');
        });
      }, function (e) { toast(e.message); });
    });
  },
  accmenu: function (id) { accMenu(id); },
  // Il link di attivazione da mandare a mano (WhatsApp, messaggio...)
  acclink: function (id) {
    post('/accounts/' + id + '/link', {}).then(function (r) {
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
    admCall('DELETE', '/admin/users/' + id + q, '/accounts/' + id + q).then(function (r) {
      cache.udel = null; cache.udetail = null; cache.accounts = null;
      toast(d.user.invited ? 'Invito annullato' : 'Account eliminato' + (r && r.servers ? ': ' + r.servers + ' server scollegati' : ''));
      location.hash = '#/settings/admin';
    }, function (e) { toast(e.message); });
  },
  ulogoutall: function (id) {
    confirmBox('Chiudere tutti gli accessi di questo account? Dovrà rientrare con la password su ogni dispositivo.', 'Sì, esci ovunque', function () {
      admCall('POST', '/admin/users/' + id + '/logout-all', '/accounts/' + id + '/logout-all').then(function (r) {
        toast('Accessi chiusi: ' + (r.closed || 0)); render();
      }, function (e) { toast(e.message); });
    });
  },
  utotpoff: function (id) {
    confirmBox('Spegnere la verifica in due passaggi? Per entrare basterà la password (utile se ha perso il telefono).', 'Sì, spegni', function () {
      admCall('DELETE', '/admin/users/' + id + '/totp', '/accounts/' + id + '/totp').then(function () { toast('Verifica in due passaggi spenta'); render(); },
        function (e) { toast(e.message); });
    });
  },

  libshare: function (arg) {
    var parts = arg.split(':');
    send('PATCH', '/libraries/' + parts[0], { shared: parts[1] === '1' }).then(function () {
      toast(parts[1] === '1' ? 'Ora la vedono anche gli altri account di questo PC' : 'Ora la vedi solo tu');
      return loadLibs(true).then(render);
    }).catch(function (e) { toast(e.message); });
  },

  play: function (arg) { play(arg, false); },
  // Home: i pulsanti dell'anteprima grande agiscono sul titolo in primo piano
  stageplay: function () {
    var s = stageMap && stageMap[stageKey];
    if (!s) return;
    if (s.x.kind === 'show' || s.x.kind === 'collection') location.hash = stageHref(s.x);
    else play(s.x.id, false);
  },
  stageinfo: function () {
    var s = stageMap && stageMap[stageKey];
    if (s) location.hash = stageHref(s.x);
  },
  playstart: function (arg) { play(arg, true); },
  cardmenu: openCardMenu,
  goshow: function (id) { location.hash = '#/show/' + id; },
  cast: function (id) { castPick(id, null); },
  castmenu: function () { castMenu(); },
  // Episodio a caso, dall'inizio; se possibile diverso da quello da vedere adesso
  randomep: function (id) {
    var s = cache.show;
    if (!s || String(s.id) !== String(id)) return;
    var pool = shuffleEps(s), up = s.up_next;
    var others = pool.filter(function (e) { return !up || e.id !== up.id; });
    if (others.length) pool = others;
    if (!pool.length) return;
    play(pool[Math.floor(Math.random() * pool.length)].id, true);
  },
  watched: function (arg) {
    var parts = arg.split(':');
    post('/watched/' + parts[0], { watched: parts[1] === '1' }).then(function () {
      popKeys = ['watched', 'seen-' + parts[0]];
      return render();
    }, function (e) { toast(e.message); });
  },
  // Iniziato per sbaglio: punto di ripresa azzerato, fuori da «Continua a guardare»
  unseen: function (id) {
    post('/watched/' + id, { watched: false }).then(function () {
      toast('Segnato come non visto');
      // Il pulsante premuto sparisce: il fuoco va sul visto dell'episodio o su Riproduci
      if (byKey('unseen') || byKey('unseen-' + id)) focusMemory[location.hash] = byKey('seen-' + id) ? 'seen-' + id : 'play';
      popKeys = ['watched', 'seen-' + id];
      return render();
    }, function (e) { toast(e.message); });
  },
  filter: openFilter,
  clearfilters: function (libId) {
    var q = parseQuery(location.hash), target = '#/lib/' + libId + buildQuery({ sort: q.sort });
    focusMemory[target] = 'filter-sort';
    location.replace(target);
  },
  season: function (arg) {
    var parts = arg.split(':'), target = '#/show/' + parts[0] + '?season=' + parts[1];
    focusMemory[target] = 'seasonpick';
    if (target !== location.hash) location.replace(target);
  },
  // Menu a tendina delle stagioni, con quanti episodi ha ciascuna e quanti restano da vedere
  seasons: function (arg) {
    var parts = arg.split(':'), id = parts[0], current = +parts[1];
    var s = cache.show;
    if (!s || String(s.id) !== id) return;
    openPicker('Stagioni', s.seasons.map(function (x) {
      var left = x.episodes.filter(function (e) { return !e.watched; }).length;
      return { value: x.season, label: x.season === 0 ? 'Speciali' : 'Stagione ' + x.season,
        count: x.episodes.length + ' ep.' + (left === 0 ? ' · visti' : left < x.episodes.length ? ' · ' + left + ' da vedere' : '') };
    }), current, function (n) { actions.season(id + ':' + n); });
  },
  mopt: function (arg) {
    var st = modalState;
    if (!st || !st.multi) return;
    var v = st.options[+arg].value, i = st.multi.indexOf(v);
    if (i >= 0) st.multi.splice(i, 1); else st.multi.push(v);
    st.redraw();
  },
  mclear: function () {
    var st = modalState;
    if (!st || !st.multi) return;
    st.multi.length = 0;
    closeModal();
  },
  mdone: function () { closeModal(); },
  opt: function (arg) {
    var st = modalState;
    if (!st) return;
    var o = st.options[+arg];
    closeModal();
    st.onPick(o.value);
  },
  scan: function () {
    post('/scan').then(function () { toast('Controllo le cartelle…'); scanWatch = true; setTimeout(pollActivity, 400); });
  },
  saveos: function (arg) {
    function val(id) { var el = document.getElementById(id); return el ? el.value : ''; }
    var body = arg === 'remove' ? { remove: true }
      : { key: val('oskey').trim(), user: val('osuser').trim(), password: val('ospass') };
    toast(arg === 'remove' ? 'Tolgo l\'account…' : 'Provo l\'account su OpenSubtitles…');
    post('/settings/opensubtitles', body).then(function () {
      toast(arg === 'remove' ? 'Account OpenSubtitles tolto: i sottotitoli restano attivi' : 'Fatto: il tuo account OpenSubtitles è collegato');
      render();
    }, function (e) { toast(e.message); });
  },
  resetserver: function () { if (APP) tvApp.resetServer(); },

  devdel: function (id) {
    confirmBox('Togli questo dispositivo dalla rete di BunkerPlex? Per rientrare dovrà avere un posto libero.', 'Togli', function () {
      send('DELETE', '/devices/' + id).then(function () { toast('Dispositivo tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  devreplace: function (id) {
    toast('Tolgo il dispositivo e faccio entrare questo PC…');
    post('/devices/replace', { id: id }).then(function () { toast('Fatto: questo PC è nella rete di BunkerPlex'); render(); },
      function (e) { toast(e.message); });
  },
  publicretry: function () {
    post('/public', {}).then(function () {
      toast('Riprovo ad accendere l\'indirizzo da fuori casa…');
      setTimeout(render, 4000);
    }, function (e) { toast(e.message); });
  },
  checkupdate: function () { checkUpdate(true); },
  cappupdate: function () { startUpdate(); },
  // App Samsung: aggiornamento installato dal server di casa, controllo, lettore della TV
  tzupdate: function () {
    var ip = tzIp();
    if (!ip) { toast('Non trovo l\'indirizzo di questa TV: aggiornala dal telefono (Installa sulla TV → TV Samsung)'); return; }
    toast('Il server installa la nuova app: la TV la riapre da sola tra poco');
    post('/tv/samsung/install', { ip: ip }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  tzcheck: function () {
    tzCheck(true).then(function () {
      toast(tzOld() ? 'È uscita la versione ' + tzLatest.version + ' dell\'app' : 'L\'app è aggiornata');
      render();
    });
  },
  tzavplay: function () {
    var off = avplayOn();
    try { localStorage.setItem(AV_KEY, off ? 'off' : 'on'); } catch (e) { /* niente */ }
    toast(off ? 'Video con il lettore del browser' : 'Video con il lettore della TV');
    render();
  },
  // Invito a installare dall'indirizzo pubblico (vedi getAppKind)
  gaopen: function () {
    if (getAppKind() === 'pc' && installEvt) { actions.gainstall(); return; }
    getAppSheet();
  },
  gainstall: function () {
    if (!installEvt) { getAppRefresh(); return; }
    var e = installEvt;
    installEvt = null;
    e.prompt();
    (e.userChoice || Promise.resolve()).then(getAppRefresh, getAppRefresh);
  },
  gashow: function () {
    try { sessionStorage.removeItem('fpGetApp'); } catch (e) { /* niente */ }
    getAppRefresh();
  },
  galater: function () {
    try { sessionStorage.setItem('fpGetApp', 'later'); } catch (e) { /* niente */ }
    getAppRefresh();
  },
  gadone: function () {
    getAppStore({ done: Date.now() });
    toast('Va bene: per un mese non te lo ricordo più');
    getAppRefresh();
  },
  pwainstall: function () {
    if (!installEvt) return;
    var e = installEvt;
    installEvt = null;
    e.prompt();
    (e.userChoice || Promise.resolve()).then(function () { render(); });
  },
  updcheck: function () {
    toast('Controllo su GitHub…');
    post('/update/check').then(function (u) {
      toast(u.access === false ? 'Questo PC non ha l\'accesso al repository' : (u.error || (u.available ? 'C\'è un aggiornamento' + updateWhat(u) : 'BunkerPlex è già aggiornato')));
      render();
    }, function (e) { toast(e.message); });
  },
  updinstall: function () { startServerUpdate(); },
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
  },
  // --- app sulla TV dal PC
  tvscan: function () { tvSend('scan'); },
  ssscan: function () { ssSend('scan'); },
  ssinstall: function (ip) { ssSend('install', { ip: ip }); },
  ssaddrgo: function () {
    var ip = fieldValue('ssaddr').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { toast('Scrivi l\'indirizzo della TV, es. 192.168.1.180'); return; }
    ssSend('install', { ip: ip });
  },
  sscancel: function () { ssSend('cancel'); },
  tvconnect: function () {
    var v = (document.getElementById('tvaddr') || {}).value || '';
    if (!v.trim()) { toast('Scrivi l\'indirizzo della TV (Impostazioni → Rete sulla TV)'); return; }
    tvSend('connect', { target: v.trim() });
  },
  tvpair: function () {
    var a = (document.getElementById('tvpairaddr') || {}).value || '', c = (document.getElementById('tvpaircode') || {}).value || '';
    if (!a.trim() || !c.trim()) { toast('Scrivi indirizzo:porta e codice che mostra la TV'); return; }
    tvSend('pair', { target: a.trim(), code: c.trim() });
  },
  tvinstall: function (serial) { tvSend('install', { target: serial }); },
  sslogin: function () { if (ssCanLogin()) tvApp.ssLogin(); },
  phonetv: function () {
    if (!phoneTvOk()) return;
    // Il gettone dell'account all'app: con le TV Samsung che vogliono il certificato
    // il telefono lo chiede al servizio (e chi amministra entra in Samsung da li')
    if (CENTRAL && C.token && typeof tvApp.ssAccount === 'function') callSafe(function () { tvApp.ssAccount(C.token); });
    tvApp.openTvInstall();
  },
  tvcancel: function () { tvSend('cancel'); },
  tvcopylog: function () {
    api('/tv/log').then(function (r) { return copyText(r.text || ''); }).then(function (ok) {
      toast(ok ? 'Log copiato: incollalo in un messaggio a chi ti aiuta' : 'Non riesco a copiare il log');
    }, function (e) { toast(e.message); });
  },
  tvreplace: function (serial) {
    confirmBox('Togliere dalla TV la BunkerPlex che c\'è e mettere questa? Sulla TV andrà rifatto l\'accesso.', 'Sì, sostituiscila', function () {
      tvSend('install', { target: serial, replace: true });
    });
  },
  updauto: function (arg) {
    post('/update/auto', { auto: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Aggiornamento automatico attivo' : 'Aggiornamento manuale: ti avviso quando ce n\'è uno');
      cache.srvHome = null;
      render();
    }, function (e) { toast(e.message); });
  },
  updtoken: function () {
    var input = document.getElementById('ghtoken');
    if (!input || !input.value.trim()) { toast('Incolla prima il token'); return; }
    toast('Verifico il token…');
    post('/update/token', { token: input.value.trim() }).then(function () {
      toast('Token salvato');
      render();
    }, function (e) { toast(e.message); });
  },
  goback: function () { history.back(); },
  refreshmenu: refreshMenu,

  // --- lista, lettere, scelta a caso
  fav: function (arg) {
    var parts = arg.split(':');
    setFav(parts[0], parts[1], parts[2] === '1');
  },
  nameok: function () {
    var st = modalState, f = document.getElementById('namebox');
    if (!st || !st.onName || !f) return;
    var v = f.value.replace(/\s+/g, ' ').trim();
    if (!v && !st.empty) { toast('Scrivi un nome'); return; }
    closeModal();
    Promise.resolve(st.onName(v)).then(function () { render(); }, function (e) { toast(e.message); });
  },
  namecancel: function () { closeModal(); },
  listnew: function () {
    nameBox('Nuova lista', '', function (name) {
      return cloud('POST', '/me/lists' + listsQ(), { name: name }).then(function (r) {
        LISTS.at = 0;
        location.hash = '#/lista/' + r.id;
      });
    });
  },
  listrename: function (arg) {
    var l = (LISTS.data || []).filter(function (x) { return String(x.id) === arg; })[0];
    nameBox('Rinomina la lista', l ? l.name : '', function (name) {
      return cloud('PUT', '/me/lists/' + arg + listsQ(), { name: name }).then(function () { LISTS.at = 0; });
    });
  },
  listdel: function (arg) {
    var l = (LISTS.data || []).filter(function (x) { return String(x.id) === arg; })[0];
    confirmBox('Togliere la lista «' + (l ? l.name : '') + '»? I titoli restano dove sono.', 'Togli la lista', function () {
      cloud('DELETE', '/me/lists/' + arg + listsQ()).then(function () {
        LISTS.at = 0;
        location.hash = '#/mylist';
      }, function (e) { toast(e.message); });
    });
  },
  listaway: function (key) {
    var i = cardData[key];
    if (!i) return;
    var listId = String(key).split('-')[0].slice(1) || 'watch';
    openPicker('«' + i.title + '» non è su questo server', [
      CENTRAL ? { value: 'srv', label: 'Scegli un altro server' } : null,
      reqOn() ? { value: 'ask', label: 'Chiedilo a tutti' } : null,
      { value: 'rm', label: 'Togli dalla lista' },
      { value: 'no', label: 'Chiudi' }
    ].filter(Boolean), 'srv', function (v) {
      if (v === 'srv') location.hash = '#/server';
      if (v === 'ask') reqAsk({ k: i.k, title: i.title, year: i.year });
      if (v === 'rm') listToggle(listId, i, false).then(function () { toast('Tolto dalla lista'); render(); }, function (e) { toast(e.message); });
    });
  },
  seasonwatched: function (arg) {
    var parts = arg.split(':');
    post('/shows/' + parts[0] + '/watched', { season: +parts[1], watched: parts[2] === '1' })
      .then(render, function (e) { toast(e.message); });
  },
  letters: openLetters,
  letter: function (arg) { closeModal(true); goToCard(+arg); },
  lucky: lucky,
  voice: function () { voiceStart(); },
  searchfor: function (text) {
    if (!cache.searchRun) return;
    cache.searchRun(text);
    var first = view.querySelector('#grid .card');
    if (first && kb) first.focus();
  },

  // --- questo dispositivo
  devanim: function () {
    openPicker('Animazioni', ANIMS.map(function (a) {
      return { value: a[0], label: a[1] + (a[0] === '' ? ' (si riducono da sole se il dispositivo è lento)' : '') };
    }), device.anim || '', function (value) {
      device.anim = value;
      if (value === 'full') device.slow = false;
      saveDevicePrefs(device); applyDevice(); render();
    });
  },
  devposters: function () {
    openPicker('Locandine nelle raccolte', POSTERS.map(function (a) { return { value: a[0], label: a[1] }; }), device.posters || '', function (value) {
      device.posters = value;
      saveDevicePrefs(device); applyDevice(); render();
    });
  },
  devtv: function () {
    device.tv = !TVLOOK;               // sulla smart TV anche «spento» si ricorda
    saveDevicePrefs(device);
    location.replace(location.pathname + '#/settings/device');
    location.reload();
  },
  refreshall: function () {
    confirmBox('Riscaricare locandine e schede di tutto il catalogo?', 'Sì, riscarica tutto', function () { forceRefresh({ all: true }); });
  },

  // --- raccolte
  idea: function (name) {
    var input = document.getElementById('libname');
    input.value = name;
    var go = view.querySelector('[data-act=createlib]');
    if (go) go.focus();
  },
  createlib: function () {
    var input = document.getElementById('libname');
    if (!input || !input.value.trim()) { toast('Scrivi un nome per la raccolta'); if (input) input.focus(); return; }
    post('/libraries', { name: input.value.trim() }).then(function (r) {
      return libsChanged('Raccolta creata: ora scegli le cartelle').then(function () {
        location.replace('#/browse/' + r.id);
      });
    }).catch(function (e) { toast(e.message); });
  },
  renamelib: function () {
    var input = document.getElementById('libname');
    if (!input || !input.value.trim()) { toast('Scrivi un nome'); return; }
    send('PATCH', '/libraries/' + cache.rename, { name: input.value.trim() }).then(function () {
      return loadLibs(true).then(function () { toast('Nome cambiato'); history.back(); });
    }).catch(function (e) { toast(e.message); });
  },
  dellib: function (id) {
    var lib = libById(id);
    confirmBox('Eliminare la raccolta «' + (lib ? lib.name : '') + '»?', 'Sì, elimina (i file restano sul PC)', function () {
      api('/libraries/' + id, { method: 'DELETE' }).then(function () {
        return libsChanged('Raccolta eliminata').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  relocate: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var folder = lib && lib.folders[+parts[1]];
    if (folder) relocateFolder(lib, folder).then(render);
  },
  delfolder: function (arg) {
    var parts = arg.split(':'), lib = libById(parts[0]);
    var folder = lib && lib.folders[+parts[1]];
    if (!folder) return;
    confirmBox('Togliere ' + folder.display + ' dalla raccolta?', 'Sì, toglila (i file restano sul PC)', function () {
      post('/libraries/' + lib.id + '/folders/remove', { path: folder.path }).then(function () {
        return libsChanged('Cartella tolta').then(render);
      }).catch(function (e) { toast(e.message); });
    });
  },
  browse: function (path) {
    var target = '#/browse/' + cache.browse.lib + '?path=' + encodeURIComponent(path);
    location.replace(target);
  },
  usefolder: function () {
    addFolder(cache.browse.path).then(function () { history.back(); }, function (e) { toast(e.message); });
  },
  pastefolder: function () {
    var input = document.getElementById('pastepath');
    if (!input || !input.value.trim()) { toast('Incolla prima il percorso'); return; }
    addFolder(input.value.trim()).then(function () { history.back(); }, function (e) { toast(e.message); });
  },

  matchsearch: matchSearch,
  posterpick: function (arg) {
    toast('Cambio la locandina…');
    post('/poster', { kind: cache.posters.kind, id: +cache.posters.id, path: arg })
      .then(function () { toast('Locandina cambiata'); history.back(); }, function (e) { toast(e.message); });
  },
  matchpick: function (arg) {
    toast('Aggiorno la scheda…');
    post('/match', { kind: cache.match.kind, id: +cache.match.id, tmdb_id: +arg })
      .then(function () { toast('Scheda aggiornata'); history.back(); }, function (e) { toast(e.message); });
  }
};

document.addEventListener('click', function (e) {
  if (e.target === modal) { closeModal(); return; }
  var more = e.target.closest ? e.target.closest('[data-menu]') : null;
  if (more) {
    e.preventDefault();
    var owner = more.closest('.card');
    if (owner) openCardMenu(owner.getAttribute('data-key'));
    return;
  }
  var el = e.target.closest ? e.target.closest('[data-act]') : null;
  if (!el) return;
  if (actions[el.getAttribute('data-act')]) { e.preventDefault(); runAction(el.getAttribute('data-act'), el.getAttribute('data-arg'), el); }
});
