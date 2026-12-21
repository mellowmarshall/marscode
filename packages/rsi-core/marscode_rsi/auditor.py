"""Fail-closed `playbook-evidence/v1` receipt builder for RSI contract checks."""

from __future__ import annotations

from collections.abc import Sequence
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from typing import Any

from .locks_and_io import atomic_write_json

EVIDENCE_SCHEMA = "playbook-evidence/v1"
_RAN_TESTS_RE = re.compile(r"\bRan\s+(\d+)\s+tests?\b")
_SKIPPED_RE = re.compile(r"\bskipped=(\d+)\b")


def resolve_rsi_manifest_path(repo_root: Path, manifest_rel: str | None = None) -> Path:
    """Resolve the active RSI manifest from `manifest_rel` or `playbook.json` `contracts.rsi.file`."""
    if manifest_rel:
        return repo_root / manifest_rel
    pb_path = repo_root / "playbook.json"
    if pb_path.is_file():
        try:
            pb = json.loads(pb_path.read_text(encoding="utf-8"))
            rsi_cfg = (pb.get("contracts") or {}).get("rsi") if isinstance(pb, dict) else None
            if isinstance(rsi_cfg, dict) and isinstance(rsi_cfg.get("file"), str) and rsi_cfg["file"].strip():
                return repo_root / rsi_cfg["file"].strip()
        except (OSError, ValueError):
            pass
    return repo_root / "rsi.json"


def _head_tree_sha(repo_root: Path) -> str:
    return subprocess.check_output(
        ["git", "-C", str(repo_root), "rev-parse", "HEAD^{tree}"],
        text=True,
    ).strip()


def _run_unittest_file(
    repo_root: Path,
    rel: str,
    *,
    python_bin: str,
    timeout_sec: int,
) -> tuple[dict[str, Any], int]:
    t0 = time.monotonic()
    cmd = [python_bin, "-m", "unittest", "-v", rel]
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired:
        dur_ms = max(1, round((time.monotonic() - t0) * 1000))
        return {
            "name": f"test:{rel}",
            "status": "fail",
            "durationMs": dur_ms,
            "detail": f"timed out after {timeout_sec}s",
        }, 0
    except OSError as exc:
        dur_ms = max(1, round((time.monotonic() - t0) * 1000))
        return {
            "name": f"test:{rel}",
            "status": "fail",
            "durationMs": dur_ms,
            "detail": str(exc)[:240],
        }, 0

    dur_ms = max(1, round((time.monotonic() - t0) * 1000))
    output = f"{proc.stdout}\n{proc.stderr}"
    if proc.returncode != 0:
        detail = (
            "no tests discovered (unittest exit 5)"
            if proc.returncode == 5
            else ((proc.stderr or proc.stdout).strip().splitlines() or [f"exit {proc.returncode}"])[-1][:240]
        )
        return {"name": f"test:{rel}", "status": "fail", "durationMs": dur_ms, "detail": detail}, 0

    ran_m = _RAN_TESTS_RE.search(output)
    ran_count = int(ran_m.group(1)) if ran_m else 0
    skip_m = _SKIPPED_RE.search(output)
    skipped_count = int(skip_m.group(1)) if skip_m else 0
    executed = max(0, ran_count - skipped_count)
    if executed < 1:
        return {
            "name": f"test:{rel}",
            "status": "fail",
            "durationMs": dur_ms,
            "detail": f"0 executed tests (ran={ran_count}, skipped={skipped_count})",
        }, 0
    return {"name": f"test:{rel}", "status": "pass", "durationMs": dur_ms}, executed


