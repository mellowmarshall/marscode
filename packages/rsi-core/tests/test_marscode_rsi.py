"""Unit tests for the shared `marscode_rsi` Python stdlib core package."""

from __future__ import annotations

import json
import os
from pathlib import Path
import random
import stat
import tempfile
import threading
from typing import Any, cast
import unittest
from unittest.mock import patch

import marscode_rsi
from marscode_rsi.auditor import (
    collect_rsi_evidence,
    resolve_rsi_manifest_path,
    write_rsi_evidence,
)
from marscode_rsi.calibration import (
    CALIBRATION_REPLAY_MIN,
    atomic_swap_with_rollback,
    check_replay_buffer_floor,
    count_replay_by_task,
    refine_2d_continuous,
    refine_threshold_continuous,
)
from marscode_rsi.hashing import (
    dir_content_fingerprint,
    rel_paths_digest,
    sha256_bytes,
    sha256_file,
)
from marscode_rsi.holdout_ledger import (
    HOLDOUT_LEDGER_SCHEMA,
    HoldoutLedgerError,
    can_test_holdout_candidate,
    load_holdout_ledger,
    record_holdout_candidate_test,
    reset_holdout_budget,
    reset_holdout_candidates_on_promotion,
    update_holdout_ledger,
    validate_max_holdout_candidates,
)
from marscode_rsi.locks_and_io import (
    acquire_flock,
    atomic_copy_file,
    atomic_symlink,
    atomic_write_json,
    atomic_write_text,
    backup_corrupt_file,
    fsync_dir,
    utc_now_iso,
)
from marscode_rsi.sim_memory import (
    MAX_PROBLEM_GROUPS,
    SIM_REQUIRED_KEYS,
    load_sim_memory,
    query_top_k,
    record_sim_attempt,
    sim_archive_path,
    summarize_problem_counts,
    summarize_sim_memory,
)
from marscode_rsi.stats import (
    assess_slice_power,
    check_gen0_bias_band,
    check_gen0_metric_floors,
    clamp_gen0_bias,
    confidence_sequence_bounds,
    is_slice_underpowered,
    mcnemar_exact_p,
    sequential_e_value,
    validate_finite_float,
)


