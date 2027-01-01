"""Exit 1 for policy violations; exit 2 for incomplete scans."""

import argparse
import gzip
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

EXCEPTIONS = {
    "crates/canicode-web/static/bootstrap.js",
    "native/kde-snap-shot/src/activate.js",
    "native/kde-snap-shot/src/feedbackGeometry.js",
}
EXCLUDED = {".git", ".work", ".repos", ".agents"}
MANIFESTS = {
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb", ".npmrc", ".yarnrc.yml",
}
SCRIPT = re.compile(r"\.[cm]?[jt]sx?(?:\.map)?(?:\.gz|\.br)?$", re.IGNORECASE)
GLUE = re.compile(r"assets/(?:app|bootstrap|inline[0-9]+|set_attribute)\.([0-9a-f]{20})\.js(\.gz|\.br)?")
TOOLS = r"node(?:js)?|npm|npx|pnpm|yarn|corepack|bun|vite|electron|tauri"
PACKAGE = re.compile(rf"^(?:{TOOLS}|libnode|(?:lib)?webkit(?:2)?gtk)(?:$|[-_.0-9])", re.IGNORECASE)
EXECUTABLE = re.compile(
    rf"^(?:(?:{TOOLS})(?:\.exe)?|lib(?:node|webkit2?gtk)[-0-9.]*\.(?:so|dylib|dll)(?:\.[0-9]+)*)$",
    re.IGNORECASE,
)
SHEBANG = re.compile(rb"^#![^\n]*[ /](?:" + TOOLS.encode() + rb")(?:\s|$)")
COMMAND = re.compile(
    rf"(?:^|[;&|]|\brun:|\bexec|\benv|\bsudo)\s*['\"]?(?:\S+/)?(?:{TOOLS})(?:\s|$)"
    r"|(?:actions/setup-node|pnpm/action-setup)@|using:\s*['\"]?node\d+"
    r"|(?:^|[\s.=(])(?:harbor\.lib\.javascript|mkTauriPackage|buildNpmPackage)\b"
    r"|\b(?:nativeBuildInputs|buildInputs|packages)\s*=\s*\[[^]]*\b(?:nodejs|pnpm|electron|webkitgtk|webkit2gtk)\b"
    r"|(?:^|\s)(?:tauri|webkit2gtk)(?:-[\w-]+)?\s*=|^name = \"(?:tauri|webkit2gtk)\""
)
SPAWN = re.compile(
    rf"(?:Command::new\(|program\(|executable\(|subprocess\.\w+\(\[)\s*['\"](?:{TOOLS})['\"]"
    r"|(?:join\(|include_(?:bytes|str)!\()\s*\"(?:[^\"]*/)?node_modules/"
    r"|include_(?:bytes|str)!\(\s*\"[^\"]+\.[cm]?[jt]sx?\""
)
ARCHIVES = (".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tbz2", ".txz")
ZIPS = (".zip", ".apk", ".aab", ".jar")
INSTALLERS = (".deb", ".rpm", ".appimage", ".dmg")
DRV_REF = re.compile(rb'"(/nix/store/[a-z0-9]{32}-[^"/]+\.drv)"')


def fail(error):
    raise error


def files(root, *, source=False):
    if not root.is_dir():
        raise ValueError(f"not a directory: {root}")
    if source and (root / ".git").exists():
        def listed(*options):
            output = subprocess.check_output(["git", "ls-files", "-z", *options], cwd=root)
            return (Path(os.fsdecode(name)) for name in output.split(b"\0") if name)

        deleted = set(listed("--deleted"))
        for path in listed("--cached", "--others", "--exclude-standard"):
            if path.parts[0] not in EXCLUDED and path not in deleted:
                yield root / path
        return
    for folder, dirs, names in os.walk(root, onerror=fail):
        if source and Path(folder) == root:
            dirs[:] = [name for name in dirs if name not in EXCLUDED]
        for name in dirs:
            path = Path(folder, name)
            if name == "node_modules" or path.is_symlink():
                yield path
        for name in names:
            yield Path(folder, name)


def forbidden(path):
    return ("node_modules" in path.parts or path.name.lower() in MANIFESTS
            or SCRIPT.search(path.name) or EXECUTABLE.match(path.name))


def source(root, *scope):
    missing = EXCEPTIONS.copy()
    prefixes = tuple(f"{prefix}/" for prefix in scope)
    scoped_files = EXCEPTIONS | {str(prefix) for prefix in scope}
    for path in files(root, source=True):
        relative = path.relative_to(root).as_posix()
        if scope and relative not in scoped_files and not relative.startswith(prefixes):
            continue
        if relative in EXCEPTIONS and path.is_file() and not path.is_symlink():
            missing.discard(relative)
        elif forbidden(path):
            yield relative
            continue
        if path.is_symlink():
            if forbidden(path.readlink()):
                yield relative
            continue
        if not path.is_file():
            raise ValueError(f"unreadable source: {relative}")
        if (path.name.endswith((".sh", ".py", ".nix", ".yml", ".yaml", ".yml.in", ".yaml.in",
                               ".toml", ".rs", ".kts", ".ps1", ".bash", ".zsh"))
                or path.name in {"Cargo.lock", "Makefile", "Dockerfile"}):
            with path.open(encoding="utf-8") as contents:
                for number, line in enumerate(contents, 1):
                    if line.lstrip().startswith(("#", "//")):
                        continue
                    if SPAWN.search(line) or (path.suffix != ".rs" and COMMAND.search(line)):
                        yield f"{relative}:{number}"
        if os.access(path, os.X_OK) and has_shebang(path):
            yield relative
    for name in sorted(missing):
        yield f"missing maintained JS: {name}"


