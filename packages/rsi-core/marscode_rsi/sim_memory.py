"""Locked, corrupt-recoverable problem-grouped SIM attempt ledger (`sim_memory.json`)."""

from __future__ import annotations

from collections.abc import Iterator, Sequence
import heapq
import json
from pathlib import Path
from typing import Any

from .locks_and_io import acquire_flock, atomic_write_json, backup_corrupt_file, utc_now_iso

SIM_REQUIRED_KEYS: tuple[str, ...] = (
    "problem_id",
    "pre_predicted",
    "post_fixed",
    "missed",
    "accepted",
    "failure_tag",
)
DEFAULT_SIM_MEMORY_FILENAME = "sim_memory.json"
MAX_ATTEMPTS_PER_PROBLEM = 25
MAX_PROBLEM_GROUPS = 256
_MAX_REASONS = 8
_MAX_REASON_CHARS = 240


def _lock_path(path: Path) -> Path:
    return path.parent / f".{path.name}.lock"


def _empty_doc() -> dict[str, Any]:
    return {"schema_version": 1, "problems": {}}


def _load_unlocked(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return _empty_doc()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("problems"), dict):
            backup_corrupt_file(path)
            return _empty_doc()
        return data
    except (OSError, ValueError):
        backup_corrupt_file(path)
        return _empty_doc()


def load_sim_memory(path: Path) -> dict[str, Any]:
    """Load `sim_memory.json` under flock with corrupt-JSON backup recovery."""
    if not path.is_file():
        return _empty_doc()
    with acquire_flock(_lock_path(path)):
        return _load_unlocked(path)


def _group_recency(bucket: Any) -> tuple[str, str]:
    if not isinstance(bucket, list):
        return ("", "")
    best = ("", "")
    for row in bucket:
        if isinstance(row, dict):
            stamp = (str(row.get("timestamp_utc") or ""), str(row.get("cycle_id") or ""))
            if stamp > best:
                best = stamp
    return best


def record_sim_attempt(
    path: Path,
    *,
    cycle_id: str,
    problem_id: str,
    status: str,
    accepted: bool,
    pre_predicted: Any,
    post_fixed: bool,
    missed: bool,
    failure_tag: str,
    forced: bool = False,
    candidate_name: str | None = None,
    reasons: Sequence[str] = (),
    metrics: dict[str, Any] | None = None,
    timestamp_utc: str | None = None,
    max_per_problem: int = MAX_ATTEMPTS_PER_PROBLEM,
    max_problem_groups: int = MAX_PROBLEM_GROUPS,
) -> dict[str, Any]:
    """Append one bounded attempt entry under a bounded set of problem groups atomically."""
    pid = str(problem_id or "").strip()
    if not pid:
        raise ValueError("problem_id must be a non-empty string")
    if isinstance(max_per_problem, bool) or not isinstance(max_per_problem, int) or max_per_problem < 1:
        raise ValueError(f"max_per_problem must be int >= 1, got {max_per_problem!r}")
    if (
        isinstance(max_problem_groups, bool)
        or not isinstance(max_problem_groups, int)
        or max_problem_groups < 1
    ):
        raise ValueError(f"max_problem_groups must be int >= 1, got {max_problem_groups!r}")

    reason_list = [str(r)[:_MAX_REASON_CHARS] for r in reasons if str(r).strip()][:_MAX_REASONS]
    entry: dict[str, Any] = {
        "problem_id": pid,
        "cycle_id": str(cycle_id),
        "status": str(status),
        "pre_predicted": pre_predicted,
        "post_fixed": bool(post_fixed),
        "missed": bool(missed),
        "accepted": bool(accepted),
        "failure_tag": str(failure_tag or "unknown"),
        "forced": bool(forced),
        "candidate_name": str(candidate_name) if candidate_name else None,
        "reasons": reason_list,
        "metrics": dict(metrics or {}),
        "timestamp_utc": timestamp_utc or utc_now_iso(),
    }
    with acquire_flock(_lock_path(path)):
        doc = _load_unlocked(path)
        problems: dict[str, list[dict[str, Any]]] = doc["problems"]
        raw_bucket = problems.get(pid)
        bucket = list(raw_bucket) if isinstance(raw_bucket, list) else []
        bucket.append(entry)
        if len(bucket) > max_per_problem:
            bucket = bucket[-max_per_problem:]
        problems[pid] = bucket
        if len(problems) > max_problem_groups:
            keep_others = max_problem_groups - 1
            kept = (
                heapq.nlargest(
                    keep_others,
                    ((_group_recency(b), k) for k, b in problems.items() if k != pid),
                )
                if keep_others > 0
                else []
            )
            doc["problems"] = {pid: bucket, **{k: problems[k] for _, k in kept}}
        doc["schema_version"] = 1
        doc["updated_at_utc"] = entry["timestamp_utc"]
        atomic_write_json(path, doc)
    return entry


