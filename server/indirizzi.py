"""Gli indirizzi del server nella rete di casa: http, https, e chi puo' chiamarlo da un'altra pagina."""
import base64
import os
import re
import ssl
import threading
import time
import urllib.parse

import accounts
import firme
import updater
from base import app, DATA
from utenti import pc_id, server_cred, sync_soon


# ---- Rete di casa ------------------------------------------------------------------
# Quello di questo PC nella rete di casa (es. 192.168.1.50), che il router puo' cambiare. Va nella
# presenza (lan_url) e nei QR. Dentro Docker non si vede: lo dice l'aiutante di Windows, che lo guarda
# ogni mezzo minuto; senza di lui (Mac) quello con cui aprono i dispositivi di casa, e finche' non
# arriva nessuno quello del momento dell'installazione.
lan = {"ip": ""}
LAN_NET = re.compile(r"^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d")
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}


def private_ip(host_header=""):
    """L'indirizzo da dare a un dispositivo di casa: quello con cui e' stata aperta la
    pagina (se non e' localhost), se no quello di questo PC."""
    host = (host_header or "").rsplit(":", 1)[0].strip("[]")
    if host and host not in LOCAL_HOSTS and re.fullmatch(r"[\d.]{7,15}", host):
        return host
    return home_ip()


def home_ip():
    for ip in (str(updater.agent().get("ip") or ""), lan["ip"], os.environ.get("BUNKERPLEX_LAN_IP", "")):
        if LAN_NET.match(ip) and re.fullmatch(r"[\d.]{7,15}", ip):
            return ip
    return ""


def learn_lan(scope):
    for k, v in scope.get("headers") or ():
        if k == b"host":
            host = v.decode("latin-1").rsplit(":", 1)[0]
            if LAN_NET.match(host) and re.fullmatch(r"[\d.]{7,15}", host) and host != lan["ip"]:
                lan["ip"] = host
                sync_soon()              # indirizzo nuovo: subito nella presenza
            return


def lan_url():
    """L'indirizzo di questo server nella rete di casa (http://IP:32500): la PWA e le
    app lo provano per primo (piu' veloce, e funziona anche senza Internet)."""
    ip = home_ip()
    return f"http://{ip}:32500" if ip else ""


# ---- HTTPS valido nella rete di casa -----------------------------------------------
# Il servizio account da' a questo server un nome nella rete di casa
# (<ip-con-trattini>.<pc_id>.<dominio>) e un certificato vero *.<pc_id>.<dominio>:
# la chiave resta qui, al servizio va solo la richiesta (CSR). Con quello BunkerPlex
# risponde in https sulla porta SECURE_PORT (tutto BunkerPlex, come la 32500), e la
# PWA ci arriva da una pagina https. Serve il pacchetto cryptography e un servizio
# account con il dominio configurato (vedi cloud/worker.js, «Nomi e certificati»).
# La porta non si apre sul router: solo rete di casa (e Tailscale).
SECURE_PORT = int(os.environ.get("SECURE_PORT", "32443") or 0)
TLS_DIR = DATA / "tls"
secure = {"domain": "", "names": {}, "on": False, "exp": 0.0, "error": "", "ctx": None}
secure_wake = threading.Event()
SECURE_RENEW = 30 * 86400        # si rinnova a 30 giorni dalla scadenza


def secure_files():
    return TLS_DIR / "secure.key", TLS_DIR / "secure.crt"


def secure_name():
    return f"*.{pc_id()}.{secure['domain']}" if secure["domain"] else ""


def secure_cert_info():
    """(scadenza, nomi) del certificato salvato, o None (non c'e', non si legge, o la chiave non e' la sua)."""
    kf, cf = secure_files()
    if firme.ec is None or not kf.exists() or not cf.exists():
        return None
    from cryptography import x509
    try:
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(str(cf), str(kf))
        cert = x509.load_pem_x509_certificate(cf.read_bytes())
        names = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName)
        return cert.not_valid_after_utc.timestamp(), names
    except Exception:
        return None


