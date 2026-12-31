"""Le moteur de Lumina : audio → moments → scènes → vidéo complète."""
import hashlib
import json
import math
import os
import random
import re
import unicodedata
import shutil
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeout

import requests

import ai
import overlays
import sfx
import resources
import stock
from common import BASE, LOCAL, Cancelled, duration, fmt_time, load_json, run, save_json
from presets import GRADES, PRESETS, niche_of
from textprep import split_sentences

FPS = 25


# ---------------------------------------------------------------------------
# Projets
# ---------------------------------------------------------------------------

def project_dir(pid):
    if not re.fullmatch(r"[a-f0-9]{12}", pid or ""):
        raise FileNotFoundError("Projet introuvable")
    return os.path.join(BASE, "p_" + pid)


def final_path(pid, for_write=False, need_mb=0):
    """Où est (ou sera) la vidéo finie. Sur le disque permanent quand il existe : elle survit aux redémarrages."""
    import sync
    local = os.path.join(project_dir(pid), "final.mp4")
    if sync.PERSISTENT:
        fd = os.path.join(sync.SYNC_DIR, "finals")
        keep = os.path.join(fd, pid + ".mp4")
        if not for_write:
            return keep if os.path.exists(keep) else local
        os.makedirs(fd, exist_ok=True)
        # on garde seulement les 2 dernières vidéos finies, pour laisser la place
        olds = sorted((os.path.join(fd, x) for x in os.listdir(fd) if x.endswith(".mp4") and x != pid + ".mp4"),
                      key=os.path.getmtime, reverse=True)
        for o in olds[1:]:
            try:
                os.remove(o)
            except OSError:
                pass
        try:
            free = shutil.disk_usage(fd).free / 1e6
        except OSError:
            free = 0
        if free > need_mb + 300:
            return keep
    return local


def load_project(pid):
    p = os.path.join(project_dir(pid), "project.json")
    if not os.path.exists(p):
        # projet effacé du dossier temporaire (redémarrage) : on le remet à partir de sa copie permanente
        import sync
        with _SAVE_LOCK:
            if not os.path.exists(p):
                data = sync.restore_project(pid, project_dir(pid))
                if data:
                    save_json(p, data)
        if not os.path.exists(p):
            raise FileNotFoundError("Projet introuvable (le serveur a peut-être redémarré).")
    return load_json(p)


_SAVE_LOCK = threading.Lock()


def save_project(proj):
    with _SAVE_LOCK:
        save_json(os.path.join(project_dir(proj["id"]), "project.json"), proj)
    if not LOCAL:
        import sync
        sync.mirror_project(proj)


def new_project():
    pid = uuid.uuid4().hex[:12]
    os.makedirs(project_dir(pid), exist_ok=True)
    return pid


# ---------------------------------------------------------------------------
# 1. Le minutage du texte
# ---------------------------------------------------------------------------

def speech_bounds(path, total):
    """Début et fin de la parole (on ignore les silences du début et de la fin)."""
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-i", path, "-af", "silencedetect=n=-38dB:d=0.5",
                            "-f", "null", "-"], capture_output=True, text=True, timeout=900)
        starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", r.stderr)]
        ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
        lead = ends[0] if starts and starts[0] < 0.05 and ends else 0.0
        tail = total - starts[-1] if starts and (len(ends) < len(starts)) else 0.0
        return min(lead, total * 0.2), min(max(tail, 0.0), total * 0.2)
    except Exception:
        return 0.0, 0.0


def segments_from_script(script, total, lead=0.0, tail=0.0):
    """Répartit les phrases du texte sur la durée de l'audio, au prorata de leur longueur."""
    paras = [re.sub(r"\s+", " ", p).strip() for p in re.split(r"\n\s*\n|\n", script or "") if p.strip()]
    sents = []
    for p in paras:
        sents += split_sentences(p)
    sents = [s for s in sents if s.strip()]
    if not sents:
        return []
    span = max(1.0, total - lead - tail)
    weights = [len(s) + 12 for s in sents]  # +12 : petite pause par phrase
    tw = float(sum(weights))
    out, t = [], lead
    for s, w in zip(sents, weights):
        d = span * w / tw
        out.append({"start": t, "end": t + d, "text": s})
        t += d
    return out


def transcribe_long(key, path, workdir, job=None, language=None, base_progress=0.0, span=0.2, words=None):
    """Transcrit un long audio en morceaux de 20 min (limite de taille Groq)."""
    os.makedirs(workdir, exist_ok=True)
    total = duration(path)
    piece = 1200.0
    n = max(1, math.ceil(total / piece))
    segs, texts = [], []
    for i in range(n):
        if job:
            job.step(base_progress + span * i / n, f"Écoute de l'audio ({i + 1}/{n})…")
        part = os.path.join(workdir, f"stt_{i}.mp3")
        run(["ffmpeg", "-y", "-ss", str(i * piece), "-t", str(piece), "-i", path, "-vn", "-ac", "1",
             "-ar", "16000", "-b:a", "40k", part])
        if words is not None:
            text, ss, ws = ai.transcribe(key, part, language=language, words=True)
            words.extend({"w": w["w"], "s": round(w["s"] + i * piece, 2), "e": round(w["e"] + i * piece, 2)} for w in ws)
        else:
            text, ss = ai.transcribe(key, part, language=language)
        texts.append(text)
        for s in ss:
            segs.append({"start": s["start"] + i * piece, "end": s["end"] + i * piece, "text": s["text"]})
        os.remove(part)
    return " ".join(texts), segs


# ---------------------------------------------------------------------------
# 2. Les moments (blocs d'environ 1 min 30) et leurs images
# ---------------------------------------------------------------------------

def make_blocks(segments, total, block_sec=90.0):
    if not segments:
        n = max(1, round(total / block_sec))
        step = total / n
        return [{"start": i * step, "end": (i + 1) * step, "text": ""} for i in range(n)]
    blocks, cur = [], None
    for s in segments:
        if cur is None:
            cur = {"start": 0.0, "end": s["end"], "text": s["text"]}
        elif s["start"] - cur["start"] >= block_sec:
            cur["end"] = s["start"]
            blocks.append(cur)
            cur = {"start": s["start"], "end": s["end"], "text": s["text"]}
        else:
            cur["end"] = s["end"]
            cur["text"] += " " + s["text"]
    if cur:
        blocks.append(cur)
    blocks[-1]["end"] = total
    # dernier bloc trop court : on le colle au précédent
    if len(blocks) > 1 and blocks[-1]["end"] - blocks[-1]["start"] < block_sec * 0.35:
        last = blocks.pop()
        blocks[-1]["end"] = last["end"]
        blocks[-1]["text"] += " " + last["text"]
    return blocks


RULES = {
    "christianisme": ("Choisis des plans splendides, propres et apaisants, vraiment beaux à regarder : vues aériennes au drone "
                      "(montagnes, mers, forêts, cascades, vallées, champs, nuages), nature grandiose, lumière dorée, rayons de soleil, "
                      "ciels et timelapses, plans lents et stables. Dans les recherches, ajoute souvent « aerial », « drone » ou « cinematic ». "
                      "Jamais de visages de personnages bibliques, jamais de texte à l'écran, rien d'une autre religion, rien de violent ou de sombre gratuit."),
    "islam": ("Respect total de la sensibilité musulmane : jamais de représentation de prophètes, d'anges ou de personnages sacrés, "
              "pas de visages en gros plan, pas de femmes non voilées, pas de musique ni d'instruments à l'image, rien d'une autre religion "
              "(pas de croix, d'église, de statue), pas d'alcool, jamais de texte à l'écran. Privilégie la nature, le désert, le ciel, l'eau, "
              "la lumière, l'architecture islamique, les lanternes, les mains en invocation."),
}
RULES["football"] = "Images de football uniquement : stades, ballons, supporters, terrains, entraînements. Pas de texte à l'écran."
RULES["devperso"] = ("Images réalistes, inspirantes et élégantes : personnes au travail, en entraînement, en réflexion, villes, bureaux, "
                     "nature, routes, sommets. Rien de religieux, rien de vulgaire, jamais de texte à l'écran.")
RULES["astro"] = ("Images cosmiques et mystérieuses : ciel étoilé, galaxies, lune, planètes, constellations, lumière dorée, bougies, "
                  "nature au crépuscule. Rien de religieux, rien d'effrayant ni de démoniaque, jamais de texte à l'écran.")
RULES["cinema"] = ("Vidéo d'analyse de films et séries : en priorité les VRAIES images de l'œuvre dont parle la voix (bande-annonce officielle, "
                    "scène, personnage, affiche, coulisses du tournage) ; sinon des plans d'ambiance cinéma (salle, projecteur, plateau). "
                    "Jamais de vidéos de réaction, de critiques d'autres youtubeurs, de tutoriels ni de jeux vidéo. Rien de vulgaire.")
RULES["general"] = ("Images réalistes en lien direct avec ce qui est raconté : lieux, époques, personnes, objets, ambiances. "
                    "Rien de vulgaire, jamais de texte à l'écran.")
KIND = {"general": "documentaire (récit)", "christianisme": "chrétienne", "islam": "islamique", "football": "football", "devperso": "de développement personnel et de motivation", "astro": "d'astrologie et de numérologie", "cinema": "d'analyse de films et de séries (décryptage, critique, détails cachés)"}

PLAN_PROMPT = """Tu prépares les images d'une vidéo YouTube {kind} « faceless » ({style}).
Ambiance générale : {mood}.
La vidéo est découpée en moments. Pour CHAQUE moment, donne :
- "titre" : un titre de chapitre YouTube en français, court (3 à 6 mots), qui donne envie, sans emoji ;
- "requetes" : 4 recherches EN ANGLAIS pour trouver des vidéos d'illustration sur Pexels/Pixabay.
Règles des recherches : 2 à 4 mots, des choses concrètes et filmables (paysages, lumière, ciel, eau, nature…), qui traduisent
l'ÉMOTION du passage plutôt que les mots. {rules}
Varie les recherches d'un moment à l'autre pour que la vidéo ne se répète pas.
Réponds en JSON : {{"moments": [{{"n": 1, "titre": "...", "requetes": ["...", "...", "...", "..."]}}, ...]}}

Moments :
{moments}"""


def chaine_context(options):
    """Ce que la chaîne de l'utilisateur dit d'elle-même : sujet et consignes, ajoutés aux demandes faites à l'IA."""
    o = options or {}
    out = []
    if (o.get("sujet") or "").strip():
        out.append(f"Sujet de la chaîne : {o['sujet'].strip()[:300]}")
    if (o.get("consignes") or "").strip():
        out.append(f"Consignes du créateur (à respecter) : {o['consignes'].strip()[:800]}")
    if o.get("style"):
        import style
        out.append(style.context(o["style"]).strip())
    return ("\n" + "\n".join(out)) if out else ""