def _has_rsi_check(pb_bin: str, timeout_sec: int) -> bool:
    try:
        proc = subprocess.run(
            [pb_bin, "--help"],
            capture_output=True,
            text=True,
            timeout=min(30, timeout_sec),
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return "rsi-check" in f"{proc.stdout}\n{proc.stderr}"


def _as_strict_int(value: Any, default: int) -> int | None:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def collect_rsi_evidence(
    repo_root: Path,
    *,
    manifest_rel: str | None = None,
    test_files: Sequence[str] | None = None,
    python_bin: str | None = None,
    playbook_bin: str | None = None,
    tree: str | None = None,
    job_id: str | None = None,
    timeout_sec: int = 120,
) -> dict[str, Any]:
    """Run `playbook rsi-check --json` and declared tests, emitting a fail-closed receipt."""
    manifest_path = resolve_rsi_manifest_path(repo_root, manifest_rel)
    checks: list[dict[str, Any]] = []
    manifest: dict[str, Any] = {}
    manifest_ok = True
    try:
        parsed_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(parsed_manifest, dict):
            raise ValueError("RSI manifest root must be a JSON object")
        manifest = parsed_manifest
    except (OSError, ValueError) as exc:
        manifest_ok = False
        checks.append(
            {
                "name": "manifest",
                "status": "fail",
                "durationMs": 1,
                "detail": f"invalid RSI manifest: {exc}"[:240],
            }
        )

    parsed_tier = _as_strict_int(manifest.get("tier", 2), 2)
    tier: int = parsed_tier if isinstance(parsed_tier, int) and parsed_tier in (1, 2, 3) else 2
    if manifest_ok and parsed_tier not in (1, 2, 3):
        manifest_ok = False
        checks.append(
            {
                "name": "manifest",
                "status": "fail",
                "durationMs": 1,
                "detail": f"invalid manifest tier: {manifest.get('tier')!r}",
            }
        )
    regime = str(manifest.get("regime", "small-model"))
    eff_py = python_bin or sys.executable
    eff_pb = playbook_bin if playbook_bin is not None else shutil.which("playbook")

    layers_verified: list[str] = []
    anti_clean = False
    module_count = 0
    rsi_check_unproven = False
    rsi_check_ok = False

    if not eff_pb or not _has_rsi_check(eff_pb, timeout_sec):
        rsi_check_unproven = True
        checks.append(
            {
                "name": "rsi-check",
                "status": "unproven",
                "durationMs": 1,
                "detail": "playbook rsi-check unavailable",
            }
        )
    else:
        t0 = time.monotonic()
        try:
            proc = subprocess.run(
                [eff_pb, "-C", str(repo_root), "rsi-check", "--json"],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
            )
            rc = proc.returncode
            stdout = proc.stdout
            stderr = proc.stderr
        except subprocess.TimeoutExpired:
            rc, stdout, stderr = 1, "", f"playbook rsi-check timed out after {timeout_sec}s"
        except OSError as exc:
            rc, stdout, stderr = 1, "", str(exc)[:240]
        check_ms = max(1, round((time.monotonic() - t0) * 1000))
        payload: Any = None
        if stdout.strip():
            try:
                payload = json.loads(stdout)
            except json.JSONDecodeError:
                payload = None
        ev = payload.get("evaluation") if isinstance(payload, dict) else None
        ev_tier = _as_strict_int(ev.get("tier", tier), tier) if isinstance(ev, dict) else None
        ev_mods = _as_strict_int(ev.get("moduleCount", 0), 0) if isinstance(ev, dict) else None
        ev_layers = ev.get("layersVerified") if isinstance(ev, dict) else None
        if (
            rc == 0
            and isinstance(payload, dict)
            and payload.get("ok") is True
            and isinstance(ev, dict)
            and ev_tier in (1, 2, 3)
            and ev_mods is not None
            and ev_mods >= 0
            and (ev_layers is None or isinstance(ev_layers, list))
        ):
            tier = int(ev_tier)
            regime = str(ev.get("regime", regime))
            layers_verified = [str(lbl) for lbl in (ev_layers or [])]
            anti_clean = bool(ev.get("antiPlaybookClean", False))
            module_count = int(ev_mods)
            rsi_check_ok = True
            checks.append({"name": "rsi-check", "status": "pass", "durationMs": check_ms})
        else:
            detail = (stderr or stdout).strip().splitlines()
            checks.append(
                {
                    "name": "rsi-check",
                    "status": "fail",
                    "durationMs": check_ms,
                    "detail": (detail[-1] if detail else "playbook rsi-check failed or returned invalid JSON")[:240],
                }
            )

    if test_files is not None:
        declared_tests = list(test_files)
    else:
        raw_tests = manifest.get("tests")
        if raw_tests is None:
            declared_tests = []
        elif isinstance(raw_tests, list):
            declared_tests = [str(x) for x in raw_tests]
        else:
            declared_tests = []
            checks.append(
                {
                    "name": "manifest-tests",
                    "status": "fail",
                    "durationMs": 1,
                    "detail": "manifest.tests must be a list",
                }
            )
    tests_passed = 0
    for rel in declared_tests:
        target = repo_root / rel
        if not target.is_file():
            checks.append(
                {
                    "name": f"test:{rel}",
                    "status": "fail",
                    "durationMs": 1,
                    "detail": "test file missing",
                }
            )
            continue
        item, executed = _run_unittest_file(repo_root, rel, python_bin=eff_py, timeout_sec=timeout_sec)
        checks.append(item)
        tests_passed += executed

    has_fail = any(c["status"] == "fail" for c in checks)
    all_pass = manifest_ok and rsi_check_ok and not has_fail and tests_passed >= 1
    status = "fail" if has_fail else ("unproven" if rsi_check_unproven else ("pass" if all_pass else "fail"))
    eff_tree = tree if tree is not None else _head_tree_sha(repo_root)
    eff_job = job_id if job_id is not None else (os.environ.get("PLAYBOOK_EVIDENCE_JOB", "").strip() or None)
    receipt: dict[str, Any] = {
        "schema": EVIDENCE_SCHEMA,
        "section": "rsi",
        "status": status,
        "tree": eff_tree,
        "durationMs": max(1, sum(int(c["durationMs"]) for c in checks)),
        "checks": checks,
        "measurements": {
            "tier": tier,
            "regime": regime,
            "layersVerified": layers_verified,
            "antiPlaybookClean": anti_clean and rsi_check_ok and all_pass,
            "moduleCount": module_count,
            "testsPassed": tests_passed,
        },
    }
    if eff_job:
        receipt["jobId"] = eff_job
    return receipt


def write_rsi_evidence(
    repo_root: Path,
    receipt: dict[str, Any],
    *,
    out_dir: Path | None = None,
) -> Path:
    """Write `<out_dir>/rsi.json` honoring `PLAYBOOK_EVIDENCE_DIR` atomically."""
    if out_dir is not None:
        target_dir = out_dir
    else:
        env_dir = os.environ.get("PLAYBOOK_EVIDENCE_DIR", "").strip()
        target_dir = Path(env_dir) if env_dir else (repo_root / ".playbook" / "evidence")
    target_path = target_dir / "rsi.json"
    atomic_write_json(target_path, receipt)
    return target_path


def run_rsi_evidence_cli(repo_root: Path) -> int:
    """Collect and write the `rsi.json` evidence receipt; return 0 only on `pass`."""
    receipt = collect_rsi_evidence(repo_root)
    write_rsi_evidence(repo_root, receipt)
    return 0 if receipt["status"] == "pass" else 1
