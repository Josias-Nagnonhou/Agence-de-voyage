"""Recherche plan par plan : pour chaque phrase de la voix, Lumina cherche la bonne image ou le bon extrait
sur YouTube, Wikimedia Commons, Openverse, Pixabay/Pexels (et Brave Images si tu as une clé), prend le passage utile,
écarte les pubs et les écrans vides, repère les logos à flouter, et garde un remplaçant en réserve."""
import base64
import hashlib
import json
import os
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor

import requests

import ai
import gemini
import resources
import stock
import ytools

UA = {"User-Agent": "LuminaStudio/1.0 (montage video personnel; https://lumina-95q1.onrender.com)"}
SRC_LABEL = {"youtube": "YouTube", "wiki": "Wikimedia Commons", "openverse": "Openverse", "stock": "Pixabay/Pexels", "brave": "Brave Images"}
# quelle source essayer en premier selon ce qu'il faut montrer
ORDER = {
    "action": ["youtube", "stock", "wiki", "openverse", "brave"],
    "archive": ["wiki", "openverse", "youtube", "brave", "stock"],
    "personne": ["wiki", "youtube", "openverse", "brave", "stock"],
    "lieu": ["wiki", "stock", "openverse", "youtube", "brave"],
    "ambiance": ["stock", "openverse", "wiki", "youtube", "brave"],
}
MAX_YT_VIDEOS = 60
LIVE = {}            # projets en cours de recherche : le tableau de bord lit leur état en direct   # au-delà, on réutilise d'autres moments des vidéos déjà trouvées (moins de risque de blocage YouTube)


def _norm(t):
    return unicodedata.normalize("NFKD", t or "").encode("ascii", "ignore").decode().lower()


STOP = set("le la les un une des de du d l et a au aux en dans sur pour par avec sans qui que quoi est sont the of and in on to for with "
           "at by from an is ce cet cette ses son sa leur leurs plus tres ou mais pas ne il elle ils elles on nous vous".split())


def _words(t):
    return {w for w in re.findall(r"[a-z0-9]{3,}", _norm(t)) if w not in STOP}


class _Quiet:
    """Faux suivi de tâche pour réutiliser les fonctions qui annoncent leur progression."""
    def step(self, *a, **k):
        pass


# ---------------------------------------------------------------------------
# 1. Ce qu'il faut montrer, plan par plan
# ---------------------------------------------------------------------------
PLAN_PROMPT = """Tu es le monteur d'une chaîne YouTube francophone ({kind}).{ctx}
Pour CHAQUE plan ci-dessous (la phrase dite pendant ce plan), décide quoi montrer et comment le trouver sur Internet :
- "d" : ce qu'on doit voir, 4 à 10 mots en français, concret ;
- "type" : "action" (vraie vidéo d'un événement : match, discours, cérémonie, interview), "archive" (photo, document ou film d'époque),
  "personne" (portrait de quelqu'un cité), "lieu" (un endroit précis), ou "ambiance" (illustration générale de l'idée) ;
- "q" : recherche d'IMAGES en anglais, 2 à 5 mots (noms propres bien orthographiés, lieu, année) ;
- "yt" : recherche YouTube (français ou anglais, avec highlights, archive, documentary, speech, interview…) seulement si une vraie vidéo existe sûrement, sinon "".
Règles : n'invente aucun nom ; si la phrase ne cite rien de précis, choisis "ambiance". Des plans voisins qui parlent de la même chose
peuvent garder la même recherche (on prendra un autre moment de la même vidéo).
Plans :
{plans}
Réponds uniquement en JSON : {{"plans": [{{"n": 1, "d": "...", "type": "...", "q": "...", "yt": "..."}}]}}"""


def _ask(keys, prompt, job, list_key):
    if getattr(keys, "claude", ""):
        import claude
        try:
            return claude.chat(keys.claude, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=8000, temperature=0.3, job=job)
        except Exception as e:  # noqa
            print("Claude indisponible, autre IA :", e, flush=True)
    if getattr(keys, "gemini", ""):
        try:
            return gemini.generate(keys.gemini, prompt, json_mode=True, max_tokens=8192, temperature=0.4, job=job, list_key=list_key)
        except Exception as e:  # noqa
            if not keys.groq:
                raise
            print("Gemini indisponible, passage à Groq :", e, flush=True)
    return ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=6000, temperature=0.4, job=job)


