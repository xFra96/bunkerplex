"""Cosa c'e' dentro un file video: tracce, lingue, HDR, fotogrammi al secondo, capitoli (ffprobe)."""
import json
import os
import subprocess

LANG3 = {"it": "ita", "en": "eng", "es": "spa", "fr": "fre", "de": "ger", "ja": "jpn", "ko": "kor", "zh": "chi",
         "pt": "por", "ru": "rus", "nl": "dut", "sv": "swe", "da": "dan", "no": "nor", "fi": "fin", "pl": "pol",
         "tr": "tur", "ar": "ara", "el": "gre", "he": "heb", "cs": "cze", "hu": "hun", "ro": "rum"}
LANG_ALIAS = {"fra": "fre", "deu": "ger", "zho": "chi", "nld": "dut", "ell": "gre", "ces": "cze", "ron": "rum",
              "ita": "ita", "eng": "eng"}

LANGS = {"it": "Italiano", "ita": "Italiano", "en": "English", "eng": "English",
         "es": "Español", "spa": "Español", "fr": "Français", "fre": "Français",
         "de": "Deutsch", "ger": "Deutsch"}


def _lang(code):
    c = (code or "").strip().lower()
    if len(c) == 2:
        c = LANG3.get(c, c)
    c = LANG_ALIAS.get(c, c)
    return c if c.isalpha() and 2 <= len(c) <= 3 and c != "und" else ""


def frame_rate(stream):
    """Fotogrammi al secondo di un flusso video di ffprobe (24000/1001 -> 23.976); 0 se non si sa."""
    for key in ("avg_frame_rate", "r_frame_rate"):
        try:
            num, _, den = str(stream.get(key) or "").partition("/")
            fps = float(num) / float(den or 1)
        except (ValueError, ZeroDivisionError):
            continue
        if 10 <= fps <= 121:
            return round(fps, 3)
    return 0


def picture_ends(stream, whole):
    """Il secondo dell'ultima immagine. La durata del file (whole) conta anche i sottotitoli e le altre lingue, che a
    volte vanno oltre: da fuori casa il lettore aspettava, fermo, i pezzi di video dopo la fine (30/12/2026).
    Se il file non lo dice, o e' molto meno e non ci si puo' fidare, vale quella."""
    tags = stream.get("tags") or {}
    try:
        h, m, s = (tags.get("DURATION") or tags.get("DURATION-eng") or "0:0:0").split(":")      # Matroska
        end = int(h) * 3600 + int(m) * 60 + float(s) or float(stream["start_time"]) + float(stream["duration"])
    except (KeyError, ValueError):
        return whole
    return end if whole * 0.9 < end < whole else whole


# Cosa guarda probe(): quando impara a guardare una cosa in piu' il numero sale, e i file gia' in
# catalogo si rileggono da soli, un po' per volta (vedi reread)
READER = 3
UNREADABLE = {"duration": 0, "vcodec": "", "acodec": "", "pix": "", "width": 0, "height": 0, "fps": 0,
              "hdr": "", "alangs": "", "slangs": "", "tracks": '{"audio":[],"subs":[]}', "reader": READER}

HOLE = 1 << 18
PLACES = 16


