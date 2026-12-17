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
import urllib.error
import urllib.request
import webbrowser
import zipfile

# Certificats HTTPS : on fait confiance aux certificats de Windows (antivirus, réseau d'entreprise ou d'opérateur
# qui inspectent le HTTPS), sinon Python refuse avec « CERTIFICATE_VERIFY_FAILED ».
try:
    import truststore
    truststore.inject_into_ssl()
except Exception:  # noqa
    pass
import ssl  # noqa: E402

REPO = "Josias-Nagnonhou/Agence-de-voyage"
BRANCH = "lumina"
PORT = 5099
HOME = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Lumina")
UA = {"User-Agent": "Lumina-local"}


LOG = None


def say(msg):
    try:
        print(msg, flush=True)
    except Exception:  # noqa
        pass
    try:
        if LOG:
            LOG.write(time.strftime("%H:%M:%S ") + str(msg) + "\n")
            LOG.flush()
    except Exception:  # noqa
        pass


def _ctx_certifi():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa
        return None


def get(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.URLError as e:
        if "CERTIFICATE" not in str(e):
            raise
        with urllib.request.urlopen(req, timeout=timeout, context=_ctx_certifi()) as r:   # autre jeu de certificats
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


def download(url, dest, label):
    """Téléchargement qui reprend là où il s'est arrêté si la connexion coupe."""
    part = dest + ".part"
    for attempt in range(12):
        have = os.path.getsize(part) if os.path.exists(part) else 0
        try:
            req = urllib.request.Request(url, headers=dict(UA, Range=f"bytes={have}-") if have else UA)
            try:
                r = urllib.request.urlopen(req, timeout=60)
            except urllib.error.URLError as e:
                if "CERTIFICATE" not in str(e):
                    raise
                r = urllib.request.urlopen(req, timeout=60, context=_ctx_certifi())
            with r:
                if have and r.status != 206:
                    have = 0
                total = have + int(r.headers.get("Content-Length") or 0)
                with open(part, "ab" if have else "wb") as f:
                    done, last = have, -1
                    while True:
                        b = r.read(1 << 16)
                        if not b:
                            break
                        f.write(b)
                        done += len(b)
                        pct = int(done * 100 / total) if total else 0
                        if pct // 5 != last:
                            last = pct // 5
                            print(f"\r  {label} : {pct} % ({done / 1e6:.0f} Mo / {total / 1e6:.0f} Mo)   ", end="", flush=True)
            print("", flush=True)
            os.replace(part, dest)
            return dest
        except Exception as e:  # noqa
            print("", flush=True)
            say(f"  Connexion coupée ({e.__class__.__name__}), je reprends dans 5 s… (essai {attempt + 2}/12)")
            time.sleep(5)
    raise RuntimeError(f"Téléchargement impossible ({label}). Vérifie ta connexion, puis relance Lumina : il reprendra là où il s'est arrêté.")


def fetch_bin():
    """ffmpeg (montage) et deno (pour YouTube), téléchargés une seule fois au premier démarrage."""
    d = os.path.join(HOME, "bin")
    os.makedirs(d, exist_ok=True)
    if not all(os.path.exists(os.path.join(d, x)) for x in ("ffmpeg.exe", "ffprobe.exe")):
        say("Premier démarrage : je télécharge les outils de montage (une seule fois, environ 200 Mo)…")
        z = download("https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
                     os.path.join(d, "ffmpeg.zip"), "outils de montage")
        with zipfile.ZipFile(z) as zz:
            for n in zz.namelist():
                b = os.path.basename(n)
                if b in ("ffmpeg.exe", "ffprobe.exe"):
                    with zz.open(n) as src, open(os.path.join(d, b), "wb") as dst:
                        shutil.copyfileobj(src, dst)
        os.remove(z)
    if not os.path.exists(os.path.join(d, "deno.exe")):
        say("Je télécharge l'outil qui lit YouTube (une seule fois, environ 45 Mo)…")
        z = download("https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip",
                     os.path.join(d, "deno.zip"), "lecteur YouTube")
        with zipfile.ZipFile(z) as zz:
            zz.extract("deno.exe", d)
        os.remove(z)
    return d


def open_app(url):
    """Ouvre Lumina dans SA fenêtre (comme une application), avec Chrome ou Edge ; sinon dans le navigateur."""
    if os.name == "nt":
        import subprocess
        pf, pf86, la = os.environ.get("ProgramFiles", ""), os.environ.get("ProgramFiles(x86)", ""), os.environ.get("LOCALAPPDATA", "")
        for exe in (os.path.join(pf, r"Google\Chrome\Application\chrome.exe"), os.path.join(pf86, r"Google\Chrome\Application\chrome.exe"),
                    os.path.join(la, r"Google\Chrome\Application\chrome.exe"), os.path.join(pf86, r"Microsoft\Edge\Application\msedge.exe"),
                    os.path.join(pf, r"Microsoft\Edge\Application\msedge.exe")):
            if exe and os.path.exists(exe):
                try:
                    subprocess.Popen([exe, f"--app={url}", "--window-size=1440,900", "--start-maximized"])
                    return
                except Exception:  # noqa
                    pass
    webbrowser.open(url)


def app_window(url):
    """Lumina dans SA fenêtre à lui (icône Lumina dans la barre des tâches), grâce à WebView2 de Windows.
    Renvoie True quand la fenêtre a été fermée, False si elle n'a pas pu s'ouvrir."""
    try:
        import webview
    except Exception as e:  # noqa
        say(f"(Fenêtre intégrée indisponible : {e.__class__.__name__})")
        return False
    try:
        try:
            webview.settings["ALLOW_DOWNLOADS"] = True
            webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
        except Exception:  # noqa
            pass
        webview.create_window("Lumina", url, width=1440, height=900, min_size=(1100, 700), maximized=True,
                              text_select=True)
        threading.Timer(2.5, hide_console).start()
        webview.start(gui="edgechromium", private_mode=False, storage_path=os.path.join(HOME, "fenetre"))
        return True
    except Exception as e:  # noqa
        say(f"(Fenêtre intégrée impossible : {str(e)[:120]})")
        return False


def install_shortcuts():
    """Premier lancement : Lumina se range dans ton ordinateur et met une icône sur le Bureau et dans le menu Démarrer."""
    if os.name != "nt" or not getattr(sys, "frozen", False):
        return
    import subprocess
    me = os.path.abspath(sys.executable)
    home_exe = os.path.join(HOME, "Lumina.exe")
    try:
        if os.path.normcase(me) != os.path.normcase(home_exe):
            if not os.path.exists(home_exe) or os.path.getsize(home_exe) != os.path.getsize(me):
                shutil.copy2(me, home_exe)
        ps = ("$w=New-Object -ComObject WScript.Shell;"
              "foreach($d in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'))){"
              f"$s=$w.CreateShortcut((Join-Path $d 'Lumina.lnk'));$s.TargetPath='{home_exe}';$s.IconLocation='{home_exe}';"
              f"$s.WorkingDirectory='{HOME}';$s.WindowStyle=7;$s.Description='Lumina';$s.Save()}}")
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
                       capture_output=True, timeout=30, creationflags=0x08000000)
    except Exception as e:  # noqa
        say(f"(Icône du Bureau non créée : {e.__class__.__name__})")