def plan_needs(job, scenes, segs, keys, kind, ctx, p0, span):
    out = {}
    batch = 24
    for b0 in range(0, len(scenes), batch):
        grp = scenes[b0:b0 + batch]
        job.step(p0 + span * b0 / max(1, len(scenes)), f"L'IA décide quoi montrer, plan par plan ({b0 + 1}–{b0 + len(grp)} sur {len(scenes)})…")
        lines = [f"{j + 1}. {resources._scene_text(s, segs) or '(musique)'}" for j, s in enumerate(grp)]
        try:
            raw = _ask(keys, PLAN_PROMPT.format(kind=kind, ctx=ctx, plans="\n".join(lines)), job, "plans")
            items = raw.get("plans") if isinstance(raw, dict) else raw
        except Exception as e:  # noqa
            print("Plans : IA indisponible :", e, flush=True)
            items = []
        for it in items or []:
            try:
                n = int(it.get("n")) - 1
            except Exception:  # noqa
                continue
            if 0 <= n < len(grp):
                t = str(it.get("type") or "ambiance").lower()
                out[grp[n]["i"]] = {"d": str(it.get("d") or "")[:120], "type": t if t in ORDER else "ambiance",
                                    "q": str(it.get("q") or "")[:80], "yt": str(it.get("yt") or "")[:100]}
    # plans que l'IA n'a pas décrits : on cherche avec les mots importants de ce que dit la voix
    for s in scenes:
        nd = out.get(s["i"])
        if nd and (nd.get("q") or nd.get("yt")):
            continue
        txt = resources._scene_text(s, segs) or ""
        kw = " ".join([w for w in re.findall(r"[\wÀ-ÿ'-]{4,}", txt) if w.lower() not in _STOP][:5])
        q = kw or (ctx or "")[:60]
        if q:
            out[s["i"]] = {"d": (txt or q)[:120], "type": "ambiance", "q": q[:80], "yt": q[:100]}
    return out


_STOP = set("""avec dans pour mais sans sous comme donc alors aussi cette celui celle ceux elles leurs nous vous ils elle
était étaient avait avaient sont être avoir fait faire plus moins très tout tous toute toutes quand puis encore
même entre depuis vers chez parce quoi dont leur lors ainsi voici voilà jamais toujours rien autre autres""".split())


# ---------------------------------------------------------------------------
# 2. Les sources
# ---------------------------------------------------------------------------
_HTTP = requests.Session()
_HTTP.headers.update(UA)
_SEARCH_CACHE = {}
_SC_LOCK = threading.Lock()


def _cached(key, fn):
    with _SC_LOCK:
        if key in _SEARCH_CACHE:
            return _SEARCH_CACHE[key]
    try:
        v = fn()
    except Exception as e:  # noqa
        print("Recherche impossible", key, ":", str(e)[:160], flush=True)
        v = []
    with _SC_LOCK:
        _SEARCH_CACHE[key] = v
    return v


def _strip_html(t):
    return re.sub(r"<[^>]+>", "", t or "").strip()


_WIKI_LOCK = threading.Lock()
_WIKI_LAST = [0.0]


def search_wiki(q, n=10):
    # Wikimedia refuse les rafales (« Search is currently too busy ») : une recherche à la fois, espacées, avec nouvel essai
    js = {}
    for attempt in range(4):
        with _WIKI_LOCK:
            wait = 1.2 - (time.time() - _WIKI_LAST[0])
            if wait > 0:
                time.sleep(wait)
            r = _HTTP.get("https://commons.wikimedia.org/w/api.php", timeout=25, params={
                "action": "query", "format": "json", "generator": "search", "gsrsearch": f"{q} filetype:bitmap", "gsrnamespace": 6,
                "gsrlimit": n, "prop": "imageinfo", "iiprop": "url|size|mime|extmetadata", "iiurlwidth": 1920, "maxlag": 5})
            _WIKI_LAST[0] = time.time()
        if r.status_code == 429 or r.status_code >= 500:
            time.sleep(2 + 3 * attempt)
            continue
        r.raise_for_status()
        js = r.json()
        err = js.get("error")
        if err and re.search(r"busy|maxlag|ratelimit|too many", str(err), re.I):
            time.sleep(2 + 3 * attempt)
            continue
        break
    if js.get("error"):
        raise RuntimeError("Wikimedia : " + str(js["error"].get("info") or js["error"])[:120])
    pages = sorted(((js.get("query") or {}).get("pages") or {}).values(), key=lambda p: p.get("index", 99))
    search_wiki.last_raw = len(pages)
    out = []
    for p in pages:
        ii = (p.get("imageinfo") or [{}])[0]
        w, h = int(ii.get("width") or 0), int(ii.get("height") or 0)
        # thumburl est toujours une image lisible (JPEG/PNG), même pour un TIFF ou une carte SVG
        if w < 640 or not ii.get("thumburl") or (ii.get("mime") or "") in ("image/gif",):
            continue
        md = ii.get("extmetadata") or {}
        sw = min(w, 1920)
        out.append({"src": "wiki", "kind": "image", "url": ii.get("thumburl") or ii.get("url"), "w": sw, "h": int(h * sw / max(1, w)),
                    "thumb": re.sub(r"/\d+px-", "/480px-", ii.get("thumburl") or ""), "page": ii.get("descriptionurl") or "",
                    "title": re.sub(r"^File:|\.\w+$", "", p.get("title") or "")[:120],
                    "license": _strip_html((md.get("LicenseShortName") or {}).get("value"))[:60],
                    "author": _strip_html((md.get("Artist") or {}).get("value"))[:80]})
    return out


