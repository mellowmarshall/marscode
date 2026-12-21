"""Replay-buffer checks, locked SHA-256 atomic swaps with rollback, and continuous sweeps."""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Callable, Mapping, Sequence
import math
from pathlib import Path
import stat
from typing import Any

from .hashing import sha256_bytes, sha256_file
from .locks_and_io import acquire_flock, atomic_write_bytes, atomic_write_text

CALIBRATION_REPLAY_MIN = 200


def _bytes_sha256(data: bytes | None) -> str | None:
    return sha256_bytes(data) if data is not None else None


def count_replay_by_task(
    replay_counts: Mapping[str, int] | None,
    replay_samples: Sequence[Mapping[str, Any]] | None,
) -> dict[str, int]:
    """Normalize per-task replay counts from explicit counts or sample dicts."""
    counts: dict[str, int] = {}
    if replay_counts is not None:
        for task, raw_n in replay_counts.items():
            if isinstance(raw_n, bool) or not isinstance(raw_n, int) or raw_n < 0:
                raise ValueError(f"replay_counts[{task!r}] must be int >= 0, got {raw_n!r}")
            counts[str(task)] = raw_n
        return counts
    if replay_samples is not None:
        for row in replay_samples:
            task = str(row.get("task") or row.get("outcome") or "").strip().lower()
            if task:
                counts[task] = counts.get(task, 0) + 1
    return counts


def check_replay_buffer_floor(
    counts: Mapping[str, int],
    *,
    required_tasks: Sequence[str] = ("pass", "fail"),
    min_per_task: int = CALIBRATION_REPLAY_MIN,
) -> tuple[bool, list[str]]:
    """Return `(ok, short_tasks)` verifying each required task has at least `min_per_task` samples."""
    if isinstance(min_per_task, bool) or not isinstance(min_per_task, int) or min_per_task < 1:
        raise ValueError(f"min_per_task must be int >= 1, got {min_per_task!r}")
    short = [str(task) for task in required_tasks if int(counts.get(task, 0)) < min_per_task]
    return len(short) == 0, short


def _restore_bytes(sidecar_path: Path, prev_bytes: bytes | None, prev_mode: int) -> None:
    if prev_bytes is None:
        sidecar_path.unlink(missing_ok=True)
        return
    atomic_write_bytes(sidecar_path, prev_bytes, mode=prev_mode)


