"""Le « cerveau » de Lumina : une seule porte d'entrée vers l'IA, qui ne dépend d'aucun fournisseur.

On essaie dans l'ordre les IA dont tu as mis une clé : Gemini, puis Groq, puis (seulement si tu en as mis une) Claude.
Une IA qui a atteint sa limite ou qui ne répond pas est mise de côté 10 minutes et on passe tout de suite à la suivante.
Si aucune ne répond, l'appelant utilise sa solution sans IA : le montage ne s'arrête jamais à cause d'une IA.
"""
import threading
import time

import ai
import gemini

_LOCK = threading.Lock()
_PAUSE = {}          # fournisseur -> heure jusqu'à laquelle on ne l'essaie plus
PAUSE_S = 600
LAST = {"used": "", "at": 0}


class BrainUnavailable(Exception):
    pass


def _paused(name):
    with _LOCK:
        return _PAUSE.get(name, 0) > time.time()


def _pause(name, err):
    msg = str(err).lower()
    # limite atteinte, plus de crédit, surcharge : on met de côté ; mauvaise demande : on ne pénalise pas
    if any(w in msg for w in ("429", "quota", "limit", "limite", "crédit", "credit", "surcharg", "overload", "503", "500",
                              "timeout", "délai", "connexion", "refusée", "invalid api key", "clé")):
        with _LOCK:
            _PAUSE[name] = time.time() + PAUSE_S


def providers(keys):
    out = []
    if getattr(keys, "gemini", ""):
        out.append("gemini")
    if getattr(keys, "groq", ""):
        out.append("groq")
    if getattr(keys, "claude", ""):
        out.append("claude")   # facultatif : jamais nécessaire
    return out


def ask_json(keys, prompt, max_tokens=6000, temperature=0.4, job=None, list_key=None, what="l'IA"):
    names = providers(keys)
    if not names:
        raise BrainUnavailable("Aucune clé d'IA (Gemini ou Groq) : Lumina continue sans IA.")
    order = [n for n in names if not _paused(n)] or names   # toutes en pause : on retente quand même
    last = None
    for n in order:
        try:
            if n == "gemini":
                r = gemini.generate(keys.gemini, prompt, json_mode=True, max_tokens=min(8192, max_tokens + 2000),
                                    temperature=temperature, job=job, list_key=list_key, tries=3)
            elif n == "groq":
                r = ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True,
                            max_tokens=min(8000, max_tokens), temperature=temperature, job=job, tries=3)
            else:
                import claude
                r = claude.chat(keys.claude, [{"role": "user", "content": prompt}], json_mode=True,
                                max_tokens=max_tokens, temperature=temperature, job=job, tries=2)
            LAST.update(used=n, at=time.time())
            return r
        except Exception as e:  # noqa
            last = e
            _pause(n, e)
            print(f"{what} : {n} indisponible ({str(e)[:120]}), on passe à l'IA suivante", flush=True)
    raise BrainUnavailable(f"Aucune IA n'a répondu ({str(last)[:160]}) : Lumina continue sans IA.")


def status(keys):
    now = time.time()
    return [{"name": n, "paused_s": max(0, int(_PAUSE.get(n, 0) - now))} for n in providers(keys)]