def plan_blocks(blocks, preset, keys, job=None, p0=0.1, span=0.15, ctx=""):
    p = PRESETS.get(preset) or PRESETS["matin"]
    base = p["queries"]
    if not (keys.groq or keys.gemini or getattr(keys, "claude", "")) or not any(b["text"].strip() for b in blocks):
        for i, b in enumerate(blocks):
            b["title"] = f"Partie {i + 1}"
            b["queries"] = [base[(i * 3 + k) % len(base)] for k in range(4)]
        return blocks
    batch = 8
    for start in range(0, len(blocks), batch):
        group = blocks[start:start + batch]
        if job:
            job.step(p0 + span * start / len(blocks), f"L'IA choisit les images ({start + 1}–{start + len(group)} sur {len(blocks)} moments)…")
        txt = "\n".join(f"Moment {j + 1} ({fmt_time(b['start'])}) : {b['text'][:900]}" for j, b in enumerate(group))
        try:
            niche = niche_of(preset)
            import brain
            res = brain.ask_json(keys, PLAN_PROMPT.format(
                kind=KIND.get(niche, "chrétienne"), rules=RULES.get(niche, RULES["christianisme"]),
                style=p["label"], mood=p["mood"], moments=txt) + ctx, max_tokens=2500,
                temperature=0.6, job=job, list_key="moments", what="Choix des images")
            items = res.get("moments") if isinstance(res, dict) else res
        except Exception as e:  # noqa
            print("Plan IA impossible :", e, flush=True)
            items = []
        for j, b in enumerate(group):
            it = items[j] if isinstance(items, list) and j < len(items) and isinstance(items[j], dict) else {}
            qs = [q.strip() for q in (it.get("requetes") or it.get("queries") or []) if isinstance(q, str) and q.strip()]
            i = start + j
            b["title"] = (it.get("titre") or it.get("title") or f"Partie {i + 1}").strip()[:70]
            b["queries"] = (qs + [base[(i * 3 + k) % len(base)] for k in range(4)])[:5]
    return blocks


# ---------------------------------------------------------------------------
# 3. Les scènes et le choix des clips
# ---------------------------------------------------------------------------

def frame(t):
    return round(t * FPS) / FPS


def make_scenes(blocks, rythme=9.0, seed=7):
    rnd = random.Random(seed)
    scenes = []
    for bi, b in enumerate(blocks):
        t, end = b["start"], b["end"]
        while end - t > 0.01:
            d = rythme * rnd.uniform(0.8, 1.2)
            if end - (t + d) < rythme * 0.5:
                d = end - t
            scenes.append({"i": len(scenes), "block": bi, "start": frame(t), "end": frame(t + d)})
            t += d
    if scenes:
        scenes[0]["start"] = 0.0
        scenes[-1]["end"] = frame(blocks[-1]["end"])
        for a, b in zip(scenes, scenes[1:]):
            a["end"] = b["start"]
    return [s for s in scenes if s["end"] - s["start"] >= 1.0 / FPS * 3]


def assign_clips(proj, keys, job=None, p0=0.3, span=0.65):
    blocks, scenes = proj["blocks"], proj["scenes"]
    sources = proj["options"].get("sources") or ["pexels", "pixabay"]
    preset = PRESETS.get(proj["preset"]) or PRESETS["matin"]
    cands = proj.setdefault("cands", {})
    used = {}
    rnd = random.Random(11)
    errors = []

    def fetch(q):
        try:
            res = stock.search(q, keys, sources, niche=niche_of(proj["preset"]))
        except stock.StockError as e:
            errors.append(str(e))
            return []
        for c in res:
            cands[c["key"]] = c
        return res

    generic_pool = []
    for bi, b in enumerate(blocks):
        if job:
            job.step(p0 + span * bi / max(1, len(blocks)), f"Recherche des vidéos ({bi + 1}/{len(blocks)} moments)…")
        lists = [(q, fetch(q)) for q in b.get("queries") or []]
        # mélange round-robin entre les recherches du moment
        pool, k = [], 0
        while any(k < len(l) for _, l in lists):
            for q, l in lists:
                if k < len(l):
                    pool.append((q, l[k]))
            k += 1
        for s in [s for s in scenes if s["block"] == bi]:
            need = s["end"] - s["start"]
            pick = None
            for q, c in pool:
                if c["key"] not in used and c["dur"] >= need + 0.4:
                    pick = (q, c)
                    break
            if not pick:
                for q, c in pool:
                    if c["key"] not in used:
                        pick = (q, c)
                        break
            if not pick:
                if not generic_pool:
                    for q in rnd.sample(preset["queries"], len(preset["queries"])):
                        generic_pool += [(q, c) for c in fetch(q)]
                fresh = [(q, c) for q, c in generic_pool if c["key"] not in used]
                if fresh:
                    pick = fresh[0]
                elif pool or generic_pool:
                    allc = pool + generic_pool
                    pick = min(allc, key=lambda qc: used.get(qc[1]["key"], 0))
            if not pick:
                s["query"], s["clip"], s["alts"] = "", None, []
                continue
            q, c = pick
            used[c["key"]] = used.get(c["key"], 0) + 1
            s["query"], s["clip"] = q, c["key"]
            s["alts"] = [x["key"] for _, x in pool if x["key"] not in used][:8]
    if not any(s.get("clip") for s in scenes):
        raise RuntimeError(errors[0] if errors else "Aucune vidéo trouvée. Ajoute tes clés Pexels / Pixabay dans Réglages.")
    # on ne garde que les vidéos utiles pour alléger le projet
    keep = set()
    for s in scenes:
        if s.get("clip"):
            keep.add(s["clip"])
        keep.update(s.get("alts") or [])
    proj["cands"] = {k: v for k, v in cands.items() if k in keep}
    proj["warnings"] = sorted(set(errors))[:3]
    return proj


def storyboard(proj):
    c = proj.get("cands", {})
    return {
        "id": proj["id"], "duration": proj["duration"], "preset": proj["preset"], "title": proj.get("title", ""),
        "niche": niche_of(proj["preset"]),
        "options": proj["options"], "source_text": proj.get("source_text", ""),
        "warnings": proj.get("warnings", []), "has_final": bool(proj.get("has_final")) or os.path.exists(final_path(proj["id"])),
        "blocks": [{"start": b["start"], "end": b["end"], "title": b.get("title", ""),
                    "queries": b.get("queries", [])} for b in proj["blocks"]],
        "scenes": [{"i": s["i"], "block": s["block"], "start": s["start"], "end": s["end"],
                    "query": s.get("query", ""), "fx": s.get("fx", ""), "tr": s.get("tr", ""), "st": s.get("st"), "slow": s.get("slow"),
                    "clip": cand_public(c[s["clip"]]) if s.get("clip") in c else None,
                    "alts": [cand_public(c[k]) for k in s.get("alts") or [] if k in c]}
                   for s in proj["scenes"]],
        "mode": proj.get("mode", "stock"),
        "resources": (proj.get("manifest") or {}).get("resources", []),
        "chapters": chapters(proj),
        "overlays": project_overlays(proj),
        "has_quotes": "quotes" in proj,
        "has_words": bool(proj.get("words")),
        "parts_note": proj.get("parts_note", ""),
        "credits": proj.get("credits", []),
        "journal": (proj.get("journal") or [])[-60:],
    }


WEB_SRC = ("youtube", "wiki", "openverse", "brave")


def cand_public(c):
    if c.get("src") in WEB_SRC:
        return {k: c.get(k) for k in ("key", "src", "kind", "dur", "w", "h", "thumb", "page", "author", "license", "name", "d", "logo", "t")} | {"preview": ""}
    return resources.public(c) if c.get("src") == "mine" else stock.public(c)


def project_overlays(proj):
    refs = overlays.detect_refs(proj.get("segments") or [], niche_of(proj["preset"]))
    kin = proj.get("kin") or []
    items = overlays.merge(refs + list(proj.get("gfx") or []), (proj.get("quotes") or []) + (proj.get("spots") or []) + [k for k in kin if k["kind"] == "contexte"],
                           proj.get("ov_off") or [])
    items = overlays.fill_gaps(items, [k for k in kin if k["kind"] != "contexte"], proj.get("ov_off") or [])
    photos = resources.photo_index(proj)
    for it in items:  # photos rondes : les images que tu as nommées
        names = (it.get("data") or {}).get("qui")
        if names is not None:
            names = names if isinstance(names, list) else [names] if names else []
            it["photos"] = [p for p in (photos.get(resources.name_key(n)) for n in names) if p]
    for it in items:  # l'habillage suit le type de vidéo choisi
        it["theme"] = proj["preset"]
    return items


def estimate_words(segs):
    """Sans transcription : on répartit les mots de chaque phrase selon leur longueur."""
    out = []
    for sg in segs or []:
        ws = (sg.get("text") or "").split()
        if not ws:
            continue
        tot = sum(len(w) + 1 for w in ws)
        t, d = sg["start"], max(0.2, sg["end"] - sg["start"])
        for w in ws:
            dd = d * (len(w) + 1) / tot
            out.append({"w": w, "s": round(t, 2), "e": round(t + dd, 2)})
            t += dd
    return out


def _norm_w(w):
    import unicodedata
    w = unicodedata.normalize("NFD", w.lower())
    return re.sub(r"[^a-z0-9]", "", "".join(c for c in w if unicodedata.category(c) != "Mn"))


def clean_words(ws):
    """Mots de l'écoute remis dans l'ordre, sans doublons ni chevauchements (coupures entre morceaux d'audio)."""
    out = []
    for w in sorted((x for x in ws if (x.get("w") or "").strip()), key=lambda x: (x["s"], x["e"])):
        if out and w["s"] < out[-1]["e"] - 0.05:
            if _norm_w(w["w"]) == _norm_w(out[-1]["w"]):
                continue                      # même mot répété à la jonction
            w = dict(w, s=out[-1]["e"])
            if w["e"] <= w["s"]:
                w["e"] = round(w["s"] + 0.12, 2)
        out.append(w)
    return out


