import Foundation
import WebKit

/// L'indirizzo della pagina dentro l'app: bunkerplex://app/...
///
/// La PWA del servizio e' in https, il server di casa risponde in http: dalla pagina
/// https WebKit bloccherebbe il server di casa come «contenuto misto», come i WebView
/// Android (vedi LanProxy.kt). Qui la pagina sta allora su bunkerplex://app/ e ogni
/// richiesta la gira l'app:
///   bunkerplex://app/__lan/<ip:porta>/x  -> http://<ip:porta>/x  (solo rete di casa)
///   bunkerplex://app/__net/<host>/x      -> https://<host>/x     (server da fuori casa)
///   bunkerplex://app/x                   -> <servizio>/x          (la PWA e le sue API)
/// Tutto ha la stessa origine della pagina: niente contenuto misto e niente CORS,
/// video compresi (le richieste Range passano cosi' come sono).
/// Le GET arrivano qui; le altre (con un corpo) dal ponte lanFetchAsync (Bridge).
enum AppUrl {
    static let scheme = "bunkerplex"
    static let root = "bunkerplex://app/"
    static let cloud = "https://bunkerplex-account.bunkerplex.workers.dev"
    private static let lan = try! NSRegularExpression(
        pattern: "^((?:10|127|192\\.168|172\\.(?:1[6-9]|2\\d|3[01]))(?:\\.\\d{1,3}){2,3}:\\d{2,5})(/.*)?$")
    private static let net = try! NSRegularExpression(pattern: "^([A-Za-z0-9.\\-]+(?::\\d{1,5})?)(/.*)?$")

    /// bunkerplex://app/... -> l'indirizzo vero, o nil se non e' della pagina.
    static func target(_ url: URL) -> URL? {
        let s = url.absoluteString
        guard s.hasPrefix(root) else { return nil }
        let rest = String(s.dropFirst(root.count - 1))          // "/..." con query
        if rest.hasPrefix("/__lan/") {
            return map(String(rest.dropFirst(7)), lan, "http://")
        }
        if rest.hasPrefix("/__net/") {
            return map(String(rest.dropFirst(7)), net, "https://")
        }
        return URL(string: cloud + rest)
    }

    private static func map(_ s: String, _ re: NSRegularExpression, _ prefix: String) -> URL? {
        let range = NSRange(s.startIndex..., in: s)
        guard let m = re.firstMatch(in: s, range: range),
              let host = Range(m.range(at: 1), in: s) else { return nil }
        let path = Range(m.range(at: 2), in: s).map { String(s[$0]) } ?? "/"
        return URL(string: prefix + String(s[host]) + path)
    }

    /// Intestazioni della pagina da non girare (le mette URLSession).
    static let skipOut: Set<String> = ["host", "origin", "referer", "connection", "accept-encoding", "content-length",
                                        "if-none-match", "if-modified-since"]
    /// Intestazioni della risposta da non ridare a WebKit: il corpo arriva gia' decompresso.
    static let skipIn: Set<String> = ["content-encoding", "transfer-encoding", "connection", "set-cookie"]

    static func request(_ target: URL, method: String, headers: [String: String], body: Data?) -> URLRequest {
        var r = URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        r.httpMethod = method
        for (k, v) in headers where !skipOut.contains(k.lowercased()) { r.setValue(v, forHTTPHeaderField: k) }
        r.httpBody = body
        return r
    }

    static func headers(of res: HTTPURLResponse) -> [String: String] {
        var out: [String: String] = [:]
        let encoded = (res.value(forHTTPHeaderField: "Content-Encoding") ?? "").lowercased()
        for (k, v) in res.allHeaderFields {
            guard let key = k as? String, let val = v as? String else { continue }
            let low = key.lowercased()
            if skipIn.contains(low) { continue }
            if low == "content-length" && !encoded.isEmpty && encoded != "identity" { continue }
            out[key] = val
        }
        return out
    }

    static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.timeoutIntervalForRequest = 60
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()
}

/// Le GET della pagina (pagine, immagini, elenchi, video).
final class AppScheme: NSObject, WKURLSchemeHandler, URLSessionDataDelegate {
    private lazy var session: URLSession = {
        let c = AppUrl.session.configuration
        return URLSession(configuration: c, delegate: self, delegateQueue: .main)
    }()
    private var byTask: [Int: WKURLSchemeTask] = [:]
    private var byScheme: [ObjectIdentifier: URLSessionDataTask] = [:]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let target = AppUrl.target(url) else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        var body = task.request.httpBody
        if body == nil, let stream = task.request.httpBodyStream { body = Data(reading: stream) }
        let req = AppUrl.request(target, method: task.request.httpMethod ?? "GET",
                                 headers: task.request.allHTTPHeaderFields ?? [:], body: body)
        let dt = session.dataTask(with: req)
        byTask[dt.taskIdentifier] = task
        byScheme[ObjectIdentifier(task)] = dt
        dt.resume()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        if let dt = byScheme.removeValue(forKey: ObjectIdentifier(task)) {
            byTask.removeValue(forKey: dt.taskIdentifier)
            dt.cancel()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let task = byTask[dataTask.taskIdentifier], let url = task.request.url else {
            return completionHandler(.cancel)
        }
        let http = response as? HTTPURLResponse
        let out = HTTPURLResponse(url: url, statusCode: http?.statusCode ?? 200, httpVersion: "HTTP/1.1",
                                  headerFields: http.map(AppUrl.headers) ?? [:])!
        task.didReceive(out)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        byTask[dataTask.taskIdentifier]?.didReceive(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let st = byTask.removeValue(forKey: task.taskIdentifier) else { return }
        byScheme.removeValue(forKey: ObjectIdentifier(st))
        if let error = error { st.didFailWithError(error) } else { st.didFinish() }
    }

    /// I reindirizzamenti si seguono qui (la pagina vede solo la risposta finale).
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(request)
    }
}

/// Le richieste con un corpo (POST...) dalla pagina: risposta {status, headers, body}
/// come in LanProxy.fetch, che la pagina riceve in window.bpLanDone(id, json).
enum Bridge {
    static func fetch(method: String, url: String, headers: String, body: String?,
                      done: @escaping (String) -> Void) {
        func reply(_ o: [String: Any]) {
            let data = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
            done(String(data: data, encoding: .utf8) ?? "{}")
        }
        guard let u = URL(string: url), let target = AppUrl.target(u) else {
            return reply(["status": 0, "error": "indirizzo non valido"])
        }
        var h: [String: String] = [:]
        if let d = headers.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
            for (k, v) in o { h[k] = "\(v)" }
        }
        let req = AppUrl.request(target, method: method.uppercased(), headers: h, body: body.map { Data($0.utf8) })
        AppUrl.session.dataTask(with: req) { data, res, err in
            guard let http = res as? HTTPURLResponse else {
                return reply(["status": 0, "error": err?.localizedDescription ?? "non raggiungibile"])
            }
            reply(["status": http.statusCode, "headers": AppUrl.headers(of: http),
                   "body": String(data: data ?? Data(), encoding: .utf8) ?? ""])
        }.resume()
    }
}

private extension Data {
    init(reading stream: InputStream) {
        self.init()
        stream.open()
        defer { stream.close() }
        var buf = [UInt8](repeating: 0, count: 64 * 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buf, maxLength: buf.count)
            if n <= 0 { break }
            append(buf, count: n)
        }
    }
}
