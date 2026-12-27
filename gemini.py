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


_TIRED = {}   # modèles dont le quota gratuit est épuisé : (clé, modèle) -> heure de fin


def _usable(key, n):
    return _TIRED.get((key, n), 0) < time.time()


def model(key):
    """Choisit tout seul le meilleur modèle « Flash » disponible pour cette clé (résiste aux changements de nom de Google).
    Si le quota gratuit d'un modèle est épuisé, on passe au suivant (souvent « lite », bien plus généreux)."""
    if key in _MODEL and time.time() - _MODEL[key][0] < 6 * 3600 and _usable(key, _MODEL[key][1]):
        return _MODEL[key][1]
    if key in _MODEL and time.time() - _MODEL[key][0] < 6 * 3600 and len(_MODEL[key]) > 2:
        for n in _MODEL[key][2]:
            if _usable(key, n):
                return n
        raise GeminiError("Quota gratuit Gemini épuisé pour le moment")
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
    order = sorted(stable, key=lambda n: (_ver(n), "lite" not in n, -len(n)), reverse=True)
    ok = [n for n in order if _usable(key, n)] or order
    _MODEL[key] = (time.time(), ok[0], order)
    return ok[0]


def _part(url):
    m = re.match(r"data:(image/[\w+.-]+);base64,(.*)", url, re.S)
    if not m:
        raise GeminiError("Image illisible")
    return {"inline_data": {"mime_type": m.group(1), "data": m.group(2)}}


def salvage(txt):
    """Réponse coupée en plein milieu : on garde toutes les cases complètes au lieu de tout jeter."""
    items = []
    for m in re.finditer(r"\{[^{}]*\}", txt):
        try:
            o = json.loads(m.group(0))
        except json.JSONDecodeError:
            continue
        if isinstance(o, dict) and o:
            items.append(o)
    return items


def generate(key, prompt, images=(), json_mode=True, max_tokens=2000, temperature=0.4, job=None, tries=8, list_key=None):
    if not key:
        raise GeminiError("Ajoute ta clé Gemini dans Réglages.")
    name = model(key)
    # les modèles Gemini récents « réfléchissent » avant de répondre et cette réflexion mange la place de la réponse :
    # on la réduit au minimum et on laisse large pour la réponse
    gc = {"temperature": temperature, "maxOutputTokens": max(8192, max_tokens)}
    if re.search(r"gemini-(3|[4-9])", name):
        gc["thinkingConfig"] = {"thinkingLevel": "low"}
    elif "2.5" in name:
        gc["thinkingConfig"] = {"thinkingBudget": 0 if "flash" in name else 512}
    body = {"contents": [{"role": "user", "parts": [{"text": prompt}] + [_part(u) for u in images]}],
            "generationConfig": gc}
    if json_mode:
        body["generationConfig"]["responseMimeType"] = "application/json"
    last, bad, n429 = "", 0, 0
    for _ in range(tries):
        try:
            r = requests.post(f"{API}/models/{name}:generateContent", params={"key": key}, json=body, timeout=180)
        except requests.RequestException as e:
            last = str(e)[:150]
            time.sleep(3)
            continue
        if r.status_code == 429:
            n429 += 1
        if r.status_code == 429 and (re.search(r"PerDay|per day|daily", r.text, re.I) or n429 >= 1):
            # quota du jour épuisé pour ce modèle : on change de modèle tout de suite au lieu d'attendre
            _TIRED[(key, name)] = time.time() + (6 * 3600 if re.search(r"PerDay|per day|daily", r.text, re.I) else 600)
            n429 = 0
            nxt = model(key)   # lève une erreur si plus aucun modèle n'a de quota : l'appelant passe alors à Groq
            print(f"Gemini {name} : limite gratuite atteinte, je passe à {nxt}", flush=True)
            if nxt == name:
                raise GeminiError("Quota gratuit Gemini épuisé pour le moment")
            name = nxt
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
        if r.status_code == 400 and "thinking" in r.text.lower() and "thinkingConfig" in body["generationConfig"]:
            body["generationConfig"].pop("thinkingConfig", None)  # ce modèle ne connaît pas ce réglage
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
            if list_key:
                got = salvage(txt)
                if got:
                    print(f"Gemini : réponse coupée, {len(got)} éléments récupérés", flush=True)
                    return {list_key: got}
            last = "réponse illisible"
            bad += 1
            print(f"Gemini : réponse illisible ({len(txt)} caractères) {txt[-120:]!r}", flush=True)
            if bad >= 2:  # inutile de gaspiller le quota en répétant la même demande
                break
    raise GeminiError("Gemini n'a pas pu répondre (" + last + ")")


def check(key):
    return {"ok": True, "msg": f"marche ✓ ({model(key)})"}


def b64(path):
    with open(path, "rb") as fh:
        return "data:image/jpeg;base64," + base64.b64encode(fh.read()).decode()
