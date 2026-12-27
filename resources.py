"""Mode « Mes ressources » : l'utilisateur fournit ses photos, vidéos et liens (YouTube, X…).
L'IA regarde des vignettes, fabrique un catalogue de « moments », puis les place sur la voix."""
import json
import os
import random
import re
import struct
import subprocess
import threading
import time
import unicodedata

import requests
import yt_dlp

import ai
import gemini
import ytools
from common import fmt_time, run

VOCAB = {
    "football": ["but", "celebration", "penalty", "coup_franc", "corner", "tir", "arret_gardien", "tete", "duel",
                 "dribble", "passe", "arbitre", "carton", "var", "entraineur", "banc", "supporters", "stade",
                 "tunnel", "gros_plan", "joueur", "equipe", "trophee", "deception", "colere", "joie", "entrainement",
                 "conference", "ralenti", "tableau_score", "graphique", "foule", "ville", "nuit", "pub_logo"],
    "default": ["priere", "eglise", "mosquee", "livre_saint", "bougie", "croix", "nature", "ciel", "lever_soleil",
                "coucher_soleil", "eau", "montagne", "foret", "desert", "famille", "mains", "visage", "foule", "ville",
                "nuit", "lumiere", "enfant", "femme", "homme", "ancien", "joie", "tristesse", "paix", "fete",
                "travail", "texte_ecran", "logo"],
}


def vocab(niche):
    return VOCAB["football"] if niche == "football" else VOCAB["default"]


def _words(t):
    t = unicodedata.normalize("NFKD", t or "").encode("ascii", "ignore").decode().lower()
    return [w for w in re.findall(r"[a-z0-9]+", t) if len(w) > 2]


STOP = set("les des une pour dans avec sur par est sont qui que quoi mais plus tres tout tous cette ces son ses leur "
           "leurs nous vous ils elles elle lui aux pas the and".split())


# ---------------------------------------------------------------------------
# 1. Liens (YouTube, X…)
# ---------------------------------------------------------------------------

def _is_youtube(url):
    return bool(re.search(r"(youtube\.com|youtu\.be)/", url or ""))


