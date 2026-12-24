// ---------------------------------------------------------------- Finestra di scelta

function openPicker(title, options, current, onPick) {
  modal.classList.remove('corner', 'friendsnow');
  modalState = { options: options, onPick: onPick, returnFocus: document.activeElement, from: acting };
  // stack: nome sopra e dettagli sotto, a tutta larghezza (nomi lunghi, es. sottotitoli)
  var wide = options.some(function (o) { return o.stack; });
  modal.innerHTML = '<div class="sheet' + (wide ? ' wide' : '') + '"><h3>' + esc(title) + '</h3><div class="opts">' + options.map(function (o, i) {
    var sel = o.value === current || !!o.on;
    var mark = sel ? '<span class="mark">' + IC.check + '</span>' : '';
    if (o.stack) {
      return '<button class="opt stack f' + (sel ? ' sel' : '') + (o.info ? ' info' : '') + '" data-act="opt" data-arg="' + i + '">' +
        '<span class="olab">' + mark + '<span>' + esc(o.label) + '</span></span>' +
        (o.count ? '<small>' + o.count + '</small>' : '') + '</button>';
    }
    return '<button class="opt f' + (sel ? ' sel' : '') + '" data-act="opt" data-arg="' + i + '">' +
      mark + esc(o.label) +
      (o.count !== undefined ? '<small>' + o.count + '</small>' : '') + '</button>';
  }).join('') + '</div></div>';
  modal.hidden = false;
  var first = modal.querySelector('.sel') || modal.querySelector('.opt');
  if (first) first.focus();
}

// Premuto Play su un titolo che non si puo' guardare: cosa fare e dove
function missingBox(m) {
  openPicker(offWhy(m), [{ value: 'ok', label: 'OK' }], 'ok', function () {});
  var h = modal.querySelector('.sheet h3');
  if (h) h.insertAdjacentHTML('afterend', '<div class="missing"><p>' +
    (m.unplugged ? 'Collega il disco ' + esc(m.disk) + ' e riprova. ' : '') + offWhere(m) + ':</p><code>' + esc(m.where) + '</code></div>');
}

function offlineNote(x) {
  if (!x.offline) return '';
  return '<div class="offnote">' + IC.disk + '<div><b>' + esc(offWhy(x)) + '</b><span>' + offWhere(x) + ' <code>' + esc(x.where || '') + '</code></span></div></div>';
}

function confirmBox(question, yesLabel, onYes) {
  openPicker(question, [{ value: 'no', label: 'Annulla' }, { value: 'yes', label: yesLabel }], 'no', function (answer) {
    if (answer === 'yes') return onYes();
  });
}
// Dalla Home Indietro chiude l'app, ma prima si chiede: basterebbe premerlo una volta di troppo
function askExit(exit) { confirmBox('Vuoi uscire da BunkerPlex?', 'Esci', exit); }

// Le azioni di un titolo: menu ⋯ di una locandina (anche tasto destro, o OK tenuto premuto) e
// «Altro» nella sua scheda (key 'sheet'), dove non si ripete cio' che ha gia' un pulsante
function cardActions(key) {
  var x = cardData[key], sheet = key === 'sheet';
  var isShow = x.kind === 'show', isEp = x.kind === 'episode';
  var video = isShow ? x.up_next : x;            // di una serie: l'episodio da guardare adesso
  var resume = !!video && halfway(video);
  var ep = isShow && video ? 'S' + video.season + ' · E' + video.episode : '';
  var opts = [];
  function add(label, fn) { opts.push({ value: String(opts.length), label: label, fn: fn }); }

  if (!sheet) {
    if (!isShow) {
      add(resume ? 'Riprendi da ' + fmtTime(x.position) : 'Riproduci', function () { return play(x.id, false); });
      if (resume) add('Riproduci dall\'inizio', function () { return play(x.id, true); });
    }
    add('Apri la scheda', function () {
      location.hash = isShow ? '#/show/' + x.id : (isEp ? '#/show/' + x.show_id : '#/item/' + x.id);
    });
  }
  if (sheet && partyOk() && video && !video.offline) add('Guarda insieme' + (ep && ' ' + ep), function () { return partyStart(video.id); });
  if (isShow) {
    add(x.watched ? 'Segna tutta la serie come non vista' : 'Segna tutta la serie come vista', function () {
      return post('/shows/' + x.id + '/watched', { watched: !x.watched }).then(render);
    });
  } else if (!sheet) {
    add(x.watched ? 'Segna come non visto' : 'Segna come visto', function () { return post('/watched/' + x.id, { watched: !x.watched }).then(render); });
  }
  if (resume) add(video.watched ? 'Togli ' + (ep && ep + ' ') + 'da «Continua a guardare»' : 'Segna ' + (ep && ep + ' ') + 'come non visto (togli da Continua a guardare)',
    function () { return actions.unseen(video.id + ':' + +video.watched); });
  if (isEp) return opts;
  var listed = listMetaOf(x);
  if (!sheet) add(x.fav ? 'Togli da «Da vedere»' : 'Aggiungi a «Da vedere»', function () { return setFav(x.kind, x.id, !x.fav); });
  if (listsOn() && listed) add('Aggiungi a una lista…', function () { return listsPicker(x.kind, x.id); });
  if (guestHere()) return opts;                  // le schede sono del proprietario del server
  add('Correggi scheda (titolo sbagliato)', function () { location.hash = '#/match/' + x.kind + '/' + x.id; });
  if (sheet && x.matched) add('Cambia locandina', function () { location.hash = '#/posters/' + x.kind + '/' + x.id; });
  add('Riscarica locandina e scheda', function () {
    toast('Aggiorno la scheda…');
    return post('/refresh', isShow ? { show: x.id } : { item: x.id }).then(function () { toast('Scheda aggiornata'); render(); });
  });
  return opts;
}

function openCardMenu(key) {
  var x = cardData[key];
  if (!x) return;
  var opts = cardActions(key);
  openPicker(x.kind === 'episode' ? (x.show_title || x.title) : x.title, opts, '-', function (v) { return opts[+v].fn(); });
}

// Aggiorna una raccolta (o tutto): cerca file nuovi oppure riscarica le schede
function refreshMenu(libId) {
  var lib = libById(libId);
  if (!lib) return;
  openPicker('Aggiorna «' + lib.name + '»', [
    { value: 'scan', label: 'Cerca file nuovi o tolti' },
    { value: 'meta', label: 'Riscarica locandine e schede (forzato)' }
  ], '-', function (v) {
    return v === 'scan' ? actions.scan() : forceRefresh({ library: lib.id });
  });
}

function forceRefresh(body) {
  return post('/refresh', body).then(function () {
    toast('Riscarico le schede: ci vuole qualche minuto');
    pollActivity();
  });
}

function closeModal(silent) {
  if (modal.hidden) return false;
  var back = modalState && modalState.returnFocus, after = modalState && modalState.onClose;
  modal.hidden = true;
  modal.innerHTML = '';
  modal.classList.remove('corner', 'friendsnow');
  modalState = null;
  if (!silent && back && document.body.contains(back)) back.focus();
  if (after && !silent) after();
  return true;
}

Object.assign(actions, {
  opt: function (arg) {
    var st = modalState;
    if (!st) return;
    var o = st.options[+arg];
    closeModal();
    return st.onPick(o.value);
  },
  closemodal: function () { closeModal(); },
  cardmenu: openCardMenu
});