def align_script(script, heard):
    """Sous-titres = TON texte exact, calé sur les temps de la voix écoutée par l'IA.
    L'écoute se trompe parfois de mot : on garde ses temps, mais jamais ses mots."""
    import difflib
    sw = script.split()
    if not sw or not heard:
        return []
    a = [_norm_w(x) for x in sw]
    b = [_norm_w(w["w"]) for w in heard]
    tim = [None] * len(sw)
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                tim[i1 + k] = (heard[j1 + k]["s"], heard[j1 + k]["e"])
        elif tag == "replace":
            s0, e0 = heard[j1]["s"], heard[j2 - 1]["e"]
            n = i2 - i1
            tot = sum(len(sw[i]) + 1 for i in range(i1, i2))
            t = s0
            for i in range(i1, i2):   # même moment, réparti selon la longueur des mots
                dd = (e0 - s0) * (len(sw[i]) + 1) / tot
                tim[i] = (t, t + dd)
                t += dd
    # mots du texte jamais entendus : placés entre leurs voisins
    i = 0
    while i < len(sw):
        if tim[i] is None:
            j = i
            while j < len(sw) and tim[j] is None:
                j += 1
            s0 = tim[i - 1][1] if i > 0 else (tim[j][0] - 0.3 * (j - i) if j < len(sw) else 0.0)
            e0 = tim[j][0] if j < len(sw) else s0 + 0.3 * (j - i)
            s0 = max(0.0, s0)
            step = max(0.05, (e0 - s0) / (j - i))
            for k in range(i, j):
                tim[k] = (s0 + (k - i) * step, s0 + (k - i + 1) * step)
            i = j
        else:
            i += 1
    out, last = [], 0.0
    for w, (s0, e0) in zip(sw, tim):
        s0 = max(s0, last)
        e0 = max(e0, s0 + 0.05)
        out.append({"w": w, "s": round(s0, 2), "e": round(e0, 2)})
        last = e0
    return out


def segments_from_words(ws, max_words=28):
    """Phrases (avec leurs vrais temps) à partir des mots calés : coupe à la ponctuation forte."""
    segs, cur = [], []
    for w in ws:
        cur.append(w)
        end = re.search(r"[.!?…»]$", w["w"]) or len(cur) >= max_words
        if end:
            segs.append({"start": cur[0]["s"], "end": cur[-1]["e"], "text": " ".join(x["w"] for x in cur)})
            cur = []
    if cur:
        segs.append({"start": cur[0]["s"], "end": cur[-1]["e"], "text": " ".join(x["w"] for x in cur)})
    return segs


def make_words(job, pid, keys):
    proj = load_project(pid)
    ws = []
    if keys.groq:
        try:
            job.step(0.05, "L'IA écoute la voix pour caler chaque mot…")
            transcribe_long(keys.groq, proj["audio"], os.path.join(project_dir(pid), "tmp"), job, language="fr",
                            base_progress=0.05, span=0.9, words=ws)
        except Exception as e:  # noqa
            print("Mots impossibles :", e, flush=True)
            ws = []
    ws = clean_words(ws)
    script = (proj.get("script") or "").strip()
    if ws and script:
        try:
            al = align_script(script, ws)
            if al:
                ws = al
                job.message = "Sous-titres calés sur ton texte exact…"
        except Exception as e:  # noqa
            print("Calage du texte impossible :", e, flush=True)
    proj["words"] = ws or estimate_words(proj.get("segments"))
    proj["words_exact"] = bool(ws)
    save_project(proj)
    job.message = "Sous-titres prêts ✓"
    return {"n": len(proj["words"]), "exact": bool(ws)}


def _web_sourcing(job, pid, proj, keys, resumed=False):
    import sourcing
    niche = niche_of(proj["preset"])
    ctx = chaine_context(proj["options"])
    srcs = proj["options"].get("srcs") or ["youtube", "wiki", "openverse", "stock"]
    warn = [w for w in proj.get("warnings") or [] if "plans sans image" not in w]
    if "stock" in srcs and not (keys.pexels or keys.pixabay):
        srcs = [s for s in srcs if s != "stock"]
        if not any("Pixabay" in w for w in warn):
            warn.append("Pas de clé Pixabay/Pexels : les banques gratuites sont sautées.")
    if not (keys.groq or keys.gemini or keys.claude):
        warn.append("Sans clé Gemini ou Groq (gratuites), Lumina choisit les images avec les mots du texte. Ajoute une clé dans Réglages pour un choix plus précis.")
    proj["warnings"] = warn
    if resumed:
        done = sum(1 for s in proj["scenes"] if s.get("clip"))
        job.step(0.16, f"Reprise : {done}/{len(proj['scenes'])} plans déjà trouvés, je continue…")
    n = sourcing.run(job, proj, project_dir(pid), keys, srcs, KIND.get(niche, "documentaire"), ctx, p0=0.16, span=0.78,
                     checkpoint=lambda: save_project(proj))
    if n < len(proj["scenes"]):
        proj["warnings"].append(f"{len(proj['scenes']) - n} plans sans image : choisis-en une à la main dans le storyboard.")
    segs, total = proj.get("segments") or [], proj["duration"]
    try:
        job.step(0.99, "Choix des textes à afficher…")
        proj["quotes"] = make_cards(segs, keys, total, niche, proj["preset"])
    except Exception as e:  # noqa
        print("Phrases fortes impossibles :", e, flush=True)
    proj["kin"] = make_kin(segs, keys, total, niche, proj["options"].get("kin"))
    job.step(0.995, "Cartes, dates et chiffres animés…")
    proj["gfx"] = make_gfx(proj, keys)
    proj["prep"] = "done"
    save_project(proj)
    try:
        warm_clips(pid)   # les passages vidéo se téléchargent déjà pendant que tu regardes le storyboard
    except Exception as e:  # noqa
        print("Préparation des passages :", e, flush=True)
    job.step(1.0, f"Storyboard prêt ✓ — {len(proj['scenes'])} plans")
    return {"project": pid}


def make_cards(segs, keys, total, niche, preset=None):
    # l'IA gratuite est parfois saturée juste après la recherche des images : on réessaie avant d'abandonner
    for essai in range(3):
        try:
            if niche == "football":
                out = overlays.ai_foot_cards(segs, keys, total, preset or "decryptage")
            else:
                out = overlays.ai_quotes(segs, keys, total, niche)
            if out or not segs:
                return out
        except Exception as e:  # noqa — sans IA disponible, pas de cartes : la vidéo se fait quand même
            print("Cartes impossibles :", e, flush=True)
        time.sleep(20 * (essai + 1))
    return []


def make_gfx(proj, keys):
    """Cartes animées, dates, chiffres, icônes… selon l'option de la chaîne. En foot : cartes, grands chiffres
    et courbes en plus de l'habillage foot (au plus une par minute, pour laisser la place aux cartes foot)."""
    niche = niche_of(proj["preset"])
    on = proj["options"].get("kin")
    if on is False or (on is None and niche not in ("general", "football", "cinema")):
        return []
    try:
        import gfx
        els = gfx.plan(proj.get("segments") or [], keys, proj["duration"],
                       "de football" if niche == "football" else KIND.get(niche, "documentaire"), chaine_context(proj["options"]))
        if niche == "football":
            keep, last = [], -999.0
            for e in els:
                if e["kind"] in ("g_carte", "g_chiffre", "g_courbe") and e["t"] - last >= 60:
                    keep.append(e)
                    last = e["t"]
            els = keep
        return els
    except Exception as e:  # noqa
        print("Habillage animé impossible :", e, flush=True)
        return []


def make_kin(segs, keys, total, niche, on=None):
    """Phrases-clés, piles de chiffres et écrans d'explication : d'office en foot, sur demande pour les autres chaînes."""
    if niche not in ("football", "cinema") or not (on if on is not None else True):
        return []  # hors foot et cinéma : c'est make_gfx (cartes, dates, chiffres) qui habille la vidéo
    try:
        return overlays.ai_kinetic(segs, keys, total, kind={"football": "de football"}.get(niche, KIND.get(niche, "documentaire")))
    except Exception as e:  # noqa
        print("Phrases-clés impossibles :", e, flush=True)
        return []


def make_quotes(pid, keys):
    proj = load_project(pid)
    proj["quotes"] = make_cards(proj.get("segments") or [], keys, proj["duration"], niche_of(proj["preset"]), proj["preset"])
    proj["kin"] = make_kin(proj.get("segments") or [], keys, proj["duration"], niche_of(proj["preset"]), proj["options"].get("kin"))
    proj["gfx"] = make_gfx(proj, keys)
    save_project(proj)
    return project_overlays(proj)


def toggle_overlay(pid, oid, on):
    proj = load_project(pid)
    off = set(proj.get("ov_off") or [])
    (off.discard if on else off.add)(oid)
    proj["ov_off"] = sorted(off)
    save_project(proj)
    return project_overlays(proj)


def chapters(proj):
    blocks = proj.get("blocks") or []
    if not blocks:
        return []
    total = proj["duration"]
    target = int(min(15, max(3, round(total / 60 / 4))))
    step = max(1, round(len(blocks) / target))
    out = []
    for i in range(0, len(blocks), step):
        b = blocks[i]
        out.append({"t": 0.0 if not out else b["start"], "title": b.get("title") or f"Partie {len(out) + 1}"})
    # YouTube : au moins 10 s par chapitre
    clean = [out[0]]
    for ch in out[1:]:
        if ch["t"] - clean[-1]["t"] >= 10:
            clean.append(ch)
    return clean


# ---------------------------------------------------------------------------
# Préparation complète (tâche de fond)
# ---------------------------------------------------------------------------

def _words(t):
    t = unicodedata.normalize("NFKD", t or "").encode("ascii", "ignore").decode().lower()
    return re.findall(r"[a-z0-9]+", t)


def _locate(sample, script_words):
    """Position (0..1) d'un début de partie dans le texte complet (votes mot à mot, tolérant et rapide)."""
    sw = _words(sample)[:20]
    n = len(script_words)
    if len(sw) < 3 or not n:
        return None, 0
    idx = {}
    for p, w in enumerate(script_words):
        idx.setdefault(w, []).append(p)
    votes = {}
    for j, w in enumerate(sw):
        seen = set()
        for p in idx.get(w, ())[:400]:
            b = (p - j) // 4
            for bb in (b - 1, b, b + 1):
                if bb not in seen:
                    seen.add(bb)
                    votes[bb] = votes.get(bb, 0) + 1
    if not votes:
        return None, 0
    bb, sc = max(votes.items(), key=lambda kv: (kv[1], -kv[0]))
    return max(0, bb * 4) / n, min(1.0, sc / len(sw))


