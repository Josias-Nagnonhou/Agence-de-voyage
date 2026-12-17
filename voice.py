"""Génération de la voix off avec MiniMax (voix clonées), avec le minutage de chaque phrase."""
import os

from common import duration, run
from minimax import Client, MiniMaxError
from textprep import make_chunks, prepare, split_sentences


def generate(job, pid_dir, text, voice_id, keys, model="speech-2.8-hd", speed=0.95, emotion="auto"):
    if not keys.minimax:
        raise RuntimeError("Ajoute ta clé API MiniMax dans Réglages.")
    if not voice_id:
        raise RuntimeError("Choisis une voix.")
    cl = Client(keys.minimax, keys.minimax_base)
    prepared = prepare(text)
    chunks = make_chunks(prepared, max_chars=1200, natural=True)
    if not chunks:
        raise RuntimeError("Le texte est vide.")
    work = os.path.join(pid_dir, "voice")
    os.makedirs(work, exist_ok=True)
    parts, segs, t = [], [], 0.0
    emo = None if emotion in ("", "auto") else emotion
    for i, c in enumerate(chunks):
        job.step(0.02 + 0.9 * i / len(chunks), f"Voix : morceau {i + 1}/{len(chunks)}…")
        try:
            data, _ = cl.tts(c["minimax_text"], voice_id, model=model, speed=speed, emotion=emo)
        except MiniMaxError as e:
            if emo and getattr(e, "code", 0) == 2013:
                emo = None  # émotion refusée par ce modèle : on continue sans
                data, _ = cl.tts(c["minimax_text"], voice_id, model=model, speed=speed)
            else:
                raise RuntimeError(str(e))
        mp3 = os.path.join(work, f"c{i:04d}.mp3")
        with open(mp3, "wb") as f:
            f.write(data)
        wav = os.path.join(work, f"c{i:04d}.wav")
        pause = float(c.get("pause_after") or 0)
        af = f"apad=pad_dur={pause:.2f}" if pause > 0 else "anull"
        run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", mp3, "-af", af,
             "-ar", "44100", "-ac", "1", wav])
        d = duration(wav)
        speech = max(0.1, d - pause)
        # minutage des phrases au prorata dans le morceau
        sents = split_sentences(c["text"]) or [c["text"]]
        tot = float(sum(len(s) + 8 for s in sents)) or 1.0
        tt = t
        for s in sents:
            sd = speech * (len(s) + 8) / tot
            segs.append({"start": round(tt, 3), "end": round(tt + sd, 3), "text": s})
            tt += sd
        parts.append(wav)
        os.remove(mp3)
        t += d
    job.step(0.95, "Assemblage de la voix…")
    lst = os.path.join(work, "list.txt")
    with open(lst, "w") as f:
        for p in parts:
            f.write("file '" + str(p).replace("\\", "/") + "'\n")
    out = os.path.join(pid_dir, "voix.mp3")
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
         "-c:a", "libmp3lame", "-b:a", "192k", out])
    for p in parts:
        os.remove(p)
    return out, segs, t


def list_voices(keys):
    if not keys.minimax:
        return []
    cl = Client(keys.minimax, keys.minimax_base)
    out = []
    try:
        for v in cl.voices("voice_cloning") or []:
            vid = v.get("voice_id")
            if vid:
                out.append({"id": vid, "name": v.get("voice_name") or vid, "type": "clonée"})
    except MiniMaxError as e:
        raise RuntimeError(str(e))
    return out
