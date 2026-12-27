"""Lumina — studio de vidéos de prière faceless (Pexels / Pixabay + voix off)."""
import json
import subprocess
import os
import re

import requests
import threading
import time
import uuid

from flask import Flask, jsonify, request, send_file, send_from_directory

import ai33
import elevenlabs
import sync
import builder
import resources
import stock
import voice
import ai
import gemini
import thumbs
import voicematch
import ytools
import scriptgen
import shotlist
from common import BASE, JOBS, Job, Keys, cleanup_old, fmt_time, run_job, save_json
from presets import GRADE_LABELS, NICHES, PRESETS

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 1024 ** 3  # 1 Go
app.json.sort_keys = False
APP_PASSWORD = os.environ.get("APP_PASSWORD", "").strip()
HERE = os.path.dirname(os.path.abspath(__file__))

if os.environ.get("LUMINA_LOCAL") == "1":
    ytools.WARP.update(status="off"); ytools.WARP["ready"].set()   # sur ton ordinateur : ta propre connexion, pas de tunnel
    # fenêtre noire lisible : pas d'avertissement technique ni une ligne par fichier chargé
    import logging
    import flask.cli
    logging.getLogger("werkzeug").setLevel(logging.ERROR)
    flask.cli.show_server_banner = lambda *a, **k: None
else:
    threading.Thread(target=ytools.start_warp, daemon=True).start()


def _janitor():
    while True:
        try:
            cleanup_old()
        except Exception:
            pass
        time.sleep(3600)


threading.Thread(target=_janitor, daemon=True).start()


def keys():
    return Keys(request.headers)


@app.before_request
def guard():
    if not APP_PASSWORD or not request.path.startswith("/api/") or request.path == "/api/login":
        return None
    pw = request.headers.get("X-App-Password") or request.args.get("pw") or ""
    if pw != APP_PASSWORD:
        return jsonify(error="Mot de passe requis", login=True), 401
    # « tu travailles » = une vraie action (projet, voix, montage…), pas la synchro automatique des réglages
    if request.method != "GET" and not request.path.startswith(("/api/busy", "/api/sync", "/api/check-keys", "/api/login")):
        _ACT[0] = time.time()
    return None


_ACT = [0.0]


@app.get("/api/busy")
def busy():
    """Pour la mise à jour du serveur : on attend qu'aucun montage ne tourne et que tu ne sois pas en train de travailler."""
    from common import JOBS, JOBS_LOCK
    with JOBS_LOCK:
        n = sum(1 for j in JOBS.values() if j.status == "en_cours")
    idle = time.time() - _ACT[0]
    return jsonify(jobs=n, idle=round(idle), busy=bool(n or idle < 600))


@app.errorhandler(Exception)
def oops(e):
    code = getattr(e, "code", 500)
    if isinstance(code, int) and code < 500 and code != 413:
        return jsonify(error=str(e)), code
    if code == 413:
        return jsonify(error="Fichier trop gros (1 Go maximum)."), 413
    import traceback
    traceback.print_exc()
    return jsonify(error=str(e)[:500] or "Erreur interne"), 500


@app.get("/")
def index():
    # jamais gardée en cache : chaque actualisation montre tout de suite la dernière version de Lumina
    r = send_from_directory(os.path.join(HERE, "static"), "index.html", max_age=0)
    r.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return r


@app.get("/health")
def health():
    return "ok"


@app.post("/api/login")
def login():
    pw = (request.get_json(silent=True) or {}).get("password", "")
    return jsonify(ok=(not APP_PASSWORD) or pw == APP_PASSWORD)


@app.get("/api/info")
def info():
    k = keys()
    return jsonify(
        presets={k_: {"label": v["label"], "desc": v["desc"], "grade": v["grade"], "niche": v.get("niche", "christianisme")}
                 for k_, v in PRESETS.items()},
        niches=NICHES,
        grades=GRADE_LABELS, password=bool(APP_PASSWORD), warp=ytools.WARP["status"],
        keys={"groq": bool(k.groq), "pexels": bool(k.pexels), "pixabay": bool(k.pixabay), "minimax": bool(k.minimax),
              "ai33": bool(k.ai33), "eleven": bool(k.eleven), "supadata": bool(k.supadata), "gemini": bool(k.gemini), "claude": bool(k.claude)},
        ai33_providers=ai33.PROVIDERS)


@app.post("/api/check-keys")
def check_keys():
    """Essaie vraiment chaque clé et dit si elle marche."""
    import requests as rq
    k = keys()
    out = {}

    def test(name, fn):
        try:
            out[name] = fn()
        except Exception as e:  # noqa
            print("Vérification", name, ":", e.__class__.__name__, flush=True)
            out[name] = {"ok": False, "msg": "le service ne répond pas pour l'instant, réessaie dans une minute"}

    def pixabay():
        if not k.pixabay:
            return {"ok": None, "msg": "vide"}
        r = rq.get("https://pixabay.com/api/videos/", params={"key": k.pixabay, "q": "sunrise", "per_page": 3}, timeout=20)
        if r.status_code == 200:
            n = r.json().get("totalHits", 0)
            return {"ok": True, "msg": f"marche ✓ ({n} vidéos de lever de soleil trouvées)"}
        return {"ok": False, "msg": "clé refusée par Pixabay : vérifie que tu as copié tout le morceau"}

    def pexels():
        if not k.pexels:
            return {"ok": None, "msg": "vide (facultatif)"}
        r = rq.get("https://api.pexels.com/videos/search", params={"query": "sunrise", "per_page": 1},
                   headers={"Authorization": k.pexels}, timeout=20)
        return {"ok": r.status_code == 200, "msg": "marche ✓" if r.status_code == 200 else "clé refusée par Pexels"}

    def groq():
        if not k.groq:
            return {"ok": None, "msg": "vide"}
        r = rq.get("https://api.groq.com/openai/v1/models", headers={"Authorization": f"Bearer {k.groq}"}, timeout=20)
        return {"ok": r.status_code == 200, "msg": "marche ✓" if r.status_code == 200 else "clé refusée par Groq : elle commence par gsk_"}

    def minimax():
        if not k.minimax:
            return {"ok": None, "msg": "vide"}
        v = voice.list_voices(k)
        return {"ok": True, "msg": f"marche ✓ ({len(v)} voix clonées trouvées)"}

    def ai33k():
        if not k.ai33:
            return {"ok": None, "msg": "vide (facultative)"}
        try:
            v = ai33.voices(k.ai33, "clone", page_size=100)
            return {"ok": True, "msg": f"marche ✓ ({len(v)} voix clonées chez ai33)"}
        except ai33.Ai33Error as e:
            return {"ok": False, "msg": str(e)}

    def eleven():
        if not k.eleven:
            return {"ok": None, "msg": "vide (facultative)"}
        try:
            return {"ok": True, "msg": elevenlabs.check(k.eleven)}
        except elevenlabs.ElevenError as e:
            return {"ok": False, "msg": str(e)}

    def gem():
        if not k.gemini:
            return {"ok": None, "msg": "vide (conseillée pour le foot)"}
        try:
            return gemini.check(k.gemini)
        except Exception as e:  # noqa
            return {"ok": False, "msg": str(e)[:120]}

    def claude_k():
        if not k.claude:
            return {"ok": None, "msg": "vide (facultative)"}
        import claude
        try:
            claude.check(k.claude)
            return {"ok": True, "msg": "marche ✓ (Claude écrira tes scripts)"}
        except Exception as e:  # noqa
            return {"ok": False, "msg": str(e)[:160]}

    def supadata():
        if not k.supadata:
            return {"ok": None, "msg": "vide (facultative)"}
        try:
            return ytools.supa_check(k.supadata)
        except ytools.SupaError as e:
            return {"ok": False, "msg": str(e)}

    for name, fn in (("pixabay", pixabay), ("pexels", pexels), ("groq", groq), ("minimax", minimax), ("ai33", ai33k), ("eleven", eleven),
                     ("supadata", supadata), ("gemini", gem), ("claude", claude_k)):
        test(name, fn)
    if out.get("minimax", {}).get("ok") is False:
        out["minimax"]["msg"] = "clé refusée par MiniMax (ou mauvaise région)"
    return jsonify(out)