def merge_parts(job, proj, keys):
    parts = proj["parts"]
    d = project_dir(proj["id"])
    note = ""
    script = proj.get("script", "")
    if proj["options"].get("auto_order") and keys.groq and len(_words(script)) > 30:
        job.step(0.02, "L'IA écoute le début de chaque partie pour trouver l'ordre…")
        sw = [w for w in _words(script)]
        found = []
        for n, p in enumerate(parts):
            cut = os.path.join(d, f"debut_{n}.mp3")
            try:
                run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", p["path"], "-t", "25", "-ac", "1",
                     "-ar", "16000", "-b:a", "48k", cut], timeout=120)
                txt, _ = ai.transcribe(keys.groq, cut, language="fr", timestamps=False)
            except Exception as e:  # noqa
                txt = ""
                print("ordre partie", n, e, flush=True)
            pos, conf = _locate(txt, sw)
            found.append((pos, conf, n))
            job.step(0.02 + 0.03 * (n + 1) / len(parts))
        if all(f[0] is not None and f[1] >= 0.3 for f in found):
            order = [n for _, _, n in sorted(found)]
            if order != list(range(len(parts))):
                note = "L'IA a remis tes parties dans l'ordre du texte : " + ", ".join(str(n + 1) for n in order) + "."
                parts = [parts[n] for n in order]
        else:
            note = "L'IA n'a pas pu vérifier l'ordre de toutes les parties : j'ai gardé ton ordre."
    job.step(0.05, f"Assemblage des {len(parts)} parties de l'audio…")
    gap = float(proj["options"].get("gap", 0.5))
    ins, fc = [], []
    for n, p in enumerate(parts):
        ins += ["-i", p["path"]]
        fc.append(f"[{n}:a]aresample=44100,aformat=channel_layouts=mono,"
                  f"silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.08,"
                  f"apad=pad_dur={gap:.2f}[a{n}]")
    fc.append("".join(f"[a{n}]" for n in range(len(parts))) + f"concat=n={len(parts)}:v=0:a=1[out]")
    out = os.path.join(d, "voix.mp3")
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + ins +
        ["-filter_complex", ";".join(fc), "-map", "[out]", "-c:a", "libmp3lame", "-b:a", "128k", out], timeout=3600)
    proj["audio"] = out
    proj["parts_order"] = [p["name"] for p in parts]
    proj["parts_note"] = note
    for p in proj["parts"]:
        try:
            os.remove(p["path"])
        except OSError:
            pass
    proj.pop("parts", None)
    save_project(proj)
    return proj


def prepare(job, pid, keys):
    proj = load_project(pid)
    # reprise après une coupure : la recherche des images repart là où elle s'était arrêtée
    if proj.get("mode") == "web" and proj.get("prep") == "sourcing" and proj.get("scenes"):
        return _web_sourcing(job, pid, proj, keys, resumed=True)
    if proj.get("parts"):
        proj = merge_parts(job, proj, keys)
    audio = proj["audio"]
    job.step(0.02, "Lecture de l'audio…")
    total = duration(audio)
    proj["duration"] = total
    segs = proj.get("segments") or []
    if not segs and proj.get("script", "").strip():
        job.step(0.05, "Calage du texte sur l'audio…")
        al = []
        if keys.groq and proj["options"].get("transcribe", True):
            # on écoute la voix pour avoir les vrais temps, puis on y pose TON texte exact
            try:
                ws = []
                transcribe_long(keys.groq, audio, os.path.join(project_dir(pid), "tmp"), job,
                                language="fr", base_progress=0.03, span=0.1, words=ws)
                al = align_script(proj["script"], clean_words(ws))
            except Exception as e:  # noqa
                print("Écoute pour le calage impossible :", e, flush=True)
                al = []
        if al:
            proj["words"], proj["words_exact"] = al, True
            segs = segments_from_words(al)
        else:
            lead, tail = speech_bounds(audio, total)
            segs = segments_from_script(proj["script"], total, lead, tail)
    elif not segs and keys.groq and proj["options"].get("transcribe", True):
        ws = []
        _, segs = transcribe_long(keys.groq, audio, os.path.join(project_dir(pid), "tmp"), job,
                                  language="fr", base_progress=0.03, span=0.1, words=ws)
        if ws:
            proj["words"], proj["words_exact"] = clean_words(ws), True
    proj["segments"] = segs
    proj["source_text"] = " ".join(s["text"] for s in segs)[:200000]
    blocks = make_blocks(segs, total, float(proj["options"].get("block_sec", 90)))
    if proj.get("mode") == "web" and not any((x.get("text") or "").strip() for x in segs):
        # sans le texte de la voix, l'IA ne sait pas quoi chercher : on s'arrête net au lieu de chercher dans le vide
        raise ValueError("Je n'ai pas pu écouter ta voix, donc je ne sais pas quoi chercher. "
                         + ("Ajoute ta clé Groq dans Réglages (elle sert à écouter la voix), puis relance."
                            if not keys.groq else "Vérifie que ta voix off contient bien de la parole, puis relance."))
    if proj.get("mode") == "web":
        # recherche plan par plan sur YouTube, Wikimedia, Openverse, banques gratuites…
        proj["warnings"] = []
        ctx = chaine_context(proj["options"])
        proj["blocks"] = plan_blocks(blocks, proj["preset"], keys, job, p0=0.12, span=0.04, ctx=ctx)
        proj["scenes"] = make_scenes(proj["blocks"], float(proj["options"].get("rythme", 5)))
        proj["prep"] = "sourcing"
        save_project(proj)   # point de reprise : la voix est calée et les plans découpés
        return _web_sourcing(job, pid, proj, keys)
    elif proj.get("mode") == "ressources":
        niche = niche_of(proj["preset"])
        proj["warnings"] = []
        proj["blocks"] = blocks
        proj["scenes"] = make_scenes(blocks, float(proj["options"].get("rythme", 5)))
        man = proj.get("manifest") or {}
        vis = resources.analyse_sheets(job, project_dir(pid), man.get("sheets", []), niche, keys, p0=0.12, span=0.4,
                                         hints=resources.label_hints(man))
        if not vis:
            proj.setdefault("warnings", []).append("L'IA n'a pas pu regarder tes images (clé Groq ?) : elles sont placées sans tenir compte du texte.")
        proj["cands"] = resources.build_catalog(pid, man, vis)
        # passages à ne jamais montrer (pubs, écrans vides) et logos de chaîne à flouter
        try:
            empty = resources.empty_frames(project_dir(pid), man)
            proj["bad"] = resources.bad_times(man, vis, empty)
            for k in [k for k, c in proj["cands"].items() if int(k[1:] or 0) in empty]:
                proj["cands"].pop(k, None)
            logos = resources.detect_logos(project_dir(pid), man, empty) if proj["options"].get("blur", True) else {}
            for c in proj["cands"].values():
                if c["rid"] in logos:
                    c["logo"] = logos[c["rid"]]
            if logos:
                print("Logos à flouter :", logos, flush=True)
        except Exception as e:  # noqa
            print("Repérage pubs/logos impossible :", e, flush=True)
            proj["bad"] = {}
        goals = niche == "football" and proj["options"].get("goals", True)
        if goals:
            try:
                proj["events"] = resources.detect_events(job, project_dir(pid), man, vis, keys, p0=0.52, span=0.03)
                resources.tag_events(proj["cands"], proj["events"])
            except Exception as e:  # noqa
                print("Repérage des événements impossible :", e, flush=True)
        wants = resources.plan_resources(job, proj, keys, niche, p0=0.55, span=0.35)
        resources.assign(proj, wants, niche=niche, hashes=resources.frame_hashes(project_dir(pid), proj["cands"]))
        if goals:
            # plus d'ouverture « teaser » : elle remontrait plus tard la même action, et une séquence ne passe qu'une fois
            proj["spots"] = resources.spotlights(proj)
    else:
        proj["blocks"] = plan_blocks(blocks, proj["preset"], keys, job, p0=0.14, span=0.16, ctx=chaine_context(proj["options"]))
        proj["scenes"] = make_scenes(proj["blocks"], float(proj["options"].get("rythme", 9)))
        assign_clips(proj, keys, job, p0=0.32, span=0.66)
    try:
        job.step(0.99, "Choix des textes à afficher…")
        proj["quotes"] = make_cards(segs, keys, total, niche_of(proj["preset"]), proj["preset"])
    except Exception as e:  # noqa
        print("Phrases fortes impossibles :", e, flush=True)
    proj["kin"] = make_kin(segs, keys, total, niche_of(proj["preset"]), proj["options"].get("kin"))
    proj["gfx"] = make_gfx(proj, keys)
    save_project(proj)
    job.step(1.0, f"Storyboard prêt ✓ — {len(proj['scenes'])} plans")
    return {"project": pid}


def swap_clip(pid, scene_i, key):
    proj = load_project(pid)
    s = next(x for x in proj["scenes"] if x["i"] == scene_i)
    if key not in proj["cands"]:
        raise ValueError("Vidéo inconnue")
    old = s.get("clip")
    s["clip"] = key
    s.pop("st", None)
    s.pop("slow", None)
    alts = [k for k in s.get("alts") or [] if k != key]
    if old:
        alts.insert(0, old)
    s["alts"] = alts[:10]
    proj["has_final"] = False
    save_project(proj)
    return storyboard(proj)["scenes"][[x["i"] for x in proj["scenes"]].index(scene_i)]


def move_cut(pid, scene_i, t):
    """Déplace la coupe entre le plan scene_i et le plan suivant (timeline : allonger ou raccourcir un plan)."""
    proj = load_project(pid)
    L = proj["scenes"]
    k = next(n for n, x in enumerate(L) if x["i"] == scene_i)
    if k + 1 >= len(L):
        raise ValueError("Le dernier plan finit avec la voix")
    a, b = L[k], L[k + 1]
    t = max(a["start"] + 0.8, min(b["end"] - 0.8, float(t)))
    a["end"] = round(t, 3)
    b["start"] = round(t, 3)
    proj["has_final"] = False
    save_project(proj)
    sb = storyboard(proj)["scenes"]
    return {"a": sb[k], "b": sb[k + 1]}


def search_for_scene(pid, scene_i, query, keys):
    proj = load_project(pid)
    s = next(x for x in proj["scenes"] if x["i"] == scene_i)
    if proj.get("mode") == "ressources":
        s["alts"] = [k for k in resources.search(proj, query) if k != s.get("clip")]
        s["query"] = query
        save_project(proj)
        return storyboard(proj)["scenes"][[x["i"] for x in proj["scenes"]].index(scene_i)]
    if proj.get("mode") == "web":
        # nouvelle recherche dans les mêmes sources que la vidéo (images d'archives + banques gratuites)
        import sourcing
        srcs = proj["options"].get("srcs") or []
        found = []
        for src, fn in (("wiki", lambda: sourcing.search_wiki(query, 12)), ("openverse", lambda: sourcing.search_openverse(query, 12)),
                        ("stock", lambda: stock.search(query, keys, ["pexels", "pixabay"]) if (keys.pexels or keys.pixabay) else []),
                        ("brave", lambda: sourcing.search_brave(query, keys.brave) if keys.brave else [])):
            if src not in srcs:
                continue
            try:
                for c in fn()[:8]:
                    if src == "stock":
                        c.setdefault("kind", "video")
                        key = c["key"]
                        proj["cands"][key] = c
                    else:
                        key = sourcing._img_key(c)
                        proj["cands"][key] = dict(c, key=key, t=0, span=s["end"] - s["start"], rdur=0, dur=0, name=c.get("title") or query,
                                                  d=c.get("title") or query, q=4, tags=[], txt="")
                    found.append(key)
            except Exception as e:  # noqa
                print("Recherche", src, "impossible :", e, flush=True)
        s["alts"] = [k for k in found if k != s.get("clip")][:24]
        s["query"] = query
        save_project(proj)
        return storyboard(proj)["scenes"][[x["i"] for x in proj["scenes"]].index(scene_i)]
    res = stock.search(query, keys, proj["options"].get("sources") or ["pexels", "pixabay"], niche=niche_of(proj["preset"]))
    for c in res[:24]:
        proj["cands"][c["key"]] = c
    s["alts"] = [c["key"] for c in res[:24] if c["key"] != s.get("clip")]
    s["query"] = query
    save_project(proj)
    return storyboard(proj)["scenes"][[x["i"] for x in proj["scenes"]].index(scene_i)]


