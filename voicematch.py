"""Choix des voix : profil de voix idéal par type de vidéo, tri des voix ai33 et phrase d'essai."""
import re
import unicodedata

import ai

# profil vocal recherché pour chaque type de vidéo
PROFILES = {
    "enseignements": ("grave, posée, sage et chaleureuse, un mentor expérimenté qui inspire confiance (plutôt homme mûr)",
                      ["deep", "wise", "mature", "warm", "narrat", "calm", "authorit", "storytell", "mentor", "grave"],
                      "Le succès n'est pas une question de chance. C'est une question de décisions, prises chaque jour, même quand personne ne regarde."),
    "motivation": ("puissante, intense et déterminée, qui donne envie de se lever et d'agir (plutôt homme)",
                   ["powerful", "intense", "deep", "motivat", "strong", "energetic", "confident", "epic", "trailer"],
                   "Personne ne viendra te sauver. Lève-toi, prends ta vie en main, et deviens la personne que tu as toujours voulu être !"),
    "reussite": ("confiante, posée et persuasive, comme un mentor riche qui partage ses secrets (homme ou femme)",
                 ["confident", "warm", "deep", "persuasive", "narrat", "professional", "smooth", "mentor"],
                 "Les gens riches ne pensent pas comme les autres. Aujourd'hui, je vais te montrer comment ils réfléchissent à l'argent."),
    "matin": ("chaleureuse, douce et lumineuse, posée, qui rassure et donne de l'espoir (homme ou femme)",
              ["warm", "soft", "calm", "gentle", "soothing", "narrat", "meditat", "chaleur", "douce", "calme", "pos"],
              "Seigneur, en ce matin nouveau, je remets ma journée entre tes mains. Guide chacun de mes pas."),
    "soir": ("très calme, douce, apaisante, intime, un peu plus lente", ["calm", "soft", "soothing", "gentle", "whisper", "relax", "sleep", "douce", "calme"],
             "Père, au terme de cette journée, je dépose devant toi mes fatigues et mes soucis. Donne-moi ta paix."),
    "adoration": ("lumineuse, joyeuse, chaleureuse, pleine de ferveur", ["warm", "bright", "cheer", "uplift", "inspir", "emotion", "chaleur"],
                  "Tu es digne de toute louange, Seigneur ! Ton amour est plus grand que les cieux."),
    "delivrance": ("grave, profonde, puissante, autoritaire, qui impose le respect (plutôt homme)", ["deep", "strong", "power", "authorit", "intense", "bass", "dramat", "grave"],
                   "Au nom de Jésus, toute chaîne est brisée ! Aucune arme forgée contre toi ne prospérera."),
    "sommeil": ("très douce, lente, presque murmurée, apaisante pour s'endormir", ["whisper", "soft", "sleep", "calm", "soothing", "asmr", "relax", "gentle", "douce"],
                "L'Éternel est mon berger, je ne manquerai de rien. Il me fait reposer dans de verts pâturages."),
    "histoire": ("conteur captivant, chaleureux, expressif, rythme de récit", ["story", "narrat", "warm", "expressive", "audiobook", "documentary", "conte"],
                 "Il y a très longtemps, dans le désert brûlant, un homme marchait seul vers une promesse."),
    "rappel": ("posée, grave et sage, calme, inspirante (plutôt homme)", ["calm", "deep", "wise", "narrat", "warm", "grave", "pos", "medit"],
               "Mon frère, ma sœur, sache que chaque épreuve porte en elle une miséricorde cachée."),
    "douaa": ("douce, humble, émouvante, recueillie", ["soft", "calm", "gentle", "emotion", "soothing", "warm", "douce"],
              "Ô Allah, apaise mon cœur, éclaire mon chemin et pardonne-moi mes fautes."),
    "recits": ("conteur captivant et respectueux, chaleureux", ["story", "narrat", "warm", "documentary", "expressive", "conte"],
               "En ce temps-là, à La Mecque, un jeune homme digne de confiance gagnait le respect de tous."),
    "mosquees": ("documentaire, posée, élégante, admirative", ["documentary", "narrat", "calm", "elegant", "warm"],
                 "Au cœur de Médine se dresse la mosquée du Prophète, lieu de paix pour des millions de fidèles."),
    "sommeil_islam": ("très douce, lente, apaisante pour la nuit", ["whisper", "soft", "sleep", "calm", "soothing", "relax", "gentle"],
                      "Ce soir, laisse ton cœur se reposer. Allah veille sur toi pendant que tu dors."),
    "decryptage": ("énergique, claire, rythmée, ton d'analyste ou de commentateur sportif (plutôt homme)", ["energetic", "dynamic", "sport", "confident", "clear", "news", "intense", "commentat", "young"],
                   "Regarde bien cette action : à la 67e minute, tout bascule. Le pressing change complètement le match."),
    "actu_foot": ("dynamique, punchy, style présentateur d'actu ou youtubeur foot", ["energetic", "dynamic", "news", "upbeat", "young", "confident", "punchy", "sport"],
                  "Énorme info mercato ce soir : le club prépare une offre record. On t'explique tout."),
    "portrait_foot": ("narrateur documentaire, chaleureux, émouvant, qui raconte un destin", ["documentary", "narrat", "warm", "story", "emotion", "deep", "inspir"],
                      "Avant les stades pleins et les trophées, il y avait un enfant qui jouait pieds nus dans la poussière."),
    "histoire_foot": ("narrateur documentaire grave et captivant, ton d'enquête", ["documentary", "narrat", "deep", "dramat", "story", "mysterious", "grave"],
                      "Cette nuit-là, personne ne savait encore que ce match allait entrer dans l'histoire."),
}
LIVELY = {"decryptage", "actu_foot"}
DEFAULT = ("posée, claire et chaleureuse", ["narrat", "warm", "calm", "clear"], "Bienvenue. Prends un instant, respire, et écoute bien ce qui va suivre.")


