#!/usr/bin/env python3
"""Static audit for `packages/rsi-core`: syntax, pure-stdlib imports, and §13.2/§13.3 reachability."""

from __future__ import annotations

import ast
from collections import deque
from collections.abc import Callable
from pathlib import Path
import re
import subprocess
import sys
import time

RSI_CORE_DIR = Path(__file__).resolve().parent.parent
PKG_DIR = RSI_CORE_DIR / "marscode_rsi"
TESTS_DIR = RSI_CORE_DIR / "tests"
STAGED_AGE_DAYS = 14
_ISSUE_MARKER_RE = re.compile(r"(?:#\s*(?:staged|deadcode)\s*:\s*#|TODO\(#)(\d+)", re.IGNORECASE)


def _iter_py_files(base: Path) -> list[Path]:
    return sorted(p for p in base.rglob("*.py") if "__pycache__" not in p.parts)


def _default_file_age_days(path: Path) -> float | None:
    try:
        shallow = subprocess.run(
            ["git", "-C", str(path.parent), "rev-parse", "--is-shallow-repository"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if shallow.returncode != 0 or shallow.stdout.strip() == "true":
            return None
        proc = subprocess.run(
            ["git", "-C", str(path.parent), "log", "--diff-filter=A", "--format=%ct", "-1", "--", path.name],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    stamp = proc.stdout.strip()
    if proc.returncode != 0 or not stamp.isdigit():
        return None
    return max(0.0, (time.time() - int(stamp)) / 86400.0)


def _default_issue_is_open(issue_num: int) -> bool:
    try:
        proc = subprocess.run(
            ["gh", "issue", "view", str(issue_num), "--json", "state", "-q", ".state"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return proc.returncode == 0 and proc.stdout.strip() == "OPEN"


def _check_stdlib_imports(path: Path, root_dir: Path, pkg_name: str, tree: ast.AST) -> list[str]:
    allowed = frozenset(sys.stdlib_module_names) | frozenset({pkg_name})
    errors: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".", 1)[0]
                if top not in allowed:
                    errors.append(
                        f"{path.relative_to(root_dir)}:{node.lineno}: non-stdlib import {alias.name!r}"
                    )
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            top = node.module.split(".", 1)[0]
            if top not in allowed:
                errors.append(
                    f"{path.relative_to(root_dir)}:{node.lineno}: non-stdlib import from {node.module!r}"
                )
    return errors


def _collect_defs_and_imports(
    tree: ast.Module,
    mod_names: set[str],
    pkg_name: str,
) -> tuple[dict[str, ast.AST], dict[str, tuple[str, str]], dict[str, str]]:
    defs: dict[str, ast.AST] = {}
    sym_imports: dict[str, tuple[str, str]] = {}
    mod_imports: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if not (node.name.startswith("__") and node.name.endswith("__")):
                defs[node.name] = node
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and not (
                    target.id.startswith("__") and target.id.endswith("__")
                ):
                    defs[target.id] = node
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
            if not (name.startswith("__") and name.endswith("__")):
                defs[name] = node
        elif isinstance(node, ast.ImportFrom):
            if node.level == 1 and node.module in mod_names:
                for alias in node.names:
                    if alias.name != "*":
                        sym_imports[alias.asname or alias.name] = (node.module, alias.name)
            elif node.level == 1 and node.module is None:
                for alias in node.names:
                    if alias.name in mod_names:
                        mod_imports[alias.asname or alias.name] = alias.name
            elif node.level == 0 and node.module and node.module.startswith(f"{pkg_name}."):
                sub = node.module.split(".", 1)[1]
                if sub in mod_names:
                    for alias in node.names:
                        if alias.name != "*":
                            sym_imports[alias.asname or alias.name] = (sub, alias.name)
    return defs, sym_imports, mod_imports


def _collect_edges(
    mod: str,
    def_name: str,
    def_node: ast.AST,
    local_defs: dict[str, ast.AST],
    sym_imports: dict[str, tuple[str, str]],
    mod_imports: dict[str, str],
    mod_names: set[str],
    pkg_name: str,
) -> set[tuple[str, str]]:
    edges: set[tuple[str, str]] = set()
    local_sym_imports = dict(sym_imports)
    roots: list[ast.AST] = []
    if isinstance(def_node, ast.Assign):
        if def_node.value is not None:
            roots.append(def_node.value)
    elif isinstance(def_node, ast.AnnAssign):
        if def_node.value is not None:
            roots.append(def_node.value)
        roots.append(def_node.annotation)
    else:
        roots.append(def_node)
    for root in roots:
        for node in ast.walk(root):
            if isinstance(node, ast.ImportFrom) and node.level == 1 and node.module in mod_names:
                for alias in node.names:
                    if alias.name != "*":
                        local_sym_imports[alias.asname or alias.name] = (node.module, alias.name)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                if node.module.startswith(f"{pkg_name}."):
                    sub = node.module.split(".", 1)[1]
                    if sub in mod_names:
                        for alias in node.names:
                            if alias.name != "*":
                                local_sym_imports[alias.asname or alias.name] = (sub, alias.name)
    for root in roots:
        for node in ast.walk(root):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                ident = node.id
                if ident != def_name and ident in local_defs:
                    edges.add((mod, ident))
                elif ident in local_sym_imports:
                    edges.add(local_sym_imports[ident])
            elif (
                isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Name)
                and node.value.id in mod_imports
            ):
                edges.add((mod_imports[node.value.id], node.attr))
    return edges


def _extract_all(init_tree: ast.Module) -> list[str] | None:
    for node in init_tree.body:
        target_name: str | None = None
        value: ast.expr | None = None
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            if isinstance(node.targets[0], ast.Name):
                target_name = node.targets[0].id
                value = node.value
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            target_name = node.target.id
            value = node.value
        if target_name == "__all__" and isinstance(value, (ast.List, ast.Tuple)):
            out: list[str] = []
            for elt in value.elts:
                if not isinstance(elt, ast.Constant) or not isinstance(elt.value, str):
                    return None
                out.append(elt.value)
            return out
    return None


def _is_staged_module_exempt(
    path: Path,
    source: str,
    file_age_days_fn: Callable[[Path], float | None],
    issue_is_open_fn: Callable[[int], bool],
) -> tuple[bool, str]:
    markers = [int(m) for m in _ISSUE_MARKER_RE.findall(source)]
    if markers:
        if any(issue_is_open_fn(num) for num in markers):
            return True, ""
        return False, f"unreferenced module (issue(s) {markers} not open)"
    age_days = file_age_days_fn(path)
    if age_days is not None and age_days < STAGED_AGE_DAYS:
        return True, ""
    return False, f"unreferenced module (age_days={age_days}, no open issue)"


def audit_package(
    pkg_dir: Path,
    tests_dir: Path | None = None,
    *,
    file_age_days_fn: Callable[[Path], float | None] = _default_file_age_days,
    issue_is_open_fn: Callable[[int], bool] = _default_issue_is_open,
) -> list[str]:
    """Audit package syntax, pure-stdlib imports, and `__all__`-anchored reachability."""
    errors: list[str] = []
    root_dir = pkg_dir.parent
    pkg_name = pkg_dir.name
    pkg_paths: dict[str, Path] = {}
    pkg_trees: dict[str, ast.Module] = {}
    pkg_sources: dict[str, str] = {}

    for path in _iter_py_files(pkg_dir):
        source = path.read_text(encoding="utf-8")
        try:
            compile(source, str(path), "exec")
            tree = ast.parse(source, filename=str(path))
        except SyntaxError as exc:
            errors.append(f"{path.relative_to(root_dir)}: syntax error: {exc}")
            continue
        stem = path.stem
        pkg_paths[stem] = path
        pkg_trees[stem] = tree
        pkg_sources[stem] = source
        errors.extend(_check_stdlib_imports(path, root_dir, pkg_name, tree))

    if tests_dir is not None and tests_dir.is_dir():
        for path in _iter_py_files(tests_dir):
            source = path.read_text(encoding="utf-8")
            try:
                compile(source, str(path), "exec")
                ast.parse(source, filename=str(path))
            except SyntaxError as exc:
                errors.append(f"{path.relative_to(root_dir)}: syntax error: {exc}")

    if "__init__" not in pkg_trees:
        return [*errors, f"{pkg_dir.relative_to(root_dir)}: missing __init__.py"]
    mod_names = set(pkg_trees.keys()) - {"__init__"}
    init_all = _extract_all(pkg_trees["__init__"])
    if init_all is None:
        return [*errors, f"{pkg_name}/__init__.py: __all__ must be a literal list of strings"]

    _, init_syms, init_mods = _collect_defs_and_imports(pkg_trees["__init__"], mod_names, pkg_name)
    all_defs: dict[str, dict[str, ast.AST]] = {}
    all_sym_imports: dict[str, dict[str, tuple[str, str]]] = {}
    all_mod_imports: dict[str, dict[str, str]] = {}
    for mod in sorted(mod_names):
        defs, syms, mods = _collect_defs_and_imports(pkg_trees[mod], mod_names, pkg_name)
        all_defs[mod] = defs
        all_sym_imports[mod] = syms
        all_mod_imports[mod] = mods

    init_local_names: set[str] = set()
    for node in pkg_trees["__init__"].body:
        if isinstance(node, ast.Assign):
            init_local_names.update(t.id for t in node.targets if isinstance(t, ast.Name))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            init_local_names.add(node.target.id)

    queue: deque[tuple[str, str]] = deque()
    for name in init_all:
        if name in init_syms:
            mod, orig = init_syms[name]
            if orig in all_defs.get(mod, {}):
                queue.append((mod, orig))
            else:
                errors.append(f"{pkg_name}/__init__.py: __all__ target {mod}.{orig} not defined")
        elif name in init_mods or name in init_local_names:
            continue
        else:
            errors.append(f"{pkg_name}/__init__.py: __all__ entry {name!r} not bound")

    reachable: set[tuple[str, str]] = set()
    while queue:
        node_key = queue.popleft()
        if node_key in reachable:
            continue
        reachable.add(node_key)
        mod, sym = node_key
        def_node = all_defs.get(mod, {}).get(sym)
        if def_node is None:
            continue
        edges = _collect_edges(
            mod,
            sym,
            def_node,
            all_defs[mod],
            all_sym_imports[mod],
            all_mod_imports[mod],
            mod_names,
            pkg_name,
        )
        for edge in edges:
            if edge not in reachable:
                queue.append(edge)

    reachable_modules = {mod for mod, _ in reachable}
    for mod in sorted(mod_names):
        rel = pkg_paths[mod].relative_to(root_dir)
        if mod not in reachable_modules:
            exempt, why = _is_staged_module_exempt(
                pkg_paths[mod], pkg_sources[mod], file_age_days_fn, issue_is_open_fn
            )
            if not exempt:
                errors.append(f"{rel}: {why}")
            continue
        for def_name, def_node in all_defs[mod].items():
            if (mod, def_name) not in reachable:
                line = getattr(def_node, "lineno", 1)
                errors.append(f"{rel}:{line}: unreachable definition {def_name!r} from __all__")
    return errors


def main() -> int:
    errors = audit_package(PKG_DIR, TESTS_DIR)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    pkg_count = len(_iter_py_files(PKG_DIR))
    test_count = len(_iter_py_files(TESTS_DIR))
    print(f"check_static: ok ({pkg_count} package modules, {test_count} test files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
