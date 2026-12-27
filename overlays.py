"""Textes à l'écran : références bibliques / sourates détectées dans la voix + phrases fortes choisies par l'IA."""
import json
import re
import unicodedata

import ai

BOOKS = [
    ("Genèse", "gen[eè]se"), ("Exode", "exode"), ("Lévitique", "l[ée]vitique"), ("Nombres", "nombres"),
    ("Deutéronome", "deut[ée]ronome"), ("Josué", "josu[ée]"), ("Juges", "juges"), ("Ruth", "ruth"),
    ("Samuel", "samuel"), ("Rois", "rois"), ("Chroniques", "chroniques"), ("Esdras", "esdras"),
    ("Néhémie", "n[ée]h[ée]mie"), ("Esther", "esther"), ("Job", "job"), ("Psaume", "psaumes?"),
    ("Proverbes", "proverbes?"), ("Ecclésiaste", "eccl[ée]siaste"), ("Cantique des cantiques", "cantique(?: des cantiques)?"),
    ("Ésaïe", "[éeÉE]sa[ïi]e|isa[ïi]e"), ("Jérémie", "j[ée]r[ée]mie"), ("Lamentations", "lamentations"),
    ("Ézéchiel", "[éeÉE]z[ée]chiel"), ("Daniel", "daniel"), ("Osée", "os[ée]e"), ("Joël", "jo[ëe]l"),
    ("Amos", "amos"), ("Abdias", "abdias"), ("Jonas", "jonas"), ("Michée", "mich[ée]e"), ("Nahum", "nahum"),
    ("Habacuc", "habacuc"), ("Sophonie", "sophonie"), ("Aggée", "agg[ée]e"), ("Zacharie", "zacharie"),
    ("Malachie", "malachie"), ("Matthieu", "matthieu"), ("Marc", "marc"), ("Luc", "luc"), ("Jean", "jean"),
    ("Actes", "actes(?: des ap[oô]tres)?"), ("Romains", "romains"), ("Corinthiens", "corinthiens"),
    ("Galates", "galates"), ("Éphésiens", "[éeÉE]ph[ée]siens"), ("Philippiens", "philippiens"),
    ("Colossiens", "colossiens"), ("Thessaloniciens", "thessaloniciens"), ("Timothée", "timoth[ée]e"),
    ("Tite", "tite"), ("Philémon", "phil[ée]mon"), ("Hébreux", "h[ée]breux"), ("Jacques", "jacques"),
    ("Pierre", "pierre"), ("Jude", "jude"), ("Apocalypse", "apocalypse"),
]
ORD = r"(?:(?P<ord>[123]|1er|1re|1ère|premi[eè]re?|deuxi[eè]me|seconde?|troisi[eè]me)\s+)?"
ORD_N = {"1": 1, "1er": 1, "1re": 1, "1ère": 1, "premier": 1, "premiere": 1, "première": 1, "2": 2, "deuxième": 2,
         "deuxieme": 2, "second": 2, "seconde": 2, "3": 3, "troisième": 3, "troisieme": 3}
NUMBERED = {"Samuel", "Rois", "Chroniques", "Corinthiens", "Thessaloniciens", "Timothée", "Pierre", "Jean"}

REF_RE = re.compile(
    r"(?<![\w])" + ORD + r"(?P<book>" + "|".join(f"(?:{p})" for _, p in BOOKS) + r")"
    r"\s*,?\s*(?:au\s+)?(?:chapitre\s+)?(?P<ch>\d{1,3})"
    r"(?:\s*[:.,]\s*(?P<v1>\d{1,3})(?:\s*(?:-|à|au)\s*(?P<v2>\d{1,3}))?"
    r"|\s*,?\s*(?:au\s+)?versets?\s+(?P<v3>\d{1,3})(?:\s*(?:-|à|au)\s*(?P<v4>\d{1,3}))?)?",
    re.IGNORECASE)

SOURATE_RE = re.compile(
    r"(?<![\w])(?:la\s+)?sourates?\s+(?P<name>(?:al|an|ar|as|at|az|ad|ash|ach)[\s-][\w'’-]+|[A-ZÀ-Ý][\w'’-]+|\d{1,3})"
    r"(?:\s*,?\s*(?:au\s+)?versets?\s+(?P<v>\d{1,3}))?", re.IGNORECASE)
AYAT_RE = re.compile(r"(?<![\w])(ayat(?:ul|\s+al)?[\s-]?kurs[iy]|verset du tr[ôo]ne)", re.IGNORECASE)


def _book_name(raw):
    low = raw.lower()
    for name, pat in BOOKS:
        if re.fullmatch(pat, low, re.IGNORECASE):
            return name
    return raw.capitalize()


def _at(seg, idx):
    """Moment approximatif où le mot est prononcé dans la phrase."""
    n = max(1, len(seg["text"]))
    return seg["start"] + (seg["end"] - seg["start"]) * min(1.0, idx / n)


