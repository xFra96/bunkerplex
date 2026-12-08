// BunkerPlex per le TV Samsung.
// L'app scarica la pagina di BunkerPlex dal servizio account e la apre dentro di se'
// (indirizzo file:// dell'app, non https): cosi' la TV parla in http con il server di
// casa e, nella stessa rete, lo usa in LOCALE come fanno l'app Android e il PC. Dentro
// una cornice https (come fino all'app 1.0.2) il browser della TV bloccava ogni
// richiesta http al server di casa e restava solo la strada online.
// La pagina sa di essere qui da <meta name="bp-tizen-app"> (vedi TIZEN_APP in app.js):
// le chiamate al servizio vanno a CENTRAL, Indietro dalla Home chiude l'app, i video li
// legge il lettore della TV (AVPlay, vedi avVideo in app.js).
// Se la TV non lascia leggere il servizio da qui, si torna alla cornice di prima.
(function () {
  var CENTRAL = 'https://bunkerplex-account.bunkerplex.workers.dev';
  var MEDIA = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward',
    'MediaRewind', 'MediaTrackPrevious', 'MediaTrackNext'];
  var KEYS = { 10009: 'Escape', 10252: 'MediaPlayPause', 415: 'MediaPlay', 19: 'MediaPause',
    413: 'MediaStop', 417: 'MediaFastForward', 412: 'MediaRewind', 13: 'Enter',
    37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' };
  var off = document.getElementById('off');
  var framed = false;

  function exit() {
    try { tizen.application.getCurrentApplication().exit(); } catch (e) { window.close(); }
  }

  try {
    MEDIA.forEach(function (k) {
      try { tizen.tvinputdevice.registerKey(k); } catch (e) { /* tasto che questa TV non ha */ }
    });
  } catch (e) { /* fuori da una TV Samsung (prove nel browser) */ }

  // La pagina di BunkerPlex con gli indirizzi dei suoi file (stile, script, icone) assoluti
  function page(html) {
    html = html.replace(/(<(?:link|script)\b[^>]*?\s(?:href|src)=")(?![a-z]+:|\/\/|#)\/?([^"]*")/gi,
      function (all, head, rest) { return head + CENTRAL + '/' + rest; });
    // webapis: il lettore della TV (AVPlay) e l'indirizzo della TV, per app.js
    return html.replace(/<head>/i, '<head>\n<meta name="bp-tizen-app" content="' + CENTRAL + '">\n' +
      '<script src="$WEBAPIS/webapis/webapis.js"></script>');
  }

  // Tutto dentro l'app: la pagina prende il posto di questa
  function open(html) {
    document.open();
    document.write(page(html));
    document.close();
  }

  // ---- Cornice (come prima): solo se la TV non lascia leggere il servizio da qui
  function frame() {
    framed = true;
    var f = document.getElementById('bp');
    f.hidden = false;
    f.addEventListener('load', function () { f.focus(); });
    window.addEventListener('message', function (e) {
      if (e.source === f.contentWindow && e.data && e.data.bp === 'exit') exit();
    });
    document.addEventListener('keydown', function (e) {
      if (off.className === 'on') return;
      var key = KEYS[e.keyCode] || e.key;
      e.preventDefault();
      try { f.contentWindow.postMessage({ bpKey: key }, '*'); } catch (err) { /* niente */ }
      f.focus();
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) f.focus(); });
    f.src = CENTRAL + '/?app=tizen';
  }

  function load() {
    if (!navigator.onLine) { off.className = 'on'; return; }
    off.className = '';
    if (framed) { document.getElementById('bp').src = CENTRAL + '/?app=tizen'; return; }
    var x = new XMLHttpRequest();
    x.open('GET', CENTRAL + '/?app=tizen&t=' + Date.now());
    x.timeout = 15000;
    x.setRequestHeader('Accept', 'text/html');
    x.onload = function () {
      if (x.status === 200 && /bp-central/.test(x.responseText)) open(x.responseText);
      else if (x.status >= 500) off.className = 'on';     // il servizio non risponde: si riprova
      else frame();
    };
    // Rete giu' (o la TV non lascia leggere il servizio da qui): con la rete c'e' la cornice
    x.onerror = x.ontimeout = function () {
      if (navigator.onLine) frame(); else off.className = 'on';
    };
    x.send();
  }

  window.addEventListener('online', function () { if (off.className === 'on') load(); });
  window.addEventListener('offline', function () { off.className = 'on'; });
  document.addEventListener('keydown', function (e) {
    if (off.className !== 'on') return;
    var key = KEYS[e.keyCode] || e.key;
    if (key === 'Escape') exit();
    else if (key === 'Enter') load();
  });
  load();
})();
