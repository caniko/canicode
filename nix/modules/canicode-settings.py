"""Reconcile writable Canicode preferences without replacing the application's state directory."""

import fcntl
import json
import os
import re
import stat
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path


def merge(current, declared):
    if not isinstance(current, dict) or not isinstance(declared, dict):
        return declared
    result = current.copy()
    for key, value in declared.items():
        # A provider's options must not leak into a different model selection.
        result[key] = value if key.endswith("ModelSelection") else merge(current.get(key), value)
    return result


def check_owned(path, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise SystemExit(f"Canicode: refusing unsafe path: {path}")
    return info


def load(path, expected):
    text = path.read_text(encoding="utf-8-sig")
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        # Match Canicode's fromLenientJson: preserve quoted URLs and reject leading commas.
        string = r'("(?:[^"\\]|\\.)*")'
        text = re.sub(string + r"|//[^\r\n]*|/\*[\s\S]*?\*/", lambda m: m[1] or " ", text)
        text = re.sub(string + r"|([\[{]\s*,)|,(\s*[}\]])", lambda m: m[1] or m[2] or m[3], text)
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            raise SystemExit(f"Canicode: invalid JSON: {path}") from None
    if not isinstance(value, expected):
        raise SystemExit(f"Canicode: invalid settings document: {path}")
    return value


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        temp = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def fleet_default(state, current, declared, selection, seed):
    """Return a pending ownership update, never a copy of the user's preferences."""
    marker = state / seed["marker"]
    legacy = seed["legacy"]
    managed = False
    if os.path.lexists(marker):
        check_owned(marker)
        previous = load(marker, (dict, type(None)))
        if previous is None:
            return None
        if (
            previous.keys() != {"instanceId", "model", "options"}
            or not isinstance(previous["instanceId"], str)
            or not isinstance(previous["model"], str)
            or not isinstance(previous["options"], list)
        ):
            raise SystemExit(f"Canicode: invalid managed model selection: {marker}")
        managed = current is not None and current.get("defaultModelSelection") == previous
    elif legacy and os.path.lexists(state / legacy["marker"]):
        check_owned(state / legacy["marker"])
        managed = current is not None and current.get("defaultModelSelection") == legacy["selection"]
    elif current is None:
        for key, value in seed["initialSettings"].items():
            declared.setdefault(key, value)
        managed = True

    # Missing after adoption is a reset. Record opt-out even if a future role
    # happens to match the user's choice again.
    if not managed or "defaultModelSelection" in declared:
        return marker, b"null\n"
    declared["defaultModelSelection"] = selection
    if current is not None and current.get("defaultModelSelection") == selection and marker.exists():
        return None
    return marker, (json.dumps(selection) + "\n").encode()


def check_catalog(directory, spec, pending):
    """Reserve room for retained files before publishing any part of the new catalog."""
    # Match readPublishedThemes: even malformed files consume an examination slot.
    max_file_bytes = 6 * 100_000 + 16 * 1024
    declared = spec["themes"]
    count = len(declared)
    total = 0
    for name in declared:
        path = directory / f"{name}.json"
        size = len(pending[path]) if path in pending else path.stat().st_size
        if size > max_file_bytes:
            raise SystemExit(f"Canicode: reduce {path} to at most {max_file_bytes} bytes")
        total += size
    with os.scandir(directory) as entries:
        for entry in entries:
            match = re.fullmatch(r"([a-z0-9][a-z0-9-]{0,47})\.json", entry.name)
            if not match or match[1] in declared or match[1] in spec["reservedThemes"]:
                continue
            count += 1
            if count > 32:
                break
            # Bound the total conservatively without decoding unrelated user files.
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISREG(info.st_mode) and info.st_size <= max_file_bytes:
                total += info.st_size
    if count > 32 or total > 2 * 1024 * 1024:
        raise SystemExit(f"Canicode: reduce {directory} to at most 32 theme files and 2 MiB before publishing")


def reconcile(base, spec):
    private = spec["settingsFile"]
    if private:
        source = Path(private).resolve(strict=True)
        info = source.stat()
        if source.is_relative_to("/nix/store") or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o027:
            raise SystemExit("Canicode: settingsFile must be private and outside the Nix store")
        spec["settings"] = merge(spec["settings"], load(source, dict))
        # The mobile compatibility flag belongs to the server, not settingsFile.
        spec["settings"].pop("githubStarPromptDismissed", None)

    state = base / "userdata"
    themes = state / "themes"
    settings = state / "settings.json"
    default = spec["settings"].get("defaultTheme")
    # Publish palettes before the settings which reference them.
    documents = {
        **{themes / f"{name}.json": theme for name, theme in spec["themes"].items()},
        state / "client-settings.json": spec["clientSettings"],
        base / "desktop-client-settings.json": spec["localSettings"],
        state / "keybindings.json": spec["keybindings"],
        settings: spec["settings"],
    }
    state.mkdir(mode=0o700, exist_ok=True)
    check_owned(state, directory=True)
    if spec["themes"]:
        themes.mkdir(mode=0o700, exist_ok=True)
        check_owned(themes, directory=True)

    # Validate every destination before publishing anything. Never adopt a symlink, even a broken one.
    pending = {}
    ownership = None
    palette_changed = False
    for path, patch in documents.items():
        selection = spec["fleetDefaultModelSelection"] if path == settings else None
        if patch is None or (patch == {} and selection is None):
            continue
        try:
            info = check_owned(path)
        except FileNotFoundError:
            current = None
        else:
            current = load(path, type(patch))
        if selection is not None:
            ownership = fleet_default(state, current, patch, selection, spec["modelSeed"])
            if not patch:
                continue
        if path.parent == themes:
            # The server counts UTF-16 code units, not UTF-8 bytes.
            if len(patch["name"].strip().encode("utf-16-le")) > 96:
                raise SystemExit(f"Canicode: theme name exceeds 48 characters: {path}")
            if path.stem == default:
                palette_changed = current != patch
        if path == settings:
            previous = current or {}
            # An empty ID with a timestamp selects stock; without one clients ignore it.
            stamp_theme = isinstance(default, str) and "defaultThemeSetAt" not in patch and (
                palette_changed or previous.get("defaultTheme") != default or not previous.get("defaultThemeSetAt")
            )
            # Clients adopt mode first. A newer single-appearance theme overrides
            # it, so give jointly declared defaults the same generation.
            mode = patch.get("defaultAppearance")
            stamp_mode = mode and "defaultAppearanceSetAt" not in patch and (
                stamp_theme or previous.get("defaultAppearance") != mode or not previous.get("defaultAppearanceSetAt")
            )
            if stamp_theme or stamp_mode:
                now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                if stamp_theme:
                    patch["defaultThemeSetAt"] = now
                if stamp_mode:
                    patch["defaultAppearanceSetAt"] = now
        value = patch if path.parent == themes else merge(current, patch)
        # Both settingsFile and existing user files bypass the Nix option filter.
        if path.parent != themes and isinstance(value, dict):
            for key in spec["retiredSettings"]:
                if path == settings and key == "githubStarPromptDismissed":
                    continue
                value.pop(key, None)
        if current is None or info.st_mode & 0o077 or json.dumps(current) != json.dumps(value):
            pending[path] = (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
    if spec["themes"]:
        check_catalog(themes, spec, pending)
    for path, data in pending.items():
        write(path, data)
    # If interrupted, a stale marker may relinquish ownership but never
    # authorizes overwriting a different selection on the next run.
    if ownership:
        write(*ownership)


def main(manifest, base):
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    check_owned(base, directory=True)
    marker = base / ".product-identity"
    if not os.path.lexists(marker):
        # Also recognize the pre-identity layout containing only settings.
        state = base / "userdata"
        entries = set(base.iterdir())
        if entries == {state}:
            check_owned(state, directory=True)
            entries = set(state.iterdir()) - {state / "settings.json"}
        if not entries:
            with marker.open("x") as identity:
                identity.write("canicode\n")
    check_owned(marker)
    with marker.open() as identity:
        fcntl.flock(identity, fcntl.LOCK_EX)
        if identity.read().strip() != "canicode":
            raise SystemExit("Canicode: home belongs to another application")
        reconcile(base, load(manifest, dict))


if __name__ == "__main__":
    os.umask(0o077)
    main(Path(sys.argv[1]), Path(sys.argv[2] if len(sys.argv) > 2 else os.environ["CANICODE_HOME"]))
