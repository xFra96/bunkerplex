"""Avere l'app su telefono e TV: il file da scaricare, la sua versione, il QR."""
import struct
import threading
import zipfile

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse

import updater
from base import APK_PATH, app
from indirizzi import private_ip


@app.get("/BunkerPlex.apk")
def apk():
    """L'app Android, per installarla la prima volta da un telefono o una TV di casa
    (poi si aggiorna da sola dalle sue release su GitHub). Se il PC non ne ha
    ancora una copia la prende adesso."""
    if not APK_PATH.is_file() and not updater.refresh_apps(force=True):
        raise HTTPException(404, "App non ancora sul PC: riprova tra qualche minuto")
    return FileResponse(APK_PATH, media_type="application/vnd.android.package-archive",
                        filename="BunkerPlex.apk")


@app.get("/api/network")
def network(request: Request):
    return {"private": private_ip(request.headers.get("host", "")), "port": 32500}


@app.get("/api/apk-link")
def apk_link(request: Request):
    """L'indirizzo per scaricare l'app da un telefono di casa, con il suo QR (SVG)."""
    host = request.headers.get("host", "")
    port = host.rsplit(":", 1)[1] if ":" in host and not host.endswith("]") else "32500"
    if not APK_PATH.is_file():       # la copia per la prima installazione arriva tra poco
        threading.Thread(target=updater.refresh_apps, kwargs={"force": True}, daemon=True).start()
    ip = private_ip(host)
    if not ip:
        return {"url": "", "svg": "", "apk": APK_PATH.is_file()}
    url = f"http://{ip}:{port}/BunkerPlex.apk"
    svg = ""
    try:
        import io
        import segno
        buf = io.BytesIO()
        segno.make(url, error="m").save(buf, kind="svg", scale=1, border=2, dark="#06100b",
                                        light="#effaf4", xmldecl=False, omitsize=True, nl=False)
        svg = buf.getvalue().decode("utf-8")
    except Exception as ex:          # pacchetto non ancora installato (immagine vecchia)
        print("QR non disponibile:", repr(ex), flush=True)
    return {"url": url, "svg": svg, "apk": APK_PATH.is_file()}


_apk_seen = {}


def _axml_string(data, pool, index):
    """La stringa numero 'index' della tabella delle stringhe di un XML binario Android."""
    count, _, flags, strings_start = struct.unpack_from("<4I", data, pool + 8)
    if index < 0 or index >= count:
        return ""
    header_size = struct.unpack_from("<H", data, pool + 2)[0]
    pos = pool + strings_start + struct.unpack_from("<I", data, pool + header_size + 4 * index)[0]
    if flags & 0x100:   # UTF-8: lunghezza in caratteri, poi in byte
        for _ in range(2):
            n = data[pos]
            pos += 1
            if n & 0x80:
                n = ((n & 0x7F) << 8) | data[pos]
                pos += 1
        return data[pos:pos + n].decode("utf-8", "replace")
    n = struct.unpack_from("<H", data, pos)[0]
    pos += 2
    if n & 0x8000:
        n = ((n & 0x7FFF) << 16) | struct.unpack_from("<H", data, pos)[0]
        pos += 2
    return data[pos:pos + 2 * n].decode("utf-16-le", "replace")


def read_apk_version(path):
    """(numero di versione, nome della versione) scritti dentro un APK."""
    with zipfile.ZipFile(path) as z:
        data = z.read("AndroidManifest.xml")
    pool, res_map, pos = None, [], 8
    while pos + 8 <= len(data):
        kind, header_size, size = struct.unpack_from("<HHI", data, pos)
        if size < 8:
            break
        if kind == 0x0001:        # tabella delle stringhe
            pool = pos
        elif kind == 0x0180:      # a quale attributo Android corrisponde ogni nome
            res_map = struct.unpack_from(f"<{(size - header_size) // 4}I", data, pos + header_size)
        elif kind == 0x0102:      # il primo elemento e' <manifest>
            attr_start, attr_size, attr_count = struct.unpack_from("<3H", data, pos + header_size + 8)
            code, name = 0, ""
            for n in range(attr_count):
                at = pos + header_size + attr_start + n * attr_size
                name_idx = struct.unpack_from("<I", data, at + 4)[0]
                value_type, value = struct.unpack_from("<BI", data, at + 15)
                res_id = res_map[name_idx] if name_idx < len(res_map) else 0
                if res_id == 0x0101021B:      # android:versionCode
                    code = value
                elif res_id == 0x0101021C:    # android:versionName
                    name = _axml_string(data, pool, value) if value_type == 3 and pool is not None else str(value)
            return code, name
        pos += size
    return 0, ""


def apk_version(path=None):
    """Versione dell'APK che sta sul PC: l'app sulla TV la confronta con la
    propria per sapere se c'e' un aggiornamento. Riletta solo se il file cambia."""
    path = path or APK_PATH
    try:
        st = path.stat()
    except OSError:
        return 0, ""
    stamp = (st.st_mtime_ns, st.st_size)
    seen = _apk_seen.setdefault(str(path), {"stamp": None, "version": None})
    if seen["stamp"] != stamp:
        try:
            version = read_apk_version(path)
        except Exception as ex:   # file copiato a meta', APK rovinato...
            print("Versione APK non leggibile:", repr(ex), flush=True)
            return 0, ""
        seen.update(stamp=stamp, version=version)
    return seen["version"]