def search_openverse(q, n=12):
    r = _HTTP.get("https://api.openverse.org/v1/images/", timeout=25, params={"q": q, "page_size": n, "mature": "false"})
    r.raise_for_status()
    out = []
    for it in r.json().get("results") or []:
        w, h = int(it.get("width") or 0), int(it.get("height") or 0)
        if w and w < 900:
            continue
        out.append({"src": "openverse", "kind": "image", "url": it.get("url"), "w": w or 1600, "h": h or 900,
                    "thumb": it.get("thumbnail") or it.get("url"), "page": it.get("foreign_landing_url") or "",
                    "title": (it.get("title") or "")[:120], "license": f"CC {(it.get('license') or '').upper()} {it.get('license_version') or ''}".strip(),
                    "author": (it.get("creator") or "")[:80]})
    return out


def search_brave(q, key, n=12):
    r = _HTTP.get("https://api.search.brave.com/res/v1/images/search", timeout=25,
                  headers={"X-Subscription-Token": key, "Accept": "application/json"}, params={"q": q, "count": n, "safesearch": "strict"})
    r.raise_for_status()
    out = []
    for it in r.json().get("results") or []:
        prop = it.get("properties") or {}
        url = prop.get("url")
        w, h = int(prop.get("width") or 0), int(prop.get("height") or 0)
        if not url or (w and w < 900):
            continue
        out.append({"src": "brave", "kind": "image", "url": url, "w": w or 1600, "h": h or 900, "thumb": (it.get("thumbnail") or {}).get("src") or url,
                    "page": it.get("url") or "", "title": (it.get("title") or "")[:120], "license": "droits non vérifiés", "author": it.get("source") or ""})
    return out


def search_youtube(q, n=6):
    import shotlist
    return [v for v in shotlist._rank(q, shotlist._search(q, n)) if not shotlist.BAD_TITLE.search(v["title"]) and 20 <= (v["dur"] or 0) <= 2400]


# ---------------------------------------------------------------------------
# 3. YouTube : l'IA regarde la vidéo trouvée et repère les bons moments
# ---------------------------------------------------------------------------
TILE_PROMPT = """Ces images sont des vignettes d'une vidéo YouTube, numérotées en haut à gauche, dans l'ordre du temps.
Pour CHAQUE numéro, décris la case :
- "d" : ce qu'on voit, 5 à 10 mots en français (personnes, action, lieu) ;
- "q" : intérêt pour un montage, 1 à 5 (1 = flou, noir, texte seul, logo plein écran, présentateur en plateau, publicité) ;
- "pub" : true si c'est une PUBLICITÉ ou un écran à ne jamais montrer (marque, sponsor, écran de fin « abonne-toi », générique, écran noir, texte seul), sinon false.
Réponds uniquement en JSON : {"cases": [{"n": 1, "d": "...", "q": 4, "pub": false}]}"""


def _tiles(pdir, lid, meta, maxn=400):
    """Découpe les planches de vignettes : liste de (t, image PIL) dans l'ordre du temps."""
    from PIL import Image
    d = os.path.join(pdir, "links", lid)
    cols, rows, every = meta["cols"], meta["rows"], float(meta["every"] or 2)
    out, k = [], 0
    for sp in meta.get("sprites") or []:
        p = os.path.join(d, f"sprite_{sp['n']}.jpg")
        try:
            im = Image.open(p).convert("RGB")
        except Exception:  # noqa
            k += cols * rows
            continue
        tw, th = im.width // cols, im.height // rows
        for r in range(rows):
            for c in range(cols):
                t = k * every
                k += 1
                if meta.get("duration") and t > meta["duration"]:
                    continue
                out.append((round(t, 2), im.crop((c * tw, r * th, (c + 1) * tw, (r + 1) * th))))
    if len(out) > maxn:
        step = len(out) / maxn
        out = [out[int(i * step)] for i in range(maxn)]
    return out