# ---------------------------------------------------------------------------
# 4. Le rendu
# ---------------------------------------------------------------------------

def _download(url, dest, tries=3, headers=None, max_s=150):
    last = None
    for a in range(tries):
        try:
            t0 = time.time()
            with requests.get(url, stream=True, timeout=(20, 45), headers=headers or {"User-Agent": "Mozilla/5.0 Lumina"}) as r:
                r.raise_for_status()
                with open(dest + ".part", "wb") as f:
                    for chunk in r.iter_content(1 << 16):
                        f.write(chunk)
                        if time.time() - t0 > max_s:   # téléchargement qui traîne : on passe à une autre vidéo
                            raise TimeoutError("téléchargement trop lent")
            os.replace(dest + ".part", dest)
            return dest
        except Exception as e:  # noqa
            last = e
            time.sleep(2 * (a + 1))
    raise RuntimeError(f"Téléchargement impossible : {str(last)[:120]}")


def logo_boxes(boxes):
    """Zones de logo à flouter (fractions de l'image). On écarte les bords de bandes noires (très larges et très fines)."""
    out = []
    for b in boxes or []:
        try:
            x, y, w, h = (max(0.0, min(1.0, float(v))) for v in b[:4])
        except Exception:  # noqa
            continue
        if w < 0.01 or h < 0.01 or (w > 0.2 and h < 0.07) or w * h > 0.12:
            continue
        out.append((x, y, min(w, 1 - x), min(h, 1 - y)))
    return out[:4]


def logo_prefix(boxes):
    """Floute les logos de chaîne / de télé sur l'image d'origine. Rend (filtres, étiquette de sortie)."""
    bx = logo_boxes(boxes)
    if not bx:
        return "", "[0:v]"
    n = len(bx)
    g = "[0:v]split=" + str(n + 1) + "[lg0]" + "".join(f"[lc{j}]" for j in range(n)) + ";"
    for j, (x, y, w, h) in enumerate(bx):
        g += (f"[lc{j}]crop=iw*{w:.4f}:ih*{h:.4f}:iw*{x:.4f}:ih*{y:.4f},"
              f"boxblur=luma_radius='max(2,min(w,h)/3)':luma_power=3:chroma_radius='max(1,min(cw,ch)/3)':chroma_power=3[lb{j}];")
    cur = "[lg0]"
    for j, (x, y, w, h) in enumerate(bx):
        g += f"{cur}[lb{j}]overlay=x=main_w*{x:.4f}:y=main_h*{y:.4f}[lo{j}];"
        cur = f"[lo{j}]"
    return g, cur


def scene_filter(W, H, D, i, opt, particles, prev_idx=None, T=0.0, first=False, last=False, ass=None, ovl_in=None):
    z = 1.12 if opt.get("pan", True) else 1.0
    zw, zh = int(math.ceil(W * z / 2) * 2), int(math.ceil(H * z / 2) * 2)
    if z > 1:
        mode = i % 4
        cx, cy = "(iw-ow)/2", "(ih-oh)/2"
        x = {0: f"(iw-ow)*t/{D:.3f}", 1: f"(iw-ow)*(1-t/{D:.3f})", 2: cx, 3: cx}[mode]
        y = {0: cy, 1: cy, 2: f"(ih-oh)*t/{D:.3f}", 3: f"(ih-oh)*(1-t/{D:.3f})"}[mode]
        base = f"scale={zw}:{zh}:force_original_aspect_ratio=increase:flags=bilinear,crop={W}:{H}:x='{x}':y='{y}'"
    else:
        base = f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=bilinear,crop={W}:{H}"
    chain = [base, f"fps={FPS}", "format=yuv420p"]
    g = GRADES.get(opt.get("grade") or "aucun")
    if g:
        chain.append(g)
    fi = {"leger": 0.6, "normal": 1.0, "fort": 1.45}.get(opt.get("fxlvl") or "leger", 0.6)
    if opt.get("grain", True):
        # rendu film : ombres légèrement bleutées, hautes lumières dorées, puis grain fin qui bouge
        b = 0.05 * fi
        chain.append(f"colorbalance=rs={-b * 0.5:.3f}:bs={b:.3f}:rh={b * 0.9:.3f}:gh={b * 0.35:.3f}:bh={-b * 0.8:.3f}")
        chain.append(f"noise=c0s={round(5 + 5 * fi)}:c0f=t")
    if opt.get("vignette", True):
        chain.append("vignette=angle=" + (opt.get("vig_angle") or ("PI/4" if fi > 1.2 else "PI/5")))
    if opt.get("bands"):
        bh = int(H * 0.11) // 2 * 2
        chain.append(f"drawbox=x=0:y=0:w=iw:h={bh}:color=black:t=fill,drawbox=x=0:y=ih-{bh}:w=iw:h={bh}:color=black:t=fill")
    # plus de passage au noir entre les plans : fondu enchaîné (le plan précédent se dissout dans le suivant).
    # Seuls le tout début et la toute fin de la vidéo passent par le noir.
    post = []
    if first and D > 1.2:
        post.append("fade=t=in:st=0:d=0.8")
    if last and D > 2.2:
        post.append(f"fade=t=out:st={D - 1.5:.3f}:d=1.5")
    if ass:
        # sous-titres, cartes et signature incrustés (libass)
        import cinema
        post.append(f"ass={ass}:fontsdir={cinema.FONTS}")
    post += ["format=yuv420p", "setsar=1"]
    # animations (clips transparents) posées sur l'image, sous les sous-titres
    lay = ""
    if ovl_in:
        lay = ",settb=AVTB,setpts=PTS-STARTPTS[a0];"
        for j, (idx, off, cut) in enumerate(ovl_in):
            lay += (f"[{idx}:v]format=yuva420p," + (f"trim=start={cut:.3f}," if cut > 0 else "")
                    + f"settb=AVTB,setpts=PTS-STARTPTS+{off:.3f}/TB[o{j}];"
                    f"[a{j}][o{j}]overlay=0:0:eof_action=pass:format=auto[a{j + 1}];")
        lay += f"[a{len(ovl_in)}]"
    if particles:
        op = float(opt.get("particles_opacity", 0.45))
        lp, lsrc = logo_prefix(opt.get("logo"))
        g = (lp + lsrc + ",".join(chain) + ",format=gbrp[b];"
             f"[1:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={FPS},format=gbrp[p];"
             f"[b][p]blend=all_mode=screen:all_opacity={op}" + (lay + "format=yuv420p," if lay else ",") + ",".join(post))
    else:
        lp, lsrc = logo_prefix(opt.get("logo"))
        g = lp + lsrc + ",".join(chain) + (lay if lay else ",") + ",".join(post)
    if prev_idx is None or T <= 0:
        return g + "[v]"
    # les deux morceaux doivent avoir exactement la même taille, cadence et base de temps pour le fondu
    # fondu enchaîné compatible avec toutes les versions de ffmpeg : la fin du plan d'avant (T s) est posée par-dessus
    # le début de ce plan et s'efface progressivement (pas de filtre xfade, qui refusait certaines vidéos sur le serveur)
    return (g + f",settb=AVTB,setpts=PTS-STARTPTS,fps={FPS},format=yuv420p[cur];"
            f"[{prev_idx}:v]scale={W}:{H},setsar=1,settb=AVTB,setpts=PTS-STARTPTS,fps={FPS},trim=duration={T:.3f},"
            f"format=yuva420p,fade=t=out:st=0:d={T:.3f}:alpha=1[pv];"
            f"[cur][pv]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[v]")


def encode_scene(src, src_dur, out, D, i, W, H, opt, particles=None, seed=0, prev=None, T=0.0, first=False, last=False, tail=0.0, from_start=False, ass=None,
                 ovl=None, t_start=0.0):
    """Encode un plan. Sauf le dernier, il dure D + T : sa queue (T s) sert au fondu enchaîné avec le plan suivant.
    prev = (fichier du plan précédent, sa durée utile D) : on fond sa queue dans le début de ce plan."""
    rnd = random.Random(seed * 1000 + i)
    frames = max(3, round(D * FPS))
    D = frames / FPS
    if from_start:
        # morceau déjà coupé au bon endroit (comme l'aperçu) : on part de son début
        ss = 0.0
        loop = []
    elif src_dur > D + 0.8:
        ss = rnd.uniform(0.2, max(0.2, min(src_dur - D - 0.3, src_dur * 0.5)))
        loop = []
    else:
        ss = 0.0
        loop = ["-stream_loop", "-1"]
    tail = 0 if last else tail
    frames_out = frames + round(tail * FPS)
    Dtot = frames_out / FPS
    if loop == [] and src_dur < ss + Dtot + 0.1:
        loop = ["-stream_loop", "-1"]
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + loop + ["-ss", f"{ss:.3f}", "-i", src]
    idx = 1
    if particles:
        cmd += ["-stream_loop", "-1", "-i", particles]
        idx = 2
    prev_idx = None
    if prev and T > 0:
        cmd += ["-ss", f"{prev[1]:.3f}", "-i", prev[0]]
        prev_idx = idx
        idx += 1
    ovl_in = []
    for a, b, f in ovl or []:
        if b <= t_start or a >= t_start + Dtot:
            continue
        cut = max(0.0, t_start - a)
        # décodeur libvpx : il garde la transparence des animations
        cmd += ["-c:v", "libvpx-vp9", "-i", f]
        ovl_in.append((idx, max(0.0, a - t_start), cut))
        idx += 1
    cmd += ["-filter_complex", scene_filter(W, H, Dtot, i, opt, particles, prev_idx, T, first, last, ass, ovl_in), "-map", "[v]",
            "-frames:v", str(frames_out), "-an", "-c:v", "libx264", "-preset", opt.get("x264", "veryfast"),
            "-crf", str(opt.get("crf", 22)), "-maxrate", "5M", "-bufsize", "10M",   # ~1 Go pour 30 min : fichier qui se télécharge sans casser
            "-pix_fmt", "yuv420p", "-r", str(FPS), "-g", str(FPS * 2),
            "-bf", "0", "-threads", "2", "-video_track_timescale", "25000", out]
    run(cmd, timeout=max(240, int(D * 25)))


