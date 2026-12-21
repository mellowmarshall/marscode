"""Content-only SHA-256 hashing and deterministic directory/path fingerprinting."""

from __future__ import annotations

from collections.abc import Sequence
import hashlib
from pathlib import Path

_CHUNK_BYTES = 1 << 16


def sha256_bytes(data: bytes) -> str:
    """Return lowercase SHA-256 hex digest of `data`."""
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path, *, cache: dict[Path, str] | None = None) -> str:
    """Compute streaming SHA-256 hex digest for `path`, reusing `cache` when provided."""
    key = path.resolve() if cache is not None else path
    if cache is not None and key in cache:
        return cache[key]
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(_CHUNK_BYTES), b""):
            digest.update(chunk)
    hex_val = digest.hexdigest()
    if cache is not None:
        cache[key] = hex_val
    return hex_val


def dir_content_fingerprint(dir_path: Path, *, max_digest_chars: int = 16) -> str:
    """Hash sorted regular file paths and contents under `dir_path` (no mtime or size)."""
    if isinstance(max_digest_chars, bool) or max_digest_chars < 1 or max_digest_chars > 64:
        raise ValueError(f"max_digest_chars must be in [1, 64], got {max_digest_chars!r}")
    hasher = hashlib.sha256()
    entries: list[str] = []
    for item in sorted(dir_path.rglob("*")):
        if item.is_symlink() or not item.is_file():
            continue
        try:
            file_sha = sha256_file(item)
        except OSError:
            continue
        entries.append(f"{item.relative_to(dir_path).as_posix()}:{file_sha}")
    hasher.update("\n".join(entries).encode("utf-8"))
    return hasher.hexdigest()[:max_digest_chars]


def rel_paths_digest(root: Path, rel_paths: Sequence[str]) -> str:
    """Compute a deterministic SHA-256 over sorted relative paths and file SHA-256 digests."""
    hasher = hashlib.sha256()
    for rel in sorted(rel_paths):
        hasher.update(f"{rel}\0{sha256_file(root / rel)}\n".encode("utf-8"))
    return hasher.hexdigest()
