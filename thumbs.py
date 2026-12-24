"""Miniatures : analyse du style de l'utilisateur (à partir de ses miniatures modèles) et pack YouTube d'une vidéo."""
import re

import ai

STYLE_PROMPT = """Tu es directeur artistique YouTube. Voici des miniatures qui partagent le MÊME style (celui que je veux copier).
Analyse ce qui est COMMUN à toutes et décris le style de façon précise et réutilisable. Réponds en JSON :
{
 "nom": "nom court du style (3 à 5 mots, en français)",
 "resume": "1 à 2 phrases en français qui décrivent le style",
 "sujet": {"position": "gauche|centre|droite", "cadrage": "gros plan visage|buste|plan large|objet", "taille": "petit|moyen|grand",
           "description": "type de personnage ou d'image principale, expression, éclairage, ambiance"},
 "fond": "description du fond et de l'ambiance (couleurs, flou, lumière)",
 "texte": {"position": "gauche|droite|haut|bas|centre", "alignement": "gauche|centre|droite",
           "nb_mots": nombre de mots typique (entier), "lignes": 1|2|3, "majuscules": true|false,
           "police": "impact_condense|sans_grasse|serif_elegante|serif_ancienne|manuscrite",
           "taille": "geante|grande|moyenne",
           "couleur_principale": "#RRGGBB", "couleur_accent": "#RRGGBB (couleur d'un mot mis en valeur)",
           "contour": "#RRGGBB ou aucun", "ombre": true|false, "fond_texte": "#RRGGBB ou aucun (bandeau derrière un mot)",
           "mot_cle_en_couleur": true|false},
 "effets": ["liste courte : lueur, dégradé sombre du côté du texte, vignette, rayons de lumière, flèche, cadre…"],
 "palette": ["#RRGGBB", "#RRGGBB", "#RRGGBB"],
 "conseils": "2 phrases : ce qui rend ces miniatures efficaces"
}"""

FONTS = {"impact_condense", "sans_grasse", "serif_elegante", "serif_ancienne", "manuscrite"}


def _hex(v, d):
    v = str(v or "").strip()
    return v if re.fullmatch(r"#[0-9a-fA-F]{6}", v) else d


def clean_style(s):
    s = s if isinstance(s, dict) else {}
    t = s.get("texte") if isinstance(s.get("texte"), dict) else {}
    sj = s.get("sujet") if isinstance(s.get("sujet"), dict) else {}
    pos = lambda v, ok, d: v if v in ok else d  # noqa: E731
    try:
        nb = max(1, min(8, int(t.get("nb_mots") or 4)))
    except (TypeError, ValueError):
        nb = 4
    try:
        lignes = max(1, min(3, int(t.get("lignes") or 2)))
    except (TypeError, ValueError):
        lignes = 2
    return {
        "nom": str(s.get("nom") or "Mon style")[:40], "resume": str(s.get("resume") or "")[:300],
        "sujet": {"position": pos(sj.get("position"), ("gauche", "centre", "droite"), "droite"),
                  "cadrage": str(sj.get("cadrage") or "gros plan visage")[:40], "taille": str(sj.get("taille") or "grand")[:12],
                  "description": str(sj.get("description") or "")[:300]},
        "fond": str(s.get("fond") or "")[:300],
        "texte": {"position": pos(t.get("position"), ("gauche", "droite", "haut", "bas", "centre"), "gauche"),
                  "alignement": pos(t.get("alignement"), ("gauche", "centre", "droite"), "gauche"),
                  "nb_mots": nb, "lignes": lignes, "majuscules": bool(t.get("majuscules", True)),
                  "police": pos(t.get("police"), FONTS, "impact_condense"),
                  "taille": pos(t.get("taille"), ("geante", "grande", "moyenne"), "grande"),
                  "couleur_principale": _hex(t.get("couleur_principale"), "#FFFFFF"),
                  "couleur_accent": _hex(t.get("couleur_accent"), "#FFD23F"),
                  "contour": _hex(t.get("contour"), "") if str(t.get("contour") or "").lower() != "aucun" else "",
                  "ombre": bool(t.get("ombre", True)),
                  "fond_texte": _hex(t.get("fond_texte"), "") if str(t.get("fond_texte") or "").lower() != "aucun" else "",
                  "mot_cle_en_couleur": bool(t.get("mot_cle_en_couleur", True))},
        "effets": [str(e)[:40] for e in (s.get("effets") or [])[:8]],
        "palette": [_hex(c, "#000000") for c in (s.get("palette") or [])[:5]],
        "conseils": str(s.get("conseils") or "")[:400],
    }