# ---------------------------------------------------------------------------
# Tâches
# ---------------------------------------------------------------------------

@app.get("/api/job/<jid>")
def job_status(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify(error="Le serveur a redémarré pendant la tâche. Relance l'export : le montage reprendra là où il s'était arrêté."), 404
    return jsonify(j.to_dict())


@app.post("/api/job/<jid>/cancel")
def job_cancel(jid):
    j = JOBS.get(jid)
    if j:
        j.cancel = True
    return jsonify(ok=True)


# ---------------------------------------------------------------------------
# Studio : projet vidéo
# ---------------------------------------------------------------------------

AUDIO_EXT = (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".webm", ".mp4", ".mov", ".mkv")


UPLOADS = os.path.join(builder.BASE, "uploads")


@app.post("/api/upload/<uid>/<int:i>")
def upload_part(uid, i):
    """Envoi de l'audio en petits morceaux : si la connexion coupe, on ne renvoie que le morceau perdu."""
    if not re.fullmatch(r"[a-f0-9]{16}", uid) or i > 5000:
        return jsonify(error="Envoi invalide"), 400
    d = os.path.join(UPLOADS, uid)
    os.makedirs(d, exist_ok=True)
    if i == 0:  # ménage des vieux envois
        now = time.time()
        for x in os.listdir(UPLOADS):
            try:
                if now - os.path.getmtime(os.path.join(UPLOADS, x)) > 6 * 3600:
                    import shutil
                    shutil.rmtree(os.path.join(UPLOADS, x), ignore_errors=True)
            except OSError:
                pass
    data = request.get_data(cache=False)
    if len(data) > 12 * 1024 * 1024:
        return jsonify(error="Morceau trop gros"), 400
    tmp = os.path.join(d, f"{i}.tmp")
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, os.path.join(d, f"{i}.part"))
    return jsonify(ok=True, size=len(data))


def _assemble_upload(uid, parts, dest):
    d = os.path.join(UPLOADS, uid)
    if not re.fullmatch(r"[a-f0-9]{16}", uid or "") or not os.path.isdir(d):
        raise FileNotFoundError("Envoi de l'audio introuvable, réessaie.")
    missing = [i for i in range(parts) if not os.path.exists(os.path.join(d, f"{i}.part"))]
    if missing:
        raise RuntimeError("L'envoi de l'audio est incomplet, réessaie.")
    with open(dest, "wb") as out:
        for i in range(parts):
            with open(os.path.join(d, f"{i}.part"), "rb") as fh:
                while True:
                    b = fh.read(1 << 20)
                    if not b:
                        break
                    out.write(b)
    import shutil
    shutil.rmtree(d, ignore_errors=True)


def _style_opt(raw):
    try:
        f = json.loads(raw or "null")
        return f if isinstance(f, dict) else None
    except Exception:  # noqa
        return None


@app.post("/api/project")
def create_project():
    k = keys()
    f = request.files.get("audio")
    form = request.form
    pid = builder.new_project()
    d = builder.project_dir(pid)
    segments = []
    parts = []
    if form.get("parts"):
        import json
        try:
            plist = json.loads(form["parts"])[:80]
        except Exception:  # noqa
            return jsonify(error="Liste des parties invalide."), 400
        if len(plist) < 2:
            return jsonify(error="Ajoute au moins deux parties."), 400
        for n, it in enumerate(plist):
            ext = os.path.splitext(it.get("upload_name") or "x.mp3")[1].lower() or ".mp3"
            if ext not in AUDIO_EXT:
                return jsonify(error=f"Partie {n + 1} : format audio non reconnu."), 400
            dest = os.path.join(d, f"partie_{n:02d}{ext}")
            _assemble_upload(it.get("upload_id"), int(it.get("upload_parts") or 0), dest)
            parts.append({"path": dest, "name": (it.get("upload_name") or "")[:120]})
        audio = os.path.join(d, "voix.mp3")
    elif form.get("upload_id"):
        ext = os.path.splitext(form.get("upload_name") or "voix.mp3")[1].lower() or ".mp3"
        if ext not in AUDIO_EXT:
            return jsonify(error="Format audio non reconnu (mp3, wav, m4a…)."), 400
        audio = os.path.join(d, "voix" + ext)
        _assemble_upload(form["upload_id"], int(form.get("upload_parts") or 0), audio)
    elif f and f.filename:
        ext = os.path.splitext(f.filename)[1].lower()
        if ext not in AUDIO_EXT:
            return jsonify(error="Format audio non reconnu (mp3, wav, m4a…)."), 400
        audio = os.path.join(d, "voix" + ext)
        f.save(audio)
    elif form.get("from_project"):
        old = builder.load_project(form["from_project"])
        audio = old["audio"]
        segments = old.get("segments") or []
        if not os.path.exists(audio):
            return jsonify(error="L'audio de ce projet n'existe plus, importe-le à nouveau."), 400
    elif form.get("voice_project"):
        src = builder.project_dir(form["voice_project"])
        audio = os.path.join(src, "voix.mp3")
        if not os.path.exists(audio):
            return jsonify(error="Voix introuvable, régénère-la."), 400
        import json
        meta = os.path.join(src, "voice.json")
        if os.path.exists(meta):
            with open(meta, encoding="utf-8") as fh:
                vmeta = json.load(fh)
            segments = vmeta.get("segments") or []
            if not segments and vmeta.get("script") and not (form.get("script") or "").strip():
                form = form.copy()
                form["script"] = vmeta["script"]
    else:
        return jsonify(error="Importe un audio ou génère la voix d'abord."), 400
    preset = form.get("preset") if form.get("preset") in PRESETS else "matin"
    options = {
        "rythme": max(4.0, min(20.0, float(form.get("rythme") or 9))),
        "block_sec": 90,
        "sources": [s for s in (form.get("sources") or "pexels,pixabay").split(",") if s in ("pexels", "pixabay")]
        or ["pexels", "pixabay"],
        "transcribe": form.get("transcribe", "1") == "1",
        # réglages de la chaîne choisie
        "chaine": (form.get("chaine") or "")[:80],
        "sujet": (form.get("sujet") or "")[:300],
        "consignes": (form.get("consignes") or "")[:800],
        "blur": form.get("blur", "1") == "1",
        "goals": form.get("goals", "1") == "1",
        "kin": None if form.get("kin") in (None, "") else form.get("kin") == "1",
        "style": _style_opt(form.get("style")),
    }
    proj = {"id": pid, "created": time.time(), "audio": audio, "preset": preset, "options": options,
            "script": form.get("script") or "", "segments": segments, "title": form.get("title") or "",
            "blocks": [], "scenes": [], "cands": {}, "duration": 0}
    if form.get("mode") == "web":
        proj["mode"] = "web"
        proj["options"]["rythme"] = max(2.5, min(20.0, float(form.get("rythme") or 5)))
        proj["options"]["srcs"] = [x for x in (form.get("srcs") or "youtube,wiki,openverse,stock").split(",")
                                   if x in ("youtube", "wiki", "openverse", "stock", "brave")]
    if form.get("mode") == "ressources":
        proj["mode"] = "ressources"
        proj["manifest"] = {"resources": [], "frames": [], "sheets": []}
        proj["options"]["rythme"] = max(2.5, min(20.0, float(form.get("rythme") or 5)))
    if parts:
        proj["parts"] = parts
        proj["options"]["auto_order"] = form.get("auto_order", "1") == "1"
        proj["options"]["gap"] = max(0.0, min(3.0, float(form.get("gap") or 0.5)))
    builder.save_project(proj)
    if proj.get("mode") == "ressources":
        return jsonify(project=pid, job=None, need="frames")
    job = run_job(Job("prepare", "Préparation du storyboard"), builder.prepare, pid, k)
    return jsonify(project=pid, job=job.id)