def link_info(job, pdir, lid, url):
    """Lit un lien. YouTube : planches de vignettes (sans rien télécharger de lourd).
    Autres (X, etc.) : petite vidéo téléchargée entièrement, traitée ensuite comme un fichier."""
    url = url.strip()
    d = os.path.join(pdir, "links", lid)
    os.makedirs(d, exist_ok=True)
    job.step(0.1, "Lecture du lien…")
    yt = _is_youtube(url)
    opts = ytools._opts() if yt else {"quiet": True, "no_warnings": True, "skip_download": True,
                                      "socket_timeout": 30, "extractor_retries": 2}
    opts["ignoreerrors"] = False
    try:
        try:
            with ytools.YT_SEM, yt_dlp.YoutubeDL(opts) as y:
                info = y.extract_info(url, download=False)
        except Exception as e:  # noqa
            # le tunnel réseau du serveur ne répond plus : on le coupe et on passe par la connexion normale
            if opts.get("proxy") and re.search(r"timed out|Socks|TransportError|Connection refused|proxy", str(e), re.I):
                print("Tunnel WARP en panne, connexion directe :", str(e)[:120], flush=True)
                ytools.WARP["proxy"] = ""
                ytools.WARP["status"] = "panne"
                opts.pop("proxy", None)
                job.step(0.15, "Lecture du lien (nouvel essai)…")
                with ytools.YT_SEM, yt_dlp.YoutubeDL(opts) as y:
                    info = y.extract_info(url, download=False)
            else:
                raise
    except Exception as e:  # noqa
        msg = str(e)
        if "Sign in" in msg or "bot" in msg:
            if os.path.exists(ytools.COOKIES):
                raise RuntimeError("YouTube refuse encore : ta connexion YouTube a sans doute expiré. Reconnecte-la dans Réglages → « Connexion YouTube ».")
            raise RuntimeError("YouTube demande de prouver que tu n'es pas un robot. Connecte ton compte YouTube dans Réglages → « Connexion YouTube » (2 minutes, une seule fois), puis relance.")
        raise RuntimeError("Lien illisible : " + re.sub(r"\x1b\[[0-9;]*m", "", msg)[:160])
    if not info:
        raise RuntimeError("Lien illisible.")
    if info.get("_type") == "playlist" and info.get("entries"):
        info = next((e for e in info["entries"] if e), None) or info
    meta = {"lid": lid, "url": url, "title": (info.get("title") or "Vidéo")[:120], "duration": float(info.get("duration") or 0),
            "kind": "youtube" if yt else "file", "fetched": time.time()}
    if yt:
        sb = [f for f in info.get("formats") or [] if f.get("format_note") == "storyboard" and f.get("fragments")]
        if not sb:
            raise RuntimeError("Cette vidéo YouTube n'a pas de vignettes exploitables.")
        f = max(sb, key=lambda x: (x.get("width") or 0))
        cols, rows = int(f.get("columns") or 1), int(f.get("rows") or 1)
        frags = f["fragments"]
        every = 1.0 / float(f.get("fps") or 0.5) if f.get("fps") else (meta["duration"] / max(1, len(frags) * cols * rows))
        sprites = []
        job.step(0.3, f"Récupération des vignettes ({len(frags)} planches)…")
        for n, fr in enumerate(frags):
            p = os.path.join(d, f"sprite_{n}.jpg")
            try:
                r = requests.get(fr["url"], timeout=40, proxies=ytools._proxies())
                if r.ok:
                    with open(p, "wb") as fh:
                        fh.write(r.content)
                    sprites.append({"n": n, "dur": float(fr.get("duration") or every * cols * rows)})
            except requests.RequestException:
                pass
            job.step(0.3 + 0.6 * (n + 1) / len(frags))
        if not sprites:
            raise RuntimeError("Impossible de récupérer les vignettes de cette vidéo.")
        meta.update(cols=cols, rows=rows, tw=int(f.get("width") or 160), th=int(f.get("height") or 90),
                    every=every, sprites=sprites)
        job.step(0.92, "Lecture des commentaires de la vidéo…")
        meta["desc"] = (info.get("description") or "")[:4000]
        meta["chapters"] = [{"t": float(c.get("start_time") or 0), "title": (c.get("title") or "")[:100]}
                            for c in (info.get("chapters") or [])][:80]
        try:
            meta["caps"] = _captions(info)
        except Exception as e:  # noqa
            print("Sous-titres illisibles :", e, flush=True)
            meta["caps"] = []
    else:
        if meta["duration"] and meta["duration"] > 900:
            raise RuntimeError("Vidéo trop longue pour un lien (plus de 15 min) : télécharge-la et importe-la comme fichier.")
        job.step(0.3, "Téléchargement de la vidéo…")
        out = os.path.join(d, "video.%(ext)s")
        o = {"quiet": True, "no_warnings": True, "outtmpl": out, "socket_timeout": 30,
             "format": "b[vcodec^=avc1][height<=1080]/bv*[vcodec^=avc1][height<=1080]+ba/b[height<=1080]/b",
             "merge_output_format": "mp4"}
        with yt_dlp.YoutubeDL(o) as y:
            y.download([url])
        got = [x for x in os.listdir(d) if x.startswith("video.")]
        if not got:
            raise RuntimeError("Téléchargement impossible pour ce lien.")
        src = os.path.join(d, got[0])
        final = os.path.join(d, "media.mp4")
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src, "-map", "0:v:0", "-an"]
        codec = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name",
                                "-of", "csv=p=0", src], capture_output=True, text=True).stdout.strip()
        cmd += (["-c", "copy"] if codec == "h264" else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"])
        run(cmd + ["-movflags", "+faststart", final], timeout=900)
        if src != final:
            try:
                os.remove(src)
            except OSError:
                pass
        meta["file"] = "media.mp4"
    with open(os.path.join(d, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh)
    job.message = "Lien prêt ✓"
    return meta


def _captions(info):
    """Commentaires horodatés de la vidéo (sous-titres, ou sous-titres automatiques) : [[t, texte], …]."""
    subs, auto = info.get("subtitles") or {}, info.get("automatic_captions") or {}
    lang0 = (info.get("language") or "").split("-")[0]
    order = [lang0] + ["fr", "en", "es", "pt", "it", "de", "ar"]
    pick = None
    for pool, orig in ((subs, True), (auto, False)):
        langs = list(pool)
        for want in order:
            if not want:
                continue
            # sous-titres automatiques : on prend la langue parlée (« -orig »), pas une traduction
            cand = [l for l in langs if l == want or l.startswith(want + "-")]
            cand.sort(key=lambda l: (not l.endswith("-orig"), l != want))
            if cand:
                pick = pool[cand[0]]
                break
        if pick:
            break
    if not pick:
        return []
    fmt = next((x for x in pick if x.get("ext") == "json3"), None)
    if not fmt:
        return []
    r = requests.get(fmt["url"], timeout=30, proxies=ytools._proxies())
    r.raise_for_status()
    out = []
    for ev in r.json().get("events") or []:
        txt = "".join(sg.get("utf8", "") for sg in ev.get("segs") or []).replace("\n", " ").strip()
        if txt:
            out.append([round((ev.get("tStartMs") or 0) / 1000, 1), txt[:200]])
    return out[:3000]


EVENT_PROMPT = """Voici une vidéo de football : « {title} » (durée {dur}).
{desc}{chap}{caps}{scores}
Repère les ÉVÉNEMENTS visibles dans la vidéo : buts, penalties, grosses occasions, arrêts décisifs, cartons rouges, célébrations.
Pour chacun : "type" (but, penalty, occasion, arret, carton, celebration), "who" (joueur principal, tel qu'il est nommé ; vide si inconnu),
"team" (équipe si connue), "t0" (secondes : DÉBUT de l'action, quelques secondes avant que le commentateur crie), "t1" (fin de l'action / célébration),
"tb" (seconde exacte où le ballon entre / l'arrêt a lieu = quand le commentateur crie ; null si inconnu),
"desc" (6 à 12 mots en français). Utilise les horodatages fournis ; n'invente aucun joueur.
Réponds uniquement en JSON : {{"events": [{{"type": "but", "who": "...", "team": "...", "t0": 41, "t1": 63, "tb": 47, "desc": "..."}}]}}"""

SCORE_RE = re.compile(r"(?<!\d)(\d{1,2})\s*[-–:]\s*(\d{1,2})(?!\d)")


def score_changes(frames, vis):
    """Changements de score lus sur le tableau d'affichage : [(t, « 2-1 »), …] → un but juste avant."""
    seq = []
    for f in sorted(frames, key=lambda x: x["t"]):
        m = SCORE_RE.search((vis.get(int(f["n"])) or {}).get("txt", ""))
        if m:
            a, b = int(m.group(1)), int(m.group(2))
            if a + b <= 15:
                seq.append((f["t"], a, b))
    out, cur = [], None
    for i, (t, a, b) in enumerate(seq):
        nxt = seq[i + 1] if i + 1 < len(seq) else None
        stable = nxt is None or (nxt[1], nxt[2]) == (a, b)  # deux lectures identiques de suite : pas une erreur de lecture
        if cur is None:
            cur = (a, b)
        elif (a, b) != cur and stable and a >= cur[0] and b >= cur[1] and (a + b) == cur[0] + cur[1] + 1:
            out.append((t, f"{a}-{b}"))
            cur = (a, b)
    return out


def detect_events(job, pdir, man, vis, keys, p0=0.5, span=0.05):
    """Événements par ressource : {rid: [{type, who, t0, t1, desc}]} à partir des commentaires,
    de la description/chapitres et des changements de score vus à l'écran."""
    res = {}
    frames_by = {}
    for f in man.get("frames", []):
        frames_by.setdefault(f["rid"], []).append(f)
    vids = [r for r in man.get("resources", []) if r.get("kind") == "youtube" and r.get("lid")]
    for vi, r in enumerate(vids):
        job.step(p0 + span * vi / max(1, len(vids)), "Repérage des buts et des actions dans tes vidéos…")
        try:
            meta = link_meta(pdir, r["lid"])
        except Exception:  # noqa
            continue
        sc = score_changes(frames_by.get(r["rid"], []), vis)
        caps = meta.get("caps") or []
        if not (caps or meta.get("chapters") or sc or re.search(r"\d+:\d\d", meta.get("desc") or "")):
            continue
        ev = []
        if keys.groq:
            cap_txt = "\n".join(f"{fmt_time(t)} {x}" for t, x in caps)
            if len(cap_txt) > 14000:  # vidéo longue : on garde des morceaux répartis
                step = len(cap_txt) / 14000
                lines = cap_txt.split("\n")
                cap_txt = "\n".join(lines[int(i * step)] for i in range(int(len(lines) / step)))
            prompt = EVENT_PROMPT.format(
                title=meta.get("title", ""), dur=fmt_time(meta.get("duration") or 0),
                desc=("\nDescription :\n" + meta["desc"][:2500]) if meta.get("desc") else "",
                chap=("\nChapitres :\n" + "\n".join(f"{fmt_time(c['t'])} {c['title']}" for c in meta["chapters"])) if meta.get("chapters") else "",
                caps=("\nCommentaires horodatés :\n" + cap_txt) if cap_txt else "",
                scores=("\nChangements de score lus à l'écran (le but a lieu 5 à 30 s AVANT) :\n" + "\n".join(f"{fmt_time(t)} → {s}" for t, s in sc)) if sc else "")
            try:
                raw = ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=3000,
                              temperature=0.2, job=job, tries=4)
                d = json.loads(raw) if isinstance(raw, str) else raw
                for e in (d.get("events") or [])[:60]:
                    try:
                        t0, t1 = float(e.get("t0")), float(e.get("t1") or 0)
                    except (TypeError, ValueError):
                        continue
                    dur = meta.get("duration") or 1e9
                    t0 = max(0.0, min(t0, dur - 2))
                    t1 = min(dur, t1 if t1 > t0 + 3 else t0 + 18)
                    try:
                        tb = float(e.get("tb"))
                        tb = tb if t0 + 0.5 <= tb <= t1 - 0.5 else None
                    except (TypeError, ValueError):
                        tb = None
                    ev.append({"tb": round(tb, 1) if tb is not None else None,
                               "type": str(e.get("type") or "action")[:20], "who": str(e.get("who") or "")[:60],
                               "team": str(e.get("team") or "")[:40], "t0": round(t0, 1), "t1": round(min(t1, t0 + 45), 1),
                               "desc": str(e.get("desc") or "")[:120]})
            except Exception as e:  # noqa
                print("Repérage des événements impossible :", e, flush=True)
        if not ev:  # sans IA : au moins les buts vus au tableau d'affichage
            ev = [{"type": "but", "who": "", "team": "", "t0": max(0.0, t - 22), "t1": t + 4, "tb": None, "desc": f"but, score {s}"} for t, s in sc]
        if ev:
            res[r["rid"]] = sorted(ev, key=lambda x: x["t0"])
            print(f"Événements « {meta.get('title', '')[:40]} » :", [(x["type"], x["who"], x["t0"]) for x in ev], flush=True)
    return res


def tag_events(cands, events):
    """Rattache chaque moment du catalogue à l'événement en cours dans sa vidéo."""
    for c in cands.values():
        for e in events.get(c["rid"]) or []:
            if e["t0"] - 3 <= c["t"] <= e["t1"]:
                c["ev"] = {"type": e["type"], "who": e["who"], "t0": e["t0"], "t1": e["t1"], "desc": e["desc"], "tb": e.get("tb")}
                if e["desc"] and e["desc"] not in c.get("d", ""):
                    c["d"] = (e["desc"] + " · " + c.get("d", ""))[:200]
                break


def link_meta(pdir, lid):
    with open(os.path.join(pdir, "links", lid, "meta.json"), encoding="utf-8") as fh:
        return json.load(fh)


# ---- découpe d'un passage YouTube sans tout télécharger (index « sidx » du flux DASH) ----

def _boxes(buf, pos=0, end=None):
    end = len(buf) if end is None else end
    while pos + 8 <= end:
        size, typ = struct.unpack(">I4s", buf[pos:pos + 8])
        hdr = 8
        if size == 1:
            size = struct.unpack(">Q", buf[pos + 8:pos + 16])[0]
            hdr = 16
        if size < 8:
            break
        yield typ.decode("latin1"), pos, size, hdr
        pos += size


def _parse_sidx(buf, pos, hdr):
    p = pos + hdr
    version = buf[p]
    p += 4 + 4  # version/flags + reference_ID
    timescale = struct.unpack(">I", buf[p:p + 4])[0]
    p += 4
    if version == 0:
        ept, first = struct.unpack(">II", buf[p:p + 8])
        p += 8
    else:
        ept, first = struct.unpack(">QQ", buf[p:p + 16])
        p += 16
    p += 2
    count = struct.unpack(">H", buf[p:p + 2])[0]
    p += 2
    refs = []
    for _ in range(count):
        a, dur, _sap = struct.unpack(">III", buf[p:p + 12])
        p += 12
        refs.append((a & 0x7FFFFFFF, dur))
    return timescale, ept, first, refs


_FMT_CACHE = {}
from common import HEAVY_N, MEM_MB  # noqa: E402
HEAVY = threading.Semaphore(HEAVY_N)  # selon la mémoire du serveur (2 Go : 2 à la fois) ; ton ordinateur : 4


def yt_formats(pdir, lid):
    """Liste des flux de la vidéo YouTube, gardée 2 h (les adresses YouTube restent valables quelques heures)."""
    hit = _FMT_CACHE.get((pdir, lid))
    if hit and time.time() - hit[0] < 7200:
        return hit[1]
    meta = link_meta(pdir, lid)
    with ytools.YT_SEM, yt_dlp.YoutubeDL(ytools._opts()) as y:
        info = y.extract_info(meta["url"], download=False)
    allf = info.get("formats") or []
    _FMT_CACHE[(pdir, lid)] = (time.time(), allf)
    return allf


def _best_video(allf, height):
    """Le flux le plus net possible (≤ height) : MP4 direct ou HLS (m3u8), que ffmpeg sait lire par morceau."""
    ok = ("https", "http", "m3u8", "m3u8_native")
    vids = [f for f in allf if f.get("url") and f.get("vcodec") not in (None, "none") and (f.get("height") or 0) <= height
            and f.get("protocol", "https") in ok and f.get("format_note") != "storyboard"]
    return max(vids, key=lambda x: (x.get("height") or 0, x.get("acodec") == "none", x.get("tbr") or 0)) if vids else None


def youtube_frame(pdir, lid, t, out, width=1280):
    """Une image nette (vraie image de la vidéo, pas la vignette) à l'instant t, pour l'aperçu du studio."""
    f = _best_video(yt_formats(pdir, lid), 720)
    if not f:
        raise RuntimeError("Aucun flux vidéo")
    hdrs = "".join(f"{k}: {v}\r\n" for k, v in (f.get("http_headers") or {}).items())
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + (["-headers", hdrs] if hdrs else [])
    cmd += ["-ss", f"{max(0.0, t + 0.4):.2f}", "-i", f["url"], "-frames:v", "1", "-vf", f"scale={width}:-2", "-q:v", "3",
            "-threads", "1", out]
    with HEAVY:
        run(cmd, timeout=90)
    return out


def youtube_section(pdir, lid, start, dur, out, height=1080):
    """Télécharge seulement le passage [start, start+dur] d'une vidéo YouTube (vidéo seule, H.264)."""
    allf = yt_formats(pdir, lid)
    fmts = [f for f in allf if f.get("vcodec", "none").startswith("avc1") and f.get("acodec") == "none"
            and f.get("ext") == "mp4" and f.get("url") and (f.get("height") or 0) <= height]
    if fmts:
        f = max(fmts, key=lambda x: (x.get("height") or 0, x.get("tbr") or 0))
        try:
            return section_from_url(f["url"], start, dur, out, ytools._proxies())
        except Exception as e:  # noqa
            print("Section H.264 impossible, autre méthode :", str(e)[:120], flush=True)
    # autre flux (VP9, AV1, ou vidéo complète) : ffmpeg lit seulement le passage voulu et le convertit en H.264
    height = min(height, int(os.environ.get("LUMINA_YT_MAX", "1080" if MEM_MB >= 1500 else "720")))  # 1080p dès 1,5 Go
    f = _best_video(allf, height)
    if not f:
        print("Formats YouTube reçus :", [(f.get("format_id"), f.get("vcodec"), f.get("protocol"), bool(f.get("url"))) for f in allf][:40], flush=True)
        raise RuntimeError("YouTube n'a donné aucun flux vidéo lisible pour cette vidéo (essaie de reconnecter YouTube dans Réglages).")
    print(f"Passage YouTube via {f.get('format_id')} {f.get('vcodec')} {f.get('height')}p {f.get('protocol')}", flush=True)
    if (f.get("height") or 0) < 720:
        print("Qualités proposées par YouTube :", sorted({(x.get("height"), x.get("protocol"), bool(x.get("url"))) for x in allf if x.get("vcodec") not in (None, "none") and x.get("height")}, key=lambda t: t[0] or 0)[-12:], flush=True)
    h = min(height, f.get("height") or height)
    hdrs = "".join(f"{k}: {v}\r\n" for k, v in (f.get("http_headers") or {}).items())
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if hdrs:
        cmd += ["-headers", hdrs]
    if str(f.get("vcodec", "")).startswith("avc1"):
        # déjà en H.264 : le serveur recopie le morceau tel quel (aucun calcul, presque pas de mémoire) ;
        # c'est ton ordinateur qui décode et monte l'image, comme pour tes propres vidéos
        copy = cmd + ["-ss", f"{max(0.0, start):.3f}", "-i", f["url"], "-t", f"{dur:.3f}", "-map", "0:v:0", "-an",
                      "-c:v", "copy", "-movflags", "+faststart", out]
        try:
            with HEAVY:
                run(copy, timeout=300)
            if os.path.getsize(out) > 10000:
                return out
        except Exception as e:  # noqa
            print("Copie directe impossible, conversion :", str(e)[:150], flush=True)
    cmd += ["-ss", f"{max(0.0, start):.3f}", "-i", f["url"], "-t", f"{dur:.3f}", "-map", "0:v:0", "-an",
            "-vf", f"scale=-2:{h}", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "19", "-pix_fmt", "yuv420p",
            "-threads", "1", "-x264-params", "rc-lookahead=0:sync-lookahead=0", "-movflags", "+faststart", out]
    with HEAVY:
        run(cmd, timeout=600)
    return out


def section_from_url(url, start, dur, out, prox=None):
    head = requests.get(url, headers={"Range": "bytes=0-200000"}, timeout=40, proxies=prox).content
    moov_end, sidx = None, None
    for typ, pos, size, hdr in _boxes(head):
        if typ == "moov":
            moov_end = pos + size
        if typ == "sidx":
            sidx = (pos, size, hdr)
            break
    if not moov_end or not sidx:
        raise RuntimeError("Index de la vidéo YouTube introuvable.")
    ts, ept, first, refs = _parse_sidx(head, sidx[0], sidx[2])
    off = sidx[0] + sidx[1] + first
    t = ept / ts
    want_a, want_b = max(0.0, start - 0.2), start + dur + 0.5
    ranges, seg_t0 = [], None
    for size, d_ in refs:
        t1 = t + d_ / ts
        if t1 > want_a and t < want_b:
            if seg_t0 is None:
                seg_t0 = t
            ranges.append((off, off + size - 1))
        off += size
        t = t1
        if t >= want_b:
            break
    if not ranges:
        raise RuntimeError("Passage introuvable dans la vidéo YouTube.")
    frag = out + ".frag.mp4"
    with open(frag, "wb") as fh:
        fh.write(head[:moov_end])
        a, b = ranges[0][0], ranges[-1][1]
        r = requests.get(url, headers={"Range": f"bytes={a}-{b}"}, timeout=120, proxies=prox, stream=True)
        for chunk in r.iter_content(1 << 20):
            fh.write(chunk)
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{max(0.0, start - seg_t0):.3f}", "-i", frag,
         "-t", f"{dur:.3f}", "-map", "0:v:0", "-c", "copy", "-movflags", "+faststart", out], timeout=300)
    try:
        os.remove(frag)
    except OSError:
        pass
    return out


