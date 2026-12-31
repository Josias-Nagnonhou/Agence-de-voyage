"""Habillage « cinéma » du montage sur le serveur : sous-titres, grandes cartes centrées (verset / phrase forte)
et signature de la chaîne en haut à droite. Tout est écrit en sous-titres ASS (libass) et incrusté plan par plan,
pendant l'encodage de chaque plan : aucune passe de plus sur la vidéo entière.

Style inspiré des belles vidéos de prière : serif élégant blanc, filet doré avec un losange, référence dorée en capitales,
apparition douce (fondu + léger zoom + flou qui se dissipe).
"""
import os
import re

FONTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static", "fonts", "ass")
SERIF = "Lumina Serif"
CAPS = "Lumina Caps"
SCRIPT = "Great Vibes"
GOLD = "&H007BC7E9&"        # #E9C77B (ASS = BBGGRR)
GOLD_DK = "&H00265A8A&"     # contour brun doré
WHITE = "&H00FFFFFF&"
NL = "\\N"


def _ts(t):
    t = max(0.0, t)
    h = int(t // 3600)
    m = int(t % 3600 // 60)
    s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"


def _esc(s):
    return re.sub(r"[{}\\]", "", str(s or "")).replace("\n", " ").strip()


def _wrap(text, maxc):
    # les guillemets restent collés à leur mot (jamais un « » » tout seul sur une ligne)
    text = text.replace("« ", "«\u00a0").replace(" »", "\u00a0»")
    words, lines, cur = text.split(" "), [], ""
    for w in words:
        if cur and len(cur) + 1 + len(w) > maxc:
            lines.append(cur)
            cur = w
        else:
            cur = (cur + " " + w).strip()
    if cur:
        lines.append(cur)
    if len(lines) > 1:   # 2 lignes équilibrées (pas un mot tout seul sur la 2e ligne)
        best = None
        for k in range(1, len(words)):
            a, b = " ".join(words[:k]), " ".join(words[k:])
            sc = max(len(a), len(b))
            if best is None or sc < best[0]:
                best = (sc, [a, b])
        lines = best[1]
    return lines


def _ref_line(it):
    title, sub = it.get("title") or "", it.get("sub") or ""
    m = re.match(r"Versets? (\d+)(?: à (\d+))?", sub)
    if m:
        return f"{title} : {m.group(1)}" + (f"-{m.group(2)}" if m.group(2) else "")
    return f"{title} {sub}".strip()


# ------------------------------------------------------------------ événements (temps absolus)
def subtitles(words, total):
    """Pages de sous-titres de 2 lignes au plus, coupées aux ponctuations, calées sur la voix."""
    out, page = [], []

    def flush(next_start=None):
        if not page:
            return
        txt = " ".join(w["w"] for w in page)
        s, e = page[0]["s"], page[-1]["e"] + 0.15
        if next_start is not None:
            # jamais deux pages en même temps à l'écran (sinon les textes se superposent et se mélangent)
            if next_start - e < 0.7:
                e = next_start - 0.02
            e = max(e, page[-1]["e"] - 0.01) if next_start - 0.02 >= page[-1]["e"] else min(e, next_start - 0.02)
        out.append({"t0": s, "t1": min(total, e), "lines": _wrap(_esc(txt), 34)})
        page.clear()

    for i, w in enumerate(words or []):
        if not str(w.get("w") or "").strip():
            continue
        if page and (w["s"] - page[-1]["e"] > 0.8 or len(" ".join(x["w"] for x in page)) + len(w["w"]) > 66):
            flush(w["s"])
        page.append(w)
        if re.search(r"[.!?…»]$", w["w"]) and len(" ".join(x["w"] for x in page)) > 18:
            nxt = words[i + 1]["s"] if i + 1 < len(words) else None
            flush(nxt)
    flush()
    return out


def cards(items, use_refs=True, use_quotes=True):
    """Cartes centrées : grande phrase + filet doré + référence. Une référence et une phrase proches s'unissent."""
    refs = [it for it in items if it.get("on", True) and it.get("kind") == "ref" and use_refs]
    quotes = [it for it in items if it.get("on", True) and it.get("kind") == "quote" and use_quotes]
    used, out = set(), []
    for r in refs:
        q = None if r.get("num") else next((q for q in quotes if id(q) not in used and abs(q["t"] - r["t"]) < 9), None)
        if q:
            used.add(id(q))
            t0 = min(q["t"], r["t"])
            out.append({"t0": t0, "t1": t0 + max(q["dur"], r["dur"]) + 0.8, "big": f"« {_esc(q['title'])} »", "ref": _ref_line(r)})
        else:
            sub = r.get("sub") or ""
            if r.get("num"):   # numérologie : le chiffre en très grand
                out.append({"t0": r["t"], "t1": r["t"] + r["dur"] + 0.5, "num": _esc(r["num"]),
                            "ref": _esc(f"{r['title']} · {sub}" if sub else r["title"])})
                continue
            out.append({"t0": r["t"], "t1": r["t"] + r["dur"] + 0.5, "big": _esc(r["title"]), "ref": _esc(sub)})
    for q in quotes:
        if id(q) not in used:
            out.append({"t0": q["t"], "t1": q["t"] + q["dur"] + 0.5, "big": f"« {_esc(q['title'])} »", "ref": ""})
    out.sort(key=lambda c: c["t0"])
    res, end = [], -1
    for c in out:
        if c["t0"] < end + 0.4:
            continue
        res.append(c)
        end = c["t1"]
    return res


# ------------------------------------------------------------------ styles de sous-titres (les mêmes que sur l'ordinateur)
def _c(hexrgb, a=0):
    h = hexrgb.lstrip("#")
    return f"&H{a:02X}{h[4:6]}{h[2:4]}{h[0:2]}&".upper().replace("&H", "&H", 1)


SUBTH = {
    "priere": dict(font="Lumina Cormorant", size=64, up=False, ink="#FFFFFF", hi="#F2C879"),
    "astro": dict(font="Lumina Cormorant", size=62, up=False, ink="#FFFFFF", hi="#C9B8FF"),
    "cine": dict(font="Lumina Caps", size=56, up=True, ink="#FFFFFF", hi="#E8B04A"),
    "def": dict(font="Lumina Manrope ExtraBold", size=54, up=False, ink="#FFFFFF", hi="#F2C879"),
    "sagesse": dict(font="Lumina Playfair", size=54, up=False, ink="#FFD84D", hi="#FFFFFF", y=0.5),
    "decryptage": dict(font="Lumina Montserrat Black", size=58, up=True, ink="#FFFFFF", hi="#C8FF2E", stroke=True),
    "actu_foot": dict(font="Lumina Montserrat Black", size=56, up=True, ink="#FFFFFF", hi="#FF2D3D", stroke=True),
    "portrait_foot": dict(font="Lumina Playfair Italic", size=60, up=False, ink="#FFFFFF", hi="#E9C46A"),
    "histoire_foot": dict(font="Lumina Type", size=56, up=False, ink="#F3E8D2", hi="#E08A5F"),
    "s_impact": dict(font="Lumina Montserrat Black", size=58, up=True, ink="#FFFFFF", hi="#FFFFFF", stroke=True),
    "s_karaoke": dict(font="Lumina Montserrat Black", size=58, up=True, ink="#FFFFFF", hi="#F5C518", stroke=True),
    "s_box": dict(font="Lumina Montserrat Black", size=54, up=True, ink="#FFFFFF", hi="#E0522B", stroke=True),
    "s_documentaire": dict(font="Lumina Manrope SemiBold", size=46, up=False, ink="#FFFFFF", hi="#F2C879", band="#000000", band_a=0x60),
    "s_minimal": dict(font="Lumina Manrope Medium", size=44, up=False, ink="#FFFFFF", hi="#FFFFFF"),
    "s_neon": dict(font="Lumina Montserrat ExtraBold", size=56, up=True, ink="#E8FBFF", hi="#3DF5FF", glow="#18D8FF"),
    "s_machine": dict(font="Lumina Type", size=50, up=False, ink="#F3E8D2", hi="#FFFFFF", mode="type", band="#000000", band_a=0x8C),
    "s_grosmot": dict(font="Lumina Montserrat Black", size=118, up=True, ink="#FFFFFF", hi="#F5C518", stroke=True, mode="word", y=0.55),
    "s_duo": dict(font="Lumina Montserrat Black", size=56, up=True, ink="#FFFFFF", hi="#FF4F7B", stroke=True),
    "s_cinema": dict(font="Lumina Playfair Italic", size=48, up=False, ink="#FFFFFF", hi="#FFFFFF", y=0.86),
    "s_motamot": dict(font="Lumina Manrope ExtraBold", size=72, up=False, ink="#FFFFFF", hi="#FFFFFF", mode="word", stroke=True),
    "s_bandeau": dict(font="Lumina Manrope ExtraBold", size=46, up=True, ink="#FFFFFF", hi="#FFD84D", band="#0C0C10", band_a=0x2E, y=0.88),
}


def sub_theme(key="priere", size="m", pos="", hi="", vert=False):
    th = dict(SUBTH.get(key) or SUBTH["def"])
    th["size"] = th["size"] * {"s": 0.8, "m": 1.0, "l": 1.25}.get(size or "m", 1.0)
    if pos:
        th["y"] = {"haut": 0.14, "milieu": 0.52, "bas": 0.86}.get(pos, th.get("y", 0.86))
    elif vert:
        th["y"] = 0.62
    if hi:
        th["hi"] = hi
    th.setdefault("y", 0.86)
    return th


def sub_style_line(th, W, H):
    k = H / 1080
    fs = round(th["size"] * k)
    ink = _c(th["ink"])
    if th.get("band"):
        # bandeau : boîte opaque derrière le texte
        return f"Style: Sub,{th['font']},{fs},{ink},{ink},{_c(th['band'], th.get('band_a', 0x60))},&H00000000&,0,0,0,0,100,100,0,0,3,{round(10 * k)},0,5,0,0,0,1"
    outline = round(4 * k) if th.get("stroke") else round(0.8 * k)
    oc = _c(th["glow"]) if th.get("glow") else "&H00000000&"
    shadow = 0 if th.get("glow") else max(2, round(3 * k))
    return f"Style: Sub,{th['font']},{fs},{ink},{ink},{oc},&H8C000000&,0,0,0,0,100,100,0,0,1,{outline},{shadow},5,0,0,0,1"


def sub_events(words, total, th, W, H):
    """Événements de sous-titres : page de 2 lignes, le mot prononcé s'allume dans la couleur du style."""
    pages = subtitles(words, total) if th.get("mode") != "word" else None
    out = []
    cx, cy = W // 2, round(H * th["y"])
    hi, ink = _c(th["hi"]), _c(th["ink"])
    glow = "\\blur4" if th.get("glow") else ""
    up = (lambda x: x.upper()) if th.get("up") else (lambda x: x)
    if th.get("mode") == "word":
        for w in words or []:
            t = up(_esc(w.get("w")))
            if t:
                out.append({"t0": w["s"], "t1": max(w["e"], w["s"] + 0.25), "text": f"{{\\an5\\pos({cx},{cy}){glow}\\c{hi}\\fscx80\\fscy80\\t(0,120,\\fscx100\\fscy100)}}{t}"})
        return out
    # rattacher chaque page à ses mots, pour allumer le mot prononcé
    ws = [w for w in (words or []) if str(w.get("w") or "").strip()]
    j = 0
    for pg in pages:
        pw = []
        while j < len(ws) and ws[j]["s"] < pg["t1"] - 0.01:
            if ws[j]["s"] >= pg["t0"] - 0.01:
                pw.append(ws[j])
            j += 1
        if not pw:
            continue
        texts = [up(_esc(w["w"])) for w in pw]
        # coupure en 2 lignes comme la page
        n1 = len(pg["lines"][0].split()) if len(pg["lines"]) > 1 else len(texts)
        for i, w in enumerate(pw):
            t0 = pg["t0"] if i == 0 else w["s"]
            t1 = pw[i + 1]["s"] if i + 1 < len(pw) else pg["t1"]
            if t1 - t0 < 0.02:
                continue
            parts = []
            for m, tx in enumerate(texts):
                if th.get("mode") == "type" and m > i:
                    break
                col = hi if m == i and th["hi"] != th["ink"] else ink
                parts.append(f"{{\\c{col}}}{tx}{{\\c{ink}}}" if col != ink else tx)
                if m == n1 - 1 and m + 1 < len(texts):
                    parts.append("\\N")
            body = " ".join(parts).replace(" \\N ", "\\N")
            out.append({"t0": t0, "t1": t1, "text": f"{{\\an5\\pos({cx},{cy}){glow}}}{body}"})
    return out


# ------------------------------------------------------------------ fichier ASS d'un plan
def header(W, H, sub_line=None):
    fs_sub = round(H * 0.050)
    return f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
{sub_line or 'Style: Sub,Lumina Cormorant,' + str(round(H * 0.059)) + ',&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H8C000000&,0,0,0,0,100,100,0,0,1,1,3,5,0,0,0,1'}
Style: Big,{SERIF},{round(H * 0.080)},{WHITE},{WHITE},&H00000000&,&H96000000&,0,0,0,0,100,100,0,0,1,0.8,{max(3, round(H * 0.004))},5,{round(W * 0.08)},{round(W * 0.08)},0,1
Style: Ref,{CAPS},{round(H * 0.046)},{GOLD},{GOLD},{GOLD_DK},&H96000000&,0,0,0,0,100,100,{round(H * 0.006)},0,1,0.6,{max(2, round(H * 0.003))},5,0,0,0,1
Style: Line,Arial,10,{GOLD},{GOLD},{GOLD_DK},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: SignC,{CAPS},{round(H * 0.028)},{WHITE},{WHITE},&H00000000&,&H80000000&,0,0,0,0,100,100,{round(H * 0.028 * 0.30)},0,1,0,{max(1, round(H * 0.0018))},6,0,0,0,1
Style: Sign,{SCRIPT},{round(H * 0.062)},{GOLD},{GOLD},{GOLD_DK},&H96000000&,0,0,0,0,100,100,0,0,1,{max(1, round(H * 0.0016))},{max(2, round(H * 0.0025))},9,0,{round(W * 0.03)},{round(H * 0.03)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def _fade(S, E, c, fin=500, fout=600):
    """\\fade calé sur l'événement d'origine, même quand le plan n'en montre qu'un morceau."""
    o = round((S - c) * 1000)
    dur = round((E - S) * 1000)
    return f"\\fade(255,0,255,{o},{o + fin},{o + dur - fout},{o + dur})", o


_SIGN_W = {}


def _sign_width(text, size, spacing):
    """Largeur réelle du nom en capitales (pour placer la croix et le filet)."""
    k = (text, size, spacing)
    if k not in _SIGN_W:
        try:
            from PIL import ImageFont
            path = os.path.join(FONTS, "LuminaCaps-Bold.ttf")
            a, d = ImageFont.truetype(path, 100).getmetrics()   # libass : taille = hauteur de ligne, pas l'em
            f = ImageFont.truetype(path, max(1, round(size * 100 / (a + d))))
            w = f.getlength(text) + spacing * max(0, len(text) - 1)
        except Exception:
            w = len(text) * size * 0.78 + spacing * len(text)
        _SIGN_W[k] = w
    return _SIGN_W[k]


def sign_events(W, H, signature, t0, t1, first=False):
    """Signature « croix + capitales espacées + filet doré », en haut à droite."""
    name = " ".join(signature.upper().split())[:40]
    size = round(H * 0.028)
    sp = round(size * 0.30)
    right, y = round(W * 0.969), round(H * 0.072)
    tw = _sign_width(name, size, sp)
    left = right - tw
    gap = round(H * 0.030)
    # croix dorée, proportions latines (branche haute plus courte)
    ch = round(H * 0.058); cw = round(ch * 0.68); th = max(3, round(ch * 0.10))
    cx0 = round(left - gap - cw); cy0 = round(y - ch * 0.56)
    m = cw // 2 - th // 2; bar = round(ch * 0.30)
    cross = (f"m {m} 0 l {m + th} 0 l {m + th} {bar} l {cw} {bar} l {cw} {bar + th} l {m + th} {bar + th} "
             f"l {m + th} {ch} l {m} {ch} l {m} {bar + th} l 0 {bar + th} l 0 {bar} l {m} {bar}")
    ly = round(y + size * 0.75); lw = round(tw + size * 0.45); lh = max(2, round(H * 0.0019))
    fade = "\\fad(1200,0)" if first else ""   # fondu seulement au tout début de la vidéo
    return [
        f"Dialogue: 3,{t0},{t1},Line,,0,0,0,,{{\\an7\\pos({cx0},{cy0}){fade}\\shad1\\4c&H80000000&\\p1}}{cross}{{\\p0}}",
        f"Dialogue: 3,{t0},{t1},SignC,,0,0,0,,{{\\an6\\pos({right},{y}){fade}}}{_esc(name)}",
        f"Dialogue: 3,{t0},{t1},Line,,0,0,0,,{{\\an7\\pos({round(right - lw)},{ly}){fade}\\p1}}m 0 0 l {lw} 0 l {lw} {lh} l 0 {lh}{{\\p0}}",
    ]


def leak_events(W, H, s0, s1):
    """Rayon de lumière dorée très doux qui traverse lentement l'image (continu d'un plan à l'autre)."""
    import math
    per = 38.0   # un passage toutes les ~38 s
    def at(t):
        ph = (t % per) / per
        x = -0.25 * W + ph * 1.5 * W
        y = H * (0.18 + 0.10 * math.sin(t / 7.0))
        return round(x), round(y)
    (x0, y0), (x1, y1) = at(s0), at(s1)
    if x1 < x0:   # le rayon repart à gauche pendant ce plan : on coupe au bon moment
        x1, y1 = at(s0 + (per - (s0 % per)) - 0.01)
    ew, eh = round(W * 0.30), round(H * 0.55)
    k = 0.5523
    ov = (f"m 0 {-eh} b {round(ew * k)} {-eh} {ew} {round(-eh * k)} {ew} 0 b {ew} {round(eh * k)} {round(ew * k)} {eh} 0 {eh} "
          f"b {round(-ew * k)} {eh} {-ew} {round(eh * k)} {-ew} 0 b {-ew} {round(-eh * k)} {round(-ew * k)} {-eh} 0 {-eh}")
    d = round((s1 - s0) * 1000)
    return [f"Dialogue: 0,{_ts(0)},{_ts(s1 - s0)},Line,,0,0,0,,{{\\an7\\move({x0},{y0},{x1},{y1},0,{d})\\frz-24\\c&H6FC7FF&\\alpha&HCC&\\bord0\\shad0\\blur{round(H * 0.12)}\\p1}}{ov}{{\\p0}}"]


def scene_ass(W, H, s0, s1, subs, crds, signature="", sub_line=None, leaks=False):
    """Texte ASS pour le plan [s0, s1] (temps du plan, qui commence à 0). None s'il n'y a rien à afficher."""
    lines = leak_events(W, H, s0, s1) if leaks else []
    if signature:
        lines += sign_events(W, H, signature, _ts(0), _ts(s1 - s0 + 0.5), first=s0 < 0.1)
    cx = W // 2
    for c in crds:
        if c["t1"] <= s0 or c["t0"] >= s1:
            continue
        a, b = max(c["t0"], s0), min(c["t1"], s1)
        num = c.get("num")
        big = [num] if num else _wrap(c["big"], 30)
        two = len(big) > 1
        if num:
            yb, yl, yr = round(H * 0.38), round(H * 0.565), round(H * 0.635)
        else:
            yb = round(H * (0.36 if two else 0.40))
            yl = round(H * (0.505 if two else 0.485))
            yr = round(H * (0.575 if two else 0.555))
        # voile sombre doux derrière le texte : léger assombrissement de l'image + ombre ovale très floue
        fd0, _ = _fade(c["t0"], c["t1"], a, 900, 800)
        lines.append(f"Dialogue: 0,{_ts(a - s0)},{_ts(b - s0)},Line,,0,0,0,,{{\\an7\\pos(0,0){fd0}\\c&H000000&\\alpha&HEE&\\bord0\\shad0\\p1}}m 0 0 l {W} 0 l {W} {H} l 0 {H}{{\\p0}}")
        ew, eh = round(W * 0.36), round(H * (0.25 if two else 0.21))
        k = 0.5523
        ov = (f"m 0 {-eh} b {round(ew * k)} {-eh} {ew} {round(-eh * k)} {ew} 0 b {ew} {round(eh * k)} {round(ew * k)} {eh} 0 {eh} "
              f"b {round(-ew * k)} {eh} {-ew} {round(eh * k)} {-ew} 0 b {-ew} {round(-eh * k)} {round(-ew * k)} {-eh} 0 {-eh}")
        yc = round((yb + yr) / 2)
        lines.append(f"Dialogue: 0,{_ts(a - s0)},{_ts(b - s0)},Line,,0,0,0,,{{\\an7\\pos({cx},{yc}){fd0}\\c&H000000&\\alpha&HB4&\\bord0\\shad0\\blur{round(H * 0.09)}\\p1}}{ov}{{\\p0}}")
        fd, o = _fade(c["t0"], c["t1"], a, 700, 700)
        anim = f"{fd}\\blur8\\fscx94\\fscy94\\t({o},{o + 900},\\blur0\\fscx100\\fscy100)"
        if num:   # grand chiffre doré : halo lumineux derrière, puis le chiffre net qui s'allume
            fs = round(H * 0.30)
            lines.append(f"Dialogue: 1,{_ts(a - s0)},{_ts(b - s0)},Big,,0,0,0,,{{\\an5\\pos({cx},{yb}){fd}\\fn{SERIF}\\fs{fs}\\c{GOLD}\\3c&H5FB8F0&\\bord{round(H * 0.012)}\\shad0\\alpha&H60&\\3a&H90&\\blur{round(H * 0.03)}}}{num}")
            anim = f"{fd}\\fn{SERIF}\\fs{fs}\\c{GOLD}\\3c{GOLD_DK}\\bord1\\blur10\\fscx88\\fscy88\\t({o},{o + 1200},\\blur0\\fscx100\\fscy100)"
        lines.append(f"Dialogue: 2,{_ts(a - s0)},{_ts(b - s0)},Big,,0,0,0,,{{\\an5\\pos({cx},{yb}){anim}}}{NL.join(big)}")
        # filet doré qui s'ouvre depuis le centre, avec un losange
        lw = round(W * 0.10)
        fd2, o2 = _fade(c["t0"], c["t1"], a, 500, 700)
        lines.append(f"Dialogue: 2,{_ts(a - s0)},{_ts(b - s0)},Line,,0,0,0,,{{\\an5\\pos({cx},{yl}){fd2}\\fscx0\\t({o2 + 250},{o2 + 1050},\\fscx100)\\bord0\\shad0\\p1}}m 0 0 l {2 * lw} 0 l {2 * lw} 2 l 0 2{{\\p0}}")
        dm = max(5, round(H * 0.0075))
        lines.append(f"Dialogue: 3,{_ts(a - s0)},{_ts(b - s0)},Line,,0,0,0,,{{\\an5\\pos({cx},{yl}){fd2}\\bord0\\shad0\\p1}}m {dm} 0 l {2 * dm} {dm} l {dm} {2 * dm} l 0 {dm}{{\\p0}}")
        if c.get("ref"):
            fd3, o3 = _fade(c["t0"], c["t1"], a, 600, 700)
            lines.append(f"Dialogue: 2,{_ts(a - s0)},{_ts(b - s0)},Ref,,0,0,0,,{{\\an5\\pos({cx},{yr}){fd3}\\alpha&HFF&\\t({o3 + 350},{o3 + 1000},\\alpha&H00&)}}{c['ref'].upper()}")
    for sb in subs:
        if sb["t1"] <= s0 or sb["t0"] >= s1:
            continue
        a, b = max(sb["t0"], s0), min(sb["t1"], s1)
        lines.append(f"Dialogue: 1,{_ts(a - s0)},{_ts(b - s0)},Sub,,0,0,0,,{sb['text']}")
    if not lines:
        return None
    return header(W, H, sub_line) + "\n".join(lines) + "\n"