# ------------------------------------------------------------------ astrologie & numérologie
NUM_W = {"un": 1, "deux": 2, "trois": 3, "quatre": 4, "cinq": 5, "six": 6, "sept": 7, "huit": 8, "neuf": 9,
         "onze": 11, "vingt-deux": 22, "vingt deux": 22, "trente-trois": 33, "trente trois": 33}
NUM_NAME = {1: "Le Leader", 2: "Le Diplomate", 3: "Le Créatif", 4: "Le Bâtisseur", 5: "L'Aventurier", 6: "Le Protecteur",
            7: "Le Sage", 8: "Le Puissant", 9: "L'Humaniste", 11: "Nombre maître · L'Illuminé",
            22: "Nombre maître · Le Grand Bâtisseur", 33: "Nombre maître · Le Guide"}
_NW = "|".join(sorted(NUM_W, key=len, reverse=True))
NUM_RE = re.compile(r"(?<![\w])(?:(?:le|ton|votre|du|au)\s+)?(?:chiffre|nombre|chemin)(?:\s+(?:de\s+vie|ma[iî]tre|de\s+destin[ée]e|personnel))?"
                    r"\s+(?:(?:est|c'est|vaut|égal\s+à|=)\s+)?(?:le\s+|un\s+)?(?:num[ée]ro\s+)?(?P<n>11|22|33|[1-9]|" + _NW + r")(?![\w])", re.IGNORECASE)
SIGNS = [("Bélier", "b[ée]liers?", "21 mars – 19 avril"), ("Taureau", "taureaux?", "20 avril – 20 mai"),
         ("Gémeaux", "g[ée]meaux", "21 mai – 20 juin"), ("Cancer", "cancers?", "21 juin – 22 juillet"),
         ("Lion", "lions?", "23 juillet – 22 août"), ("Vierge", "vierges?", "23 août – 22 septembre"),
         ("Balance", "balances?", "23 septembre – 22 octobre"), ("Scorpion", "scorpions?", "23 octobre – 21 novembre"),
         ("Sagittaire", "sagittaires?", "22 novembre – 21 décembre"), ("Capricorne", "capricornes?", "22 décembre – 19 janvier"),
         ("Verseau", "verseaux?", "20 janvier – 18 février"), ("Poissons", "poissons?", "19 février – 20 mars")]
SIGN_RE = re.compile(r"(?<![\w])(?:(?:les?|du|au|aux|signe\s+du|signe\s+de\s+la|natifs?\s+du|natifs?\s+de\s+la|la)\s+)"
                     r"(?P<s>" + "|".join(p for _, p, _ in SIGNS) + r")(?![\w])", re.IGNORECASE)


def detect_astro(segs):
    """Chiffres de numérologie et signes du zodiaque cités par la voix : grandes cartes au centre."""
    out, last = [], {}
    for seg in segs or []:
        txt = seg.get("text") or ""
        found = []
        for m in NUM_RE.finditer(txt):
            raw = m.group("n").lower()
            n = NUM_W.get(raw) if raw in NUM_W else int(raw)
            if n in NUM_NAME:
                found.append((m.start(), f"Chiffre {n}", NUM_NAME[n], str(n)))
        for m in SIGN_RE.finditer(txt):
            low = m.group("s").lower()
            name, _, dates = next(s for s in SIGNS if re.fullmatch(s[1], low, re.IGNORECASE))
            found.append((m.start(), name, dates, ""))
        for idx, title, sub, num in found:
            t = _at(seg, idx)
            key = title.lower()
            if key in last and t - last[key] < 60:
                continue
            last[key] = t
            it = {"kind": "ref", "t": round(t, 2), "dur": 5.0, "title": title, "sub": sub}
            if num:
                it["num"] = num
            out.append(it)
    return out


def detect_refs(segs, niche="christianisme"):
    out, last = [], {}
    if niche == "astro":
        return detect_astro(segs)
    if niche not in ("christianisme", "islam"):
        return out
    for seg in segs or []:
        txt = seg.get("text") or ""
        found = []
        if niche != "islam":
            for m in REF_RE.finditer(txt):
                book = _book_name(m.group("book"))
                if book == "Psaume" and m.group("book").lower().endswith("s"):
                    book = "Psaume"
                o = (m.group("ord") or "").lower()
                prefix = ""
                if o and book in NUMBERED:
                    prefix = f"{ORD_N.get(o, '')} " if ORD_N.get(o) else ""
                elif o:
                    continue  # « 3 Jean » ok mais « 2 Marc 4 » = sûrement un chiffre parlé
                ch = int(m.group("ch"))
                if ch == 0 or ch > 150:
                    continue
                v1 = m.group("v1") or m.group("v3")
                v2 = m.group("v2") or m.group("v4")
                title = f"{prefix}{book} {ch}"
                sub = ""
                if v1:
                    sub = f"Versets {v1} à {v2}" if v2 else f"Verset {v1}"
                found.append((m.start(), title, sub))
        else:
            for m in SOURATE_RE.finditer(txt):
                name = m.group("name").strip(" ,.")
                if name.lower() in ("qui", "que", "dit", "nous", "du", "de", "le", "la"):
                    continue
                name = name[0].upper() + name[1:]
                title = f"Sourate {name}"
                sub = f"Verset {m.group('v')}" if m.group("v") else ""
                found.append((m.start(), title, sub))
            for m in AYAT_RE.finditer(txt):
                found.append((m.start(), "Ayat al-Kursi", "Le verset du Trône"))
        for idx, title, sub in found:
            t = _at(seg, idx)
            key = title.lower()
            if key in last and t - last[key] < 45:
                continue
            last[key] = t
            out.append({"kind": "ref", "t": round(t, 2), "dur": 4.5, "title": title, "sub": sub})
    return out