# ---------------------------------------------------------------------------
# 2. Analyse des vignettes par l'IA
# ---------------------------------------------------------------------------

VISION_PROMPT = """Tu prépares un montage vidéo {kind}. Ces images sont des planches de vignettes : chaque case porte un NUMÉRO en haut à gauche.
Pour CHAQUE numéro visible, décris la case.
- "d" : description concrète en français, 6 à 12 mots (action, personnes, lieu, ambiance) ;
- "tags" : 1 à 4 étiquettes prises UNIQUEMENT dans cette liste : {vocab} ;
- "q" : intérêt pour un beau montage, de 1 à 5 (1 = flou, écran noir, logo, publicité, texte seul ; 5 = image forte et nette) ;
- "pub" : true si la case est une PUBLICITÉ ou un écran à ne jamais montrer (marque, sponsor, logo en plein écran, écran de fin « abonne-toi », générique, écran noir ou vide, transition graphique, texte seul, image floue ou figée), sinon false ;
- "txt" : noms, numéros de maillot, score ou texte lisible dans l'image (vide sinon). N'invente jamais un nom ;
- "f" : [x, y] position du point le plus important de la case, en fractions de 0 à 1 (x : 0 = bord gauche, 1 = bord droit ; y : 0 = haut, 1 = bas) : le VISAGE de la personne principale s'il y en a une, sinon le ballon ou l'action. Sert à recadrer sans couper la tête.
Réponds uniquement en JSON : {{"cases": [{{"n": 12, "d": "...", "tags": ["..."], "q": 4, "pub": false, "txt": "", "f": [0.5, 0.3]}}]}}{hints}"""


