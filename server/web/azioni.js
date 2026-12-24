// ---------------------------------------------------------------- Azioni (click / OK)

// Un'azione che torna una promessa: il pulsante gira finche' non ha finito
function runAction(name, arg, el) {
  var fn = actions[name];
  if (!fn) return false;
  if (name !== 'pweye') cache.authErr = null;
  var r = fn(arg, el);
  var btn = el && el.classList && el.classList.contains('btn') ? el
    : document.querySelector('.btn[data-act="' + name + '"]');
  if (r && typeof r.then === 'function') {
    var busy = function (on) {
      if (!btn) return;
      btn.classList.toggle('busy', on);
      if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
    };
    busy(true);
    r.then(function () { busy(false); }, function (e) { busy(false); toast(e.message); });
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