QUOTE_PROMPT = """Voici le texte d'une vidéo ({niche}), découpé en phrases numérotées.
Choisis les phrases les plus fortes et émouvantes à afficher à l'écran en grand, comme dans les belles vidéos de prière sur YouTube.
Règles :
- environ une phrase toutes les {gap} secondes de vidéo, au maximum {maxn} au total, bien réparties du début à la fin ;
- pour chacune, recopie EXACTEMENT un extrait de 3 à 10 mots de la phrase choisie (sans rien changer, sans ajouter de mot) ;
- choisis des extraits qui se suffisent à eux-mêmes : une promesse, une déclaration de foi, un appel (« Tu n'es pas seul », « Dieu ouvre un chemin ») ;
- jamais de références (Psaume 91, Jean 3:16…), elles sont déjà affichées autrement.
Réponds uniquement en JSON : {{"phrases": [{{"i": numéro, "extrait": "…"}}]}}

{lines}"""


def _norm(s):
    s = unicodedata.normalize("NFKC", s or "").replace("’", "'").lower()
    return re.sub(r"\s+", " ", s).strip()


def ai_quotes(segs, keys, total, niche="christianisme"):
    if not (keys.groq or keys.gemini or getattr(keys, "claude", "")) or not segs:
        return []
    gap = 60 if total < 1200 else 75
    maxn = max(2, min(40, int(total / gap)))
    lines = "\n".join(f"{i}. {s['text'].strip()}" for i, s in enumerate(segs) if s.get("text", "").strip())[:60000]
    label = {"general": "documentaire", "islam": "rappel islamique", "football": "football", "devperso": "développement personnel et motivation", "astro": "astrologie et numérologie", "cinema": "analyse de films et séries"}.get(niche, "prière chrétienne")
    import brain
    raw = brain.ask_json(keys, QUOTE_PROMPT.format(niche=label, gap=gap, maxn=maxn, lines=lines), temperature=0.4, what="Textes à l'écran")
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:  # noqa
        m = re.search(r"\{.*\}", raw or "", re.S)
        data = json.loads(m.group(0)) if m else {}
    out = []
    for it in (data.get("phrases") or [])[:maxn]:
        try:
            i = int(it.get("i"))
            ex = (it.get("extrait") or "").strip().strip("«»\"' ")
        except Exception:  # noqa
            continue
        if not (0 <= i < len(segs)) or not ex:
            continue
        seg = segs[i]
        pos = _norm(seg["text"]).find(_norm(ex))
        if pos < 0 or len(ex.split()) > 14:
            continue
        # on reprend le texte exact de la phrase (majuscules, accents)
        words = len(ex.split())
        t = _at(seg, pos)
        out.append({"kind": "quote", "t": round(t, 2), "dur": round(min(7.0, max(3.8, words * 0.55)), 2),
                    "title": ex[0].upper() + ex[1:], "sub": ""})
    return out