class TestLocksAndIo(unittest.TestCase):
    def test_atomic_writes_copy_symlink_and_corrupt_backup(self) -> None:
        self.assertRegex(utc_now_iso(), r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(marscode_rsi.__version__, "0.1.0")
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            txt = root / "note.txt"
            digest = atomic_write_text(txt, "hello\n", mode=0o600)
            self.assertEqual(digest, sha256_bytes(b"hello\n"))
            self.assertEqual(txt.read_text(encoding="utf-8"), "hello\n")

            js = root / "data.json"
            atomic_write_json(js, {"b": 2, "a": 1}, sort_keys=True)
            self.assertEqual(json.loads(js.read_text(encoding="utf-8")), {"a": 1, "b": 2})

            copied = root / "copy.txt"
            self.assertEqual(atomic_copy_file(txt, copied, 0o644), digest)
            self.assertEqual(copied.read_text(encoding="utf-8"), "hello\n")

            link = root / "current"
            atomic_symlink("note.txt", link)
            self.assertEqual(os.readlink(link), "note.txt")
            atomic_symlink("copy.txt", link)
            self.assertEqual(os.readlink(link), "copy.txt")

            fsync_dir(root)
            bak = backup_corrupt_file(txt)
            self.assertIsNotNone(bak)
            assert bak is not None
            self.assertTrue(bak.is_file())
            self.assertFalse(txt.exists())
            self.assertIsNone(backup_corrupt_file(txt))

    def test_acquire_flock_serializes_threads(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            lock_p = Path(td) / ".counter.lock"
            counter_p = Path(td) / "count.txt"
            counter_p.write_text("0", encoding="utf-8")

            def bump() -> None:
                for _ in range(15):
                    with acquire_flock(lock_p):
                        cur = int(counter_p.read_text(encoding="utf-8"))
                        atomic_write_text(counter_p, str(cur + 1), fsync=False)

            threads = [threading.Thread(target=bump) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5.0)
            self.assertEqual(int(counter_p.read_text(encoding="utf-8")), 60)

    def test_concurrent_atomic_write_json_has_no_temp_collisions(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            target = Path(td) / "shared.json"
            errors: list[BaseException] = []

            def writer(idx: int) -> None:
                try:
                    for step in range(50):
                        atomic_write_json(target, {"writer": idx, "step": step}, fsync=False)
                except BaseException as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=writer, args=(i,)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10.0)
            self.assertEqual(errors, [])
            self.assertIsInstance(json.loads(target.read_text(encoding="utf-8")), dict)


class TestHashing(unittest.TestCase):
    def test_streaming_hash_cache_and_content_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            f1 = root / "a.bin"
            f2 = root / "sub" / "b.bin"
            f2.parent.mkdir(parents=True)
            f1.write_bytes(b"alpha" * 20000)
            f2.write_bytes(b"beta")
            os.symlink(f1, root / "skip_link.bin")

            cache: dict[Path, str] = {}
            h1 = sha256_file(f1, cache=cache)
            f1.write_bytes(b"mutated")
            self.assertEqual(sha256_file(f1, cache=cache), h1)
            self.assertNotEqual(sha256_file(f1), h1)

            fp_before = dir_content_fingerprint(root)
            os.utime(f2, (1_700_000_000, 1_700_000_000))
            self.assertEqual(dir_content_fingerprint(root), fp_before)
            f2.write_bytes(b"gamma")
            self.assertNotEqual(dir_content_fingerprint(root), fp_before)
            d1 = rel_paths_digest(root, ["sub/b.bin", "a.bin"])
            d2 = rel_paths_digest(root, ["a.bin", "sub/b.bin"])
            self.assertEqual(d1, d2)


class TestHoldoutLedger(unittest.TestCase):
    def test_budget_exhaustion_promotion_and_manual_reset(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            ledger_p = Path(td) / "holdout_ledger.json"
            for bad in (0, 3, True, "2"):
                with self.assertRaises(ValueError):
                    validate_max_holdout_candidates(bad)
            self.assertEqual(validate_max_holdout_candidates(2), 2)

            # Corrupt JSON, non-object JSON, incompatible schema, missing counter/limit, and corrupt fields fail closed.
            for bad_payload in (
                "{corrupt",
                json.dumps(["not-an-object"]),
                json.dumps({}),
                json.dumps(
                    {
                        "schema": "other/v99",
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 2,
                    }
                ),
                json.dumps({"schema": HOLDOUT_LEDGER_SCHEMA, "max_holdout_candidates": 2}),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                    }
                ),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": "bad",
                        "max_holdout_candidates": 2,
                    }
                ),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_generation": -1,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 2,
                    }
                ),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": True,
                    }
                ),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 2,
                        "test_session_ids": "nope",
                    }
                ),
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 2,
                        "test_query_hashes": None,
                    }
                ),
            ):
                ledger_p.write_text(bad_payload, encoding="utf-8")
                with self.assertRaises(HoldoutLedgerError):
                    load_holdout_ledger(ledger_p)
                with self.assertRaises(HoldoutLedgerError):
                    can_test_holdout_candidate(ledger_p)
                with self.assertRaises(HoldoutLedgerError):
                    record_holdout_candidate_test(ledger_p, "blocked-cycle")
                with self.assertRaises(HoldoutLedgerError):
                    update_holdout_ledger(ledger_p, {"s-x"}, {"q-x"})
                with self.assertRaises(HoldoutLedgerError):
                    reset_holdout_budget(ledger_p, "attempted reset")
                self.assertEqual(ledger_p.read_text(encoding="utf-8"), bad_payload)
                self.assertFalse(any(p.name.endswith(".bak") for p in Path(td).iterdir()))

            ledger_p.write_text(
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 2,
                        "test_text_hashes": ["legacy1"],
                    }
                ),
                encoding="utf-8",
            )
            updated = update_holdout_ledger(ledger_p, {"s1"}, {"q1"}, {"t1"})
            self.assertEqual(updated["test_text_hashes"], ["legacy1"])
            self.assertEqual(updated["test_session_ids"], ["s1"])
            self.assertEqual(updated["test_query_hashes"], ["q1"])
            self.assertEqual(updated["test_turn_hashes"], ["t1"])

            record_holdout_candidate_test(ledger_p, "cycle-1", max_holdout_candidates=2)
            allowed, _ = can_test_holdout_candidate(ledger_p, max_holdout_candidates=2)
            self.assertTrue(allowed)
            record_holdout_candidate_test(ledger_p, "cycle-2", max_holdout_candidates=2)
            allowed_after, _ = can_test_holdout_candidate(ledger_p, max_holdout_candidates=2)
            self.assertFalse(allowed_after)
            with self.assertRaises(RuntimeError):
                record_holdout_candidate_test(ledger_p, "cycle-3", max_holdout_candidates=2)

            with self.assertRaises(ValueError):
                reset_holdout_budget(ledger_p, "   ")
            reset_doc = reset_holdout_budget(
                ledger_p, "rotate holdout pack", increment_generation=True
            )
            self.assertEqual(reset_doc["holdout_generation"], 2)
            self.assertEqual(reset_doc["holdout_candidates_tested_since_promotion"], 0)
            self.assertEqual(len(reset_doc["reset_history"]), 1)

            record_holdout_candidate_test(ledger_p, "cycle-4", max_holdout_candidates=2)
            prom_doc = reset_holdout_candidates_on_promotion(ledger_p, "model-v2")
            self.assertEqual(prom_doc["holdout_candidates_tested_since_promotion"], 0)
            self.assertEqual(prom_doc["last_promoted_target"], "model-v2")

            # Fixed ceiling rejects >2 and non-int strings with ValueError, and preserves stricter stored limit.
            for bad in (1000, "x", True, 0):
                with self.assertRaises(ValueError):
                    load_holdout_ledger(ledger_p, max_holdout_candidates=cast(Any, bad))
                with self.assertRaises(ValueError):
                    record_holdout_candidate_test(
                        ledger_p, "c-bad", max_holdout_candidates=cast(Any, bad)
                    )
            strict_p = Path(td) / "strict_ledger.json"
            strict_p.write_text(
                json.dumps(
                    {
                        "schema": HOLDOUT_LEDGER_SCHEMA,
                        "holdout_candidates_tested_since_promotion": 0,
                        "max_holdout_candidates": 1,
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(load_holdout_ledger(strict_p, max_holdout_candidates=2)["max_holdout_candidates"], 1)
            record_holdout_candidate_test(strict_p, "only-one", max_holdout_candidates=2)
            with self.assertRaises(RuntimeError):
                record_holdout_candidate_test(strict_p, "too-many", max_holdout_candidates=2)

            custom_p = Path(td) / "custom_ledger.json"
            custom_schema = "custom-holdout/v1"
            update_holdout_ledger(custom_p, {"s1"}, {"q1"}, schema=custom_schema)
            self.assertEqual(load_holdout_ledger(custom_p, schema=custom_schema)["schema"], custom_schema)
            ok_custom, _ = can_test_holdout_candidate(custom_p, schema=custom_schema)
            self.assertTrue(ok_custom)
            record_holdout_candidate_test(custom_p, "cc-1", schema=custom_schema)
            reset_holdout_candidates_on_promotion(custom_p, "m-2", schema=custom_schema)
            reset_holdout_budget(custom_p, "rotate", schema=custom_schema)
            with self.assertRaises(HoldoutLedgerError):
                load_holdout_ledger(custom_p)

            # L2 ceiling cannot exceed DEFAULT_MAX_HOLDOUT_CEILING (2) even if caller raises max_ceiling.
            with self.assertRaises(ValueError):
                validate_max_holdout_candidates(3, max_ceiling=5)
            with self.assertRaises(ValueError):
                load_holdout_ledger(strict_p, max_holdout_candidates=3, max_ceiling=5)

            # Valid symlinks must fail closed to prevent split-brain exposure counters.
            link_p = Path(td) / "ledger_link.json"
            link_p.symlink_to(strict_p)
            for fn in (
                lambda: load_holdout_ledger(link_p),
                lambda: can_test_holdout_candidate(link_p),
                lambda: record_holdout_candidate_test(link_p, "sym-cycle"),
                lambda: update_holdout_ledger(link_p, {"s-sym"}, {"q-sym"}),
            ):
                with self.assertRaises(HoldoutLedgerError):
                    fn()
            self.assertTrue(link_p.is_symlink())
            self.assertTrue(strict_p.is_file())


class TestSimMemory(unittest.TestCase):
    def test_record_corrupt_recovery_query_and_summaries(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sim_p = Path(td) / "sim_memory.json"
            sim_p.write_text("not-json", encoding="utf-8")
            self.assertEqual(load_sim_memory(sim_p)["problems"], {})
            self.assertTrue(any(p.name.endswith(".bak") for p in Path(td).iterdir()))

            entry = record_sim_attempt(
                sim_p,
                cycle_id="c1",
                problem_id="gate:drift",
                status="rejected",
                accepted=False,
                pre_predicted=True,
                post_fixed=False,
                missed=True,
                failure_tag="pass_drift",
                reasons=["p95 drifted"],
                timestamp_utc="2026-12-20T00:00:00Z",
            )
            for key in SIM_REQUIRED_KEYS:
                self.assertIn(key, entry)
            record_sim_attempt(
                sim_p,
                cycle_id="c2",
                problem_id="daily",
                status="promoted",
                accepted=True,
                pre_predicted=True,
                post_fixed=True,
                missed=False,
                failure_tag="none",
                forced=True,
                timestamp_utc="2026-12-21T00:00:00Z",
            )
            record_sim_attempt(
                sim_p,
                cycle_id="c3",
                problem_id="daily",
                status="skipped_judge_stale",
                accepted=False,
                pre_predicted=False,
                post_fixed=False,
                missed=False,
                failure_tag="judge_stale",
                timestamp_utc="2026-12-21T01:00:00Z",
            )
            top = query_top_k(sim_p, k=2)
            self.assertEqual(top[0]["cycle_id"], "c1")
            summary = summarize_sim_memory(sim_p)
            self.assertEqual(summary["total_attempts"], 3)
            self.assertEqual(summary["accepted"], 1)
            self.assertEqual(summary["rejected"], 1)
            self.assertEqual(summary["skipped"], 1)
            self.assertEqual(summary["forced"], 1)
            rollups = summarize_problem_counts(sim_p, k=2)
            self.assertEqual(rollups[0]["problem_id"], "gate:drift")
            self.assertEqual(rollups[1]["problem_id"], "daily")

            # Bounded problem groups evict the least-recently-seen problem group.
            self.assertGreaterEqual(MAX_PROBLEM_GROUPS, 1)
            bounded_p = Path(td) / "sim_bounded.json"
            for pid, cid, ts in (
                ("p-old", "c10", "2026-12-01T00:00:00Z"),
                ("p-mid", "c11", "2026-12-10T00:00:00Z"),
                ("p-new", "c12", "2026-12-20T00:00:00Z"),
            ):
                record_sim_attempt(
                    bounded_p,
                    cycle_id=cid,
                    problem_id=pid,
                    status="rejected",
                    accepted=False,
                    pre_predicted=False,
                    post_fixed=False,
                    missed=True,
                    failure_tag="drift",
                    timestamp_utc=ts,
                    max_problem_groups=2,
                )
            bounded_doc = load_sim_memory(bounded_p)
            self.assertEqual(sorted(bounded_doc["problems"].keys()), ["p-mid", "p-new"])
            self.assertEqual([r["cycle_id"] for r in query_top_k(bounded_p, k=2)], ["c12", "c11"])
            self.assertEqual(bounded_doc["archived_count"], 1)
            arch_p = sim_archive_path(bounded_p)
            arch_rows = [json.loads(line) for line in arch_p.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(arch_rows), 1)
            self.assertEqual(arch_rows[0]["evicted_reason"], "problem_group_cap")
            self.assertEqual(arch_rows[0]["entry"]["cycle_id"], "c10")
            self.assertIn("edit", arch_rows[0]["entry"])

            # Per-problem eviction archives dropped attempts with explicit edit metadata intact.
            per_prob_p = Path(td) / "sim_per_prob.json"
            for idx, cid in enumerate(("a1", "a2", "a3"), start=1):
                record_sim_attempt(
                    per_prob_p,
                    cycle_id=cid,
                    problem_id="p-cap",
                    status="rejected",
                    accepted=False,
                    pre_predicted=True,
                    post_fixed=False,
                    missed=True,
                    failure_tag="drift",
                    edit={"kind": "calib", "step": idx},
                    reasons=[f"reason-{idx}"],
                    max_per_problem=2,
                )
            pp_doc = load_sim_memory(per_prob_p)
            self.assertEqual([r["cycle_id"] for r in pp_doc["problems"]["p-cap"]], ["a2", "a3"])
            self.assertEqual(pp_doc["archived_count"], 1)
            pp_arch = [
                json.loads(line)
                for line in sim_archive_path(per_prob_p).read_text(encoding="utf-8").splitlines()
            ]
            self.assertEqual(pp_arch[0]["evicted_reason"], "per_problem_cap")
            self.assertEqual(pp_arch[0]["entry"]["cycle_id"], "a1")
            self.assertEqual(pp_arch[0]["entry"]["edit"], {"kind": "calib", "step": 1})
            self.assertEqual(pp_arch[0]["entry"]["reasons"], ["reason-1"])
            with self.assertRaises(ValueError):
                record_sim_attempt(
                    bounded_p,
                    cycle_id="c-bad",
                    problem_id="p-bad",
                    status="rejected",
                    accepted=False,
                    pre_predicted=False,
                    post_fixed=False,
                    missed=False,
                    failure_tag="bad",
                    max_problem_groups=0,
                )

            nonlist_p = Path(td) / "sim_nonlist.json"
            nonlist_p.write_text(json.dumps({"schema_version": 1, "problems": {"p1": 5}}), encoding="utf-8")
            self.assertEqual(summarize_sim_memory(nonlist_p)["total_attempts"], 0)
            record_sim_attempt(
                nonlist_p,
                cycle_id="c-rec",
                problem_id="p1",
                status="rejected",
                accepted=False,
                pre_predicted=False,
                post_fixed=False,
                missed=True,
                failure_tag="drift",
            )
            self.assertEqual(summarize_sim_memory(nonlist_p)["total_attempts"], 1)


class TestStats(unittest.TestCase):
    def test_power_mcnemar_clamp_floors_and_anytime_stats(self) -> None:
        self.assertEqual(validate_finite_float(0.5, "x", lo=0.0, hi=1.0, strict=True), 0.5)
        with self.assertRaises(ValueError):
            validate_finite_float(True, "x")
        self.assertTrue(is_slice_underpowered(9, min_positives=10))
        self.assertFalse(is_slice_underpowered(10, min_positives=10))
        self.assertTrue(assess_slice_power({"samples": 12, "negatives": 4})["underpowered"])
        self.assertFalse(assess_slice_power({"positives": 12})["underpowered"])
        self.assertEqual(mcnemar_exact_p(0, 0), 1.0)
        self.assertLess(mcnemar_exact_p(12, 0), 0.01)

        val, clamped, lo, hi = clamp_gen0_bias(0.0, 2.0, gen0_anchor_bias=-0.5, max_band=0.75)
        self.assertTrue(clamped)
        self.assertAlmostEqual(val, 0.25)
        self.assertAlmostEqual(lo, -1.25)
        self.assertAlmostEqual(hi, 0.25)
        # Already outside band: monotonic pull-in only.
        pulled, p_clamped, _, _ = clamp_gen0_bias(2.0, 2.5, gen0_anchor_bias=-0.5, max_band=0.75)
        self.assertTrue(p_clamped)
        self.assertAlmostEqual(pulled, 2.0)

        violations = check_gen0_bias_band(
            {"fg_high": 1.0}, {"fg_high": 0.2}, keys=("fg_high",), max_drift=0.5
        )
        self.assertEqual(len(violations), 1)
        floor_v = check_gen0_metric_floors(
            {"hit3": 70.0}, {"hit3": 75.0}, (("hit3", "hit3", 2.0, "session hit@3"),)
        )
        self.assertEqual(len(floor_v), 1)
        # Missing mappings, empty specs, missing keys, and invalid max_drop fail closed.
        self.assertTrue(check_gen0_bias_band(None, {"fg_high": 0.2}, keys=("fg_high",), max_drift=0.5))
        self.assertTrue(check_gen0_bias_band({"fg_high": 0.2}, {"fg_high": 0.2}, keys=(), max_drift=0.5))
        self.assertTrue(check_gen0_bias_band({}, {"fg_high": 0.2}, keys=("fg_high",), max_drift=0.5))
        self.assertTrue(
            check_gen0_metric_floors(None, {"hit3": 75.0}, (("hit3", "hit3", 2.0, "session hit@3"),))
        )
        self.assertTrue(check_gen0_metric_floors({"hit3": 75.0}, {"hit3": 75.0}, ()))
        self.assertTrue(
            check_gen0_metric_floors({}, {"hit3": 75.0}, (("hit3", "hit3", 2.0, "session hit@3"),))
        )
        self.assertTrue(
            check_gen0_metric_floors(
                {"hit3": 75.0}, {"hit3": 75.0}, (("hit3", "hit3", -1.0, "session hit@3"),)
            )
        )
        self.assertTrue(
            check_gen0_metric_floors(
                {"hit3": 75.0}, {"hit3": 75.0}, (("hit3", "hit3", float("nan"), "session hit@3"),)
            )
        )

        ev = sequential_e_value([1.0] * 14, p0=0.5, lamb=0.5, alpha=0.05)
        self.assertTrue(ev["reject_null"])
        cs = confidence_sequence_bounds([1.0] * 40, alpha=0.05)
        self.assertGreater(cs["lcb"], 0.0)
        self.assertLessEqual(cs["ucb"], 1.0)

        # L1: large-sample exact McNemar runs in log-space without OverflowError.
        big_p = mcnemar_exact_p(600, 500)
        self.assertGreater(big_p, 0.0)
        self.assertLess(big_p, 0.01)

        # M4: non-finite values fail closed across floors, bias bands, and confidence sequences.
        nan_floor = check_gen0_metric_floors(
            {"hit3": float("nan")}, {"hit3": 75.0}, (("hit3", "hit3", 2.0, "session hit@3"),)
        )
        self.assertEqual(len(nan_floor), 1)
        inf_band = check_gen0_bias_band(
            {"fg_high": float("inf")}, {"fg_high": 0.2}, keys=("fg_high",), max_drift=0.5
        )
        self.assertEqual(len(inf_band), 1)
        with self.assertRaises(ValueError):
            confidence_sequence_bounds([float("nan"), 0.5])
        # N3: non-finite lamb fails closed instead of clamping to the maximum bet.
        with self.assertRaises(ValueError):
            sequential_e_value([0.8], lamb=float("nan"))


class TestCalibration(unittest.TestCase):
    def test_replay_floor_flock_swap_and_drift_skip_rollback(self) -> None:
        counts = count_replay_by_task(None, [{"task": "pass"}] * 200 + [{"outcome": "fail"}] * 199)
        ok, short = check_replay_buffer_floor(counts, min_per_task=CALIBRATION_REPLAY_MIN)
        self.assertFalse(ok)
        self.assertEqual(short, ["fail"])

        with tempfile.TemporaryDirectory() as td:
            model_p = Path(td) / "model.bin"
            sidecar_p = model_p.with_name("model.bin.cutoffs")
            model_p.write_bytes(b"model-v1")
            sha_v1 = sha256_file(model_p)
            orig = "eof_threshold=0.5000\n"
            sidecar_p.write_text(orig, encoding="utf-8")

            entered = threading.Event()
            release = threading.Event()
            outcomes: dict[str, dict[str, object]] = {}

            def fail_smoke(**_kw: object) -> bool:
                entered.set()
                release.wait(timeout=5.0)
                return False

            def ok_smoke(**_kw: object) -> bool:
                self.assertEqual(sidecar_p.read_text(encoding="utf-8"), "eof_threshold=0.6100\n")
                return True

            def worker_fail() -> None:
                outcomes["fail"] = atomic_swap_with_rollback(
                    model_path=model_p,
                    sidecar_path=sidecar_p,
                    expected_model_sha256=sha_v1,
                    new_sidecar_text="eof_threshold=0.5900\n",
                    smoke_fn=fail_smoke,
                )

            def worker_ok() -> None:
                entered.wait(timeout=5.0)
                outcomes["ok"] = atomic_swap_with_rollback(
                    model_path=model_p,
                    sidecar_path=sidecar_p,
                    expected_model_sha256=sha_v1,
                    new_sidecar_text="eof_threshold=0.6100\n",
                    smoke_fn=ok_smoke,
                )

            t1 = threading.Thread(target=worker_fail)
            t2 = threading.Thread(target=worker_ok)
            t1.start()
            t2.start()
            entered.wait(timeout=5.0)
            release.set()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)
            self.assertTrue(outcomes["fail"]["rolled_back"])
            self.assertTrue(outcomes["ok"]["promoted"])
            self.assertEqual(sidecar_p.read_text(encoding="utf-8"), "eof_threshold=0.6100\n")

            def drift_smoke(**_kw: object) -> bool:
                model_p.write_bytes(b"model-v2")
                sidecar_p.write_text("eof_threshold=0.7700\n", encoding="utf-8")
                return True

            drifted = atomic_swap_with_rollback(
                model_path=model_p,
                sidecar_path=sidecar_p,
                expected_model_sha256=sha_v1,
                new_sidecar_text="eof_threshold=0.6200\n",
                smoke_fn=drift_smoke,
            )
            self.assertFalse(drifted["promoted"])
            self.assertFalse(drifted["rolled_back"])
            self.assertTrue(drifted["model_drifted"])
            self.assertEqual(sidecar_p.read_text(encoding="utf-8"), "eof_threshold=0.7700\n")

            # External sidecar mutation during a passing smoke test with unchanged model must not report promotion.
            sha_v2_pre = sha256_file(model_p)

            def ext_sidecar_smoke(**_kw: object) -> bool:
                sidecar_p.write_text("eof_threshold=0.8800\n", encoding="utf-8")
                return True

            ext_res = atomic_swap_with_rollback(
                model_path=model_p,
                sidecar_path=sidecar_p,
                expected_model_sha256=sha_v2_pre,
                new_sidecar_text="eof_threshold=0.6300\n",
                smoke_fn=ext_sidecar_smoke,
            )
            self.assertFalse(ext_res["promoted"])
            self.assertFalse(ext_res["rolled_back"])
            self.assertFalse(ext_res["model_drifted"])
            self.assertEqual(sidecar_p.read_text(encoding="utf-8"), "eof_threshold=0.8800\n")

            # M5: rollback restores non-UTF-8 bytes and original permissions without decoding.
            raw_sidecar = b"\x80\xff\xfe\x00binary-sidecar"
            sidecar_p.write_bytes(raw_sidecar)
            os.chmod(sidecar_p, 0o600)
            sha_v2 = sha256_file(model_p)
            rb_bin = atomic_swap_with_rollback(
                model_path=model_p,
                sidecar_path=sidecar_p,
                expected_model_sha256=sha_v2,
                new_sidecar_text="eof_threshold=0.5500\n",
                smoke_fn=lambda **_kw: False,
            )
            self.assertTrue(rb_bin["rolled_back"])
            self.assertEqual(sidecar_p.read_bytes(), raw_sidecar)
            self.assertEqual(stat.S_IMODE(sidecar_p.stat().st_mode), 0o600)

            with self.assertRaises(ValueError):
                refine_threshold_continuous([float("nan"), 0.5], [0.2])
            with self.assertRaises(ValueError):
                refine_threshold_continuous([0.5], [0.2], base_threshold=float("nan"))
            with self.assertRaises(ValueError):
                refine_threshold_continuous([0.5], [0.2], target_fp=cast(Any, float("inf")))
            with self.assertRaises(ValueError):
                refine_threshold_continuous([0.5], [0.2], max_fpr=float("inf"))
            with self.assertRaises(ValueError):
                refine_2d_continuous([(0.8, float("inf"))], [(0.2, 1.0)])
            with self.assertRaises(ValueError):
                refine_2d_continuous([(0.8, 1.0)], [(0.2, 1.0)], target_fp=cast(Any, float("inf")))
            with self.assertRaises(ValueError):
                refine_2d_continuous([(0.8, 1.0)], [(0.2, 1.0)], default_p=float("nan"))

    def test_continuous_1d_and_2d_fenwick_match_brute_force(self) -> None:
        res_1d = refine_threshold_continuous([0.512, 0.518, 0.72], [0.501, 0.505], target_fp=0)
        self.assertEqual((res_1d["tp"], res_1d["fp"]), (3, 0))
        self.assertGreater(res_1d["threshold"], 0.505)
        self.assertLess(res_1d["threshold"], 0.512)

        rng = random.Random(20261221)
        for _ in range(12):
            f_pts = [
                (rng.choice([0.5, 0.7, 0.8, 0.85, 0.9]), rng.choice([0.8, 1.2, 1.4, 1.8, 2.2]))
                for _ in range(18)
            ]
            p_pts = [
                (rng.choice([0.5, 0.7, 0.8, 0.85, 0.9]), rng.choice([0.8, 1.2, 1.4, 1.8, 2.2]))
                for _ in range(18)
            ]
            for cap in (0, 1, 3):
                got = refine_2d_continuous(f_pts, p_pts, target_fp=cap)
                all_p = sorted({p for p, _ in (*f_pts, *p_pts)})
                all_m = sorted({m for _, m in (*f_pts, *p_pts)})
                best: tuple[int, int] | None = None
                for p_th in all_p:
                    for m_th in all_m:
                        fp = sum(1 for p, m in p_pts if p >= p_th and m >= m_th)
                        if fp > cap:
                            continue
                        tp = sum(1 for p, m in f_pts if p >= p_th and m >= m_th)
                        cand = (tp, -fp)
                        if best is None or cand > best:
                            best = cand
                if best is None:
                    self.assertEqual((got["tp"], got["fp"]), (0, len(p_pts)))
                else:
                    self.assertEqual((got["tp"], got["fp"]), (best[0], -best[1]))


class TestAuditor(unittest.TestCase):
    def test_custom_manifest_unproven_skipped_and_evidence_env(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            custom_manifest = root / "config" / "custom_rsi.json"
            custom_manifest.parent.mkdir(parents=True)
            custom_manifest.write_text(
                json.dumps({"tier": 2, "regime": "small-model", "tests": ["test_skip.py"]}),
                encoding="utf-8",
            )
            (root / "playbook.json").write_text(
                json.dumps({"contracts": {"rsi": {"file": "config/custom_rsi.json"}}}),
                encoding="utf-8",
            )
            self.assertEqual(resolve_rsi_manifest_path(root), custom_manifest)

            (root / "test_skip.py").write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    @unittest.skip('skip')\n"
                "    def test_a(self): pass\n",
                encoding="utf-8",
            )
            (root / "test_real.py").write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_ok(self): self.assertEqual(1 + 1, 2)\n",
                encoding="utf-8",
            )

            unproven = collect_rsi_evidence(
                root,
                playbook_bin="",
                tree="deadbeef",
                job_id="job-1",
                test_files=["test_real.py"],
            )
            self.assertEqual(unproven["status"], "unproven")
            self.assertEqual(unproven["jobId"], "job-1")
            self.assertEqual(unproven["measurements"]["layersVerified"], [])
            self.assertFalse(unproven["measurements"]["antiPlaybookClean"])
            self.assertEqual(unproven["measurements"]["testsPassed"], 1)

            fake_pb = root / "fake_playbook.py"
            fake_pb.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "if '--help' in sys.argv:\n"
                "    print('rsi-check')\n"
                "    raise SystemExit(0)\n"
                "print(json.dumps({'ok': True, 'evaluation': {\n"
                "    'tier': 2, 'regime': 'small-model',\n"
                "    'layersVerified': ['L0', 'L1', 'L2', 'L5'],\n"
                "    'antiPlaybookClean': True, 'moduleCount': 4,\n"
                "}}))\n",
                encoding="utf-8",
            )
            os.chmod(fake_pb, 0o755)

            skip_rcpt = collect_rsi_evidence(
                root,
                playbook_bin=str(fake_pb),
                tree="deadbeef",
                test_files=["test_skip.py"],
            )
            self.assertEqual(skip_rcpt["status"], "fail")
            self.assertEqual(skip_rcpt["measurements"]["testsPassed"], 0)

            ev_dir = root / "ev_out"
            with patch.dict(
                os.environ,
                {"PLAYBOOK_EVIDENCE_DIR": str(ev_dir), "PLAYBOOK_EVIDENCE_JOB": "job-99"},
            ):
                pass_rcpt = collect_rsi_evidence(
                    root,
                    playbook_bin=str(fake_pb),
                    tree="deadbeef",
                    test_files=["test_real.py"],
                )
                out_p = write_rsi_evidence(root, pass_rcpt)
            self.assertEqual(pass_rcpt["status"], "pass")
            self.assertEqual(pass_rcpt["jobId"], "job-99")
            self.assertEqual(pass_rcpt["measurements"]["moduleCount"], 4)
            self.assertEqual(out_p, ev_dir / "rsi.json")
            self.assertTrue(out_p.is_file())

            # M1: missing playbook with a failing test must emit fail, never unproven.
            (root / "test_fail.py").write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_bad(self): self.assertEqual(1, 2)\n",
                encoding="utf-8",
            )
            fail_no_pb = collect_rsi_evidence(
                root,
                playbook_bin="",
                tree="deadbeef",
                test_files=["test_fail.py"],
            )
            self.assertEqual(fail_no_pb["status"], "fail")

            # L5: corrupt rsi.json produces a fail receipt instead of crashing.
            bad_manifest = root / "bad_rsi.json"
            bad_manifest.write_text("{not-json", encoding="utf-8")
            bad_rcpt = collect_rsi_evidence(
                root,
                manifest_rel="bad_rsi.json",
                playbook_bin=str(fake_pb),
                tree="deadbeef",
                test_files=[],
            )
            self.assertEqual(bad_rcpt["status"], "fail")
            self.assertTrue(any(c["name"] == "manifest" for c in bad_rcpt["checks"]))

            # R1: non-list manifest.tests produces a fail receipt instead of TypeError.
            bad_tests_manifest = root / "bad_tests_rsi.json"
            bad_tests_manifest.write_text(json.dumps({"tier": 2, "regime": "small-model", "tests": 5}), encoding="utf-8")
            bad_tests_rcpt = collect_rsi_evidence(
                root,
                manifest_rel="bad_tests_rsi.json",
                playbook_bin=str(fake_pb),
                tree="deadbeef",
            )
            self.assertEqual(bad_tests_rcpt["status"], "fail")
            self.assertTrue(any(c["name"] == "manifest-tests" for c in bad_tests_rcpt["checks"]))