# ---------------- mode « Mes ressources » ----------------
@app.post("/api/project/<pid>/link")
def add_link(pid):
    builder.load_project(pid)
    url = (request.get_json(force=True).get("url") or "").strip()
    if not re.match(r"https?://", url):
        return jsonify(error="Colle un lien complet (https://…)."), 400
    lid = uuid.uuid4().hex[:8]
    job = run_job(Job("link", "Lecture du lien"), resources.link_info, builder.project_dir(pid), lid, url)
    return jsonify(job=job.id, lid=lid)


@app.get("/api/project/<pid>/link/<lid>/sprite/<int:n>.jpg")
def link_sprite(pid, lid, n):
    if not re.fullmatch(r"[a-f0-9]{8}", lid):
        return jsonify(error="?"), 404
    return send_file(os.path.join(builder.project_dir(pid), "links", lid, f"sprite_{n}.jpg"), mimetype="image/jpeg", max_age=86400)


@app.get("/api/project/<pid>/link/<lid>/file")
def link_file(pid, lid):
    if not re.fullmatch(r"[a-f0-9]{8}", lid):
        return jsonify(error="?"), 404
    return send_file(os.path.join(builder.project_dir(pid), "links", lid, "media.mp4"), mimetype="video/mp4", max_age=0)


@app.get("/api/project/<pid>/link/<lid>/section")
def link_section(pid, lid):
    """Petit morceau d'une vidéo YouTube déjà lue (aperçu, et vérification que le serveur peut bien la télécharger)."""
    if not re.fullmatch(r"[a-f0-9]{8}", lid):
        return jsonify(error="?"), 404
    d = builder.project_dir(pid)
    st = max(0.0, float(request.args.get("st") or 0))
    dur = max(1.0, min(15.0, float(request.args.get("d") or 5)))
    out = os.path.join(d, "links", lid, f"sec_{int(st * 10)}_{int(dur * 10)}.mp4")
    if not os.path.exists(out):
        try:
            resources.youtube_section(d, lid, st, dur, out, height=720)
        except Exception as e:  # noqa
            return jsonify(error=str(e)[:300]), 502
    return send_file(out, mimetype="video/mp4", max_age=3600)


@app.post("/api/project/<pid>/frames")
def add_frames(pid):
    import json
    proj = builder.load_project(pid)
    d = os.path.join(builder.project_dir(pid), "frames")
    os.makedirs(d, exist_ok=True)
    man = proj.setdefault("manifest", {"resources": [], "frames": [], "sheets": []})
    for f in request.files.getlist("thumb"):
        n = re.sub(r"[^0-9]", "", os.path.splitext(f.filename)[0])[:7]
        if n:
            f.save(os.path.join(d, f"{n}.jpg"))
    for f in request.files.getlist("sheet"):
        nm = "sheet_" + re.sub(r"[^0-9]", "", f.filename)[:6] + ".jpg"
        f.save(os.path.join(d, nm))
        if nm not in man["sheets"]:
            man["sheets"].append(nm)
    add = json.loads(request.form.get("manifest") or "{}")
    known = {r["rid"] for r in man["resources"]}
    for r in add.get("resources", [])[:500]:
        if r.get("rid") and r["rid"] not in known:
            man["resources"].append({k: r.get(k) for k in ("rid", "kind", "name", "dur", "w", "h", "size", "lid", "label")})
            known.add(r["rid"])
    for fr in add.get("frames", [])[:5000]:
        man["frames"].append({"n": int(fr["n"]), "rid": str(fr["rid"]), "t": float(fr["t"]), "shot": int(fr.get("shot") or 0)})
    builder.save_project(proj)
    return jsonify(ok=True, frames=len(man["frames"]), sheets=len(man["sheets"]))


@app.get("/api/project/<pid>/thumb/<int:n>.jpg")
def thumb(pid, n):
    return send_file(os.path.join(builder.project_dir(pid), "frames", f"{n}.jpg"), mimetype="image/jpeg", max_age=86400)


@app.post("/api/project/<pid>/start")
def start_prepare(pid):
    proj = builder.load_project(pid)
    if not (proj.get("manifest") or {}).get("frames"):
        return jsonify(error="Ajoute au moins une photo ou une vidéo."), 400
    job = run_job(Job("prepare", "Préparation du storyboard"), builder.prepare, pid, keys())
    return jsonify(project=pid, job=job.id)


@app.post("/api/style/analyse")
def style_analyse():
    """Étudie 1 à 3 vidéos (ou une chaîne) et rend la fiche de leur style de montage."""
    import style
    b = request.get_json(force=True)
    urls = [u for u in (b.get("urls") or []) if isinstance(u, str) and re.match(r"https?://", u.strip())]
    if not urls:
        return jsonify(error="Colle au moins un lien YouTube complet (https://…)."), 400
    pdir = os.path.join(BASE, "styles", uuid.uuid4().hex[:10])
    job = run_job(Job("style", "Analyse du style de montage"), style.analyse, urls, keys(), pdir)
    return jsonify(job=job.id)


@app.get("/api/map.jpg")
def map_jpg():
    """Fond de carte satellite (NASA Blue Marble, domaine public) pour une zone : lon0,lat0,lon1,lat1."""
    import gfx
    try:
        b = [float(x) for x in (request.args.get("b") or "").split(",")]
        assert len(b) == 4
    except Exception:  # noqa
        return jsonify(error="zone invalide"), 400
    p = gfx.map_image(b[0], b[1], b[2], b[3], int(request.args.get("w") or 2048))
    return send_file(p, mimetype="image/jpeg", max_age=86400 * 30)


@app.get("/api/project/<pid>/live")
def project_live(pid):
    """Tableau de bord : où en est la recherche des visuels, plan par plan (lu en direct pendant le travail)."""
    import sourcing
    proj = sourcing.LIVE.get(pid) or builder.load_project(pid)
    cands = proj.get("cands") or {}
    segs = proj.get("segments") or []
    out = []
    for k, s in enumerate(proj.get("scenes") or []):
        c = cands.get(s.get("clip")) if s.get("clip") else None
        out.append({"k": k, "i": s["i"], "start": s["start"], "end": s["end"],
                    "txt": s.get("txt") or resources._scene_text(s, segs)[:180],
                    "status": "ok" if c else (s.get("status") or "attente"),
                    "src": c.get("src") if c else "", "kind": c.get("kind") if c else "", "thumb": (c.get("thumb") if c else "") or "",
                    "d": (c.get("d") if c else "") or (s.get("need") or {}).get("d", ""), "logo": bool(c and c.get("logo")),
                    "lic": (c.get("license") if c else "") or "", "nalts": len(s.get("alts") or [])})
    try:
        with open(os.path.join(builder.project_dir(pid), "notes.json"), encoding="utf-8") as fh:
            notes = json.load(fh)
    except Exception:  # noqa
        notes = []
    return jsonify(scenes=out, k=proj.get("live_k"), journal=(proj.get("journal") or [])[-80:], notes=notes[-20:],
                   prep=proj.get("prep"), title=proj.get("title") or "", duration=proj.get("duration") or 0, mode=proj.get("mode"),
                   running=pid in sourcing.LIVE)


