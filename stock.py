"""Recherche de vidéos libres de droits (Pexels, Pixabay)."""
import re
import threading
import time

import requests

from presets import blacklist

_CACHE = {}
_LOCK = threading.Lock()
UA = {"User-Agent": "Lumina/1.0"}


class StockError(Exception):
    pass


def _bad(text, niche=None):
    t = (text or "").lower()
    return any(w in t for w in blacklist(niche))


def _pexels(query, key, per_page=40, page=1):
    r = requests.get("https://api.pexels.com/videos/search",
                     params={"query": query, "per_page": per_page, "page": page,
                             "orientation": "landscape", "size": "medium"},
                     headers={"Authorization": key, **UA}, timeout=25)
    if r.status_code in (401, 403):
        raise StockError("Clé Pexels refusée : vérifie-la dans Réglages.")
    if r.status_code == 429:
        raise StockError("Limite Pexels atteinte (200 recherches/heure). Réessaie un peu plus tard.")
    r.raise_for_status()
    out = []
    for v in r.json().get("videos") or []:
        files = [{"w": f.get("width") or 0, "h": f.get("height") or 0, "link": f.get("link")}
                 for f in v.get("video_files") or []
                 if f.get("link") and (f.get("file_type") or "").endswith("mp4") and f.get("width")]
        slug = (v.get("url") or "").rstrip("/").rsplit("/", 1)[-1]
        out.append({
            "key": f"px{v['id']}", "src": "pexels", "id": v["id"],
            "dur": float(v.get("duration") or 0), "w": v.get("width") or 0, "h": v.get("height") or 0,
            "thumb": v.get("image") or "", "page": v.get("url") or "",
            "author": (v.get("user") or {}).get("name", ""),
            "text": re.sub(r"[-\d]+", " ", slug), "files": files,
        })
    return out


def _pixabay(query, key, per_page=50, page=1):
    r = requests.get("https://pixabay.com/api/videos/",
                     params={"key": key, "q": query[:100], "per_page": per_page, "page": page,
                             "safesearch": "true", "video_type": "film"},
                     headers=UA, timeout=25)
    if r.status_code in (400, 401, 403) and "key" in r.text.lower():
        raise StockError("Clé Pixabay refusée : vérifie-la dans Réglages.")
    if r.status_code == 429:
        raise StockError("Limite Pixabay atteinte, réessaie dans une minute.")
    r.raise_for_status()
    out = []
    for v in r.json().get("hits") or []:
        vids = v.get("videos") or {}
        files = []
        thumb = ""
        for size in ("large", "medium", "small"):
            f = vids.get(size) or {}
            if f.get("url") and f.get("width"):
                files.append({"w": f["width"], "h": f.get("height") or 0, "link": f["url"]})
                thumb = thumb or f.get("thumbnail") or ""
        if not files:
            continue
        big = max(files, key=lambda f: f["w"])
        out.append({
            "key": f"pb{v['id']}", "src": "pixabay", "id": v["id"],
            "dur": float(v.get("duration") or 0), "w": big["w"], "h": big["h"],
            "thumb": thumb or f"https://i.vimeocdn.com/video/{v.get('picture_id')}_640x360.jpg",
            "page": v.get("pageURL") or "", "author": v.get("user") or "",
            "text": v.get("tags") or "", "files": files,
        })
    return out


_NICE = re.compile(r"aerial|drone|bird.?s.?eye|cinematic|4k|golden hour|sunrise|sunset|landscape|mountain|ocean|sea|"
                   r"waterfall|forest|clouds|sky|lake|river|valley|timelapse|time.lapse|light rays|sun rays|nature|scenic|majestic", re.I)
_UGLY = re.compile(r"selfie|vlog|talking|interview|office|computer|screen|phone|text|logo|cartoon|animation|"
                   r"green ?screen|blurry|shaky|webcam|meeting|presentation", re.I)


def _beauty(c, niche=None):
    """Note de « beauté » d'un plan : sert à mettre les plus beaux en premier."""
    w, d, t = c.get("w") or 0, c.get("dur") or 0, c.get("text") or ""
    s = 3 if w >= 3840 else 2 if w >= 2560 else 1 if w >= 1920 else 0
    s += 1 if 8 <= d <= 45 else 0
    nice = len(set(m.group(0).lower() for m in _NICE.finditer(t)))
    s += min(3, nice) * (1.5 if niche in ("christianisme", "islam", "astro") else 0.7)
    s -= 2 * len(_UGLY.findall(t))
    return s


def search(query, keys, sources=("pexels", "pixabay"), min_w=1280, niche=None):
    """Renvoie une liste de vidéos paysage HD pour une recherche (avec cache)."""
    query = (query or "").strip()
    if not query:
        return []
    ck = (query.lower(), tuple(sorted(sources)), niche)
    with _LOCK:
        if ck in _CACHE and time.time() - _CACHE[ck][0] < 6 * 3600:
            return list(_CACHE[ck][1])
    res, errors = [], []
    if "pexels" in sources and keys.pexels:
        try:
            res += _pexels(query, keys.pexels)
        except StockError as e:
            errors.append(str(e))
        except Exception as e:  # noqa
            errors.append(f"Pexels : {str(e)[:120]}")
    if "pixabay" in sources and keys.pixabay:
        try:
            res += _pixabay(query, keys.pixabay)
        except StockError as e:
            errors.append(str(e))
        except Exception as e:  # noqa
            errors.append(f"Pixabay : {str(e)[:120]}")
    if not res and errors:
        raise StockError(" / ".join(errors))
    good = [c for c in res if c["w"] >= min_w and c["w"] >= c["h"] * 1.3 and c["dur"] >= 4
            and not _bad(c["text"], niche)]
    # les plus beaux plans d'abord : grande définition, vues aériennes, nature, lumière, plans lents et propres
    good.sort(key=lambda c: -_beauty(c, niche))
    # alterne Pexels / Pixabay pour varier
    px = [c for c in good if c["src"] == "pexels"]
    pb = [c for c in good if c["src"] == "pixabay"]
    mixed = []
    for i in range(max(len(px), len(pb))):
        if i < len(px):
            mixed.append(px[i])
        if i < len(pb):
            mixed.append(pb[i])
    with _LOCK:
        _CACHE[ck] = (time.time(), mixed)
    return list(mixed)


def best_file(cand, target_w):
    """Le plus petit fichier assez grand pour la résolution voulue (évite de télécharger de la 4K)."""
    files = sorted(cand.get("files") or [], key=lambda f: f["w"])
    if not files:
        return None
    for f in files:
        if f["w"] >= target_w and f["w"] <= 2600:
            return f["link"]
    ok = [f for f in files if f["w"] <= 2600]
    return (ok[-1] if ok else files[0])["link"]


def public(c):
    """Version allégée envoyée au navigateur (avec un petit fichier pour l'aperçu)."""
    d = {k: c.get(k) for k in ("key", "src", "dur", "w", "h", "thumb", "page", "author")}
    files = sorted(c.get("files") or [], key=lambda f: f["w"])
    small = [f for f in files if f["w"] >= 480]
    d["preview"] = (small[0] if small else (files[-1] if files else {})).get("link", "")
    return d
