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


def detect_refs(segs, niche="christianisme"):
    out, last = [], {}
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
    if not keys.groq or not segs:
        return []
    gap = 60 if total < 1200 else 75
    maxn = max(2, min(40, int(total / gap)))
    lines = "\n".join(f"{i}. {s['text'].strip()}" for i, s in enumerate(segs) if s.get("text", "").strip())[:60000]
    label = {"islam": "rappel islamique", "football": "football"}.get(niche, "prière chrétienne")
    raw = ai.chat(keys.groq, [{"role": "user", "content": QUOTE_PROMPT.format(niche=label, gap=gap, maxn=maxn, lines=lines)}],
                  json_mode=True, temperature=0.4)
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


def merge(refs, quotes, off=()):
    """Mélange en évitant les chevauchements (les références passent en priorité)."""
    items = sorted(refs, key=lambda x: x["t"])
    for q in sorted(quotes, key=lambda x: x["t"]):
        if all(q["t"] + q["dur"] + 1.5 < r["t"] or q["t"] > r["t"] + r["dur"] + 1.5 for r in items):
            items.append(q)
    items.sort(key=lambda x: x["t"])
    res, end = [], -1
    for it in items:
        if it["t"] < end + 1.0:
            continue
        it = dict(it, id=f"{it['kind']}{int(it['t'] * 10)}")
        end = it["t"] + it["dur"]
        it["on"] = it["id"] not in set(off or ())
        res.append(it)
    return res
