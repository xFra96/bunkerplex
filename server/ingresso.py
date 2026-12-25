"""Dall'indirizzo pubblico, appena acceso, da Internet si entra gia'?

Acceso il Funnel il suo nome deve ancora comparire nel DNS, e chi lo cerca prima del tempo si
ricorda «inesistente» per 5 minuti (un amico da iPhone, 20/12). Percio' il server controlla
qui, prima di dire a chi sta aprendo che puo' andare. Il nome lo chiede direttamente ai server
della sua zona (ts.net): il DNS di casa si ricorderebbe «inesistente» anche lui. Poi prova la
porta da Internet: solo la stretta di mano HTTPS, senza chiedere niente al server.
"""
import concurrent.futures
import random
import socket
import ssl
import struct
import time

A, NS = 1, 2                 # domande DNS: l'indirizzo di un nome, i server di una zona
EVERY = 0.25                 # ogni quanto si riguarda
HTTPS = 443


def read_name(d, at):
    """Un nome dentro una risposta DNS, e il punto dove finisce."""
    parts, end = [], 0
    for _ in range(64):                      # (una risposta guasta non deve far girare in tondo)
        n = d[at]
        if n >= 192:                         # rimando a un nome gia' scritto prima
            end = end or at + 2
            at = (n & 63) << 8 | d[at + 1]
        elif n:
            parts.append(d[at + 1:at + 1 + n].decode("ascii"))
            at += 1 + n
        else:
            return ".".join(parts), end or at + 1
    raise ValueError("nome senza fine")


def ask(server, name, kind, recurse=False):
    """Una domanda DNS a quel server: gli indirizzi (A) o i nomi (NS) che conosce."""
    q = struct.pack(">6H", random.randrange(65536), 0x0100 if recurse else 0, 1, 0, 0, 0)
    q += b"".join(bytes([len(p)]) + p.encode("ascii") for p in name.split(".")) + b"\0" + struct.pack(">2H", kind, 1)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(1)
        s.connect(server)
        s.send(q)
        try:
            d = s.recv(4096)
        except TimeoutError:                 # un pacchetto si puo' perdere: una seconda volta
            s.send(q)
            d = s.recv(4096)
    # «Non esiste» (3) e' una risposta buona; un'altra, o data da qualcuno al posto suo, no
    if d[:2] != q[:2] or d[3] & 15 not in (0, 3) or not (recurse or d[2] & 4):
        raise ValueError("risposta che non vale")
    out, at = [], len(q)                     # (in testa torna indietro la domanda)
    for _ in range(struct.unpack(">H", d[6:8])[0]):
        at = read_name(d, at)[1]
        typ, _, _, size = struct.unpack(">HHIH", d[at:at + 10])
        at += 10
        if typ == kind:
            out.append(socket.inet_ntoa(d[at:at + 4]) if kind == A else read_name(d, at)[0])
        at += size
    return out


def zone_servers(name):
    """I server DNS della zona di quel nome, chiesti al DNS di casa."""
    with open("/etc/resolv.conf", encoding="ascii", errors="ignore") as f:
        home = [ln.split()[1] for ln in f if ln.startswith("nameserver") and ":" not in ln][0]
    zone = ".".join(name.split(".")[-2:])
    return [(socket.gethostbyname(s), 53) for s in ask((home, 53), zone, NS, recurse=True)]


def shakes_hands(ip, name):
    """La stretta di mano HTTPS con quell'indirizzo riesce, col certificato di quel nome."""
    try:
        with socket.create_connection((ip, HTTPS), timeout=4) as s:
            with ssl.create_default_context().wrap_socket(s, server_hostname=name):
                return True
    except OSError:
        return False


def lets_in(ips, name):
    """Almeno da uno dei punti d'ingresso si entra: ogni tanto qualcuno e' lento o fermo."""
    pool = concurrent.futures.ThreadPoolExecutor(len(ips))
    try:
        tries = [pool.submit(shakes_hands, ip, name) for ip in ips]
        return any(t.result() for t in concurrent.futures.as_completed(tries))
    finally:
        pool.shutdown(wait=False)


class NotYet(Exception):
    pass


def wait_open(name, seconds=12):
    """Aspetta che da Internet si entri con quel nome: prima che compaia nel DNS, poi che la porta
    risponda, `seconds` per ognuna. Dice se si entra (None: da questa rete non lo si puo' vedere,
    allora chi apre aspetta un po' da solo) e se il nome c'e': se manca e' solo presto, se c'e' e
    non si entra e' fermo Tailscale."""
    start, named = time.monotonic(), None

    def soon(check, since):
        while True:
            found = check()
            if found:
                return found
            if time.monotonic() - since > seconds:
                raise NotYet
            time.sleep(EVERY)

    try:
        # Da tutti i server della zona: chi apre puo' capitare su uno qualsiasi
        ips = set()
        for server in zone_servers(name):
            ips.update(soon(lambda: ask(server, name, A), start))
        if not ips:
            raise LookupError("nessun server DNS")
        named = time.monotonic()
        soon(lambda: lets_in(ips, name), named)
    except NotYet:
        print(f"Indirizzo pubblico: acceso, ma dopo {time.monotonic() - start:.0f} s",
              "da Internet non si entra" if named else "il suo nome non e' ancora nel DNS", flush=True)
        return False, bool(named)
    except (OSError, ValueError, LookupError, struct.error) as ex:
        print("Indirizzo pubblico: acceso, ma da qui non si vede se da Internet si entra:", repr(ex), flush=True)
        return None, bool(named)
    print(f"Indirizzo pubblico: nome nel DNS dopo {named - start:.1f} s, da Internet si entra dopo "
          f"{time.monotonic() - start:.1f} s", flush=True)
    return True, True