def analyse_style(key, images):
    imgs = [u for u in images if isinstance(u, str) and u.startswith("data:image/")][:5]
    if not imgs:
        raise ai.AIError("Ajoute au moins une miniature modèle (image).")
    return clean_style(ai.vision(key, imgs, STYLE_PROMPT, json_mode=True, max_tokens=2000))


KIND = {
    "christianisme": "prière chrétienne", "islam": "rappel / invocation islamique", "football": "football",
    "devperso": "développement personnel / motivation", "astro": "astrologie et numérologie (cosmos, étoiles)", "general": "documentaire / récit",
}


def pack(job, key, text, niche, title, style):
    """Titres, description, tags, prompt de l'image principale et textes de miniature, à partir du texte de la vidéo."""
    st = clean_style(style) if style else None
    kind = KIND.get(niche, "vidéo")
    nb = st["texte"]["nb_mots"] if st else 4
    img_rules = ("personnage noir africain, gros plan, émotion intense, éclairage cinématographique, rendu photo pro très détaillé, "
                 "AUCUN texte, aucune lettre, aucun logo dans l'image, format 16:9")
    if st:
        side = {"gauche": "à gauche", "droite": "à droite", "centre": "au centre"}[st["sujet"]["position"]]
        tside = {"gauche": "à gauche", "droite": "à droite", "haut": "en haut", "bas": "en bas", "centre": "au centre"}[st["texte"]["position"]]
        style_txt = (f"STYLE À RESPECTER : {st['resume']} Sujet principal {side}, cadrage {st['sujet']['cadrage']} "
                     f"({st['sujet']['description']}). Fond : {st['fond']}. Laisse de l'espace vide {tside} pour le texte. "
                     f"Effets : {', '.join(st['effets'])}. Palette : {', '.join(st['palette'])}.")
    else:
        style_txt = "Sujet principal à droite, espace libre à gauche pour le texte."
    job.step(0.2, "L'IA lit la vidéo et prépare titres, description et miniature…")
    d = ai.chat(key, [{"role": "user", "content": (
        f"Voici le texte complet d'une vidéo YouTube francophone de {kind} (voix off){(' intitulée « ' + title + ' »') if title else ''}.\n"
        "Prépare sa publication. Réponds en JSON :\n"
        '{"titres": [5 titres YouTube accrocheurs et honnêtes, 45 à 70 caractères, en français],\n'
        ' "description": "description YouTube de 150 à 220 mots : accroche, ce que la vidéo apporte, appel à s\'abonner et à commenter (ex. Amen), 3 à 5 hashtags à la fin",\n'
        ' "tags": [15 tags],\n'
        f' "prompt_image": "prompt EN ANGLAIS, très détaillé (70 à 120 mots), pour générer avec une IA d\'image l\'image principale de la miniature, '
        f'qui illustre le cœur de la vidéo. Règles : {img_rules}. {style_txt}",\n'
        f' "textes": [3 propositions DIFFÉRENTES de texte de miniature, chacune un objet '
        f'{{"texte": "{nb} mots environ, percutant, en français, qui donne envie de cliquer sans répéter le titre", '
        '"mot_cle": "LE mot du texte à mettre en couleur"}]}\n\n'
        f"Texte de la vidéo :\n{text[:12000]}")}], json_mode=True, max_tokens=3000, temperature=0.8, job=job)
    textes = []
    for t in (d.get("textes") or [])[:3]:
        if isinstance(t, dict) and str(t.get("texte") or "").strip():
            tx = re.sub(r"\s+", " ", str(t["texte"])).strip()[:70]
            kw = str(t.get("mot_cle") or "").strip()
            textes.append({"texte": tx, "mot_cle": kw if kw and kw.lower() in tx.lower() else ""})
    return {"titres": [str(x)[:100] for x in (d.get("titres") or [])[:5]],
            "description": str(d.get("description") or "")[:5000],
            "tags": [str(x)[:40] for x in (d.get("tags") or [])[:20]],
            "prompt_image": str(d.get("prompt_image") or "")[:1500],
            "textes": textes, "style": st}
