"""Niche foot : l'IA lit le script et propose les séquences / images à aller chercher soi-même (YouTube, X, Instagram…)."""
import re

import ai
import gemini

WPM = 150
CHUNK = 900  # mots par morceau envoyé à l'IA

PROMPT = """Tu es le monteur d'une chaîne YouTube francophone ({kind}). Le texte ci-dessous est un passage de la voix off.{ctx}
Pour illustrer ce passage, propose les séquences vidéo ou images RÉELLES que le monteur doit aller chercher lui-même sur Internet.

Règles :
- Une idée tous les 2 à 4 phrases environ, dans l'ordre du texte. Rien d'inventé : appuie-toi sur ce que dit le texte (joueurs, matchs, dates, lieux, déclarations).
- Sois très concret : quel joueur, quel match, quel moment (but, célébration, sortie du terrain, conférence de presse, présentation officielle, entraînement, tribune, coach au bord du terrain, photo d'archive…).
- "recherche" : les mots exacts à taper dans YouTube ou X pour trouver la séquence (noms propres bien orthographiés + match/saison + mot comme highlights, goal, press conference, celebration). Mélange français et anglais si ça trouve plus de résultats.
- "plan_b" : une alternative facile à trouver si la séquence exacte n'existe pas (autre image du même joueur, du stade, du coach…).
- "type" : un seul parmi : {types}.
- Quand le texte cite un chiffre fort (score, montant, statistique), tu peux proposer "statistique à l'écran" : la séquence est alors le chiffre à afficher.
- "passage" : les premiers mots exacts de la phrase concernée (8 à 12 mots maximum, recopiés du texte).

Passage {n}/{total} de la voix off :
<<<
{texte}
>>>

Réponds uniquement en JSON : {{"sequences": [{{"passage": "…", "type": "…", "quoi": "description précise de la séquence", "recherche": "…", "plan_b": "…"}}]}}"""


def _chunks(script):
    """Découpe le script en morceaux d'environ CHUNK mots, sans couper une phrase ; garde la position (en mots) de chaque morceau."""
    sents = re.split(r"(?<=[.!?…])\s+", script.strip())
    out, cur, start, pos = [], [], 0, 0
    for s in sents:
        n = len(s.split())
        if cur and sum(len(x.split()) for x in cur) + n > CHUNK:
            out.append((start, " ".join(cur)))
            cur, start = [], pos
        cur.append(s)
        pos += n
    if cur:
        out.append((start, " ".join(cur)))
    return out


def _norm(t):
    return re.sub(r"[^a-z0-9]+", " ", (t or "").lower().translate(str.maketrans("àâäéèêëîïôöùûüç’", "aaaeeeeiioouuuc'"))).strip()


def _word_index(words_norm, passage, start):
    """Position (en mots) du passage cité dans le script, pour estimer à quelle minute il tombe."""
    p = _norm(passage).split()[:6]
    if len(p) < 2:
        return None
    k = len(p)
    for i in range(start, len(words_norm) - k + 1):
        if words_norm[i:i + k] == p:
            return i
    for i in range(start, len(words_norm) - 2):  # repli : les 3 premiers mots
        if words_norm[i:i + 3] == p[:3]:
            return i
    return None


def _ask(keys, prompt, job):
    if getattr(keys, "claude", ""):
        import claude
        try:
            return claude.chat(keys.claude, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=8000, temperature=0.4, job=job)
        except Exception as e:  # noqa
            print("Claude indisponible, autre IA :", e, flush=True)
    if keys.gemini:
        try:
            return gemini.generate(keys.gemini, prompt, json_mode=True, max_tokens=6000, temperature=0.4, job=job, list_key="sequences")
        except Exception as e:  # noqa
            if not keys.groq:
                raise
            print("Séquences : Gemini indisponible, passage à Groq :", e, flush=True)
    return ai.chat(keys.groq, [{"role": "user", "content": prompt}], json_mode=True, max_tokens=6000, temperature=0.4, job=job)


TYPES_FOOT = ("action de match, but, célébration, conférence de presse, interview, présentation officielle, entraînement, "
              "vestiaire / coulisses, supporters / stade, photo, archive, statistique à l'écran")
TYPES_ALL = ("archive filmée, photo d'époque, lieu, personnage, discours / interview, reportage, document / carte, "
             "ambiance, objet, statistique à l'écran")