@app.post("/api/project/<pid>/note")
def project_note(pid):
    """Consigne écrite pendant le montage (« plus d'archives », « remplace S012 par… ») : lue par la recherche en cours."""
    builder.load_project(pid)
    text = (request.get_json(force=True).get("text") or "").strip()[:400]
    if not text:
        return jsonify(error="Écris une consigne."), 400
    p = os.path.join(builder.project_dir(pid), "notes.json")
    try:
        with open(p, encoding="utf-8") as fh:
            notes = json.load(fh)
    except Exception:  # noqa
        notes = []
    notes.append({"id": uuid.uuid4().hex[:8], "text": text, "t": time.time()})
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(notes[-100:], fh, ensure_ascii=False)
    os.replace(tmp, p)
    import sourcing
    return jsonify(ok=True, running=pid in sourcing.LIVE)


@app.post("/api/project/<pid>/resume")
def resume_prepare(pid):
    """Relance la préparation d'un projet interrompu (coupure, serveur redémarré) : rien de ce qui est fait n'est refait."""
    proj = builder.load_project(pid)
    if proj.get("mode") == "ressources" and not (proj.get("manifest") or {}).get("frames"):
        return jsonify(error="Ce projet doit être relancé depuis tes ressources."), 400
    job = run_job(Job("prepare", "Préparation du storyboard"), builder.prepare, pid, keys())
    return jsonify(project=pid, job=job.id)


@app.get("/api/project/<pid>/export")
def export_project(pid):
    """Copie complète du projet, gardée par le navigateur pour pouvoir le restaurer."""
    proj = builder.load_project(pid)
    data = {k: v for k, v in proj.items() if k not in ("audio",)}
    data["audio_ext"] = os.path.splitext(proj.get("audio") or ".mp3")[1] or ".mp3"
    data["has_final"] = False
    return jsonify(data)


@app.post("/api/project/restore")
def restore_project():
    """Recrée un projet effacé (redémarrage du serveur) à partir de la sauvegarde du navigateur."""
    import json
    f = request.files.get("audio")
    raw = request.form.get("project") or ""
    if not f or not raw:
        return jsonify(error="Sauvegarde incomplète."), 400
    data = json.loads(raw)
    pid = data.get("id", "")
    d = builder.project_dir(pid)  # vérifie le format de l'identifiant
    os.makedirs(d, exist_ok=True)
    ext = data.pop("audio_ext", ".mp3")
    if ext not in AUDIO_EXT:
        ext = ".mp3"
    audio = os.path.join(d, "voix" + ext)
    f.save(audio)
    data["audio"] = audio
    data["has_final"] = False
    for k in ("blocks", "scenes", "cands", "options", "segments"):
        data.setdefault(k, [] if k in ("blocks", "scenes", "segments") else {})
    builder.save_project(data)
    return jsonify(ok=True, project=pid)


# ---------------- compte Lumina : synchronisation entre ordinateur et téléphone ----------------
def _acct_ok():
    return sync.verify(request.headers.get("X-Lumina-Account") or request.args.get("acct") or "")


def _acct_guard():
    if not _acct_ok():
        return jsonify(error="Connecte-toi à ton compte Lumina (Réglages → Compte).", account=True), 401
    return None


@app.get("/api/sync/info")
def sync_info():
    return jsonify(account=sync.has_account(), persistent=sync.PERSISTENT, local=os.environ.get("LUMINA_LOCAL") == "1", signed=_acct_ok(),
                   **sync.disk_info())


@app.post("/api/sync/create")
def sync_create():
    try:
        sync.create_account((request.get_json(silent=True) or {}).get("password"))
    except ValueError as e:
        return jsonify(error=str(e)), 400
    return jsonify(ok=True)


@app.post("/api/sync/login")
def sync_login():
    if not sync.has_account():
        return jsonify(error="Aucun compte sur ce Lumina : crée-le d'abord."), 400
    if not sync.verify((request.get_json(silent=True) or {}).get("password")):
        time.sleep(1)
        return jsonify(error="Mot de passe incorrect."), 401
    return jsonify(ok=True)


@app.get("/api/sync/state")
def sync_state_get():
    return _acct_guard() or jsonify(sync.get_state())


@app.post("/api/sync/state")
def sync_state_put():
    g = _acct_guard()
    if g:
        return g
    b = request.get_json(silent=True) or {}
    st, ok = sync.put_state(b.get("data") or {}, float(b.get("at") or 0))
    return jsonify(ok=ok, at=st.get("at"), state=None if ok else st)


@app.get("/api/sync/<store>")
def sync_list(store):
    g = _acct_guard()
    if g:
        return g
    try:
        return jsonify(items=sync.list_blobs(store))
    except ValueError as e:
        return jsonify(error=str(e)), 400


@app.put("/api/sync/<store>/<bid>")
def sync_put(store, bid):
    g = _acct_guard()
    if g:
        return g
    from urllib.parse import unquote
    try:
        meta = json.loads(unquote(request.headers.get("X-Meta") or "%7B%7D"))
    except Exception:  # noqa
        meta = {}
    try:
        return jsonify(sync.save_blob(store, bid, request.stream, meta))
    except ValueError as e:
        return jsonify(error=str(e)), 400


@app.get("/api/sync/<store>/<bid>")
def sync_get(store, bid):
    g = _acct_guard()
    if g:
        return g
    try:
        p = sync.blob_path(store, bid)
    except ValueError as e:
        return jsonify(error=str(e)), 400
    if not os.path.exists(p):
        return jsonify(error="Introuvable."), 404
    return send_file(p, mimetype="application/octet-stream", max_age=0, conditional=True)


@app.delete("/api/sync/<store>/<bid>")
def sync_del(store, bid):
    g = _acct_guard()
    if g:
        return g
    sync.delete_blob(store, bid)
    return jsonify(ok=True)


def _music_from_form(pid):
    """La musique vient soit du navigateur (fichier envoyé), soit de ton compte (déjà sur le serveur : rien à envoyer)."""
    f = request.files.get("music")
    if f and f.filename:
        music = os.path.join(builder.project_dir(pid), "musique" + (os.path.splitext(f.filename)[1].lower() or ".mp3"))
        f.save(music)
        return music
    mid = request.form.get("music_id") or ""
    if mid and _acct_ok() and sync.has_blob("music", mid):
        start = max(0.0, float(request.form.get("music_start") or 0))
        total = builder.load_project(pid)["duration"] + 15
        out = os.path.join(builder.project_dir(pid), "musique_extrait.m4a")
        r = subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-ss", f"{start:.2f}", "-i",
                            sync.blob_path("music", mid), "-t", f"{total:.2f}", "-vn", "-c:a", "aac", "-b:a", "160k", out],
                           capture_output=True, timeout=600)
        if r.returncode == 0 and os.path.exists(out):
            return out
        return sync.blob_path("music", mid)
    return None