def _require_finite_score(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite float, got {value!r}")
    fval = float(value)
    if not math.isfinite(fval):
        raise ValueError(f"{name} must be finite, got {value!r}")
    return fval


def atomic_swap_with_rollback(
    *,
    model_path: Path,
    sidecar_path: Path,
    expected_model_sha256: str,
    new_sidecar_text: str,
    smoke_fn: Callable[..., bool | dict[str, Any]],
    lock_path: Path | None = None,
) -> dict[str, Any]:
    """Swap `sidecar_path` atomically under flock with pre/mid/post SHA-256 checks and safe rollback."""
    eff_lock = lock_path or (sidecar_path.parent / f".{sidecar_path.name}.lock")
    with acquire_flock(eff_lock):
        if not model_path.is_file():
            raise FileNotFoundError(f"Model file missing: {model_path}")
        pre_sha = sha256_file(model_path)
        if pre_sha != expected_model_sha256:
            raise ValueError(
                f"model_sha256 mismatch before swap: {pre_sha[:12]} != {expected_model_sha256[:12]}"
            )
        prev_bytes = sidecar_path.read_bytes() if sidecar_path.is_file() else None
        prev_mode = stat.S_IMODE(sidecar_path.stat().st_mode) if sidecar_path.is_file() else 0o644
        new_sha = atomic_write_text(sidecar_path, new_sidecar_text, mode=prev_mode)

        smoke_ok = False
        smoke_detail: Any = None
        model_drifted = False
        try:
            mid_sha = sha256_file(model_path)
            if mid_sha != expected_model_sha256:
                model_drifted = True
                raise RuntimeError(
                    f"model_sha256 drifted during swap: {mid_sha[:12]} != {expected_model_sha256[:12]}"
                )
            smoke_res = smoke_fn(
                model_path=model_path,
                sidecar_path=sidecar_path,
                expected_model_sha256=expected_model_sha256,
            )
            if isinstance(smoke_res, dict):
                smoke_ok = bool(smoke_res.get("passed"))
                smoke_detail = smoke_res
            else:
                smoke_ok = bool(smoke_res)
                smoke_detail = {"passed": smoke_ok}
            post_sha = sha256_file(model_path)
            if post_sha != expected_model_sha256:
                model_drifted = True
                smoke_ok = False
                smoke_detail = {"passed": False, "error": "model_sha256 drifted during live smoke"}
            else:
                post_sidecar_sha = (
                    _bytes_sha256(sidecar_path.read_bytes()) if sidecar_path.is_file() else None
                )
                if smoke_ok and post_sidecar_sha != new_sha:
                    smoke_ok = False
                    smoke_detail = {
                        "passed": False,
                        "error": "sidecar_sha256 changed externally during live smoke",
                    }
        except Exception as exc:
            smoke_ok = False
            smoke_detail = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}

        if not smoke_ok:
            cur_model_sha = sha256_file(model_path) if model_path.is_file() else None
            cur_sidecar_sha = (
                _bytes_sha256(sidecar_path.read_bytes()) if sidecar_path.is_file() else None
            )
            if model_drifted or cur_model_sha != expected_model_sha256:
                return {
                    "promoted": False,
                    "rolled_back": False,
                    "model_drifted": True,
                    "reason": (
                        "model_sha256 drifted during live verification; "
                        "skipped rollback to avoid restoring thresholds for a previous model"
                    ),
                    "model_sha256": pre_sha,
                    "current_model_sha256": cur_model_sha,
                    "previous_sidecar_sha256": _bytes_sha256(prev_bytes),
                    "candidate_sidecar_sha256": new_sha,
                    "smoke": smoke_detail,
                }
            if cur_sidecar_sha != new_sha:
                return {
                    "promoted": False,
                    "rolled_back": False,
                    "model_drifted": False,
                    "reason": "sidecar changed externally during verification; skipped rollback",
                    "model_sha256": pre_sha,
                    "current_sidecar_sha256": cur_sidecar_sha,
                    "previous_sidecar_sha256": _bytes_sha256(prev_bytes),
                    "candidate_sidecar_sha256": new_sha,
                    "smoke": smoke_detail,
                }
            _restore_bytes(sidecar_path, prev_bytes, prev_mode)
            restored_sha = (
                _bytes_sha256(sidecar_path.read_bytes()) if sidecar_path.is_file() else None
            )
            return {
                "promoted": False,
                "rolled_back": True,
                "model_drifted": False,
                "reason": "live smoke verification failed; previous sidecar bytes restored",
                "model_sha256": pre_sha,
                "previous_sidecar_sha256": _bytes_sha256(prev_bytes),
                "restored_sidecar_sha256": restored_sha,
                "candidate_sidecar_sha256": new_sha,
                "smoke": smoke_detail,
            }

        return {
            "promoted": True,
            "rolled_back": False,
            "model_drifted": False,
            "model_sha256": pre_sha,
            "previous_sidecar_sha256": _bytes_sha256(prev_bytes),
            "new_sidecar_sha256": new_sha,
            "sidecar_path": str(sidecar_path),
            "smoke": smoke_detail,
        }


class _FenwickTree:
    """1-indexed Fenwick tree for O(log M) prefix counts and order-statistic lifts."""

    def __init__(self, size: int) -> None:
        self.n = size
        self.tree = [0] * (size + 1)
        self._max_bit = 1 << (size.bit_length() - 1) if size > 0 else 0

    def add(self, idx0: int, delta: int = 1) -> None:
        idx = idx0 + 1
        while idx <= self.n:
            self.tree[idx] += delta
            idx += idx & -idx

    def prefix_sum(self, idx0: int) -> int:
        if idx0 < 0:
            return 0
        idx = min(idx0 + 1, self.n)
        total = 0
        while idx > 0:
            total += self.tree[idx]
            idx -= idx & -idx
        return total

    def find_last_le(self, limit: int) -> int:
        if limit < 0:
            return -1
        pos = 0
        acc = 0
        bit = self._max_bit
        while bit > 0:
            nxt = pos + bit
            if nxt <= self.n and acc + self.tree[nxt] <= limit:
                pos = nxt
                acc += self.tree[nxt]
            bit >>= 1
        return pos - 1

    def find_first_ge(self, target: int) -> int:
        if target <= 0:
            return 0
        pos = 0
        acc = 0
        bit = self._max_bit
        while bit > 0:
            nxt = pos + bit
            if nxt <= self.n and acc + self.tree[nxt] < target:
                pos = nxt
                acc += self.tree[nxt]
            bit >>= 1
        return pos


