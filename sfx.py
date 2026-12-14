"""Effets sonores synthétisés (aucun fichier, aucun droit d'auteur) : whoosh, impact, pop, nappe.

La piste est générée à la volée et envoyée à ffmpeg par petits morceaux : la mémoire reste faible
même pour une vidéo de 30 minutes.
"""
import math
import random
import threading
from array import array

SR = 48000
_CACHE = {}


def _env(i, n, att, rel):
    a = min(1.0, i / max(1, att)) if att else 1.0
    r = min(1.0, (n - i) / max(1, rel)) if rel else 1.0
    return a * r


def _whoosh(dur=0.5, seed=1):
    """Souffle filtré dont la fréquence monte puis redescend (passage d'air)."""
    rnd = random.Random(seed)
    n = int(SR * dur)
    out, low, band = array("f", [0.0]) * n, 0.0, 0.0
    q = 0.9
    for i in range(n):
        x = i / n
        bell = math.sin(math.pi * x)
        fc = 250 + 2200 * bell ** 2
        f = 2 * math.sin(math.pi * fc / SR)
        hi = rnd.uniform(-1, 1) - low - q * band
        band += f * hi
        low += f * band
        out[i] = band * bell ** 1.4
    peak = max(abs(v) for v in out) or 1
    for i in range(n):
        out[i] /= peak
    return out


def _impact(dur=1.0, seed=2):
    rnd = random.Random(seed)
    n = int(SR * dur)
    out, ph, lp = array("f", [0.0]) * n, 0.0, 0.0
    for i in range(n):
        t = i / SR
        f = 42 + 90 * math.exp(-t * 14)  # coup sourd qui descend
        ph += 2 * math.pi * f / SR
        body = math.sin(ph) * math.exp(-t * 4.2)
        lp += 0.25 * (rnd.uniform(-1, 1) - lp)
        click = lp * math.exp(-t * 60) * 0.9
        out[i] = (body * 0.95 + click) * _env(i, n, int(SR * 0.002), int(SR * 0.08))
    return out


def _pop(dur=0.14, seed=3):
    n = int(SR * dur)
    out, ph = array("f", [0.0]) * n, 0.0
    for i in range(n):
        t = i / SR
        ph += 2 * math.pi * (700 + 900 * min(1, t / 0.05)) / SR
        out[i] = math.sin(ph) * math.exp(-t * 32) * 0.55 * _env(i, n, int(SR * 0.003), int(SR * 0.02))
    return out


def _swell(dur=1.8, seed=4):
    n = int(SR * dur)
    out = array("f", [0.0]) * n
    notes = (523.25, 659.25, 783.99, 1046.5)
    for i in range(n):
        t, x = i / SR, i / n
        s = sum(math.sin(2 * math.pi * f * t + k) / (k + 1) for k, f in enumerate(notes))
        out[i] = s * 0.28 * math.sin(math.pi * x) ** 2
    return out


MAKERS = {"whoosh": _whoosh, "impact": _impact, "pop": _pop, "swell": _swell,
          "riser": lambda: _whoosh(0.9, 7)}
GAIN = {"whoosh": 0.45, "impact": 0.55, "pop": 0.35, "swell": 0.3, "riser": 0.38}  # discrets : sous la voix, jamais par-dessus
SPACING = {"whoosh": 18, "impact": 25, "pop": 14, "riser": 75, "swell": 25}  # des touches, pas un bruitage permanent
LEAD = {"whoosh": 0.22, "riser": 0.6}  # le son commence un peu avant l'image


def sound(name):
    if name not in _CACHE:
        _CACHE[name] = MAKERS[name]()
    return _CACHE[name]


def clean_events(events, total, max_n=4000):
    """Garde les événements valides, triés, et évite les sons trop serrés (sauf les petits pops)."""
    raw = []
    for e in (events if isinstance(events, list) else [])[:20000]:
        if not isinstance(e, dict) or e.get("k") not in MAKERS:
            continue
        try:
            t = float(e["t"]) - LEAD.get(e["k"], 0.0)
        except Exception:  # noqa
            continue
        if 0 <= t < total:
            raw.append((t, e["k"]))
    out, last = [], {}
    for t, k in sorted(raw):
        if out and t - out[-1][0] < (0.12 if k == "pop" else 0.45):
            continue
        if t - last.get(k, -99) < SPACING.get(k, 0.8):
            continue
        last[k] = t
        out.append((t, k))
    return out[:max_n]


LANES = 4
_PCM = {}


def pcm(name, vol):
    key = (name, round(vol, 3))
    if key not in _PCM:
        g = GAIN[name] * vol
        _PCM[key] = array("h", (max(-32767, min(32767, int(v * g * 32767))) for v in sound(name)))
    return _PCM[key]


def lanes(events, vol=1.0):
    """Répartit les sons sur 4 pistes sans chevauchement (ffmpeg les additionne ensuite)."""
    ends, out = [0] * LANES, []
    for t, k in events:
        st = int(t * SR)
        n = len(pcm(k, vol))
        for c in range(LANES):
            if ends[c] <= st:
                ends[c] = st + n
                out.append((st, c, k))
                break
    return out


def stream(events, total, fh, vol=1.0, block=SR):
    """Écrit une piste s16le à 4 canaux (48 kHz) dans fh, bloc par bloc, sans boucle par échantillon."""
    n_total = int(total * SR) + 1
    items = lanes(events, vol)
    j, active, pos = 0, [], 0
    try:
        while pos < n_total:
            m = min(block, n_total - pos)
            while j < len(items) and items[j][0] < pos + m:
                active.append(items[j]); j += 1
            if not active:
                fh.write(bytes(2 * m * LANES))
            else:
                buf, keep = array("h", [0]) * (m * LANES), []
                for st, c, k in active:
                    snd = pcm(k, vol)
                    a, b = max(pos, st), min(pos + m, st + len(snd))
                    if b > a:
                        buf[(a - pos) * LANES + c:(b - pos) * LANES + c:LANES] = snd[a - st:b - st]
                    if st + len(snd) > pos + m:
                        keep.append((st, c, k))
                active = keep
                fh.write(buf.tobytes())
            pos += m
    except (BrokenPipeError, ValueError, OSError):
        pass
    finally:
        try:
            fh.close()
        except Exception:  # noqa
            pass


def start_writer(events, total, fh, vol=1.0):
    th = threading.Thread(target=stream, args=(events, total, fh, vol), daemon=True)
    th.start()
    return th