FOOT_STYLE = {
    "decryptage": ("une chaîne de DÉCRYPTAGE TACTIQUE (analyse froide et précise, façon plateau TV)",
                   "Privilégie les stats, les minutes clés, le score et les joueurs décisifs.",
                   ["joueur", "score", "minute", "stat", "mot", "citation", "tactique", "duel", "classement", "fiche", "profil", "transfert"]),
    "actu_foot": ("une chaîne d'ACTU et de MERCATO (ton « breaking news », rapide, percutant)",
                  "Privilégie les montants de transfert, les clubs, les dates, les infos officielles ou les rumeurs, et les joueurs concernés.",
                  ["joueur", "montant", "info", "date", "stat", "citation", "mot", "classement", "duel", "fiche", "profil", "transfert", "score"]),
    "portrait_foot": ("un PORTRAIT de joueur (ton cinématographique, émouvant, épique)",
                      "Privilégie les dates de sa vie, ses chiffres de carrière, ses phrases fortes et les titres de chapitres de son histoire.",
                      ["joueur", "date", "stat", "citation", "chapitre", "frise", "duel", "profil", "transfert"]),
    "histoire_foot": ("un RÉCIT d'histoire du foot (ton documentaire, mystérieux, archives)",
                      "Privilégie les dates et lieux, les personnages, les révélations et les phrases marquantes.",
                      ["date", "joueur", "citation", "chapitre", "stat", "mot", "frise", "classement", "profil", "score"]),
}
FOOT_TYPES = {
    "joueur": '"joueur" : bandeau avec le nom d\'un joueur, entraîneur ou dirigeant CITÉ. Champs : "nom" (exactement comme dans le texte), "info" (club, poste ou rôle s\'il est dit, sinon "").',
    "score": '"score" : tableau de score, SEULEMENT si un score est dit. Champs : "eq1", "s1", "s2", "eq2" (noms courts des équipes, en MAJUSCULES).',
    "minute": '"minute" : grosse minute, SEULEMENT si une minute est dite. Champs : "m" (ex. "62\'"), "evt" (2 à 3 mots en majuscules : "BUT", "PENALTY"…).',
    "stat": '"stat" : chiffre clé DIT dans la phrase. Champs : "valeur" (ex. "66 %", "15 buts"), "label" (3 à 7 mots qui expliquent).',
    "montant": '"montant" : somme d\'argent DITE (transfert, salaire, clause). Champs : "valeur" (ex. "80 M€"), "label" (3 à 7 mots : "transfert vers le Real Madrid").',
    "info": '"info" : bandeau d\'information. Champs : "tag" (un mot : "OFFICIEL", "RUMEUR", "EXCLU", "MERCATO", "BLESSURE"), "texte" (titre court de 4 à 9 mots, fidèle à la phrase).',
    "date": '"date" : date ou année DITE. Champs : "valeur" (ex. "1998", "12 juillet 1998"), "label" (lieu ou événement, 2 à 6 mots, s\'il est dit).',
    "mot": '"mot" : 1 à 3 mots-chocs en majuscules qui résument un moment fort ("LE TOURNANT", "INCROYABLE"). Champ : "texte".',
    "chapitre": '"chapitre" : titre de chapitre de l\'histoire, 2 à 5 mots ("LES DÉBUTS", "LA CHUTE"), au début d\'une nouvelle partie. Champ : "texte".',
    "duel": '"duel" (ANIMATION plein écran) : comparaison chiffrée de deux joueurs ou équipes, SEULEMENT si leurs chiffres sont dits. Champs : "titre" (2 à 5 mots), "a", "b" (noms), "lignes" : 2 à 4 objets {"label", "a", "b"} (chiffres dits dans le texte).',
    "classement": '"classement" (ANIMATION plein écran) : top 3 à 5 classé, SEULEMENT si la voix énumère ces éléments avec leurs chiffres. Champs : "titre" (2 à 6 mots), "entrees" : liste de {"nom", "valeur"} du plus grand au plus petit.',
    "frise": '"frise" (ANIMATION plein écran) : frise chronologique de 3 à 5 étapes datées, SEULEMENT si ces années sont dites. Champs : "titre" (2 à 5 mots), "etapes" : liste de {"date", "label" (2 à 6 mots)} dans l\'ordre.',
    "tactique": '"tactique" (ANIMATION plein écran) : terrain vu de dessus avec un ou deux systèmes de jeu, SEULEMENT si un système est dit (ex. "4-3-3"). Champs : "titre" (2 à 5 mots), "eq1", "f1" (ex. "4-3-3"), "eq2" et "f2" (ou ""), "zone" ("gauche", "axe", "droite" ou "") si la voix parle d\'une attaque par un côté.',
    "fiche": '"fiche" (ANIMATION plein écran) : fiche du match, SEULEMENT si la voix donne le score final ET au moins un buteur. Champs : "eq1", "eq2" (noms courts des équipes), "s1", "s2" (score), "buts" : liste de {"m" (minute, ex. "23", ou ""), "qui" (buteur, comme dans le texte), "eq" (1 ou 2)}.',
    "profil": '"profil" (ANIMATION plein écran) : fiche d\'un joueur, quand la voix le présente avec au moins 2 de ses chiffres (buts, matchs, passes, âge…). Champs : "titre" (2 à 5 mots, ex. « LE PHÉNOMÈNE »), "nom" (comme dans le texte), "club", "poste", "age" (chiffre seul ou ""), "pays" (ou ""), "stats" : 2 à 4 objets {"label" (2 à 4 mots), "valeur" (chiffre dit)}. Laisse "" ce qui n\'est pas dit.',
    "transfert": '"transfert" (ANIMATION plein écran) : transfert d\'un joueur d\'un club vers un autre, SEULEMENT si les deux clubs sont dits. Champs : "titre" (2 à 6 mots, ex. « LE TRANSFERT DE L\'ÉTÉ »), "qui" (le joueur), "de" (club de départ), "vers" (club d\'arrivée), "montant" (somme dite, ex. « 180 M€ », ou "").',
    "citation": '"citation" : extrait marquant de la phrase. Champ : "extrait" (copie EXACTE de 3 à 10 mots).',
}

