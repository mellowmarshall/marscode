"""Atomic file I/O, directory fsync, flock serialization, and corrupt-file backup recovery."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
from typing import Any


def utc_now_iso() -> str:
    """Return current UTC timestamp formatted as `YYYY-MM-DDTHH:MM:SSZ`."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fsync_dir(directory: Path) -> None:
    """Flush directory entry metadata to disk."""
    fd = os.open(str(directory), os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write_text(
    path: Path,
    text: str,
    mode: int = 0o644,
    *,
    fsync: bool = True,
) -> str:
    """Write UTF-8 text atomically via sibling temp file and return SHA-256 hex digest."""
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = text.encode("utf-8")
    tmp = path.parent / f".{path.name}.tmp.{os.getpid()}"
    try:
        with tmp.open("wb") as fh:
            fh.write(raw)
            fh.flush()
            if fsync:
                os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        return hashlib.sha256(raw).hexdigest()
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def atomic_write_json(
    path: Path,
    payload: Any,
    mode: int = 0o644,
    *,
    sort_keys: bool = False,
    fsync: bool = True,
) -> str:
    """Serialize JSON with trailing newline and write atomically; return SHA-256 hex digest."""
    text = json.dumps(payload, indent=2, sort_keys=sort_keys) + "\n"
    return atomic_write_text(path, text, mode=mode, fsync=fsync)


def atomic_copy_file(src: Path, dst: Path, mode: int) -> str:
    """Stream-copy `src` atomically to `dst` with fsync and chmod; return SHA-256 hex digest."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.parent / f".{dst.name}.tmp.{os.getpid()}"
    digest = hashlib.sha256()
    try:
        with src.open("rb") as fin, tmp.open("wb") as fout:
            for chunk in iter(lambda: fin.read(1 << 16), b""):
                digest.update(chunk)
                fout.write(chunk)
            fout.flush()
            os.fsync(fout.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, dst)
        return digest.hexdigest()
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def atomic_symlink(target: str, link_path: Path) -> None:
    """Atomically create or replace a symlink via sibling temporary symlink."""
    link_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = link_path.parent / f".{link_path.name}.lnk.{os.getpid()}"
    tmp.unlink(missing_ok=True)
    try:
        os.symlink(target, tmp)
        os.replace(tmp, link_path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


@contextmanager
def acquire_flock(lock_path: Path, *, blocking: bool = True) -> Iterator[None]:
    """Acquire an exclusive advisory `fcntl.flock` on `lock_path`."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    flags = fcntl.LOCK_EX if blocking else (fcntl.LOCK_EX | fcntl.LOCK_NB)
    with lock_path.open("a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), flags)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def backup_corrupt_file(path: Path) -> Path | None:
    """Atomically move a corrupt file aside to a timestamped `.bak` path, or return None."""
    if not path.is_file():
        return None
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = path.with_name(f"{path.name}.corrupt.{stamp}.{os.getpid()}.bak")
    try:
        os.replace(path, backup)
        return backup
    except OSError:
        return None
