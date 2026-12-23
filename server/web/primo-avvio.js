// ---------------------------------------------------------------- Collegamento all'account
// Un server entra in un account quando lo si crea: si entra qui con l'account e lo si
// collega con un tocco (GET/POST /api/server/claim). Dopo si puo' solo togliere
// («Togli dall'elenco» nella scelta dei server). Nessun codice da scrivere altrove.
function claimOpen() {
  var c = auth && auth.claim;
  return !!(c && !c.claimed);
}

function claimCanLink() {
  var u = auth && auth.user;
  return !!(u && u.linked && !u.guest);
}

// Il riquadro: nella pagina di accesso e (panel) in Impostazioni → Account
function claimBox(panel) {
  if (!claimOpen()) return '';
  var body;
  if (claimCanLink()) {
    var st = cache.claimPrev;
    if (!st) {
      body = '<p>Collegalo al tuo account: lo ritrovi tra i tuoi server su ogni dispositivo, anche fuori casa.</p>' +
        '<div class="actions"><button class="btn primary f" data-act="claimprep" data-key="claimprep">Collega al mio account</button></div>';
    } else if (st.taken) {
      body = '<p>Questo server risulta già collegato a un altro account.</p>' +
        '<div class="actions"><button class="btn f" data-act="claimcancel" data-key="claimcancel">Chiudi</button></div>';
    } else {
      body = '<label class="flabel" for="claimname">Nome del server</label>' +
        '<input class="field f" id="claimname" data-key="claimname" maxlength="40" autocomplete="off" data-enter="claimgo" value="' + esc(st.name) + '">' +
        sameMachineHtml(st.same_machine || [], st.replace, 'claimpick') +
        '<div class="actions"><button class="btn primary f" data-act="claimgo" data-key="claimgo">' + (st.replace ? 'Sostituisci e collega' : 'Collega') + '</button>' +
        '<button class="btn f" data-act="claimcancel" data-key="claimcancel">Annulla</button></div>';
    }
  } else {
    // Non si e' ancora entrati con l'account (o con uno che non puo' collegarlo)
    if (auth.user) return '';
    body = '<p>Entra qui sopra con il tuo account BunkerPlex: il server si collega da solo e lo ritrovi su ogni dispositivo.</p>' +
      (cache.claimNoQr ? '<div class="actions"><button class="btn f" data-act="claimqr" data-key="claimqr">Usa il QR dal telefono</button></div>' : '');
  }
  return '<div class="' + (panel ? 'panel ' : '') + 'claimbox"><h2>Questo server non è collegato a un account</h2>' + body + '</div>';
}

function claimPanel() { return claimBox(true); }

// I tuoi server sulla stessa macchina: quelli spenti si possono sostituire, quelli accesi restano a parte
function sameMachineHtml(same, sel, act) {
  var off = same.filter(function (s) { return !s.online; });
  var on = same.filter(function (s) { return s.online; });
  var html = '';
  if (off.length) {
    html += '<p class="flabel">Sulla stessa macchina</p><div class="cpicks">' + off.map(function (s) {
      return '<button class="cpick f' + (sel === s.sid ? ' on' : '') + '" data-act="' + act + '" data-arg="' + esc(s.sid) + '" data-key="cl-' + esc(s.sid) + '" aria-pressed="' + (sel === s.sid) + '">' +
        'Sostituisce «' + esc(s.name) + '» (stessa macchina, spento)<small>Prende il suo posto: nome, aspetto e condivisione' +
        (s.seen ? ' · visto ' + esc(ago(s.seen)) : '') + (s.version ? ' · ' + esc(srvVersion(s.version)) : '') + '</small></button>';
    }).join('') +
      '<button class="cpick f' + (!sel ? ' on' : '') + '" data-act="' + act + '" data-arg="" data-key="cl-new" aria-pressed="' + !sel + '">Tienilo come nuovo server' +
      '<small>' + (off.length === 1 ? '«' + esc(off[0].name) + '» resta nell\'elenco, spento' : 'Quelli di prima restano nell\'elenco, spenti') + '</small></button></div>';
  }
  return html + on.map(function (s) {
    return '<p class="claimwarn">Sulla stessa macchina c\'è già «' + esc(s.name) + '» acceso: saranno due server separati.</p>';
  }).join('');
}

// Il nome proposto segue la scelta (quello del server sostituito o quello nuovo), se non l'hai cambiato tu
function claimPickName(same, oldSel, newSel, typed, fresh) {
  function def(sid) {
    var s = same.filter(function (x) { return x.sid === sid; })[0];
    return s ? s.name : (fresh || '');
  }
  return typed && typed !== def(oldSel) ? typed : def(newSel);
}