def has_holes(path):
    """Mancano dei pezzi? Una copia o uno scaricamento occupano subito tutto lo spazio, e quello che non
    e' arrivato si legge come zeri. L'inizio c'e', quindi ffprobe trova un video buono, che pero' si
    fermerebbe a meta' della visione. Si guarda in fondo e in altri punti sparsi: un buco piccolo sfugge."""
    try:
        with open(path, "rb") as f:
            last = os.fstat(f.fileno()).st_size - HOLE
            for i in range(PLACES, 0, -1):
                f.seek(last * i // PLACES)
                if f.read(HOLE) == bytes(HOLE):
                    return True
    except (OSError, ValueError):        # ValueError: il file e' piu' piccolo di un buco
        pass
    return False


def chapter_list(data):
    """I capitoli del file: [inizio, fine, nome]."""
    out = []
    for c in data.get("chapters") or []:
        try:
            start, end = round(float(c["start_time"]), 2), round(float(c["end_time"]), 2)
        except (KeyError, ValueError):
            continue
        out.append([start, end, str((c.get("tags") or {}).get("title") or "").strip()])
    return out


def probe(path):
    """I dati di un video (FILE_COLS): UNREADABLE se il file non e' un video intero, None se il disco
    non risponde. Allora del file non si sa niente: resta quello che se ne sapeva, e si riprova."""
    if has_holes(path):
        return dict(UNREADABLE)
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=codec_type,codec_name,codec_tag_string,pix_fmt,width,height,avg_frame_rate,"
             "r_frame_rate,color_transfer,channels,channel_layout,start_time,duration:"
             "stream_tags=language,title,DURATION,DURATION-eng:"
             "stream_disposition=forced,attached_pic:stream_side_data=side_data_type:"
             "chapter=start_time,end_time:chapter_tags=title",
             "-of", "json", path], capture_output=True, text=True, timeout=60)
        data = json.loads(out.stdout or "{}")
    except Exception:
        return None
    if out.returncode != 0:
        return dict(UNREADABLE)
    info, hdr, alangs, slangs = dict(UNREADABLE), [], [], []
    audio, subs = [], []
    info["duration"] = float((data.get("format") or {}).get("duration") or 0)
    streams = data.get("streams") or []
    # Il video: non la copertina, ne' le immagini dei capitoli (jpeg) se c'e' altro
    videos = [st for st in streams if st.get("codec_type") == "video" and not (st.get("disposition") or {}).get("attached_pic")]
    video = min(videos, key=lambda st: st.get("codec_name") in ("mjpeg", "png"), default=None)
    for st in streams:
        kind, codec, tags = st.get("codec_type"), st.get("codec_name") or "", st.get("tags") or {}
        lang = _lang(tags.get("language"))
        if st is video:
            info.update(vcodec=codec, pix=st.get("pix_fmt") or "", width=st.get("width") or 0,
                        height=st.get("height") or 0, fps=frame_rate(st), duration=picture_ends(st, info["duration"]))
            side = " ".join(x.get("side_data_type", "") for x in st.get("side_data_list") or [])
            if "DOVI" in side.upper() or st.get("codec_tag_string") in ("dvh1", "dvhe", "dva1", "dvav"):
                hdr.append("DV")
            hdr += {"smpte2084": ["HDR10"], "arib-std-b67": ["HLG"]}.get(st.get("color_transfer"), [])
        elif kind == "audio":
            audio.append({"lang": (tags.get("language") or "").lower(), "codec": codec, "channels": st.get("channels") or 0,
                          "layout": st.get("channel_layout") or "", "title": tags.get("title") or ""})
            if lang and lang not in alangs:
                alangs.append(lang)
        elif kind == "subtitle":
            subs.append({"lang": (tags.get("language") or "").lower(), "codec": codec, "title": tags.get("title") or "",
                         "forced": bool((st.get("disposition") or {}).get("forced"))})
            if lang and lang not in slangs:
                slangs.append(lang)
    # Sottotitoli esterni: Film.it.srt, Film.ita.forced.srt...
    try:
        base = os.path.splitext(os.path.basename(path))[0].lower()
        for name in os.listdir(os.path.dirname(path)):
            low = name.lower()
            if low.endswith(SUB_EXTS) and low.startswith(base):
                for part in low[len(base):].split(".")[:-1]:
                    lang = _lang(part) if len(part) in (2, 3) else ""
                    if lang and lang not in slangs:
                        slangs.append(lang)
    except OSError:
        pass
    info.update(acodec=audio[0]["codec"] if audio else "", hdr=",".join(hdr), alangs=",".join(alangs),
                slangs=",".join(slangs),
                tracks=json.dumps({"audio": audio, "subs": subs, "chapters": chapter_list(data)}, separators=(",", ":")))
    return info if info["vcodec"] else dict(UNREADABLE)      # senza immagini anche la durata non vuol dire niente


def is_hdr(r):
    """HDR10, HDR10+, HLG o Dolby Vision con base HDR10: convertendo servono i colori giusti."""
    return any(x in (r["hdr"] or "") for x in ("HDR10", "HLG"))


# HDR -> schermo normale: senza, i colori escono grigi e slavati. Dopo aver rimpicciolito costa
# meno, e in due passaggi invece di tre va il 10% piu' veloce (l'immagine e' la stessa).
TO_SDR = (",zscale=t=linear:npl=100:p=bt709,format=gbrpf32le,tonemap=tonemap=hable:desat=0,"
          "zscale=t=bt709:m=bt709:r=tv")

SUB_EXTS = (".srt", ".ass", ".ssa", ".vtt", ".sub")
