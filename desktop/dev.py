"""Run (or build) the desktop app from this checkout. First use creates desktop/.venv and
installs desktop/requirements.txt into it; the app then shares state and keys with
`npm run dev`.

    python3 desktop/dev.py [--server http://127.0.0.1:3000]    run it
    python3 desktop/dev.py --build [build.py options]          build the installable app
"""

import os
import subprocess
import sys
import venv
from pathlib import Path

HERE = Path(__file__).resolve().parent
VENV = HERE / ".venv"
PY = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def pip_install(requirements: Path, probe: str) -> None:
    if PY.exists() and subprocess.call([str(PY), "-c", probe], stderr=subprocess.DEVNULL) == 0:
        return
    print(f"Installing {requirements.relative_to(HERE.parent)} into desktop/.venv…", flush=True)
    if not PY.exists():
        venv.create(VENV, with_pip=True)
    if subprocess.call([str(PY), "-m", "pip", "--version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL):
        subprocess.check_call([str(PY), "-m", "ensurepip", "--upgrade"])
    subprocess.check_call([str(PY), "-m", "pip", "install", "--quiet", "-r", str(requirements)])


args = sys.argv[1:]
pip_install(HERE / "requirements.txt", "import PySide6, pyte, keyring, segno")
if args[:1] == ["--build"]:
    pip_install(HERE / "packaging" / "requirements-build.txt", "import PyInstaller, PIL")
    sys.exit(subprocess.call([str(PY), str(HERE / "packaging" / "build.py"), *args[1:]]))
os.chdir(HERE)
sys.exit(subprocess.call([str(PY), "-m", "swarm_desktop", *args]))
