"""Locked append-only holdout ledger with candidate-exposure budgets and audited resets."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .locks_and_io import acquire_flock, atomic_write_json, backup_corrupt_file, utc_now_iso

HOLDOUT_LEDGER_SCHEMA = "marscode-holdout-ledger/v1"
DEFAULT_MAX_HOLDOUT_CEILING = 2
_MAX_HISTORY_ITEMS = 50


def _lock_path(path: Path) -> Path:
    return path.parent / f".{path.name}.lock"


def validate_max_holdout_candidates(value: Any, *, max_ceiling: int = 2) -> int:
    """Validate holdout candidate limit as a strict non-bool int in `[1, max_ceiling]`."""
    if isinstance(max_ceiling, bool) or not isinstance(max_ceiling, int) or max_ceiling < 1:
        raise ValueError(f"max_ceiling must be int >= 1, got {max_ceiling!r}")
    if isinstance(value, bool) or not isinstance(value, int) or not (1 <= value <= max_ceiling):
        raise ValueError(
            f"max_holdout_candidates must be an int in [1, {max_ceiling}], got {value!r}"
        )
    return value


def _empty_ledger(*, max_holdout_candidates: int, schema: str) -> dict[str, Any]:
    return {
        "schema": schema,
        "holdout_generation": 1,
        "test_session_ids": [],
        "test_query_hashes": [],
        "test_turn_hashes": [],
        "holdout_candidates_tested_since_promotion": 0,
        "max_holdout_candidates": max_holdout_candidates,
        "tested_cycle_ids": [],
        "reset_history": [],
        "updated_at": "",
    }


def _normalize_ledger(
    raw: Any,
    *,
    max_holdout_candidates: int,
    schema: str,
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return _empty_ledger(max_holdout_candidates=max_holdout_candidates, schema=schema)
    legacy_hashes = sorted({str(x) for x in raw.get("test_text_hashes", []) if str(x).strip()})
    query_hashes = sorted({str(x) for x in raw.get("test_query_hashes", []) if str(x).strip()})
    turn_hashes = sorted({str(x) for x in raw.get("test_turn_hashes", []) if str(x).strip()})
    gen_raw = raw.get("holdout_generation", 1)
    gen = max(1, int(gen_raw)) if isinstance(gen_raw, int) and not isinstance(gen_raw, bool) else 1
    tested_raw = raw.get("holdout_candidates_tested_since_promotion", 0)
    tested = (
        max(0, int(tested_raw))
        if isinstance(tested_raw, int) and not isinstance(tested_raw, bool)
        else 0
    )
    stored_raw = raw.get("max_holdout_candidates")
    if isinstance(stored_raw, int) and not isinstance(stored_raw, bool) and stored_raw >= 1:
        effective_limit = min(stored_raw, max_holdout_candidates)
    else:
        effective_limit = max_holdout_candidates
    out: dict[str, Any] = {
        "schema": schema,
        "holdout_generation": gen,
        "test_session_ids": sorted(
            {str(x) for x in raw.get("test_session_ids", []) if str(x).strip()}
        ),
        "test_query_hashes": query_hashes,
        "test_turn_hashes": turn_hashes,
        "holdout_candidates_tested_since_promotion": tested,
        "max_holdout_candidates": effective_limit,
        "tested_cycle_ids": [str(x) for x in raw.get("tested_cycle_ids", []) if str(x).strip()],
        "reset_history": [x for x in raw.get("reset_history", []) if isinstance(x, dict)],
        "updated_at": str(raw.get("updated_at", "")),
    }
    if legacy_hashes:
        out["test_text_hashes"] = legacy_hashes
    last_promoted = raw.get("last_promoted_target")
    if isinstance(last_promoted, str) and last_promoted.strip():
        out["last_promoted_target"] = last_promoted.strip()
    return out


def _load_unlocked(
    path: Path,
    *,
    max_holdout_candidates: int,
    schema: str,
) -> dict[str, Any]:
    if not path.is_file():
        return _empty_ledger(max_holdout_candidates=max_holdout_candidates, schema=schema)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        backup_corrupt_file(path)
        return _empty_ledger(max_holdout_candidates=max_holdout_candidates, schema=schema)
    if not isinstance(raw, dict):
        backup_corrupt_file(path)
        return _empty_ledger(max_holdout_candidates=max_holdout_candidates, schema=schema)
    return _normalize_ledger(raw, max_holdout_candidates=max_holdout_candidates, schema=schema)


def load_holdout_ledger(
    path: Path,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Load the holdout ledger under flock, backing up corrupt JSON instead of crashing."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    if not path.is_file():
        return _empty_ledger(max_holdout_candidates=limit, schema=schema)
    with acquire_flock(_lock_path(path)):
        return _load_unlocked(path, max_holdout_candidates=limit, schema=schema)


def update_holdout_ledger(
    path: Path,
    session_ids: set[str],
    query_hashes: set[str],
    turn_hashes: set[str] | None = None,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Append holdout session IDs, query hashes, and optional turn hashes atomically."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=schema)
        ledger["test_session_ids"] = sorted(
            set(ledger["test_session_ids"]) | {s for s in session_ids if s}
        )
        ledger["test_query_hashes"] = sorted(
            set(ledger["test_query_hashes"]) | {h for h in query_hashes if h}
        )
        if turn_hashes is not None:
            ledger["test_turn_hashes"] = sorted(
                set(ledger["test_turn_hashes"]) | {h for h in turn_hashes if h}
            )
        ledger["max_holdout_candidates"] = min(int(ledger["max_holdout_candidates"]), limit)
        ledger["updated_at"] = utc_now_iso()
        atomic_write_json(path, ledger)
        return ledger


def can_test_holdout_candidate(
    path: Path,
    max_holdout_candidates: int = 2,
    *,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
) -> tuple[bool, dict[str, Any]]:
    """Return `(allowed, ledger)` without mutating the holdout ledger."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    ledger = load_holdout_ledger(path, max_holdout_candidates=limit, max_ceiling=max_ceiling)
    eff_limit = int(ledger["max_holdout_candidates"])
    tested = int(ledger["holdout_candidates_tested_since_promotion"])
    return tested < eff_limit, ledger