FOOT_PROMPT = """Tu habilles une vidéo YouTube de football pour {genre}. {focus}
Voici le texte de la voix, découpé en phrases numérotées.
Propose des cartes graphiques à afficher à l'écran, environ UNE toutes les {gap} secondes de vidéo ({maxn} au maximum), bien réparties du début à la fin, en variant les types (jamais deux fois le même à la suite). Les cartes doivent être PROPRES À CETTE VIDÉO : reprends ses vrais noms, chiffres et moments, jamais de formule passe-partout.
Types possibles pour cette vidéo :
{types}
Ces cartes COMPLÈTENT le montage, elles ne doivent pas l'envahir : la plupart du temps, l'écran montre seulement les images du match. Les mots-chocs sont réservés aux 2 ou 3 plus grands moments de la vidéo. Les ANIMATIONS plein écran rendent la vidéo vivante : mets-en dès que la voix donne leurs données (environ une par minute au plus), et seulement quand la voix donne VRAIMENT toutes leurs données (elles peuvent reprendre des chiffres dits dans les 5 phrases qui suivent).
Règles : n'invente JAMAIS un nom, un chiffre, une somme, une date ou un score qui n'est pas dans le texte. Chaque carte indique "i" (numéro de la phrase) et "type".
Réponds uniquement en JSON : {{"cartes": [{{"i": 3, "type": "...", ...}}]}}

{lines}"""

FOOT_DUR = {"profil": 8.0, "transfert": 7.0, "fiche": 8.5, "projecteur": 3.8, "duel": 7.5, "classement": 7.5, "frise": 8.0, "tactique": 7.0, "joueur": 3.6, "score": 4.2, "minute": 3.0, "stat": 4.4, "mot": 2.2, "quote": 4.0, "montant": 4.4,
            "info": 4.2, "date": 3.4, "chapitre": 3.0}


ANIM_KINDS = ("duel", "classement", "frise", "tactique", "fiche", "profil", "transfert")


def _num_ok(v, digits):
    nums = re.findall(r"\d+", str(v).replace(" ", ""))
    return bool(nums) and nums[0] in digits and len(str(v)) <= 14


def _anim_card(typ, it, segs, i):
    """Valide une animation : chaque nom et chaque chiffre doit être dit autour de la phrase."""
    win = " ".join(s.get("text", "") for s in segs[max(0, i - 1):i + 6])
    txt, digits = _norm(win), set(re.findall(r"\d+", win.replace(" ", "")) + re.findall(r"\d+", win))
    said = lambda name: bool(name) and _norm(name).split(" ")[-1] in txt  # noqa: E731
    title = str(it.get("titre") or "").strip()[:48]
    if typ == "duel":
        a, b = str(it.get("a") or "").strip()[:20], str(it.get("b") or "").strip()[:20]
        rows = [{"l": str(r.get("label") or "").strip()[:28], "va": str(r.get("a") or "").strip(), "vb": str(r.get("b") or "").strip()}
                for r in (it.get("lignes") or [])[:4] if isinstance(r, dict)]
        rows = [r for r in rows if r["l"] and _num_ok(r["va"], digits) and _num_ok(r["vb"], digits)]
        if said(a) and said(b) and len(rows) >= 1:
            return {"title": title or f"{a} vs {b}", "sub": "", "data": {"a": a, "b": b, "rows": rows}}
    elif typ == "classement":
        rows = [{"n": str(r.get("nom") or "").strip()[:24], "v": str(r.get("valeur") or "").strip()}
                for r in (it.get("entrees") or [])[:5] if isinstance(r, dict)]
        rows = [r for r in rows if said(r["n"]) and _num_ok(r["v"], digits)]
        if len(rows) >= 3:
            def nv(r):
                m = re.search(r"\d+(?:[.,]\d+)?", r["v"].replace(" ", ""))
                return float(m.group(0).replace(",", ".")) if m else 0
            rows.sort(key=nv, reverse=True)
            return {"title": title or "Le classement", "sub": "", "data": {"rows": rows}}
    elif typ == "frise":
        st = [{"d": str(r.get("date") or "").strip()[:16], "l": str(r.get("label") or "").strip()[:48]}
              for r in (it.get("etapes") or [])[:5] if isinstance(r, dict)]
        st = [r for r in st if r["l"] and _num_ok(r["d"], digits)]
        if len(st) >= 3:
            return {"title": title or "Les dates clés", "sub": "", "data": {"steps": st}}
    elif typ == "fiche":
        e1, e2 = str(it.get("eq1") or "").strip()[:16], str(it.get("eq2") or "").strip()[:16]
        s1, s2 = str(it.get("s1") or "").strip(), str(it.get("s2") or "").strip()
        buts = []
        for b in (it.get("buts") or [])[:10]:
            if not isinstance(b, dict):
                continue
            qui, m = str(b.get("qui") or "").strip()[:22], re.sub(r"[^0-9+]", "", str(b.get("m") or ""))
            if said(qui) and (not m or m.split("+")[0] in digits):
                buts.append({"q": qui, "m": m, "e": 2 if str(b.get("eq")) == "2" else 1})
        if said(e1) and said(e2) and s1 in digits and s2 in digits and buts:
            return {"title": title or "Le match", "sub": "", "data": {"e1": e1, "e2": e2, "s1": s1, "s2": s2, "buts": buts}}
    elif typ == "profil":
        nom = str(it.get("nom") or "").strip()[:28]
        stats = [{"l": str(r.get("label") or "").strip()[:26], "v": str(r.get("valeur") or "").strip()[:10]}
                 for r in (it.get("stats") or [])[:4] if isinstance(r, dict)]
        stats = [r for r in stats if r["l"] and _num_ok(r["v"], digits)]
        f = lambda x: (lambda v: v if v and said(v) else "")(str(it.get(x) or "").strip()[:22])  # noqa: E731
        age = re.sub(r"\D", "", str(it.get("age") or ""))
        if said(nom) and len(stats) >= 2:
            return {"title": title or "La fiche", "sub": "", "data": {"nom": nom, "club": f("club"), "poste": str(it.get("poste") or "").strip()[:20] if said(str(it.get("poste") or "")) else "",
                                                                       "age": age if age and age in digits else "", "pays": f("pays"), "stats": stats}}
    elif typ == "transfert":
        qui, de, vers = (str(it.get(x) or "").strip()[:26] for x in ("qui", "de", "vers"))
        mt = str(it.get("montant") or "").strip()[:14]
        if mt and not _num_ok(mt, digits):
            mt = ""
        if said(de) and said(vers) and _norm(de) != _norm(vers):
            return {"title": title or (f"{qui} au {vers}" if qui else "Le transfert"), "sub": "", "data": {"qui": qui if said(qui) else "", "de": de, "vers": vers, "montant": mt}}
    elif typ == "tactique":
        def form(f):
            f = re.sub(r"[^0-9]+", "-", str(f or "")).strip("-")
            ok = re.fullmatch(r"\d(-\d){2,3}", f) and 9 <= sum(map(int, f.split("-"))) <= 10
            return f if ok and re.search(r"\W{0,3}".join(f.split("-")), win) else ""
        f1, f2 = form(it.get("f1")), form(it.get("f2"))
        zone = str(it.get("zone") or "").strip().lower()
        if f1:
            return {"title": title or "Le plan de jeu", "sub": "", "data": {
                "e1": str(it.get("eq1") or "").strip()[:16], "f1": f1, "e2": str(it.get("eq2") or "").strip()[:16] if f2 else "",
                "f2": f2, "zone": zone if zone in ("gauche", "axe", "droite") else ""}}
    return None


