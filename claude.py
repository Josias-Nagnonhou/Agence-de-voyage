"""Claude (Anthropic) : l'IA la plus soignée pour écrire les scripts et décider du montage, avec ta propre clé API."""
import json
import re
import time

import requests

API = "https://api.anthropic.com/v1/messages"
WRITER = "claude-opus-5-5"     # écriture des scripts : la meilleure qualité
DECIDER = "claude-sonnet-5-5"  # décisions de montage (quoi montrer, quoi chercher) : rapide et économique


class ClaudeError(RuntimeError):
    pass


def _json(text):
    t = (text or "").strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    try:
        return json.loads(t)
    except Exception:  # noqa
        m = re.search(r"\{.*\}|\[.*\]", t, re.S)
        if m:
            return json.loads(m.group(0))
        raise ClaudeError("Réponse de Claude illisible.")


def chat(key, messages, json_mode=False, max_tokens=4000, temperature=0.6, model=None, job=None, tries=5):
    """messages au format OpenAI (system/user/assistant). Renvoie le texte, ou le JSON lu si json_mode."""
    if not key:
        raise ClaudeError("Ajoute ta clé Claude (Anthropic) dans Réglages.")
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system" and isinstance(m["content"], str))
    msgs = [{"role": m["role"], "content": m["content"]} for m in messages if m["role"] in ("user", "assistant")]
    if json_mode:
        system += "\n\nRéponds uniquement avec du JSON valide, sans texte autour ni balises."
    body = {"model": model or DECIDER, "max_tokens": int(min(32000, max(256, max_tokens))), "messages": msgs, "temperature": temperature}
    if system.strip():
        body["system"] = system.strip()
    hdr = {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json"}
    last = ""
    for a in range(tries):
        if job:
            job.step()
        try:
            r = requests.post(API, headers=hdr, json=body, timeout=600)
        except requests.RequestException as e:
            last = str(e)
            time.sleep(3 + 4 * a)
            continue
        if r.status_code == 401:
            raise ClaudeError("Clé Claude refusée : vérifie-la dans Réglages (console.anthropic.com → API keys).")
        if r.status_code == 400 and "credit balance" in r.text.lower():
            raise ClaudeError("Ton compte Claude API n'a plus de crédit : recharge-le sur console.anthropic.com → Billing.")
        if r.status_code in (429, 500, 502, 503, 529):
            last = f"Claude occupé ({r.status_code})"
            wait = float(r.headers.get("retry-after") or (5 + 8 * a))
            if job:
                job.step(message=f"Claude est très demandé, nouvel essai dans {int(wait)} s…")
            time.sleep(min(60, wait))
            continue
        if not r.ok:
            raise ClaudeError(f"Claude : {r.text[:200]}")
        data = r.json()
        text = "".join(b.get("text", "") for b in data.get("content") or [] if b.get("type") == "text")
        return _json(text) if json_mode else text
    raise ClaudeError(last or "Claude ne répond pas, réessaie dans un instant.")


def check(key):
    """Petit test de la clé (quelques jetons)."""
    chat(key, [{"role": "user", "content": "Réponds juste : ok"}], max_tokens=10, temperature=0, tries=2)
    return True


def smart_chat(keys, messages, json_mode=False, max_tokens=4000, temperature=0.6, job=None, writer=False):
    """Claude si tu as mis ta clé (Opus pour écrire, Sonnet pour décider), sinon Groq comme avant."""
    import ai
    k = getattr(keys, "claude", "")
    if k:
        try:
            return chat(k, messages, json_mode=json_mode, max_tokens=max_tokens, temperature=temperature,
                        model=WRITER if writer else DECIDER, job=job)
        except ClaudeError as e:
            if not keys.groq:
                raise
            print("Claude indisponible, passage à Groq :", e, flush=True)
            if job:
                job.step(message=f"Claude indisponible ({str(e)[:80]}) : je continue avec Groq…")
    return ai.chat(keys.groq, messages, json_mode=json_mode, max_tokens=max_tokens, temperature=temperature, job=job)