JUNK_NAME = set("img image images photo photos pic picture vid video videos mov clip capture screenshot screen ecran "
                "whatsapp telegram snapchat tiktok instagram insta fb facebook twitter download telechargement copie copy "
                "final edit pxl dsc dscn dcim mvimg vlc frame scaled hd fhd uhd 4k 1080p 720p jpg jpeg png webp mp4 "
                "untitled sans titre new nouveau file fichier".split())


def _norm(t):
    return unicodedata.normalize("NFKD", t or "").encode("ascii", "ignore").decode().lower()


def name_label(name):
    """Le nom du fichier sert d'étiquette quand il ressemble à un nom (« JOÃO CANCELO.jpg » → « JOÃO CANCELO »)."""
    base = os.path.splitext(os.path.basename(name or ""))[0]
    base = re.sub(r"[_\-.]+", " ", base)
    base = re.sub(r"\(\d+\)|\b\d+\b", " ", base)
    toks = re.findall(r"[^\W\d_]+(?:['’][^\W\d_]+)*", base)
    keep = [t for t in toks if _norm(t) not in JUNK_NAME and len(t) > 1]
    if not keep or len(keep) > 8:
        return ""
    if not any(len(t) >= 3 for t in keep):
        return ""
    return " ".join(keep)[:120]


def res_label(r):
    """Étiquette d'une ressource : ce que tu as écrit dans « Qui / quoi ? », sinon le nom du fichier."""
    lab = (r.get("label") or "").strip()
    if lab:
        return lab[:120]
    if r.get("lid") or r.get("kind") == "youtube":
        return ""  # titre d'une vidéo YouTube : ce n'est pas le nom de la personne à l'image
    return name_label(r.get("name"))


def label_hints(man):
    """Noms que l'utilisateur a donnés à ses images/vidéos : {numéro de case: nom}."""
    lab = {r["rid"]: res_label(r) for r in man.get("resources", []) if res_label(r)}
    return {int(f["n"]): lab[f["rid"]] for f in man.get("frames", []) if f.get("rid") in lab}


