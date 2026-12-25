"""Build the Swarm IDE desktop app for this computer's platform.

The result needs nothing else installed: the window (the system web view, via pywebview),
the Swarm IDE server, its production node_modules, an official Node.js runtime and the
embedding model all ship inside it. No browser engine is bundled.

    desktop/.venv/bin/python desktop/packaging/build.py
        --node 24.11.1    bundle this Node.js version (default: the newest LTS)
        --skip-model      leave the embedding model out (it downloads on first use)
        --no-package      stop after the app bundle (no .dmg / .zip / installer)

Output, in desktop/dist/:
    macOS    Swarm IDE.app  and  Swarm-IDE-<version>-macOS-<arch>.dmg
    Windows  Swarm IDE\\     and  Swarm-IDE-<version>-Windows-<arch>.zip (portable), plus
             Swarm-IDE-<version>-Windows-<arch>-Setup.exe when Inno Setup 6 is installed
    SHA256SUMS-<platform>-<arch>.txt for whatever was packaged.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DESKTOP = HERE.parent
REPO = DESKTOP.parent
BUILD = DESKTOP / "build"
DIST = DESKTOP / "dist"
STAGE = BUILD / "stage"
CACHE = BUILD / "cache"

APP_NAME = "Swarm IDE"
BUNDLE_ID = "in.launchpixel.swarm-ide"
MODEL = "Xenova/bge-small-en-v1.5"
SERVER_FILES = ["server.js", "memory.js", "package.json", "package-lock.json"]
SERVER_DIRS = ["server", "public"]


def log(msg: str) -> None:
    print(f"[build] {msg}", flush=True)


def run(cmd: list[str], **kw) -> None:
    log("$ " + " ".join(str(c) for c in cmd))
    subprocess.run([str(c) for c in cmd], check=True, **kw)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def target() -> tuple[str, str]:
    plat = {"darwin": "darwin", "win32": "win32"}.get(sys.platform)
    if not plat:
        sys.exit("Desktop builds are made on macOS or Windows.")
    arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
    return plat, arch


def version() -> str:
    from importlib import util
    spec = util.spec_from_file_location("swarm_desktop", DESKTOP / "swarm_desktop" / "__init__.py")
    mod = util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.__version__


def du(path: Path) -> str:
    total = sum(p.stat().st_size for p in path.rglob("*") if p.is_file() and not p.is_symlink())
    return f"{total / 1e6:.0f} MB"


# ── server ────────────────────────────────────────────────────────────────────
def stage_server(plat: str, arch: str) -> Path:
    dst = STAGE / "server"
    shutil.rmtree(dst, ignore_errors=True)
    dst.mkdir(parents=True)
    for f in SERVER_FILES:
        shutil.copy2(REPO / f, dst / f)
    ignore = shutil.ignore_patterns("__pycache__", ".DS_Store", "*.log")
    for d in SERVER_DIRS:
        shutil.copytree(REPO / d, dst / d, ignore=ignore)
    (dst / "scripts").mkdir()
    shutil.copy2(REPO / "scripts" / "launch.js", dst / "scripts" / "launch.js")

    npm = shutil.which("npm.cmd" if plat == "win32" else "npm")
    if not npm:
        sys.exit("npm is needed to build (it installs the server's dependencies).")
    run([npm, "ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], cwd=dst)
    prune(dst / "node_modules", plat, arch)
    log(f"server staged: {du(dst)}")
    return dst


def prune(nm: Path, plat: str, arch: str) -> None:
    """Native binaries for other platforms, source maps, type declarations and docs."""
    pty = nm / "node-pty" / "prebuilds"
    if pty.is_dir():
        for d in pty.iterdir():
            if d.name != f"{plat}-{arch}":
                shutil.rmtree(d)
        for helper in pty.rglob("spawn-helper"):
            helper.chmod(0o755)        # npm does not always keep the execute bit
    # npm may nest these under the package that needs them, so look for them anywhere.
    for ort in list(nm.rglob("onnxruntime-node/bin/napi-v*")):
        for d in ort.iterdir():
            if d.name != plat:
                shutil.rmtree(d)
            else:
                for a in d.iterdir():
                    if a.name != arch:
                        shutil.rmtree(a)
    # Browser-only builds: under Node the search model runs on onnxruntime-node, and
    # onnxruntime-web is imported (never run) through its ort.node entry.
    for web in list(nm.rglob("onnxruntime-web/dist")):
        for p in web.iterdir():
            if not p.name.startswith("ort.node."):
                p.unlink() if p.is_file() else shutil.rmtree(p)
    removed = 0
    for p in list(nm.rglob("*")):
        if not p.is_file():
            continue
        name = p.name.lower()
        if name.endswith((".map", ".d.ts", ".d.mts", ".d.cts")) or name.startswith(("readme", "changelog", "history.md")):
            p.unlink()
            removed += 1
    log(f"pruned {removed} doc/map/type files and other-platform binaries")


# ── Node.js runtime ───────────────────────────────────────────────────────────
def fetch(url: str) -> bytes:
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except OSError as e:
            if attempt == 3:
                raise
            log(f"retrying {url}: {e}")
            time.sleep(2 * (attempt + 1))
    raise RuntimeError("unreachable")


def stage_node(plat: str, arch: str, want: str | None) -> Path:
    if want:
        ver = want if want.startswith("v") else f"v{want}"
    else:
        index = json.loads(fetch("https://nodejs.org/dist/index.json"))
        ver = next(v["version"] for v in index if v.get("lts"))
    os_name = "darwin" if plat == "darwin" else "win"
    stem = f"node-{ver}-{os_name}-{arch}"
    archive_name = stem + (".tar.gz" if plat == "darwin" else ".zip")
    sums = fetch(f"https://nodejs.org/dist/{ver}/SHASUMS256.txt").decode()
    expected = next((ln.split()[0] for ln in sums.splitlines() if ln.split()[-1] == archive_name), None)
    if not expected:
        sys.exit(f"{archive_name} is not published for Node {ver}.")
    CACHE.mkdir(parents=True, exist_ok=True)
    archive = CACHE / archive_name
    if not archive.exists() or sha256(archive) != expected:
        log(f"downloading Node {ver} ({os_name}-{arch})")
        archive.write_bytes(fetch(f"https://nodejs.org/dist/{ver}/{archive_name}"))
    got = sha256(archive)
    if got != expected:
        archive.unlink()
        sys.exit(f"Checksum mismatch for {archive_name}: expected {expected}, got {got}.")
    log(f"Node {ver} verified (sha256 {expected[:12]}…)")

    out = STAGE / "runtime"
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    if plat == "darwin":
        with tarfile.open(archive) as tf:
            for member, dest in ((f"{stem}/bin/node", "node"), (f"{stem}/LICENSE", "LICENSE")):
                src = tf.extractfile(member)
                (out / dest).write_bytes(src.read())
        (out / "node").chmod(0o755)
        node = out / "node"
    else:
        with zipfile.ZipFile(archive) as zf:
            (out / "node.exe").write_bytes(zf.read(f"{stem}/node.exe"))
            (out / "LICENSE").write_bytes(zf.read(f"{stem}/LICENSE"))
        node = out / "node.exe"
    out_ver = subprocess.run([str(node), "--version"], capture_output=True, text=True, check=True).stdout.strip()
    log(f"bundled runtime runs: node {out_ver}")
    return node


# ── embedding model ───────────────────────────────────────────────────────────
def stage_model(node: Path, server: Path) -> None:
    cached = CACHE / "models"           # survives rebuilds; the server copy is staged fresh
    models = server / "models"
    # q8 is the file the server loads (server/vector/embedder.js); the default is four times the size.
    script = (
        "import('@huggingface/transformers').then(async ({ env, pipeline }) => {"
        "  env.cacheDir = process.argv[1];"
        f"  const embed = await pipeline('feature-extraction', '{MODEL}', {{ dtype: 'q8' }});"
        "  const out = await embed('hello world', { pooling: 'mean', normalize: true });"
        "  console.log('embedding dim', out.data.length);"
        "}).catch((e) => { console.error(e); process.exit(1); });"
    )
    run([node, "-e", script, str(cached)], cwd=server)
    shutil.copytree(cached, models, dirs_exist_ok=True)
    onnx = models / MODEL / "onnx" / "model_quantized.onnx"
    if not onnx.exists():
        sys.exit(f"The embedding model did not land where the server looks for it ({onnx}).")
    log(f"embedding model bundled: {du(models)}")


# ── icon ──────────────────────────────────────────────────────────────────────
def make_icon(plat: str) -> Path:
    """The app icon, drawn with Pillow: the workbench's green mark and lightning bolt,
    inset on the canvas the way macOS icons are."""
    from PIL import Image, ImageDraw
    size, inset = 1024, 100
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((inset, inset, size - inset, size - inset), radius=185, fill="#8ccf2e")
    # The favicon's bolt (a 32-unit box), scaled into the square.
    unit = (size - 2 * inset) / 32
    bolt = [(18, 5), (8, 18), (15, 18), (14, 27), (24, 14), (17, 14)]
    d.polygon([(inset + x * unit, inset + y * unit) for x, y in bolt], fill="#0b0d06")
    BUILD.mkdir(parents=True, exist_ok=True)
    png = BUILD / "icon.png"
    img.save(png)
    if plat == "win32":
        # The installer needs a real .ico; PyInstaller takes the same file for the .exe.
        ico = BUILD / "icon.ico"
        img.save(ico, sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
        return ico
    return png        # PyInstaller turns it into .icns (needs Pillow)


# ── PyInstaller ───────────────────────────────────────────────────────────────
SPEC = """# Generated by desktop/packaging/build.py — edit that, not this.
from PyInstaller.utils.hooks import collect_submodules