def mix_audio(voice, music, out, total, music_vol=0.18):
    _mix(voice, music, None, total, music_vol, out)


OVR_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ovr", "render.js")
# animations qui cachent les sous-titres pendant qu'elles sont à l'écran (comme sur l'ordinateur)
OV_HIDE_SUBS = {"intro", "outro", "quote", "mot", "chapitre", "tactique", "carte", "duel", "frise", "classement", "fiche", "profil",
                "transfert", "g_carte", "g_chiffre", "g_icones", "g_egal", "g_courbe", "cle", "pile", "contexte"}
OV_TOP_SUBS = {"joueur", "info", "minute", "stat", "montant", "date"}


def overlay_clips(job, ovs, W, H, cache_dir, p0=0.02, span=0.03):
    """Dessine chaque animation en petit clip transparent (même dessin que sur l'ordinateur).
    Rend [(t0, t1, fichier)] ; une animation qui ne peut pas être dessinée est simplement sautée."""
    import hashlib
    ovs = sorted([o for o in ovs or [] if isinstance(o, dict) and o.get("on", True) is not False
                  and isinstance(o.get("t"), (int, float)) and isinstance(o.get("dur"), (int, float)) and o["dur"] > 0],
                 key=lambda o: o["t"])
    if not ovs or not os.path.exists(OVR_JS) or not shutil.which("node"):
        return []
    os.makedirs(cache_dir, exist_ok=True)
    spans, end = [], -1.0
    for n, o in enumerate(ovs):
        t0, t1 = max(float(o["t"]), end), float(o["t"]) + float(o["dur"])
        if t1 - t0 < 0.2:
            continue
        sig = hashlib.sha1(json.dumps([W, H, o, round(t0, 3), round(t1, 3), os.path.getmtime(OVR_JS),
                                       os.path.getmtime(os.path.join(os.path.dirname(OVR_JS), "..", "static", "local.js"))],
                                      sort_keys=True, default=str).encode()).hexdigest()[:16]
        spans.append({"ov": n, "t0": round(t0, 3), "t1": round(t1, 3), "out": os.path.join(cache_dir, f"ov_{sig}.webm")})
        end = t1
    todo = [c for c in spans if not (os.path.exists(c["out"]) and os.path.getsize(c["out"]) > 200)]
    if todo:
        job.step(p0, f"Dessin des animations ({len(todo)})…")
        req = {"W": W, "H": H, "fps": FPS, "overlays": ovs, "clips": todo,
               "base": f"http://127.0.0.1:{os.environ.get('PORT', '10000')}", "pw": os.environ.get("APP_PASSWORD", "")}
        try:
            proc = subprocess.Popen(["node", OVR_JS], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            proc.stdin.write(json.dumps(req))
            proc.stdin.close()
            for line in proc.stdout:
                try:
                    d = json.loads(line)
                    job.step(p0 + span * d["done"] / max(1, d["of"]), f"Dessin des animations {d['done']}/{d['of']}…")
                except Exception:  # noqa
                    pass
            err = proc.stderr.read()
            proc.wait(timeout=60)
            if err.strip():
                print("Animations :", err[-800:], flush=True)
        except Exception as e:  # noqa
            print("Animations impossibles :", e, flush=True)
    return [(c["t0"], c["t1"], c["out"], ovs[c["ov"]]) for c in spans if os.path.exists(c["out"]) and os.path.getsize(c["out"]) > 200]


def render(job, pid, opt, music_path=None, keys=None):
    proj = load_project(pid)
    d = project_dir(pid)
    work = os.path.join(d, "render")
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work, exist_ok=True)
    W, H = (1280, 720) if str(opt.get("res")) == "720" else (1920, 1080)
    if niche_of(proj.get("preset") or "") == "christianisme":
        opt = dict(opt, vignette=True, vig_angle="PI/6.5")   # prière : vignette sombre très légère, toujours présente
    scenes = sorted(proj.get("scenes") or [], key=lambda x: x["start"])
    if not scenes:
        raise RuntimeError("Aucune scène à monter.")
    cands = proj["cands"]
    total = proj["duration"]

    particles = None
    if opt.get("particles") and keys:
        job.step(0.01, "Préparation des particules dorées…")
        try:
            for q in ("golden particles black background", "gold dust particles", "bokeh particles dark"):
                res = [c for c in stock.search(q, keys, ["pexels", "pixabay"], min_w=1280) if c["dur"] >= 8]
                if res:
                    particles = _download(stock.best_file(res[0], W), os.path.join(work, "particles.mp4"))
                    break
        except Exception as e:  # noqa
            print("Particules impossibles :", e, flush=True)

    # Chaque plan est pris exactement comme dans l'aperçu (même passage, même coupe, YouTube / image / banque),
    # grâce aux mêmes petits morceaux que le montage sur l'ordinateur. Plan sans image : fond sombre.
    res = "720" if W == 1280 else "1080"
    dark = os.path.join(work, "sombre.mp4")
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c=0x0d1018:s={W}x{H}:d=12:r={FPS}",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", dark], timeout=120)

    tries_pool = ThreadPoolExecutor(max_workers=6)

    def get(sc):
        """Vidéo du plan. Si elle met trop de temps à venir (45 s), on passe tout de suite à une vidéo semblable
        du même plan (les autres choix trouvés pour la même recherche), jusqu'à 4 essais. Jamais de blocage."""
        ck = sc.get("clip")
        if not ck or not isinstance(ck, str) or ck not in cands:
            return dark, True
        n_alts = 1 + len([a for a in (sc.get("alts") or []) if a in cands])
        for alt in range(min(4, n_alts)):
            f = tries_pool.submit(clip_segment, pid, sc["i"], res, alt=alt)
            try:
                return f.result(timeout=45)[0], False
            except FuturesTimeout:
                print("Plan", sc["i"], f"vidéo n°{alt + 1} trop lente, on prend une vidéo semblable", flush=True)
            except Exception as e:  # noqa
                print("Plan", sc["i"], f"vidéo n°{alt + 1} indisponible :", str(e)[:120], flush=True)
        return dark, True

    # habillage : sous-titres, cartes centrées, signature
    import cinema
    subs_ev, cards_ev = [], []
    sub_line = None
    foot = niche_of(proj["preset"]) == "football"
    ovl_clips = []
    if opt.get("ovs"):
        import sync as _sync
        ovdir = os.path.join(_sync.SYNC_DIR, "renders", pid, "anim") if _sync.PERSISTENT else os.path.join(d, "anim")
        ovl_clips = overlay_clips(job, opt["ovs"], W, H, ovdir)
    hide = [(a, b) for a, b, _, o in ovl_clips
            if (o.get("theme") or o.get("kind") in ("cle", "pile", "contexte")) and o.get("kind") in OV_HIDE_SUBS]
    if opt.get("subs"):
        th = cinema.sub_theme(opt.get("sub_key") or "priere", opt.get("sub_size"), opt.get("sub_pos"), opt.get("sub_hi"), H > W)
        words_ = proj.get("words") or estimate_words(proj.get("segments"))
        if hide:
            words_ = [w for w in words_ if not any(a - 0.1 <= w["s"] < b for a, b in hide)]
        subs_ev = cinema.sub_events(words_, total, th, W, H)
        # bandeaux en bas (joueur, montant, stat…) : les sous-titres montent en haut pendant ce temps, comme sur l'ordinateur
        top = [(a, b) for a, b, _, o in ovl_clips if o.get("kind") in OV_TOP_SUBS]
        if top:
            cy_, ty_ = round(H * th["y"]), round(H * 0.13)
            for ev in subs_ev:
                if any(ev["t0"] < b and ev["t1"] > a for a, b in top):
                    ev["text"] = ev["text"].replace(f"\\pos({W // 2},{cy_})", f"\\pos({W // 2},{ty_})", 1)
        sub_line = cinema.sub_style_line(th, W, H)
    if (opt.get("refs") or opt.get("quotes")) and not (foot and ovl_clips):
        try:
            refs_ = overlays.detect_refs(proj.get("segments") or [], niche_of(proj["preset"]))
            off_ = set(proj.get("ov_off") or [])
            quotes_ = [q for q in (proj.get("quotes") or []) if f"quote{int(q['t'] * 10)}" not in off_]
            cards_ev = cinema.cards(refs_ + quotes_, opt.get("refs"), opt.get("quotes"))
        except Exception as e:  # noqa
            print("Cartes impossibles :", e, flush=True)
    signature = (opt.get("signature") or "").strip()[:40]

    seg_files = []
    # REPRISE : chaque plan monté est gardé (sur le disque permanent s'il existe). Si le montage s'arrête
    # (panne, redémarrage, plan qui bloque), le prochain export repart du dernier plan fait au lieu de zéro.
    import hashlib
    import sync
    segdir = os.path.join(sync.SYNC_DIR, "renders", pid) if sync.PERSISTENT else os.path.join(d, "segments")
    os.makedirs(segdir, exist_ok=True)
    look = {k: opt.get(k) for k in ("grade", "pan", "vignette", "particles", "fade", "crf", "particles_opacity", "grain", "fxlvl", "bands", "leaks", "vig_angle")}

    def scene_sig(k):
        if k < 0:
            return ""
        x = scenes[k]
        return json.dumps([x.get("clip") if isinstance(x.get("clip"), str) else "", x.get("st"), x.get("alt"),
                           round(x["end"] - x["start"], 3), x.get("fx"), x.get("slow")], sort_keys=True)
    done_before = 0
    # durée du fondu enchaîné entre deux plans (court et fluide ; jamais de passage au noir)
    XF = round(max(0.0, min(1.0, float(opt.get("fade", 0.6) or 0))) * FPS) / FPS
    t0 = time.time()
    from common import HEAVY_N
    with ThreadPoolExecutor(max_workers=max(2, min(3, HEAVY_N + 1))) as pool:
        futures = {}
        ahead = 5
        keys_, ass_txt, scene_ovl = [], [], []
        blur_on = proj["options"].get("blur", True) is not False

        def clip_logo(sc0):
            try:
                ck = sc0.get("clip")
                c = cands.get(ck) if isinstance(ck, str) else (ck if isinstance(ck, dict) else None)
                lg = (c or {}).get("logo")
                return lg if isinstance(lg, list) and lg else None
            except Exception:  # noqa — un logo mal lu ne doit jamais bloquer le montage
                return None
        for n in range(len(scenes)):
            sc_ = scenes[n]
            Dn = round((sc_["end"] - sc_["start"]) * FPS) / FPS
            w0, w1 = sc_["start"], sc_["start"] + Dn + XF + 0.1
            scene_ovl.append([(a, b, f) for a, b, f, _ in ovl_clips if a < w1 and b > w0])
            ass_txt.append(cinema.scene_ass(W, H, sc_["start"], sc_["start"] + Dn + XF + 0.1, subs_ev, cards_ev, signature, sub_line, leaks=opt.get("leaks")))
        for n in range(len(scenes)):
            raw = json.dumps(["5M", W, H, look, n, len(scenes), scene_sig(n), scene_sig(n - 1), scene_sig(n + 1) if n + 1 < len(scenes) else "", bool(particles),
                              hashlib.sha1((ass_txt[n] or "").encode()).hexdigest(), [os.path.basename(c[2]) for c in scene_ovl[n]],
                              logo_boxes(clip_logo(sc_)) if blur_on else []], sort_keys=True)
            keys_.append(hashlib.sha1(raw.encode()).hexdigest()[:16])
        cached = {n: os.path.join(segdir, f"{n:05d}_{keys_[n]}.mp4") for n in range(len(scenes))}
        have = {n for n, pth in cached.items() if os.path.exists(pth) and os.path.getsize(pth) > 1000}
        # les anciens morceaux qui ne correspondent plus (plan changé) sont jetés
        for fn in os.listdir(segdir):
            if fn.endswith(".mp4") and fn not in {os.path.basename(cached[n]) for n in have}:
                try:
                    os.remove(os.path.join(segdir, fn))
                except OSError:
                    pass
        if have:
            job.step(0.03, f"Reprise du montage : {len(have)} plans sur {len(scenes)} sont déjà faits, on continue…")
        for n, sc in enumerate(scenes):
            for k in range(n, min(len(scenes), n + ahead)):
                if k not in futures and k not in have:
                    futures[k] = pool.submit(get, scenes[k])
            if n in have:
                D = round((sc["end"] - sc["start"]) * FPS) / FPS
                last = n == len(scenes) - 1
                nD = (scenes[n + 1]["end"] - scenes[n + 1]["start"]) if not last else 0
                T = XF if (not last and D > XF + 0.3 and nD > XF + 0.3) else 0.0
                seg_files.append((cached[n], D, T))
                done_before += 1
                continue
            eta = ""
            if n - done_before >= 3:
                left = (time.time() - t0) / (n - done_before) * (len(scenes) - n)
                eta = f" — encore ~{max(1, round(left / 60))} min"
            job.step(0.03 + 0.85 * n / len(scenes), f"Montage du plan {n + 1}/{len(scenes)}{eta}")
            # un plan dont la vidéo ne vient pas ne bloque plus tout : on attend 4 min au plus, puis fond sombre
            fut, waited, skipped = futures.pop(n), 0, False
            while True:
                try:
                    src, is_dark = fut.result(timeout=10)
                    break
                except FuturesTimeout:
                    waited += 10
                    job.step(0.03 + 0.85 * n / len(scenes),
                             f"Montage du plan {n + 1}/{len(scenes)} — la vidéo tarde : Lumina passe à une vidéo semblable si besoin ({waited} s)…")
                    if waited >= 240:
                        src, is_dark, skipped = dark, True, True
                        print("Plan", n, "abandonné après 4 min d'attente", flush=True)
                        break
            out = os.path.join(work, f"seg_{n:05d}.mp4")
            D = round((sc["end"] - sc["start"]) * FPS) / FPS
            try:
                src_dur = duration(src)
            except Exception:  # noqa
                src_dur = D + 1
            last = n == len(scenes) - 1
            nD = (scenes[n + 1]["end"] - scenes[n + 1]["start"]) if not last else 0
            T = XF if (not last and D > XF + 0.3 and nD > XF + 0.3) else 0.0
            pT = seg_files[-1][2] if seg_files else 0.0
            prev = (seg_files[-1][0], seg_files[-1][1]) if seg_files and pT > 0 else None
            fallback = skipped
            ass_path = None
            if ass_txt[n]:
                ass_path = os.path.join(work, f"txt_{n:05d}.ass")
                with open(ass_path, "w", encoding="utf-8") as f:
                    f.write(ass_txt[n])
            try:
                lg = clip_logo(sc) if (blur_on and not is_dark) else None
                opt_n = dict(opt, logo=lg) if lg else opt
                encode_scene(src, src_dur, out, D, n, W, H, opt_n, particles, seed=7, prev=prev, T=pT, first=n == 0,
                             last=last, tail=T, from_start=not is_dark, ass=ass_path, ovl=scene_ovl[n], t_start=sc["start"])
            except Exception as e:  # noqa
                print("Plan", n, "1er essai raté :", str(e)[:200], flush=True)
                try:
                    # sans le fondu avec le plan d'avant (coupe franche) : la vidéo du plan est gardée
                    encode_scene(src, src_dur, out, D, n, W, H, opt_n, particles, seed=7, prev=None, T=0.0,
                                 first=n == 0, last=last, tail=T, from_start=not is_dark, ass=ass_path, ovl=scene_ovl[n], t_start=sc["start"])
                except Exception as e2:  # noqa — vidéo illisible : fond sombre, le montage continue
                    print("Plan", n, "remplacé par un fond sombre :", str(e2)[:200], flush=True)
                    fallback = True
                    encode_scene(dark, 12, out, D, n, W, H, opt, None, seed=7, prev=None, T=0.0, first=n == 0,
                                 last=last, tail=T, from_start=True, ass=ass_path, ovl=scene_ovl[n], t_start=sc["start"])
            if not fallback and not (is_dark and sc.get("clip")):
                # plan réussi : rangé pour la reprise (un plan de secours n'est pas gardé : on le retentera)
                try:
                    shutil.move(out, cached[n] + ".part")
                    os.replace(cached[n] + ".part", cached[n])
                    out = cached[n]
                except OSError:
                    pass
            seg_files.append((out, D, T))
            if src != dark and src.startswith(os.path.join(d, "clips", "seg_")):
                try:
                    os.remove(src)
                except OSError:
                    pass

    tries_pool.shutdown(wait=False, cancel_futures=True)
    lst = os.path.join(work, "list.txt")
    with open(lst, "w") as f:
        for p, D_, T_ in seg_files:
            f.write("file '" + str(p).replace("\\", "/") + "'\n")
            if T_ > 0:
                f.write(f"outpoint {D_:.3f}\n")   # la queue a déjà servi au fondu du plan suivant

    # le son d'abord (petit fichier), gardé avec les plans : une reprise n'a pas à le refaire
    job.step(0.9, "Mixage de la voix et de la musique…")
    mkey = hashlib.sha1(json.dumps([os.path.getsize(proj["audio"]), music_path and os.path.getsize(music_path),
                                    round(total, 2), opt.get("music_vol")]).encode()).hexdigest()[:10]
    mixed = os.path.join(segdir, f"audio_{mkey}.m4a")
    if not (os.path.exists(mixed) and os.path.getsize(mixed) > 1000):
        tmp = mixed + ".tmp.m4a"
        mix_audio(proj["audio"], music_path, tmp, total, float(opt.get("music_vol", 0.18)))
        os.replace(tmp, mixed)

    # une seule étape pour coller les plans et poser le son : pas de gros fichier intermédiaire
    job.step(0.95, "Assemblage final de la vidéo…")
    need = sum(os.path.getsize(p) for p, _, _ in seg_files if os.path.exists(p)) / 1e6 + 50
    final = final_path(pid, for_write=True, need_mb=need)
    part = final + ".part.mp4"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst, "-i", mixed,
         "-map", "0:v", "-map", "1:a", "-c", "copy", "-t", f"{total:.3f}", "-movflags", "+faststart", part], timeout=3600)
    os.replace(part, final)
    if os.path.getsize(final) < 10000:
        raise RuntimeError("La vidéo finale est vide : relance l'export (les plans déjà faits sont gardés).")
    shutil.rmtree(work, ignore_errors=True)
    shutil.rmtree(segdir, ignore_errors=True)   # vidéo finie : les morceaux gardés pour la reprise ne servent plus
    proj = load_project(pid)
    proj["has_final"] = True
    proj["final_info"] = {"res": f"{W}x{H}", "size": os.path.getsize(final), "secs": round(time.time() - t0)}
    save_project(proj)
    job.message = f"Terminé ✓ ({fmt_time(time.time() - t0)} de montage)"
    return {"project": pid, "size": os.path.getsize(final)}


