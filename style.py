"""Styles de montage : Lumina étudie 1 à 3 vidéos (ou une chaîne YouTube) et en retire la FORME du montage —
rythme des coupes, couleurs, sous-titres, types d'images, cartes, dates et chiffres à l'écran — jamais les images ni les mots."""
import base64
import io
import json
import os
import re
import subprocess

import numpy as np

import ai
import gemini
import resources
import sourcing
import ytools

STYLE_PROMPT = """Ces images sont des vignettes d'une vidéo YouTube, numérotées, dans l'ordre du temps (une case ≈ un moment de la vidéo).
Pour CHAQUE numéro, dis ce qu'on voit, pour comprendre le STYLE DE MONTAGE :
- "type" : un seul parmi "action" (vraie vidéo filmée d'un événement), "archive" (photo ou film d'époque, document, tableau ancien),
  "stock" (illustration générique : paysage, ambiance, gestes), "carte" (carte géographique), "graphique" (texte animé, chiffre, infographie, schéma, frise),
  "visage" (présentateur face caméra), "3d" (scène 3D / reconstitution), "autre" ;
- "texte" : true s'il y a un texte incrusté en plus des sous-titres (titre, date, chiffre, nom) ;
- "date" : true si c'est une étiquette de date ou de lieu ;
- "st" : sous-titres de la voix visibles ? "" si non, sinon "bas", "milieu" ou "haut" ;
- "stmaj" : sous-titres en MAJUSCULES ? true/false ; "stcoul" : couleur dominante des sous-titres ("blanc", "jaune", "autre") ; "stboite" : sous-titre sur un fond ou une boîte ? true/false ;
- "nb" : image en noir et blanc ou sépia ? true/false.
Réponds uniquement en JSON : {"cases": [{"n": 1, "type": "archive", "texte": false, "date": false, "st": "bas", "stmaj": true, "stcoul": "jaune", "stboite": false, "nb": false}]}"""


class _Quiet:
    def step(self, *a, **k):
        pass


def _cuts(path):
    """Nombre de coupes franches et de fondus dans un extrait (détection de changement de plan par ffmpeg)."""
    p = subprocess.run(["ffmpeg", "-hide_banner", "-i", path, "-vf", "scale=320:-2,select='gt(scene,0.08)',metadata=print:file=-", "-an", "-f", "null", "-"],
                       capture_output=True, text=True, timeout=300)
    scores = [float(m) for m in re.findall(r"lavfi\.scene_score=([0-9.]+)", p.stdout + p.stderr)]
    hard = [s for s in scores if s >= 0.2]
    soft = [s for s in scores if 0.1 <= s < 0.2]
    return len(hard), len(soft)


def _colors(path):
    """Couleurs moyennes d'un extrait : luminosité, contraste, saturation, chaleur."""
    from PIL import Image
    p = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", path, "-vf", "fps=1/3,scale=160:90", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                       capture_output=True, timeout=300)
    raw = np.frombuffer(p.stdout, dtype=np.uint8)
    if raw.size < 160 * 90 * 3:
        return None
    fr = raw[: raw.size // (160 * 90 * 3) * 160 * 90 * 3].reshape(-1, 90, 160, 3).astype(np.float32)
    r, g, b = fr[..., 0], fr[..., 1], fr[..., 2]
    mx, mn = fr.max(axis=3), fr.min(axis=3)
    sat = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1), 0)
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    return {"lum": float(lum.mean()), "contrast": float(lum.std()), "sat": float(sat.mean()), "warm": float((r - b).mean())}


def _grade(c):
    """La couleur Lumina la plus proche de ce qu'on mesure."""
    if not c:
        return "cinema"
    if c["sat"] < 0.12:
        return "sepia" if c["warm"] > 6 else "dramatique"
    if c["warm"] > 18 and c["sat"] > 0.3:
        return "or"
    if c["warm"] > 9:
        return "chaud"
    if c["warm"] < -6:
        return "nuit"
    if c["contrast"] > 62 or c["sat"] > 0.42:
        return "signature"
    return "cinema"


def _sheet(tiles, start):
    return sourcing._sheet(tiles, start)