def analyse_sheets(job, pdir, sheets, niche, keys, p0=0.05, span=0.4, hints=None):
    """sheets : noms de fichiers des planches. Renvoie {numéro: {d, tags, q, txt}}."""
    out = {}
    gem = getattr(keys, "gemini", "")
    if not (keys.groq or gem) or not sheets:
        return out
    voc = vocab(niche)
    kind = {"football": "de football (décryptage, actu, portrait)", "islam": "islamique"}.get(niche, "spirituel")
    # Gemini (gratuit, large) : 4 planches par demande ; Groq gratuit : 2, pour rester sous sa limite par minute
    n = 3 if gem else max(1, min(2, ai.VISION_MAX))
    groups = [sheets[i:i + n] for i in range(0, len(sheets), n)]
    import base64
    for gi, g in enumerate(groups):
        job.step(p0 + span * gi / len(groups), f"L'IA regarde tes images ({gi * n * 9 + 1}–{min(len(sheets), (gi + 1) * n) * 9})…")
        urls = []
        for s in g:
            with open(os.path.join(pdir, "frames", s), "rb") as fh:
                urls.append("data:image/jpeg;base64," + base64.b64encode(fh.read()).decode())
        try:
            hl = []
            for sname in g:
                k = int(re.sub(r"[^0-9]", "", sname) or 0)
                for num in range(9 * (k - 1) + 1, 9 * k + 1):
                    if (hints or {}).get(num):
                        hl.append(f"case {num} : « {hints[num][:80]} »")
            hint_txt = ("\nL'utilisateur a nommé certaines cases (c'est FIABLE : reprends ces noms dans \"d\" et \"txt\") :\n" + "\n".join(hl)) if hl else ""
            prompt = VISION_PROMPT.format(kind=kind, vocab=", ".join(voc), hints=hint_txt)
            if gem:
                try:
                    res = gemini.generate(gem, prompt, urls, max_tokens=8192, job=job, tries=6, list_key="cases")
                except Exception as e:  # noqa
                    print("Gemini impossible, essai avec Groq :", e, flush=True)
                    if not keys.groq:
                        raise
                    res = ai.vision(keys.groq, urls[:2], prompt, max_tokens=1500, job=job)
            else:
                res = ai.vision(keys.groq, urls, prompt, max_tokens=1500, job=job)
            items = res.get("cases") if isinstance(res, dict) else res
        except Exception as e:  # noqa
            print("Vision impossible :", e, flush=True)
            items = []
        for it in items or []:
            try:
                n = int(it.get("n"))
            except Exception:  # noqa
                continue
            tags = [t for t in (it.get("tags") or []) if t in voc][:4]
            try:
                q = max(1, min(5, int(it.get("q") or 3)))
            except Exception:  # noqa
                q = 3
            foc = None
            try:
                fx_, fy_ = (float(v) for v in (it.get("f") or [])[:2])
                if 0 <= fx_ <= 1 and 0 <= fy_ <= 1:
                    foc = [round(fx_, 3), round(fy_, 3)]
            except Exception:  # noqa
                foc = None
            pub = it.get("pub") in (True, "true", "oui", 1)
            if pub:
                q = 1
            out[n] = {"d": str(it.get("d") or "")[:140], "tags": tags, "q": q, "txt": str(it.get("txt") or "")[:80], "focus": foc,
                      "pub": pub}
    return out


def _frame_gray(pdir, n, size=(160, 90)):
    from PIL import Image
    import numpy as np
    p = os.path.join(pdir, "frames", f"{int(n)}.jpg")
    try:
        with Image.open(p) as im:
            return np.asarray(im.convert("L").resize(size), dtype=np.float32)
    except Exception:  # noqa
        return None


def empty_frames(pdir, manifest):
    """Cases sans image (écran noir, blanc ou uni) repérées aux pixels, même si l'IA ne les a pas vues."""
    out = set()
    for f in manifest.get("frames", []):
        g = _frame_gray(pdir, f["n"], (64, 36))
        if g is not None and (g.std() < 6 or g.mean() < 10):
            out.add(int(f["n"]))
    return out