function claimPrepare() {
  api('/server/claim').then(function (r) {
    if (r.claimed) { auth = null; render(); return; }
    // Proposta: sostituire il primo tuo server spento sulla stessa macchina (prende il suo nome)
    var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
    cache.claimPrev = { same_machine: r.same_machine || [], taken: !!r.taken, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    render();
  }, function (e) { toast(e.message); });
}

function claimConfirm() {
  var st = cache.claimPrev;
  if (!st) return;
  var name = fieldValue('claimname').trim();
  if (!name) { toast('Dai un nome al server'); return; }
  toast('Collego il server…');
  post('/server/claim', st.replace ? { name: name, replace: st.replace } : { name: name }).then(function (c) {
    cache.claimPrev = null;
    toast(c.claimed ? 'Fatto: «' + (c.name || name) + '» è nel tuo account' : 'Collegamento in corso…');
    auth = null;
    render();
  }, function (e) { toast(e.message); });
}

// Entrato qui con l'account su un server non ancora collegato: si collega da solo, con
// il nome proposto (e al posto del tuo server spento sulla stessa macchina, se c'e').
// Se qualcosa non va resta il riquadro con «Collega al mio account» (vedi claimBox).
function claimAuto() {
  cache.claimAuto = true;
  api('/server/claim').then(function (r) {
    if (r.claimed) { auth = null; render(); return; }
    var old = (r.same_machine || []).filter(function (x) { return !x.online; })[0];
    var st = { same_machine: r.same_machine || [], taken: !!r.taken, replace: old ? old.sid : '', name: old ? old.name : (r.name || '') };
    if (st.taken || !st.name) { cache.claimPrev = st; render(); return; }
    return post('/server/claim', st.replace ? { name: st.name, replace: st.replace } : { name: st.name }).then(function (c) {
      if (!c.claimed) return;
      toast('Fatto: «' + (c.name || st.name) + '» è nel tuo account');
      auth = null;
      if (location.hash === '' || location.hash === '#/' || location.hash === '#/home') location.hash = '#/scegli';
      render();
    });
  }).catch(function () { /* resta il riquadro in Impostazioni → Account */ });
}

// Il segno di questo browser per il QR: chi lo inquadra e conferma fa entrare questo browser
function claimPcSign() {
  if (!cache.claimPc) {
    var a = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(a);
    cache.claimPc = Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  return cache.claimPc;
}

// Server appena installato, non ancora di nessuno: a sinistra il QR da inquadrare col
// telefono (dove sei gia' entrato in BunkerPlex), a destra il codice; sotto si entra
// anche qui con l'account e il server si collega da solo. Intanto si chiede se e' fatto.
async function claimLoginPage() {
  var pc = claimPcSign();
  var r;
  try {
    r = await api('/auth/claim-screen?pc=' + pc);
  } catch (e) {
    cache.claimNoQr = true;            // senza Internet o servizio: solo l'accesso qui
    return loginPage();
  }
  if (r.claimed) { claimDone(r); return '<div class="page"></div>'; }
  var here = location.hash;
  clearInterval(cache.claimTimer);
  cache.claimTimer = setInterval(function () {
    if (location.hash !== here || (auth && auth.user) || !claimOpen()) { clearInterval(cache.claimTimer); return; }
    api('/auth/claim-screen?pc=' + pc).then(function (x) {
      if (!x.claimed) {
        if (x.code !== r.code) { clearInterval(cache.claimTimer); render(); }    // codice nuovo
        return;
      }
      clearInterval(cache.claimTimer);
      claimDone(x);
    }, function () { /* rete: si riprova */ });
  }, 3000);
  var site = (auth.central || '').replace(/^https?:\/\//, '');
  return '<div class="auth"><div class="tvlink">' +
    '<div class="authbrand">' + LOGO + '<span><b>Bunker</b>Plex</span></div>' +
    '<h1>Collega questo server al tuo account</h1>' +
    '<p class="authsub">Un passo solo: poi <b>' + esc(r.name || auth.pc || 'questo server') + '</b> compare tra i tuoi server su ogni dispositivo.</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span>In attesa della conferma…</span></div>' +
    '<div class="tvcols">' +
      (r.svg ? '<div class="tvcol"><div class="qrtile big" role="img" aria-label="Codice QR per collegare il server">' + r.svg + '</div>' +
        '<b>Inquadra il QR</b><small>con il telefono dove usi BunkerPlex e premi <b>Aggiungi ai miei server</b>: questa pagina entra da sola</small></div>' +
        '<div class="tvor"><span>oppure</span></div>' : '') +
      '<div class="tvcol"><small class="tvstep">In BunkerPlex, su <b>Cosa guardi oggi?</b> → <b>Aggiungi il tuo server</b>' +
        (site ? ' (o su <span class="num">' + esc(site) + '</span>)' : '') + ', scrivi</small>' +
        '<div class="tvcode num">' + esc(r.code.slice(0, 4)) + '<i></i>' + esc(r.code.slice(4)) + '</div>' +
        '<small>Il codice cambia da solo ogni 15 minuti</small></div>' +
    '</div>' +
    '<div class="tvmore"><button class="btn f" data-act="claimhere" data-key="claimhere">Oppure entra qui con il tuo account</button></div>' +
    '</div></div>';
}

// Collegato (dal telefono): se questo browser ha mostrato il QR e' entrato come
// proprietario (cookie gia' messo). Niente scelta del server: subito i video.
function claimDone(x) {
  clearInterval(cache.claimTimer);
  auth = null;
  if (!x.entered) { setTimeout(render, 0); return; }
  toast('Fatto: «' + (x.name || '') + '» è nel tuo account');
  loadAuth().then(function () {
    location.hash = '#/scegli';
    render();
  }, function () { render(); });
}

// «Scegli i tuoi video»: le cartelle con video trovate sui dischi, gia' spuntate
function suggestPage() {
  var st = cache.suggest;
  if (!st) {
    st = cache.suggest = { loading: true, off: {} };
    api('/setup/suggest').then(function (r) {
      st.loading = false;
      st.folders = r.folders || [];
      if (location.hash === '#/scegli') render();
    }, function (e) { st.loading = false; st.error = e.message; if (location.hash === '#/scegli') render(); });
  }
  var body;
  if (st.loading) {
    body = '<div class="authwait"><i class="spinner"></i><span>Cerco i video sui dischi del PC…</span></div>';
  } else if (st.error || !st.folders.length) {
    body = '<p>' + esc(st.error || 'Non ho trovato cartelle con video sui dischi collegati.') + ' Scegli tu la cartella: se i video sono su un disco esterno, collegalo prima.</p>' +
      '<div class="actions"><a class="btn primary f" href="#/newlib" data-key="sgmanual">Scegli una cartella</a>' +
      '<button class="btn f" data-act="suggestagain" data-key="suggestagain">Cerca di nuovo</button></div>';
  } else {
    var n = st.folders.filter(function (f) { return !st.off[f.path]; }).length;
    body = '<div class="cpicks">' + st.folders.map(function (f, i) {
      var on = !st.off[f.path];
      return '<button class="cpick f' + (on ? ' on' : '') + '" data-act="suggesttoggle" data-arg="' + i + '" data-key="sg-' + i + '" aria-pressed="' + on + '">' +
        (on ? '✓ ' : '') + esc(f.where) + '<small>' + f.count + ' video · ' + (f.kind === 'shows' ? 'sembrano serie TV' : 'sembrano film') +
        ' · raccolta «' + esc(f.name) + '»</small></button>';
    }).join('') + '</div>' +
      '<div class="actions"><button class="btn primary f" data-act="suggestgo" data-key="suggestgo"' + (n ? '' : ' disabled') + '>' +
        (n ? 'Aggiungi ' + (n === 1 ? 'questa cartella' : 'queste ' + n + ' cartelle') : 'Scegli almeno una cartella') + '</button>' +
      '<a class="btn f" href="#/newlib" data-key="sgmanual">Un\'altra cartella</a></div>';
  }
  return '<div class="page"><div class="panel" style="max-width:44rem;margin:2rem auto"><h1>Scegli i tuoi video</h1>' +
    '<p>Ho guardato nei dischi del PC: queste cartelle hanno dei video. Togli la spunta a quelle che non vuoi. ' +
    'BunkerPlex legge soltanto, non tocca mai i tuoi file; locandine e trame arrivano da sole.</p>' + body +
    '<p class="kvnote" style="margin-top:1rem"><a class="link f" href="#/home" data-key="sgskip">Lo faccio dopo</a></p></div></div>';
}

function suggestGo() {
  var st = cache.suggest;
  if (!st || !st.folders) return;
  var byName = {}, order = [];
  st.folders.forEach(function (f) {
    if (st.off[f.path]) return;
    if (!byName[f.name]) { byName[f.name] = []; order.push(f.name); }
    byName[f.name].push(f.path);
  });
  if (!order.length) return;
  toast('Aggiungo le raccolte…');
  order.reduce(function (p, name) {
    return p.then(function () { return post('/libraries', { name: name, folders: byName[name] }); });
  }, Promise.resolve()).then(function () {
    cache.suggest = null;
    toast(order.length === 1 ? 'Raccolta «' + order[0] + '» aggiunta: i titoli compaiono tra poco' : order.length + ' raccolte aggiunte: i titoli compaiono tra poco');
    location.hash = '#/home';
  }, function (e) { toast(e.message); cache.suggest = null; render(); });
}

Object.assign(actions, {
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
  claimcancel: function () { cache.claimPrev = null; render(); },
  suggesttoggle: function (i) {
    var st = cache.suggest, f = st && st.folders && st.folders[+i];
    if (!f) return;
    st.off[f.path] = !st.off[f.path];
    render();
  },
  suggestgo: function () { suggestGo(); },
  suggestagain: function () { cache.suggest = null; render(); }
});