def _vision(keys, url):
    if getattr(keys, "gemini", ""):
        try:
            return gemini.generate(keys.gemini, STYLE_PROMPT, [url], max_tokens=6000, tries=4, list_key="cases")
        except Exception as e:  # noqa
            print("Gemini indisponible (style) :", e, flush=True)
    if keys.groq:
        return ai.vision(keys.groq, [url], STYLE_PROMPT, max_tokens=2500)
    return {}


def analyse(job, urls, keys, pdir):
    """urls : 1 à 3 liens de vidéos, ou un lien de chaîne. Renvoie la fiche du style."""
    urls = [u.strip() for u in urls or [] if u and u.strip()][:6]
    if not urls:
        raise RuntimeError("Colle au moins un lien de vidéo ou de chaîne YouTube.")
    videos = []
    for u in urls:
        if re.search(r"youtube\.com/(@|c/|channel/|user/)", u) and not re.search(r"watch\?|shorts/|youtu\.be/", u):
            job.step(0.03, "Lecture de la chaîne…")
            ch = ytools.fetch_channel(u, limit=60)
            vids = sorted([v for v in ch["videos"] if 180 <= (v.get("duration") or 0) <= 3600], key=lambda v: -v["views"])[:3]
            videos += [{"url": f"https://www.youtube.com/watch?v={v['id']}", "title": v["title"]} for v in vids]
        else:
            videos.append({"url": u, "title": ""})
    videos = videos[:3]
    if not videos:
        raise RuntimeError("Aucune vidéo longue trouvée sur cette chaîne.")
    os.makedirs(pdir, exist_ok=True)
    stats = {"hard": 0, "soft": 0, "secs": 0.0, "cols": [], "cases": [], "titles": [], "dur": 0.0}
    for n, v in enumerate(videos):
        base = 0.05 + 0.9 * n / len(videos)
        span = 0.9 / len(videos)
        job.step(base, f"Vidéo {n + 1}/{len(videos)} : lecture…")
        lid = f"st{n}{abs(hash(v['url'])) % 10 ** 6:06d}"[:8]
        meta = resources.link_info(_Quiet(), pdir, lid, v["url"])
        stats["titles"].append(meta.get("title") or v["title"])
        D = float(meta.get("duration") or 0)
        stats["dur"] += D
        # 3 extraits de 40 s en basse qualité : on compte les coupes et on mesure les couleurs
        for j, at in enumerate((0.18, 0.5, 0.78)):
            job.step(base + span * (0.1 + 0.25 * j), f"Vidéo {n + 1}/{len(videos)} : je compte les coupes ({j + 1}/3)…")
            out = os.path.join(pdir, f"{lid}_{j}.mp4")
            try:
                resources.youtube_section(pdir, lid, max(5.0, D * at), 40.0, out, height=360)
                h, s = _cuts(out)
                stats["hard"] += h
                stats["soft"] += s
                stats["secs"] += 40.0
                c = _colors(out)
                if c:
                    stats["cols"].append(c)
            except Exception as e:  # noqa
                print("Extrait impossible :", str(e)[:160], flush=True)
        # l'IA regarde 16 moments répartis sur la vidéo
        job.step(base + span * 0.85, f"Vidéo {n + 1}/{len(videos)} : l'IA regarde le style…")
        tiles = sourcing._tiles(pdir, lid, meta)
        pick = tiles if len(tiles) <= 16 else [tiles[int(i * len(tiles) / 16)] for i in range(16)]
        if pick and (keys.groq or getattr(keys, "gemini", "")):
            try:
                res = _vision(keys, _sheet(pick, 1))
                stats["cases"] += [c for c in ((res.get("cases") if isinstance(res, dict) else res) or []) if isinstance(c, dict)]
            except Exception as e:  # noqa
                print("Vision (style) impossible :", e, flush=True)
    return summarize(stats, videos)


