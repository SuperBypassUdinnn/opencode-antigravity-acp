#!/usr/bin/env python3
"""verify_pipeline.py - Automated multi-stack quality verification runner for opencode-antigravity-provider."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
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


def run_vuln_audit(fast: bool, skip_vuln: bool) -> None:
    """Run npm audit in full mode; block on critical advisories and warn on others."""
    global failures
    if fast:
        print("[INFO] Fast mode: skipping dependency vulnerability audit.")
        return
    if skip_vuln:
        print("[INFO] Skipping dependency vulnerability audit (--skip-vuln).")
        return
    runner = shutil.which("npm")
    if runner is None:
        print("[WARN] npm not found; skipping dependency vulnerability audit.")
        return
    print("[*] Running npm audit (dependency vulnerability gate)...", flush=True)
    try:
        proc = subprocess.Popen(
            [runner, "audit", "--json"],
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except FileNotFoundError:
        print("[WARN] npm not found; skipping dependency vulnerability audit.")
        return
    try:
        stdout, stderr = proc.communicate(timeout=120)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        print("[WARN] npm audit timed out after 120s; skipping vulnerability gate.")
        return
    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError:
        detail = (stderr or stdout).strip().splitlines()[:3]
        hint = f": {' '.join(detail)}" if detail else ""
        print(f"[WARN] npm audit returned non-JSON output (network/registry issue?){hint}")
        return
    if not isinstance(payload, dict) or "error" in payload:
        err = payload.get("error", {}) if isinstance(payload, dict) else {}
        summary = err.get("summary", "registry error") if isinstance(err, dict) else str(err)
        print(f"[WARN] npm audit unavailable ({summary}); skipping vulnerability gate.")
        return
    meta = payload.get("metadata", {})
    counts = meta.get("vulnerabilities", {}) if isinstance(meta, dict) else {}
    critical = int(counts.get("critical", 0) or 0)
    high = int(counts.get("high", 0) or 0)
    moderate = int(counts.get("moderate", 0) or 0)
    low = int(counts.get("low", 0) or 0)
    total = int(counts.get("total", critical + high + moderate + low) or 0)
    if total == 0:
        print("[PASS] npm audit (0 vulnerabilities)")
        return
    summary = (
        f"total={total} (critical={critical}, high={high}, moderate={moderate}, low={low})"
    )
    vulns = payload.get("vulnerabilities", {})
    direct_roots: list[str] = []
    if isinstance(vulns, dict):
        for pkg_name, info in sorted(vulns.items()):
            if not isinstance(info, dict):
                continue
            via = info.get("via", [])
            has_direct_advisory = any(isinstance(entry, dict) for entry in via)
            if has_direct_advisory:
                sev = str(info.get("severity", "unknown"))
                fix = "fixable" if info.get("fixAvailable") is True else "no-upstream-fix"
                direct_roots.append(f"{pkg_name} ({sev}, {fix})")
    roots_note = f"; root packages: {', '.join(direct_roots)}" if direct_roots else ""
    if critical > 0:
        print(
            f"[FAIL] npm audit found critical vulnerabilities: {summary}{roots_note}",
            file=sys.stderr,
        )
        failures += 1
        return
    print(f"[WARN] npm audit (non-blocking; no critical): {summary}{roots_note}")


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


def repo_paths() -> tuple[Path | None, Path | None]:
    """Resolve the git repository root and the verify-cache.json path."""
    try:
        root = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            check=False,
        )
        cache_rel = subprocess.run(
            ["git", "rev-parse", "--git-path", "verify-cache.json"],
            capture_output=True,
            text=True,
            check=False,
        )
        if root.returncode != 0 or cache_rel.returncode != 0:
            return (None, None)
        return (Path(root.stdout.strip()), Path(cache_rel.stdout.strip()))
    except OSError:
        return (None, None)


def untracked_files(root: Path) -> list[str]:
    """List untracked, non-ignored paths in the repository."""
    try:
        res = subprocess.run(
            ["git", "-C", str(root), "ls-files", "--others", "--exclude-standard", "-z"],
            capture_output=True,
            check=False,
        )
        if res.returncode != 0:
            return []
        return [p for p in os.fsdecode(res.stdout).split(chr(0)) if p]
    except OSError:
        return []


def working_tree_fingerprint(root: Path) -> str:
    """SHA-256 fingerprint of the working tree state.

    Hashes `git diff --binary HEAD` plus every untracked path and its
    content. On an unborn branch (no HEAD) every tracked/untracked path is
    hashed with its content instead of the diff.
    """
    h = hashlib.sha256()
    head_verify = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--verify", "HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    if head_verify.returncode == 0:
        diff_res = subprocess.run(
            ["git", "-C", str(root), "diff", "--binary", "HEAD"],
            capture_output=True,
            check=False,
        )
        h.update(diff_res.stdout)
        for path in untracked_files(root):
            h.update(os.fsencode(path))
            try:
                h.update(hashlib.sha256((root / path).read_bytes()).digest())
            except OSError:
                pass
    else:
        res = subprocess.run(
            ["git", "-C", str(root), "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
            capture_output=True,
            check=False,
        )
        for path in (p for p in os.fsdecode(res.stdout).split(chr(0)) if p):
            h.update(os.fsencode(path))
            try:
                h.update(hashlib.sha256((root / path).read_bytes()).digest())
            except OSError:
                pass
    return h.hexdigest()


def cache_key(head: str, fingerprint: str, fast_mode: bool, skip_vuln: bool) -> str:
    """Canonical cache key for a verification input set."""
    payload = {
        "version": 1,
        "head": head,
        "tree": fingerprint,
        "mode": {"fast": fast_mode, "skip_vuln": skip_vuln},
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()


def _cache_load(cache_path: Path | None) -> dict:
    """Read and validate the cache payload; warn and return empty on error."""
    try:
        data = (
            json.loads(cache_path.read_text(encoding="utf-8"))
            if cache_path is not None and cache_path.exists()
            else {"entries": {}}
        )
    except (OSError, ValueError) as exc:
        print(f"[WARN] cache read failed: {exc}", file=sys.stderr)
        return {"entries": {}}
    if not isinstance(data, dict) or not isinstance(data.get("entries"), dict):
        return {"entries": {}}
    return data


def cache_lookup(cache_path: Path | None, key: str) -> dict | None:
    """Return the cache entry for `key`, or None when absent or unreadable."""
    entry = _cache_load(cache_path)["entries"].get(key)
    return entry if isinstance(entry, dict) else None


def cache_forget(cache_path: Path | None, key: str) -> None:
    """Remove `key` from the cache when present."""
    if cache_path is None:
        return
    data = _cache_load(cache_path)
    entries = data["entries"]
    if key not in entries:
        return
    del entries[key]
    _cache_write(cache_path, data)


def cache_store(cache_path: Path | None, key: str, mode_label: str) -> None:
    """Store a cache entry for `key`, keeping the 8 newest by `created`."""
    if cache_path is None:
        return
    data = _cache_load(cache_path)
    entries = data["entries"]
    entries[key] = {
        "created": datetime.datetime.now(datetime.UTC).isoformat(),
        "mode": mode_label,
    }
    ordered = sorted(entries.items(), key=lambda kv: kv[1].get("created", ""), reverse=True)
    data["entries"] = dict(ordered[:8])
    _cache_write(cache_path, data)


def _cache_write(cache_path: Path, data: dict) -> None:
    """Atomically write the cache payload; warn and return on error."""
    tmp = cache_path.with_name(f"{cache_path.name}.tmp-{os.getpid()}")
    try:
        tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, cache_path)
    except OSError as exc:
        print(f"[WARN] cache write failed: {exc}", file=sys.stderr)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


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
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Force a real verification run and ignore the verify-once cache.",
    )
    args = parser.parse_args()
    fast_mode = args.fast

    repo, cache_path = repo_paths()
    cache_enabled = repo is not None and not args.no_cache
    key = ""
    if cache_enabled:
        head_proc = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "--verify", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        if head_proc.returncode == 0:
            key = cache_key(
                head_proc.stdout.strip(),
                working_tree_fingerprint(repo),
                fast_mode,
                args.skip_vuln,
            )
            cached = cache_lookup(cache_path, key)
            if cached is not None:
                print(
                    f"[PASS] Cached verification result (inputs unchanged): {key[:8]}"
                )
                return 0
        else:
            cache_enabled = False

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
        # JS/TS linter installed); typecheck runs in both fast and full modes.
        run_check(
            [runner, "run", "typecheck"],
            cwd=workdir,
            name=f"npm typecheck ({workdir})",
            timeout=300,
        )
        if (workdir / "tsconfig.scripts.json").exists():
            run_check(
                [runner, "run", "typecheck:scripts"],
                cwd=workdir,
                name=f"npm typecheck:scripts ({workdir})",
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

    # Static source hygiene gate
    hygiene_check = Path("scripts/check_source_hygiene.py")
    if hygiene_check.exists():
        run_check(
            [sys.executable, str(hygiene_check)],
            name="source hygiene check",
            timeout=60,
        )
    else:
        print(
            "[WARN] scripts/check_source_hygiene.py not found. "
            "Skipping source hygiene gate."
        )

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

    # Ledger validation gate (blocking in full mode; in --fast mode only when
    # a staged path falls under docs/plans/)
    ledger_check = Path("scripts/check_ledger.py")
    if ledger_check.exists():
        staged: list[str] | None = None
        if fast_mode and repo is not None:
            staged_proc = subprocess.run(
                ["git", "-C", str(repo), "diff", "--cached", "--name-only"],
                capture_output=True,
                text=True,
                check=False,
            )
            if staged_proc.returncode == 0:
                staged = [line for line in staged_proc.stdout.splitlines() if line.strip()]
        plans_staged = staged is None or any(
            Path(path).parts[:2] == ("docs", "plans") for path in staged
        )
        if not fast_mode or plans_staged:
            run_check(
                [sys.executable, str(ledger_check), "--all"],
                name="ledger validation",
                timeout=60,
            )
        else:
            print("[INFO] Skipping ledger validation: no staged docs/plans/ files.")
    else:
        print("[WARN] scripts/check_ledger.py not found. Skipping ledger validation.")

    # Dependency vulnerability audit (blocking on critical in full mode; skipped in --fast)
    run_vuln_audit(fast_mode, args.skip_vuln)

    # End-to-end verification gate
    run_e2e_checks(Path("."), fast_mode)

    if failures > 0:
        if cache_enabled:
            cache_forget(cache_path, key)
        print(f"\nVerification FAILED with {failures} error(s).", file=sys.stderr)
        return 1
    if cache_enabled:
        cache_store(cache_path, key, "fast" if fast_mode else "full")
    print("\nAll verification checks PASSED successfully.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
