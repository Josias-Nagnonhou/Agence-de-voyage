"""L'Espion : analyse d'une chaîne YouTube et adaptation de ses vidéos en français."""
import glob
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import requests
import yt_dlp

import ai
from common import BASE, fmt_time

# ---------------------------------------------------------------------------
# Tunnel Cloudflare WARP : YouTube bloque souvent les adresses des serveurs,
# on passe par WARP (gratuit) quand il est disponible.
# ---------------------------------------------------------------------------

WARP = {"proxy": "", "status": "off", "ready": threading.Event()}
YT_SEM = threading.Semaphore(4 if os.environ.get("LUMINA_LOCAL") == "1" else 3)


def start_warp():
    try:
        if not (shutil.which("wgcf") and shutil.which("wireproxy")):
            WARP["status"] = "absent"
            return
        d = os.path.join(tempfile.gettempdir(), "warp")
        os.makedirs(d, exist_ok=True)
        for attempt in range(3):
            if not os.path.exists(os.path.join(d, "wgcf-account.toml")):
                subprocess.run(["wgcf", "register", "--accept-tos"], cwd=d, capture_output=True, timeout=90)
            subprocess.run(["wgcf", "generate"], cwd=d, capture_output=True, text=True, timeout=90)
            if os.path.exists(os.path.join(d, "wgcf-profile.conf")):
                break
            for f in glob.glob(os.path.join(d, "wgcf-*")):
                os.remove(f)
            time.sleep(10)
        else:
            WARP["status"] = "erreur"
            return
        conf = os.path.join(d, "wireproxy.conf")
        with open(conf, "w") as f:
            f.write(f"WGConfig = {os.path.join(d, 'wgcf-profile.conf')}\n\n[Socks5]\nBindAddress = 127.0.0.1:40000\n")
        subprocess.Popen(["wireproxy", "-c", conf], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(10):
            time.sleep(3)
            try:
                t = requests.get("https://www.cloudflare.com/cdn-cgi/trace", timeout=15,
                                 proxies={"https": "socks5h://127.0.0.1:40000"}).text
                if "warp=on" in t or "warp=plus" in t:
                    WARP.update(proxy="socks5://127.0.0.1:40000", status="on")
                    print("WARP : tunnel actif ✓", flush=True)
                    return
            except Exception:
                pass
        WARP["status"] = "erreur"
    except Exception as e:  # noqa
        WARP["status"] = "erreur"
        print("WARP impossible :", e, flush=True)
    finally:
        WARP["ready"].set()


# gardée sur le disque permanent quand il existe : la connexion YouTube survit aux redémarrages du serveur
_SD = os.environ.get("LUMINA_SYNC_DIR") or ""
COOKIES = os.path.join(_SD or BASE, "yt_cookies.txt")


def save_cookies(text):
    """Garde uniquement les cookies YouTube / Google du fichier cookies.txt collé par l'utilisateur (sa propre connexion)."""
    keep = ["# Netscape HTTP Cookie File"]
    for ln in str(text or "").splitlines():
        parts = ln.split("\t")
        if len(parts) == 7 and re.search(r"(^|\.)(youtube\.com|google\.com)$", parts[0].lstrip("#HttpOnly_").lstrip(".") or "") or (
                len(parts) == 7 and re.search(r"youtube\.com|google\.com", parts[0])):
            keep.append(ln.strip("\r"))
    if len(keep) < 3:
        raise ValueError("Ce texte ne contient pas de cookies YouTube. Exporte-les depuis youtube.com (format Netscape / cookies.txt).")
    os.makedirs(os.path.dirname(COOKIES), exist_ok=True)
    with open(COOKIES, "w") as f:
        f.write("\n".join(keep) + "\n")
    os.chmod(COOKIES, 0o600)
    return len(keep) - 1


def _opts(**extra):
    o = {"quiet": True, "no_warnings": True, "skip_download": True, "ignoreerrors": True,
         "socket_timeout": 30, "extractor_retries": 2}
    if os.path.exists(COOKIES):  # ta propre connexion YouTube : répond à « prouve que tu n'es pas un robot »
        o["cookiefile"] = COOKIES
    WARP["ready"].wait(60)
    if WARP["proxy"]:
        o["proxy"] = WARP["proxy"]
    o.update(extra)
    return o


def _proxies():
    return {"https": "socks5h://127.0.0.1:40000", "http": "socks5h://127.0.0.1:40000"} if WARP["proxy"] else None


# ---------------------------------------------------------------------------
# Lecture de la chaîne
# ---------------------------------------------------------------------------

def channel_url(url):
    url = (url or "").strip()
    if not url:
        raise ValueError("Colle le lien de la chaîne.")
    if url.startswith("@"):
        url = "https://www.youtube.com/" + url
    if not url.startswith("http"):
        url = "https://www.youtube.com/@" + url.lstrip("@")
    if re.search(r"youtube\.com/(watch|shorts/|live/)|youtu\.be/", url):
        return url, True
    url = re.sub(r"/(videos|shorts|streams|featured|playlists|community|about)/?$", "", url.split("?")[0].rstrip("/"))
    return url + "/videos", False


def fetch_channel(url, limit=250):
    url, is_video = channel_url(url)
    with YT_SEM, yt_dlp.YoutubeDL(_opts(extract_flat="in_playlist", playlistend=limit)) as y:
        info = y.extract_info(url, download=False)
    if not info:
        raise RuntimeError("YouTube n'a pas répondu. Vérifie le lien ou réessaie dans une minute.")
    if is_video:
        # lien d'une vidéo : on remonte à sa chaîne
        ch = info.get("channel_url") or info.get("uploader_url")
        if not ch:
            raise RuntimeError("Impossible de trouver la chaîne de cette vidéo.")
        return fetch_channel(ch, limit)
    vids = []
    for e in info.get("entries") or []:
        if not e or not e.get("id"):
            continue
        vids.append({"id": e["id"], "title": e.get("title") or "", "views": int(e.get("view_count") or 0),
                     "duration": int(e.get("duration") or 0), "pos": len(vids),
                     "thumb": f"https://i.ytimg.com/vi/{e['id']}/hqdefault.jpg"})
    if not vids:
        raise RuntimeError("Aucune vidéo trouvée sur cette chaîne (ou YouTube bloque temporairement).")
    return {
        "name": info.get("channel") or info.get("uploader") or info.get("title") or "",
        "url": url.rsplit("/videos", 1)[0],
        "subs": int(info.get("channel_follower_count") or 0),
        "avatar": next((t.get("url") for t in reversed(info.get("thumbnails") or [])
                        if "avatar" in (t.get("id") or "")), "") or "",
        "description": (info.get("description") or "")[:1500],
        "videos": vids,
    }


def recent_dates(vids, n=6):
    """Dates de publication des dernières vidéos (pour connaître le rythme)."""
    def one(v):
        try:
            with YT_SEM, yt_dlp.YoutubeDL(_opts()) as y:
                i = y.extract_info("https://www.youtube.com/watch?v=" + v["id"], download=False)
            return i.get("upload_date") if i else None
        except Exception:
            return None
    with ThreadPoolExecutor(3) as ex:
        dates = list(ex.map(one, vids[:n]))
    return [d for d in dates if d]


def stats(vids):
    views = [v["views"] for v in vids if v["views"]]
    durs = [v["duration"] for v in vids if v["duration"]]
    buckets = [("Moins de 10 min", 0, 600), ("10–20 min", 600, 1200), ("20–40 min", 1200, 2400),
               ("40–60 min", 2400, 3600), ("Plus d'1 h", 3600, 10 ** 9)]
    by = []
    for label, a, b in buckets:
        vs = [v["views"] for v in vids if a <= v["duration"] < b and v["duration"]]
        if vs:
            by.append({"label": label, "count": len(vs), "median": int(statistics.median(vs)),
                       "avg": int(sum(vs) / len(vs))})
    return {
        "count": len(vids), "total_views": sum(views),
        "median_views": int(statistics.median(views)) if views else 0,
        "avg_views": int(sum(views) / len(views)) if views else 0,
        "median_duration": int(statistics.median(durs)) if durs else 0,
        "by_duration": by,
    }


NICHE_TXT = {
    "christianisme": {"chaines": "chrétiennes « faceless » (prières, psaumes, méditations bibliques avec voix off et images d'ambiance)",
                      "kind": "chrétienne", "end": "termine avec une conclusion forte et un amen", "comment": "Amen"},
    "islam": {"chaines": "islamiques « faceless » (rappels, invocations, récits, sagesse, Coran, avec voix off et images d'ambiance)",
              "kind": "islamique", "end": "termine par une invocation finale et une conclusion forte", "comment": "Amine"},
}


def ntxt(niche):
    return NICHE_TXT.get(niche) or NICHE_TXT["christianisme"]


ANALYSE_PROMPT = """Tu es un stratège YouTube expert des chaînes {chaines}. Mon client veut lancer l'équivalent de cette chaîne pour le public
FRANCOPHONE (Afrique francophone en priorité, plus la diaspora et l'Europe).

Chaîne analysée : {name} — {subs} abonnés — {count} vidéos lues.
Statistiques réelles : vues médianes {median} ; durée médiane {mdur} ; vues par durée : {by_duration}
Rythme de publication (dates des dernières vidéos) : {dates}

Les 40 vidéos les plus vues (vues | durée | titre) :
{top}

Les 15 dernières vidéos (vues | durée | titre) :
{recent}

Analyse en profondeur et réponds UNIQUEMENT en JSON, en français, avec cette structure :
{{
 "resume": "3-4 phrases : ce que fait la chaîne et pourquoi elle marche",
 "concept": "la recette de la chaîne en une phrase",
 "public": "qui regarde et à quel moment (ex. le matin avant de partir travailler)",
 "langue_et_ton": "langue d'origine, ton de la voix, rythme, style d'écriture",
 "themes_gagnants": [{{"theme": "...", "pourquoi": "...", "exemples": ["titre original", "..."]}}],
 "formules_titres": [{{"formule": "structure du titre", "exemple": "titre original", "version_fr": "adaptation française qui accroche"}}],
 "duree_ideale": "...",
 "frequence": "...",
 "accroches": ["phrases/promesses d'ouverture qui reviennent, adaptées en français"],
 "points_forts": ["..."],
 "faiblesses": ["ce qu'on peut faire mieux qu'eux"],
 "opportunites_fr": ["angles spécifiques au public francophone africain"],
 "idees_videos": [{{"titre_fr": "...", "angle": "...", "duree": "...", "inspire_de": "titre original"}}],
 "plan_lancement": ["étape 1", "étape 2", "..."]
}}
Donne 5 à 8 thèmes gagnants, 6 formules de titres, 15 idées de vidéos et un plan de lancement de 6 à 8 étapes concrètes.
Les idées doivent être adaptées, jamais des copies : on reprend ce qui marche, avec nos propres mots."""


THUMB_PROMPT = """Voici les miniatures des vidéos les plus vues d'une chaîne YouTube.
Analyse leur style commun et réponds UNIQUEMENT en JSON, en français :
{"style": "description du style commun (couleurs, lumière, composition, cadrage)",
 "personnages": "qui apparaît et comment (expressions, gros plans...)",
 "texte": "y a-t-il du texte, combien de mots, quelle taille, quelles couleurs",
 "emotion": "l'émotion recherchée",
 "elements_cles": ["élément qui revient", "..."],
 "prompts": ["3 prompts EN ANGLAIS pour générer une miniature dans cet esprit avec une IA d'image. Règles obligatoires
 pour chaque prompt : AUCUN texte ni écriture sur l'image, personnages noirs africains, gros plan, rendu professionnel,
 intense et cinématographique, éclairage spectaculaire, format 16:9"]}"""


def analyse(job, url, keys, niche="christianisme"):
    job.step(0.05, "Lecture de la chaîne sur YouTube…")
    ch = fetch_channel(url)
    vids = ch["videos"]
    job.step(0.3, f"{len(vids)} vidéos trouvées. Rythme de publication…")
    dates = recent_dates(sorted(vids, key=lambda v: v["pos"]))
    st = stats(vids)
    st["dates"] = dates
    if len(dates) >= 2:
        from datetime import datetime
        ds = sorted(datetime.strptime(d, "%Y%m%d") for d in dates)
        gaps = [(b - a).days for a, b in zip(ds, ds[1:])]
        avg = sum(gaps) / len(gaps)
        st["frequence"] = ("environ 1 vidéo par jour" if avg <= 1.3 else
                           f"environ 1 vidéo tous les {avg:.0f} jours")
        st["last_upload"] = ds[-1].strftime("%d/%m/%Y")
    top = sorted(vids, key=lambda v: -v["views"])
    result = {"channel": {k: ch[k] for k in ("name", "url", "subs", "avatar")}, "stats": st,
              "top": top[:60], "recent": sorted(vids, key=lambda v: v["pos"])[:30]}
    if not keys.groq:
        result["ai_missing"] = True
        return result
    job.step(0.45, "L'IA analyse la stratégie de la chaîne…")

    def line(v):
        return f"{v['views']:,} | {fmt_time(v['duration'])} | {v['title']}".replace(",", " ")
    prompt = ANALYSE_PROMPT.format(
        chaines=ntxt(niche)["chaines"], name=ch["name"], subs=f"{ch['subs']:,}".replace(",", " ") if ch["subs"] else "nombre inconnu d'",
        count=len(vids), median=st["median_views"], mdur=fmt_time(st["median_duration"]),
        by_duration=json.dumps(st["by_duration"], ensure_ascii=False), dates=", ".join(dates) or "inconnues",
        top="\n".join(line(v) for v in top[:40]),
        recent="\n".join(line(v) for v in sorted(vids, key=lambda v: v["pos"])[:15]))
    try:
        result["ai"] = ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True,
                               max_tokens=7000, temperature=0.6, job=job)
    except Exception as e:  # noqa
        result["ai_error"] = str(e)
    job.step(0.8, "Analyse des miniatures…")
    try:
        result["thumbs"] = ai.vision(keys.groq, [v["thumb"] for v in top[:4]], THUMB_PROMPT)
    except Exception as e:  # noqa
        result["thumbs_error"] = str(e)[:200]
    return result