class TestStaticAudit(unittest.TestCase):
    def _write_pkg(
        self,
        root: Path,
        modules: dict[str, str],
        tests: dict[str, str] | None = None,
    ) -> tuple[Path, Path]:
        pkg_dir = root / "sample_pkg"
        tests_dir = root / "tests"
        pkg_dir.mkdir(parents=True)
        tests_dir.mkdir(parents=True)
        for name, body in modules.items():
            (pkg_dir / name).write_text(body, encoding="utf-8")
        for name, body in (tests or {}).items():
            (tests_dir / name).write_text(body, encoding="utf-8")
        return pkg_dir, tests_dir

    def test_reachability_dead_chains_constants_and_staged_module_gating(self) -> None:
        import importlib.util

        static_path = Path(__file__).resolve().parent / "check_static.py"
        spec = importlib.util.spec_from_file_location("check_static", static_path)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        audit_package = cast(Any, mod).audit_package

        with tempfile.TemporaryDirectory() as td:
            pkg, tests = self._write_pkg(
                Path(td),
                {
                    "__init__.py": 'from .core import entry\n__version__ = "1.0"\n__all__ = ["__version__", "entry"]\n',
                    "core.py": "from .helper import used\ndef entry(): return used()\n",
                    "helper.py": "def used(): return 1\n",
                },
            )
            self.assertEqual(
                audit_package(pkg, tests, file_age_days_fn=lambda _p: 99.0, issue_is_open_fn=lambda _n: False),
                [],
            )

        with tempfile.TemporaryDirectory() as td:
            pkg, tests = self._write_pkg(
                Path(td),
                {
                    "__init__.py": 'from .core import entry\n__all__ = ["entry"]\n',
                    "core.py": (
                        "DEAD_CONST = 7\n"
                        "def entry(): return 1\n"
                        "def _a(): return _b()\n"
                        "def _b(): return 2\n"
                        "def _loop(): return _loop()\n"
                    ),
                },
                {"test_dead.py": "from sample_pkg.core import _a\n"},
            )
            errs = audit_package(pkg, tests, file_age_days_fn=lambda _p: 1.0, issue_is_open_fn=lambda _n: True)
            joined = "\n".join(errs)
            self.assertIn("DEAD_CONST", joined)
            self.assertIn("'_a'", joined)
            self.assertIn("'_b'", joined)
            self.assertIn("'_loop'", joined)

        with tempfile.TemporaryDirectory() as td:
            pkg, tests = self._write_pkg(
                Path(td),
                {
                    "__init__.py": 'from .core import entry\n__all__ = ["entry"]\n',
                    "core.py": "def entry(): return 1\n",
                    "orphan.py": "def stale(): return 2\n",
                },
            )
            self.assertTrue(
                any("orphan.py" in e for e in audit_package(pkg, tests, file_age_days_fn=lambda _p: 15.0))
            )
            self.assertEqual(
                audit_package(pkg, tests, file_age_days_fn=lambda _p: 3.0),
                [],
            )

        with tempfile.TemporaryDirectory() as td:
            pkg, tests = self._write_pkg(
                Path(td),
                {
                    "__init__.py": 'from .core import entry\n__all__ = ["entry"]\n',
                    "core.py": "def entry(): return 1\n",
                    "staged.py": "# staged: #984\ndef wip(): return 2\n",
                },
            )
            self.assertEqual(
                audit_package(pkg, tests, file_age_days_fn=lambda _p: 30.0, issue_is_open_fn=lambda n: n == 984),
                [],
            )
            self.assertTrue(
                any(
                    "staged.py" in e
                    for e in audit_package(pkg, tests, file_age_days_fn=lambda _p: 30.0, issue_is_open_fn=lambda _n: False)
                )
            )

        with tempfile.TemporaryDirectory() as td:
            pkg, tests = self._write_pkg(
                Path(td),
                {
                    "__init__.py": 'from .core import entry\n__all__ = ["entry"]\n',
                    "core.py": "import requests\ndef entry(): return requests\n",
                },
            )
            self.assertTrue(
                any("non-stdlib import 'requests'" in e for e in audit_package(pkg, tests, file_age_days_fn=lambda _p: 1.0))
            )


if __name__ == "__main__":
    unittest.main()
