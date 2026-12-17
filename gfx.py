"""Motion design « documentaire » : cartes satellites animées, dates, chiffres géants, grilles d'icônes, comparaisons, courbes.
L'IA lit la voix et décide où placer chaque élément ; Lumina les dessine au montage (rien d'inventé : chiffres et noms viennent du texte)."""
import hashlib
import io
import json
import os
import re
import threading

import requests

import ai

HERE = os.path.dirname(os.path.abspath(__file__))
MAP_DIR = os.path.join(os.environ.get("LUMINA_TMP", "/tmp/lumina"), "maps")
_LOCK = threading.Lock()
UA = {"User-Agent": "LuminaStudio/1.0 (montage video personnel)"}

ICONS = {"chameau": "🐪", "or": "🪙", "piece": "🪙", "argent": "🥈", "personne": "👤", "soldat": "💂", "bateau": "⛵", "maison": "🏠",
         "ballon": "⚽", "trophee": "🏆", "but": "⚽", "euro": "💶", "dollar": "💵", "argent_billet": "💵", "livre": "📖", "cheval": "🐎",
         "arbre": "🌳", "voiture": "🚗", "avion": "✈️", "usine": "🏭", "baril": "🛢️", "eglise": "⛪", "mosquee": "🕌", "ecole": "🏫",
         "enfant": "🧒", "femme": "👩", "homme": "👨", "diamant": "💎", "epee": "⚔️", "fusil": "🔫", "maillot": "👕", "etoile": "⭐", "coeur": "❤️",
         "telephone": "📱", "ordinateur": "💻", "vache": "🐄", "poisson": "🐟", "ble": "🌾", "cafe": "☕", "cacao": "🍫"}

GFX_PROMPT = """Tu es motion designer pour une chaîne YouTube francophone ({kind}), style documentaire haut de gamme.{ctx}
Voici la voix off, phrase par phrase (numérotées) :
{lines}

Propose les éléments animés qui illustrent le récit, comme dans les grands documentaires. Types possibles :
- "date" : étiquette courte en haut de l'image quand la voix cite une année, une époque ou un lieu+date. "texte" = « 1324 · LE DÉPART » ou « JUILLET 1324 · LE CAIRE » (majuscules, 2 à 5 mots).
- "carte" : carte satellite animée quand la voix parle d'un pays, d'une région, d'un trajet ou d'une superficie.
   "mode" = "zone" (montrer des pays), "trajet" (de A vers B), "zoom" (d'une vue large vers un lieu précis) ou "compare" (taille d'un territoire comparée à un pays connu) ;
   "pays" = codes ISO à 3 lettres des pays à colorer (ex. ["MLI","SEN"]) ; "de" et "vers" = {{"nom":"…","lon":…,"lat":…}} pour trajet et zoom ;
   "etiquette" = texte sur la carte (ex. « AFRIQUE DE L'OUEST ») ; "haut" = petite étiquette en haut (ex. « IL Y A 700 ANS ») ou "" ;
   pour "compare" : "pays" = [territoire étudié], "comme" = code du pays de comparaison (ex. "FRA"), "texte" = « 1 300 000 KM² ».
- "chiffre" : un très grand nombre qui défile, quand la voix donne un chiffre spectaculaire. "valeur" = le nombre EXACT dit par la voix (chiffres seulement), "unite" = « $ », « km² », « morts »… ou "", "texte" = 3 à 7 mots en majuscules.
- "icones" : une grille d'icônes qui se remplit pour un nombre d'objets entre 5 et 100 cités par la voix. "n" = ce nombre, "icone" = un mot parmi : {icons}, "texte" = 2 à 5 mots.
- "egal" : une équivalence (« 1 pièce d'or = 25 pièces d'argent »). "a" = {{"n":1,"icone":"or","texte":"PIÈCE D'OR"}}, "b" = {{"n":25,"icone":"argent","texte":"PIÈCES D'ARGENT"}}.
- "courbe" : une évolution chiffrée dans le temps (au moins 2 valeurs dites par la voix). "titre" = 3 à 6 mots, "points" = [["1324", 25], ["1336", 22]].
Règles : environ un élément toutes les 20 à 40 secondes, jamais deux sur la même phrase ; uniquement ce que dit la voix (aucun chiffre, nom ou date inventé) ;
"i" = numéro de la phrase où l'élément apparaît. Les cartes et les dates sont les plus utiles : mets-en dès qu'un lieu ou une date est cité.
Réponds uniquement en JSON : {{"elements": [{{"i": 3, "type": "date", "texte": "..."}}]}}"""

