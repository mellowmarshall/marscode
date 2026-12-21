"""Locked append-only holdout ledger with candidate-exposure budgets and audited resets."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .locks_and_io import acquire_flock, atomic_write_json, utc_now_iso

HOLDOUT_LEDGER_SCHEMA = "marscode-holdout-ledger/v1"
DEFAULT_MAX_HOLDOUT_CEILING = 2
_MAX_HISTORY_ITEMS = 50


class HoldoutLedgerError(RuntimeError):
    """Raised when an existing holdout ledger cannot be read or fails schema integrity checks."""


def _lock_path(path: Path) -> Path:
    return path.parent / f".{path.name}.lock"


def validate_max_holdout_candidates(
    value: Any, *, max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING
) -> int:
    """Validate holdout candidate limit as a strict non-bool int in `[1, max_ceiling]` (<= 2)."""
    if (
        isinstance(max_ceiling, bool)
        or not isinstance(max_ceiling, int)
        or not (1 <= max_ceiling <= DEFAULT_MAX_HOLDOUT_CEILING)
    ):
        raise ValueError(
            f"max_ceiling must be int in [1, {DEFAULT_MAX_HOLDOUT_CEILING}], got {max_ceiling!r}"
        )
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


def _require_ledger_int(raw: dict[str, Any], key: str, *, min_value: int) -> int:
    if key not in raw:
        raise HoldoutLedgerError(f"corrupt holdout ledger: missing required key {key!r}")
    val = raw[key]
    if isinstance(val, bool) or not isinstance(val, int) or val < min_value:
        raise HoldoutLedgerError(
            f"corrupt holdout ledger: {key} must be int >= {min_value}, got {val!r}"
        )
    return val


def _require_ledger_list(raw: dict[str, Any], key: str) -> list[Any]:
    if key not in raw:
        return []
    val = raw[key]
    if not isinstance(val, list):
        raise HoldoutLedgerError(f"corrupt holdout ledger: {key} must be a list, got {val!r}")
    return val


def _normalize_ledger(
    raw: Any,
    *,
    max_holdout_candidates: int,
    schema: str,
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise HoldoutLedgerError("corrupt holdout ledger: root must be a JSON object")
    if "schema" not in raw or raw.get("schema") != schema:
        raise HoldoutLedgerError(
            f"unsupported holdout ledger schema: expected {schema!r}, got {raw.get('schema')!r}"
        )
    legacy_hashes = sorted(
        {str(x) for x in _require_ledger_list(raw, "test_text_hashes") if str(x).strip()}
    )
    query_hashes = sorted(
        {str(x) for x in _require_ledger_list(raw, "test_query_hashes") if str(x).strip()}
    )
    turn_hashes = sorted(
        {str(x) for x in _require_ledger_list(raw, "test_turn_hashes") if str(x).strip()}
    )
    session_ids = sorted(
        {str(x) for x in _require_ledger_list(raw, "test_session_ids") if str(x).strip()}
    )
    cycle_ids = [str(x) for x in _require_ledger_list(raw, "tested_cycle_ids") if str(x).strip()]
    reset_history = [x for x in _require_ledger_list(raw, "reset_history") if isinstance(x, dict)]
    gen = (
        _require_ledger_int(raw, "holdout_generation", min_value=0)
        if "holdout_generation" in raw
        else 1
    )
    tested = _require_ledger_int(
        raw, "holdout_candidates_tested_since_promotion", min_value=0
    )
    stored_limit = _require_ledger_int(raw, "max_holdout_candidates", min_value=1)
    effective_limit = min(stored_limit, max_holdout_candidates)
    out: dict[str, Any] = {
        "schema": schema,
        "holdout_generation": gen,
        "test_session_ids": session_ids,
        "test_query_hashes": query_hashes,
        "test_turn_hashes": turn_hashes,
        "holdout_candidates_tested_since_promotion": tested,
        "max_holdout_candidates": effective_limit,
        "tested_cycle_ids": cycle_ids,
        "reset_history": reset_history,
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
    if path.is_symlink():
        raise HoldoutLedgerError(f"holdout ledger path must not be a symlink: {path}")
    if not path.exists():
        return _empty_ledger(max_holdout_candidates=max_holdout_candidates, schema=schema)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise HoldoutLedgerError(
            f"corrupt or unreadable holdout ledger at {path}: {exc}"
        ) from exc
    if not isinstance(raw, dict):
        raise HoldoutLedgerError(f"corrupt holdout ledger at {path}: root must be a JSON object")
    return _normalize_ledger(raw, max_holdout_candidates=max_holdout_candidates, schema=schema)


def load_holdout_ledger(
    path: Path,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Load the holdout ledger under flock, failing closed on symlinks or corrupt state."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    if path.is_symlink():
        raise HoldoutLedgerError(f"holdout ledger path must not be a symlink: {path}")
    if not path.exists():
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
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> tuple[bool, dict[str, Any]]:
    """Return `(allowed, ledger)` without mutating the holdout ledger."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    ledger = load_holdout_ledger(
        path, max_holdout_candidates=limit, max_ceiling=max_ceiling, schema=schema
    )
    eff_limit = int(ledger["max_holdout_candidates"])
    tested = int(ledger["holdout_candidates_tested_since_promotion"])
    return tested < eff_limit, ledger


def record_holdout_candidate_test(
    path: Path,
    cycle_id: str,
    *,
    max_holdout_candidates: int = 2,
    max_ceiling: int = DEFAULT_MAX_HOLDOUT_CEILING,
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Record one holdout evaluation attempt or raise `RuntimeError` if budget is exhausted."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=schema)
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
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Reset candidate exposure count after a verified promotion."""
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=schema)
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
    schema: str = HOLDOUT_LEDGER_SCHEMA,
) -> dict[str, Any]:
    """Reset holdout exposure count with a mandatory non-empty audit reason."""
    clean_reason = reason.strip()
    if not clean_reason:
        raise ValueError("holdout budget reset reason must be non-empty")
    limit = validate_max_holdout_candidates(max_holdout_candidates, max_ceiling=max_ceiling)
    with acquire_flock(_lock_path(path)):
        ledger = _load_unlocked(path, max_holdout_candidates=limit, schema=schema)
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
