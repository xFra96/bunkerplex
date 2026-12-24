// ---------------------------------------------------------------- Il server aperto: chi lo vede e chi entra
// Impostazioni → «Condivisione e accesso», e i posti dell'account nella rete di BunkerPlex.

// I dispositivi dell'account nella rete di BunkerPlex: PC e app fuori casa, al massimo 4.
// Togliere libera subito il posto; se questo PC aspetta un posto, si sceglie chi esce.
function devicesLabel(d) {
  var kind = d.kind === 'pc' ? 'PC' : 'App';
  var st = d.online ? dot(true) + ' collegato' : dot(false) + ' spento';
  return { kind: kind, st: st };
}

function devicesPanel(dv) {
  if (!dv || !dv.devices) return '';
  var rows = dv.devices.map(function (d) {
    var l = devicesLabel(d);
    var btn = d.this ? '' : dv.waiting
      ? '<button class="btn f" data-act="devreplace" data-arg="' + esc(d.id) + '" data-key="dev-' + esc(d.id) + '">Togli e fai entrare questo PC</button>'
      : '<button class="btn danger f" data-act="devdel" data-arg="' + esc(d.id) + '" data-key="dev-' + esc(d.id) + '">Togli</button>';
    return '<div class="folder"><div class="where"><b>' + esc(d.label) + (d.this ? ' · questo PC' : '') + '</b><small>' + l.kind + ' · ' + l.st + '</small></div>' + btn + '</div>';
  }).join('');
  return '<div class="panel"><h2>I tuoi dispositivi<small> · ' + dv.devices.length + ' di ' + (dv.limit || 4) + '</small></h2>' +
    (dv.waiting ? '<p>' + dot(false) + ' Questo PC non è entrato nella rete di BunkerPlex: l\'account ha già ' + (dv.limit || 4) +
      ' dispositivi. Scegli quale togliere.</p>' : '') +
    (rows ? '<div class="lib">' + rows + '</div>' : '<p>Nessun dispositivo nella rete, per ora.</p>') +
    '<p class="kvnote">I PC e le app (telefono, tablet, TV fuori casa) con cui raggiungi gli altri server e i tuoi PC. Ogni account ne ha al massimo ' +
    (dv.limit || 4) + ': togline uno per far posto a un altro. Le app si tolgono da sole poco dopo che le chiudi.</p></div>';
}

// Popup quando questo PC non entra nella rete perche' l'account ha gia' 4 dispositivi
function openDevicesPopup() {
  api('/devices').then(function (dv) {
    var opts = (dv.devices || []).filter(function (d) { return !d.this; }).map(function (d) {
      var l = devicesLabel(d);
      return { value: d.id, label: d.label + ' · ' + l.kind + (d.online ? ' · collegato' : ' · spento') };
    });
    opts.push({ value: '', label: 'Non ora' });
    openPicker('Hai già ' + (dv.limit || 4) + ' dispositivi nella rete di BunkerPlex: quale togli per far entrare questo PC?', opts, '', function (id) {
      if (!id) return;
      toast('Tolgo il dispositivo e faccio entrare questo PC…');
      post('/devices/replace', { id: id }).then(function () { toast('Fatto: questo PC è nella rete di BunkerPlex'); render(); },
        function (e) { toast(e.message); });
    });
  }, function () { /* servizio account non raggiungibile: resta la notifica */ });
}

// La condivisione di questo server: un interruttore, il nome e l'aspetto con cui si vede.
// Condividere vuol dire farlo vedere a tutti gli account (Francesco 15/12/2026).
function serverSharePanel(sh) {
  if (!sh) return '';
  var state = sh.sharing ? 'Tutti gli account BunkerPlex vedono le raccolte di questo server'
    : 'Nessun altro vede le raccolte di questo server (tu vedi quelle degli altri). Se condividi, le vedono tutti gli account, in casa e fuori';
  return '<div class="panel"><h2>Condividi con gli altri utenti</h2>' +
    swRow('Condividi le raccolte di questo server con tutti gli altri utenti', !!sh.sharing, 'data-act="afshare" data-arg="' + (sh.sharing ? 0 : 1) + '" data-key="afshare"', state) +
    '<label class="flabel" for="pcname">Nome del server (lo vedono gli altri utenti in «Cosa guardi oggi?»)</label>' +
    '<div class="inline"><input class="field f" id="pcname" data-key="pcname" data-enter="pcname" autocomplete="off" maxlength="30" value="' + esc(sh.pc || '') + '">' +
    '<button class="btn f" data-act="pcname" data-key="pcname-save">Salva</button></div>' +
    (C.sid && C.role === 'owner' ? '<div class="actions"><button class="btn f" data-act="cmylook" data-key="srv-look">Icona o immagine</button></div>' : '') +
    '<p class="kvnote">Gli altri utenti entrano come ospiti: vedono solo le tue raccolte e possono soltanto guardare. Vale solo per questo server: con più server scegli tu quali condividere.</p></div>' +
    guestQualityPanel(sh);
}

