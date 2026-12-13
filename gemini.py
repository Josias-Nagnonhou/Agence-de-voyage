"""Google Gemini (clé gratuite de Google AI Studio) : regarde les images bien plus vite que la version gratuite de Groq."""
import base64
import json
import re
import time

import requests

API = "https://generativelanguage.googleapis.com/v1beta"
_MODEL = {}


class GeminiError(Exception):
    pass


def _ver(name):
    m = re.search(r"gemini-(\d+(?:\.\d+)?)", name)
    return float(m.group(1)) if m else 0.0


def model(key):
    """Choisit tout seul le meilleur modèle « Flash » disponible pour cette clé (résiste aux changements de nom de Google)."""
    if key in _MODEL and time.time() - _MODEL[key][0] < 6 * 3600:
        return _MODEL[key][1]
    r = requests.get(f"{API}/models", params={"key": key, "pageSize": 200}, timeout=20)
    if r.status_code in (400, 401, 403):
        raise GeminiError("Clé Gemini refusée : vérifie-la dans Réglages.")
    r.raise_for_status()
    names = [m["name"].split("/", 1)[-1] for m in r.json().get("models", [])
             if "generateContent" in (m.get("supportedGenerationMethods") or [])]
    good = [n for n in names if "flash" in n and not re.search(r"image|tts|live|audio|thinking|exp|8b", n)]
    stable = [n for n in good if "preview" not in n] or good
    if not stable:
        raise GeminiError("Aucun modèle Gemini Flash disponible pour cette clé.")
    best = max(stable, key=lambda n: (_ver(n), "lite" not in n, -len(n)))
    _MODEL[key] = (time.time(), best)
    return best


def _part(url):
    m = re.match(r"data:(image/[\w+.-]+);base64,(.*)", url, re.S)
    if not m:
        raise GeminiError("Image illisible")
    return {"inline_data": {"mime_type": m.group(1), "data": m.group(2)}}


def generate(key, prompt, images=(), json_mode=True, max_tokens=2000, temperature=0.4, job=None, tries=8):
    if not key:
        raise GeminiError("Ajoute ta clé Gemini dans Réglages.")
    name = model(key)
    body = {"contents": [{"role": "user", "parts": [{"text": prompt}] + [_part(u) for u in images]}],
            "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens}}
    if json_mode:
        body["generationConfig"]["responseMimeType"] = "application/json"
    last = ""
    for _ in range(tries):
        try:
            r = requests.post(f"{API}/models/{name}:generateContent", params={"key": key}, json=body, timeout=180)
        except requests.RequestException as e:
            last = str(e)[:150]
            time.sleep(3)
            continue
        if r.status_code == 429 or r.status_code >= 500:
            m = re.search(r"retry in ([\d.]+)s", r.text)
            w = min(60, float(m.group(1)) + 1) if m else 15
            last = f"{name} : limite ({r.status_code})"
            print(f"Gemini {name} : pause {int(w)} s ({r.status_code})", flush=True)
            if job:
                job.step(message=f"Pause de {int(w)} s (limite gratuite Gemini)…")
            time.sleep(w)
            continue
        if r.status_code >= 400:
            print(f"Gemini {name} refusé ({r.status_code}) : {r.text[:220]}", flush=True)
            raise GeminiError(f"Gemini a refusé ({r.status_code})")
        d = r.json()
        txt = "".join(p.get("text", "") for c in d.get("candidates", [])[:1] for p in c.get("content", {}).get("parts", []))
        if not json_mode:
            return txt.strip()
        txt = re.sub(r"^```(?:json)?\s*|\s*```$", "", txt.strip())
        try:
            return json.loads(txt)
        except json.JSONDecodeError:
            m = re.search(r"\{.*\}|\[.*\]", txt, re.S)
            if m:
                try:
                    return json.loads(m.group(0))
                except json.JSONDecodeError:
                    pass
            last = "réponse illisible"
            print(f"Gemini : réponse illisible {txt[:200]!r}", flush=True)
    raise GeminiError("Gemini n'a pas pu répondre (" + last + ")")


def check(key):
    return {"ok": True, "msg": f"marche ✓ ({model(key)})"}


def b64(path):
    with open(path, "rb") as fh:
        return "data:image/jpeg;base64," + base64.b64encode(fh.read()).decode()