def build(job, script, keys, wpm=0, niche="football", sujet="", consignes=""):
    script = (script or "").strip()
    if len(script.split()) < 40:
        raise RuntimeError("Il me faut le script de la vidéo (au moins quelques phrases) pour proposer des séquences.")
    if not (keys.gemini or keys.groq):
        raise RuntimeError("Ajoute ta clé Gemini (ou Groq) dans Réglages pour analyser le script.")
    try:
        rate = float(wpm or 0)
    except (TypeError, ValueError):
        rate = 0
    rate = rate if 100 <= rate <= 220 else WPM
    words_norm = _norm(script).split()
    parts = _chunks(script[:120000])
    items, cursor = [], 0
    for n, (start, text) in enumerate(parts):
        job.step(0.05 + 0.9 * n / len(parts), f"L'IA lit ton script et cherche des idées de séquences ({n + 1}/{len(parts)})…")
        foot = niche == "football"
        kind = "analyses, décryptages, actus foot" if foot else {"christianisme": "prière chrétienne", "islam": "rappels islamiques",
                                                              "devperso": "développement personnel"}.get(niche, "récit documentaire")
        ctx = (f"\nSujet de la chaîne : {sujet[:300]}" if sujet else "") + (f"\nConsignes du créateur : {consignes[:500]}" if consignes else "")
        prompt = PROMPT.format(n=n + 1, total=len(parts), texte=text, kind=kind, ctx=ctx, types=TYPES_FOOT if foot else TYPES_ALL)
        if not foot:
            for x, y in (("(joueurs, matchs, dates, lieux, déclarations)", "(personnes, lieux, dates, événements, déclarations)"),
                         ("quel joueur, quel match, quel moment (but, célébration, sortie du terrain, conférence de presse, présentation officielle, entraînement, tribune, coach au bord du terrain, photo d'archive…)",
                          "quelle personne, quel lieu, quelle époque, quel moment (archive filmée, photo d'époque, discours, reportage, carte, lieu aujourd'hui…)"),
                         ("+ match/saison + mot comme highlights, goal, press conference, celebration", "+ lieu/année + mot comme archive, documentary, footage, speech, history"),
                         ("(autre image du même joueur, du stade, du coach…)", "(autre image de la même personne, du même lieu, de la même époque…)")):
                assert x in prompt, x
                prompt = prompt.replace(x, y)
        raw = _ask(keys, prompt, job)
        seqs = raw.get("sequences") if isinstance(raw, dict) else raw
        for s in seqs or []:
            if not isinstance(s, dict) or not (s.get("quoi") or s.get("recherche")):
                continue
            idx = _word_index(words_norm, s.get("passage"), max(cursor, start) if start else cursor)
            if idx is None:
                idx = max(cursor, start)
            cursor = idx
            items.append({
                "t": round(idx / rate * 60),
                "passage": str(s.get("passage") or "")[:160],
                "type": str(s.get("type") or "")[:40],
                "quoi": str(s.get("quoi") or "")[:300],
                "recherche": str(s.get("recherche") or "")[:160],
                "plan_b": str(s.get("plan_b") or "")[:220],
            })
    if not items:
        raise RuntimeError("L'IA n'a pas trouvé d'idées de séquences. Réessaie dans un instant.")
    job.step(1.0, f"{len(items)} idées de séquences ✓")
    return {"items": items, "words": len(script.split())}


# ---------------------------------------------------------------------------
# Recherche automatique sur YouTube : pour chaque idée, la meilleure vidéo trouvée
# ---------------------------------------------------------------------------
BAD_TITLE = re.compile(r"\b(reaction|réaction|react|live ?stream|en direct|podcast|fifa ?\d|efootball|pes ?\d|fc ?2\d|gameplay|"
                       r"simulation|prediction|pronostic|asmr|tutorial|tuto|edit audio|lyrics)\b", re.I)


def _search(query, n=6):
    import yt_dlp
    import ytools
    with ytools.YT_SEM, yt_dlp.YoutubeDL(ytools._opts(extract_flat="in_playlist")) as y:
        info = y.extract_info(f"ytsearch{n}:{query}", download=False)
    out = []
    for e in (info or {}).get("entries") or []:
        if not e or not e.get("id") or len(e["id"]) != 11:
            continue
        d = e.get("duration") or 0
        url = e.get("url") or ""
        if "/shorts/" in url or (e.get("live_status") or "") in ("is_live", "is_upcoming"):
            continue
        out.append({"id": e["id"], "title": (e.get("title") or "")[:140], "channel": (e.get("channel") or e.get("uploader") or "")[:60],
                    "dur": int(d or 0), "views": int(e.get("view_count") or 0),
                    "url": f"https://www.youtube.com/watch?v={e['id']}", "thumb": f"https://i.ytimg.com/vi/{e['id']}/mqdefault.jpg"})
    return out


def _rank(query, res):
    import math
    qw = set(_norm(query).split())
    def sc(v):
        tw = set(_norm(v["title"]).split())
        s = 2.0 * len(qw & tw)
        d = v["dur"]
        s += 2 if 40 <= d <= 900 else (0.5 if 900 < d <= 1800 else (-4 if d and d < 25 else -2))
        if not d:
            s -= 1
        s += min(3.0, math.log10(v["views"] + 1) / 2)
        if BAD_TITLE.search(v["title"]):
            s -= 8
        return s
    return sorted(res, key=sc, reverse=True)


def find_videos(job, items, limit=14):
    """items : [{"i", "recherche", "plan_b"}] → {"found": {i: [vidéos classées]}}"""
    found, seen = {}, set()
    items = [x for x in items if isinstance(x, dict) and (x.get("recherche") or x.get("plan_b"))][:40]
    if not items:
        raise RuntimeError("Aucune idée de séquence à chercher.")
    for k, x in enumerate(items):
        job.step(0.03 + 0.95 * k / len(items), f"Recherche sur YouTube ({k + 1}/{len(items)}) : {x.get('recherche') or x.get('plan_b')}")
        res = []
        for q in (x.get("recherche"), x.get("plan_b")):
            q = (q or "").strip()
            if not q:
                continue
            try:
                res = _rank(q, _search(q))
            except Exception as e:  # noqa
                print("Recherche YouTube impossible :", q, e, flush=True)
                res = []
            res = [v for v in res if not BAD_TITLE.search(v["title"])]
            if res:
                break
        found[str(x.get("i"))] = res[:4]
        for v in res[:1]:
            seen.add(v["id"])
    if not any(found.values()):
        raise RuntimeError("YouTube n'a rien renvoyé. Vérifie ta connexion YouTube (cookies) dans Réglages, puis réessaie.")
    job.step(1.0, f"{len(seen)} vidéos YouTube trouvées ✓")
    return {"found": found}