# ---------------------------------------------------------------------------
# Script d'une vidéo
# ---------------------------------------------------------------------------

def video_id(url):
    m = re.search(r"(?:v=|youtu\.be/|shorts/|live/|embed/)([\w-]{11})", url or "")
    if m:
        return m.group(1)
    if re.fullmatch(r"[\w-]{11}", (url or "").strip()):
        return url.strip()
    raise ValueError("Lien de vidéo YouTube invalide.")


def _json3_text(data):
    out = []
    for ev in data.get("events") or []:
        segs = ev.get("segs")
        if not segs:
            continue
        t = "".join(s.get("utf8", "") for s in segs).replace("\n", " ").strip()
        if t:
            out.append(t)
    text = " ".join(out)
    return re.sub(r"\s+", " ", re.sub(r"\[(?:Music|Música|Musique|Applause|Aplausos)\]", " ", text, flags=re.I)).strip()


SUPA = "https://api.supadata.ai/v1"


class SupaError(RuntimeError):
    pass


def _supa(key, path, params=None, timeout=90):
    r = requests.get(SUPA + path, params=params, headers={"x-api-key": key}, timeout=timeout)
    try:
        d = r.json()
    except ValueError:
        d = {}
    if r.status_code in (401, 403):
        raise SupaError("Clé Supadata refusée : vérifie-la dans Réglages.")
    if r.status_code == 429 or (isinstance(d, dict) and d.get("error") == "limit-exceeded"):
        raise SupaError("Tes crédits Supadata du mois sont épuisés (supadata.ai → ton compte).")
    if r.status_code >= 400:
        raise SupaError((d.get("message") if isinstance(d, dict) else "") or f"Supadata a répondu {r.status_code}")
    return r.status_code, d