def _n(s):
    return unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode().lower()


def profile(preset):
    return PROFILES.get(preset, DEFAULT)


def _gender(v):
    g = _n(v.get("gender") or (v.get("labels") or {}).get("gender") or "")
    if g.startswith(("f", "w")):
        return "femme"
    if g.startswith("m"):
        return "homme"
    t = _n(v.get("name"))
    if re.search(r"\b(femme|woman|female|lady|girl|madame|mme)\b", t):
        return "femme"
    if re.search(r"\b(homme|man|male|guy|monsieur|mr)\b", t):
        return "homme"
    return ""


def _blob(v):
    lab = v.get("labels") or {}
    return _n(" ".join([v.get("name") or "", v.get("description") or "", v.get("language") or "", v.get("accent") or "",
                        v.get("age") or "", v.get("use_case") or "", v.get("category") or "", " ".join(v.get("tags") or []),
                        " ".join(str(x) for x in lab.values())]))


def score(v, preset):
    want, kws, _ = profile(preset)
    b = _blob(v)
    s = sum(2 for k in kws if k in b)
    if re.search(r"\bfr\b|fren|franc", b):
        s += 3
    if v.get("preview"):
        s += 1
    neg = ["kid", "child", "cartoon", "robot", "villain", "evil", "monster", "goblin"]
    s -= sum(3 for k in neg if k in b)
    if preset in LIVELY:  # commentaire sportif : on écarte les voix de méditation et de sommeil
        s -= sum(3 for k in ("calm", "soft", "sooth", "whisper", "sleep", "meditat", "asmr", "relax", "gentle", "slow", "douce", "calme") if k in b)
        s += sum(2 for k in ("excit", "passion", "lively", "vivid", "fast", "hype", "announc", "radio", "host", "presenter", "youtube", "podcast") if k in b)
    if "plutot homme" in _n(want) and _gender(v) == "homme":
        s += 1
    return s


def recommend(voices, preset, groq_key=None, n=8, job=None):
    """Trie les voix : les meilleures pour ce type de vidéo, avec un mot d'explication, en gardant hommes ET femmes."""
    want, _, _ = profile(preset)
    for v in voices:
        v["g"] = _gender(v)
        v["score"] = score(v, preset)
    ranked = sorted(voices, key=lambda v: -v["score"])
    picks, why = [], {}
    if groq_key and len(voices) > 1:
        pool = ranked[:60]
        lines = "\n".join(f"{i}. {v['name']} | {v['g'] or '?'} | {(v.get('language') or '')[:12]} | {(v.get('description') or '')[:120]}"
                          for i, v in enumerate(pool))
        try:
            d = ai.chat(groq_key, [{"role": "user", "content": (
                f"Je fais des vidéos YouTube francophones. Voix recherchée : {want}.\n"
                + ("IMPORTANT : il faut une voix VIVANTE, rapide et passionnée de journaliste sportif ; écarte toute voix calme, douce, posée, de méditation ou de sommeil.\n" if preset in LIVELY else "")
                + 
                f"Voici les voix disponibles (numéro | nom | genre | langue | description) :\n{lines}\n\n"
                f"Choisis les {n} meilleures pour ce contenu, en mélangeant voix d'hommes et de femmes quand c'est possible, "
                "en privilégiant les voix françaises ou qui parlent bien français. Réponds en JSON : "
                '{"choix": [{"n": numéro, "pourquoi": "5 à 9 mots en français, ex. voix grave et posée, idéale pour la prière"}]}')}],
                json_mode=True, max_tokens=1500, temperature=0.3, job=job)
            for c in (d.get("choix") or [])[:n]:
                try:
                    i = int(c.get("n"))
                except (TypeError, ValueError):
                    continue
                if 0 <= i < len(pool) and pool[i] not in picks:
                    picks.append(pool[i])
                    why[pool[i]["id"]] = str(c.get("pourquoi") or "")[:80]
        except Exception:  # noqa
            picks = []
    if not picks:  # sans IA : meilleurs scores, en alternant femme / homme
        good = [v for v in ranked if v["score"] > 0] or ranked[:n]
        f = [v for v in good if v["g"] == "femme"]
        m = [v for v in good if v["g"] == "homme"]
        o = [v for v in good if not v["g"]]
        while len(picks) < n and (f or m or o):
            for lst in (m, f, o):
                if lst and len(picks) < n:
                    picks.append(lst.pop(0))
    for v in picks:
        v["why"] = why.get(v["id"]) or ""
        v["rec"] = True
    rest = [v for v in ranked if v not in picks]
    return picks, rest