def secure_request(cred):
    """Chiede un certificato nuovo al servizio account (ci vuole al massimo qualche minuto)."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.x509.oid import NameOID
    name = secure_name()
    key = firme.ec.generate_private_key(firme.ec.SECP256R1())
    csr = (x509.CertificateSigningRequestBuilder()
           .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
           .add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), critical=False)
           .sign(key, hashes.SHA256()))
    der = base64.urlsafe_b64encode(csr.public_bytes(serialization.Encoding.DER)).rstrip(b"=").decode()
    res = accounts.call("POST", "/server/cert/start", {"csr": der}, cred["secret"])
    deadline = time.time() + 600
    while res.get("status") != "valid":
        if res.get("status") == "invalid":
            raise RuntimeError(res.get("error") or "certificato rifiutato")
        if time.time() > deadline:
            raise RuntimeError("il certificato non è arrivato in tempo")
        time.sleep(min(30, max(3, int(res.get("retry") or 10))))
        res = accounts.call("POST", "/server/cert/poll", {}, cred["secret"])
    pem = str(res.get("cert") or "")
    if "BEGIN CERTIFICATE" not in pem:
        raise RuntimeError("certificato non valido")
    TLS_DIR.mkdir(parents=True, exist_ok=True)
    kf, cf = secure_files()
    tmp = kf.with_suffix(".tmp")
    tmp.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                      serialization.NoEncryption()))
    os.replace(tmp, kf)
    tmp = cf.with_suffix(".tmp")
    tmp.write_text(pem, "ascii")
    os.replace(tmp, cf)


def secure_check():
    """Certificato presente, giusto e non in scadenza; poi la porta https accesa."""
    if not SECURE_PORT or firme.ec is None:
        return
    cred = server_cred()
    if not cred or not secure["domain"]:
        return
    info = secure_cert_info()
    if not info or secure_name() not in info[1] or info[0] - time.time() < SECURE_RENEW:
        secure_request(cred)
        info = secure_cert_info()
        if not info:
            raise RuntimeError("certificato salvato ma illeggibile")
    kf, cf = secure_files()
    ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    ctx.load_cert_chain(str(cf), str(kf))
    secure.update(ctx=ctx, exp=info[0], error="")
    if not secure["on"]:
        secure["on"] = True
        threading.Thread(target=secure_listener, daemon=True).start()
        sync_soon()                  # la porta https va detta subito al servizio account


def secure_listener():
    try:
        import uvicorn
        kf, cf = secure_files()
        cfg = uvicorn.Config(app, host="0.0.0.0", port=SECURE_PORT, lifespan="off", log_level="warning",
                             ssl_certfile=str(cf), ssl_keyfile=str(kf))
        cfg.load()

        def sni(sslobj, server_name, ctx):
            if secure["ctx"] is not None:     # certificato rinnovato: si usa quello nuovo senza riaccendere
                sslobj.context = secure["ctx"]
        cfg.ssl.sni_callback = sni
        uvicorn.Server(cfg).run()
    except BaseException as ex:
        print("Porta https non disponibile:", SECURE_PORT, ex, flush=True)
    secure.update(on=False, error=f"porta {SECURE_PORT} non disponibile")


def secure_loop():
    while True:
        try:
            secure_check()
        except Exception as ex:
            secure["error"] = str(ex)[:200]
            print("Certificato https:", secure["error"], flush=True)
        secure_wake.wait(6 * 3600 if secure["on"] else 1800)
        secure_wake.clear()


# ---- Chiamate dalla PWA (CORS) -----------------------------------------------------
# La PWA sta su un altro indirizzo (quello del servizio account, o quelli in
# BUNKERPLEX_PWA_ORIGINS separati da virgole): il browser le lascia leggere le
# risposte di questo server solo con queste intestazioni. Niente cookie tra siti
# diversi: la PWA entra con il gettone (Authorization) e la chiave dei video.
cors_cache = {"at": 0.0, "origins": frozenset()}


def cors_origins():
    if time.time() - cors_cache["at"] > 60:
        out = set()
        base = accounts.cloud_url()
        if base:
            u = urllib.parse.urlsplit(base)
            out.add(f"{u.scheme}://{u.netloc}")
        for o in os.environ.get("BUNKERPLEX_PWA_ORIGINS", "").split(","):
            if o.strip():
                out.add(o.strip().rstrip("/"))
        cors_cache.update(at=time.time(), origins=frozenset(out))
    return cors_cache["origins"]


def header_of(scope, name):
    for k, v in scope.get("headers") or ():
        if k == name:
            return v.decode("latin-1").strip()
    return ""


class Cors:
    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        origin = header_of(scope, b"origin") if scope["type"] == "http" else ""
        if not origin or origin not in cors_origins():
            await self.inner(scope, receive, send)
            return
        extra = [(b"access-control-allow-origin", origin.encode("latin-1")), (b"vary", b"Origin")]
        if scope["method"] == "OPTIONS" and header_of(scope, b"access-control-request-method"):
            headers = extra + [(b"access-control-allow-methods", b"GET, POST, PUT, PATCH, DELETE, OPTIONS"),
                               (b"access-control-allow-headers",
                                b"Authorization, Content-Type, X-Share-Token, X-BP-Session, Range"),
                               (b"access-control-max-age", b"7200"), (b"content-length", b"0")]
            if header_of(scope, b"access-control-request-private-network") == "true":
                headers.append((b"access-control-allow-private-network", b"true"))
            await send({"type": "http.response.start", "status": 204, "headers": headers})
            await send({"type": "http.response.body", "body": b""})
            return

        async def send_cors(m):
            if m["type"] == "http.response.start":
                m = dict(m)
                m["headers"] = list(m.get("headers") or []) + extra + [
                    (b"access-control-expose-headers", b"Content-Range, Content-Length, Accept-Ranges")]
            await send(m)
        await self.inner(scope, receive, send_cors)