def ai_foot_cards(segs, keys, total, preset="decryptage"):
    if not (keys.groq or keys.gemini or getattr(keys, "claude", "")) or not segs:
        return []
    genre, focus, types = FOOT_STYLE.get(preset, FOOT_STYLE["decryptage"])
    gap = 18 if total < 900 else 22  # une vidéo vivante, sans envahir l'écran
    maxn = max(3, min(120, int(total / gap)))
    lines = "\n".join(f"{i}. {s['text'].strip()}" for i, s in enumerate(segs) if s.get("text", "").strip())[:60000]
    prompt = FOOT_PROMPT.format(genre=genre, focus=focus, gap=gap, maxn=maxn, lines=lines,
                                types="\n".join("- " + FOOT_TYPES[t] for t in types))
    import brain
    raw = brain.ask_json(keys, prompt, temperature=0.55, max_tokens=6000, what="Cartes foot")
    data = raw if isinstance(raw, dict) else json.loads(raw or "{}")
    out = []
    for it in (data.get("cartes") or [])[:maxn]:
        try:
            i = int(it.get("i"))
        except Exception:  # noqa
            continue
        if not (0 <= i < len(segs)):
            continue
        seg, typ = segs[i], str(it.get("type") or "")
        if typ not in types:
            continue
        if typ in ANIM_KINDS:
            card = _anim_card(typ, it, segs, i)
            if card and all(abs(card_t - o["t"]) > 50 for o in out if o["kind"] in ANIM_KINDS for card_t in [_at(seg, 0)]):
                out.append(dict(card, kind=typ, t=round(_at(seg, 0), 2), dur=FOOT_DUR[typ]))
            continue
        txt = _norm(seg["text"])
        digits = set(re.findall(r"\d+", seg["text"]))
        card, pos = None, 0
        if typ == "joueur":
            nom = str(it.get("nom") or "").strip()
            p = txt.find(_norm(nom).split(" ")[-1]) if nom else -1
            if nom and p >= 0 and len(nom) <= 40:
                card, pos = {"title": nom.upper(), "sub": str(it.get("info") or "").strip().upper()[:40]}, p
        elif typ == "score":
            s1, s2 = str(it.get("s1") or ""), str(it.get("s2") or "")
            if s1 in digits and s2 in digits and it.get("eq1") and it.get("eq2"):
                card = {"title": f"{str(it['eq1']).upper()[:14]}|{s1}|{s2}|{str(it['eq2']).upper()[:14]}", "sub": ""}
        elif typ == "minute":
            m = re.sub(r"[^0-9+]", "", str(it.get("m") or ""))
            if m and m.split("+")[0] in digits:
                card = {"title": m + "'", "sub": str(it.get("evt") or "").upper()[:24]}
                pos = max(0, txt.find(m.split("+")[0]))
        elif typ in ("stat", "montant", "date"):
            val = str(it.get("valeur") or "").strip()
            nums = re.findall(r"\d+", val)
            if val and nums and nums[0] in digits and len(val) <= 22:
                card = {"title": val, "sub": str(it.get("label") or "").strip()[:60]}
                pos = max(0, txt.find(nums[0]))
        elif typ == "info":
            tag, t2 = str(it.get("tag") or "INFO").strip().upper()[:12], str(it.get("texte") or "").strip()
            if t2 and len(t2.split()) <= 12:
                card = {"title": t2[0].upper() + t2[1:], "sub": tag}
        elif typ in ("mot", "chapitre"):
            w = str(it.get("texte") or it.get("mot") or it.get("valeur") or "").strip().upper()
            if w and len(w.split()) <= 5 and len(w) <= 28:
                card = {"title": w, "sub": ""}
        elif typ == "citation":
            ex = str(it.get("extrait") or it.get("texte") or it.get("citation") or "").strip().strip("«»\"' ")
            p = txt.find(_norm(ex)) if ex else -1
            if ex and p >= 0 and 3 <= len(ex.split()) <= 12:
                card, pos, typ = {"title": ex[0].upper() + ex[1:], "sub": ""}, p, "quote"
        if card and typ == "mot" and sum(o["kind"] == "mot" for o in out) >= max(2, int(total / 240)):
            card = None
        if card and any(abs(_at(seg, pos) - o["t"]) < 12 for o in out):
            card = None  # jamais deux habillages collés
        if card:
            out.append(dict(card, kind=typ, t=round(_at(seg, pos), 2), dur=FOOT_DUR.get(typ, 3.5)))
    return out