def _sheet(tiles, start_num):
    from PIL import Image, ImageDraw
    cols = 4
    tw, th = 320, 180
    rows = (len(tiles) + cols - 1) // cols
    sh = Image.new("RGB", (cols * tw, rows * th), (0, 0, 0))
    dr = ImageDraw.Draw(sh)
    for j, (_, im) in enumerate(tiles):
        x, y = (j % cols) * tw, (j // cols) * th
        sh.paste(im.resize((tw, th)), (x, y))
        dr.rectangle([x, y, x + 46, y + 26], fill=(0, 0, 0))
        dr.text((x + 6, y + 6), str(start_num + j), fill=(255, 255, 0))
    import io
    buf = io.BytesIO()
    sh.save(buf, "JPEG", quality=80)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def _logos_from_tiles(tiles):
    """Logo de chaîne incrusté : ce qui reste immobile dans un coin pendant que l'image bouge."""
    import numpy as np
    if len(tiles) < 8:
        return []
    step = max(1, len(tiles) // 40)
    F = np.stack([np.asarray(im.convert("L").resize((160, 90)), dtype=np.float32) for _, im in tiles[::step]])
    M = np.median(F, axis=0)
    S = np.median(np.abs(F - M), axis=0)
    if np.median(S) < 6:
        return []
    gx = np.zeros_like(M); gy = np.zeros_like(M)
    gx[:, 1:] = np.abs(np.diff(M, axis=1)); gy[1:, :] = np.abs(np.diff(M, axis=0))
    mask = (S < 7) & (np.maximum(gx, gy) > 22)
    boxes = []
    for (x0, x1, y0, y1) in ((0, 52, 0, 24), (108, 160, 0, 24), (0, 52, 68, 90), (108, 160, 68, 90)):
        m = mask[y0:y1, x0:x1]
        if m.sum() < 10:
            continue
        ys, xs = np.nonzero(m)
        xa, xb = np.percentile(xs, [3, 97]); ya, yb = np.percentile(ys, [3, 97])
        bx0, bx1 = max(0.0, (x0 + xa - 2) / 160), min(1.0, (x0 + xb + 3) / 160)
        by0, by1 = max(0.0, (y0 + ya - 2) / 90), min(1.0, (y0 + yb + 3) / 90)
        if 0.02 <= bx1 - bx0 <= 0.34 and 0.02 <= by1 - by0 <= 0.28:
            boxes.append([round(float(bx0), 3), round(float(by0), 3), round(float(bx1 - bx0), 3), round(float(by1 - by0), 3)])
    return boxes


def _dhash(im):
    """Empreinte de l'image (64 bits) : deux images presque identiques ont des empreintes proches."""
    g = im.convert("L").resize((9, 8))
    px = list(g.getdata())
    v = 0
    for r in range(8):
        for c in range(8):
            v = (v << 1) | (px[r * 9 + c] > px[r * 9 + c + 1])
    return v


def _same_img(h1, h2):
    return h1 is not None and h2 is not None and bin(h1 ^ h2).count("1") <= 10


def frame_hash(pdir, x):
    """Empreinte d'un moment vu sur YouTube (calculée une fois, gardée dans l'analyse)."""
    if x.get("h") is None:
        try:
            from PIL import Image
            x["h"] = _dhash(Image.open(os.path.join(pdir, "frames", f"{x['n']}.jpg")))
        except Exception:  # noqa
            x["h"] = None
    return x["h"]


def analyse_youtube(pdir, vid, keys, job):
    """Lit une vidéo YouTube trouvée (vignettes, durée), fait regarder ses moments par l'IA. Gardé en cache dans le projet."""
    lid = hashlib.md5(vid["id"].encode()).hexdigest()[:8]
    cache = os.path.join(pdir, "links", lid, "seen.json")
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as fh:
            return json.load(fh)
    meta = resources.link_info(_Quiet(), pdir, lid, vid["url"])
    tiles = _tiles(pdir, lid, meta)
    if not tiles:
        raise RuntimeError("aucune vignette")
    # l'IA regarde 32 moments répartis sur la vidéo
    pick = tiles if len(tiles) <= 32 else [tiles[int(i * len(tiles) / 32)] for i in range(32)]
    seen = []
    vis = {}
    if keys.groq or getattr(keys, "gemini", ""):
        for g0 in range(0, len(pick), 16):
            grp = pick[g0:g0 + 16]
            try:
                url = _sheet(grp, g0 + 1)
                if getattr(keys, "gemini", ""):
                    try:
                        res = gemini.generate(keys.gemini, TILE_PROMPT, [url], max_tokens=4096, job=job, tries=4, list_key="cases")
                    except Exception:  # noqa
                        if not keys.groq:
                            raise
                        res = ai.vision(keys.groq, [url], TILE_PROMPT, max_tokens=1800, job=job)
                else:
                    res = ai.vision(keys.groq, [url], TILE_PROMPT, max_tokens=1800, job=job)
                for it in (res.get("cases") if isinstance(res, dict) else res) or []:
                    try:
                        vis[int(it.get("n")) - 1] = it
                    except Exception:  # noqa
                        pass
            except Exception as e:  # noqa
                print("Vision YouTube impossible :", str(e)[:160], flush=True)
    import numpy as np
    os.makedirs(os.path.join(pdir, "frames"), exist_ok=True)
    for j, (t, im) in enumerate(pick):
        v = vis.get(j) or {}
        g = np.asarray(im.convert("L").resize((64, 36)), dtype=np.float32)
        empty = g.std() < 6 or g.mean() < 10
        try:
            q = max(1, min(5, int(v.get("q") or 3)))
        except Exception:  # noqa
            q = 3
        bad = empty or v.get("pub") in (True, "true", 1) or (bool(v) and q <= 1)
        n = 500000 + int(hashlib.md5(f"{lid}{j}".encode()).hexdigest()[:5], 16)
        im.resize((320, 180)).save(os.path.join(pdir, "frames", f"{n}.jpg"), "JPEG", quality=80)
        seen.append({"t": t, "d": str(v.get("d") or "")[:120], "q": q, "bad": bool(bad), "n": n, "h": _dhash(im)})
    # passages à ne jamais montrer : tout l'intervalle autour d'une case interdite
    every = (pick[1][0] - pick[0][0]) if len(pick) > 1 else 5
    badt = [x["t"] for x in seen if x["bad"]]
    out = {"lid": lid, "id": vid["id"], "url": vid["url"], "title": vid["title"], "channel": vid.get("channel", ""),
           "dur": float(meta.get("duration") or vid.get("dur") or 0), "seen": seen, "every": every,
           "bad": badt, "logo": _logos_from_tiles(tiles), "caps": meta.get("caps") or []}
    with open(cache, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False)
    return out


def best_moment(an, need, D, used, used_h=(), pdir=None):
    """Le meilleur moment d'une vidéo pour ce plan : ce qu'on y voit colle à ce qu'il faut montrer, pas une pub,
    et JAMAIS un passage déjà montré (même intervalle de la vidéo, ou image presque identique venue d'une autre vidéo)."""
    want = _words(need.get("d", "") + " " + need.get("q", "") + " " + need.get("yt", ""))
    dur = an["dur"] or (an["seen"][-1]["t"] + 5 if an["seen"] else 60)
    ev = an.get("every") or 5
    best, bs = None, -99
    for x in an["seen"]:
        if x["bad"] or x["t"] < dur * 0.03 or x["t"] > dur * 0.95 - D:
            continue
        # déjà montré : ce passage de la vidéo (avec 3 s de marge), ou la même case de vignettes
        if any(x["t"] - 1 < b and a < x["t"] + D + 1 for a, b in used):
            continue
        if pdir and used_h and any(_same_img(frame_hash(pdir, x), h) for h in used_h):
            continue
        s = 2.0 * len(want & _words(x["d"])) + 0.6 * x["q"]
        if s > bs:
            best, bs = x, s
    if not best:
        return None
    st = resources.safe_start({"v": an["bad"]}, "v", best["t"], D, dur)
    if st is None:
        st = best["t"] + ev * 0.5 if best["t"] + ev * 0.5 + D < dur else best["t"]
    if any(st < b and a < st + D for a, b in used):
        return None
    return round(st, 2), best, bs


# ---------------------------------------------------------------------------
# 4. Plan par plan
# ---------------------------------------------------------------------------
def _img_key(c):
    return c["src"][:2] + hashlib.md5((c.get("url") or "").encode()).hexdigest()[:10]


def run(job, proj, pdir, keys, srcs, kind, ctx, p0=0.15, span=0.75, checkpoint=None):
    """srcs : sources cochées dans la chaîne (youtube, wiki, openverse, stock, brave)."""
    scenes, segs = proj["scenes"], proj.get("segments") or []
    # reprise : ce qui est déjà décidé ou trouvé n'est pas refait
    todo = [s for s in scenes if not s.get("need")]
    needs = {s["i"]: s["need"] for s in scenes if s.get("need")}
    if todo:
        needs.update(plan_needs(job, todo, segs, keys, kind, ctx, p0, span * 0.12))
        for s in scenes:
            if s["i"] in needs:
                s["need"] = needs[s["i"]]
        if checkpoint:
            checkpoint()
    cands = proj.setdefault("cands", {})
    journal = proj.setdefault("journal", [])
    credits = {c: c for c in proj.get("credits") or []}
    used_img = set()
    yt_an = {}       # id vidéo -> analyse
    yt_used = {}     # id vidéo -> passages déjà montrés [(début, fin)]
    used_h = []      # empreintes des images YouTube déjà montrées (contre les doublons entre vidéos)
    yt_fail = 0
    for d in os.listdir(os.path.join(pdir, "links")) if os.path.isdir(os.path.join(pdir, "links")) else []:
        p = os.path.join(pdir, "links", d, "seen.json")
        if os.path.exists(p):
            try:
                with open(p, encoding="utf-8") as fh:
                    a = json.load(fh)
                yt_an[a["id"]] = a
            except Exception:  # noqa
                pass
    stock_src = [s for s in (proj["options"].get("sources") or ["pexels", "pixabay"]) if s in ("pexels", "pixabay")]
    brave_key = getattr(keys, "brave", "")
    enabled = [s for s in srcs if s != "brave" or brave_key]
    if not enabled:
        enabled = ["wiki", "openverse"]

    def log(msg):
        journal.append({"t": round(time.time()), "m": msg[:200]})
        if hasattr(job, "log"):
            job.log.append(time.strftime("%H:%M ") + msg[:160])
        del journal[:-400]
        print("Sourcing :", msg, flush=True)

    # recherches d'images en avance, en parallèle (rapide, sans risque de blocage)
    def img_search(src, q):
        if src == "wiki":
            return _cached(("wiki", q), lambda: search_wiki(q))
        if src == "openverse":
            return _cached(("ov", q), lambda: search_openverse(q))
        if src == "brave":
            return _cached(("br", q), lambda: search_brave(q, brave_key))
        if src == "stock":
            return _cached(("st", q, tuple(stock_src)), lambda: stock.search(q, keys, stock_src, niche=None))
        return []

    pre = set()
    for s in scenes:
        nd = needs.get(s["i"]) or {}
        q = nd.get("q") or ""
        if q:
            for src in ORDER.get(nd.get("type"), ORDER["ambiance"])[:3]:
                if src in enabled and src != "youtube":
                    pre.add((src, q))
    with ThreadPoolExecutor(max_workers=4) as ex:
        list(ex.map(lambda a: img_search(*a), sorted(pre)))

    yt_dead = [False]
    yt_mode = ["first"]   # « moins de YouTube » : en dernier recours ; « pas de YouTube » : jamais

    # YouTube en avance et en parallèle : pendant qu'on remplit un plan, les recherches et les analyses des plans
    # suivants tournent déjà (3 à la fois), au lieu d'attendre plan après plan
    yt_pool = ThreadPoolExecutor(max_workers=3)
    an_pool = ThreadPoolExecutor(max_workers=3)
    search_f, an_f, an_lock = {}, {}, threading.Lock()

    def yt_search_f(q):
        with an_lock:
            if q not in search_f:
                search_f[q] = yt_pool.submit(_cached, ("yt", q), lambda: search_youtube(q))
            return search_f[q]

    def an_submit(v):
        with an_lock:
            if yt_dead[0] or v["id"] in yt_an or v["id"] in an_f or len(an_f) + len(yt_an) >= MAX_YT_VIDEOS:
                return an_f.get(v["id"])
            an_f[v["id"]] = an_pool.submit(analyse_youtube, pdir, v, keys, job)
            return an_f[v["id"]]

    def prefetch(q):
        f = yt_search_f(q)
        f.add_done_callback(lambda ff: [an_submit(v) for v in (ff.result() or [])[:1]] if not ff.exception() else None)

    if "youtube" in enabled:
        for s in scenes:
            nd = needs.get(s["i"]) or {}
            q = nd.get("yt") or nd.get("q")
            if q and not nd.get("noyt") and not s.get("clip"):
                prefetch(q)

    def try_youtube(k, nd, D):
        """YouTube d'abord : la bonne vidéo, puis le bon moment dans la vidéo."""
        nonlocal yt_fail
        if "youtube" not in enabled or yt_dead[0]:
            return None
        for yq in [x for x in (nd.get("yt"), nd.get("q")) if x][:2]:
            try:
                res = yt_search_f(yq).result() or []
            except Exception:  # noqa
                res = []
            vids = []
            for v in res[:3]:
                if v["id"] in yt_an:
                    vids.append(yt_an[v["id"]])
                    break
                f = an_submit(v)
                if f:
                    try:
                        if not f.done():
                            log(f"S{k + 1:03d} : YouTube, je regarde « {v['title'][:60]} »")
                        an = f.result()
                        yt_an[v["id"]] = an
                        vids.append(an)
                    except Exception as e:  # noqa
                        yt_fail += 1
                        log(f"S{k + 1:03d} : vidéo illisible ({str(e)[:60]})")
                        if re.search(r"robot|Sign in|connexion YouTube", str(e)) or yt_fail >= 8:
                            yt_dead[0] = True
                            for ff in list(an_f.values()) + list(search_f.values()):
                                ff.cancel()
                            log("YouTube bloque le serveur : je continue avec les archives et les banques.")
                            return None
                if vids:
                    break
            for an in vids:
                m = best_moment(an, nd, D, yt_used.get(an["id"], []), used_h, pdir)
                if m:
                    return an, m
        return None

    def mark_used(an, st, D, x=None):
        yt_used.setdefault(an["id"], []).append((st, st + D))
        if x is None:
            x = min(an["seen"], key=lambda y: abs(y["t"] - st), default=None)
        if x is not None:
            h = frame_hash(pdir, x)
            if h is not None:
                used_h.append(h)

    def add_youtube(an, m, nd, D):
        st, x, sc = m
        key = f"y{an['lid']}_{int(st * 10)}"
        cands[key] = {"key": key, "src": "youtube", "kind": "youtube", "lid": an["lid"], "t": st, "span": D, "rdur": an["dur"],
                      "dur": an["dur"], "w": 1920, "h": 1080, "thumb": f"/api/project/{proj['id']}/thumb/{x['n']}.jpg",
                      "name": an["title"], "d": x["d"] or nd["d"], "q": x["q"], "tags": [], "txt": "", "logo": an["logo"],
                      "page": an["url"], "author": an["channel"], "license": "YouTube"}
        credits[an["url"]] = f"« {an['title']} » — {an['channel']} (YouTube)"
        return key

    def try_images(src, q, nd, D, found):
        n0 = len(found)
        for c in img_search(src, q):
            if src == "stock":
                c.setdefault("kind", "video")
                key = c["key"]
                if key in used_img or any(kk == key for _, kk in found):
                    continue
                cands[key] = c
            else:
                key = _img_key(c)
                if key in used_img or any(kk == key for _, kk in found):
                    continue
                cands[key] = dict(c, key=key, t=0, span=D, rdur=0, dur=0, name=c.get("title") or q, d=c.get("title") or nd["d"], q=4, tags=[], txt="")
            found.append((5 if src == "stock" else 4 if src != "brave" else 2, key))
            if len(found) - n0 >= 2:
                break  # une image + un remplaçant de la même source

    def shorter(q):
        w = [x for x in re.findall(r"[\w'’-]+", q or "") if len(x) > 2]
        return " ".join(w[:2]) if len(w) > 2 else ""

    block_q = {}
    for bi, b in enumerate(proj.get("blocks") or []):
        block_q[bi] = [q for q in b.get("queries") or [] if q]

    def process(k, s, force=False):
        job.step(p0 + span * (0.12 + 0.88 * k / max(1, len(scenes))),
                 f"Recherche des visuels : plan {k + 1}/{len(scenes)}" + (f" · {journal[-1]['m']}" if journal else ""))
        if s.get("clip") in cands and not force:   # reprise : déjà trouvé
            c = cands[s["clip"]]
            if c["kind"] == "youtube":
                an = next((a for a in yt_an.values() if a["lid"] == c["lid"]), None)
                if an:
                    mark_used(an, s.get("st", c["t"]), s["end"] - s["start"])
            else:
                used_img.add(s["clip"])
            return
        s["txt"] = resources._scene_text(s, segs)[:180]
        s["status"] = "cherche"
        proj["live_k"] = k
        nd = needs.get(s["i"]) or {"d": s["txt"][:80], "type": "ambiance", "q": "", "yt": ""}
        s["need"] = nd
        D = s["end"] - s["start"]
        found = []  # (score, clé) : le premier est montré, les autres servent de remplaçants
        # 1. YouTube d'abord, pour tous les plans
        if yt_mode[0] == "first" and not nd.get("noyt"):
            hit = try_youtube(k, nd, D)
            if hit:
                found.append((20, add_youtube(hit[0], hit[1], nd, D)))
        # 2. puis les autres sources, dans l'ordre le plus logique pour ce plan
        q = nd.get("q") or nd.get("d")
        for src in [x for x in ORDER.get(nd["type"], ORDER["ambiance"]) if x in enabled and x != "youtube"]:
            if len(found) >= 3:
                break
            try_images(src, q, nd, D, found)
        if not found and yt_mode[0] == "last":
            hit = try_youtube(k, nd, D)
            if hit:
                found.append((20, add_youtube(hit[0], hit[1], nd, D)))
        # 3. rien du tout : recherche élargie, puis les idées du moment, puis un autre moment d'une vidéo déjà trouvée
        if not found:
            sq = shorter(q)
            if sq:
                log(f"S{k + 1:03d} : rien pour « {q[:40]} », j'élargis à « {sq} »")
                for src in [x for x in ("wiki", "openverse", "stock", "brave") if x in enabled]:
                    try_images(src, sq, nd, D, found)
                    if found:
                        break
        if not found:
            for bq in block_q.get(s.get("block"), [])[:3]:
                for src in [x for x in ("stock", "openverse", "wiki") if x in enabled]:
                    try_images(src, bq, nd, D, found)
                    if found:
                        break
                if found:
                    log(f"S{k + 1:03d} : image d'ambiance « {bq} »")
                    break
        if not found and yt_an:
            # un autre moment, le plus proche du sujet, parmi toutes les vidéos déjà regardées
            best = None
            for vid, an in yt_an.items():
                m = best_moment(an, nd, D, yt_used.get(vid, []), used_h, pdir)
                if m and (best is None or m[2] > best[1][2]):
                    best = (an, m)
            if best:
                an, m = best
                found.append((1, add_youtube(an, m, nd, D)))
                log(f"S{k + 1:03d} : autre moment de « {an['title'][:40]} »")
        if not found:
            # un remplaçant d'un plan précédent qui n'a encore servi nulle part
            taken = {x.get("clip") for x in scenes if x.get("clip")}
            spare = next((a for x in reversed(scenes[:k]) for a in (x.get("alts") or []) if a in cands and a not in taken and a not in used_img and cands[a]["kind"] != "youtube"), None)
            if spare:
                found.append((1, spare))
                log(f"S{k + 1:03d} : je reprends une image de réserve encore jamais montrée")
        if not found:
            prev = next((x for x in reversed(scenes[:k]) if x.get("clip") in cands), None)
            if prev and cands[prev["clip"]]["kind"] != "youtube":
                prev = None   # une image déjà montrée ne revient pas : on laisse le plan vide plutôt que de la répéter
            if prev:
                s["clip"], s["alts"], s["fx"] = prev["clip"], [], "video"
                if prev.get("st") is not None:
                    s["st"] = round(prev["st"] + (prev["end"] - prev["start"]), 2)
                    an = next((a for a in yt_an.values() if a["lid"] == cands[prev["clip"]]["lid"]), None)
                    if an:
                        mark_used(an, s["st"], D)
                log(f"S{k + 1:03d} : rien trouvé, je prolonge le plan précédent (à changer dans le storyboard)")
            else:
                s["status"] = "vide"
                log(f"S{k + 1:03d} : rien trouvé pour « {nd['d'][:50]} » (à remplir dans le storyboard)")
            return
        key = found[0][1]
        s["clip"] = key
        c0 = cands[key]
        if c0["src"] in ("wiki", "openverse", "brave"):
            credits[c0.get("page") or c0["url"]] = f"{c0.get('title') or 'Image'} — {c0.get('author') or '?'} ({c0.get('license') or SRC_LABEL[c0['src']]}, {SRC_LABEL[c0['src']]})"
        elif c0["src"] in ("pexels", "pixabay"):
            credits[c0.get("page") or key] = f"{c0['src'].capitalize()} (licence libre)"
        s["alts"] = [kk for _, kk in found[1:]]
        c = cands[key]
        if c["kind"] == "youtube":
            s["st"] = c["t"]
            an = next(a for a in yt_an.values() if a["lid"] == c["lid"])
            mark_used(an, c["t"], D)
            s["fx"] = "video"
        else:
            used_img.add(key)
            s["fx"] = "zoom" if c["kind"] == "image" else ""
        log(f"S{k + 1:03d} : {SRC_LABEL.get(c['src'], c['src'])} — {(c.get('d') or '')[:60]}")
        s["status"] = "ok"

    notes_path = os.path.join(pdir, "notes.json")
    seen_notes = set(n.get("id") for n in proj.get("notes_done") or [])
    redo = []

    def read_notes():
        try:
            with open(notes_path, encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:  # noqa
            return []

    def apply_notes(k):
        """Consignes écrites pendant la recherche : appliquées aux plans suivants (et au plan cité, s'il y en a un)."""
        nonlocal enabled, ctx
        new = [n for n in read_notes() if n.get("id") not in seen_notes]
        for n in new:
            seen_notes.add(n.get("id"))
            proj.setdefault("notes_done", []).append(n)
            txt = (n.get("text") or "").strip()
            low = _norm(txt)
            m = re.search(r"\bs\s*0*(\d{1,3})\b", low)
            if m and 1 <= int(m.group(1)) <= len(scenes):
                idx = int(m.group(1)) - 1
                what = re.sub(r"(?i)^.*?\bS\s*0*\d{1,3}\b\s*(par|avec|:|-)?\s*", "", txt).strip() or txt
                sc = scenes[idx]
                img = bool(re.search(r"archive|photo|carte|map|portrait|image", low))
                sc["need"] = {"d": what[:120], "type": "archive" if img else "action", "q": what[:80], "yt": "" if img else what[:100], "noyt": img}
                needs[sc["i"]] = sc["need"]
                sc.pop("clip", None)
                sc["status"] = "redo"
                if idx < k:
                    redo.append(idx)
                log(f"Ta note : « {txt[:60]} » → je refais S{idx + 1:03d}")
                continue
            if re.search(r"moins de youtube", low):
                yt_mode[0] = "last"
            elif re.search(r"(pas|sans) (de )?youtube", low):
                yt_mode[0] = "off"
            elif "plus de youtube" in low:
                yt_mode[0] = "first"
                if "youtube" not in enabled:
                    enabled = ["youtube"] + enabled
            if re.search(r"archive", low) and "wiki" not in enabled:
                enabled += ["wiki", "openverse"]
            ctx += f"\nNouvelle consigne du créateur (pendant le montage) : {txt[:300]}"
            rest = [x for x in scenes[k:] if not x.get("clip") and x.get("status") != "redo"]
            if rest:
                log(f"Ta note : « {txt[:60]} » → je revois les {len(rest)} plans suivants")
                more = plan_needs(job, rest, segs, keys, kind, ctx, job.progress, 0)
                for x in rest:
                    if x["i"] in more:
                        x["need"] = more[x["i"]]
                        needs[x["i"]] = more[x["i"]]
            else:
                log(f"Ta note : « {txt[:60]} » → notée")

    LIVE[proj["id"]] = proj
    try:
        k = 0
        while k < len(scenes):
            if k % 2 == 0:
                apply_notes(k)
            process(k, scenes[k])
            while redo:
                r = redo.pop(0)
                process(r, scenes[r], force=True)
            if checkpoint and k % 6 == 5:
                proj["credits"] = list(credits.values())[:300]
                checkpoint()
            k += 1
        apply_notes(len(scenes))
        while redo:
            r = redo.pop(0)
            process(r, scenes[r], force=True)
    finally:
        LIVE.pop(proj["id"], None)
        yt_pool.shutdown(wait=False, cancel_futures=True)
        an_pool.shutdown(wait=False, cancel_futures=True)
    proj["credits"] = list(credits.values())[:300]
    n_ok = sum(1 for s in scenes if s.get("clip"))
    by = {}
    for s in scenes:
        if s.get("clip"):
            sr = cands[s["clip"]]["src"]
            by[sr] = by.get(sr, 0) + 1
    log(f"Terminé : {n_ok}/{len(scenes)} plans illustrés · " + ", ".join(f"{SRC_LABEL.get(a, a)} {b}" for a, b in by.items()))
    return n_ok
