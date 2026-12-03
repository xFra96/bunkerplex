import SafariServices
import UIKit
import WebKit

/// La PWA di BunkerPlex (servita dal servizio account) dentro l'app: accesso con
/// l'account, scelta del server, video in HLS col player di iOS (AirPlay e
/// picture-in-picture). Google e i collegamenti esterni si aprono in Safari:
/// Google non accetta l'accesso dentro un'app. La pagina parla con l'app con
/// window.webkit.messageHandlers.bpios ({open: url}).
final class MainController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {

    static let cloud = URL(string: "https://bunkerplex-account.bunkerplex.workers.dev/")!

    private var web: WKWebView!
    private var failed = false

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
        cfg.userContentController.add(WeakHandler(self), name: "bpios")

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
        home()
    }

    private func home() {
        failed = false
        web.load(URLRequest(url: Self.cloud))
    }

    /// Tornando nell'app dopo un errore di rete (es. si era senza Internet) si riprova.
    @objc private func foreground() {
        if failed { home() }
    }

    // ---- Messaggi dalla pagina

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let s = body["open"] as? String, let url = URL(string: s) { openOutside(url) }
        if body["retry"] != nil { home() }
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

    /// Google non vuole l'accesso dentro le app: se la pagina ci va, si apre Safari.
    private func isExternal(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        return host == "google.com" || host.hasSuffix(".google.com") || host.hasSuffix(".googleusercontent.com")
            || host == "apple.com" || host.hasSuffix(".apple.com")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else {
            return decisionHandler(.allow)
        }
        if ["about", "data", "blob"].contains(scheme) { return decisionHandler(.allow) }
        if scheme != "http" && scheme != "https" {
            openOutside(url)
            return decisionHandler(.cancel)
        }
        if action.targetFrame?.isMainFrame != false && isExternal(url) {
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
