// lettore.swift MODO SECONDI INDIRIZZO...: apre un video col lettore di Apple e dice che cosa succede.
// MODO: "av" il lettore del sistema (AVPlayer), "web" una pagina con <video> (WebKit)
import AppKit
import AVFoundation
import WebKit

setbuf(stdout, nil)
let args = Array(CommandLine.arguments.dropFirst())
let modo = args[0], secondi = Double(args[1])!
var t0 = Date()

func gira(_ s: Double) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }
func n(_ t: CMTime) -> String { t.isNumeric ? String(format: "%.2f", t.seconds) : "?" }
func di(_ s: String) { print(String(format: "%6.2f ", Date().timeIntervalSince(t0)) + s) }

func lettore(_ u: String) {
    let item = AVPlayerItem(url: URL(string: u)!)
    let out = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA)])
    item.add(out)
    let p = AVPlayer(playerItem: item)
    p.isMuted = true
    t0 = Date()
    p.play()
    var quadri = 0, prima = "", primo = -1.0
    while Date().timeIntervalSince(t0) < secondi {
        gira(0.03)
        let ora = item.currentTime()
        if out.hasNewPixelBuffer(forItemTime: ora), out.copyPixelBuffer(forItemTime: ora, itemTimeForDisplay: nil) != nil {
            quadri += 1
            if primo < 0 { primo = Date().timeIntervalSince(t0); di("prima immagine, ora \(n(ora))") }
        }
        let c = item.loadedTimeRanges.map { $0.timeRangeValue }.map { n($0.start) + "-" + n($0.end) }.joined(separator: " ")
        let s = "stato \(item.status.rawValue) va \(p.timeControlStatus.rawValue) \(p.reasonForWaitingToPlay?.rawValue ?? "") vuoto \(item.isPlaybackBufferEmpty) basta \(item.isPlaybackLikelyToKeepUp) misura \(Int(item.presentationSize.width))x\(Int(item.presentationSize.height))"
        if s != prima { di("\(s) ora \(n(ora)) caricato \(c)"); prima = s }
        if item.status == .failed { break }
    }
    let c = item.loadedTimeRanges.map { $0.timeRangeValue }.map { n($0.start) + "-" + n($0.end) }.joined(separator: " ")
    di("FINE: immagini \(quadri), prima dopo \(String(format: "%.1f", primo)) s, ora \(n(item.currentTime())), caricato \(c)")
    if let e = item.error as NSError? { di("errore \(e.domain) \(e.code) \(e.localizedDescription) \(e.userInfo[NSUnderlyingErrorKey] ?? "")") }
    for e in item.errorLog()?.events ?? [] { di("registro errori \(e.errorDomain) \(e.errorStatusCode) \(e.errorComment ?? "") \(e.uri ?? "")") }
    for e in item.accessLog()?.events ?? [] { di("registro letture: pezzi \(e.numberOfMediaRequests) fermate \(e.numberOfStalls) byte \(e.numberOfBytesTransferred) tipo \(e.playbackType ?? "")") }
    p.replaceCurrentItem(with: nil)
}

final class Ascolta: NSObject, WKScriptMessageHandler {
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { di("\(m.body)") }
}

func pagina(_ u: String) {
    let c = WKWebViewConfiguration()
    c.mediaTypesRequiringUserActionForPlayback = []
    c.userContentController.add(Ascolta(), name: "di")
    let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 1920, height: 1080), configuration: c)
    let win = NSWindow(contentRect: w.frame, styleMask: [.borderless], backing: .buffered, defer: false)
    win.contentView = w
    win.makeKeyAndOrderFront(nil)
    t0 = Date()
    w.loadHTMLString("""
    <style>body{margin:0}</style><video id=v muted autoplay playsinline width=1920 height=1080></video><script>
    const v = document.getElementById('v'), di = (x) => webkit.messageHandlers.di.postMessage(x);
    const come = () => ' ready ' + v.readyState + ' rete ' + v.networkState + ' ora ' + v.currentTime.toFixed(2) + ' fermo ' + v.paused + ' misura ' + v.videoWidth + 'x' + v.videoHeight +
      ' caricato ' + (v.buffered.length ? v.buffered.start(0).toFixed(2) + '-' + v.buffered.end(v.buffered.length - 1).toFixed(2) : '') + (v.error ? ' ERRORE ' + v.error.code + ' ' + v.error.message : '');
    for (const e of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'waiting', 'stalled', 'suspend', 'error', 'ended', 'pause']) v.addEventListener(e, () => di(e + come()));
    v.src = '\(u)'; v.play().then(() => di('play accettato'), (e) => di('play ' + e.name + ' ' + e.message));
    let m = ''; setInterval(() => { if (m !== v.videoWidth + 'x' + v.videoHeight) { m = v.videoWidth + 'x' + v.videoHeight; di('MISURA' + come()); } }, 200); setInterval(() => di('...' + come()), 10000);
    let salto = 0;
    setTimeout(async () => { const t = Date.now(); salto = 1; di('SALTO' + come()); if ('\(u)'.includes('/3/api/')) { await fetch('\(u)'.replace('at=0', 'at=80')).then((r) => r.text()); di('pronto dopo ' + (Date.now() - t)); }
      v.currentTime = 80; const c = setInterval(() => { if (v.currentTime > 80.2 && !v.seeking) { clearInterval(c); di('RIPARTITO dopo ' + (Date.now() - t) + come()); } }, 50); }, 25000);
    </script>
    """, baseURL: URL(string: "http://127.0.0.1:18099/"))
    gira(secondi)
    win.contentView = nil
    win.close()
}

NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.finishLaunching()
for u in args.dropFirst(2) {
    print("== \(modo) \(u.split(separator: "/").suffix(3).joined(separator: "/"))")
    if modo == "av" { lettore(u) } else { pagina(u) }
}
