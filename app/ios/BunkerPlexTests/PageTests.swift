import WebKit
import XCTest
@testable import BunkerPlex

/// La PWA del servizio dentro l'app: caricata da bunkerplex://app (AppScheme), in un
/// contesto sicuro, con il ponte window.BunkerPlexIOS e le richieste che passano dall'app.
final class PageTests: XCTestCase {

    private func controller() throws -> MainController {
        let window = try XCTUnwrap(UIApplication.shared.windows.first)
        let vc = try XCTUnwrap(window.rootViewController as? MainController)
        vc.loadViewIfNeeded()
        return vc
    }

    private func eval(_ web: WKWebView, _ body: String, timeout: TimeInterval = 30) -> Any? {
        let done = expectation(description: body)
        var out: Any?
        web.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let v): out = v
            case .failure(let e): out = "ERRORE: \(e)"
            }
            done.fulfill()
        }
        wait(for: [done], timeout: timeout)
        return out
    }

    func testPage() throws {
        let web = try controller().web!
        // La pagina arriva dal servizio (via AppScheme)
        let loaded = expectation(description: "pagina")
        var tries = 0
        func check() {
            web.evaluateJavaScript("document.readyState === 'complete' && !!document.getElementById('view')") { v, _ in
                if (v as? Bool) == true { loaded.fulfill(); return }
                tries += 1
                if tries < 60 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { check() } }
            }
        }
        check()
        wait(for: [loaded], timeout: 40)

        XCTAssertEqual(eval(web, "return location.protocol") as? String, "bunkerplex:")
        XCTAssertEqual(eval(web, "return window.isSecureContext") as? Bool, true, "serve un contesto sicuro")
        XCTAssertEqual(eval(web, "return typeof (window.crypto && crypto.subtle)") as? String, "object",
                       "il login usa crypto.subtle")
        XCTAssertEqual(eval(web, "return typeof window.BunkerPlexIOS") as? String, "object")
        XCTAssertEqual(eval(web, "return !!document.querySelector('meta[name=bp-central]')") as? Bool, true)

        // GET dalla pagina: passa da AppScheme verso il servizio
        let viaScheme = eval(web, """
            var r = await fetch('/', { headers: { Accept: 'application/json' } });
            var j = await r.json();
            return j.app;
            """) as? String
        XCTAssertEqual(viaScheme, "bunkerplex-account")

        // Un server da fuori casa (https) con la stessa origine: __net
        let viaNet = eval(web, """
            var r = await fetch(location.protocol + '//' + location.host +
              '/__net/bunkerplex-account.bunkerplex.workers.dev/', { headers: { Accept: 'application/json' } });
            return (await r.json()).app;
            """) as? String
        XCTAssertEqual(viaNet, "bunkerplex-account")

        // POST dal ponte (come lanFetchAsync su Android): risposta in bpLanDone
        let viaBridge = eval(web, """
            return await new Promise(function (ok) {
              window.bpLanDone = function (id, text) { ok(text); };
              BunkerPlexIOS.lanFetchAsync('7', 'POST', location.protocol + '//' + location.host + '/login',
                JSON.stringify({ 'Content-Type': 'application/json' }), '{}');
              setTimeout(function () { ok('scaduto'); }, 20000);
            });
            """) as? String ?? ""
        XCTAssertTrue(viaBridge.contains("\"status\""), "risposta del ponte: \(viaBridge)")
        XCTAssertFalse(viaBridge.contains("\"status\":0"), "il ponte non ha raggiunto il servizio: \(viaBridge)")
    }
}