# The window is the system web view: WebKit through PyObjC on macOS, WebView2 through
# pythonnet on Windows. pywebview picks its backend at run time, so name them here.
hidden = collect_submodules("webview.platforms") + ["bottle", "proxy_tools"]

a = Analysis(
    [{entry!r}],
    pathex=[{desktop!r}],
    binaries=[({node!r}, "runtime")],
    datas=[({node_license!r}, "runtime")],
    hiddenimports=hidden,
    excludes=["tkinter", "unittest", "pydoc", "PySide6", "PyQt5", "PyQt6", "gi", "cefpython3"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name={name!r}, console=False, icon={icon!r},
          upx=False, target_arch={target_arch!r}, codesign_identity=None)
coll = COLLECT(exe, a.binaries, a.datas, name={name!r}, upx=False)
"""

SPEC_MAC = """app = BUNDLE(
    coll,
    name={app!r},
    icon={icon!r},
    bundle_identifier={bundle_id!r},
    version={version!r},
    info_plist={{
        "CFBundleName": {name!r},
        "CFBundleDisplayName": {name!r},
        "CFBundleShortVersionString": {version!r},
        "CFBundleVersion": {version!r},
        "LSMinimumSystemVersion": "13.0",
        "LSApplicationCategoryType": "public.app-category.developer-tools",
        "NSHighResolutionCapable": True,
        "NSRequiresAquaSystemAppearance": False,
        "NSHumanReadableCopyright": "© 2026 LaunchPixel",
    }},
)
"""


def pyinstaller(plat: str, arch: str, node: Path, server: Path, icon: Path, ver: str) -> Path:
    spec = BUILD / "swarm-ide.spec"
    body = SPEC.format(
        entry=str(DESKTOP / "swarm_desktop" / "__main__.py"), desktop=str(DESKTOP), node=str(node),
        node_license=str(node.parent / "LICENSE"), name=APP_NAME, icon=str(icon),
        target_arch=("arm64" if arch == "arm64" else "x86_64") if plat == "darwin" else None,
    )
    if plat == "darwin":
        body += SPEC_MAC.format(app=f"{APP_NAME}.app", icon=str(icon), bundle_id=BUNDLE_ID, version=ver, name=APP_NAME)
    spec.write_text(body)
    shutil.rmtree(DIST / APP_NAME, ignore_errors=True)
    shutil.rmtree(DIST / f"{APP_NAME}.app", ignore_errors=True)
    run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--distpath", DIST, "--workpath", BUILD / "pyi", spec])
    out = DIST / (f"{APP_NAME}.app" if plat == "darwin" else APP_NAME)
    if not out.exists():
        sys.exit(f"PyInstaller finished but {out} is missing.")

    # The server goes in as-is, after PyInstaller: run through it, its native addons would be
    # treated as the app's own libraries — copied twice and their load paths rewritten.
    if plat == "darwin":
        dest = out / "Contents" / "Resources" / "server"
        shutil.rmtree(dest, ignore_errors=True)
        run(["ditto", server, dest])
        # PyInstaller signs every binary again, which costs Node.js its own signature. macOS's
        # firewall lets signed programs be reached from the network, and stops others until the
        # person allows them, so with that copy a phone could not connect. Put the original back.
        bundled = out / "Contents" / "Frameworks" / "runtime" / "node"
        run(["ditto", node, bundled])
        if "Developer ID Application: Node.js Foundation" not in subprocess.run(
                ["codesign", "-dv", "--verbose=2", str(bundled)], capture_output=True, text=True).stderr:
            sys.exit(f"{bundled} does not carry Node.js's own signature, so the firewall would keep phones out.")
        # Adding files changed the bundle, so seal it again (ad hoc — see desktop/README.md).
        run(["codesign", "--force", "--sign", "-", "--timestamp=none", out])
        run(["codesign", "--verify", "--deep", "--strict", out])
    else:
        dest = out / "_internal" / "server"
        shutil.rmtree(dest, ignore_errors=True)
        shutil.copytree(server, dest)
    log(f"app built: {out} ({du(out)})")
    return out


# ── packaging ─────────────────────────────────────────────────────────────────
def make_dmg(app: Path, ver: str, arch: str) -> Path:
    out = DIST / f"Swarm-IDE-{ver}-macOS-{arch}.dmg"
    root = BUILD / "dmg"
    shutil.rmtree(root, ignore_errors=True)
    root.mkdir(parents=True)
    run(["ditto", app, root / app.name])                 # keeps the bundle's signature and attributes
    (root / "Applications").symlink_to("/Applications")   # drag-to-install
    out.unlink(missing_ok=True)
    for attempt in range(3):          # hdiutil is known to fail with "Resource busy" on CI runners
        try:
            run(["hdiutil", "create", "-volname", APP_NAME, "-srcfolder", root, "-ov", "-format", "UDZO", "-fs", "HFS+", out])
            return out
        except subprocess.CalledProcessError:
            if attempt == 2:
                raise
            time.sleep(5)
    return out


def make_zip(folder: Path, ver: str, arch: str) -> Path:
    base = DIST / f"Swarm-IDE-{ver}-Windows-{arch}"
    Path(f"{base}.zip").unlink(missing_ok=True)
    return Path(shutil.make_archive(str(base), "zip", root_dir=folder.parent, base_dir=folder.name))


def find_iscc() -> str | None:
    """Inno Setup 6's compiler: on PATH, or where its installer (or winget) puts it."""
    found = shutil.which("iscc")
    if found:
        return found
    for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles"),
                 os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs")):
        if base and (Path(base) / "Inno Setup 6" / "ISCC.exe").exists():
            return str(Path(base) / "Inno Setup 6" / "ISCC.exe")
    return None


def make_installer(folder: Path, ver: str, arch: str, icon: Path) -> Path | None:
    iscc = find_iscc()
    if not iscc:
        if os.environ.get("CI"):
            sys.exit("Inno Setup 6 is required to build the Windows installer in CI.")
        log("Inno Setup 6 not found, so no installer this time (https://jrsoftware.org/isdl.php); the .zip is built")
        return None
    name = f"Swarm-IDE-{ver}-Windows-{arch}-Setup"
    numeric = re.match(r"\d+(?:\.\d+){0,3}", ver).group(0)     # Windows file versions take no "-beta.1"
    run([iscc, "/Qp", f"/DAppVersion={ver}", f"/DNumericVersion={numeric}", f"/DSourceDir={folder}",
         f"/DOutputDir={DIST}", f"/DOutputName={name}", f"/DIconFile={icon}", HERE / "windows" / "swarm-ide.iss"])
    out = DIST / f"{name}.exe"
    if not out.exists():
        sys.exit(f"Inno Setup finished but {out} is missing.")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--node", help="Node.js version to bundle (default: newest LTS)")
    ap.add_argument("--skip-model", action="store_true", help="do not bundle the embedding model")
    ap.add_argument("--no-package", action="store_true", help="build the app only, no .dmg/.zip/installer")
    args = ap.parse_args()

    plat, arch = target()
    ver = version()
    t0 = time.time()
    log(f"Swarm IDE {ver} for {plat}-{arch}")
    BUILD.mkdir(parents=True, exist_ok=True)
    DIST.mkdir(parents=True, exist_ok=True)

    server = stage_server(plat, arch)
    node = stage_node(plat, arch, args.node)
    if not args.skip_model:
        stage_model(node, server)
    icon = make_icon(plat)
    app = pyinstaller(plat, arch, node, server, icon, ver)

    artifacts = []
    if not args.no_package:
        if plat == "darwin":
            artifacts.append(make_dmg(app, ver, arch))
        else:
            artifacts.append(make_zip(app, ver, arch))
            setup = make_installer(app, ver, arch, icon)
            if setup:
                artifacts.append(setup)
        sums = DIST / f"SHA256SUMS-{'macOS' if plat == 'darwin' else 'Windows'}-{arch}.txt"
        # LF on every platform: `shasum -c` / `sha256sum -c` read a CR as part of the file name.
        sums.write_text("".join(f"{sha256(a)}  {a.name}\n" for a in artifacts), newline="\n")
        artifacts.append(sums)
    log(f"done in {time.time() - t0:.0f}s")
    for a in artifacts:
        log(f"  {a}  ({a.stat().st_size / 1e6:.0f} MB)")


if __name__ == "__main__":
    main()