def detect_logos(pdir, manifest, bad=frozenset()):
    """Logos de chaîne / de marque incrustés : ce qui reste immobile dans un coin pendant que l'image bouge.
    Renvoie {rid: [[x, y, l, h], …]} en fractions de l'image."""
    import numpy as np
    res = {r["rid"]: r for r in manifest.get("resources", [])}
    by = {}
    for f in manifest.get("frames", []):
        if int(f["n"]) not in bad:
            by.setdefault(f["rid"], []).append(int(f["n"]))
    out = {}
    W, H = 160, 90
    for rid, ns in by.items():
        r = res.get(rid) or {}
        if r.get("kind") == "image" or len(ns) < 6:
            continue
        w, h = float(r.get("w") or 1920), float(r.get("h") or 1080)
        if not (1.55 <= w / max(1.0, h) <= 1.95):
            continue  # vignettes recadrées : les coins ne correspondent pas à la vidéo
        step = max(1, len(ns) // 40)
        fr = [g for g in (_frame_gray(pdir, n) for n in ns[::step]) if g is not None]
        if len(fr) < 6:
            continue
        F = np.stack(fr)
        M = np.median(F, axis=0)
        S = np.median(np.abs(F - M), axis=0)  # ce qui ne bouge pas : S faible
        gx = np.zeros_like(M); gy = np.zeros_like(M)
        gx[:, 1:] = np.abs(np.diff(M, axis=1)); gy[1:, :] = np.abs(np.diff(M, axis=0))
        E = np.maximum(gx, gy)
        if np.median(S) < 6:
            continue  # vidéo presque immobile : impossible de distinguer un logo
        mask = (S < 7) & (E > 22)
        boxes = []
        for (x0, x1, y0, y1) in ((0, 52, 0, 24), (108, 160, 0, 24), (0, 52, 68, 90), (108, 160, 68, 90)):
            m = mask[y0:y1, x0:x1]
            if m.sum() < 10:
                continue
            ys, xs = np.nonzero(m)
            # le cœur du logo (on écarte les points isolés)
            xa, xb = np.percentile(xs, [3, 97]); ya, yb = np.percentile(ys, [3, 97])
            bx0, bx1 = (x0 + xa - 2) / W, (x0 + xb + 3) / W
            by0, by1 = (y0 + ya - 2) / H, (y0 + yb + 3) / H
            bx0, by0 = max(0.0, bx0), max(0.0, by0)
            bx1, by1 = min(1.0, bx1), min(1.0, by1)
            if (bx1 - bx0) < 0.02 or (by1 - by0) < 0.02 or (bx1 - bx0) > 0.34 or (by1 - by0) > 0.28:
                continue
            boxes.append([round(float(bx0), 3), round(float(by0), 3), round(float(bx1 - bx0), 3), round(float(by1 - by0), 3)])
        if boxes:
            out[rid] = boxes
    return out


def bad_times(manifest, vis, empty=frozenset()):
    """Moments à ne jamais montrer, par ressource : publicités, écrans vides, logos plein écran."""
    out = {}
    for f in manifest.get("frames", []):
        n = int(f["n"])
        v = vis.get(n) or {}
        if n in empty or v.get("pub") or (vis and v and (v.get("q") or 3) <= 1):
            out.setdefault(f["rid"], []).append(round(float(f["t"]), 2))
    return {k: sorted(v) for k, v in out.items()}


def safe_start(bad, rid, st, D, rdur=0.0):
    """Début sûr pour montrer [st, st+D] sans toucher un passage interdit ; None si impossible."""
    bl = (bad or {}).get(rid) or []
    if not bl:
        return st
    end = st + D + 0.6
    hit = [b for b in bl if st - 0.6 <= b <= end]
    if not hit:
        return st
    # on recule pour finir juste avant le passage interdit
    b = min(hit)
    ns = b - D - 0.8
    if ns >= 0 and not [x for x in bl if ns - 0.6 <= x < b]:
        return round(ns, 2)
    # sinon on avance juste après
    b2 = max(hit)
    ns = b2 + 0.8
    if (not rdur or ns + D <= rdur - 0.2) and not [x for x in bl if b2 < x <= ns + D + 0.6]:
        return round(ns, 2)
    return None


def build_catalog(pid, manifest, vis):
    """Transforme les vignettes analysées en « moments » utilisables pour le montage."""
    res = {r["rid"]: r for r in manifest.get("resources", [])}
    frames = sorted(manifest.get("frames", []), key=lambda f: (f["rid"], f["t"]))
    cands = {}
    by_res = {}
    for f in frames:
        by_res.setdefault(f["rid"], []).append(f)
    for rid, fl in by_res.items():
        r = res.get(rid) or {}
        kind = r.get("kind", "video")
        for k, f in enumerate(fl):
            v = vis.get(int(f["n"]), {})
            q = v.get("q", 3)
            if q <= 1 and vis:
                continue
            nxt = fl[k + 1]["t"] if k + 1 < len(fl) else (r.get("dur") or f["t"] + 6)
            key = f"m{f['n']}"
            cands[key] = {"key": key, "src": "mine", "rid": rid, "kind": kind, "t": round(float(f["t"]), 2),
                          "span": round(max(0.0, float(nxt) - float(f["t"])), 2), "rdur": float(r.get("dur") or 0),
                          "w": r.get("w") or 1920, "h": r.get("h") or 1080, "dur": float(r.get("dur") or 0),
                          "thumb": f"/api/project/{pid}/thumb/{f['n']}.jpg", "name": r.get("name", ""),
                          "lid": r.get("lid"), "d": v.get("d", ""), "tags": v.get("tags", []), "q": q,
                          "txt": v.get("txt", ""), "shot": f.get("shot", 0), "focus": v.get("focus"),
                          "label": res_label(r)}
    return cands


# ---------------------------------------------------------------------------
# 3. Placement sur la voix
# ---------------------------------------------------------------------------

PLACE_PROMPT = """Tu montes une vidéo {kind} avec les images de l'utilisateur. Pour chaque PLAN ci-dessous, tu reçois le texte dit pendant ce plan.
Pour chaque moment, donne un "titre" de chapitre court (2 à 6 mots, en français).
Pour chaque plan, indique ce qu'il faut MONTRER :
- "tags" : 1 à 4 étiquettes parmi : {vocab}
- "who" : noms de joueurs, d'équipes ou de personnes cités et à montrer (liste, vide sinon)
- "mots" : 2 à 4 mots-clés français concrets de ce qu'on doit voir
- "fx" : "video" (action qui bouge), "arret" (arrêt sur image pour un moment fort : but, geste décisif, réaction), ou "zoom" (image calme)
- "energie" : "forte" ou "calme"
Réponds uniquement en JSON : {{"moments": [{{"titre": "...", "plans": [{{"p": 1, "tags": [], "who": [], "mots": [], "fx": "video", "energie": "calme"}}]}}]}}

{moments}"""


def _scene_text(scene, segs):
    parts = [s["text"] for s in segs if s["end"] > scene["start"] and s["start"] < scene["end"]]
    return " ".join(parts)[:400]


def plan_resources(job, proj, keys, niche, p0=0.5, span=0.35):
    blocks, scenes, segs = proj["blocks"], proj["scenes"], proj.get("segments") or []
    voc = vocab(niche)
    kind = {"football": "de football", "islam": "islamique", "general": "documentaire (récit)", "devperso": "de développement personnel", "astro": "d'astrologie et de numérologie", "cinema": "d'analyse de films et de séries"}.get(niche, "spirituelle")
    import builder as _b
    ctx = _b.chaine_context(proj.get("options"))
    wants = {}
    batch = 4
    for start in range(0, len(blocks), batch):
        group = list(range(start, min(len(blocks), start + batch)))
        lines = []
        for j, bi in enumerate(group):
            lines.append(f"MOMENT {j + 1}")
            for p, s in enumerate([s for s in scenes if s["block"] == bi]):
                lines.append(f"  plan {p + 1} : {_scene_text(s, segs) or '(musique)'}")
        if job:
            job.step(p0 + span * start / max(1, len(blocks)), f"L'IA choisit quoi montrer ({start + 1}–{group[-1] + 1} sur {len(blocks)} moments)…")
        items = []
        gem = getattr(keys, "gemini", "")
        if keys.groq or gem:
            try:
                prompt = PLACE_PROMPT.format(kind=kind, vocab=", ".join(voc), moments="\n".join(lines)) + ctx
                if gem:
                    try:
                        res = gemini.generate(gem, prompt, max_tokens=8192, job=job, tries=6, list_key="moments")
                    except Exception as e:  # noqa
                        if not keys.groq:
                            raise
                        print("Gemini impossible pour le placement :", e, flush=True)
                        res = ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=2500, temperature=0.4, job=job)
                else:
                    res = ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=2500,
                                  temperature=0.4, job=job)
                items = res.get("moments") if isinstance(res, dict) else res
            except Exception as e:  # noqa
                print("Placement IA impossible :", e, flush=True)
        for j, bi in enumerate(group):
            it = items[j] if isinstance(items, list) and j < len(items) and isinstance(items[j], dict) else {}
            blocks[bi]["title"] = (it.get("titre") or f"Partie {bi + 1}").strip()[:70]
            blocks[bi]["queries"] = []
            plans = it.get("plans") or []
            for p, s in enumerate([s for s in scenes if s["block"] == bi]):
                w = plans[p] if p < len(plans) and isinstance(plans[p], dict) else {}
                wants[s["i"]] = w
    return wants


ACTION_WORDS = set("celebre celebration celebre joie dribble passe tir arret parade carton rouge jaune entree sortie "
                   "match joueur gardien coach entraineur public stade vestiaire interview conference".split())
GOAL_WORDS = set("but buts marque marquer marquee egalise egalisation penalty penalite frappe reprise score ouvre double doublet triple hat trick lucarne filet".split())


def _label_names(label):
    """Les noms propres d'une étiquette (« Mbappé célèbre » → mbappe) ; étiquette courte = tout compte comme nom."""
    raw = re.split(r"[,;/+&]| et ", label or "")
    names = set()
    for part in raw:
        toks = re.findall(r"[\w'’-]+", part)
        caps = [t for t in toks if t[:1].isupper()]
        pick = caps if caps else (toks if len(toks) <= 2 else [])
        for t in pick:
            names.update(w for w in _words(t) if w not in STOP and w not in GOAL_WORDS and w not in ACTION_WORDS)
    return names