@app.get("/api/project/<pid>")
def get_project(pid):
    return jsonify(builder.storyboard(builder.load_project(pid)))


@app.post("/api/project/<pid>/scene/<int:i>")
def scene_swap(pid, i):
    b = request.get_json(force=True)
    if b.get("query"):
        return jsonify(builder.search_for_scene(pid, i, b["query"].strip()[:100], keys()))
    return jsonify(builder.swap_clip(pid, i, b.get("key", "")))


@app.post("/api/project/<pid>/cut")
def scene_cut(pid):
    b = request.get_json(force=True)
    return jsonify(builder.move_cut(pid, int(b["i"]), float(b["t"])))


@app.post("/api/project/<pid>/render")
def render(pid):
    builder.load_project(pid)
    form = request.form
    opt = {
        "res": "720" if form.get("res") == "720" else "1080",
        "pan": form.get("pan", "1") == "1",
        "vignette": form.get("vignette", "1") == "1",
        "grade": form.get("grade") or "aucun",
        "fade": max(0.0, min(1.5, float(form.get("fade") or 0.4))),
        "particles": form.get("particles") == "1",
        "grain": form.get("grain") == "1",
        "leaks": form.get("leaks") == "1",
        "bands": form.get("bands") == "1",
        "fxlvl": form.get("fxlvl") if form.get("fxlvl") in ("leger", "normal", "fort") else "leger",
        "particles_opacity": max(0.1, min(0.9, float(form.get("particles_opacity") or 0.45))),
        "music_vol": max(0.0, min(1.0, float(form.get("music_vol") or 0.18))),
        "subs": form.get("subs") == "1",
        "refs": form.get("refs") == "1",
        "quotes": form.get("quotes") == "1",
        "signature": (form.get("signature") or "")[:40],
        "sub_key": re.sub(r"[^a-z_]", "", form.get("sub_key") or "priere")[:20],
        "sub_size": form.get("sub_size") if form.get("sub_size") in ("s", "m", "l") else "m",
        "sub_pos": form.get("sub_pos") if form.get("sub_pos") in ("haut", "milieu", "bas") else "",
        "sub_hi": form.get("sub_hi") if re.match(r"^#[0-9A-Fa-f]{6}$", form.get("sub_hi") or "") else "",
    }
    if form.get("ovs") and len(form["ovs"]) < 3_000_000:
        try:
            import json as _json
            ov = _json.loads(form["ovs"])
            opt["ovs"] = [x for x in ov if isinstance(x, dict)][:2000] if isinstance(ov, list) else []
        except ValueError:
            pass
    music = _music_from_form(pid)
    job = run_job(Job("render", "Montage de la vidéo"), builder.render, pid, opt, music, keys())
    return jsonify(job=job.id)


@app.post("/api/voice-clone")
def voice_clone():
    k = keys()
    f = request.files.get("sample")
    name = (request.form.get("name") or "Ma voix").strip()[:60]
    if not f or not f.filename:
        return jsonify(error="Choisis un extrait audio de la voix."), 400
    data = f.read()
    if len(data) > 10 * 1024 * 1024:
        return jsonify(error="L'extrait doit faire moins de 10 Mo (30 s à 2 min suffisent)."), 400
    vid = ai33.clone(k.ai33, name, f.filename, data)
    return jsonify(voice_id=vid, name=name)


@app.post("/api/project/<pid>/words")
def words_job(pid):
    builder.load_project(pid)
    job = run_job(Job("words", "Sous-titres"), builder.make_words, pid, keys())
    return jsonify(job=job.id)


@app.get("/api/project/<pid>/envelope")
def envelope(pid):
    """Niveau de la voix 20 fois par seconde (0-100), pour l'onde sonore animée."""
    proj = builder.load_project(pid)
    cache = os.path.join(builder.project_dir(pid), "envelope.json")
    if os.path.exists(cache) and os.path.getmtime(cache) >= os.path.getmtime(proj["audio"]):
        return send_file(cache, mimetype="application/json")
    import subprocess
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", proj["audio"], "-ac", "1", "-af",
                        "aresample=8000,asetnsamples=n=400:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
                        "-f", "null", "-"], capture_output=True, text=True, timeout=300)
    vals = []
    for line in r.stdout.splitlines():
        if "RMS_level=" in line:
            try:
                db = float(line.split("=")[1])
            except ValueError:
                db = -90.0
            vals.append(int(max(0, min(100, (db + 50) * 2.5))))  # -50 dB → 0, -10 dB → 100
    with open(cache, "w") as f:
        json.dump({"rate": 20, "env": vals}, f)
    return jsonify(rate=20, env=vals)


@app.get("/api/project/<pid>/words")
def words_get(pid):
    proj = builder.load_project(pid)
    return jsonify(words=proj.get("words") or [], exact=proj.get("words_exact", bool(proj.get("words"))))


@app.post("/api/project/<pid>/quotes")
def quotes(pid):
    return jsonify(overlays=builder.make_quotes(pid, keys()))


@app.post("/api/project/<pid>/overlay")
def overlay_toggle(pid):
    b = request.get_json(force=True)
    return jsonify(overlays=builder.toggle_overlay(pid, str(b.get("id", ""))[:40], bool(b.get("on"))))


@app.route("/api/project/<pid>/warm", methods=["GET", "POST"])
def project_warm(pid):
    """Passages vidéo préparés à l'avance : POST lance (si besoin), GET donne l'avancement."""
    if request.method == "POST":
        try:
            return jsonify(builder.warm_clips(pid))
        except FileNotFoundError:
            return jsonify(error="Projet introuvable"), 404
    return jsonify(builder.WARM.get(pid) or {})


@app.get("/api/project/<pid>/clip/<int:i>")
def clip(pid, i):
    path, key = builder.clip_segment(pid, i, request.args.get("res", "1080"), int(request.args.get("alt", 0) or 0))
    r = send_file(path, mimetype="video/mp4", max_age=0)
    r.headers["X-Clip-Key"] = key
    return r


@app.post("/api/project/<pid>/mix")
def mix(pid):
    builder.load_project(pid)
    music = _music_from_form(pid)
    vol = max(0.0, min(1.0, float(request.form.get("music_vol") or 0.18)))
    try:
        events = json.loads(request.form.get("sfx") or "[]")
    except Exception:  # noqa
        events = []
    sv = max(0.0, min(1.5, float(request.form.get("sfx_vol") or 0.6)))
    job = run_job(Job("mix", "Mixage du son"), builder.mix_only, pid, music, vol, events, sv)
    return jsonify(job=job.id)


@app.get("/api/project/<pid>/mixed.m4a")
def mixed(pid):
    p = os.path.join(builder.project_dir(pid), "mixed.m4a")
    if not os.path.exists(p):
        return jsonify(error="Le son n'est pas prêt."), 404
    return send_file(p, mimetype="audio/mp4", max_age=0)


@app.get("/api/project/<pid>/download")
def download(pid):
    proj = builder.load_project(pid)
    p = builder.final_path(pid)
    if not os.path.exists(p):
        return jsonify(error="La vidéo n'est pas encore prête."), 404
    name = re.sub(r"[^\w\- ]+", "", proj.get("title") or "") or f"Lumina {pid[:6]}"
    return send_file(p, as_attachment=True, download_name=f"{name}.mp4", mimetype="video/mp4")


@app.get("/api/project/<pid>/audio")
def project_audio(pid):
    proj = builder.load_project(pid)
    return send_file(proj["audio"], conditional=True)


