"""ElevenLabs en direct : tes voix (clonées, Voice Design, bibliothèque ajoutée à ton compte) et la synthèse vocale.

Un long script est découpé en morceaux aux fins de phrases ; chaque morceau est lu en tenant compte des morceaux
voisins (texte d'avant / d'après et identifiants des demandes précédentes) pour garder le même ton du début à la fin.
"""
import os
import re
import subprocess
import time

import requests

API = os.environ.get("ELEVEN_BASE", "https://api.elevenlabs.io").rstrip("/")
DEFAULT_MODEL = "eleven_multilingual_v2"


class ElevenError(Exception):
    pass


def _h(key):
    if not key:
        raise ElevenError("Ajoute ta clé ElevenLabs dans Réglages (Clés et IA).")
    return {"xi-api-key": key.strip()}


def _err(r):
    try:
        d = r.json()
        det = d.get("detail") if isinstance(d, dict) else d
        msg = det.get("message") if isinstance(det, dict) else str(det)
        status = det.get("status") if isinstance(det, dict) else ""
    except Exception:  # noqa
        msg, status = r.text[:200], ""
    if r.status_code == 401:
        return ElevenError("Clé ElevenLabs refusée : vérifie-la dans Réglages (et qu'elle a le droit « Text to Speech » et « Voices »).")
    if "quota" in str(status).lower() or "quota" in str(msg).lower() or r.status_code == 402:
        return ElevenError("Plus assez de caractères sur ton abonnement ElevenLabs pour ce texte.")
    if r.status_code == 429:
        return ElevenError("ElevenLabs est occupé (trop de demandes à la fois). Réessaie dans un instant.")
    return ElevenError(f"ElevenLabs : {str(msg)[:200]}")


def subscription(key):
    r = requests.get(API + "/v1/user/subscription", headers=_h(key), timeout=30)
    if r.status_code >= 400:
        raise _err(r)
    d = r.json()
    return {"used": int(d.get("character_count") or 0), "limit": int(d.get("character_limit") or 0),
            "tier": d.get("tier") or "", "reset": d.get("next_character_count_reset_unix")}


def check(key):
    s = subscription(key)
    left = max(0, s["limit"] - s["used"])
    return f"marche ✓ ({left:,} caractères restants ce mois)".replace(",", " ")


def models(key):
    r = requests.get(API + "/v1/models", headers=_h(key), timeout=30)
    if r.status_code >= 400:
        raise _err(r)
    out = []
    for m in r.json() or []:
        if not m.get("can_do_text_to_speech"):
            continue
        langs = [str(x.get("language_id") or "") for x in m.get("languages") or []]
        if langs and "fr" not in langs:
            continue
        out.append({"id": m.get("model_id"), "name": m.get("name") or m.get("model_id"),
                    "max": int(m.get("maximum_text_length_per_request") or 5000),
                    "cost": m.get("model_rates", {}).get("character_cost_multiplier") if isinstance(m.get("model_rates"), dict) else None})
    return out


def voices(key):
    """Toutes les voix de ton compte (pages de 100)."""
    out, token = [], None
    for _ in range(20):
        params = {"page_size": 100}
        if token:
            params["next_page_token"] = token
        r = requests.get(API + "/v2/voices", params=params, headers=_h(key), timeout=30)
        if r.status_code >= 400:
            raise _err(r)
        d = r.json()
        for v in d.get("voices") or []:
            lab = v.get("labels") if isinstance(v.get("labels"), dict) else {}
            cat = v.get("category") or ""
            out.append({"id": v.get("voice_id"), "name": v.get("name") or v.get("voice_id"),
                        "mine": cat in ("cloned", "generated", "professional", "famous"),
                        "category": cat, "preview": v.get("preview_url") or "",
                        "description": str(v.get("description") or lab.get("description") or "")[:300],
                        "language": lab.get("language") or "", "accent": lab.get("accent") or "",
                        "gender": lab.get("gender") or "", "age": lab.get("age") or "",
                        "use_case": lab.get("use_case") or ""})
        token = d.get("next_page_token")
        if not d.get("has_more") or not token:
            break
    return out


