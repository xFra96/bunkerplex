// ---- PWA centrale: «Continua con Google»

// «Continua con Google» qui: Google in una finestra nuova (o in questa, se il browser
// blocca le finestre: al ritorno si riprende da sessionStorage). Intanto una pagina
// d'attesa dice cosa succede, con «Riapri Google» e «Annulla».
function cgLoad() {
  if (cache.cg !== undefined) return cache.cg;
  cache.cg = null;
  try {
    var s = JSON.parse(sessionStorage.getItem('bp-cg') || 'null');
    if (s && Date.now() - s.at < (s.ttl - 30) * 1000) { cache.cg = s; setTimeout(cgPoll, 500); }
  } catch (e) { /* niente */ }
  return cache.cg;
}

function cgSet(g) {
  cache.cg = g;
  try { if (g) sessionStorage.setItem('bp-cg', JSON.stringify(g)); else sessionStorage.removeItem('bp-cg'); } catch (e) { /* niente */ }
}

function cgPoll() {
  var g = cache.cg;
  if (!g || g.polling) return;
  g.polling = true;
  var step = function () {
    if (cache.cg !== g) return;
    if (Date.now() - g.at > (g.ttl - 30) * 1000) { cgSet(null); C.error = 'Tempo scaduto: riprova «Continua con Google»'; render(); return; }
    cloud('POST', '/google/poll', { poll: g.poll }).then(function (p) {
      if (cache.cg !== g) return;
      if (p.done && g.link) {
        cgSet(null);
        if (p.user) { C.user = p.user; cSave(); }
        toast('Google collegato al tuo account');
        location.replace('#/settings/account');
        render();
        return;
      }
      if (p.done && p.token) {
        cgSet(null);
        cEntered(p, true);
        cache.cLogin = null;
        location.replace('#/home');
        render();
        return;
      }
      if (p.seen !== g.seen || (p.note || '') !== (g.note || '')) {
        g.seen = p.seen; g.note = p.note || '';
        cgStatus(g);
      }
      setTimeout(step, 2000);
    }, function (e) {
      if (cache.cg !== g) return;
      if (!e.status) { setTimeout(step, 4000); return; }   // rete: si riprova
      cgSet(null);
      C.error = e.message;
      render();
    });
  };
  setTimeout(step, 1500);
}

// L'app Android (telefono o TV) apre Google nel browser del dispositivo
function gInBrowser() { return APP && typeof tvApp.openUrl === 'function'; }

function cgStatus(g) {
  var el = document.getElementById('gstatus');
  if (!el) return;
  var kind = g.note ? 'warn' : g.seen ? 'ok' : '';
  el.className = 'gstatus' + (kind ? ' ' + kind : '');
  el.lastChild.textContent = g.note ? 'Non riuscito: ' + g.note
    : g.seen ? 'Scegli il tuo account nella finestra di Google' : gInBrowser() ? 'Google si apre nel browser…' : 'Apro Google…';
}

function cGooglePage(g) {
  setTimeout(function () { cgStatus(g); }, 0);
  return authShell('<h1>' + (g.link ? 'Collega Google' : 'Continua con Google') + '</h1>' +
    '<p class="authsub">Scegli il tuo account nella finestra di Google: ' + (g.link ? 'qui si collega da solo' : 'qui entri da solo') + '</p>' +
    '<div class="gstatus" id="gstatus"><i></i><span></span></div>' +
    '<button class="gbtn f" data-autofocus data-act="cgreopen" data-key="cgreopen">' + GOOGLE_G + '<span>Riapri Google</span></button>' +
    '<button class="authlink f" data-act="cgcancel" data-key="cgcancel">Annulla</button>');
}

// Il nome del dispositivo nell'elenco dell'account: il dispositivo e il browser, in breve
function devLabel() {
  return UA.os + (UA.browser ? ' · ' + UA.browser : '');
}