def summarize(st, videos):
    secs = st["secs"] or 1
    cuts = st["hard"] + st["soft"]
    shot = round(max(1.5, min(15.0, secs / max(1, cuts))), 1) if cuts else 6.0
    cases = st["cases"]
    tot = max(1, len(cases))
    mix = {}
    for c in cases:
        t = str(c.get("type") or "autre")
        mix[t] = mix.get(t, 0) + 1
    mix = {k: round(100 * v / tot) for k, v in sorted(mix.items(), key=lambda x: -x[1])}
    stc = [c for c in cases if c.get("st")]
    subs_on = len(stc) >= tot * 0.35
    pos = max(("bas", "milieu", "haut"), key=lambda p: sum(1 for c in stc if c.get("st") == p)) if stc else "bas"
    maj = sum(1 for c in stc if c.get("stmaj")) > len(stc) / 2 if stc else False
    jaune = sum(1 for c in stc if c.get("stcoul") == "jaune") > len(stc) / 3 if stc else False
    boite = sum(1 for c in stc if c.get("stboite")) > len(stc) / 2 if stc else False
    sub = "s_box" if boite and maj else "s_documentaire" if boite else "s_karaoke" if jaune and maj else "s_impact" if maj else "s_minimal"
    mins = max(1.0, (st["dur"] or 600) / 60)
    per = lambda key: sum(1 for c in cases if c.get(key))  # noqa
    col = {k: round(float(np.mean([c[k] for c in st["cols"]])), 2) for k in ("lum", "contrast", "sat", "warm")} if st["cols"] else None
    bw = sum(1 for c in cases if c.get("nb")) / tot
    grade = "sepia" if bw > 0.45 else _grade(col)
    # fréquence des éléments à l'écran, rapportée à la durée de la vidéo
    share = lambda k: mix.get(k, 0) / 100  # noqa
    fiche = {
        "titles": [t for t in st["titles"] if t][:3], "urls": [v["url"] for v in videos],
        "rythme": shot, "coupes_min": round(60 * cuts / secs, 1), "fondus": round(100 * st["soft"] / max(1, cuts)),
        "grade": grade, "couleurs": col,
        "subs": subs_on, "sub": sub, "subpos": pos if subs_on else "",
        "mix": mix,
        "cartes_min": round(share("carte") * 60 / shot, 2), "graphiques_min": round(share("graphique") * 60 / shot, 2),
        "dates": per("date") >= 2,
        "textes": round(100 * per("texte") / tot),
    }
    fiche["resume"] = resume(fiche)
    return fiche


LABEL = {"action": "vidéos réelles", "archive": "archives", "stock": "images d'ambiance", "carte": "cartes", "graphique": "textes et chiffres animés",
         "visage": "face caméra", "3d": "scènes 3D", "autre": "autres"}


def resume(f):
    parts = [f"un plan toutes les {str(f['rythme']).replace('.', ',')} s"]
    mix = ", ".join(f"{v} % {LABEL.get(k, k)}" for k, v in list(f["mix"].items())[:4] if v >= 5)
    if mix:
        parts.append(mix)
    if f["dates"]:
        parts.append("étiquettes de dates")
    parts.append({"sepia": "couleurs sépia / noir et blanc", "chaud": "couleurs chaudes", "or": "couleurs dorées", "nuit": "couleurs froides",
                  "dramatique": "couleurs sombres et contrastées", "signature": "couleurs vives et contrastées", "cinema": "couleurs cinéma"}.get(f["grade"], f["grade"]))
    parts.append("sous-titres " + ("en bas" if f["subpos"] == "bas" else "au milieu" if f["subpos"] == "milieu" else "en haut") if f["subs"] else "sans sous-titres")
    if f["fondus"] >= 50:
        parts.append("beaucoup de fondus")
    return " · ".join(parts)


def context(f):
    """Ce que l'IA doit viser pour monter « dans ce style » (choix des images et animations)."""
    if not f:
        return ""
    mix = ", ".join(f"{v} % de {LABEL.get(k, k)}" for k, v in (f.get("mix") or {}).items() if v >= 5)
    out = [f"STYLE DE MONTAGE À REPRODUIRE (seulement la forme) : un plan toutes les {f.get('rythme')} s environ"]
    if mix:
        out.append(f"proportions d'images visées : {mix}")
    if f.get("cartes_min"):
        out.append(f"environ {f['cartes_min']} carte(s) par minute")
    if f.get("graphiques_min"):
        out.append(f"environ {f['graphiques_min']} texte(s) ou chiffre(s) animé(s) par minute")
    if f.get("dates"):
        out.append("des étiquettes de date ou de lieu dès qu'une date est citée")
    return "\n" + " ; ".join(out) + "."