def hide_console():
    """La fenêtre noire se range dans la barre des tâches (elle doit rester ouverte, mais tu n'as pas à la voir)."""
    if os.name != "nt":
        return
    try:
        import ctypes
        h = ctypes.windll.kernel32.GetConsoleWindow()
        if h:
            ctypes.windll.user32.ShowWindow(h, 6)
    except Exception:  # noqa
        pass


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
        say("Lumina tourne déjà : j'ouvre sa fenêtre.")
        open_app(url)
        return
    os.makedirs(HOME, exist_ok=True)
    code = fetch_code()
    whl = fetch_ytdlp("yt-dlp")
    try:
        ejs = fetch_ytdlp("yt-dlp-ejs")   # scripts qui répondent aux défis de YouTube (avec deno)
    except Exception:  # noqa
        ejs = None
    # ffmpeg et deno : téléchargés au premier démarrage (le fichier Lumina.exe reste léger)
    bindir = fetch_bin() if os.name == "nt" else bundled("bin")
    os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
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
    install_shortcuts()
    srv = threading.Thread(target=lambda: lumina.app.run(host="127.0.0.1", port=PORT, threaded=True, use_reloader=False), daemon=True)
    srv.start()
    for _ in range(60):
        if already_running():
            break
        time.sleep(0.5)
    say("")
    say("Lumina est ouvert dans sa propre fenêtre.")
    say("Cette fenêtre noire fait tourner Lumina : ne la ferme pas (elle se range en bas, dans la barre des tâches).")
    say("Pour quitter Lumina : ferme simplement la fenêtre de Lumina.")
    if os.name == "nt" and app_window(url):
        say("Lumina est fermé.")
        os._exit(0)
    # pas de fenêtre intégrée (WebView2 absent) : Lumina s'ouvre avec Chrome ou Edge
    threading.Timer(1.0, lambda: open_app(url)).start()
    threading.Timer(3.0, hide_console).start()
    say(f"Si la fenêtre de Lumina ne s'ouvre pas, va sur {url} dans Chrome.")
    srv.join()


if __name__ == "__main__":
    # journal sur le disque : si la fenêtre se ferme, on sait pourquoi (%LOCALAPPDATA%\\Lumina\\journal.txt)
    try:
        os.makedirs(HOME, exist_ok=True)
        LOG = open(os.path.join(HOME, "journal.txt"), "a", encoding="utf-8")
        LOG.write("\n=== " + time.strftime("%Y-%m-%d %H:%M:%S") + " ===\n")
        import faulthandler
        faulthandler.enable(LOG)
    except Exception:  # noqa
        pass
    try:
        main()
        say("Lumina s'est arrêté.")
    except BaseException as e:  # noqa
        say("")
        say("Lumina n'a pas pu démarrer :")
        say(str(e) or e.__class__.__name__)
        say("")
        say(traceback.format_exc())
        say("Fais une capture de cette fenêtre et envoie-la.")
    try:
        input("Appuie sur Entrée pour fermer cette fenêtre…")
    except Exception:  # noqa
        time.sleep(60)
