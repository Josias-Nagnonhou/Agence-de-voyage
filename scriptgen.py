"""Écriture d'un script voix off à partir d'un gabarit (JSON ou texte) et des infos collées par l'utilisateur."""
import io
import json
import math
import re
import zipfile

import ai
import claude
from ytools import WPM, OUT_MAX, _fit_length

KIND = {"football": "football", "islam": "rappel islamique", "christianisme": "prière / enseignement chrétien"}

SYSTEM = """Tu es le scénariste d'une chaîne YouTube francophone ({kind}). Tu écris le texte EXACT que la voix off va lire.

GABARIT DE LA CHAÎNE (structure, ton, expressions, appels à l'action, signature : respecte-le à la lettre) :
{template}

RÈGLES ABSOLUES :
- Les FAITS (scores, buteurs, minutes, statistiques, dates, montants, citations, noms) viennent UNIQUEMENT des « infos » fournies. N'invente jamais un chiffre, un nom ou une déclaration. Si une info manque, n'en parle pas ou reste général.
- Tu peux ajouter des réactions, opinions, humour et émotion comme le demande le gabarit : c'est le style, pas des faits.
- Texte oral à lire tel quel : pas de titres, pas de numéros de partie, pas d'indications entre crochets ou parenthèses, pas d'emojis, pas de listes. Remplace tout champ du gabarit entre crochets (ex. [FORMAT]) par un vrai mot.
- Les champs du gabarit avec des choix séparés par « | » : choisis l'option qui colle le mieux aux infos.
- Écris les nombres comme on les dit quand c'est plus naturel à l'oral (« deux buts à un »).
{consigne}"""

PLAN = """Voici les infos à traiter :
<<<
{infos}
>>>

Prépare le plan du script en suivant l'ordre et les parties du gabarit (accroche, teaser, blocs, appel au milieu, conclusion…).
Durée visée : {minutes} minutes, soit ≈ {target} mots au total. Répartis ces mots entre les parties (l'accroche reste courte).
Pour chaque partie, note précisément quels faits des infos y vont (recopie les chiffres et noms exacts).
Réponds uniquement en JSON : {{"titre": "titre de travail", "parties": [{{"nom": "…", "contenu": "ce qu'on y dit + faits exacts", "mots": nombre}}]}}"""

WRITE = """Infos (seule source de faits) :
<<<
{infos}
>>>

Plan complet du script :
{plan}

Écris maintenant la partie {n}/{total} : « {nom} ».
Ce qu'elle doit contenir : {contenu}
Longueur : ≈ {mots} mots (important pour la durée de la vidéo).
{pos}{ctx}
Réponds uniquement avec le texte à lire."""


def doc_text(name, data):
    """Texte d'un fichier importé : .json/.txt tels quels, .odt et .docx décompressés."""
    low = (name or "").lower()
    if low.endswith((".odt", ".docx")):
        z = zipfile.ZipFile(io.BytesIO(data))
        xml = z.read("content.xml" if low.endswith(".odt") else "word/document.xml").decode("utf8", "replace")
        xml = re.sub(r"<text:tab/>|<w:tab/>", "\t", xml)
        xml = re.sub(r'<text:s(?: text:c="(\d+)")?/>', lambda m: " " * int(m.group(1) or 1), xml)
        xml = re.sub(r"</text:p>|</text:h>|</w:p>|<text:line-break/>|<w:br/>", "\n", xml)
        import html
        text = html.unescape(re.sub(r"<[^>]+>", "", xml))
    else:
        text = data.decode("utf8", "replace")
    text = text.replace(" ", " ").strip()
    # si c'est du JSON valide on le remet en forme propre, sinon on garde le texte tel quel
    try:
        text = json.dumps(json.loads(text), ensure_ascii=False, indent=1)
    except Exception:  # noqa
        pass
    return text


def _clean(t):
    t = re.sub(r"^\s*(Voici|Partie \d|\*\*).*?:\s*\n", "", t.strip())
    t = re.sub(r"\[[^\]]{0,40}\]", "", t)
    t = re.sub(r"^#+\s.*$", "", t, flags=re.M)
    return re.sub(r"\n{3,}", "\n\n", t).strip()


