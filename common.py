"""Outils partagés : clés, tâches de fond, ffmpeg."""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid

# LUMINA_DATA : dossier de travail de « Lumina sur ton ordinateur » (sinon le dossier temporaire du serveur)
LOCAL = os.environ.get("LUMINA_LOCAL") == "1"


def _mem_mb():
    """Mémoire réellement disponible pour Lumina (limite du serveur Render, sinon mémoire de la machine)."""
    for p in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        try:
            v = open(p).read().strip()
            if v.isdigit() and int(v) < 1 << 50:
                return int(v) // (1024 * 1024)
        except Exception:  # noqa
            pass
    try:
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // (1024 * 1024)
    except Exception:  # noqa
        return 8192


MEM_MB = _mem_mb()
# travaux lourds en même temps (découpe de vidéos) : 1 sous 1 Go, 2 avec 2 Go, 4 sur un ordinateur
HEAVY_N = 4 if LOCAL else (1 if MEM_MB < 1200 else 2 if MEM_MB < 3000 else 3)
BASE = os.environ.get("LUMINA_DATA") or os.path.join(tempfile.gettempdir(), "lumina")
os.makedirs(BASE, exist_ok=True)


def env_key(*hints, prefix=None):
    """Trouve une clé dans les variables d'environnement, même mal nommée."""
    for k, v in os.environ.items():
        v = (v or "").strip().strip('"').strip("'").strip()
        if v and any(h in k.upper() for h in hints):
            return v
    if prefix:
        for v in os.environ.values():
            v = (v or "").strip().strip('"').strip("'")
            if v.startswith(prefix) and len(v) > 20:
                return v
    return ""


class Keys:
    """Clés envoyées par le navigateur (Réglages), avec repli sur l'environnement."""

    def __init__(self, headers=None):
        h = headers or {}

        def g(name, *hints, prefix=None):
            v = (h.get(name) or "").strip()
            return v or env_key(*hints, prefix=prefix)

        self.groq = g("X-Groq", "GROQ", prefix="gsk_")
        self.pexels = g("X-Pexels", "PEXELS")
        self.pixabay = g("X-Pixabay", "PIXABAY")
        self.minimax = g("X-Minimax", "MINIMAX")
        self.minimax_base = (h.get("X-Minimax-Base") or "").strip() or "https://api.minimax.io"
        self.ai33 = g("X-Ai33", "AI33")
        self.eleven = g("X-Eleven", "ELEVEN")
        self.supadata = g("X-Supadata", "SUPADATA")
        self.gemini = g("X-Gemini", "GEMINI")
        self.brave = g("X-Brave", "BRAVE")
        self.claude = g("X-Claude", "ANTHROPIC", prefix="sk-ant-")

    def as_dict(self):
        return {"groq": self.groq, "pexels": self.pexels, "pixabay": self.pixabay,
                "minimax": self.minimax, "minimax_base": self.minimax_base}


# ---------------------------------------------------------------------------
# Tâches de fond
# ---------------------------------------------------------------------------

JOBS = {}
JOBS_LOCK = threading.Lock()


class Cancelled(Exception):
    pass


class Job:
    def __init__(self, kind, title=""):
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.title = title
        self.status = "en_cours"   # en_cours | termine | erreur | annule
        self.progress = 0.0
        self.message = "Démarrage…"
        self.result = None
        self.error = ""
        self.created = time.time()
        self.cancel = False
        self.log = []   # journal en direct (recherche des visuels…)
        with JOBS_LOCK:
            JOBS[self.id] = self

    def step(self, progress=None, message=None):
        if self.cancel:
            raise Cancelled()
        if progress is not None:
            self.progress = max(0.0, min(1.0, float(progress)))
        if message:
            self.message = message

    def to_dict(self):
        return {"id": self.id, "kind": self.kind, "title": self.title, "status": self.status,
                "progress": round(self.progress, 4), "message": self.message,
                "result": self.result, "error": self.error, "log": self.log[-40:]}


def run_job(job, fn, *args, **kwargs):
    def target():
        try:
            job.result = fn(job, *args, **kwargs)
            job.status = "termine"
            job.progress = 1.0
            if "✓" not in (job.message or ""):
                job.message = "Terminé ✓"
        except Cancelled:
            job.status = "annule"
            job.message = "Annulé"
        except Exception as e:  # noqa
            import traceback
            traceback.print_exc()
            job.status = "erreur"
            job.error = str(e)[:600] or e.__class__.__name__
            job.message = "Erreur"
    threading.Thread(target=target, daemon=True).start()
    return job


def cleanup_old(max_age_h=30):
    """Supprime les vieux projets pour ne pas remplir le disque du serveur (sur ton ordinateur : après 30 jours)."""
    if LOCAL:
        max_age_h = 24 * 30
    now = time.time()
    for name in os.listdir(BASE):
        p = os.path.join(BASE, name)
        try:
            if os.path.isdir(p) and now - os.path.getmtime(p) > max_age_h * 3600:
                shutil.rmtree(p, ignore_errors=True)
        except OSError:
            pass
    with JOBS_LOCK:
        for k in [k for k, j in JOBS.items() if now - j.created > max_age_h * 3600]:
            JOBS.pop(k, None)


# ---------------------------------------------------------------------------
# ffmpeg
# ---------------------------------------------------------------------------

def run(cmd, timeout=None):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("ffmpeg : " + (r.stderr or "")[-700:])
    return r


def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=nw=1:nk=1", path], capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        raise RuntimeError("Fichier audio/vidéo illisible.")


def save_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def fmt_time(sec):
    sec = int(round(sec))
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"
