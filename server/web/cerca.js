// ---------------------------------------------------------------- Cerca

// ---- «Cosa guardo?»: poche domande, poi le idee tra i titoli di questo server -----
// Ogni risposta e' un vincolo preciso: prima i titoli che li rispettano tutti, poi quelli
// che ci vanno vicino (con scritto cosa manca)
function quizNotShow(a) { return a.kind === 'show'; }
function quizOnlyShow(a) { return a.kind !== 'show'; }
var QUIZ = [
  { k: 'kind', q: 'Film o serie?', opts: [['movie', 'Un film'], ['show', 'Una serie'], ['', 'Va bene tutto']] },
  { k: 'time', q: 'Quanto deve durare?', sub: function (a) { return a.kind === '' ? 'Per le serie conta una puntata.' : ''; },
    skip: quizNotShow,
    opts: [['corto', 'Meno di 1 ora e 30'], ['medio', 'Da 1 ora e 30 a 2 ore'], ['due', 'Da 2 ore a 2 ore e 30'],
      ['lungo', 'Più di 2 ore e 30'], ['', 'Non importa']] },
  { k: 'ep', q: 'Quanto durano le puntate?', skip: quizOnlyShow,
    opts: [['corti', 'Corte, fino a mezz\'ora'], ['medi', 'Normali, 35-55 minuti'], ['lunghi', 'Lunghe, quasi un film'], ['', 'Non importa']] },
  { k: 'seasons', q: 'Che serie cerchi?', skip: quizOnlyShow,
    opts: [['iniziata', 'Una che ho già iniziato'], ['mini', 'Una sola stagione'], ['poche', 'Da 2 a 3 stagioni'],
      ['tante', 'Lunga, 4 stagioni o più'], ['', 'Non importa']] },
  { k: 'mood', q: 'Che voglia hai?', opts: [['ridere', 'Ridere'], ['emozionarmi', 'Emozionarmi'], ['romantico', 'Una storia d\'amore'],
    ['tensione', 'Thriller e gialli'], ['paura', 'Avere paura'], ['azione', 'Azione e avventura'], ['fantascienza', 'Fantascienza'],
    ['fantasy', 'Fantasy e magia'], ['animazione', 'Animazione'], ['scoprire', 'Storie vere e documentari'], ['', 'Sorprendimi']] },
  { k: 'era', q: 'Di che periodo?', opts: [['nuovo', 'Uscito negli ultimi 3 anni'], ['recente', 'Dal 2010 in poi'],
    ['duemila', 'Anni \'90 e 2000'], ['classico', 'Un classico, prima del 1990'], ['', 'Non importa']] },
  { k: 'rating', q: 'Quanto deve essere bello?', opts: [['top', 'Solo i migliori, voto 7,5 o più'], ['buoni', 'Buono, voto 6,8 o più'],
    ['', 'Non importa, mi fido']] },
  { k: 'who', q: 'Con chi guardi?', opts: [['solo', 'Da solo'], ['coppia', 'In coppia'], ['amici', 'In compagnia']] }
];
var QUIZ_KEYS = QUIZ.map(function (q) { return q.k; });

// Le risposte date, in una riga: «Film · 1 h 30-2 h · Ridere · In coppia»
function quizSummary(a) {
  return QUIZ.filter(function (q) { return !(q.skip && q.skip(a)) && a[q.k]; }).map(function (q) {
    var o = q.opts.filter(function (o) { return o[0] === a[q.k]; })[0];
    return o ? o[1] : '';
  }).filter(Boolean).join(' · ') || 'Nessuna preferenza';
}

function quizState() {
  if (!cache.quiz) cache.quiz = { step: 0, a: {}, seed: 1 };
  return cache.quiz;
}

function quizNext(st) {
  while (st.step < QUIZ.length && QUIZ[st.step].skip && QUIZ[st.step].skip(st.a)) st.step++;
}