def refine_threshold_continuous(
    fail_scores: Sequence[float],
    pass_scores: Sequence[float],
    *,
    target_fp: int | None = None,
    max_fpr: float | None = None,
    base_threshold: float = 0.50,
) -> dict[str, Any]:
    """Continuous O(N log N) midpoint threshold sweep maximizing TP within FP budget."""
    base_th = _require_finite_score(base_threshold, "base_threshold")
    if target_fp is not None:
        fp_cap = int(_require_finite_score(target_fp, "target_fp"))
    elif max_fpr is not None:
        eff_fpr = _require_finite_score(max_fpr, "max_fpr")
        fp_cap = int(eff_fpr * len(pass_scores)) if pass_scores else 0
    else:
        fp_cap = 0
    f_sorted = sorted(_require_finite_score(s, "fail_scores[]") for s in fail_scores)
    p_sorted = sorted(_require_finite_score(s, "pass_scores[]") for s in pass_scores)
    uniq = sorted({*f_sorted, *p_sorted})
    cands = (
        [0.0, *(0.5 * (a + b) for a, b in zip(uniq, uniq[1:], strict=False)), 1.0]
        if uniq
        else [base_th]
    )
    nf = len(f_sorted)
    np_ = len(p_sorted)
    fi = 0
    pi = 0
    best: tuple[int, int, float, float] | None = None
    for th in cands:
        while fi < nf and f_sorted[fi] < th:
            fi += 1
        while pi < np_ and p_sorted[pi] < th:
            pi += 1
        fp = np_ - pi
        if fp > fp_cap:
            continue
        tp = nf - fi
        key = (tp, -fp, -abs(th - base_th), th)
        if best is None or key > best:
            best = key
    if best is None:
        return {
            "threshold": round(base_th, 6),
            "tp": 0,
            "fp": np_,
            "recall": 0.0,
            "continuous": True,
        }
    tp, neg_fp, _, th = best
    return {
        "threshold": round(th, 6),
        "tp": tp,
        "fp": -neg_fp,
        "recall": round(tp / nf, 6) if nf else 0.0,
        "continuous": True,
    }


def refine_2d_continuous(
    fail_pairs: Sequence[tuple[float, float]],
    pass_pairs: Sequence[tuple[float, float]],
    *,
    target_fp: int = 0,
    default_p: float = 0.80,
    default_m: float = 1.40,
) -> dict[str, Any]:
    """Continuous O(N log N) 2D `(p, m)` threshold sweep via Fenwick prefix sums."""
    def_p = _require_finite_score(default_p, "default_p")
    def_m = _require_finite_score(default_m, "default_m")
    fp_cap = int(_require_finite_score(target_fp, "target_fp"))
    if fp_cap < 0:
        return {"p": def_p, "m": def_m, "tp": 0, "fp": len(pass_pairs), "continuous": True}
    f_pts = [(_require_finite_score(p, "fail_pairs[].p"), _require_finite_score(m, "fail_pairs[].m")) for p, m in fail_pairs]
    p_pts = [(_require_finite_score(p, "pass_pairs[].p"), _require_finite_score(m, "pass_pairs[].m")) for p, m in pass_pairs]
    if not f_pts and not p_pts:
        return {"p": def_p, "m": def_m, "tp": 0, "fp": 0, "continuous": True}
    all_m = sorted({m for _, m in f_pts} | {m for _, m in p_pts})
    m_count = len(all_m)
    m_rev_idx = {val: m_count - 1 - i for i, val in enumerate(all_m)}
    by_p: dict[float, tuple[list[int], list[int]]] = {}
    for p, m in f_pts:
        by_p.setdefault(p, ([], []))[0].append(m_rev_idx[m])
    for p, m in p_pts:
        by_p.setdefault(p, ([], []))[1].append(m_rev_idx[m])

    bit_fail = _FenwickTree(m_count)
    bit_pass = _FenwickTree(m_count)
    best: tuple[int, int, float, float] | None = None
    best_pm = (def_p, def_m)
    for p_th in sorted(by_p.keys(), reverse=True):
        f_revs, p_revs = by_p[p_th]
        for rev in f_revs:
            bit_fail.add(rev, 1)
        for rev in p_revs:
            bit_pass.add(rev, 1)
        r_max = bit_pass.find_last_le(fp_cap)
        if r_max < 0:
            continue
        tp_here = bit_fail.prefix_sum(r_max)
        r_min_tp = bit_fail.find_first_ge(tp_here)
        fp_min = bit_pass.prefix_sum(r_min_tp)
        r_fp_hi = min(r_max, bit_pass.find_last_le(fp_min))
        m_lo = m_count - 1 - r_fp_hi
        m_hi = m_count - 1 - r_min_tp
        pos = bisect_left(all_m, def_m, m_lo, m_hi + 1)
        if pos <= m_lo:
            m_th = all_m[m_lo]
        elif pos > m_hi:
            m_th = all_m[m_hi]
        else:
            cand_hi = all_m[pos]
            cand_lo = all_m[pos - 1]
            m_th = cand_lo if abs(cand_lo - def_m) <= abs(cand_hi - def_m) else cand_hi
        key = (tp_here, -fp_min, -abs(p_th - def_p), -abs(m_th - def_m))
        if best is None or key > best:
            best = key
            best_pm = (p_th, m_th)
    if best is None:
        return {"p": def_p, "m": def_m, "tp": 0, "fp": len(p_pts), "continuous": True}
    tp, neg_fp, _, _ = best
    return {
        "p": round(best_pm[0], 6),
        "m": round(best_pm[1], 6),
        "tp": tp,
        "fp": -neg_fp,
        "continuous": True,
    }
