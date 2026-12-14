#!/usr/bin/env python3
"""verify_pipeline.py - Automated multi-stack quality verification runner for opencode-antigravity-auth."""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

failures = 0


def run_check(
    cmd: list[str], cwd: Path | None = None, name: str = "", timeout: int | None = None
) -> bool:
    global failures
    label = name or " ".join(cmd)
    cwd_str = str(cwd) if cwd else "."
    print(f"[*] Running {label} in {cwd_str}...", flush=True)
    try:
        proc = subprocess.Popen(
            cmd, cwd=cwd, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
    except FileNotFoundError:
        print(f"[WARN] Command {cmd[0]} not found. Skipping {label}.")
        return True
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        if timeout is None:
            limit_str = "unbounded"
        else:
            limit_str = f"{timeout}s"
        print(f"[FAIL] {label} timed out after {limit_str}", file=sys.stderr)
        failures += 1
        return False
    res = subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    if res.returncode != 0:
        print(f"[FAIL] {label} failed with code {res.returncode}:", file=sys.stderr)
        if res.stdout:
            print(res.stdout, file=sys.stderr)
        if res.stderr:
            print(res.stderr, file=sys.stderr)
        failures += 1
        return False
    else:
        print(f"[PASS] {label}")
        return True


def warn_dead_code_skip(tool: str) -> None:
    print(f"[WARN] {tool} not found; install it to activate the dead-code gate.")


def report_dead_code(label: str, findings: list[str], block: bool) -> None:
    # Report dead-code findings: block (count a failure) in full mode, warn in --fast.
    global failures
    if not findings:
        print(f"[PASS] {label}")
        return
    if block:
        print(f"[FAIL] Dead-code findings in {label} (blocking):", file=sys.stderr)
        for line in findings:
            print(line, file=sys.stderr)
        failures += 1
    else:
        print(f"[WARN] Dead-code findings in {label} (warning only in --fast):")
        for line in findings:
            print(line)


def run_dead_code(
    cmd: list[str],
    cwd: Path | None = None,
    name: str = "",
    block: bool = False,
    timeout: int | None = None,
) -> None:
    # Run a dead-code analyzer; findings block in full mode, warn in --fast.
    label = name or " ".join(cmd)
    print(f"[*] Dead-code scan: {label}...", flush=True)
    try:
        proc = subprocess.Popen(
            cmd, cwd=cwd, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
    except FileNotFoundError:
        warn_dead_code_skip(cmd[0])
        return
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        if timeout is None:
            limit_str = "unbounded"
        else:
            limit_str = f"{timeout}s"
        print(f"[FAIL] {label} timed out after {limit_str}", file=sys.stderr)
        global failures
        failures += 1
        return
    res = subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)
    if res.returncode == 0:
        print(f"[PASS] {label}")
        return
    output = (res.stdout or "") + (res.stderr or "")
    report_dead_code(label, output.splitlines(), block)


def run_e2e_checks(root: Path, fast: bool) -> None:
    if fast:
        print("[INFO] Fast mode: skipping E2E suite.")
        return
    skip_parts = {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        ".dart_tool",
        "build",
        "dist",
    }
    ran = False

    e2e_dirs = sorted(
        p
        for pattern in ("tests/e2e", "*/tests/e2e")
        for p in root.glob(pattern)
        if p.is_dir()
        and not any(part in skip_parts for part in p.relative_to(root).parts)
    )
    for e2e_dir in e2e_dirs:
        has_py_tests = any(
            f.is_file()
            and not any(part in skip_parts for part in f.relative_to(e2e_dir).parts)
            for pattern in ("**/test_*.py", "**/*_test.py")
            for f in e2e_dir.glob(pattern)
        )
        if not has_py_tests:
            rel_e2e = e2e_dir.relative_to(root).as_posix()
            print(f"[INFO] {rel_e2e}/ has no Python tests; skipping pytest E2E run.")
            continue
        pkg_root = e2e_dir.parent.parent
        label = "e2e pytest"
        if pkg_root != root:
            label = f"e2e pytest ({pkg_root})"
        run_check(
            [sys.executable, "-m", "pytest", "tests/e2e", "-q"],
            cwd=pkg_root,
            name=label,
        )
        ran = True

    pw_configs = sorted(
        p
        for pattern in ("playwright.config.*", "*/playwright.config.*")
        for p in root.glob(pattern)
        if p.is_file()
        and not any(part in skip_parts for part in p.relative_to(root).parts)
    )
    seen_pw_dirs: set[Path] = set()
    for cfg in pw_configs:
        pkg_root = cfg.parent
        if pkg_root in seen_pw_dirs:
            continue
        seen_pw_dirs.add(pkg_root)
        label = "e2e playwright"
        if pkg_root != root:
            label = f"e2e playwright ({pkg_root})"
        run_check(["npx", "playwright", "test"], cwd=pkg_root, name=label)
        ran = True

    e2e_script = root / "scripts" / "e2e_test.sh"
    if e2e_script.is_file():
        run_check(["bash", "scripts/e2e_test.sh"], cwd=root, name="e2e script")
        ran = True

    if not ran:
        print("[INFO] No E2E suite detected; skipping.")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Automated quality verification pipeline."
    )
    parser.add_argument(
        "--fast", action="store_true", help="Fast iteration mode (skips heavy suites)"
    )
    parser.add_argument(
        "--skip-vuln", action="store_true", help="Skip vulnerability scanning"
    )
    args = parser.parse_args()
    fast_mode = args.fast

    # TypeScript / Node checks
    pkg_files = [
        p
        for p in Path(".").glob("**/package.json")
        if "node_modules" not in p.parts and ".git" not in p.parts
    ]
    for pkg in pkg_files:
        workdir = pkg.parent
        # npm-first selection: npm runs the package's declared test script
        # (vitest run); bun only as a fallback when npm is missing.
        runner = "npm" if shutil.which("npm") else "bun"
        if not fast_mode:
            run_check([runner, "test"], cwd=workdir, name=f"npm test ({workdir})", timeout=900)
        # This repository standardizes on tsc --noEmit as the static gate (no
        # linter configured); typecheck runs in both fast and full modes.
        run_check(
            [runner, "run", "typecheck"],
            cwd=workdir,
            name=f"npm typecheck ({workdir})",
            timeout=300,
        )

    # TypeScript/Node dead-code gate (knip: unused exports & declarations; scope the
    # gate via ignorePatterns in knip.json with rationale comments)
    ts_pkgs = [
        p.parent
        for p in Path(".").glob("**/package.json")
        if "node_modules" not in p.parts and ".git" not in p.parts
    ]
    knip_ran = False
    for tdir in ts_pkgs:
        if (tdir / "node_modules" / ".bin" / "knip").exists() or shutil.which("knip"):
            run_dead_code(
                ["npx", "knip"],
                cwd=tdir,
                name=f"knip ({tdir})",
                block=not fast_mode,
                timeout=300,
            )
            knip_ran = True
        elif not fast_mode and shutil.which("npx"):
            # Full mode (CI) installs the tool explicitly so the gate can block
            run_dead_code(
                ["npx", "--yes", "knip"],
                cwd=tdir,
                name=f"knip ({tdir})",
                block=not fast_mode,
                timeout=300,
            )
            knip_ran = True
    if ts_pkgs and not knip_ran:
        warn_dead_code_skip("knip")

    # Documentation consistency gate
    doc_check = Path("scripts/doc_drift_check.py")
    if doc_check.exists():
        run_check(
            [sys.executable, str(doc_check), "--check"],
            name="doc drift check",
            timeout=120,
        )
    else:
        print(
            "[WARN] scripts/doc_drift_check.py not found. "
            "Skipping documentation drift gate."
        )

    # End-to-end verification gate
    run_e2e_checks(Path("."), fast_mode)

    if failures > 0:
        print(f"\nVerification FAILED with {failures} error(s).", file=sys.stderr)
        return 1
    print("\nAll verification checks PASSED successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