DUR = {"date": 3.6, "carte": 6.5, "chiffre": 4.2, "icones": 4.8, "egal": 4.6, "courbe": 5.2}


def _num(s):
    try:
        return float(str(s).replace(" ", "").replace("\u202f", "").replace(",", "."))
    except Exception:  # noqa
        return None


def _digits_in(text):
    return {re.sub(r"\D", "", m) for m in re.findall(r"\d[\d \u202f.,]*", text or "")}


def _ask(keys, prompt):
    if getattr(keys, "claude", ""):
        import claude
        try:
            return claude.chat(keys.claude, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=8000, temperature=0.4)
        except Exception as e:  # noqa
            print("Claude indisponible pour l'habillage :", e, flush=True)
    if getattr(keys, "gemini", ""):
        import gemini
        try:
            return gemini.generate(keys.gemini, prompt, json_mode=True, max_tokens=8192, temperature=0.4, list_key="elements")
        except Exception as e:  # noqa
            print("Gemini indisponible pour l'habillage :", e, flush=True)
    if keys.groq:
        return ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, temperature=0.4, max_tokens=7000)
    return {}


def _world_codes():
    try:
        with open(os.path.join(HERE, "static", "world.json"), encoding="utf-8") as fh:
            return {c["a3"] for c in json.load(fh)}
    except Exception:  # noqa
        return set()


def _place(p):
    try:
        lon, lat = float(p.get("lon")), float(p.get("lat"))
        if -180 <= lon <= 180 and -85 <= lat <= 85:
            return {"nom": str(p.get("nom") or "")[:40], "lon": round(lon, 3), "lat": round(lat, 3)}
    except Exception:  # noqa
        pass
    return None


def plan(segs, keys, total, kind="documentaire", ctx=""):
    """Liste d'éléments animés vérifiés : [{kind, t, dur, title, data}]."""
    segs = [s for s in segs or [] if (s.get("text") or "").strip()]
    if not segs or not (keys.groq or getattr(keys, "gemini", "") or getattr(keys, "claude", "")):
        return []
    lines = "\n".join(f"{i}. {s['text'].strip()}" for i, s in enumerate(segs))[:60000]
    raw = _ask(keys, GFX_PROMPT.format(kind=kind, ctx=ctx, lines=lines, icons=", ".join(sorted(ICONS))))
    items = raw.get("elements") if isinstance(raw, dict) else raw
    codes = _world_codes()
    out, used, last_t = [], set(), -99.0
    for it in items or []:
        try:
            i = int(it.get("i"))
        except Exception:  # noqa
            continue
        if not (0 <= i < len(segs)) or i in used:
            continue
        typ = str(it.get("type") or "")
        sg = segs[i]
        text = sg["text"]
        near = " ".join(x["text"] for x in segs[max(0, i - 1): i + 2])
        digits = _digits_in(near)
        t = float(sg["start"]) + 0.2
        el = None
        if typ == "date":
            tx = str(it.get("texte") or "").strip().upper()[:40]
            yrs = re.findall(r"\b\d{3,4}\b", tx)
            if tx and all(y in near for y in yrs):
                el = {"kind": "g_date", "title": tx}
        elif typ == "carte":
            mode = it.get("mode") if it.get("mode") in ("zone", "trajet", "zoom", "compare") else "zone"
            pays = [str(c).upper()[:3] for c in (it.get("pays") or []) if str(c).upper()[:3] in codes][:12]
            de, vers = _place(it.get("de") or {}), _place(it.get("vers") or {})
            d = {"mode": mode, "pays": pays, "label": str(it.get("etiquette") or "").upper()[:40], "haut": str(it.get("haut") or "").upper()[:40]}
            if mode in ("trajet", "zoom") and vers:
                d.update(de=de, vers=vers)
            elif mode == "compare" and pays and str(it.get("comme") or "").upper()[:3] in codes:
                d.update(comme=str(it["comme"]).upper()[:3], texte=str(it.get("texte") or "").upper()[:30])
                if d["texte"] and not (_digits_in(d["texte"]) <= digits | {""}):
                    d["texte"] = ""
            elif mode != "zone" or not pays:
                if not pays:
                    continue
                d["mode"] = "zone"
            el = {"kind": "g_carte", "title": d["label"], "data": d}
        elif typ == "chiffre":
            v = re.sub(r"\D", "", str(it.get("valeur") or ""))
            if v and len(v) >= 2 and any(v in x or x in v for x in digits if x):
                el = {"kind": "g_chiffre", "title": str(it.get("texte") or "").upper()[:50], "data": {"v": v, "u": str(it.get("unite") or "")[:10]}}
        elif typ == "icones":
            try:
                n = int(it.get("n"))
            except Exception:  # noqa
                n = 0
            ic = str(it.get("icone") or "")
            if 5 <= n <= 100 and str(n) in digits | {str(n)} and re.search(rf"\b{n}\b", near) and ic in ICONS:
                el = {"kind": "g_icones", "title": str(it.get("texte") or "").upper()[:40], "data": {"n": n, "ic": ICONS[ic]}}
        elif typ == "egal":
            a, b = it.get("a") or {}, it.get("b") or {}
            na, nb = _num(a.get("n")), _num(b.get("n"))
            if na and nb and a.get("icone") in ICONS and b.get("icone") in ICONS and re.search(rf"\b{int(nb)}\b", near):
                el = {"kind": "g_egal", "title": "", "data": {"a": {"n": na, "ic": ICONS[a["icone"]], "t": str(a.get("texte") or "").upper()[:24]},
                                                             "b": {"n": nb, "ic": ICONS[b["icone"]], "t": str(b.get("texte") or "").upper()[:24]}}}
        elif typ == "courbe":
            pts = []
            for p in it.get("points") or []:
                try:
                    lab, val = str(p[0])[:12], float(p[1])
                    pts.append([lab, val])
                except Exception:  # noqa
                    pass
            big = " ".join(x["text"] for x in segs[max(0, i - 3): i + 4])
            if len(pts) >= 2 and all(re.search(rf"\b{re.escape(str(int(v)) if v == int(v) else str(v))}\b", big.replace(",", ".")) for _, v in pts):
                el = {"kind": "g_courbe", "title": str(it.get("titre") or "")[:40], "data": {"pts": pts[:8]}}
        if not el:
            continue
        dur = DUR[el["kind"][2:]]
        if t - last_t < (6 if el["kind"] == "g_date" else 9):
            continue
        el.update(t=round(min(t, max(0.0, total - dur - 0.5)), 2), dur=dur)
        el.setdefault("data", {})
        out.append(el)
        used.add(i)
        last_t = t
    return out


