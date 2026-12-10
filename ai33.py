"""Connexion à ai33.pro (OpenSpeaker) : voix ElevenLabs, MiniMax, clones, Fish Audio… via une seule clé."""
import os
import time

import requests

BASE = os.environ.get("AI33_BASE", "https://api.ai33.pro").rstrip("/")
PROVIDERS = [("clone", "Mes voix clonées"), ("minimax", "MiniMax"), ("elevenlabs", "ElevenLabs"),
             ("fishaudio", "Fish Audio"), ("edge", "Edge (gratuit)")]
_TASK_PATH = {"p": None}


class Ai33Error(Exception):
    pass


def _h(key):
    if not key:
        raise Ai33Error("Ajoute ta clé ai33 dans Réglages (elle s'obtient après achat de crédits premium sur ai33.pro).")
    return {"xi-api-key": key.strip()}


def _check(r):
    try:
        d = r.json()
    except Exception:
        raise Ai33Error(f"ai33 a répondu de façon illisible (HTTP {r.status_code}).")
    if r.status_code in (401, 403):
        raise Ai33Error("Clé ai33 refusée : vérifie-la dans Réglages (il faut des crédits premium).")
    if r.status_code == 402:
        raise Ai33Error("Crédits ai33 insuffisants : recharge ton compte ai33.pro.")
    if r.status_code >= 400 or d.get("success") is False:
        msg = d.get("message") or d.get("error") or d.get("detail") or f"HTTP {r.status_code}"
        if isinstance(msg, dict):
            msg = msg.get("message") or str(msg)
        raise Ai33Error(f"ai33 : {str(msg)[:200]}")
    return d


def voices(key, provider="clone", search="", page_size=100, language=""):
    params = {"provider": provider, "page_size": page_size}
    if search:
        params["search"] = search
    if language:
        params["language"] = language
    r = requests.get(BASE + "/v3/voices", params=params, headers=_h(key), timeout=30)
    d = _check(r)
    out = []
    for v in d.get("data") or []:
        vid = v.get("voice_id")
        if vid:
            lab = v.get("labels") if isinstance(v.get("labels"), dict) else {}
            tags = v.get("tags") if isinstance(v.get("tags"), list) else []
            out.append({"id": vid, "name": v.get("name") or vid, "language": v.get("language") or lab.get("language") or "",
                        "gender": v.get("gender") or lab.get("gender") or "",
                        "preview": v.get("preview_url") or v.get("sample_url") or v.get("demo_url") or v.get("preview") or "",
                        "description": str(v.get("description") or lab.get("description") or "")[:300],
                        "accent": v.get("accent") or lab.get("accent") or "", "age": v.get("age") or lab.get("age") or "",
                        "use_case": v.get("use_case") or lab.get("use_case") or "", "category": v.get("category") or "",
                        "labels": {k: str(x)[:40] for k, x in lab.items()}, "tags": [str(t)[:30] for t in tags[:12]]})
    return out


def _find_audio_url(obj):
    """Cherche l'adresse du fichier audio dans la réponse, quel que soit son nom de champ."""
    best = None
    stack = [("", obj)]
    while stack:
        k, v = stack.pop()
        if isinstance(v, dict):
            stack += list(v.items())
        elif isinstance(v, list):
            stack += [(k, x) for x in v]
        elif isinstance(v, str) and v.startswith("http"):
            low = v.lower().split("?")[0]
            if low.endswith((".mp3", ".wav", ".m4a", ".ogg", ".aac")):
                return v
            if any(w in k.lower() for w in ("audio", "output", "result", "url", "file")) and "preview" not in k.lower():
                best = best or v
    return best


def _status(d):
    s = ""
    for src in (d, d.get("data") if isinstance(d.get("data"), dict) else {}):
        s = s or str(src.get("status") or src.get("state") or "")
    return s.lower()


def _get_task(key, task_id):
    paths = [_TASK_PATH["p"]] if _TASK_PATH["p"] else ["/v3/task/{}", "/v3/tasks/{}", "/v1/task/{}", "/v1/tasks/{}"]
    last = None
    for p in paths:
        try:
            r = requests.get(BASE + p.format(task_id), headers=_h(key), timeout=30)
        except requests.RequestException as e:
            last = str(e)[:100]
            continue
        if r.status_code == 404 and not _TASK_PATH["p"]:
            last = "404"
            continue
        d = _check(r)
        _TASK_PATH["p"] = p
        return d
    raise Ai33Error(f"Impossible de suivre la génération ai33 ({last}).")


def tts(job, key, text, voice_id, out_path, speed=1.0, timeout_s=3600):
    """Lance la synthèse (tâche de fond chez ai33) puis attend et télécharge l'audio."""
    data = {"text": text, "voice_id": voice_id, "speed": str(max(0.5, min(1.5, float(speed)))),
            "with_transcript": "false", "file_name": "lumina-voix"}
    r = requests.post(BASE + "/v3/text-to-speech", files={k: (None, v) for k, v in data.items()},
                      headers=_h(key), timeout=120)
    d = _check(r)
    task_id = d.get("task_id") or (d.get("data") or {}).get("task_id")
    url = _find_audio_url(d)
    t0 = time.time()
    while not url:
        if not task_id:
            raise Ai33Error("ai33 n'a pas renvoyé de tâche.")
        if time.time() - t0 > timeout_s:
            raise Ai33Error("ai33 met trop de temps à générer la voix. Réessaie plus tard.")
        job.step(min(0.9, 0.05 + (time.time() - t0) / 900), f"ai33 génère ta voix… ({int(time.time() - t0)} s)")
        time.sleep(5)
        d = _get_task(key, task_id)
        st = _status(d)
        if st in ("failed", "error", "cancelled", "canceled"):
            msg = d.get("error_message") or d.get("message") or (d.get("data") or {}).get("error") or "échec"
            raise Ai33Error(f"ai33 n'a pas pu générer la voix : {str(msg)[:200]}")
        if st in ("done", "completed", "complete", "success", "succeeded", "finished") or not st:
            url = _find_audio_url(d)
    job.step(0.93, "Téléchargement de la voix…")
    with requests.get(url, stream=True, timeout=300) as rr:
        rr.raise_for_status()
        with open(out_path + ".part", "wb") as f:
            for chunk in rr.iter_content(1 << 16):
                f.write(chunk)
    os.replace(out_path + ".part", out_path)
    return out_path


def clone(key, name, filename, data):
    """Crée une voix à partir d'un extrait (voix conçue ailleurs, ou ta propre voix)."""
    if not key:
        raise RuntimeError("Ajoute ta clé ai33 dans Réglages.")
    r = requests.post(BASE + "/v3/text-to-speech/voice-clone", headers=_h(key), timeout=180,
                      data={"voice_name": name}, files={"audio_file": (filename or "voix.mp3", data)})
    try:
        j = r.json()
    except Exception:  # noqa
        j = {}
    if r.status_code in (401, 403):
        raise RuntimeError("Clé ai33 refusée : vérifie-la dans Réglages (il faut des crédits premium).")
    if r.status_code >= 400 or not j.get("success", True):
        raise RuntimeError("ai33 a refusé la création de la voix : " + str(j.get("message") or j.get("error") or r.text)[:200])
    vid = (j.get("data") or {}).get("voice_id") or j.get("voice_id")
    if not vid:
        raise RuntimeError("ai33 n'a pas renvoyé d'identifiant de voix.")
    return f"clone_{vid}"
