import SafariServices
import UIKit
import WebKit

/// La PWA di BunkerPlex dentro l'app, come l'app Android: accesso con l'account,
/// scelta del server, in casa il server in http (vedi AppScheme), video in HLS col
/// player di iOS (AirPlay e picture-in-picture), sblocco con Face ID. Google e i
/// collegamenti esterni si aprono in Safari: Google non accetta l'accesso dentro un'app.
/// La pagina parla con l'app con window.BunkerPlexIOS (Bridge.js qui sotto), sopra
/// window.webkit.messageHandlers.bpios.
final class MainController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {

    private(set) var web: WKWebView!
    private var failed = false
    private lazy var bio = BioLock(host: self)
    private let scheme = AppScheme()

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.background

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.allowsPictureInPictureMediaPlayback = true
        cfg.allowsAirPlayForMediaPlayback = true
        cfg.websiteDataStore = .default()
        // "Safari/" nel nome: la pagina sceglie i video in HLS come per Safari
        cfg.applicationNameForUserAgent = "BunkerPlexiOS Version/17.0 Mobile/15E148 Safari/604.1"
        if #available(iOS 15.4, *) {
            cfg.preferences.isElementFullscreenEnabled = true
        }
        cfg.setURLSchemeHandler(scheme, forURLScheme: AppUrl.scheme)
        cfg.userContentController.add(WeakHandler(self), name: "bpios")
        cfg.userContentController.addUserScript(WKUserScript(source: Self.bridgeJS, injectionTime: .atDocumentStart,
                                                             forMainFrameOnly: true))

        web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = Theme.background
        web.scrollView.backgroundColor = Theme.background
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        NotificationCenter.default.addObserver(self, selector: #selector(foreground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(background),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        home()
    }

    private var shown = false

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !shown {
            shown = true
            bio.appeared()
        }
    }

    private func home() {
        failed = false
        web.load(URLRequest(url: URL(string: AppUrl.root)!))
    }

    /// Tornando nell'app dopo un errore di rete (es. si era senza Internet) si riprova.
    @objc private func foreground() {
        bio.foreground()
        if failed { home() }
    }

    @objc private func background() { bio.background() }

    /// window.BunkerPlexIOS: solo sulle pagine dell'app (bunkerplex://app), mai su un sito esterno.
    private static let bridgeJS = """
    (function () {
      if (location.protocol !== 'bunkerplex:') return;
      var post = function (m) { window.webkit.messageHandlers.bpios.postMessage(m); };
      window.BunkerPlexIOS = {
        openUrl: function (u) { post({ open: String(u) }); },
        lanFetchAsync: function (id, method, url, headers, body) {
          post({ fetch: { id: String(id), method: String(method), url: String(url),
            headers: String(headers || ''), body: body == null ? null : String(body) } });
        },
        bioState: function () { return window.__bpBio || 'none'; },
        bioSet: function (on) { post({ bio: !!on }); }
      };
    })();
    """

    private func js(_ code: String) {
        web.evaluateJavaScript(code, completionHandler: nil)
    }

    private func quote(_ s: String) -> String {
        let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        let a = String(data: d, encoding: .utf8) ?? "[\"\"]"
        return String(a.dropFirst().dropLast())
    }

    /// Lo stato dello sblocco, letto dalla pagina in modo sincrono come su Android.
    private func pushBio() { js("window.__bpBio=\(quote(bio.state))") }

    // ---- Messaggi dalla pagina

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if body["retry"] != nil { return home() }
        // Il resto solo dalle pagine dell'app
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == AppUrl.scheme else { return }
        if let s = body["open"] as? String, let url = URL(string: s), url.scheme == "https" { openOutside(url) }
        if let f = body["fetch"] as? [String: Any], let id = Int64(f["id"] as? String ?? "") {
            Bridge.fetch(method: f["method"] as? String ?? "GET", url: f["url"] as? String ?? "",
                         headers: f["headers"] as? String ?? "", body: f["body"] as? String) { out in
                DispatchQueue.main.async { self.js("window.bpLanDone&&bpLanDone(\(id),\(self.quote(out)))") }
            }
        }
        if let on = body["bio"] as? Bool {
            bio.set(on) { st in
                self.pushBio()
                self.js("window.fpBio&&fpBio(\(self.quote(st)))")
            }
        }
    }

    /// Fuori dall'app: le pagine web in Safari (dentro l'app, si torna con «Fine»),
    /// il resto (mailto:, tel:...) all'app di iOS che lo apre.
    private func openOutside(_ url: URL) {
        guard let scheme = url.scheme?.lowercased() else { return }
        if scheme == "http" || scheme == "https" {
            let vc = SFSafariViewController(url: url)
            vc.preferredControlTintColor = .white
            vc.preferredBarTintColor = Theme.background
            vc.dismissButtonStyle = .done
            (presentedViewController ?? self).present(vc, animated: true)
        } else {
            UIApplication.shared.open(url)
        }
    }

    // ---- Navigazione

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        pushBio()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else {
            return decisionHandler(.allow)
        }
        if ["about", "data", "blob", AppUrl.scheme].contains(scheme) { return decisionHandler(.allow) }
        if scheme != "http" && scheme != "https" {
            openOutside(url)
            return decisionHandler(.cancel)
        }
        // La pagina vive su bunkerplex://app: un sito in http(s) aperto al posto suo va in Safari
        if action.targetFrame?.isMainFrame != false {
            openOutside(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    /// window.open: la finestra nuova e' Safari.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme?.hasPrefix("http") == true { openOutside(url) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled { return }
        failed = true
        webView.loadHTMLString(Self.offline, baseURL: nil)
    }

    // Avvisi della pagina (alert, confirm) come finestre di iOS
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Annulla", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }

    private static let offline = """
    <!doctype html><html lang="it"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#060a07;color:#e8efe9;font:17px -apple-system,system-ui,sans-serif;text-align:center}
    div{padding:24px;max-width:340px} h1{font-size:22px;margin:0 0 10px} p{color:#9fb3a5;margin:0 0 22px}
    button{background:#1a7f45;color:#fff;border:0;border-radius:12px;padding:13px 26px;font:inherit;font-weight:600}
    </style></head><body><div><h1>BunkerPlex non risponde</h1>
    <p>Controlla la connessione a Internet e riprova.</p>
    <button onclick="webkit.messageHandlers.bpios.postMessage({retry:1})">Riprova</button></div></body></html>
    """
}

/// I messaggi di WebKit tengono stretto chi li riceve: cosi' il controller non resta in memoria.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}