def supa_check(key):
    _, d = _supa(key, "/me", timeout=20)
    return {"ok": True, "msg": f"marche ✓ ({int(d.get('maxCredits', 0) - d.get('usedCredits', 0))} crédits restants ce mois)"}


def supa_transcript(job, key, vid):
    """Texte d'une vidéo YouTube via Supadata (service qui s'occupe lui-même de l'accès à YouTube)."""
    url = "https://www.youtube.com/watch?v=" + vid
    meta = {"id": vid, "title": "", "duration": 0, "views": 0, "channel": "", "description": "", "tags": [], "lang": ""}
    try:
        _, v = _supa(key, "/youtube/video", {"id": vid}, timeout=30)
        meta.update(title=v.get("title") or "", duration=int(v.get("duration") or 0), views=int(v.get("viewCount") or 0),
                    channel=(v.get("channel") or {}).get("name") or "", description=(v.get("description") or "")[:3000],
                    tags=(v.get("tags") or [])[:30])
    except SupaError as e:
        if "Clé" in str(e) or "crédits" in str(e):
            raise
    except Exception:  # noqa
        pass
    d = None
    for mode in ("native", "auto"):  # d'abord les sous-titres existants (1 crédit), sinon l'IA de Supadata
        job.step(0.2, "Récupération du texte de la vidéo (Supadata)…" if mode == "native"
                 else "Pas de sous-titres : Supadata fait écouter la vidéo par son IA…")
        try:
            code, d = _supa(key, "/transcript", {"url": url, "mode": mode})
        except SupaError as e:
            if "Clé" in str(e) or "crédits" in str(e) or mode == "auto":
                raise
            continue
        if code == 202 and d.get("jobId"):
            for _ in range(240):  # jusqu'à 20 minutes
                time.sleep(5)
                job.step(None, "Supadata transcrit la vidéo…")
                _, d = _supa(key, f"/transcript/{d['jobId']}")
                if d.get("status") == "failed":
                    raise SupaError(((d.get("error") or {}).get("message")) or "Supadata n'a pas pu transcrire cette vidéo.")
                if d.get("status") == "completed":
                    break
            else:
                raise SupaError("Supadata met trop de temps, réessaie plus tard.")
        if d and d.get("content"):
            break
    chunks = (d or {}).get("content") or []
    if isinstance(chunks, str):
        text = chunks
    else:
        text = " ".join(c.get("text", "") for c in chunks)
        if not meta["duration"] and chunks:
            meta["duration"] = int((chunks[-1].get("offset", 0) + chunks[-1].get("duration", 0)) / 1000)
    text = re.sub(r"\[[^\]]{1,30}\]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) < 100:
        raise SupaError("Cette vidéo n'a pas de texte récupérable.")
    meta["lang"] = (d or {}).get("lang") or ""
    meta["source"] = "Supadata"
    return meta, text


def transcript(job, vid, keys, workdir):
    if getattr(keys, "supadata", ""):
        return supa_transcript(job, keys.supadata, vid)
    return _transcript_ytdlp(job, vid, keys, workdir)


def _transcript_ytdlp(job, vid, keys, workdir):
    url = "https://www.youtube.com/watch?v=" + vid
    job.step(0.05, "Lecture de la vidéo…")
    with YT_SEM, yt_dlp.YoutubeDL(_opts()) as y:
        info = y.extract_info(url, download=False)
    if not info:
        raise RuntimeError("YouTube bloque le serveur de Lumina. Connecte ton compte YouTube dans Réglages → « Connexion YouTube » "
                           "(ou ajoute une clé Supadata), puis relance.")
    meta = {"id": vid, "title": info.get("title") or "", "duration": int(info.get("duration") or 0),
            "views": int(info.get("view_count") or 0), "channel": info.get("channel") or "",
            "description": (info.get("description") or "")[:3000], "tags": (info.get("tags") or [])[:30],
            "lang": info.get("language") or ""}
    subs, auto = info.get("subtitles") or {}, info.get("automatic_captions") or {}
    lang = meta["lang"]
    order = []
    for pool in (subs, auto):
        keys_ = list(pool.keys())
        pref = [k for k in keys_ if lang and (k == lang or k.startswith(lang + "-"))]
        pref += [k for k in keys_ if k.endswith("-orig")]
        pref += [k for k in keys_ if k.split("-")[0] in ("es", "en", "pt", "fr", "it", "de")]
        order += [(pool, k) for k in pref]
    for pool, k in order:
        fmt = next((f for f in pool[k] if f.get("ext") == "json3"), None)
        if not fmt:
            continue
        try:
            job.step(0.2, f"Récupération des sous-titres ({k})…")
            r = requests.get(fmt["url"], timeout=60, proxies=_proxies())
            text = _json3_text(r.json())
            if len(text) > 200:
                meta["source"] = f"sous-titres {k}"
                return meta, text
        except Exception:
            continue
    # Pas de sous-titres : on écoute l'audio avec l'IA
    if not keys.groq:
        raise RuntimeError("Cette vidéo n'a pas de sous-titres. Ajoute ta clé Groq dans Réglages pour que l'IA l'écoute.")
    job.step(0.25, "Pas de sous-titres : téléchargement de l'audio…")
    os.makedirs(workdir, exist_ok=True)
    tmpl = os.path.join(workdir, "yt.%(ext)s")
    with YT_SEM, yt_dlp.YoutubeDL(_opts(skip_download=False, format="bestaudio/best", outtmpl=tmpl)) as y:
        y.download([url])
    files = glob.glob(os.path.join(workdir, "yt.*"))
    if not files:
        raise RuntimeError("Téléchargement de l'audio impossible (YouTube bloque). Réessaie plus tard.")
    from builder import transcribe_long
    text, _ = transcribe_long(keys.groq, files[0], workdir, job, base_progress=0.3, span=0.3)
    for f in files:
        os.remove(f)
    meta["source"] = "écoute IA"
    return meta, text


ADAPT_BASE = """Tu es un scénariste francophone expert des vidéos {chaines} pour YouTube. Tu écris pour une voix off calme et
habitée, destinée au public francophone (Afrique francophone en priorité, diaspora, Europe).
Règles :
- Tu RÉÉCRIS, tu ne traduis pas mot à mot : garde la structure, l'arc émotionnel, les promesses et les moments forts,
  mais avec des phrases entièrement nouvelles, naturelles en français.
{sources}
- Adapte les références culturelles au public francophone africain quand c'est utile (famille, travail, santé,
  finances, voyages, épreuves, foyer, enfants…), sans clichés.
- Texte uniquement parlé : pas de titres, pas de didascalies, pas de crochets, pas d'emoji, pas de « [Musique] ».
- Des paragraphes courts, des phrases qui se disent bien à voix haute, ponctuation soignée pour la voix off.
- Tutoiement ou vouvoiement : {tutoiement}.
- Niveau de liberté : {liberte}."""

SOURCES = {
    "christianisme": "- Les versets bibliques sont cités dans la version Louis Segond 1910, avec la référence dite à l'oral (ex. « Psaume 91, verset 1 »).",
    "islam": ("- Les versets du Coran sont donnés en traduction du sens, avec la référence dite à l'oral (ex. « sourate Al-Baqara, verset 286 »).\n"
              "- Les hadiths ne sont cités que s'ils sont connus et authentiques, avec leur source (Bukhari, Muslim…). N'invente JAMAIS de hadith ni de référence ;\n"
              "  en cas de doute, reformule l'idée sans citation.\n"
              "- Formules respectueuses : « le Prophète, paix et salut sur lui », « Allah, exalté soit-Il ». Ton juste, sans fanatisme ni polémique."),
}
ADAPT_SYSTEM = ADAPT_BASE

LIBERTE = {
    "proche": "reste proche du déroulé de l'original (mêmes étapes, même ordre), mais avec tes propres mots",
    "libre": "inspire-toi librement : garde l'idée et l'émotion, mais réorganise, enrichis et apporte des passages nouveaux",
}


def _split_words(text, size):
    words = text.split()
    parts, cur = [], []
    for w in words:
        cur.append(w)
        if len(cur) >= size and re.search(r"[.!?…]$", w):
            parts.append(" ".join(cur))
            cur = []
        elif len(cur) >= size * 1.3:
            parts.append(" ".join(cur))
            cur = []
    if cur:
        parts.append(" ".join(cur))
    return parts


WPM = 150  # vitesse moyenne d'une voix off IA en français (mots par minute) ; remplacée par la vitesse mesurée de ta voix
OUT_MAX = 1100  # mots maximum écrits par l'IA en une fois (au-delà, elle s'essouffle)


def _fit_length(job, keys, system, parts, target, tol=0.04, rounds=5, cal=None):
    """Ajuste le script jusqu'à la longueur voulue (± 4 %) : développe ou resserre les passages, plusieurs fois s'il le faut."""
    cal = cal if cal is not None else [1.0]  # rapport « mots écrits / mots demandés » observé chez l'IA
    for r in range(rounds):
        words = sum(len(p.split()) for p in parts)
        gap = target - words
        if abs(gap) <= target * tol:
            break
        grow = gap > 0
        job.step(0.88, f"Ajustement de la durée ({words} mots sur {target} visés)…")
        # on retravaille les passages un par un, en répartissant l'écart selon leur taille
        order = sorted(range(len(parts)), key=lambda i: len(parts[i].split()), reverse=not grow)
        for i in order:
            words = sum(len(p.split()) for p in parts)
            gap = target - words
            if abs(gap) <= target * tol / 2:
                break
            cur = len(parts[i].split())
            share = gap * cur / max(1, words)
            want = max(40, round(cur + share * 1.15))
            ask = max(40, round(want / max(0.45, min(1.6, cal[0]))))
            if grow:
                how = (f"DÉVELOPPE ce passage pour qu'il fasse ≈ {ask} mots (il en fait {cur}) : ajoute des images concrètes, "
                       "un court exemple de vie, une explication ou un moment d'émotion, dans le même ton. Garde toutes les idées "
                       "et la même fin de passage. Jamais de répétition ni de remplissage.")
            else:
                how = (f"RESSERRE ce passage pour qu'il fasse ≈ {ask} mots (il en fait {cur}) : garde les idées fortes et "
                       "l'émotion, enlève les répétitions.")
            try:
                import claude
                res = claude.smart_chat(keys, [{"role": "system", "content": system}, {"role": "user", "content": (
                    f"{how} Réponds uniquement avec le nouveau passage complet.\n\nPassage :\n{parts[i]}")}],
                    max_tokens=min(8000, int(ask * 2.4) + 600), temperature=0.7, job=job, writer=True).strip()
            except Exception:  # noqa
                continue
            n = len(res.split())
            cal[0] = 0.5 * cal[0] + 0.5 * (n / ask)
            # on garde la nouvelle version seulement si elle rapproche vraiment de la cible
            if (grow and n > cur) or (not grow and 0.4 * cur < n < cur):
                parts[i] = res
    return parts


def adapt(job, source, keys, liberte="proche", tutoiement="tutoiement (tu)", consigne="", workdir=None,
          niche="christianisme", minutes=0, media=None, wpm=0):
    """source : lien YouTube ou texte collé. minutes : durée voulue (0 = même durée que l'original)."""
    if not keys.groq:
        raise RuntimeError("Ajoute ta clé Groq dans Réglages pour adapter un script.")
    source = (source or "").strip()
    meta = {}
    if media:  # fichier audio/vidéo importé : l'IA l'écoute
        from builder import transcribe_long
        job.step(0.05, "Écoute du fichier par l'IA…")
        wav = os.path.join(workdir, "source.m4a")
        r = subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", media, "-vn", "-ac", "1", "-ar", "16000",
                            "-c:a", "aac", "-b:a", "48k", wav], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("Ce fichier ne contient pas de son lisible.")
        try:
            dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", wav],
                                       capture_output=True, text=True).stdout.strip() or 0)
        except ValueError:
            dur = 0
        text, _ = transcribe_long(keys.groq, wav, workdir, job, base_progress=0.1, span=0.45)
        meta = {"title": os.path.basename(media).rsplit(".", 1)[0].removeprefix("in_").replace("_", " ")[:120], "duration": int(dur), "source": "fichier importé"}
    elif re.search(r"youtu", source) or re.fullmatch(r"[\w-]{11}", source):
        meta, text = transcript(job, video_id(source), keys, workdir or os.path.join(BASE, "tmp_adapt"))
    else:
        text = source
        meta = {"title": "", "source": "texte collé"}
    if len(text) < 100:
        raise RuntimeError("Le texte d'origine est trop court.")
    nt = ntxt(niche)
    system = ADAPT_BASE.format(chaines=nt["chaines"], sources=SOURCES.get(niche, SOURCES["christianisme"]),
                               tutoiement=tutoiement, liberte=LIBERTE.get(liberte, LIBERTE["proche"]))
    if consigne.strip():
        system += "\n- Consigne particulière : " + consigne.strip()[:600]
    src_words = len(text.split())
    try:
        minutes = float(minutes or 0)
    except (TypeError, ValueError):
        minutes = 0
    try:
        rate = float(wpm or 0)
    except (TypeError, ValueError):
        rate = 0
    rate = rate if 100 <= rate <= 220 else WPM
    target = int(max(1, min(120, minutes)) * rate) if minutes > 0 else src_words
    ratio = target / max(1, src_words)
    # découpe : assez de morceaux pour que chaque réponse reste ≤ OUT_MAX mots et chaque extrait ≤ 1300 mots
    n = max(1, math.ceil(src_words / 1300), math.ceil(target / OUT_MAX))
    parts = _split_words(text, max(60, math.ceil(src_words / n)))
    if ratio < 0.8:
        how = ("RÉSUME en gardant l'essentiel : les idées clés, les moments les plus forts et l'émotion. "
               "Coupe les répétitions et les détails secondaires, mais reste fluide et complet.")
    elif ratio > 1.25:
        how = ("DÉVELOPPE dans le même esprit : approfondis chaque idée, ajoute des exemples concrets, de courtes histoires, "
               "des explications et des moments d'émotion. Jamais de remplissage ni de répétition.")
    else:
        how = "Garde à peu près la même longueur que l'original."
    out, written, cal = [], 0, [1.0]
    for i, p in enumerate(parts):
        job.step(0.6 + 0.3 * i / len(parts), f"Réécriture en français ({i + 1}/{len(parts)})…")
        ctx = ("\n\nFin de ce que tu as déjà écrit (pour enchaîner naturellement, ne la répète pas) :\n«"
               + out[-1][-700:] + "»") if out else ""
        pos = "C'est le DÉBUT de la vidéo : soigne l'accroche des premières secondes." if i == 0 else (
            f"C'est la FIN de la vidéo : {nt['end']}." if i == len(parts) - 1
            else "C'est un passage du MILIEU de la vidéo : pas d'introduction ni de conclusion.")
        # objectif de ce morceau : ce qu'il reste à écrire, réparti sur les morceaux restants
        want = max(40, round((target - written) / (len(parts) - i)))
        want = max(40, round(want / max(0.45, min(1.6, cal[0]))))  # l'IA écrit souvent trop court : on compense
        msg = (f"Partie {i + 1}/{len(parts)} du texte original. {pos} {how} Ta version de cette partie doit faire "
               f"≈ {want} mots (l'extrait original en fait {len(p.split())}) : respecte ce nombre de mots, c'est important "
               f"pour la durée de la vidéo. Réponds uniquement avec le texte.{ctx}\n\nTexte original :\n{p}")
        res = ai.chat(keys.groq, [{"role": "system", "content": system}, {"role": "user", "content": msg}],
                      max_tokens=min(8000, int(want * 2.4) + 600), temperature=0.75, job=job)
        out.append(res)
        written += len(res.split())
        cal[0] = 0.5 * cal[0] + 0.5 * (len(res.split()) / want)
    out = [re.sub(r"^\s*(Voici|Partie \d).*?:\s*\n", "", o).strip() for o in out]
    if minutes > 0:
        out = _fit_length(job, keys, system, out, target, cal=cal)
    script = "\n\n".join(out)
    job.step(0.93, "Titres, description et tags…")
    seo = {}
    try:
        seo = ai.chat(keys.groq, [{"role": "user", "content": (
            f"Pour cette vidéo YouTube {nt['kind']} francophone (voix off + images d'ambiance), propose en JSON : "
            '{"titres": [5 titres qui donnent envie de cliquer, honnêtes, 50-70 caractères], '
            '"description": "description YouTube de 120-180 mots avec un appel à s\'abonner et à écrire ' + nt["comment"] + ' en commentaire", '
            '"tags": [15 tags], "miniature": "idée de miniature (sans texte sur l\'image, personnage noir africain, gros plan)"}'
            f"\nTitre original : {meta.get('title', '')}\nDébut du script :\n{script[:2500]}")}],
            json_mode=True, max_tokens=2000, job=job)
    except Exception as e:  # noqa
        seo = {"error": str(e)[:200]}
    words = len(script.split())
    return {"meta": meta, "original": text[:60000], "script": script, "seo": seo, "wpm": round(rate),
            "words": words, "est_minutes": round(words / rate, 1), "target_minutes": round(target / rate, 1),
            "src_minutes": round((meta.get("duration") or 0) / 60, 1) or round(src_words / rate, 1)}
