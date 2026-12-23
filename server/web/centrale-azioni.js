function cActions() {
  return {
    csrvoff: function (idx) { cOffSheet(idx); },
    cforget: function (sid) {
      var s = (C.list || []).filter(function (x) { return x.sid === sid && x.role === 'owner'; })[0];
      confirmBox('Togliere «' + (s ? s.name || 'PC' : 'il server') + '» dall\'elenco dei tuoi server? Se lo riaccendi andrà ricollegato con il codice.',
        'Sì, togli dall\'elenco', async function () {
          try {
            await cloud('POST', '/servers/' + sid + '/forget', {});
            if (C.sid === sid) { C.sid = ''; cSave(); }
            C.list = null;
            toast('Server tolto dall\'elenco');
            render();
          } catch (e) { toast(e.message); }
        });
    },
    ctvgo: function () {
      var code = cTvClean(fieldValue('ctvcode'));
      if (code.length !== 8) { toast('Il codice della TV ha 8 caratteri'); return; }
      cTvSet(code);
      render();
    },
    ctvok: async function (code) {
      try {
        var r = await cloud('POST', '/tv/' + code, {});
        cache.cTvDone = r.device;
        lastHtml = '';
        render();
      } catch (e) { toast(e.message); }
    },
    // Un altro account: si esce da questo (qui) e il codice resta per dopo l'accesso
    ctvother: function () { cLogout(); },
    cclgo: function () {
      var code = cTvClean(fieldValue('cclcode'));
      if (code.length !== 8) { toast('Il codice ha 8 caratteri'); return; }
      cClaimSet(code);
      cache.cClaim = null;
      location.replace('#/home');
      render();
    },
    cclpick: function (sid) {
      var st = cache.cClaim;
      if (!st) return;
      st.name = claimPickName(st.r.same_machine || [], st.replace, sid, fieldValue('cclname'), st.r.name);
      st.replace = sid;
      lastHtml = '';
      render();
    },
    cclok: async function () {
      var st = cache.cClaim, pending = cClaimPending();
      if (!st || !pending) return;
      var name = fieldValue('cclname').trim();
      if (!name) { toast('Dai un nome al server'); return; }
      var pc = String(pending).split('/')[1] || '';
      var b = { name: name };
      if (st.replace) b.replace = st.replace;
      if (pc) b.pc = pc;
      try {
        var r = await cloud('POST', '/claim/' + st.code, b);
        st.done = r.name || name;
        C.list = null;
        lastHtml = '';
        render();
      } catch (e) { toast(e.message); }
    },
    cclclose: function () {
      cClaimSet(null);
      cache.cClaim = null;
      C.list = null;
      lastHtml = '';
      location.replace('#/home');
      render();
    },
    caddshare: function () {
      navigator.share({ title: 'BunkerPlex per il PC', url: location.origin + '/scarica' }).catch(function () { /* annullato */ });
    },
    ctvclose: function () {
      cTvSet(null);
      cache.cTvDone = null;
      lastHtml = '';
      location.replace('#/home');
      render();
    },
    cedit: function () { cache.cEdit = !cache.cEdit; lastHtml = ''; render(); },
    clook: function (sid) { cLookSheet(sid); },
    // Dalle impostazioni del server in cui sei: l'elenco serve per il suo aspetto attuale
    cmylook: async function () {
      try { await cServers(); cLookSheet(C.sid); } catch (e) { toast(e.message); }
    },
    clookset: async function (arg) {
      var p = String(arg).split(':');
      var patch = { icon: p[1] || '' };
      if (p[2] === 'noimg' || !p[1]) patch.image = '';
      if (p[1]) patch.image = '';      // un'icona scelta prende il posto dell'immagine
      try { await cLookSave(p[0], patch); } catch (e) { toast(e.message); }
    },
    clookimg: async function (sid) {
      try {
        var data = await cPickImage();
        toast('Salvo l\'immagine…');
        await cLookSave(sid, { image: data });
        toast('Immagine salvata');
      } catch (e) {
        if (e.message !== 'Nessuna immagine') toast(e.message);
        else if (modal.hidden) cLookSheet(sid);   // ritaglio annullato: si torna all'aspetto
      }
    },
    // Primo passo: l'email. Un nome utente (senza @) va dritto alla password.
    cnext: async function () {
      var name = fieldValue('lname').trim();
      if (!name) { authErr('Scrivi l\'email'); return; }
      C.error = '';
      try {
        if (name.indexOf('@') < 0) {
          cache.cLogin = { email: name, username: name, activate: false };
        } else {
          var r = await cloud('POST', '/lookup', { email: name });
          cache.cLogin = { email: name, username: r.username, activate: r.activate, needs_name: r.needs_name, token: '' };
        }
        render();
      } catch (e) { authErr(e.message); }
    },
    cback: function () {
      cache.cLogin = null;
      C.error = '';
      render();
    },
    // «Mandami un link»: per entrare, o per attivare l'account
    cmagic: async function () {
      var L = cache.cLogin;
      if (!L) return;
      try {
        await cloud('POST', '/magic/start', { email: L.email });
        L.sent = true;
        C.error = '';
        render();
      } catch (e) { toast(e.message); }
    },
    cmanual: function () {
      if (cache.cLogin) cache.cLogin.manual = true;
      render();
    },
    cnamesave: async function () {
      var name = fieldValue('cname').trim();
      if (!name) { toast('Scegli il tuo nome utente'); return; }
      try {
        var r = await cloud('POST', '/name', { username: name });
        C.user = r.user || C.user;
        C.user.must_change = false;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    clogin: async function () {
      var L = cache.cLogin, pass = fieldValue('lpass');
      if (!L) return;
      if (!pass) { authErr('Scrivi la password'); return; }
      try {
        cEntered(await cloud('POST', '/login', { username: L.username, verifier: await cVerifier(L.username, pass), device: devName(), kind: 'pwa',
          trust: trustFor(L.username) }));
        if (cache.c2fa) cache.c2fa.names = [L.username, L.email];
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) {
        authErr(e.message);
        var pw = byKey('lpass');
        if (pw) { pw.value = ''; pw.focus(); }
      }
    },
    // Attivazione: con il gettone del link basta nome e password; senza, prima la
    // password provvisoria (entra) e poi quella nuova, come prima
    cactivate: async function () {
      var L = cache.cLogin;
      if (!L) return;
      var name = L.needs_name ? fieldValue('cname').trim() : L.username;
      var p1 = fieldValue('cnew'), p2 = fieldValue('cnew2');
      if (L.needs_name && !name) { toast('Scegli il tuo nome utente'); return; }
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      toast('Attivo l\'account…');
      try {
        if (L.token) {
          var body = { email: L.email, token: L.token, verifier: await cVerifier(name, p1), device: devName(), kind: 'pwa' };
          if (L.needs_name) body.new_username = name;
          cEntered(await cloud('POST', '/activate', body));
        } else {
          var old = fieldValue('cold');
          if (!old) { toast('Scrivi la password provvisoria dell\'email'); return; }
          cEntered(await cloud('POST', '/login', { username: L.username, verifier: await cVerifier(L.username, old), device: devName(), kind: 'pwa' }));
          var pb = { verifier: await cVerifier(L.username, old), new_verifier: await cVerifier(name, p1) };
          if (L.needs_name) pb.new_username = name;
          var r = await cloud('POST', '/password', pb);
          C.user = r.user || C.user;
          C.user.must_change = false;
          cSave();
        }
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) { toast(e.message); }
    },
    // Email e Google dell'account, dalle Impostazioni → Account (sempre col servizio)
    cactivity: async function (arg) {
      try {
        var r = await cloud('PUT', '/me/activity', { on: arg === '1' || arg === 1 });
        C.user = r.user || C.user;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    cemailsave: async function () {
      var email = fieldValue('cemail').trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Email non valida'); return; }
      try {
        var r = await cloud('PUT', '/email', { email: email });
        C.user = r.user || C.user;
        cSave();
        toast(email ? 'Ora puoi entrare anche con ' + email : 'Email tolta');
        render();
      } catch (e) { toast(e.message); }
    },
    cgunlink: function () {
      confirmBox('Scollegare Google dal tuo account? Per entrare servirà di nuovo la password.', 'Sì, scollega', async function () {
        try {
          await cloud('DELETE', '/google');
          C.user.google = '';
          cSave();
          toast('Google scollegato');
          render();
        } catch (e) { toast(e.message); }
      });
    },
    cglink: async function () {
      var app = gInBrowser();
      var win = app ? null : window.open('about:blank', '_blank');
      try {
        var r = await cloud('POST', '/google/start', app ? { link: true, device: devLabel(), kind: 'phone', hint: (C.user && C.user.email) || '' }
          : { link: true, device: devLabel(), kind: 'browser', hint: (C.user && C.user.email) || '',
            back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/settings/account' });
        cgSet({ poll: r.poll, url: r.url, at: Date.now(), ttl: r.ttl || 600, seen: false, note: '', link: true });
        if (app) openOutside(r.url);
        else if (win) win.location.href = r.url;
        else { location.href = r.url; return; }
        render();
        cgPoll();
      } catch (e) {
        if (win) win.close();
        toast(e.message);
      }
    },
    cgoogle: async function () {
      // Nell'app Android Google va aperto nel browser del telefono: dentro l'app non
      // accetta l'accesso (e la finestra nuova la' non esiste: restava lo schermo nero)
      var app = gInBrowser();
      var win = app ? null : window.open('about:blank', '_blank');
      try {
        var L = cache.cLogin, typed = fieldValue('lname').trim();
        var hint = L && L.email.indexOf('@') > 0 ? L.email : typed.indexOf('@') > 0 ? typed : '';
        var r = await cloud('POST', '/google/start', app ? { device: devLabel(), kind: 'phone', hint: hint }
          : { device: devLabel(), kind: 'browser', hint: hint, back: (TIZEN_APP ? SITE + '/' : location.origin + location.pathname) + '#/home' });
        cgSet({ poll: r.poll, url: r.url, at: Date.now(), ttl: r.ttl || 600, seen: false, note: '' });
        C.error = '';
        if (app) openOutside(r.url);
        else if (win) win.location.href = r.url;
        else { location.href = r.url; return; }        // finestre bloccate: Google qui, poi si torna
        render();
        cgPoll();
      } catch (e) {
        if (win) win.close();
        authErr(e.message);
      }
    },
    cresetgo: async function () {
      var email = fieldValue('remail').trim();
      if (!email) { toast('Scrivi l\'email'); return; }
      try { await cloud('POST', '/reset/start', { email: email }); cache.cReset = email; render(); } catch (e) { toast(e.message); }
    },
    cresetdone: async function () {
      var code = fieldValue('rcode').trim(), p1 = fieldValue('rpass'), p2 = fieldValue('rpass2');
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      try {
        var u = await cUsername(cache.cReset);
        cEntered(await cloud('POST', '/reset/finish', { email: cache.cReset, code: code, verifier: await cVerifier(u, p1), device: devName(), kind: 'pwa' }));
        cache.cReset = null;
        cache.cResetCode = '';
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) { toast(e.message); }
    },
    cpwsave: async function () {
      var name = C.user.needs_name ? fieldValue('cname').trim() : C.user.username;
      var p1 = fieldValue('cnew'), p2 = fieldValue('cnew2');
      if (p1.length < 8 || p1 !== p2) { toast(p1.length < 8 ? 'Almeno 8 caratteri' : 'Le due password non sono uguali'); return; }
      try {
        var body = { verifier: await cVerifier(C.user.username, fieldValue('cold')), new_verifier: await cVerifier(name, p1) };
        if (C.user.needs_name) body.new_username = name;
        var r = await cloud('POST', '/password', body);
        C.user = r.user || C.user;
        C.user.must_change = false;
        cSave();
        render();
      } catch (e) { toast(e.message); }
    },
    // Un consiglio che sta su un altro server (tuo o di un amico): lo si apre e si va alla scheda
    recopen: async function (arg) {
      var p = String(arg).split(':');
      var list = await cServers(false).catch(function () { return C.list || []; });
      var s = list.filter(function (x) { return x.sid === p[0] && String(x.owner.id) === p[1]; })[0];
      if (!s) { toast('Questo server non è più tra quelli che puoi aprire'); return; }
      if (s.online === false) { toast((s.name || 'Il server') + ' ora è spento'); return; }
      if (cOpenBusy()) return;
      try {
        await cOpen(s);
        var go = '#/home';
        var hit = (await api('/bytmdb?keys=' + encodeURIComponent(p[2])).catch(function () { return {}; }))[p[2]];
        if (hit) go = (hit.kind === 'show' ? '#/show/' : '#/item/') + hit.id;
        else toast('Su questo server il titolo non c\'è più');
        location.replace(go);
      } catch (e) { /* l'errore si legge sopra l'elenco dei server */ }
      render();
    },
    cpick: async function (arg) {
      var s = (C.list || [])[Number(arg)];
      if (!s) return;
      if (cOpenBusy()) return;
      try { await cOpen(s); location.replace('#/home'); } catch (e) { /* l'errore si legge sopra l'elenco dei server */ }
      render();
    },
    crefresh: function () { C.list = null; C.error = ''; render(); },
    srvreleasehere: function () {
      confirmBox('Cedere il server «' + (auth.pc || 'questo server') + '»? Ti mandiamo un\'email: si cede solo dopo che confermi dal link.', 'Sì, manda l\'email', function () {
        post('/server/release').then(function (r) {
          cache.relSent = { sid: 'here', to: r.to || 'la tua email' };
          toast('Email mandata: conferma dal link per cedere il server');
          render();
        }, function (e) { toast(e.message); });
      });
    },
    srvrelease: function () {
      var name = srvLabel();
      confirmBox('Cedere il server «' + name + '»? Ti mandiamo un\'email: si cede solo dopo che confermi dal link.', 'Sì, manda l\'email', function () {
        cloud('POST', '/servers/' + C.sid + '/release').then(function (r) {
          cache.relSent = { sid: C.sid, to: r.to || 'la tua email' };
          toast('Email mandata: conferma dal link per cedere il server');
          render();
        }, function (e) { toast(e.message); });
      });
    },
    // «Collegati in locale»: Chrome chiede il permesso per la rete locale, poi si riprova
    clna: function () {
      cache.lnaAsk = true;
      lnaCache.at = 0;
      toast('Se Chrome lo chiede, tocca «Consenti»');
      cLocalProbe(C.list || []).then(function () { C.list = cSort(C.list || []); render(); });
    },
    // Aperte dall'app senza Internet (setup.html): si torna li'; se no all'accesso
    cappback: function () {
      if (tvCall('closeAppSettings') === true) return;
      location.hash = '#/home';
    }
  };
}

function cLogout() {
  var tok = C.token;
  if (C.base && C.session) {
    fetch(C.base + '/api/auth/logout', { method: 'POST', headers: { 'X-BP-Session': C.session } }).catch(function () {});
  }
  try {
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf('bpSess:') === 0 || k.indexOf('bpTicket:') === 0) localStorage.removeItem(k); });
  } catch (e) { /* niente */ }
  if (tok) cloud('POST', '/logout', {}).catch(function () {});
  cForget();
  location.replace('#/home');
  render();
}
