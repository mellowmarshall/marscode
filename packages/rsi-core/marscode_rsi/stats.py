"""Finite-bound checks, slice-power guards, gen-0 anchors, and anytime-valid statistics."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import math
from typing import Any


def validate_finite_float(
    val: Any,
    name: str,
    *,
    lo: float | None = None,
    hi: float | None = None,
    strict: bool = False,
) -> float:
    """Validate a finite numeric parameter with optional inclusive or strict bounds."""
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise ValueError(f"{name} must be a finite float, got {val!r}")
    fval = float(val)
    if not math.isfinite(fval):
        raise ValueError(f"{name} must be finite, got {val!r}")
    if lo is not None and (fval <= lo if strict else fval < lo):
        op = ">" if strict else ">="
        raise ValueError(f"{name} must be {op} {lo}, got {fval}")
    if hi is not None and (fval >= hi if strict else fval > hi):
        op = "<" if strict else "<="
        raise ValueError(f"{name} must be {op} {hi}, got {fval}")
    return fval


def is_slice_underpowered(n_positives: int, *, min_positives: int = 10) -> bool:
    """Return True when a slice has fewer positives than `min_positives`."""
    if isinstance(min_positives, bool) or not isinstance(min_positives, int) or min_positives < 1:
        raise ValueError(f"min_positives must be int >= 1, got {min_positives!r}")
    return int(n_positives) < min_positives


def assess_slice_power(
    metrics: Mapping[str, Any] | None,
    *,
    min_positives: int = 10,
) -> dict[str, Any]:
    """Assess whether an evaluation slice meets the minimum positive-sample power floor."""
    floor = max(1, int(min_positives))
    if not isinstance(metrics, Mapping):
        return {"underpowered": True, "positives": 0, "min_positives": floor}
    raw_pos = metrics.get("positives")
    if isinstance(raw_pos, int) and not isinstance(raw_pos, bool):
        positives = max(0, raw_pos)
    else:
        samples = max(0, int(metrics.get("samples", 0)))
        negatives = max(0, int(metrics.get("negatives", 0)))
        positives = max(0, samples - negatives)
    return {
        "underpowered": positives < floor,
        "positives": positives,
        "min_positives": floor,
    }


def mcnemar_exact_p(wins: int, losses: int) -> float:
    """Compute exact two-sided binomial McNemar p-value in log-space (safe for large `n`)."""
    n = wins + losses
    if n == 0:
        return 1.0
    k = min(wins, losses)
    log_n_fact = math.lgamma(n + 1)
    log_denom = n * math.log(2.0)
    tail = sum(
        math.exp(log_n_fact - math.lgamma(i + 1) - math.lgamma(n - i + 1) - log_denom)
        for i in range(k + 1)
    )
    return min(1.0, 2.0 * tail)


def clamp_gen0_bias(
    current_bias: float,
    candidate_bias: float,
    *,
    gen0_anchor_bias: float,
    max_band: float,
) -> tuple[float, bool, float, float]:
    """Clamp bias to `[anchor - band, anchor + band]`, allowing only monotonic pull if outside."""
    anchor = validate_finite_float(gen0_anchor_bias, "gen0_anchor_bias")
    band = validate_finite_float(max_band, "max_band", lo=0.0)
    cur = validate_finite_float(current_bias, "current_bias")
    cand = validate_finite_float(candidate_bias, "candidate_bias")
    lo = anchor - band
    hi = anchor + band
    if lo <= cur <= hi:
        clamped = max(lo, min(hi, cand))
    elif cur > hi:
        clamped = max(anchor, min(cur, cand))
    else:
        clamped = min(anchor, max(cur, cand))
    return clamped, abs(clamped - cand) > 1e-12, lo, hi


def check_gen0_bias_band(
    fitted_thresholds: Mapping[str, Any] | None,
    ref_bias: Mapping[str, Any] | None,
    *,
    keys: Sequence[str],
    max_drift: float,
) -> list[str]:
    """Return violation strings for any missing or drifting threshold key relative to `ref_bias`."""
    limit = validate_finite_float(max_drift, "max_drift", lo=0.0)
    if not keys:
        return ["gen0 bias clamp violated: no threshold keys declared"]
    if not isinstance(fitted_thresholds, Mapping) or not isinstance(ref_bias, Mapping):
        return ["gen0 bias clamp violated: missing candidate or gen0 reference bias mapping"]
    reasons: list[str] = []
    for key in keys:
        if key not in ref_bias or key not in fitted_thresholds:
            reasons.append(
                f"gen0 bias clamp violated for {key}: missing candidate or gen0 reference value"
            )
            continue
        cur = fitted_thresholds[key]
        ref = ref_bias[key]
        if (
            isinstance(cur, bool)
            or isinstance(ref, bool)
            or not isinstance(cur, (int, float))
            or not isinstance(ref, (int, float))
            or not math.isfinite(float(cur))
            or not math.isfinite(float(ref))
        ):
            reasons.append(f"gen0 bias clamp violated for {key}: non-finite or invalid value")
            continue
        drift = abs(float(cur) - float(ref))
        if not math.isfinite(drift) or drift > limit:
            reasons.append(
                f"gen0 bias clamp violated for {key}: drift={drift:.3f} > max_drift={limit:.3f}"
            )
    return reasons


def check_gen0_metric_floors(
    candidate_metrics: Mapping[str, Any] | None,
    anchor_metrics: Mapping[str, Any] | None,
    floors: Sequence[tuple[str, str, float, str]],
) -> list[str]:
    """Check `(cand_key, anchor_key, max_drop, label)` cumulative floors, failing closed on gaps."""
    if not floors:
        return ["gen0 anchor floor violated: no metric floors declared"]
    if not isinstance(candidate_metrics, Mapping) or not isinstance(anchor_metrics, Mapping):
        return ["gen0 anchor floor violated: missing candidate or gen0 anchor metrics mapping"]
    reasons: list[str] = []
    for cand_key, anchor_key, max_drop, label in floors:
        if (
            cand_key not in candidate_metrics
            or anchor_key not in anchor_metrics
            or candidate_metrics.get(cand_key) is None
            or anchor_metrics.get(anchor_key) is None
        ):
            reasons.append(
                f"gen0 anchor floor violated: {label} missing candidate or anchor metric"
            )
            continue
        if (
            isinstance(max_drop, bool)
            or not isinstance(max_drop, (int, float))
            or not math.isfinite(float(max_drop))
            or float(max_drop) < 0.0
        ):
            reasons.append(f"gen0 anchor floor violated: {label} invalid max_drop {max_drop!r}")
            continue
        raw_cand = candidate_metrics[cand_key]
        raw_anchor = anchor_metrics[anchor_key]
        if (
            isinstance(raw_cand, bool)
            or isinstance(raw_anchor, bool)
            or not isinstance(raw_cand, (int, float))
            or not isinstance(raw_anchor, (int, float))
            or not math.isfinite(float(raw_cand))
            or not math.isfinite(float(raw_anchor))
        ):
            reasons.append(f"gen0 anchor floor violated: {label} non-finite or invalid value")
            continue
        floor_val = float(raw_anchor) - float(max_drop)
        if not math.isfinite(floor_val) or float(raw_cand) < floor_val:
            reasons.append(
                f"gen0 anchor floor violated: {label} {float(raw_cand):.4f} < {floor_val:.4f}"
            )
    return reasons


def sequential_e_value(
    outcomes: Sequence[float],
    *,
    p0: float = 0.5,
    lamb: float = 0.5,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Compute an anytime-valid betting-martingale e-value over bounded `[0, 1]` outcomes."""
    if not (0.0 < float(p0) < 1.0):
        raise ValueError(f"p0 must be in (0, 1), got {p0!r}")
    if not (0.0 < float(alpha) < 1.0):
        raise ValueError(f"alpha must be in (0, 1), got {alpha!r}")
    eff_lamb = validate_finite_float(lamb, "lamb")
    bet = max(0.0, min(0.95 / max(float(p0), 1.0 - float(p0)), eff_lamb))
    log_e = 0.0
    for raw in outcomes:
        val = float(raw)
        if not math.isfinite(val) or val < 0.0 or val > 1.0:
            raise ValueError(f"sequential_e_value outcome must be in [0, 1], got {raw!r}")
        factor = max(1e-12, 1.0 + bet * (val - float(p0)))
        log_e += math.log(factor)
    e_val = math.exp(min(log_e, 700.0))
    threshold = 1.0 / float(alpha)
    return {
        "n_obs": len(outcomes),
        "p0": float(p0),
        "lambda": round(bet, 6),
        "log_e_value": round(log_e, 6),
        "e_value": round(e_val, 6),
        "threshold": round(threshold, 6),
        "reject_null": e_val >= threshold,
    }


def confidence_sequence_bounds(
    values: Sequence[float],
    *,
    alpha: float = 0.05,
) -> dict[str, float]:
    """Compute anytime-valid time-uniform bounds for bounded `[0, 1]` observations."""
    if not (0.0 < float(alpha) < 1.0):
        raise ValueError(f"alpha must be in (0, 1), got {alpha!r}")
    n = len(values)
    if n == 0:
        return {"n": 0.0, "mean": 0.0, "radius": 1.0, "lcb": 0.0, "ucb": 1.0}
    clamped = [max(0.0, min(1.0, validate_finite_float(v, "values[]"))) for v in values]
    mean = sum(clamped) / float(n)
    radius = 1.7 * math.sqrt(
        (math.log(max(1.0, math.log(max(2.0, 2.0 * n)))) + 0.72 * math.log(10.4 / float(alpha)))
        / float(n)
    )
    radius = min(1.0, max(0.0, radius))
    return {
        "n": float(n),
        "mean": round(mean, 6),
        "radius": round(radius, 6),
        "lcb": round(max(0.0, mean - radius), 6),
        "ucb": round(min(1.0, mean + radius), 6),
    }