// Qualita' per gli amici: la decide chi condivide, perche' i video viaggiano sulla sua
// linea di casa. Sopra il tetto gli amici ricevono il video convertito.
function guestQualityPanel(sh) {
  if (!sh || !sh.guest_quality) return '';
  var opts = [['720', 'Fino a 720p'], ['1080', 'Fino a 1080p'], ['orig', 'Originale']];
  return '<div class="panel"><h2>Qualità per gli altri utenti</h2><div class="actions">' + opts.map(function (o) {
    return '<button class="btn f' + (sh.guest_quality === o[0] ? ' primary' : '') + '" data-act="guestq" data-arg="' + o[0] + '" data-key="guestq-' + o[0] + '">' + o[1] + '</button>';
  }).join('') + '</div><p class="kvnote">Da fuori casa i video passano dalla tua linea: sopra questa qualità arrivano convertiti, da qualsiasi app guardino. «Originale» manda il file com\'è (4K compreso): serve una linea veloce in uscita. Chi guarda dalla tua stessa rete vede sempre l\'originale.</p></div>';
}

// Chi e' entrato in questo server, per chi lo gestisce
function serverUsersPanel(users) {
  if (!users) return '';
  return asection('Chi è entrato qui', 'Se togli un ospite esce da questo server. Il suo account e i suoi visti restano, e finché condividi può rientrare.', users.map(function (x) {
    return '<div class="acct">' + face(x.name, 'mid') + '<div class="ptext"><b>' + esc(x.name) + '</b>' +
      (x.owner ? '<span class="pill">Proprietario</span>' : '') + (x.disabled ? '<span class="pill warn">Disattivato</span>' : '') +
      '<small>' + (x.last ? 'Ultimo uso ' + ago(x.last) : 'Mai entrato') + '</small></div>' +
      (x.owner ? '' : '<div class="pacts"><button class="btn danger f" data-act="srvuserdel" data-arg="' + x.id + '" data-key="srvuser-' + x.id + '">Togli</button></div>') + '</div>';
  }).join(''), 'Nessuno.');
}

// L'ingresso di chi e' in casa quando manca Internet (gruppo «Server»)
function serverAccessPanel(u) {
  if (!u || u.guest || !u.manager) return '';
  return '<div class="panel"><h2>Accesso a questo server</h2>' + swRow('Senza Internet, chi è in casa entra senza password', auth.home_offline !== false,
    'data-act="homeoff" data-arg="' + (auth.home_offline !== false ? 0 : 1) + '" data-key="homeoff"',
    'Solo quando questo server non raggiunge Internet, solo dalla rete di casa: si guarda e basta, le impostazioni non si cambiano') + '</div>';
}

Object.assign(actions, {
  srvuserdel: function (id) {
    confirmBox('Togliere questo ospite da questo server? Potrà rientrare.', 'Sì, togli', function () {
      send('DELETE', '/server/users/' + id).then(function () { toast('Tolto da questo server'); render(); }, function (e) { toast(e.message); });
    });
  },
  pcname: function () {
    post('/pc-name', { name: fieldValue('pcname') }).then(function (r) {
      toast('Questo PC ora si chiama «' + r.pc + '»');
      render();
    }, function (e) { toast(e.message); });
  },
  guestq: function (arg) {
    post('/sharing', { guest_quality: arg }).then(function () { toast('Qualità per gli altri utenti salvata'); render(); }, function (e) { toast(e.message); });
  },
  afshare: function (arg) {
    post('/sharing', { on: arg === '1' }).then(function () { render(); }, function (e) { toast(e.message); });
  },
  homeoff: function (arg) {
    post('/auth/home-offline', { on: arg === '1' }).then(function () {
      toast(arg === '1' ? 'Senza Internet, chi è in casa entra senza password' : 'Anche senza Internet serve il tuo account');
      auth = null;
      render();
    }, function (e) { toast(e.message); });
  },
  devdel: function (id) {
    confirmBox('Togli questo dispositivo dalla rete di BunkerPlex? Per rientrare dovrà avere un posto libero.', 'Togli', function () {
      send('DELETE', '/devices/' + id).then(function () { toast('Dispositivo tolto'); render(); }, function (e) { toast(e.message); });
    });
  },
  devreplace: function (id) {
    toast('Tolgo il dispositivo e faccio entrare questo PC…');
    post('/devices/replace', { id: id }).then(function () { toast('Fatto: questo PC è nella rete di BunkerPlex'); render(); },
      function (e) { toast(e.message); });
  }
});