# ---------------------------------------------------------------------------
# Fonds de carte : NASA Blue Marble (domaine public) via le service GIBS, sinon la carte du monde intégrée
# ---------------------------------------------------------------------------
def map_image(lon0, lat0, lon1, lat1, w=2048):
    lon0, lon1 = max(-180.0, min(lon0, lon1)), min(180.0, max(lon0, lon1))
    lat0, lat1 = max(-90.0, min(lat0, lat1)), min(90.0, max(lat0, lat1))
    w = int(max(256, min(4096, w)))
    h = int(max(128, min(4096, w * (lat1 - lat0) / max(0.01, lon1 - lon0))))
    os.makedirs(MAP_DIR, exist_ok=True)
    key = hashlib.md5(f"{lon0:.3f},{lat0:.3f},{lon1:.3f},{lat1:.3f},{w}".encode()).hexdigest()[:16]
    p = os.path.join(MAP_DIR, key + ".jpg")
    if os.path.exists(p):
        return p
    with _LOCK:
        if os.path.exists(p):
            return p
        try:
            r = requests.get("https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi", headers=UA, timeout=40, params={
                "SERVICE": "WMS", "REQUEST": "GetMap", "VERSION": "1.1.1", "LAYERS": "BlueMarble_ShadedRelief_Bathymetry", "STYLES": "",
                "FORMAT": "image/jpeg", "SRS": "EPSG:4326", "BBOX": f"{lon0},{lat0},{lon1},{lat1}", "WIDTH": w, "HEIGHT": h})
            if r.ok and r.headers.get("content-type", "").startswith("image/") and len(r.content) > 4000:
                with open(p, "wb") as fh:
                    fh.write(r.content)
                return p
            print("GIBS indisponible :", r.status_code, r.text[:120], flush=True)
        except Exception as e:  # noqa
            print("GIBS indisponible :", e, flush=True)
        # repli : la carte du monde intégrée (moins détaillée)
        from PIL import Image
        im = Image.open(os.path.join(HERE, "static", "earth.jpg"))
        W, H = im.size
        box = (int((lon0 + 180) / 360 * W), int((90 - lat1) / 180 * H), int((lon1 + 180) / 360 * W), int((90 - lat0) / 180 * H))
        im.crop(box).resize((w, h), Image.LANCZOS).save(p, "JPEG", quality=85)
        return p
