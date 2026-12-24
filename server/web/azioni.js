// ---------------------------------------------------------------- Azioni (click / OK)

// Un'azione che aspetta qualcosa (il server, il servizio) torna la sua promessa: il pulsante gira finche' non
// arriva la risposta, intanto non si preme due volte, e se non riesce il motivo esce da solo.
// Se prima si apre una finestra (una conferma, un elenco), a girare e' il pulsante che l'ha aperta
var acting = null;                   // il pulsante dell'azione in corso: lo ricorda la finestra (openPicker, nameBox)

function runAction(name, arg, el) {
  var fn = actions[name];
  if (!fn) return false;
  var btn = modalState && (name === 'opt' || name === 'nameok') ? modalState.from
    : el || document.querySelector('.btn[data-act="' + name + '"]');
  if (btn && btn.getAttribute('aria-busy')) return true;
  if (name !== 'pweye') cache.authErr = null;
  acting = btn;
  var r = fn(arg, el);
  acting = null;
  if (r && typeof r.then === 'function') {
    var free = function () { if (btn) btn.removeAttribute('aria-busy'); };
    if (btn) btn.setAttribute('aria-busy', 'true');
    r.then(free, function (e) { free(); toast(e.message); });
  }
  return true;
}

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

Object.assign(actions, {
  redraw: function () { render(); },
  goback: function () { goBack(); }
});