def _score(c, want, words, mine=frozenset(), mentioned=frozenset()):
    s = 0.0
    # ce que l'utilisateur a écrit sur l'image passe avant tout
    if c.get("label"):
        if mine & mentioned:
            s += 12.0
        elif mentioned and mine:
            s -= 8.0  # on parle de quelqu'un d'autre que la personne sur cette image
        lw = set(_words(c["label"])) - STOP - mine
        s += 1.5 * len(lw & words)
    tags = set(want.get("tags") or [])
    s += 3.0 * len(tags & set(c.get("tags") or []))
    hay = " ".join([c.get("d", ""), c.get("txt", ""), c.get("label", "")])
    hw = set(_words(hay))
    for who in want.get("who") or []:
        ww = [x for x in _words(who) if x not in STOP]
        if ww and all(x in hw for x in ww[-1:]):
            s += 4.0
    mots = set(x for m in (want.get("mots") or []) for x in _words(m) if x not in STOP)
    s += 1.5 * len(mots & hw)
    s += 0.25 * len((words - STOP) & hw)
    s += 0.7 * (c.get("q") or 3)
    if max(c.get("w") or 1920, c.get("h") or 1080) < 900:
        s -= 1.0  # petite image : on la garde pour les plans où elle colle vraiment
    if (want.get("fx") == "arret") and c.get("kind") == "image":
        s += 0.5
    return s


SLOW_R, SLOW_D = 0.5, 1.8  # ralenti : 0,9 s du match étirées sur 1,8 s


def _slow(s, ev, st, D):
    """Ralenti au moment où le ballon entre, s'il tombe dans ce plan. Renvoie la durée de match consommée."""
    tb = (ev or {}).get("tb")
    if ev and ev.get("type") in ("but", "penalty", "arret") and tb is not None:
        a = tb - st - 0.35
        if 0.3 <= a and a + SLOW_D <= D - 0.2:
            s["slow"] = {"a": round(a, 2), "d": SLOW_D, "r": SLOW_R}
            return D - SLOW_D * (1 - SLOW_R)
    s.pop("slow", None)
    return D


def frame_hashes(pdir, cands):
    """Empreinte de chaque moment (sa vignette) : sert à repérer la même action filmée dans deux vidéos différentes."""
    from PIL import Image
    out = {}
    for k, c in cands.items():
        m = re.search(r"/thumb/(\d+)\.jpg", c.get("thumb") or "")
        if not m:
            continue
        try:
            with Image.open(os.path.join(pdir, "frames", f"{m.group(1)}.jpg")) as im:
                g = im.convert("L").resize((9, 8))
                px = list(g.getdata())
            v = 0
            for r in range(8):
                for cc in range(8):
                    v = (v << 1) | (px[r * 9 + cc] > px[r * 9 + cc + 1])
            out[k] = v
        except Exception:  # noqa
            pass
    return out


def assign(proj, wants, seed=5, niche=None, hashes=None):
    cands = proj["cands"]
    keys = list(cands)
    if not keys:
        raise RuntimeError("Aucune image utilisable dans tes ressources.")
    rnd = random.Random(seed)
    used, last_res, fx_last, last_t, prev = {}, [], {}, {}, None
    shown = {}   # ressource -> passages déjà montrés : une même séquence ne passe JAMAIS deux fois

    hashes = hashes or {}
    shown_h = []   # empreintes des images déjà montrées (toutes vidéos confondues)
    by_rid = {}
    for k, c in cands.items():
        if c["kind"] != "image":
            by_rid.setdefault(c["rid"], []).append((c["t"] + min(3.0, c.get("span") or 3.0) / 2, k))

    def inside(rid, a, b):
        # les vignettes dont le milieu tombe dans le passage montré
        return [k for t, k in by_rid.get(rid, []) if a <= t < b]

    def overlaps(rid, a, b):
        if any(a < y - 0.4 and x + 0.4 < b for x, y in shown.get(rid, [])):
            return True
        # la même action, filmée dans une AUTRE vidéo (résumé + match complet, deux chaînes…)
        for k in inside(rid, a, b):
            h = hashes.get(k)
            if h is not None and any(bin(h ^ g).count("1") <= 8 for g in shown_h):
                return True
        return False

    def mark(rid, a, b):
        shown.setdefault(rid, []).append((a, b))
        for k in inside(rid, a, b):
            if hashes.get(k) is not None:
                shown_h.append(hashes[k])
    segs = proj.get("segments") or []
    lnames = {k: _label_names(cands[k].get("label")) | _label_names((cands[k].get("ev") or {}).get("who", "").title()) for k in keys}
    names_all = set().union(*lnames.values()) if keys else set()
    bad = proj.get("bad") or {}
    for s in proj["scenes"]:
        want = wants.get(s["i"], {})
        words = set(_words(_scene_text(s, segs)))
        mentioned = (words | {w for who in (want.get("who") or []) for w in _words(who)}) & names_all
        D = s["end"] - s["start"]
        s.pop("st", None)
        s.pop("slow", None)
        # suite d'une action (un but qui dure 20 s) : on continue la même séquence, sans couper au milieu
        if prev and prev.get("ev") and (not mentioned or (lnames.get(prev["key"], set()) & mentioned)):
            nst = prev["st"] + prev["D"]
            pc = cands[prev["key"]]
            if nst < prev["ev"]["t1"] - 1.0 and safe_start(bad, pc["rid"], nst, D, pc.get("rdur") or 0) == nst and not overlaps(pc["rid"], nst, nst + D):
                s["clip"], s["st"] = prev["key"], round(nst, 2)
                s["alts"] = []
                s["fx"], s["tr"] = "video", "cut"
                s["query"] = prev["ev"].get("desc", "")
                used_src = _slow(s, prev["ev"], nst, D)
                mark(pc["rid"], nst, nst + used_src)
                prev = {"key": prev["key"], "st": nst, "D": used_src, "ev": prev["ev"]}
                continue
        goalish = bool(words & GOAL_WORDS)
        scored = []
        for k in keys:
            c = cands[k]
            v = _score(c, want, words, lnames[k], mentioned) + rnd.uniform(0, 0.6)
            v -= 6.0 * used.get(k, 0)
            ev = c.get("ev")
            if ev:
                if goalish and ev["type"] in ("but", "penalty"):
                    v += 4.0
                if lnames[k] & mentioned:
                    v += 3.0 * (1 - min(1.0, max(0.0, c["t"] - ev["t0"]) / 15))  # le début de l'action plutôt que la fin
            if c["rid"] in last_res[-2:] and not (prev and c["rid"] == cands[prev["key"]]["rid"] and 0 < c["t"] - prev["st"] <= 40):
                v -= 1.5
            if c["kind"] != "image" and c["t"] > last_t.get(c["rid"], -1):
                v += 0.8  # on avance dans la vidéo dans l'ordre, comme le récit
            if c["kind"] != "image" and c["rdur"] and c["rdur"] < min(D, 3):
                v -= 2
            scored.append((v, k))
        scored.sort(reverse=True)
        # on prend la meilleure image dont le passage ne déborde pas sur une pub ou un écran vide
        best, st = None, None
        for strict in (True, False):
            for _, k in scored:
                bc = cands[k]
                bev = bc.get("ev") if bc["kind"] != "image" else None
                st0 = bev["t0"] if bev and (lnames[k] & mentioned or goalish) and bc["t"] - bev["t0"] < 25 else bc["t"]
                if bc["kind"] == "image":
                    if strict and (used.get(k) or (hashes.get(k) is not None and any(bin(hashes[k] ^ g).count("1") <= 8 for g in shown_h))):
                        continue
                    best, st = k, st0
                    break
                ok = safe_start(bad, bc["rid"], st0, D, bc.get("rdur") or 0)
                if ok is not None and strict and overlaps(bc["rid"], ok, ok + D):
                    # le début de l'action est déjà passé à l'écran : on prend la suite, jamais la même chose
                    ok = bc["t"] if not overlaps(bc["rid"], bc["t"], bc["t"] + D) else None
                    if ok is not None:
                        ok = safe_start(bad, bc["rid"], ok, D, bc.get("rdur") or 0)
                if ok is not None:
                    best, st = k, ok
                    break
            if best is not None:
                break
        if best is None:
            best = scored[0][1]
            st = cands[best]["t"]
        s["clip"] = best
        bc = cands[best]
        bev = bc.get("ev") if bc["kind"] != "image" else None
        if bc["kind"] != "image":
            s["st"] = round(st, 2)
            last_t[bc["rid"]] = st
        used_src = _slow(s, bev, st, D) if bc["kind"] != "image" else D
        if bc["kind"] != "image":
            mark(bc["rid"], st, st + used_src)
        prev = {"key": best, "st": st, "D": used_src, "ev": bev} if bc["kind"] != "image" else None
        s["alts"] = [k for _, k in scored if k != best][:8]
        used[best] = used.get(best, 0) + 1
        if bc["kind"] == "image" and hashes.get(best) is not None:
            shown_h.append(hashes[best])
        last_res.append(cands[best]["rid"])
        fx = want.get("fx") or "video"
        if cands[best]["kind"] == "image":
            fx = "zoom"
        s["fx"] = fx if fx in ("video", "arret", "zoom") else "video"
        if s["fx"] != "video":
            s.pop("slow", None)
        t0 = float(s.get("start") or 0)
        # les effets restent rares : ce sont tes images qui portent la vidéo
        if s["fx"] == "arret" and t0 - fx_last.get("arret", -99) < 30:
            s["fx"] = "video"
        if s["fx"] == "arret":
            fx_last["arret"] = t0
            s["tr"] = "flash"
        elif niche == "football" or want.get("energie") == "forte":
            strong = want.get("energie") == "forte"
            if strong and t0 - fx_last.get("fort", -99) >= 20:
                s["tr"] = rnd.choice(["slide", "punch"])
                fx_last["fort"] = t0
            else:
                s["tr"] = rnd.choice(["cut", "cut", "fade"])
        else:
            s["tr"] = "fade"
        s["query"] = ", ".join((want.get("mots") or [])[:3])


