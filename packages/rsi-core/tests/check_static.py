#!/usr/bin/env python3
"""Static audit for `packages/rsi-core`: syntax, pure-stdlib imports, `__all__`, and dead code."""

from __future__ import annotations

import ast
from pathlib import Path
import sys

RSI_CORE_DIR = Path(__file__).resolve().parent.parent
PKG_DIR = RSI_CORE_DIR / "marscode_rsi"
TESTS_DIR = RSI_CORE_DIR / "tests"
ALLOWED_TOP_LEVEL = frozenset(sys.stdlib_module_names) | frozenset({"marscode_rsi"})


def _iter_py_files(*dirs: Path) -> list[Path]:
    files: list[Path] = []
    for base in dirs:
        files.extend(sorted(p for p in base.rglob("*.py") if "__pycache__" not in p.parts))
    return files


def _check_stdlib_imports(path: Path, tree: ast.AST) -> list[str]:
    errors: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".", 1)[0]
                if top not in ALLOWED_TOP_LEVEL:
                    errors.append(
                        f"{path.relative_to(RSI_CORE_DIR)}:{node.lineno}: non-stdlib import {alias.name!r}"
                    )
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            top = node.module.split(".", 1)[0]
            if top not in ALLOWED_TOP_LEVEL:
                errors.append(
                    f"{path.relative_to(RSI_CORE_DIR)}:{node.lineno}: non-stdlib import from {node.module!r}"
                )
    return errors


def _collect_refs(tree: ast.AST, *, skip_imports: bool) -> set[str]:
    refs: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            refs.add(node.id)
        elif isinstance(node, ast.Attribute):
            refs.add(node.attr)
        elif not skip_imports and isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    refs.add(alias.name)
    return refs


def _check_exports_and_dead_code(
    pkg_trees: dict[Path, ast.Module],
    test_trees: dict[Path, ast.Module],
) -> list[str]:
    errors: list[str] = []
    if str(RSI_CORE_DIR) not in sys.path:
        sys.path.insert(0, str(RSI_CORE_DIR))
    import marscode_rsi

    raw_all = getattr(marscode_rsi, "__all__", None)
    if not isinstance(raw_all, list) or not all(isinstance(name, str) for name in raw_all):
        return ["marscode_rsi/__init__.py: __all__ must be a list of strings"]
    exported = set(raw_all)
    for name in sorted(exported):
        if not hasattr(marscode_rsi, name):
            errors.append(f"marscode_rsi/__init__.py: __all__ entry {name!r} missing on module")

    refs: set[str] = set()
    init_path = PKG_DIR / "__init__.py"
    for path, tree in pkg_trees.items():
        refs.update(_collect_refs(tree, skip_imports=(path == init_path)))
    for tree in test_trees.values():
        refs.update(_collect_refs(tree, skip_imports=False))

    for path, tree in pkg_trees.items():
        if path == init_path:
            continue
        rel = path.relative_to(RSI_CORE_DIR)
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                name = node.name
                if name.startswith("__") and name.endswith("__"):
                    continue
                if name not in exported and name not in refs:
                    errors.append(f"{rel}:{node.lineno}: unused module-level definition {name!r}")
    return errors


def main() -> int:
    errors: list[str] = []
    pkg_trees: dict[Path, ast.Module] = {}
    test_trees: dict[Path, ast.Module] = {}

    for path in _iter_py_files(PKG_DIR, TESTS_DIR):
        source = path.read_text(encoding="utf-8")
        try:
            compile(source, str(path), "exec")
            tree = ast.parse(source, filename=str(path))
        except SyntaxError as exc:
            errors.append(f"{path.relative_to(RSI_CORE_DIR)}: syntax error: {exc}")
            continue
        if PKG_DIR in path.parents:
            pkg_trees[path] = tree
            errors.extend(_check_stdlib_imports(path, tree))
        else:
            test_trees[path] = tree

    errors.extend(_check_exports_and_dead_code(pkg_trees, test_trees))
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    print(f"check_static: ok ({len(pkg_trees)} package modules, {len(test_trees)} test files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