def record_holdout_candidate_test(
    path: Path,
    cycle_id: str,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
) -> dict[str, Any]:
    """Record one holdout evaluation attempt or raise `RuntimeError` if budget is exhausted."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=HOLDOUT_LEDGER_SCHEMA)
        eff_limit = int(ledger["max_holdout_candidates"])
        tested = int(ledger["holdout_candidates_tested_since_promotion"])
        if tested >= eff_limit:
            raise RuntimeError(
                f"holdout candidate budget exhausted ({tested}/{eff_limit}); promote or reset first"
            )
        ledger["holdout_candidates_tested_since_promotion"] = tested + 1
        ledger["tested_cycle_ids"] = [*ledger["tested_cycle_ids"], cycle_id][-_MAX_HISTORY_ITEMS:]
        ledger["updated_at"] = utc_now_iso()
        atomic_write_json(path, ledger)
        return ledger


def reset_holdout_candidates_on_promotion(
    path: Path,
    promoted_target: str,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
) -> dict[str, Any]:
    """Reset candidate exposure count after a verified promotion."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=HOLDOUT_LEDGER_SCHEMA)
        ledger["holdout_candidates_tested_since_promotion"] = 0
        ledger["tested_cycle_ids"] = []
        ledger["last_promoted_target"] = promoted_target
        ledger["updated_at"] = utc_now_iso()
        atomic_write_json(path, ledger)
        return ledger


def reset_holdout_budget(
    path: Path,
    reason: str,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
    action: str = "manual_reset",
    increment_generation: bool = False,
) -> dict[str, Any]:
    """Reset holdout exposure count with a mandatory non-empty audit reason."""
    clean_reason = reason.strip()
    if not clean_reason:
        raise ValueError("holdout budget reset reason must be non-empty")
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=HOLDOUT_LEDGER_SCHEMA)
        entry = {
            "action": str(action).strip() or "manual_reset",
            "reason": clean_reason[:240],
            "previous_tested": int(ledger["holdout_candidates_tested_since_promotion"]),
            "previous_cycle_ids": list(ledger["tested_cycle_ids"]),
            "holdout_generation": int(ledger["holdout_generation"]),
            "at": utc_now_iso(),
        }
        if increment_generation:
            ledger["holdout_generation"] = int(ledger["holdout_generation"]) + 1
        ledger["holdout_candidates_tested_since_promotion"] = 0
        ledger["tested_cycle_ids"] = []
        ledger["reset_history"] = [*ledger["reset_history"], entry][-_MAX_HISTORY_ITEMS:]
        ledger["updated_at"] = entry["at"]
        atomic_write_json(path, ledger)
        return ledger