async function quizPage() {
  var st = quizState();
  quizNext(st);
  var head = '<div class="page quiz"><div class="toolbar"><h1>Cosa guardo?</h1>';
  if (st.step < QUIZ.length) {
    var q = QUIZ[st.step];
    var asked = QUIZ.filter(function (x) { return !(x.skip && x.skip(st.a)); });
    var n = asked.indexOf(q) + 1;
    return head + '<span class="count">Domanda ' + n + ' di ' + asked.length + '</span></div>' +
      '<p class="quizsub">Rispondi a poche domande: scelgo io tra i titoli che hai qui.</p>' +
      '<h2 class="quizq">' + q.q + '</h2>' + (q.sub && q.sub(st.a) ? '<p class="quizhint">' + esc(q.sub(st.a)) + '</p>' : '') +
      '<div class="quizopts' + (q.opts.length <= 3 ? ' few' : '') + '">' +
      q.opts.map(function (o, i) {
        return '<button class="btn f' + (i === 0 ? '' : '') + '"' + (i === 0 ? ' data-autofocus' : '') + ' data-act="quizpick" data-arg="' + o[0] +
          '" data-key="quiz-' + q.k + '-' + (o[0] || 'any') + '">' + esc(o[1]) + '</button>';
      }).join('') + '</div>' +
      (st.step > 0 ? '<div class="actions"><button class="btn f" data-act="quizback" data-key="quiz-back">' + IC.back + ' Indietro</button></div>' : '') +
      '</div>';
  }
  var a = st.a;
  var res = await api('/stasera?' + QUIZ_KEYS.map(function (k) {
    return k + '=' + encodeURIComponent(QUIZ[QUIZ_KEYS.indexOf(k)].skip && QUIZ[QUIZ_KEYS.indexOf(k)].skip(a) ? '' : (a[k] || ''));
  }).join('&') + '&seen=' + (a.seen ? 1 : '') + '&seed=' + st.seed);
  var list = res.items || [];
  var cards = list.map(function (x, i) {
    var html = posterCard(x, 'quiz', true).replace(/<\/div><\/a>$/, (x.why ? '<small class="why">' + esc(x.why) + '</small>' : '') +
      (x.miss ? '<small class="miss">Ma: ' + esc(x.miss) + '</small>' : '') + '</div></a>');
    return i === 0 ? html.replace('class="card', 'data-autofocus class="card') : html;
  });
  var exact = res.exact == null ? list.length : res.exact;
  var note = !list.length ? '' : exact === 0 ? 'Nessun titolo rispetta tutte le risposte: ecco i più vicini, con scritto cosa cambia.'
    : exact < list.length ? (exact === 1 ? 'Solo 1 titolo rispetta tutte le risposte' : 'Solo ' + exact + ' titoli rispettano tutte le risposte') +
      ': dopo trovi quelli che ci vanno vicino.' : '';
  return head + '<span class="count">Le mie idee per te</span></div>' +
    '<p class="quizsub">' + esc(quizSummary(a)) + '</p>' + (note ? '<p class="quizhint">' + esc(note) + '</p>' : '') +
    (cards.length ? '<div class="grid">' + cards.join('') + '</div>'
      : '<div class="empty"><p>Qui non trovo niente che vada bene: prova a cambiare qualche risposta.</p></div>') +
    '<div class="actions">' +
      (cards.length ? '<button class="btn primary f" data-act="quizmore" data-key="quiz-more">Altre idee</button>' : '') +
      '<button class="btn f" data-act="quizseen" data-key="quiz-seen">' + (a.seen ? 'Solo quelli da vedere' : 'Anche quelli già visti') + '</button>' +
      '<button class="btn f" data-act="quizreset" data-key="quiz-reset">Ricomincia</button></div></div>';
}

// ---- Ricerca vocale: il microfono accanto al campo di Cerca.
//  - app Android (telefono, Android TV / Google TV): il riconoscimento di Google (tvApp.voiceSearch),
//    il testo torna in window.bpVoice; anche «Ok Google, cerca X su BunkerPlex» e il tasto Cerca
//    del telecomando (MainActivity)
//  - browser con la voce (Chrome, Edge, Safari): SpeechRecognition
//  - TV senza (Samsung, Fire TV): la tastiera della TV, che scrive quello che si dice
//    tenendo premuto il tasto del microfono del telecomando
var SpeechRec = !APP ? (window.SpeechRecognition || window.webkitSpeechRecognition || null) : null;
var voiceRec = null;
function voiceKind() {
  if (APP && typeof tvApp.voiceSupported === 'function' && callSafe(function () { return tvApp.voiceSupported(); }) === true) return 'app';
  if (SpeechRec) return 'web';
  if (TVLOOK) return 'kbd';
  return '';
}
function voiceMic(on) {
  var b = document.getElementById('micbtn');
  if (b) b.classList.toggle('live', !!on);
}
function voiceStart() {
  var k = voiceKind();
  if (k === 'app') {
    voiceMic(true);
    try { tvApp.voiceSearch(); } catch (e) { voiceMic(false); toast('La ricerca vocale non è disponibile qui'); }
    return;
  }
  if (k === 'web') {
    if (voiceRec) { try { voiceRec.stop(); } catch (e) {} return; }
    var r = voiceRec = new SpeechRec();
    r.lang = navigator.language || 'it-IT';
    r.interimResults = false;
    r.maxAlternatives = 1;
    var got = false;
    r.onresult = function (e) { got = true; voiceGot(e.results[0][0].transcript); };
    r.onerror = function (e) {
      got = true;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Per cercare a voce serve il permesso del microfono');
      else if (e.error !== 'aborted') toast('Non ho sentito bene, riprova');
    };
    r.onend = function () { voiceRec = null; voiceMic(false); if (!got) toast('Non ho sentito niente, riprova'); };
    try { r.start(); voiceMic(true); toast('Parla adesso: dimmi cosa cerchi'); } catch (e) { voiceRec = null; voiceMic(false); }
    return;
  }
  var q = document.getElementById('q');
  if (q) q.focus();
  toast('Apri la tastiera con OK, poi tieni premuto il tasto del microfono sul telecomando e di\' cosa cerchi');
}
function voiceGot(text) {
  text = String(text || '').trim();
  voiceMic(false);
  if (!text) return;
  cache.searchQuery = text;
  cache.voiceFocus = true;
  if (currentHash === '#/search' && cache.searchRun) {
    cache.searchRun(text);
    cache.voiceFocus = false;
    var c = document.querySelector('#results .card.f');
    if (c) c.focus();
  } else location.hash = '#/search';
}
// Il testo detto, dall'app Android (err: 1 annullato, 2 non disponibile)
window.bpVoice = function (text, err) {
  voiceMic(false);
  if (String(text || '').trim()) return voiceGot(text);
  if (err === 2) toast('La ricerca vocale non è disponibile su questo dispositivo');
  else if (err !== 1) toast('Non ho sentito bene, riprova');
};
// Tasto «Cerca» del telecomando (app Android): apre Cerca e ascolta
window.bpVoiceKey = function () {
  if (player || !currentHash || currentHash === '#/login') return;
  closeModal();
  if (currentHash === '#/search') voiceStart();
  else { cache.voiceOnOpen = true; location.hash = '#/search'; }
};
// «Ok Google, cerca X su BunkerPlex»: l'app tiene da parte la frase finche' si e' entrati
function voicePending() {
  if (!APP || typeof tvApp.voiceTake !== 'function' || currentHash === '#/login') return;
  var q = '';
  try { q = tvApp.voiceTake() || ''; } catch (e) { return; }
  if (q) voiceGot(q);
}
window.bpVoiceIntent = voicePending;