function cAuthActions() {
  return {
    cgreopen: function () {
      var g = cache.cg;
      if (!g) return;
      if (gInBrowser()) { openOutside(g.url); return; }
      var w = window.open(g.url, '_blank');
      if (!w) location.href = g.url;
    },
    c2fago: async function () {
      var f = cache.c2fa, code = fieldValue('tfacode').trim();
      if (!f) return;
      if (!code) { authErr('Scrivi il codice dell\'app'); return; }
      try {
        var r = await cloud('POST', '/login/2fa', { ticket: f.ticket, code: code, device: devLabel(), kind: 'pwa', remember: rememberChecked() });
        cache.c2fa = null;
        trustSave([f.user].concat(f.names || []), r.trust);
        cEntered(r, f.offer);
        cache.cLogin = null;
        location.replace('#/home');
        render();
      } catch (e) {
        if (!/sbagliato/i.test(e.message)) { cache.c2fa = null; C.error = e.message; render(); return; }
        authErr(e.message);
        var el = byKey('tfacode');
        if (el) { el.value = ''; el.focus(); }
      }
    },
    c2facancel: function () { cache.c2fa = null; C.error = ''; render(); },
    cgcancel: function () {
      cgSet(null);
      render();
    }
  };
}

// ---- Sicurezza dell'accesso (Impostazioni → Account): verifica in due passaggi
//
// Ogni modifica passa da «Conferma che sei tu» (password o codice dell'app) se la
// sessione non l'ha fatto da poco: lo decide il servizio (risposta {reauth}). Ogni
// cambio arriva anche via email.