# ---------------------------------------------------------------------------
# 5. Montage sur l'ordinateur de l'utilisateur (le serveur ne fait que découper)
# ---------------------------------------------------------------------------

_CLIP_LOCKS, _CLIP_LOCK = {}, threading.Lock()


def _probe_video(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=codec_name,pix_fmt", "-of", "default=nw=1", path], capture_output=True, text=True)
    info = dict(l.split("=", 1) for l in r.stdout.strip().splitlines() if "=" in l)
    return info.get("codec_name", ""), info.get("pix_fmt", "")


# ---- passages vidéo préparés à l'avance (pendant que tu regardes le storyboard) ----
WARM = {}            # pid -> {"done", "total", "fail", "running"}
_CLIP_LOCKS = {}
_CLIP_LOCKS_L = threading.Lock()


def _clip_lock(key):
    with _CLIP_LOCKS_L:
        return _CLIP_LOCKS.setdefault(key, threading.Lock())


def warm_clips(pid, res="1080"):
    """Télécharge en avance tous les passages YouTube / images du montage, 3 à la fois sur ton ordinateur :
    à l'export, tout est déjà là et le montage file."""
    st = WARM.get(pid)
    if st and st.get("running"):
        return st
    proj = load_project(pid)
    todo = [s["i"] for s in proj.get("scenes") or [] if s.get("clip")]
    st = WARM[pid] = {"done": 0, "total": len(todo), "fail": 0, "running": True}
    from common import HEAVY_N
    n = 3 if os.environ.get("LUMINA_LOCAL") == "1" else max(1, HEAVY_N)

    def one(i):
        try:
            clip_segment(pid, i, res)
            st["done"] += 1
        except Exception as e:  # noqa
            st["fail"] += 1
            print("Préparation du plan", i, ":", str(e)[:120], flush=True)

    def go():
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=n) as ex:
            list(ex.map(one, todo))
        st["running"] = False

    threading.Thread(target=go, daemon=True).start()
    return st


def clip_segment(pid, i, res="1080", alt=0):
    with _clip_lock((pid, i, str(res), alt)):   # deux demandes du même plan : on ne le télécharge qu'une fois
        return _clip_segment(pid, i, res, alt)