KIN_PROMPT = """Tu habilles une vidéo YouTube francophone ({kind}), style grandes chaînes premium.
Voici le texte de la voix off, découpé en phrases numérotées :
{lines}

Choisis trois sortes d'éléments, en suivant le récit :

1. "cles" : environ {ncles} PHRASES-CLÉS à afficher à l'écran (une toutes les 8 à 15 secondes). Chaque extrait est RECOPIÉ MOT POUR MOT de la phrase (2 à 6 mots), le plus fort : un chiffre, un nom, une révélation, un retournement. "mot" = le mot le plus important de l'extrait (recopié).
2. "piles" : environ {npiles} PILES DE STATS (2 à 4 lignes courtes qui s'accumulent quand la voix énumère des faits sur une personne, un match ou un événement : « 3 tirs, aucun cadré », « remplacé à la 73e minute »). Chaque ligne a son numéro de phrase ; les chiffres doivent être ceux dits par la voix. "qui" = le joueur concerné (ou vide).
3. "contextes" : {nctx} ÉCRANS D'EXPLICATION, aux moments où la voix explique un contexte, une comparaison ou une idée (pas une action de match). "titre" = 4 à 9 mots qui résument l'idée (proche des mots de la voix), "mot" = le mot fort du titre, "qui" = 1 ou 2 personnes citées à ce moment (joueurs, entraîneurs), ou vide.

Ne mets jamais deux éléments sur la même phrase. N'invente aucun chiffre ni aucun nom.
Réponds uniquement en JSON :
{{"cles": [{{"i": 3, "extrait": "...", "mot": "..."}}], "piles": [{{"qui": "...", "lignes": [{{"i": 10, "txt": "..."}}]}}], "contextes": [{{"i": 20, "titre": "...", "mot": "...", "qui": ["..."]}}]}}"""