// QR (ISO 18004) per l'app di autenticazione: byte, correzione M, versioni 1-10.
// Le righe di 0 e 1 (senza bordo), come il campo "qr" del server.
function qrRows(text, forceVersion, forceMask) {
  var data = Array.prototype.slice.call(new TextEncoder().encode(text));
  // [data codewords per blocco...] e codewords di correzione per blocco, livello M
  var BLOCKS = [null, [[16], 10], [[28], 16], [[44], 26], [[32, 32], 18], [[43, 43], 24], [[27, 27, 27, 27], 16],
    [[31, 31, 31, 31], 18], [[38, 38, 39, 39], 22], [[36, 36, 36, 37, 37], 22], [[43, 43, 43, 43, 44], 26]];
  var ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var ver = 0;
  for (var v = 1; v <= 10; v++) {
    var cap = BLOCKS[v][0].reduce(function (a, b) { return a + b; }, 0);
    if (4 + (v < 10 ? 8 : 16) + data.length * 8 <= cap * 8) { ver = v; break; }
  }
  if (forceVersion) ver = forceVersion;
  if (!ver) return [];
  var blocks = BLOCKS[ver][0], ecLen = BLOCKS[ver][1];
  var capBytes = blocks.reduce(function (a, b) { return a + b; }, 0);
  // Bit dei dati: modo byte, lunghezza, dati, terminatore, riempitivo
  var bits = [];
  var put = function (val, n) { for (var i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4);
  put(data.length, ver < 10 ? 8 : 16);
  data.forEach(function (b) { put(b, 8); });
  put(0, Math.min(4, capBytes * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  var words = [];
  for (var i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (var pad = 0; words.length < capBytes; pad++) words.push(pad % 2 ? 0x11 : 0xEC);
  // Reed-Solomon su GF(256) (polinomio 0x11D)
  var EXP = [], LOG = [];
  for (var e = 0, x = 1; e < 255; e++) { EXP[e] = x; LOG[x] = e; x <<= 1; if (x & 256) x ^= 0x11D; }
  var mul = function (a, b) { return a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0; };
  var gen = [1];
  for (var d = 0; d < ecLen; d++) {
    var next = new Array(gen.length + 1).fill(0);
    for (var j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[d]); }
    gen = next;
  }
  var dataBlocks = [], ecBlocks = [], off = 0;
  blocks.forEach(function (n) {
    var blk = words.slice(off, off + n);
    off += n;
    var rem = new Array(ecLen).fill(0);
    blk.forEach(function (w) {
      var f = w ^ rem[0];
      rem.shift(); rem.push(0);
      for (var k = 0; k < ecLen; k++) rem[k] ^= mul(gen[k + 1], f);
    });
    dataBlocks.push(blk);
    ecBlocks.push(rem);
  });
  // Intreccio dei blocchi
  var all = [], maxLen = Math.max.apply(null, blocks);
  for (var c = 0; c < maxLen; c++) dataBlocks.forEach(function (b) { if (c < b.length) all.push(b[c]); });
  for (c = 0; c < ecLen; c++) ecBlocks.forEach(function (b) { all.push(b[c]); });

  var size = ver * 4 + 17;
  var m = [], fixed = [];
  for (var r = 0; r < size; r++) { m.push(new Array(size).fill(0)); fixed.push(new Array(size).fill(false)); }
  var set = function (r, c, on) { m[r][c] = on ? 1 : 0; fixed[r][c] = true; };
  // Riconoscimento (tre angoli) con il margine chiaro
  [[0, 0], [0, size - 7], [size - 7, 0]].forEach(function (p) {
    for (var dr = -1; dr <= 7; dr++) for (var dc = -1; dc <= 7; dc++) {
      var rr = p[0] + dr, cc = p[1] + dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      var on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      set(rr, cc, on);
    }
  });
  // Allineamento
  var al = ALIGN[ver];
  al.forEach(function (ar) {
    al.forEach(function (ac) {
      if (fixed[ar][ac]) return;
      for (var dr = -2; dr <= 2; dr++) for (var dc = -2; dc <= 2; dc++) {
        set(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    });
  });
  // Righe di temporizzazione
  for (i = 8; i < size - 8; i++) { if (!fixed[6][i]) set(6, i, i % 2 === 0); if (!fixed[i][6]) set(i, 6, i % 2 === 0); }
  // Spazi per formato e versione (si riempiono dopo), poi il modulo scuro
  for (i = 0; i < 9; i++) { if (!fixed[8][i]) set(8, i, false); if (!fixed[i][8]) set(i, 8, false); }
  for (i = 0; i < 8; i++) { set(8, size - 1 - i, false); set(size - 1 - i, 8, false); }
  set(size - 8, 8, true);
  if (ver >= 7) for (i = 0; i < 6; i++) for (j = 0; j < 3; j++) { set(i, size - 11 + j, false); set(size - 11 + j, i, false); }
  // Dati a zig-zag
  var bitAt = 0, total = all.length * 8;
  for (var col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (var cnt = 0; cnt < size; cnt++) {
      var row = ((col + 1) & 2) ? cnt : size - 1 - cnt;
      for (var t = 0; t < 2; t++) {
        var cc2 = col - t;
        if (fixed[row][cc2]) continue;
        m[row][cc2] = bitAt < total ? (all[bitAt >> 3] >>> (7 - (bitAt & 7))) & 1 : 0;
        bitAt++;
      }
    }
  }
  var MASKS = [function (r, c) { return (r + c) % 2 === 0; }, function (r) { return r % 2 === 0; }, function (r, c) { return c % 3 === 0; },
    function (r, c) { return (r + c) % 3 === 0; }, function (r, c) { return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; },
    function (r, c) { return (r * c) % 2 + (r * c) % 3 === 0; }, function (r, c) { return ((r * c) % 2 + (r * c) % 3) % 2 === 0; },
    function (r, c) { return ((r + c) % 2 + (r * c) % 3) % 2 === 0; }];
  // Codice BCH: il valore seguito dal resto della divisione per poly (grado deg)
  var bch = function (val, poly, deg) {
    var r = val << deg;
    for (var i2 = 31 - Math.clz32(r); i2 >= deg; i2--) if ((r >>> i2) & 1) r ^= poly << (i2 - deg);
    return (val << deg) | r;
  };
  var withMask = function (mask) {
    var g = m.map(function (rr, r) { return rr.map(function (val, c) { return !fixed[r][c] && MASKS[mask](r, c) ? val ^ 1 : val; }); });
    var fmt = bch((0 << 3) | mask, 0x537, 10) ^ 0x5412;      // livello M = 00
    for (var k = 0; k < 15; k++) {
      var on = (fmt >>> k) & 1;
      // Prima copia, attorno all'angolo in alto a sinistra
      if (k <= 5) g[k][8] = on; else if (k === 6) g[7][8] = on; else if (k === 7) g[8][8] = on;
      else if (k === 8) g[8][7] = on; else g[8][14 - k] = on;
      // Seconda copia: in alto a destra (0-7) e in basso a sinistra (8-14)
      if (k < 8) g[8][size - 1 - k] = on; else g[size - 15 + k][8] = on;
    }
    if (ver >= 7) {
      var vi = bch(ver, 0x1F25, 12);
      for (k = 0; k < 18; k++) {
        var b = (vi >>> k) & 1, a = Math.floor(k / 3), bb = size - 11 + (k % 3);
        g[a][bb] = b; g[bb][a] = b;
      }
    }
    return g;
  };
  // Penalita' (per scegliere la maschera migliore)
  var penalty = function (g) {
    var p = 0, n = g.length, dark = 0;
    var lines = function (get) {
      for (var a = 0; a < n; a++) {
        var run = 1, line = [];
        for (var b = 0; b < n; b++) line.push(get(a, b));
        for (b = 1; b <= n; b++) {
          if (b < n && line[b] === line[b - 1]) run++;
          else { if (run >= 5) p += run - 2; run = 1; }
        }
        var s = '0000' + line.join('') + '0000';
        for (var idx = s.indexOf('1011101'); idx >= 0; idx = s.indexOf('1011101', idx + 1)) {
          if (s.substr(idx - 4, 4) === '0000' || s.substr(idx + 7, 4) === '0000') p += 40;
        }
      }
    };
    lines(function (a, b) { return g[a][b]; });
    lines(function (a, b) { return g[b][a]; });
    for (var r = 0; r < n - 1; r++) for (var c = 0; c < n - 1; c++) {
      var v = g[r][c];
      if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) p += 3;
    }
    g.forEach(function (rr) { rr.forEach(function (v) { dark += v; }); });
    p += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
    return p;
  };
  var best = null, bestP = Infinity;
  for (var mk = 0; mk < 8; mk++) {
    if (forceMask !== undefined && mk !== forceMask) continue;
    var g = withMask(mk), pp = penalty(g);
    if (pp < bestP) { bestP = pp; best = g; }
  }
  return best.map(function (rr) { return rr.join(''); });
}

function qrSvgRows(rows) {
  if (!rows || !rows.length) return '';
  var n = rows.length + 4, d = '';
  rows.forEach(function (row, y) {
    for (var x = 0; x < row.length; x++) if (row.charAt(x) === '1') d += 'M' + (x + 2) + ' ' + (y + 2) + 'h1v1h-1z';
  });
  return '<svg viewBox="0 0 ' + n + ' ' + n + '" shape-rendering="crispEdges" aria-hidden="true"><rect width="' + n + '" height="' + n +
    '" fill="#effaf4"/><path d="' + d + '" fill="#06100b"/></svg>';
}

// Lo stato del pannello: dati dal servizio e il passo in corso
// Dove sta la 2FA: il servizio account. Dalla PWA centrale ci si parla
// direttamente; dal server di casa (anche nell'app) si passa da /api/auth/sec.
function secDirect() { return !!(CENTRAL && C.token); }

function secApi(method, path, body) {
  if (secDirect()) return cloud(method, path, body);
  return method === 'GET' ? api('/auth/sec' + path) : send(method, '/auth/sec' + path, body);
}

function secState() {
  if (!cache.sec) cache.sec = { mode: '', err: '' };
  return cache.sec;
}

async function secLoad() {
  var st = secState();
  try {
    var r = await Promise.all([secApi('GET', '/sec'), secApi('GET', '/2fa')]);
    st.mail = !!r[0].mail;
    st.password = r[0].password !== false;
    st.tfa = r[1];
    st.loadErr = '';
  } catch (e) { st.loadErr = e.message; }
  secDraw();
}

function secDraw() {
  var box = document.getElementById('secbox');
  if (!box) return;
  box.innerHTML = secHtml();
  enhancePasswords(box);
  var f = box.querySelector('[data-autofocus]');
  if (f && secState().mode) f.focus();
}

// Il riquadro, per una pagina: nella PWA centrale si riempie da solo
function secBox() {
  if (!secDirect() && !(auth && auth.user && auth.user.linked && auth.cloud)) return '';
  setTimeout(secLoad, 0);
  return '<div id="secbox" class="secbox">' + secWait() + '</div>';
}

function secWait() { return '<div class="secsec"><h2>Verifica in due passaggi</h2><p>Un attimo…</p></div>'; }

function secHtml() {
  var st = secState();
  var err = st.err ? '<p class="secerr" role="alert">' + esc(st.err) + '</p>' : '';
  if (st.loadErr) return '<div class="secsec"><h2>Sicurezza dell\'accesso</h2><p class="secerr">' + esc(st.loadErr) + '</p></div>';
  if (!st.tfa) return secWait();
  var cancel = '<button class="btn f" data-act="seccancel" data-key="seccancel">Annulla</button>';
  var code = function (id, act) {
    return '<input class="field f num" id="' + id + '" data-key="' + id + '" data-autofocus inputmode="numeric" autocomplete="one-time-code" ' +
      'maxlength="11" data-enter="' + act + '" placeholder="Codice">';
  };

  if (st.mode === 'verify') {
    var tfaOn = st.tfa && st.tfa.on;
    return '<div class="secsec"><h2>Conferma che sei tu</h2><p>Per cambiare la verifica in due passaggi, prima conferma che sei tu.</p>' + err +
      (st.password ? '<input class="field f" id="secpw" data-key="secpw" data-autofocus type="password" autocomplete="current-password" ' +
        'data-enter="secverify" placeholder="La tua password">' : '') +
      (tfaOn ? '<p><small>Oppure il codice dell\'app di autenticazione:</small></p>' + code('seccode', 'secverify').replace(' data-autofocus', st.password ? '' : ' data-autofocus') : '') +
      '<div class="actions">' + (st.password || tfaOn ? '<button class="btn primary f" data-act="secverify" data-key="secverify">Conferma</button>' : '') +
      cancel + '</div>' +
      (!st.password && !tfaOn ? '<p><small>Il tuo account entra con Google: esci e rientra con Google, poi hai 10 minuti per le modifiche.</small></p>' : '') +
      '</div>';
  }
  if (st.mode === 'setup' && st.setup) {
    var key = st.setup.secret.replace(/(.{4})/g, '$1 ').trim();
    return '<div class="secsec"><h2>Attiva la verifica in due passaggi</h2>' +
      '<p>1. Apri un\'app di autenticazione (Google Authenticator, Microsoft Authenticator, 1Password…) e aggiungi BunkerPlex:</p>' +
      '<div class="secqr"><div class="qrtile" role="img" aria-label="Codice QR per l\'app di autenticazione">' + qrSvgRows(qrRows(st.setup.uri)) + '</div>' +
      '<div><p><small>Inquadra il QR, oppure scrivi questa chiave:</small></p><p class="seckey">' + esc(key) + '</p>' +
      (PHONE_APP || UA.ios || UA.android ? '<p><a class="btn f" href="' + esc(st.setup.uri) + '" data-key="secotp">Apri nell\'app di autenticazione</a></p>' : '') +
      '</div></div>' +
      '<p>2. Scrivi il codice a 6 cifre che mostra l\'app:</p>' + err + code('secnew', 'tfaenable') +
      '<div class="actions"><button class="btn primary f" data-act="tfaenable" data-key="tfaenable">Attiva</button>' + cancel + '</div></div>';
  }
  if (st.mode === 'codes' && st.codes) {
    return '<div class="secsec"><h2>Codici di recupero</h2>' +
      '<p>Servono se perdi il telefono: ognuno vale <b>una volta sola</b>. Salvali adesso in un posto sicuro (non li vedrai più).</p>' +
      '<div class="reccodes">' + st.codes.map(function (c) { return '<span>' + esc(c) + '</span>'; }).join('') + '</div>' +
      '<div class="actions"><button class="btn f" data-act="seccopy" data-key="seccopy">Copia</button>' +
      '<button class="btn f" data-act="secsave" data-key="secsave">Scarica</button>' +
      '<button class="btn primary f" data-autofocus data-act="secdone" data-key="secdone">Li ho salvati</button></div></div>';
  }
  if (st.mode === 'tfaoff' || st.mode === 'tfanew') {
    return '<div class="secsec"><h2>' + (st.mode === 'tfaoff' ? 'Disattiva la verifica in due passaggi' : 'Nuovi codici di recupero') + '</h2>' +
      '<p>Scrivi il codice dell\'app di autenticazione (o uno di recupero).' + (st.mode === 'tfanew' ? ' I codici di prima non varranno più.' : '') + '</p>' +
      err + code('secoff', st.mode === 'tfaoff' ? 'tfadisable' : 'tfarecovery') +
      '<div class="actions"><button class="btn ' + (st.mode === 'tfaoff' ? 'danger' : 'primary') + ' f" data-act="' + (st.mode === 'tfaoff' ? 'tfadisable' : 'tfarecovery') +
      '" data-key="secoffgo">' + (st.mode === 'tfaoff' ? 'Disattiva' : 'Crea i codici') + '</button>' + cancel + '</div></div>';
  }
  // Il riepilogo
  var t = st.tfa;
  return '<div class="secsec"><h2>Verifica in due passaggi</h2>' +
    (t.on ? '<p>' + dot(true) + ' Attiva: dopo la password serve il codice dell\'app di autenticazione. Codici di recupero rimasti: <b>' + t.recovery_left + '</b>' +
        (t.trusted ? '. Dispositivi ricordati: <b>' + t.trusted + '</b>' : '') + '.</p>' +
        '<div class="actions"><button class="btn f" data-act="tfanewask" data-key="tfanewask">Nuovi codici di recupero</button>' +
        (t.trusted ? '<button class="btn f" data-act="tfaforget" data-key="tfaforget">Dimentica i dispositivi ricordati</button>' : '') +
        '<button class="btn danger f" data-act="tfaoffask" data-key="tfaoffask">Disattiva</button></div>'
      : st.password ? '<p>Dopo la password serve anche un codice a 6 cifre da un\'app sul telefono. ' +
        'Chi scopre la tua password non entra lo stesso.</p><div class="actions"><button class="btn primary f" data-act="tfaon" data-key="tfaon">Attiva</button></div>'
      : '<p>Il tuo account entra con Google, che ha già la sua verifica: qui non serve.</p>') +
    (st.mail ? '<p><small>Ogni modifica ti arriva anche via email.</small></p>' : '') + '</div>';
}

// Un'operazione che puo' chiedere «Conferma che sei tu»: dopo la conferma riparte da sola
async function secRun(fn) {
  var st = secState();
  st.err = '';
  try {
    await fn();
  } catch (e) {
    if (e && e.data && e.data.reauth) { st.pending = fn; st.mode = 'verify'; st.err = ''; secDraw(); return; }
    st.err = (e && e.message) || 'Non riuscito';
    secDraw();
  }
}

async function secAfterVerify() {
  var st = secState(), fn = st.pending;
  st.pending = null;
  st.mode = '';
  if (fn) await secRun(fn); else { await secLoad(); }
}

function secActions() {
  return {
    seccancel: function () { var st = secState(); st.mode = ''; st.err = ''; st.pending = null; secDraw(); },
    secverify: function () {
      var st = secState(), pw = fieldValue('secpw'), code = fieldValue('seccode').trim();
      if (!pw && !code) { st.err = 'Scrivi la password' + (st.tfa && st.tfa.on ? ' o il codice' : ''); secDraw(); return; }
      return (async function () {
        try {
          if (pw) await secApi('POST', '/reauth', secDirect() ? { verifier: await cVerifier(C.user.username, pw) } : { password: pw });
          else await secApi('POST', '/reauth', { code: code });
          await secAfterVerify();
        } catch (e) { st.err = e.message; secDraw(); }
      })();
    },
    tfaon: function () {
      var st = secState();
      return secRun(async function () {
        st.setup = await secApi('POST', '/2fa/setup', {});
        st.mode = 'setup'; secDraw();
      });
    },
    tfaenable: function () {
      var st = secState(), code = fieldValue('secnew');
      return secRun(async function () {
        var r = await secApi('POST', '/2fa/enable', { code: code });
        st.setup = null; st.codes = r.recovery; st.mode = 'codes';
        if (secDirect() && C.user) { C.user.totp = true; cSave(); }
        secDraw();
      });
    },
    tfaoffask: function () { var st = secState(); st.mode = 'tfaoff'; st.err = ''; secDraw(); },
    tfanewask: function () { var st = secState(); st.mode = 'tfanew'; st.err = ''; secDraw(); },
    tfadisable: function () {
      var st = secState(), code = fieldValue('secoff');
      return secRun(async function () {
        await secApi('POST', '/2fa/disable', { code: code });
        toast('Verifica in due passaggi disattivata');
        if (secDirect() && C.user) { C.user.totp = false; cSave(); }
        st.mode = ''; await secLoad();
      });
    },
    tfarecovery: function () {
      var st = secState(), code = fieldValue('secoff');
      return secRun(async function () {
        var r = await secApi('POST', '/2fa/recovery', { code: code });
        st.codes = r.recovery; st.mode = 'codes'; secDraw();
      });
    },
    tfaforget: function () {
      return secRun(async function () {
        await secApi('DELETE', '/2fa/trust');
        toast('Da tutti i dispositivi servirà di nuovo il codice');
        await secLoad();
      });
    },
    seccopy: function () {
      var st = secState(), text = (st.codes || []).join('\n');
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast('Codici copiati'); }, function () { toast('Copia non riuscita: scrivili a mano'); });
    },
    secsave: function () {
      var st = secState();
      var blob = new Blob(['Codici di recupero BunkerPlex (' + (C.user ? C.user.username : '') + ')\nOgnuno vale una volta sola.\n\n' + (st.codes || []).join('\n') + '\n'], { type: 'text/plain' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'bunkerplex-codici-di-recupero.txt';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    },
    bioset: function (arg) {
      try { tvApp.bioSet(arg === '1' || arg === 1); } catch (e) { toast('Aggiorna l\'app per usare l\'impronta'); }
    },
    secdone: function () { var st = secState(); st.codes = null; st.mode = ''; secLoad(); }
  };
}

// ---- Sblocco con impronta (solo nell'app Android del telefono)
//
// Lo fa l'app, non il servizio: l'accesso resta quello salvato (password o Google) e
// all'apertura il telefono chiede impronta, volto o PIN. tvApp.bioState(): on, off o
// none (il telefono non ha blocco schermo). Accenderlo chiede subito lo sblocco: la
// risposta arriva in window.fpBio(stato).
function bioPanel() {
  if (!PHONE_APP || typeof tvApp.bioState !== 'function') return '';
  var st = tvCall('bioState');
  return '<h2 style="margin-top:1.2rem">Sblocco dell\'app</h2>' +
    (st === 'none' ? '<p class="kvnote">Per usare impronta o volto, prima imposta un blocco schermo (impronta, volto o PIN) nelle impostazioni del telefono.</p>'
      : swRow('Sblocca con impronta o volto', st === 'on', 'data-act="bioset" data-arg="' + (st === 'on' ? 0 : 1) + '" data-key="bioset"',
        'All\'apertura di BunkerPlex il telefono chiede impronta, volto o PIN. Vale solo su questo telefono.'));
}

window.fpBio = function (st) {
  if (st === 'on') toast('Fatto: all\'apertura il telefono chiede impronta o volto');
  if (/^#\/settings\/account/.test(location.hash)) render();
};

// La pagina a se' (#/sicurezza, anche prima di scegliere un server)
function secPage() {
  cache.sec = null;
  return authShell('<div class="authico">' + LOCK_ICON + '</div><h1>Sicurezza dell\'accesso</h1>' +
    '<p class="authsub">Verifica in due passaggi del tuo account <b>' + esc(C.user ? C.user.username : '') + '</b></p>' +
    '<div class="secpage panel">' + secBox() + '</div>' +
    '<a class="authlink f" href="#/home" data-key="secback">Indietro</a>', true);
}
