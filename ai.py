"""Appels à l'IA (Groq) : texte, images, transcription."""
import json
import os
import re
import time

import requests

CHAT_MODELS = [m.strip() for m in os.environ.get(
    "GROQ_CHAT_MODELS", "openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b").split(",") if m.strip()]
VISION_MODELS = [m.strip() for m in os.environ.get(
    "GROQ_VISION_MODELS", "qwen/qwen3.8-27b"
).split(",") if m.strip()]
STT_MODEL = os.environ.get("GROQ_STT_MODEL", "whisper-large-v3-turbo")
URL = "https://api.groq.com/openai/v1"


class AIError(Exception):
    pass


def _wait_time(r):
    try:
        msg = r.json().get("error", {}).get("message", "")
    except Exception:
        msg = r.text
    m = re.search(r"try again in (?:(\d+)m)?([\d.]+)s", msg)
    if m:
        return min(90.0, float(m.group(1) or 0) * 60 + float(m.group(2)) + 1)
    ra = r.headers.get("retry-after")
    try:
        return min(90.0, float(ra) + 1)
    except (TypeError, ValueError):
        return 20.0


def _parse_json(text):
    text = re.sub(r"<think>.*?</think>", "", text or "", flags=re.S).strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}|\[.*\]", text, re.S)
        if m:
            return json.loads(m.group(0))
        raise


def chat(key, messages, json_mode=False, max_tokens=6000, temperature=0.7, models=None, job=None, tries=6):
    if not key:
        raise AIError("Ajoute ta clé Groq dans Réglages pour utiliser l'IA.")
    last = ""
    for model in (models or CHAT_MODELS):
        for attempt in range(tries):
            payload = {"model": model, "messages": messages, "temperature": temperature,
                       "max_completion_tokens" if model.startswith("openai/") else "max_tokens": max_tokens}
            if model.startswith("openai/gpt-oss"):
                payload["reasoning_effort"] = "low"
            elif model.startswith("qwen/") and attempt == 0:
                payload["reasoning_effort"] = "none"  # pas de longue réflexion cachée : réponse directe
            if json_mode:
                payload["response_format"] = {"type": "json_object"}
            try:
                r = requests.post(URL + "/chat/completions", json=payload, timeout=240,
                                  headers={"Authorization": f"Bearer {key}"})
            except requests.RequestException as e:
                last = str(e)[:150]
                time.sleep(3)
                continue
            if r.status_code == 401:
                raise AIError("Clé Groq refusée : vérifie-la dans Réglages.")
            if r.status_code == 429:
                w = _wait_time(r)
                if "per day" in r.text.lower() or "tokens per day" in r.text.lower():
                    last = "limite journalière Groq atteinte pour " + model
                    break
                last = f"{model} : limite par minute Groq (pause de {int(w)} s)"
                print(f"IA {model} : limite par minute, pause {int(w)} s", flush=True)
                if job:
                    job.step(message=f"Pause de {int(w)} s (limite gratuite Groq)…")
                time.sleep(w)
                continue
            if r.status_code == 413 and max_tokens > 1200 and "tokens per minute" in r.text.lower():
                # demande trop grosse pour la limite gratuite : on réserve moins de place pour la réponse et on réessaie
                m = re.search(r"Limit (\d+), Requested (\d+)", r.text)
                over = (int(m.group(2)) - int(m.group(1))) if m else 1500
                max_tokens = max(1000, max_tokens - over - 300)
                print(f"IA {model} : demande trop grosse, réponse réduite à {max_tokens}", flush=True)
                continue
            if r.status_code == 400 and payload.get("reasoning_effort") == "none" and "reason" in r.text.lower():
                payload.pop("reasoning_effort", None)
                try:
                    r = requests.post(URL + "/chat/completions", json=payload, timeout=240, headers={"Authorization": f"Bearer {key}"})
                except requests.RequestException as e:
                    last = str(e)[:150]
                    continue
            if r.status_code >= 400 and json_mode and payload.get("response_format") and re.search(r"response_format|json", r.text, re.I):
                # ce modèle n'accepte pas le mode JSON : on redemande sans, la réponse sera lue quand même
                print(f"IA {model} : mode JSON refusé, nouvel essai sans", flush=True)
                payload.pop("response_format", None)
                try:
                    r = requests.post(URL + "/chat/completions", json=payload, timeout=240, headers={"Authorization": f"Bearer {key}"})
                except requests.RequestException as e:
                    last = str(e)[:150]
                    continue
            if r.status_code >= 400:
                last = f"{model} : {r.text[:200]}"
                print(f"IA {model} refusée ({r.status_code}) : {r.text[:220]}", flush=True)
                if r.status_code in (500, 502, 503):
                    time.sleep(4)
                    continue
                break
            content = r.json()["choices"][0]["message"].get("content") or ""
            content = re.sub(r"<think>.*?</think>", "", content, flags=re.S)
            if json_mode:
                try:
                    return _parse_json(content)
                except Exception:
                    last = "réponse JSON illisible"
                    print(f"IA {model} : réponse illisible : {content[:200]!r}", flush=True)
                    continue
            return content.strip()
    raise AIError("L'IA n'a pas pu répondre (" + last[:200] + ")")


VISION_MAX = int(os.environ.get("GROQ_VISION_MAX", "3"))  # qwen3.8-27b : 3 images par requête


def vision(key, image_urls, prompt, json_mode=True, max_tokens=1500, job=None):
    content = [{"type": "text", "text": prompt}] + [
        {"type": "image_url", "image_url": {"url": u}} for u in image_urls[:VISION_MAX]]
    # la limite gratuite (8 000 / minute) oblige à patienter entre deux planches : on attend jusqu'à ~5 minutes
    return chat(key, [{"role": "user", "content": content}], json_mode=json_mode,
                max_tokens=max_tokens, temperature=0.4, models=VISION_MODELS, job=job, tries=14)


def transcribe(key, path, language=None, timestamps=True, words=False):
    """Transcription Whisper (Groq). Renvoie (texte, segments[{start,end,text}])."""
    if not key:
        raise AIError("Ajoute ta clé Groq dans Réglages pour transcrire l'audio.")
    data = {"model": STT_MODEL, "response_format": "verbose_json" if timestamps or words else "json"}
    if words:
        data["timestamp_granularities[]"] = ["word", "segment"]
    if language:
        data["language"] = language
    last = ""
    for attempt in range(5):
        with open(path, "rb") as f:
            try:
                r = requests.post(URL + "/audio/transcriptions", data=data,
                                  files={"file": (os.path.basename(path), f, "audio/mpeg")},
                                  headers={"Authorization": f"Bearer {key}"}, timeout=300)
            except requests.RequestException as e:
                last = str(e)[:150]
                time.sleep(4)
                continue
        if r.status_code == 401:
            raise AIError("Clé Groq refusée : vérifie-la dans Réglages.")
        if r.status_code == 429:
            time.sleep(_wait_time(r))
            continue
        if r.status_code >= 400:
            last = r.text[:200]
            time.sleep(3)
            continue
        d = r.json()
        segs = [{"start": float(s["start"]), "end": float(s["end"]), "text": s.get("text", "").strip()}
                for s in d.get("segments") or []]
        if words:
            ws = [{"w": (w.get("word") or "").strip(), "s": float(w["start"]), "e": float(w["end"])}
                  for w in d.get("words") or [] if (w.get("word") or "").strip()]
            return (d.get("text") or "").strip(), segs, ws
        return (d.get("text") or "").strip(), segs
    raise AIError("Transcription impossible (" + last + ")")