def _clip_segment(pid, i, res="1080", alt=0):
    """Renvoie un petit MP4 (H.264, sans son) avec juste le morceau utile du plan n° i.
    Le serveur ne réencode rien (sauf vidéo exotique) : c'est très léger pour lui."""
    proj = load_project(pid)
    d = project_dir(pid)
    s = next((x for x in proj["scenes"] if x["i"] == i), None)
    if not s:
        raise FileNotFoundError("Plan introuvable")
    cands = proj["cands"]
    keys = [k for k in [s.get("clip")] + list(s.get("alts") or []) if k in cands]
    if not keys:
        raise FileNotFoundError("Aucune vidéo pour ce plan")
    W = 1280 if str(res) == "720" else 1920
    if proj.get("mode") == "web":
        return _web_clip(proj, d, s, keys[alt:] + keys[:alt], W)
    if proj.get("mode") == "ressources":
        c = cands[keys[0]]
        if c.get("kind") != "youtube":
            raise ValueError("Ce plan vient d'un fichier de ton ordinateur.")
        D = s["end"] - s["start"]
        t0 = s["st"] if s.get("st") is not None and s.get("clip") == keys[0] else c["t"]
        st = max(0.0, min(t0, (c.get("rdur") or t0 + D) - D - 0.5))
        cache = os.path.join(d, "clips")
        os.makedirs(cache, exist_ok=True)
        out = os.path.join(cache, f"yt_{keys[0]}_{int(st * 10)}_{int(D * 10)}_{W}.mp4")
        if not os.path.exists(out):
            resources.youtube_section(d, c["lid"], st, D + 1.0, out, height=720 if W == 1280 else 1080)
        return out, keys[0]
    cache = os.path.join(d, "clips")
    os.makedirs(cache, exist_ok=True)
    now = time.time()
    for f in os.listdir(cache):  # ménage : on garde 6 minutes
        fp = os.path.join(cache, f)
        try:
            if now - os.path.getmtime(fp) > 360:
                os.remove(fp)
        except OSError:
            pass
    D = s["end"] - s["start"]
    last = None
    for key in (keys[alt:] + keys[:alt])[:4]:
        with _CLIP_LOCK:
            lk = _CLIP_LOCKS.setdefault(pid + key + str(W), threading.Lock())
        try:
            with lk:
                src = os.path.join(cache, f"src_{key}_{W}.mp4")
                if not os.path.exists(src):
                    _download(stock.best_file(cands[key], W), src, tries=2)
                os.utime(src)
            try:
                src_dur = duration(src)
            except Exception:
                src_dur = cands[key].get("dur") or 10
            rnd = random.Random(7 * 1000 + i)
            ss = rnd.uniform(0.2, max(0.2, min(src_dur - D - 0.3, src_dur * 0.5))) if src_dur > D + 0.8 else 0.0
            out = os.path.join(cache, f"seg_{i}_{W}_{uuid.uuid4().hex[:6]}.mp4")
            codec, pix = _probe_video(src)
            base = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{ss:.3f}", "-i", src,
                    "-t", f"{D + 3.0:.3f}", "-map", "0:v:0", "-an", "-sn", "-dn"]
            if codec == "h264" and pix in ("yuv420p", "yuvj420p"):
                run(base + ["-c", "copy", "-movflags", "+faststart", out], timeout=120)
            else:
                run(base + ["-vf", f"scale='min({W},iw)':-2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22",
                            "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], timeout=300)
            return out, key
        except Exception as e:  # noqa
            last = e
    raise RuntimeError(f"Vidéo indisponible : {str(last)[:150]}")


def _web_clip(proj, d, s, keys, W):
    """Mode recherche plan par plan : passage YouTube, image transformée en petite vidéo, ou vidéo de banque."""
    cands = proj["cands"]
    cache = os.path.join(d, "clips")
    os.makedirs(cache, exist_ok=True)
    D = s["end"] - s["start"]
    last = None
    for key in keys[:4]:
        c = cands[key]
        try:
            if c.get("kind") == "youtube":
                t0 = s["st"] if s.get("st") is not None and s.get("clip") == key else c["t"]
                st = max(0.0, min(t0, (c.get("rdur") or t0 + D) - D - 0.5))
                out = os.path.join(cache, f"yt_{key}_{int(st * 10)}_{int(D * 10)}_{W}.mp4")
                if not os.path.exists(out):
                    resources.youtube_section(d, c["lid"], st, D + 1.0, out, height=720 if W == 1280 else 1080)
                return out, key
            if c.get("kind") == "image":
                out = os.path.join(cache, f"img_{key}_{int(D * 10)}_{W}.mp4")
                if not os.path.exists(out):
                    src = os.path.join(cache, f"img_{key}.bin")
                    if not os.path.exists(src):
                        import sourcing
                        _download(c["url"], src, tries=2, headers=sourcing.UA)
                    # une image devient un petit plan vidéo (le zoom lent est fait au montage)
                    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-loop", "1", "-i", src, "-t", f"{D + 1.5:.2f}",
                         "-vf", f"scale=w='min({W},iw)':h='min({W * 9 // 16},ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-r", "25",
                         "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-tune", "stillimage", "-movflags", "+faststart", out], timeout=180)
                return out, key
            # vidéo de banque (Pixabay / Pexels)
            src = os.path.join(cache, f"src_{key}_{W}.mp4")
            if not os.path.exists(src):
                _download(stock.best_file(c, W), src, tries=2)
            out = os.path.join(cache, f"seg_{s['i']}_{key}_{W}.mp4")
            if not os.path.exists(out):
                try:
                    sd = duration(src)
                except Exception:  # noqa
                    sd = c.get("dur") or 10
                ss = max(0.0, min(0.6, sd - D - 0.3))
                codec, pix = _probe_video(src)
                base = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{ss:.3f}", "-i", src, "-t", f"{D + 3.0:.3f}", "-map", "0:v:0", "-an"]
                if codec == "h264" and pix in ("yuv420p", "yuvj420p"):
                    run(base + ["-c", "copy", "-movflags", "+faststart", out], timeout=120)
                else:
                    run(base + ["-vf", f"scale='min({W},iw)':-2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
                                "-movflags", "+faststart", out], timeout=300)
            return out, key
        except Exception as e:  # noqa
            last = e
            print("Plan web indisponible :", key, str(e)[:160], flush=True)
    raise RuntimeError(f"Image indisponible : {str(last)[:150]}")


def _render_sfx(evs, total, path, vol):
    """Fabrique la piste d'effets dans un fichier à part (ffmpeg n'a qu'une seule entrée : très robuste)."""
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", str(sfx.SR), "-ac", str(sfx.LANES),
           "-i", "pipe:0", "-af", f"pan=mono|c0=c0+c1+c2+c3,volume={vol:.3f}", "-c:a", "aac", "-b:a", "96k", path]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    sfx.start_writer(evs, total, p.stdin, 1.0)
    err = p.stderr.read()
    p.wait(timeout=3600)
    if p.returncode != 0:
        raise RuntimeError(err.decode("utf-8", "ignore")[-300:])


def music_gap_db(music_vol=0.18):
    """Écart voix → musique, réglé automatiquement : la musique reste ~22 dB sous la voix (0,18 = réglage auto).
    Le curseur « réglage fin » ne fait que décaler cet écart de quelques dB."""
    v = max(0.02, min(0.6, float(music_vol or 0.18)))
    return max(12.0, min(32.0, 22.0 - 20 * math.log10(v / 0.18)))


VOICE_I = -14.0   # niveau YouTube : la voix sort clairement, sans avoir à monter le son


def _mix(voice, music, fx, total, music_vol, out):
    """Mixage automatique : voix nettoyée et mise au niveau YouTube, musique mise loin dessous, creusée là où la voix
    parle (2-4 kHz) et qui s'efface encore plus pendant chaque phrase. Personne n'a à régler quoi que ce soit."""
    ins = ["-i", voice]
    mixin = []
    voice_chain = (f"[0:a]aresample=48000,aformat=channel_layouts=stereo,highpass=f=70,"
                   f"loudnorm=I={VOICE_I}:TP=-1.5:LRA=11,aresample=48000")
    if music:
        mi = VOICE_I - music_gap_db(music_vol)
        ins += ["-stream_loop", "-1", "-i", music]
        fc = (voice_chain + ",asplit=2[v][sc];"
              f"[1:a]aresample=48000,aformat=channel_layouts=stereo,loudnorm=I={mi:.1f}:TP=-6:LRA=7,aresample=48000,"
              "equalizer=f=3000:t=q:w=1.2:g=-5,"
              f"atrim=0:{total:.3f},afade=t=in:d=3,afade=t=out:st={max(0, total - 6):.3f}:d=6[m];"
              "[m][sc]sidechaincompress=threshold=0.015:ratio=8:attack=25:release=900:makeup=1[md];")
        mixin = ["[v]", "[md]"]
    else:
        fc = voice_chain + "[v];"
        mixin = ["[v]"]
    if fx:
        ins += ["-i", fx]
        fc += f"[{len(mixin)}:a]aresample=48000,aformat=channel_layouts=stereo[fx];"
        mixin.append("[fx]")
    if len(mixin) > 1:
        fc += f"{''.join(mixin)}amix=inputs={len(mixin)}:duration=first:normalize=0,alimiter=limit=0.95[a]"
    else:
        fc += "[v]alimiter=limit=0.95[a]"
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", *ins, "-filter_complex", fc, "-map", "[a]",
           "-t", f"{total:.3f}", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out]
    r = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode("utf-8", "ignore")[-300:])


def mix_only(job, pid, music_path=None, music_vol=0.18, events=None, sfx_vol=0.6):
    """Prépare la piste son finale (voix + musique + effets sonores) pour le montage sur l'ordinateur."""
    proj = load_project(pid)
    d = project_dir(pid)
    out = os.path.join(d, "mixed.m4a")
    tmp = out + ".tmp.m4a"
    total = proj["duration"]
    evs = sfx.clean_events(events, total) if events else []
    fx = None
    if evs:
        job.step(0.1, f"Fabrication des effets sonores ({len(evs)})…")
        fx = os.path.join(d, "sfx.m4a")
        try:
            _render_sfx(evs, total, fx, sfx_vol)
        except Exception as e:  # noqa — les effets sont un plus : on ne bloque jamais le montage pour eux
            print("Effets sonores impossibles :", e, flush=True)
            fx, evs = None, []
    job.step(0.4, "Mixage de la voix et de la musique…")
    try:
        _mix(proj["audio"], music_path, fx, total, music_vol, tmp)
    except Exception as e:  # noqa
        if not fx:
            raise RuntimeError("Mixage impossible : " + str(e))
        print("Mixage avec effets impossible, nouvel essai sans :", e, flush=True)
        evs = []
        _mix(proj["audio"], music_path, None, total, music_vol, tmp)
    os.replace(tmp, out)
    job.message = f"Son prêt ✓ ({len(evs)} effets)" if evs else "Son prêt ✓"
    return {"project": pid, "sfx": len(evs)}


def credits_text(proj):
    """Liste des vidéos utilisées (pour garder une trace des sources)."""
    c = proj.get("cands", {})
    seen, lines = set(), []
    for s in proj["scenes"]:
        k = s.get("clip")
        if k in c and k not in seen:
            seen.add(k)
            v = c[k]
            lines.append(f"{v['src'].capitalize()} — {v.get('author') or 'auteur inconnu'} — {v.get('page')}")
    return "\n".join(lines)