def name_key(name):
    """Nom de famille normalisé, pour retrouver la photo d'une personne."""
    ws = [w for w in _words(name or "") if w not in STOP and len(w) > 1]
    return ws[-1] if ws else ""


def photo_index(proj):
    """Photos (images nommées) par nom : {nom: {rid, key, focus}}."""
    out = {}
    for k, c in (proj.get("cands") or {}).items():
        if c.get("kind") != "image" or not c.get("label"):
            continue
        for part in re.split(r"[,;/+&]| et ", c["label"]):
            nk = name_key(part)
            if nk and nk not in out:
                out[nk] = {"rid": c["rid"], "key": k, "focus": c.get("focus"), "name": part.strip()[:30]}
    return out


def spotlights(proj):
    """Arrêts sur image « projecteur » : l'image se fige sur le joueur dont parle la voix (rares)."""
    cands, segs, out, last = proj["cands"], proj.get("segments") or [], [], -999.0
    total = float(proj.get("duration") or 0) or (proj["scenes"][-1]["end"] if proj["scenes"] else 0)
    maxn = max(1, min(6, int(total / 110) + 1))
    for s in proj["scenes"]:
        c = cands.get(s.get("clip"))
        D = s["end"] - s["start"]
        if not c or not c.get("focus") or D < 3.2 or s.get("fx") == "arret" or s["start"] - last < 75 or len(out) >= maxn:
            continue
        if c["kind"] != "image" and abs((s.get("st") if s.get("st") is not None else c["t"]) - c["t"]) > 0.8:
            continue  # le point repéré par l'IA correspond à une autre image de la vidéo
        ev = c.get("ev") or {}
        raw = (c.get("label") or "").split(",")[0].strip() or ev.get("who", "")
        names = _label_names(raw.title() if raw.islower() else raw)
        words = set(_words(_scene_text(s, segs)))
        if not raw or not (names & words):
            continue
        sub = "LE BUTEUR" if ev.get("type") in ("but", "penalty") and words & GOAL_WORDS else ""
        out.append({"kind": "projecteur", "t": round(s["start"] + 0.5, 2), "dur": 3.8, "title": raw.upper()[:28], "sub": sub,
                    "focus": c["focus"], "freeze": True})
        last = s["start"]
    return out


def cold_open(proj, secs=7.0):
    """Ouverture choc : les premières secondes montrent le plus beau but de la vidéo (avec ralenti)."""
    cands, scenes = proj["cands"], proj["scenes"]
    text = " ".join(x.get("text", "") for x in proj.get("segments") or [])
    words = _words(text)
    best, bscore = None, -1
    for k, c in cands.items():
        ev = c.get("ev")
        if not ev or c["kind"] == "image" or ev.get("type") not in ("but", "penalty"):
            continue
        names = _label_names((ev.get("who") or "").title())
        sc = sum(words.count(n) for n in names) + (3 if ev.get("tb") is not None else 0) - abs(c["t"] - ev["t0"]) / 30
        if sc > bscore:
            best, bscore = k, sc
    if not best:
        return False
    ev = cands[best]["ev"]
    st = max(ev["t0"], ev["tb"] - 3.2) if ev.get("tb") is not None else ev["t0"]
    for s in scenes:
        if s["start"] >= secs:
            break
        D = s["end"] - s["start"]
        old = s.get("clip")
        s["clip"], s["st"], s["fx"] = best, round(st, 2), "video"
        s["alts"] = [k for k in ([old] if old and old != best else []) + list(s.get("alts") or []) if k != best][:9]
        s["tr"] = "cut" if s["start"] > 0 else s.get("tr", "fade")
        st += _slow(s, ev, st, D)
    return True


def search(proj, query):
    words = set(_words(query)) - STOP
    cands = proj["cands"]
    scored = sorted(((1.5 * len(words & set(_words(" ".join([c.get("d", ""), c.get("txt", ""), c.get("name", ""),
                                                                  " ".join(c.get("tags") or [])])))) + 0.2 * c.get("q", 3), k)
                     for k, c in cands.items()), reverse=True)
    return [k for _, k in scored[:12]]


def public(c):
    return {k: c.get(k) for k in ("key", "src", "rid", "kind", "t", "span", "rdur", "w", "h", "dur", "thumb",
                                  "name", "lid", "d", "tags", "q", "txt", "focus", "label", "logo")} | {"preview": "", "page": "", "author": ""}