@app.get("/api/project/<pid>/peaks")
def peaks(pid):
    """Forme d'onde de la voix (pour la frise du studio)."""
    proj = builder.load_project(pid)
    cache = os.path.join(builder.project_dir(pid), "peaks.json")
    if os.path.exists(cache):
        return send_file(cache, mimetype="application/json")
    import array
    import json
    import subprocess
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", proj["audio"], "-ac", "1", "-ar", "4000", "-f", "s16le", "-"],
                       capture_output=True, timeout=900)
    a = array.array("h")
    a.frombytes(r.stdout[: len(r.stdout) // 2 * 2])
    n = 400
    step = max(1, len(a) // n)
    vals = []
    for i in range(0, step * n, step):
        chunk = a[i:i + step]
        vals.append(max(max(chunk, default=0), -min(chunk, default=0)))
    srt = sorted(vals)
    top = srt[int(len(srt) * 0.95)] if srt else 1
    top = top or 1
    out = [round(min(1.0, v / top), 3) for v in vals]
    with open(cache, "w") as f:
        json.dump({"peaks": out}, f)
    return jsonify(peaks=out)


@app.get("/api/project/<pid>/texts")
def texts(pid):
    proj = builder.load_project(pid)
    ch = builder.chapters(proj)
    return jsonify(chapters="\n".join(f"{fmt_time(c['t'])} {c['title']}" for c in ch),
                   credits=builder.credits_text(proj))


@app.get("/api/project/<pid>/ythd/<key>.jpg")
def yt_hd_frame(pid, key):
    """Image nette d'un moment YouTube pour l'aperçu (au lieu de la petite vignette floue)."""
    proj = builder.load_project(pid)
    c = (proj.get("cands") or {}).get(key)
    if not c or c.get("kind") != "youtube" or not c.get("lid") or not re.fullmatch(r"[\w-]+", key):
        return jsonify(error="introuvable"), 404
    d = builder.project_dir(pid)
    os.makedirs(os.path.join(d, "hd"), exist_ok=True)
    out = os.path.join(d, "hd", key + ".jpg")
    if not os.path.exists(out):
        try:
            resources.youtube_frame(d, c["lid"], float(c.get("t") or 0), out)
        except Exception as e:  # noqa
            return jsonify(error=str(e)[:200]), 502
    return send_file(out, mimetype="image/jpeg", max_age=86400)


@app.get("/api/yt-oembed")
def yt_oembed():
    """Titre et chaîne d'une vidéo YouTube (service public oEmbed), pour l'afficher dès l'ajout du lien."""
    url = request.args.get("url") or ""
    if not re.search(r"(youtube\.com|youtu\.be)/", url):
        return jsonify(error="lien non YouTube"), 400
    try:
        r = requests.get("https://www.youtube.com/oembed", params={"url": url, "format": "json"}, timeout=12)
        d = r.json() if r.ok else {}
    except Exception:  # noqa
        d = {}
    return jsonify(title=str(d.get("title") or "")[:150], author=str(d.get("author_name") or "")[:80])


@app.post("/api/yt-cookies")
def yt_cookies():
    """Connexion YouTube de l'utilisateur (cookies.txt exporté de son navigateur), gardée sur le serveur."""
    b = request.get_json(force=True)
    if b.get("clear"):
        try:
            os.remove(ytools.COOKIES)
        except OSError:
            pass
        return jsonify(ok=True, n=0)
    try:
        n = ytools.save_cookies(b.get("cookies") or "")
    except ValueError as e:
        return jsonify(error=str(e)), 400
    return jsonify(ok=True, n=n)


@app.get("/api/yt-cookies")
def yt_cookies_state():
    return jsonify(on=os.path.exists(ytools.COOKIES))


@app.post("/api/thumb-style")
def thumb_style():
    """Analyse 1 à 5 miniatures modèles (images en data URL, déjà réduites par le navigateur)."""
    b = request.get_json(force=True)
    try:
        return jsonify(style=thumbs.analyse_style(keys().groq, b.get("images") or []))
    except ai.AIError as e:
        return jsonify(error=str(e)), 400


@app.post("/api/project/<pid>/pack")
def project_pack(pid):
    """Titres, description, tags, prompt de l'image principale et textes de miniature pour cette vidéo."""
    proj = builder.load_project(pid)
    b = request.get_json(force=True)
    text = " ".join(s.get("text", "") for s in proj.get("segments") or []) or proj.get("script") or proj.get("source_text") or ""
    if len(text.strip()) < 40:
        return jsonify(error="Le texte de cette vidéo est introuvable."), 400
    job = run_job(Job("pack", "Miniature, titres et description"), thumbs.pack, keys().groq, text,
                  builder.niche_of(proj["preset"]), proj.get("title") or "", b.get("style"))
    return jsonify(job=job.id)


# ---------------------------------------------------------------------------
# Voix MiniMax
# ---------------------------------------------------------------------------

@app.get("/api/voices")
def voices():
    if request.args.get("service") == "eleven":
        try:
            return jsonify(voices=elevenlabs.voices(keys().eleven))
        except elevenlabs.ElevenError as e:
            return jsonify(error=str(e)), 400
    if request.args.get("service") == "ai33":
        try:
            return jsonify(voices=ai33.voices(keys().ai33, request.args.get("provider") or "clone",
                                              request.args.get("q") or "", language=request.args.get("language") or ""))
        except ai33.Ai33Error as e:
            return jsonify(error=str(e)), 400
    return jsonify(voices=voice.list_voices(keys()))


@app.get("/api/eleven/info")
def eleven_info():
    k = keys()
    try:
        return jsonify(sub=elevenlabs.subscription(k.eleven), models=elevenlabs.models(k.eleven))
    except elevenlabs.ElevenError as e:
        return jsonify(error=str(e)), 400


@app.get("/api/voices/recommend")
def voices_recommend():
    """Voix ai33 triées pour le type de vidéo choisi (meilleures d'abord, avec un mot d'explication)."""
    k = keys()
    preset = request.args.get("preset") or "matin"
    if request.args.get("service") == "eleven":
        try:
            vs = [v for v in elevenlabs.voices(k.eleven) if not v.get("mine")]
        except elevenlabs.ElevenError as e:
            return jsonify(error=str(e)), 400
        rec, rest = voicematch.recommend(vs, preset, k.groq or None)
        return jsonify(profile=voicematch.profile(preset)[0], recommended=rec, others=rest)
    try:
        vs = ai33.voices(k.ai33, request.args.get("provider") or "elevenlabs", request.args.get("q") or "", page_size=100)
    except ai33.Ai33Error as e:
        return jsonify(error=str(e)), 400
    rec, rest = voicematch.recommend(vs, preset, k.groq or None)
    return jsonify(profile=voicematch.profile(preset)[0], recommended=rec, others=rest)


SAMPLES = os.path.join(BASE, "voice_samples")


@app.post("/api/voice-sample")
def voice_sample():
    """Petit essai de voix (une phrase adaptée au type de vidéo), gardé en cache."""
    b = request.get_json(force=True)
    vid, preset = str(b.get("voice_id") or ""), str(b.get("preset") or "matin")
    svc = "eleven" if b.get("service") == "eleven" else ""
    if not vid:
        return jsonify(error="Voix manquante"), 400
    os.makedirs(SAMPLES, exist_ok=True)
    name = re.sub(r"[^\w-]", "_", f"{svc}{vid}_{preset}")[:120] + ".mp3"
    path = os.path.join(SAMPLES, name)
    if os.path.exists(path):
        return jsonify(url=f"/api/voice-sample/{name}")
    k = keys()

    def run(job):
        if svc:
            try:
                elevenlabs.tts(job, k.eleven, voicematch.profile(preset)[2], vid, path, 1.0, model=b.get("model") or None)
            except elevenlabs.ElevenError as e:
                raise RuntimeError(str(e))
            return {"url": f"/api/voice-sample/{name}"}
        ai33.tts(job, k.ai33, voicematch.profile(preset)[2], vid, path, 1.0, timeout_s=180)
        return {"url": f"/api/voice-sample/{name}"}
    job = run_job(Job("sample", "Essai de voix"), run)
    return jsonify(job=job.id)


@app.get("/api/voice-sample/<name>")
def voice_sample_file(name):
    if not re.fullmatch(r"[\w-]+\.mp3", name):
        return jsonify(error="introuvable"), 404
    return send_from_directory(SAMPLES, name, mimetype="audio/mpeg")


@app.post("/api/voice")
def make_voice():
    b = request.get_json(force=True)
    k = keys()
    pid = builder.new_project()
    d = builder.project_dir(pid)

    def go_ai33(job):
        text = (b.get("text") or "").strip()
        if not text:
            raise RuntimeError("Le texte est vide.")
        if not b.get("voice_id"):
            raise RuntimeError("Choisis une voix.")
        out = os.path.join(d, "voix.mp3")
        try:
            ai33.tts(job, k.ai33, text, b["voice_id"].strip(), out, speed=float(b.get("speed") or 1))
        except ai33.Ai33Error as e:
            raise RuntimeError(str(e))
        from common import duration as _dur
        total = _dur(out)
        save_json(os.path.join(d, "voice.json"), {"segments": [], "script": text, "duration": total, "service": "ai33"})
        job.message = f"Terminé ✓ — voix de {fmt_time(total)}"
        return {"voice_project": pid, "duration": total}

    def go_eleven(job):
        text = (b.get("text") or "").strip()
        if not text:
            raise RuntimeError("Le texte est vide.")
        if not b.get("voice_id"):
            raise RuntimeError("Choisis une voix.")
        out = os.path.join(d, "voix.mp3")
        try:
            _, n = elevenlabs.tts(job, k.eleven, text, b["voice_id"].strip(), out, speed=float(b.get("speed") or 1),
                                  model=b.get("model") or None, stability=float(b.get("stability") or 0.5))
        except elevenlabs.ElevenError as e:
            raise RuntimeError(str(e))
        from common import duration as _dur
        total = _dur(out)
        save_json(os.path.join(d, "voice.json"), {"segments": [], "script": text, "duration": total, "service": "eleven"})
        job.message = f"Terminé ✓ — voix de {fmt_time(total)} ({n} morceau{'x' if n > 1 else ''} assemblés)"
        return {"voice_project": pid, "duration": total}

    if b.get("service") == "eleven":
        job = run_job(Job("voice", "Génération de la voix (ElevenLabs)"), go_eleven)
        return jsonify(job=job.id, voice_project=pid)

    if b.get("service") == "ai33":
        vid = (b.get("voice_id") or "").strip()
        if vid and not re.match(r"^(elevenlabs|minimax|clone|edge|kokoro|vbee|fishaudio)_", vid):
            # une voix d'un autre service est restée choisie (souvent une voix ElevenLabs) :
            # si c'est une voix ElevenLabs et que ta clé ElevenLabs est là, on la génère directement chez ElevenLabs
            if re.match(r"^[A-Za-z0-9]{20}$", vid) and k.eleven:
                job = run_job(Job("voice", "Génération de la voix (ElevenLabs)"), go_eleven)
                return jsonify(job=job.id, voice_project=pid)
            return jsonify(error="Cette voix n'est pas une voix ai33. Choisis une de tes voix ai33 dans la liste "
                                 "(ou passe sur ElevenLabs ou MiniMax si c'est une voix de là-bas)."), 400
        job = run_job(Job("voice", "Génération de la voix (ai33)"), go_ai33)
        return jsonify(job=job.id, voice_project=pid)

    def go(job):
        out, segs, total = voice.generate(job, d, b.get("text", ""), b.get("voice_id", "").strip(), k,
                                          model=b.get("model") or "speech-2.8-hd",
                                          speed=float(b.get("speed") or 0.95), emotion=b.get("emotion") or "auto")
        save_json(os.path.join(d, "voice.json"), {"segments": segs, "duration": total})
        job.message = f"Terminé ✓ — voix de {fmt_time(total)}"
        return {"voice_project": pid, "duration": total}
    job = run_job(Job("voice", "Génération de la voix"), go)
    return jsonify(job=job.id, voice_project=pid)


@app.get("/api/voice/<pid>.mp3")
def voice_file(pid):
    p = os.path.join(builder.project_dir(pid), "voix.mp3")
    if not os.path.exists(p):
        return jsonify(error="Voix introuvable"), 404
    return send_file(p, mimetype="audio/mpeg", as_attachment=request.args.get("dl") == "1",
                     download_name="voix-lumina.mp3")


# ---------------------------------------------------------------------------
# L'Espion
# ---------------------------------------------------------------------------

@app.post("/api/channel")
def channel():
    url = (request.get_json(force=True) or {}).get("url", "")
    ytools.channel_url(url)  # vérifie le lien tout de suite
    niche = (request.get_json(force=True) or {}).get("niche") or "christianisme"
    job = run_job(Job("channel", "Analyse de la chaîne"), ytools.analyse, url, keys(), niche)
    return jsonify(job=job.id)


@app.post("/api/adapt")
def adapt():
    work = os.path.join(BASE, "adapt_" + os.urandom(4).hex())
    os.makedirs(work, exist_ok=True)
    media = None
    b = request.get_json(force=True)
    if b.get("upload_id"):  # vidéo ou audio importé (envoyé par morceaux)
        name = re.sub(r"[^\w.-]", "_", b.get("upload_name") or "video")[-80:]
        media = os.path.join(work, "in_" + name)
        try:
            _assemble_upload(b["upload_id"], int(b.get("upload_parts") or 0), media)
        except Exception as e:  # noqa
            return jsonify(error=str(e)), 400
    job = run_job(Job("adapt", "Adaptation du script"), ytools.adapt, b.get("source", ""), keys(),
                  b.get("liberte") or "proche", b.get("tutoiement") or "tutoiement (tu)", b.get("consigne") or "",
                  work, b.get("niche") or "christianisme", b.get("minutes") or 0, media, b.get("wpm") or 0)
    return jsonify(job=job.id)


@app.post("/api/parts-order")
def parts_order():
    """Écoute le début de chaque partie audio et propose l'ordre (avec le texte s'il est fourni)."""
    k = keys()
    if not k.groq:
        return jsonify(error="Ajoute ta clé Groq dans Réglages : c'est elle qui écoute les audios."), 400
    files = request.files.getlist("clip")[:60]
    script = (request.form.get("script") or "").strip()
    tmp = os.path.join(BASE, "tmp_order", uuid.uuid4().hex[:10])
    os.makedirs(tmp, exist_ok=True)
    out = []
    try:
        for n, f in enumerate(files):
            pth = os.path.join(tmp, f"{n}.wav")
            f.save(pth)
            try:
                txt, _ = ai.transcribe(k.groq, pth, language="fr", timestamps=False)
            except Exception as e:  # noqa
                print("ordre parties", n, e, flush=True)
                txt = ""
            out.append({"n": n, "text": (txt or "").strip()[:300]})
    finally:
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)
    sw = builder._words(script)
    method, order = "", None
    if len(sw) > 30:
        found = []
        for o in out:
            pos, conf = builder._locate(o["text"], sw)
            o["pos"], o["conf"] = pos, round(conf, 2)
            found.append((pos if pos is not None else 9, -conf, o["n"]))
        ok = sum(1 for o in out if o.get("pos") is not None and o["conf"] >= 0.3)
        order = [n for _, _, n in sorted(found)]
        method = "texte" if ok == len(out) else "texte_partiel"
    if order is None or method == "texte_partiel":
        lines = "\n".join(f"{o['n']}. « {o['text'][:220]} »" for o in out)
        try:
            raw = ai.chat(k.groq, [{"role": "user", "content": (
                "Voici le DÉBUT de chaque partie d'une voix off découpée en plusieurs fichiers, dans le désordre. "
                "Retrouve l'ordre logique du récit (l'introduction et l'accroche d'abord, la conclusion et les appels à l'action à la fin, "
                "les transitions qui annoncent la suite).\n" + lines +
                '\nRéponds uniquement en JSON : {"ordre": [numéros dans le bon ordre]}')}],
                json_mode=True, max_tokens=800, temperature=0.1, tries=4)
            d = json.loads(raw) if isinstance(raw, str) else raw
            cand = [int(x) for x in d.get("ordre") or [] if str(x).isdigit()]
            if sorted(cand) == list(range(len(out))):
                order, method = cand, ("texte+ia" if method else "ia")
        except Exception as e:  # noqa
            print("ordre IA", e, flush=True)
    return jsonify(parts=out, order=order or list(range(len(out))), method=method or "aucun")


@app.post("/api/doc-text")
def doc_text():
    f = request.files.get("file")
    if not f:
        return jsonify(error="Aucun fichier reçu."), 400
    try:
        return jsonify(text=scriptgen.doc_text(f.filename, f.read()[:3_000_000]))
    except Exception as e:  # noqa
        return jsonify(error="Je n'arrive pas à lire ce fichier (" + str(e)[:120] + "). Essaie en .json, .txt, .odt ou .docx."), 400


@app.post("/api/write-script")
def write_script():
    b = request.get_json(force=True)
    consigne = "\n".join(x.strip() for x in (b.get("instructions") or "", b.get("consigne") or "") if x and x.strip())
    job = run_job(Job("write", "Écriture du script"), scriptgen.write, b.get("template") or "", b.get("infos") or "", keys(),
                  b.get("minutes") or 10, b.get("wpm") or 0, b.get("niche") or "football", consigne)
    return jsonify(job=job.id)


@app.post("/api/shotlist")
def shot_list():
    b = request.get_json(force=True)
    job = run_job(Job("shots", "Idées de séquences"), shotlist.build, b.get("script") or "", keys(), b.get("wpm") or 0,
                  b.get("niche") or "football", b.get("sujet") or "", b.get("consignes") or "")
    return jsonify(job=job.id)


@app.route("/api/local/settings", methods=["GET", "POST"])
def local_settings():
    """Sur ton ordinateur : les réglages (clés, chaînes, styles) gardés sur le disque, pour que la fenêtre Lumina
    et Chrome les partagent. Désactivé sur le serveur en ligne."""
    if os.environ.get("LUMINA_LOCAL") != "1":
        return jsonify(error="Indisponible en ligne"), 404
    p = os.path.join(BASE, "reglages.json")
    if request.method == "POST":
        save_json(p, request.get_json(force=True))
        return jsonify(ok=True)
    if not os.path.exists(p):
        return jsonify(none=True)
    import json as _json
    with open(p, encoding="utf-8") as f:
        return jsonify(_json.load(f))


@app.get("/api/local/status")
def local_status():
    """Sur ton ordinateur : ce qui tourne et l'état des vidéos (pour comprendre un montage bloqué)."""
    if os.environ.get("LUMINA_LOCAL") != "1":
        return jsonify(error="Indisponible en ligne"), 404
    from common import JOBS, JOBS_LOCK
    with JOBS_LOCK:
        jobs = [dict(j.to_dict(), age=round(time.time() - j.created)) for j in list(JOBS.values())[-20:]]
    for j in jobs:
        j.pop("result", None)
    projs = []
    for d in sorted(os.listdir(BASE), reverse=True):
        pj = os.path.join(BASE, d, "project.json")
        if d.startswith("p_") and os.path.exists(pj):
            try:
                pr = builder.load_project(d[2:])
                sc = pr.get("scenes") or []
                projs.append({"id": pr["id"], "title": pr.get("title"), "mode": pr.get("mode"), "prep": pr.get("prep"),
                              "dur": pr.get("duration"), "scenes": len(sc), "with_clip": sum(1 for x in sc if x.get("clip")),
                              "segments": len(pr.get("segments") or []), "final": pr.get("has_final"),
                              "mtime": round(os.path.getmtime(pj))})
            except Exception as e:  # noqa
                projs.append({"id": d, "err": str(e)[:100]})
    projs.sort(key=lambda x: x.get("mtime", 0), reverse=True)
    return jsonify(jobs=jobs, projects=projs[:10], now=round(time.time()))


@app.get("/api/health")
def api_health():
    from common import HEAVY_N, MEM_MB
    return jsonify(mem_mb=MEM_MB, heavy=HEAVY_N, local=os.environ.get("LUMINA_LOCAL") == "1")


@app.get("/api/server-status")
def server_status():
    """Serveur personnel (Hetzner) : dernières lignes du journal de mise à jour automatique."""
    tail = ""
    try:
        with open("/var/data/update.log", encoding="utf-8", errors="replace") as fh:
            tail = "".join(fh.readlines()[-30:])
    except OSError:
        pass
    return jsonify(update_log=tail)


@app.get("/api/source-test")
def source_test():
    """Vérifie que chaque source de la recherche plan par plan répond depuis le serveur."""
    import sourcing
    q = (request.args.get("q") or "Thomas Sankara").strip()[:80]
    k = keys()
    out = {}
    for name, fn in (("wiki", lambda: sourcing.search_wiki(q)), ("openverse", lambda: sourcing.search_openverse(q)),
                     ("youtube", lambda: sourcing.search_youtube(q)),
                     ("stock", lambda: stock.search(q, k, ["pexels", "pixabay"])),
                     ("brave", lambda: sourcing.search_brave(q, k.brave) if k.brave else [])):
        t = time.time()
        try:
            r = fn()
            out[name] = {"n": len(r), "s": round(time.time() - t, 1), "first": (r[0].get("title") or r[0].get("key") or "")[:80] if r else ""}
            if name == "wiki":
                out[name]["raw"] = getattr(sourcing.search_wiki, "last_raw", None)
        except Exception as e:  # noqa
            out[name] = {"error": str(e)[:200], "s": round(time.time() - t, 1)}
    return jsonify(q=q, sources=out)


@app.post("/api/yt-find")
def yt_find():
    b = request.get_json(force=True)
    job = run_job(Job("ytfind", "Recherche sur YouTube"), shotlist.find_videos, b.get("items") or [])
    return jsonify(job=job.id)


@app.post("/api/search")
def search():
    b = request.get_json(force=True)
    res = stock.search(b.get("query", ""), keys(), b.get("sources") or ["pexels", "pixabay"])
    return jsonify(results=[stock.public(c) for c in res[:30]])


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8000)), debug=False, threaded=True)