def write(job, template, infos, keys, minutes=10, wpm=0, niche="football", consigne=""):
    if not (keys.groq or getattr(keys, "claude", "")):
        raise RuntimeError("Ajoute ta clé Claude ou Groq dans Réglages pour écrire le script.")
    template = (template or "").strip()[:14000]
    infos = (infos or "").strip()[:24000]
    if len(infos) < 40:
        raise RuntimeError("Colle d'abord les infos (résumé du match, stats, déclarations…).")
    try:
        minutes = max(1.0, min(40.0, float(minutes or 10)))
    except (TypeError, ValueError):
        minutes = 10.0
    try:
        rate = float(wpm or 0)
    except (TypeError, ValueError):
        rate = 0
    rate = rate if 100 <= rate <= 220 else WPM
    target = int(minutes * rate)
    system = SYSTEM.format(kind=KIND.get(niche, niche), template=template or "(pas de gabarit : style YouTube dynamique et naturel)",
                           consigne=("\nINSTRUCTIONS DE L'AUTEUR (à suivre en priorité, sauf inventer des faits) :\n" + consigne.strip()[:6000]) if (consigne or "").strip() else "")

    job.step(0.08, "L'IA prépare le plan du script…")
    raw = claude.smart_chat(keys, [{"role": "system", "content": system},
                              {"role": "user", "content": PLAN.format(infos=infos, minutes=round(minutes, 1), target=target)}],
                  json_mode=True, max_tokens=3000, temperature=0.4, job=job, writer=True)
    try:
        plan = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:  # noqa
        m = re.search(r"\{.*\}", raw or "", re.S)
        plan = json.loads(m.group(0)) if m else {}
    parts = [p for p in (plan.get("parties") or []) if isinstance(p, dict) and p.get("nom")]
    if not parts:
        parts = [{"nom": "Script complet", "contenu": "Tout le script en suivant le gabarit", "mots": target}]
    # on remet les longueurs à l'échelle de la cible, et on coupe les parties trop longues pour une seule réponse
    tot = sum(max(20, int(p.get("mots") or 0)) for p in parts) or 1
    for p in parts:
        p["mots"] = max(25, round(max(20, int(p.get("mots") or 0)) * target / tot))
    split = []
    for p in parts:
        k = max(1, math.ceil(p["mots"] / OUT_MAX))
        for j in range(k):
            split.append(dict(p, mots=round(p["mots"] / k), nom=p["nom"] + (f" (suite {j + 1}/{k})" if k > 1 else "")))
    parts = split
    plan_txt = "\n".join(f"{i + 1}. {p['nom']} (≈ {p['mots']} mots) : {str(p.get('contenu', ''))[:400]}" for i, p in enumerate(parts))

    out, written, cal = [], 0, [1.0]
    for i, p in enumerate(parts):
        job.step(0.15 + 0.7 * i / len(parts), f"Écriture du script ({i + 1}/{len(parts)}) : {p['nom'][:40]}…")
        # part prévue par le plan, corrigée selon ce qui a déjà été écrit
        left = sum(q["mots"] for q in parts[i:]) or 1
        want = max(25, round(p["mots"] * (target - written) / left))
        want = max(25, round(min(want, p["mots"] * 1.5) / max(0.45, min(1.6, cal[0]))))
        pos = ("C'est le tout DÉBUT de la vidéo : applique l'accroche du gabarit dès la première phrase.\n" if i == 0 else
               "C'est la FIN de la vidéo : applique la conclusion du gabarit (appels à l'action et signature).\n" if i == len(parts) - 1 else
               "C'est un passage du MILIEU : enchaîne avec une transition du gabarit, pas d'introduction ni de conclusion.\n")
        ctx = ("\nFin de ce qui est déjà écrit (enchaîne naturellement, ne la répète pas) :\n«" + out[-1][-700:] + "»") if out else ""
        res = claude.smart_chat(keys, [{"role": "system", "content": system}, {"role": "user", "content": WRITE.format(
            infos=infos, plan=plan_txt, n=i + 1, total=len(parts), nom=p["nom"], contenu=str(p.get("contenu", ""))[:900],
            mots=want, pos=pos, ctx=ctx)}], max_tokens=min(8000, int(want * 2.4) + 600), temperature=0.8, job=job, writer=True)
        res = _clean(res)
        out.append(res)
        written += len(res.split())
        cal[0] = 0.5 * cal[0] + 0.5 * (len(res.split()) / want)
    out = _fit_length(job, keys, system + "\nInfos (seule source de faits) :\n" + infos[:8000], out, target, cal=cal)
    script = "\n\n".join(_clean(o) for o in out)
    words = len(script.split())
    return {"script": script, "titre": plan.get("titre") or "", "words": words, "minutes": round(words / rate, 1), "target": target}