def split_text(text, size):
    """Morceaux d'au plus `size` caractères, coupés aux fins de paragraphes ou de phrases."""
    text = re.sub(r"[ \t]+", " ", text.strip())
    parts, cur = [], ""
    for para in re.split(r"\n\s*\n", text):
        for sent in re.split(r"(?<=[.!?…»])\s+", para.strip()):
            if not sent:
                continue
            while len(sent) > size:   # phrase interminable : coupe à une virgule ou un espace
                cut = max(sent.rfind(", ", 0, size), sent.rfind(" ", 0, size))
                cut = cut if cut > size // 2 else size
                if cur:
                    parts.append(cur)
                    cur = ""
                parts.append(sent[:cut].strip())
                sent = sent[cut:].strip()
            if len(cur) + len(sent) + 1 > size:
                parts.append(cur)
                cur = sent
            else:
                cur = (cur + " " + sent).strip() if cur else sent
        if cur and len(cur) > size * 0.6:
            parts.append(cur)
            cur = ""
        elif cur:
            cur += "\n\n"
    if cur.strip():
        parts.append(cur.strip())
    return [p.strip() for p in parts if p.strip()]


def tts(job, key, text, voice_id, out, speed=1.0, model=None, stability=0.5, similarity=0.75, style=0.0):
    model = model or DEFAULT_MODEL
    size = 2400
    try:
        for m in models(key):
            if m["id"] == model:
                size = max(500, min(4500, int(m["max"] * 0.8)))
    except Exception:  # noqa
        pass
    chunks = split_text(text, size)
    if not chunks:
        raise ElevenError("Le texte est vide.")
    tmp = out + "_parts"
    os.makedirs(tmp, exist_ok=True)
    files, prev_ids = [], []
    for i, ch in enumerate(chunks):
        if job:
            job.step(0.05 + 0.85 * i / len(chunks), f"ElevenLabs lit le texte ({i + 1}/{len(chunks)})…")
        body = {"text": ch, "model_id": model,
                "voice_settings": {"stability": stability, "similarity_boost": similarity, "style": style,
                                   "use_speaker_boost": True, "speed": max(0.7, min(1.2, float(speed or 1)))}}
        if i > 0:
            body["previous_text"] = chunks[i - 1][-600:]
        if i + 1 < len(chunks):
            body["next_text"] = chunks[i + 1][:300]
        if prev_ids and model != "eleven_v3":
            body["previous_request_ids"] = prev_ids[-3:]
        last = None
        for attempt in range(5):
            try:
                r = requests.post(f"{API}/v1/text-to-speech/{voice_id}", params={"output_format": "mp3_44100_128"},
                                  json=body, headers=_h(key), timeout=300)
            except requests.RequestException as e:
                last = ElevenError(f"Connexion à ElevenLabs coupée ({e.__class__.__name__}).")
                time.sleep(4 * (attempt + 1))
                continue
            if r.status_code == 429 or r.status_code >= 500:
                last = _err(r)
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code == 400 and "previous_request_ids" in body and "request" in r.text.lower():
                body.pop("previous_request_ids", None)   # ce modèle ne les accepte pas : on continue sans
                continue
            if r.status_code >= 400:
                raise _err(r)
            p = os.path.join(tmp, f"{i:04d}.mp3")
            with open(p, "wb") as f:
                f.write(r.content)
            files.append(p)
            rid = r.headers.get("request-id") or r.headers.get("x-request-id")
            if rid:
                prev_ids.append(rid)
            last = None
            break
        if last:
            raise last
    if job:
        job.step(0.94, "Assemblage de la voix…")
    lst = os.path.join(tmp, "list.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for p in files:
            f.write("file '" + p.replace("\\", "/") + "'\n")
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
                    "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", out], check=True, timeout=600)
    for p in files + [lst]:
        try:
            os.remove(p)
        except OSError:
            pass
    try:
        os.rmdir(tmp)
    except OSError:
        pass
    return out, len(chunks)
