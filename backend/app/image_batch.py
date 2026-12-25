"""Reuse byte-identical inputs only inside one validated job with one set of options."""

from __future__ import annotations

import hashlib
import shutil
from collections import Counter
from pathlib import Path


def first_copies(files: list[dict]) -> list[int | None]:
    """Only read files that have a potential match. Return zero-based source indices."""
    if len(files) < 2:
        return [None] * len(files)
    paths = [Path(item["path"]) for item in files]
    sizes = [p.stat().st_size for p in paths]
    counts = Counter(sizes)
    seen: dict[bytes, int] = {}
    copies: list[int | None] = []
    for index, path in enumerate(paths):
        source = None
        if counts[sizes[index]] > 1:
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").digest()
            source = seen.get(digest)
            if source is None:
                seen[digest] = index
        copies.append(source)
    return copies


def reuse_output(source: Path, destination: Path) -> None:
    # Each input still gets its own entry, in order, even with repeated names.
    try:
        destination.hardlink_to(source)
    except OSError:
        shutil.copyfile(source, destination)
