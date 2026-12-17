"""Construit Lumina.exe (lancé par GitHub Actions sur Windows)."""
import subprocess
import sys

SKIP = {"tkinter", "turtle", "turtledemo", "idlelib", "test", "lib2to3", "ensurepip", "venv", "pydoc_data",
        "this", "antigravity", "__phello__", "_tkinter", "curses", "_curses", "readline", "msilib", "nis", "spwd",
        "crypt", "grp", "pwd", "termios", "tty", "pty", "fcntl", "posix", "resource", "syslog", "_posixsubprocess",
        "_scproxy", "ossaudiodev", "_crypt", "_curses_panel", "_dbm", "_gdbm", "dbm"}
mods = []
for m in sorted(sys.stdlib_module_names):
    if m in SKIP or m.startswith("_test"):
        continue
    try:
        __import__(m)
        mods.append(m)
    except Exception:  # noqa
        pass
args = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--onefile", "--console", "--name", "Lumina",
        "--icon", "local/lumina.ico", "--exclude-module", "yt_dlp", "--exclude-module", "yt_dlp_ejs",
        "--exclude-module", "numpy.f2py", "--exclude-module", "numpy.distutils", "--exclude-module", "pytest"]
for pkg in ("flask", "werkzeug", "jinja2", "requests", "urllib3", "certifi", "charset_normalizer", "idna", "socks",
            "numpy", "PIL", "num2words", "docopt", "brotli", "websockets", "mutagen", "Cryptodome", "truststore",
            "webview", "clr_loader", "pythonnet", "bottle", "proxy_tools"):
    args += ["--collect-all", pkg]
for m in mods:
    args += ["--hidden-import", m]
    mod = sys.modules.get(m)
    if mod is not None and hasattr(mod, "__path__"):   # paquet : on prend aussi ses sous-modules (html.parser, email.utils…)
        args += ["--collect-submodules", m]
args.append("local/lumina_local.py")
print(len(mods), "modules standard")
subprocess.check_call(args)
