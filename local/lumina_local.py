"""Lumina sur ton ordinateur (Windows).

Au démarrage :
  1. récupère la dernière version de Lumina sur GitHub (sinon garde celle déjà téléchargée) ;
  2. récupère la dernière version de yt-dlp (YouTube change souvent) ;
  3. lance Lumina sur http://127.0.0.1:5099 et ouvre le navigateur.
Les recherches et téléchargements YouTube passent par TA connexion, et les montages restent sur ton disque.
"""
import io
import json
import os
import shutil
import socket
import sys
import threading
import time
import traceback
import urllib.request
import webbrowser
import zipfile

REPO = "Josias-Nagnonhou/Agence-de-voyage"
BRANCH = "lumina"
PORT = 5099
HOME = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Lumina")
UA = {"User-Agent": "Lumina-local"}


def say(msg):
    print(msg, flush=True)


def get(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def bundled(*p):
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, *p)


def fetch_code():
    """La dernière version de Lumina (dossier) ; hors ligne : la dernière téléchargée."""
    apps = os.path.join(HOME, "app")
    os.makedirs(apps, exist_ok=True)
    cur = os.path.join(apps, "current.txt")
    try:
        sha = json.loads(get(f"https://api.github.com/repos/{REPO}/commits/{BRANCH}", 30))["sha"][:12]
        dest = os.path.join(apps, sha)
        if not os.path.exists(os.path.join(dest, "app.py")):
            say("Mise à jour de Lumina…")
            z = zipfile.ZipFile(io.BytesIO(get(f"https://codeload.github.com/{REPO}/zip/{sha}", 180)))
            tmp = dest + "_tmp"
            shutil.rmtree(tmp, ignore_errors=True)
            z.extractall(tmp)
            top = os.path.join(tmp, os.listdir(tmp)[0])
            shutil.move(top, dest)
            shutil.rmtree(tmp, ignore_errors=True)
        with open(cur, "w") as f:
            f.write(sha)
        # on garde seulement les 3 dernières versions
        olds = sorted((d for d in os.listdir(apps) if os.path.isdir(os.path.join(apps, d)) and d != sha),
                      key=lambda d: os.path.getmtime(os.path.join(apps, d)))
        for d in olds[:-2]:
            shutil.rmtree(os.path.join(apps, d), ignore_errors=True)
        return dest
    except Exception as e:  # noqa
        if os.path.exists(cur):
            d = os.path.join(apps, open(cur).read().strip())
            if os.path.exists(os.path.join(d, "app.py")):
                say(f"Pas de mise à jour ({e.__class__.__name__}) : je lance la version déjà installée.")
                return d
        raise RuntimeError("Impossible de télécharger Lumina. Vérifie ta connexion internet, puis relance.") from e


def fetch_ytdlp(pkg="yt-dlp"):
    """yt-dlp à jour (téléchargé depuis PyPI, gardé en cache)."""
    d = os.path.join(HOME, "pylib", pkg)
    os.makedirs(d, exist_ok=True)
    have = sorted(x for x in os.listdir(d) if x.endswith(".whl"))
    try:
        info = json.loads(get(f"https://pypi.org/pypi/{pkg}/json", 30))
        whl = next(u for u in info["urls"] if u["filename"].endswith("py3-none-any.whl"))
        p = os.path.join(d, whl["filename"])
        if not os.path.exists(p):
            say(f"Mise à jour de YouTube ({pkg})…")
            data = get(whl["url"], 180)
            with open(p + ".part", "wb") as f:
                f.write(data)
            os.replace(p + ".part", p)
        for x in have:
            if x != whl["filename"]:
                try:
                    os.remove(os.path.join(d, x))
                except OSError:
                    pass
        return p
    except Exception:  # noqa
        if have:
            return os.path.join(d, have[-1])
        raise RuntimeError(f"Impossible de télécharger {pkg}. Vérifie ta connexion internet, puis relance.")


def already_running():
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=1):
            return True
    except OSError:
        return False


def main():
    if os.name == "nt":   # accents lisibles dans la fenêtre noire
        os.system("chcp 65001 >nul")
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa
            pass
    say("=" * 60)
    say("  LUMINA sur ton ordinateur")
    say("  Laisse cette fenêtre ouverte pendant que tu travailles.")
    say("  Pour arrêter Lumina : ferme cette fenêtre.")
    say("=" * 60)
    url = f"http://127.0.0.1:{PORT}/"
    if already_running():
        say("Lumina tourne déjà : j'ouvre ton navigateur.")
        webbrowser.open(url)
        time.sleep(3)
        return
    os.makedirs(HOME, exist_ok=True)
    code = fetch_code()
    whl = fetch_ytdlp("yt-dlp")
    try:
        ejs = fetch_ytdlp("yt-dlp-ejs")   # scripts qui répondent aux défis de YouTube (avec deno)
    except Exception:  # noqa
        ejs = None
    # ffmpeg et deno fournis avec Lumina
    os.environ["PATH"] = bundled("bin") + os.pathsep + os.environ.get("PATH", "")
    os.environ["LUMINA_LOCAL"] = "1"
    os.environ["LUMINA_DATA"] = os.path.join(HOME, "travail")
    os.makedirs(os.environ["LUMINA_DATA"], exist_ok=True)
    sys.path.insert(0, whl)
    if ejs:
        sys.path.insert(0, ejs)
    sys.path.insert(0, code)
    os.chdir(code)
    say("Démarrage…")
    import app as lumina  # noqa: E402  (le code téléchargé)
    threading.Timer(2.0, lambda: webbrowser.open(url)).start()
    say(f"Lumina est prêt : {url}")
    say("Si le navigateur ne s'ouvre pas, copie cette adresse dans Chrome.")
    lumina.app.run(host="127.0.0.1", port=PORT, threaded=True, use_reloader=False)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa
        say("")
        say("Lumina n'a pas pu démarrer :")
        say(str(e))
        say("")
        say(traceback.format_exc())
        input("Appuie sur Entrée pour fermer…")
