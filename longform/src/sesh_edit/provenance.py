"""Which code and which intro made an edit (#62, #64).

After a render sesh-edit records render_stamp() in the decisions: the repo commit, whether
sesh-edit's code had unsaved changes, and the intro's fingerprint. An interview's recipe
(sessions/<id>/edit.json, scripts/recipe/) keeps it, so a later render can say whether it
runs the same code (`bun run recipe render <id> --exact` insists on it)."""
from __future__ import annotations

import hashlib
import subprocess
from pathlib import Path

# longform/src/sesh_edit/provenance.py -> the repo root
REPO = Path(__file__).resolve().parents[3]
# what can't change a render (scripts/recipe/pin.ts CODE_EXCLUDES, edit scope)
_EXCLUDES = ["*.md", "**/*.test.ts", "**/*.test.tsx", "longform/tests/**", ".github/**"]


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(4 << 20), b""):
            h.update(b)
    return h.hexdigest()


def intro_digest(file: Path) -> str:
    """The intro's fingerprint: its video and sidecars (.json, .flac, .wav) by name and sha256.
    Same as introDigest() in scripts/recipe/pin.ts."""
    names = sorted({file.name, *(file.stem + e for e in (".json", ".flac", ".wav"))})
    lines = [f"{n}:{_sha256(file.parent / n)}" for n in names if (file.parent / n).exists()]
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def code_version(cwd: Path = REPO) -> dict | None:
    """{"commit", "dirty"} for sesh-edit's code (longform/), or None outside a git checkout."""
    try:
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=cwd, capture_output=True, text=True, timeout=30)
        if head.returncode != 0:
            return None
        diff = subprocess.run(["git", "diff", "--name-only", "HEAD", "--", "longform",
                               *(f":(exclude){p}" for p in _EXCLUDES)], cwd=cwd, capture_output=True, text=True, timeout=30)
        return {"commit": head.stdout.strip(), "dirty": diff.returncode != 0 or bool(diff.stdout.strip())}
    except Exception:  # noqa: BLE001 - only a note in the decisions
        return None


def render_stamp(intro_file: Path | None) -> dict:
    """What decisions["render"] records: the code version and the intro's fingerprint."""
    out: dict = {"code": code_version()}
    try:
        out["intro_digest"] = intro_digest(intro_file) if intro_file else None
    except OSError:
        out["intro_digest"] = None
    return out

