"""Compte Lumina : la même chose sur l'ordinateur et sur le téléphone.

Un seul compte par serveur Lumina (c'est ton outil). Il garde :
- tes réglages, tes chaînes, ta liste « Mes vidéos », tes clés… (un document « état ») ;
- tes musiques et tes voix (envoyées une seule fois, puis réutilisées par le montage sur le serveur) ;
- une copie de chaque projet (texte + voix), pour qu'un projet ne disparaisse plus quand le serveur redémarre.

Tout est rangé dans LUMINA_SYNC_DIR : ce dossier doit être sur un disque permanent pour survivre aux redémarrages.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import threading
import time

from common import BASE

SYNC_DIR = os.environ.get("LUMINA_SYNC_DIR") or os.path.join(BASE, "sync")
PERSISTENT = bool(os.environ.get("LUMINA_SYNC_DIR"))
os.makedirs(SYNC_DIR, exist_ok=True)
STORES = ("music", "voices")
_ID = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
_LOCK = threading.Lock()


def _p(*a):
    return os.path.join(SYNC_DIR, *a)


def _read(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa
        return default


def _write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def disk_info():
    try:
        u = shutil.disk_usage(SYNC_DIR)
        return {"free_mb": u.free // 1_000_000, "total_mb": u.total // 1_000_000}
    except Exception:  # noqa
        return {}


# ---------------- compte ----------------
def _hash(pw, salt):
    return hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), 200_000).hex()


def has_account():
    return os.path.exists(_p("account.json"))


def create_account(pw):
    pw = (pw or "").strip()
    if len(pw) < 6:
        raise ValueError("Choisis un mot de passe d'au moins 6 caractères.")
    with _LOCK:
        if has_account():
            raise ValueError("Un compte existe déjà sur ce Lumina : connecte-toi avec son mot de passe.")
        salt = secrets.token_hex(16)
        _write(_p("account.json"), {"salt": salt, "hash": _hash(pw, salt), "created": time.time()})


_OK = {}


def verify(pw):
    pw = (pw or "").strip()
    if not pw:
        return False
    if _OK.get(pw, 0) > time.time():
        return True
    acc = _read(_p("account.json"))
    if not acc:
        return False
    ok = hmac.compare_digest(_hash(pw, acc["salt"]), acc["hash"])
    if ok:
        _OK.clear()
        _OK[pw] = time.time() + 600
    return ok


# ---------------- état (réglages, chaînes, liste des vidéos…) ----------------
def get_state():
    return _read(_p("state.json"), {"at": 0, "data": {}})


def put_state(data, at):
    with _LOCK:
        cur = get_state()
        if at < cur.get("at", 0):
            return cur, False
        st = {"at": at, "data": data}
        _write(_p("state.json"), st)
        return st, True


# ---------------- musiques et voix ----------------
def _check(store, bid):
    if store not in STORES or not _ID.match(bid or ""):
        raise ValueError("Élément inconnu.")


def blob_path(store, bid):
    _check(store, bid)
    return _p(store, bid + ".bin")


def has_blob(store, bid):
    try:
        return os.path.exists(blob_path(store, bid))
    except ValueError:
        return False


def save_blob(store, bid, stream, meta):
    path = blob_path(store, bid)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    n = 0
    with open(tmp, "wb") as f:
        while True:
            chunk = stream.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
            n += len(chunk)
    if n == 0:
        os.remove(tmp)
        raise ValueError("Fichier vide.")
    os.replace(tmp, path)
    meta = dict(meta or {})
    meta.update({"id": bid, "size": n, "at": meta.get("at") or time.time() * 1000})
    _write(_p(store, bid + ".json"), meta)
    return meta


def list_blobs(store):
    _check(store, "x")
    d = _p(store)
    out = []
    if os.path.isdir(d):
        for fn in os.listdir(d):
            if fn.endswith(".json") and os.path.exists(os.path.join(d, fn[:-5] + ".bin")):
                m = _read(os.path.join(d, fn))
                if m:
                    out.append(m)
    return out


def delete_blob(store, bid):
    for ext in (".bin", ".json"):
        try:
            os.remove(_p(store, bid + ext))
        except (OSError, ValueError):
            pass


# ---------------- copie des projets (ne plus jamais perdre un projet au redémarrage) ----------------
def mirror_project(proj):
    """Appelé à chaque enregistrement d'un projet : garde son texte et sa voix hors du dossier temporaire."""
    try:
        pid = proj.get("id") or ""
        if not _ID.match(pid):
            return
        d = _p("projects", pid)
        os.makedirs(d, exist_ok=True)
        audio = proj.get("audio") or ""
        ext = os.path.splitext(audio)[1].lower() or ".mp3"
        dst = os.path.join(d, "voix" + ext)
        if audio and os.path.exists(audio) and (not os.path.exists(dst) or os.path.getsize(dst) != os.path.getsize(audio)):
            shutil.copyfile(audio, dst + ".part")
            os.replace(dst + ".part", dst)
        data = dict(proj)
        data["audio_ext"] = ext
        data.pop("audio", None)
        _write(os.path.join(d, "project.json"), data)
    except Exception as e:  # noqa — la copie est un plus, elle ne doit jamais casser le travail
        print("Copie du projet impossible :", e, flush=True)


def restore_project(pid, project_dir):
    """Remet un projet effacé du dossier temporaire à partir de sa copie. Renvoie le projet ou None."""
    if not _ID.match(pid or ""):
        return None
    d = _p("projects", pid)
    data = _read(os.path.join(d, "project.json"))
    if not data:
        return None
    ext = data.pop("audio_ext", ".mp3")
    src = os.path.join(d, "voix" + ext)
    if not os.path.exists(src):
        return None
    os.makedirs(project_dir, exist_ok=True)
    audio = os.path.join(project_dir, "voix" + ext)
    if not os.path.exists(audio):
        shutil.copyfile(src, audio)
    data["audio"] = audio
    data["has_final"] = False
    return data


def forget_project(pid):
    if _ID.match(pid or ""):
        shutil.rmtree(_p("projects", pid), ignore_errors=True)
