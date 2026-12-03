import LocalAuthentication
import UIKit

/// Sblocco con Face ID, Touch ID o il codice, come BioLock.kt su Android.
/// L'accesso resta quello salvato nella pagina: all'apertura, e dopo piu' di un
/// minuto in secondo piano, l'app si copre e chiede di sbloccare.
final class BioLock {
    private let prefs = UserDefaults.standard
    private weak var host: UIViewController?
    private var cover: UIView?
    private var leftAt: Date?
    private var asking = false

    init(host: UIViewController) { self.host = host }

    var on: Bool {
        get { prefs.bool(forKey: "bio") }
        set { prefs.set(newValue, forKey: "bio") }
    }

    /// on, off, o none (nessun codice impostato sul telefono: non si puo' bloccare)
    var state: String {
        if !LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) { return "none" }
        return on ? "on" : "off"
    }

    /// Accenderlo chiede subito lo sblocco: se non va resta spento. Risposta in done(stato).
    func set(_ want: Bool, done: @escaping (String) -> Void) {
        if !want {
            on = false
            return done(state)
        }
        ask(reason: "Conferma per accendere lo sblocco") { ok in
            if ok { self.on = true }
            done(self.state)
        }
    }

    func appeared() { if on { lock() } }

    func background() { leftAt = Date() }

    func foreground() {
        guard on, let t = leftAt, Date().timeIntervalSince(t) > 60 else { return }
        lock()
    }

    private func lock() {
        guard let view = host?.view else { return }
        if cover == nil {
            let c = UIView(frame: view.bounds)
            c.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            c.backgroundColor = Theme.background
            let b = UIButton(type: .system)
            b.setTitle("Sblocca BunkerPlex", for: .normal)
            b.titleLabel?.font = .systemFont(ofSize: 18, weight: .semibold)
            b.tintColor = .white
            b.backgroundColor = UIColor(red: 26 / 255, green: 127 / 255, blue: 69 / 255, alpha: 1)
            b.layer.cornerRadius = 12
            b.contentEdgeInsets = UIEdgeInsets(top: 13, left: 26, bottom: 13, right: 26)
            b.translatesAutoresizingMaskIntoConstraints = false
            b.addTarget(self, action: #selector(tapped), for: .touchUpInside)
            c.addSubview(b)
            NSLayoutConstraint.activate([b.centerXAnchor.constraint(equalTo: c.centerXAnchor),
                                         b.centerYAnchor.constraint(equalTo: c.centerYAnchor)])
            view.addSubview(c)
            cover = c
        }
        tapped()
    }

    @objc private func tapped() {
        ask(reason: "Sblocca BunkerPlex") { ok in
            if ok {
                self.cover?.removeFromSuperview()
                self.cover = nil
            }
        }
    }

    private func ask(reason: String, done: @escaping (Bool) -> Void) {
        if asking { return }
        let ctx = LAContext()
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return done(true) }
        asking = true
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
            DispatchQueue.main.async {
                self.asking = false
                done(ok)
            }
        }
    }
}
