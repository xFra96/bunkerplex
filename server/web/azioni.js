// ---------------------------------------------------------------- Azioni (click / OK)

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
  goback: function () { history.back(); }
});