async function search() {
  var res = await Promise.all([cached('/movies'), cached('/shows'), cached('/collections')]);
  var all = res[2].concat(res[0], res[1]).map(function (x) { return { x: x, hay: '' }; });
  // Il testo in cui si cerca si prepara alla prima lettera, non all'apertura della pagina
  function hay(e) {
    var x = e.x;
    return e.hay || (e.hay = norm([x.title, x.original_title, x.year, x.director, (x.actors || []).join(' '), (x.genres || []).join(' ')].join(' ')));
  }
  return {
    html: '<div class="page"><div class="toolbar"><h1>Cerca</h1></div>' +
      '<div class="searchbox" style="margin-top:1rem"><input class="field f" id="q" data-key="search-input" autocomplete="off" aria-label="Cerca" ' +
      'placeholder="Titolo, attore, genere…" value="' + esc(cache.searchQuery) + '">' +
      (voiceKind() ? '<button class="btn f micbtn" id="micbtn" data-act="voice" data-key="search-voice" aria-label="Cerca a voce" title="Cerca a voce">' + IC.mic + '</button>' : '') +
      '</div><div id="results"></div></div>',
    mount: function () {
      var input = document.getElementById('q'), out = document.getElementById('results');
      function run() {
        if (cache.searchQuery !== input.value) shownMemory[location.hash] = 0;      // altri risultati: si riparte dai primi
        cache.searchQuery = input.value;
        var terms = norm(input.value).split(/\s+/).filter(Boolean);
        if (!terms.length) {
          var genres = topGenres(all);
          chunk = null;
          out.innerHTML = genres.length
            ? '<div class="browse"><h2>Oppure sfoglia per genere</h2>' + genres.map(function (g) {
                return '<button class="chip f" data-act="searchfor" data-arg="' + esc(g) + '" data-key="sg-' + esc(g) + '">' + esc(g) + '</button>';
              }).join('') + '</div>'
            : '<div class="empty"><p>Puoi cercare un titolo, una collezione, un regista, un attore, un genere o un anno, in tutte le raccolte.</p></div>';
          return;
        }
        var found = all.filter(function (e) {
          return terms.every(function (t) { return hay(e).indexOf(t) >= 0; });
        }).map(function (e) { return e.x; });
        out.innerHTML = found.length
          ? gridHtml(found, 'search').replace(' data-autofocus', '')
          : '<div class="empty"><p>Nessun risultato per «' + esc(input.value) + '».</p>' +
            (reqOn() ? '<div class="actions"><button class="btn f" data-act="reqfind" data-key="reqfind">Chiedilo a tutti</button></div>' : '') + '</div>';
      }
      cache.searchRun = function (text) { input.value = text; run(); };
      // Si cerca quando si smette di scrivere per un attimo, non a ogni lettera:
      // con tutto il catalogo da ridisegnare la tastiera della TV andava a scatti
      var typing = 0;
      input.addEventListener('input', function () { clearTimeout(typing); typing = setTimeout(run, 140); });
      run();
      // Arrivati qui con la voce: il fuoco sul primo risultato (dopo quello messo da render)
      if (cache.voiceFocus) {
        cache.voiceFocus = false;
        setTimeout(function () { var c = out.querySelector('.card.f'); if (c) c.focus(); }, 0);
      }
      // Arrivati qui col tasto «Cerca» del telecomando: si parla subito
      if (cache.voiceOnOpen) {
        cache.voiceOnOpen = false;
        setTimeout(voiceStart, 300);
      }
    }
  };
}

Object.assign(actions, {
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
  voice: function () { voiceStart(); },
  searchfor: function (text) {
    if (!cache.searchRun) return;
    cache.searchRun(text);
    var first = view.querySelector('#grid .card');
    if (first && kb) first.focus();
  }
});