def has_shebang(path):
    with path.open("rb") as stream:
        return SHEBANG.match(stream.read(256))


def runtime(manifest):
    roots = manifest.read_text().splitlines()
    if not roots:
        raise ValueError("empty runtime closure")
    for entry in roots:
        root = Path(entry)
        if not root.is_absolute() or not root.exists():
            raise ValueError(f"missing runtime root: {entry}")
        if PACKAGE.match(root.name.partition("-")[2]):
            yield root
            continue
        for path in files(root) if root.is_dir() else [root]:
            if (path.name == "node_modules" or EXECUTABLE.match(path.name)
                    or (not path.is_symlink() and os.access(path, os.X_OK) and has_shebang(path))):
                yield path


def build(roots):
    # Follow the quoted store references in Nix's ATerm files, never query a daemon
    # inside a build or realise an otherwise unused build-time dependency.
    pending = set(roots)
    seen = set()
    while pending:
        path = pending.pop()
        seen.add(path)
        data = path.read_bytes()
        if path.suffix != ".drv" or not data.startswith(b"Derive([(") or not data.endswith(b"])"):
            raise ValueError(f"invalid derivation: {path}")
        if PACKAGE.match(path.name.partition("-")[2]):
            yield path
        for match in DRV_REF.finditer(data):
            dependency = Path(os.fsdecode(match[1]))
            if dependency not in seen:
                pending.add(dependency)


def archive(path):
    count = 0
    zipped = path.name.lower().endswith(ZIPS)
    with zipfile.ZipFile(path) if zipped else tarfile.open(path) as container:
        for item in container.infolist() if zipped else container:
            name = Path(item.filename if zipped else item.name)
            if forbidden(name) or (not zipped and item.linkname and forbidden(Path(item.linkname))):
                yield f"{path}:{name}"
            if item.is_dir() if zipped else not item.isfile():
                continue
            count += 1
            if name.name.lower().endswith(ARCHIVES + ZIPS + INSTALLERS):
                raise ValueError(f"unscanned nested archive: {path}:{name}")
            with container.open(item) if zipped else container.extractfile(item) as stream:
                if SHEBANG.match(stream.read(256)):
                    yield f"{path}:{name}"
    if not count:
        raise ValueError(f"empty archive: {path}")


def installer(path):
    # Inspect the payload without running the installer, AppImage runtime or maintainer scripts.
    path = path.resolve(strict=True)
    suffix = path.suffix.lower()
    with tempfile.TemporaryDirectory() as tmp:
        dest = Path(tmp)
        if suffix == ".dmg":
            subprocess.run(["hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", dest, path], check=True)
            try:
                if not (dest / "Canicode.app/Contents/MacOS/canicode-desktop").is_file():
                    raise ValueError(f"missing desktop executable: {path}")
                yield from artifact(dest)
            finally:
                subprocess.run(["hdiutil", "detach", dest], check=True)
            return
        if suffix == ".appimage":
            extractor = shutil.which("7zz") or "7z"
            subprocess.run([extractor, "x", "-y", f"-o{dest}", path], check=True, stdout=subprocess.DEVNULL)
            if not (dest / "usr/bin/canicode-desktop").is_file():
                raise ValueError(f"missing desktop executable: {path}")
            yield from artifact(dest)
            return
        payload = dest / "payload.tar"
        if suffix == ".deb":
            for flag in ["--ctrl-tarfile", "--fsys-tarfile"]:
                with payload.open("wb") as stream:
                    subprocess.run(["dpkg-deb", flag, path], stdout=stream, check=True)
                yield from archive(payload)
        else:
            subprocess.run(["bsdtar", "-cf", payload, f"@{path}"], check=True)
            yield from archive(payload)


def artifact(root):
    count = 0
    for path in files(root) if root.is_dir() else [root]:
        if not path.exists():
            raise ValueError(f"missing artifact: {path}")
        count += 1
        name = path.name.lower()
        if name.endswith(INSTALLERS):
            for finding in installer(path):
                yield f"{path}:{finding}"
        elif name.endswith(ARCHIVES + ZIPS):
            yield from archive(path)
        elif forbidden(path):
            glue = GLUE.fullmatch(path.relative_to(root).as_posix())
            if not glue or "-canicode-web-" not in root.name or path.is_symlink():
                yield path
                continue
            if glue[2] == ".br":
                data = subprocess.check_output(["brotli", "-d", "-c", path])
            elif glue[2] == ".gz":
                with gzip.open(path) as stream:
                    data = stream.read()
            else:
                data = path.read_bytes()
            if hashlib.sha256(data).hexdigest()[:20] != glue[1]:
                yield path
        elif (path.is_symlink() and forbidden(path.readlink())) or (path.is_file() and has_shebang(path)):
            yield path
    if not count:
        raise ValueError(f"empty artifact: {root}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["source", "runtime", "build", "artifact"])
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()
    failed = False
    if args.mode == "source":
        root, *scope = args.paths
        for prefix in scope:
            if not (root / prefix).exists():
                raise ValueError(f"missing source path: {prefix}")
        results = source(root, *scope)
    elif args.mode == "build":
        results = build(args.paths)
    else:
        scan = {"runtime": runtime, "artifact": artifact}[args.mode]
        results = (entry for path in args.paths for entry in scan(path))
    for entry in results:
        print(entry)
        failed = True
    return int(failed)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError, tarfile.TarError, zipfile.BadZipFile) as error:
        print(error, file=sys.stderr)
        sys.exit(2)