def query_top_k(
    path: Path,
    *,
    problem_id: str | None = None,
    failure_tag: str | None = None,
    k: int = 5,
) -> list[dict[str, Any]]:
    """Return top-K attempts in O(N log K) prioritizing misses, rejects, and newest timestamps."""
    if isinstance(k, bool) or not isinstance(k, int) or k < 1:
        raise ValueError(f"k must be int >= 1, got {k!r}")
    doc = load_sim_memory(path)
    problems = doc.get("problems") or {}
    if problem_id is not None:
        buckets = [problems.get(str(problem_id).strip()) or []]
    else:
        buckets = list(problems.values())
    matching = (
        row
        for bucket in buckets
        if isinstance(bucket, list)
        for row in bucket
        if isinstance(row, dict) and (failure_tag is None or row.get("failure_tag") == failure_tag)
    )
    return heapq.nlargest(
        k,
        matching,
        key=lambda r: (
            1 if r.get("missed") else 0,
            1 if not r.get("accepted") else 0,
            str(r.get("timestamp_utc") or ""),
            str(r.get("cycle_id") or ""),
        ),
    )


def summarize_sim_memory(path: Path) -> dict[str, Any]:
    """Return aggregate counts across all problem groups and failure tags."""
    doc = load_sim_memory(path)
    total = accepted = rejected = skipped = errored = forced = 0
    tags: dict[str, int] = {}
    for bucket in (doc.get("problems") or {}).values():
        if not isinstance(bucket, list):
            continue
        for row in bucket:
            if not isinstance(row, dict):
                continue
            total += 1
            if row.get("accepted"):
                accepted += 1
            st = str(row.get("status") or "")
            if st in ("rejected", "no_phase1a_candidate"):
                rejected += 1
            elif st.startswith("skipped_"):
                skipped += 1
            elif st in ("error", "failed"):
                errored += 1
            if row.get("forced"):
                forced += 1
            tag = str(row.get("failure_tag") or "unknown")
            tags[tag] = tags.get(tag, 0) + 1
    return {
        "problem_groups": len(doc.get("problems") or {}),
        "total_attempts": total,
        "accepted": accepted,
        "rejected": rejected,
        "skipped": skipped,
        "errored": errored,
        "forced": forced,
        "failure_tags": dict(sorted(tags.items())),
    }


def _iter_problem_rollups(problems: dict[str, Any]) -> Iterator[dict[str, Any]]:
    for pid, bucket in problems.items():
        if not isinstance(bucket, list):
            continue
        entries = [row for row in bucket if isinstance(row, dict)]
        if not entries:
            continue
        latest = max(
            entries,
            key=lambda r: (str(r.get("timestamp_utc") or ""), str(r.get("cycle_id") or "")),
        )
        yield {
            "problem_id": str(pid),
            "failure_tag": str(latest.get("failure_tag") or "unknown"),
            "total": len(entries),
            "missed": sum(1 for r in entries if r.get("missed")),
            "accepted": sum(1 for r in entries if r.get("accepted")),
            "last_status": str(latest.get("status") or ""),
            "last_cycle_id": str(latest.get("cycle_id") or ""),
            "last_seen_at": str(latest.get("timestamp_utc") or ""),
        }


def summarize_problem_counts(path: Path, *, k: int = 5) -> list[dict[str, Any]]:
    """Return top-K per-problem rollups ordered by `(missed, total, last_seen_at)` descending."""
    if isinstance(k, bool) or not isinstance(k, int) or k < 0:
        raise ValueError(f"k must be int >= 0, got {k!r}")
    if k == 0:
        return []
    doc = load_sim_memory(path)
    return heapq.nlargest(
        k,
        _iter_problem_rollups(doc.get("problems") or {}),
        key=lambda item: (int(item["missed"]), int(item["total"]), str(item["last_seen_at"])),
    )
