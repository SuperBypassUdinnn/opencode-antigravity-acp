#!/usr/bin/env python3
"""check_source_hygiene.py - Zero-dependency static hygiene gate for src/."""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

RULES: list[tuple[str, re.Pattern[str], str]] = [
    ("no-as-any", re.compile(r"\bas\s+any\b"), "Avoid `as any`; use strict types or `unknown`."),
    ("no-ts-ignore", re.compile(r"@ts-ignore\b"), "Avoid `@ts-ignore`; fix the underlying type."),
    ("no-ts-expect-error", re.compile(r"@ts-expect-error\b"), "Avoid `@ts-expect-error`; fix the underlying type."),
    ("no-empty-catch", re.compile(r"\bcatch(?:\s*\([^)]*\))?\s*\{\s*\}"), "Avoid empty catch blocks; log or handle explicitly."),
    ("no-console-log", re.compile(r"\bconsole\.log\s*\("), "Avoid `console.log` in src/; use `createLogger`."),
]

SOURCE_SUFFIXES = {".ts", ".tsx"}


def scan_root(root: Path) -> list[str]:
    src_dir = root / "src"
    if not src_dir.is_dir():
        return []
    findings: list[str] = []
    for path in sorted(src_dir.rglob("*")):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        rel = path.relative_to(root)
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            for rule_id, pattern, hint in RULES:
                if pattern.search(line):
                    findings.append(f"{rel}:{lineno}: [{rule_id}] {hint} ({line.strip()})")
    return findings


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Check src/ for banned TypeScript and error-handling patterns."
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=Path("."),
        help="Repository root directory containing src/ (default: current directory).",
    )
    args = parser.parse_args()
    findings = scan_root(args.root)
    if findings:
        for item in findings:
            print(item, file=sys.stderr)
        print(f"\nSource hygiene check FAILED with {len(findings)} violation(s).", file=sys.stderr)
        return 1
    print("Source hygiene check PASSED (0 violations).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