def ai_kinetic(segs, keys, total, kind="de football"):
    """Phrases-clés animées, piles de stats et écrans d'explication (foot)."""
    if not (keys.groq or keys.gemini or getattr(keys, "claude", "")) or not segs:
        return []
    ncles, npiles, nctx = max(3, int(total / 11)), max(1, int(total / 100)), max(1, min(4, int(total / 160)))
    lines = "\n".join(f"{i}. {sg['text'].strip()}" for i, sg in enumerate(segs) if sg.get("text", "").strip())[:60000]
    import brain
    raw = brain.ask_json(keys, KIN_PROMPT.format(kind=kind, lines=lines, ncles=ncles, npiles=npiles, nctx=nctx),
                         temperature=0.4, max_tokens=7000, what="Mots clés à l'écran")
    data = raw if isinstance(raw, dict) else json.loads(raw or "{}")
    out, used = [], set()

    def seg_of(v):
        try:
            i = int(v)
        except (TypeError, ValueError):
            return None
        return i if 0 <= i < len(segs) else None

    for it in (data.get("contextes") or [])[:nctx + 1]:
        i = seg_of(it.get("i"))
        titre = str(it.get("titre") or "").strip().strip("«»\"' ")
        if i is None or i in used or not (3 <= len(titre.split()) <= 10):
            continue
        win = _norm(" ".join(segs[j]["text"] for j in range(max(0, i - 2), min(len(segs), i + 3))))
        qui = [str(q).strip()[:30] for q in (it.get("qui") or []) if str(q).strip()][:2]
        qui = [q for q in qui if _norm(q).split(" ")[-1] in win]
        t = round(segs[i]["start"], 2)
        if any(abs(t - o["t"]) < 90 for o in out if o["kind"] == "contexte"):
            continue
        mot = str(it.get("mot") or "").strip()
        out.append({"kind": "contexte", "t": t, "dur": 5.5, "title": titre[0].upper() + titre[1:], "sub": mot if _norm(mot) in _norm(titre) else "",
                    "data": {"qui": qui}})
        used.add(i)
    for it in (data.get("piles") or [])[:npiles + 2]:
        rows = []
        for ln in (it.get("lignes") or [])[:4]:
            i = seg_of(ln.get("i"))
            txt = str(ln.get("txt") or "").strip().rstrip(".")
            if i is None or not (2 <= len(txt.split()) <= 7):
                continue
            win = _norm(" ".join(segs[j]["text"] for j in range(max(0, i - 1), min(len(segs), i + 2))))
            digits = set(re.findall(r"\d+", " ".join(segs[j]["text"] for j in range(max(0, i - 1), min(len(segs), i + 2)))))
            nums = re.findall(r"\d+", txt)
            words = [w for w in _norm(txt).split() if len(w) > 3]
            if any(n not in digits for n in nums) or (words and sum(w in win for w in words) < max(1, len(words) // 2)):
                continue
            rows.append((segs[i]["start"], txt))
        rows.sort()
        if len(rows) < 2 or rows[-1][0] - rows[0][0] > 22:
            continue
        t0 = round(rows[0][0], 2)
        d0 = min(18, rows[-1][0] - t0 + 3.8)
        if any(t0 < o["t"] + o["dur"] + 1 and o["t"] < t0 + d0 + 1 for o in out):
            continue
        out.append({"kind": "pile", "t": t0, "dur": round(min(18, rows[-1][0] - t0 + 3.8), 2), "title": "", "sub": "",
                    "data": {"qui": str(it.get("qui") or "").strip()[:30], "rows": [[round(r[0] - t0, 2), r[1]] for r in rows]}})
    last = -99.0
    for it in sorted((data.get("cles") or [])[:ncles + 10], key=lambda x: seg_of(x.get("i")) or 0):
        i = seg_of(it.get("i"))
        ex = str(it.get("extrait") or "").strip().strip("«»\"' .,")
        if i is None or i in used or not (2 <= len(ex.split()) <= 7):
            continue
        txt = _norm(segs[i]["text"])
        pos = txt.find(_norm(ex))
        if pos < 0:
            continue
        t = round(_at(segs[i], pos), 2)
        if t - last < 6:
            continue
        mot = str(it.get("mot") or "").strip()
        n = len(ex.split())
        out.append({"kind": "cle", "t": t, "dur": round(min(4.2, max(2.2, 1.3 + 0.42 * n)), 2), "title": ex, "sub": mot if _norm(mot) in _norm(ex) else ex.split()[-1],
                    "data": {"pos": "centre" if n <= 3 else "bas"}})
        used.add(i)
        last = t
    return out


def fill_gaps(items, extra, off=()):
    """Ajoute les phrases-clés et piles là où l'écran est libre (les cartes passent avant)."""
    busy = [(o["t"], o["t"] + o["dur"]) for o in items]
    add = []
    for q in sorted(extra, key=lambda x: x["t"]):
        a, b = q["t"] - 0.6, q["t"] + q["dur"] + 0.6
        if all(b < x or a > y for x, y in busy):
            it = dict(q, id=f"{q['kind']}{int(q['t'] * 10)}")
            it["on"] = it["id"] not in set(off or ())
            add.append(it)
            busy.append((q["t"], q["t"] + q["dur"]))
    return sorted(items + add, key=lambda x: x["t"])


def merge(refs, quotes, off=()):
    """Mélange en évitant les chevauchements (les références passent en priorité)."""
    refs = sorted(refs, key=lambda x: x["t"])
    items = list(refs)
    for q in sorted(quotes, key=lambda x: x["t"]):
        if all(q["t"] + q["dur"] + 1.5 < r["t"] or q["t"] > r["t"] + r["dur"] + 1.5 for r in refs):
            items.append(q)
    items.sort(key=lambda x: x["t"])
    res, end = [], -1
    for it in items:
        if it["t"] < end + 0.6:
            if it.get("kind") in ("ref",) or end + 0.6 - it["t"] > 2.5:
                continue
            it = dict(it, t=round(end + 0.6, 2))  # on décale un peu au lieu de perdre la carte
        it = dict(it, id=f"{it['kind']}{int(it['t'] * 10)}")
        end = it["t"] + it["dur"]
        it["on"] = it["id"] not in set(off or ())
        res.append(it)
    return res
