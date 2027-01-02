#!/usr/bin/env python3
"""check_ledger.py - Validate SDD ledger files.

Validates the header line, wave-check lines, and task lines of one or more
SDD ledger files. Exit 0 when every ledger is valid, 1 otherwise.

Ledger shapes:
  header:  # SDD ledger — plan: <relative plan path>
  wave:    - Wave <W>: wave-check PASS|FAIL | cmd="<cmd>" | evidence=<paths>
  task:    - Task <N>: runtime_verified=yes|no | verdict=PASS|WAIVED | controller_check=<summary> | evidence=<paths> | model=<value>
  ruling:  Ruling: <what>; <why>; <cost if wrong>

Usage:
  python3 scripts/check_ledger.py <path>...
  python3 scripts/check_ledger.py --all
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HEADER_PREFIX = "# SDD ledger — plan: "
HEADER_FORMAT = "# SDD ledger — plan: <relative plan path>"
TASK_KEYS = ("runtime_verified", "verdict", "controller_check", "model")
TASK_ALLOWED_VALUES = json.loads(
    '{"runtime_verified": ["yes", "no"], "verdict": ["PASS", "WAIVED"]}'
)
WAVE_RE = re.compile(
    r"^- (?:Wave [^:\s]+:|\*\*Wave [^:\s]+(?: \([^)]+\))?:\*\*)\s+"
    r'wave-check (?:PASS|FAIL) \| cmd="[^"]+" \| evidence=\S.*$'
)
TASK_RE = re.compile(r"^- Task ([0-9]+):\s*(.+)$")
KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def discover_ledgers() -> list[Path]:
    plans = Path("docs") / "plans"
    if not plans.is_dir():
        return []
    return sorted(
        path
        for path in plans.glob("*-ledger.md")
        if path.is_file() and "archive" not in path.relative_to(plans).parts
    )


def validate_task_line(line: str) -> str | None:
    match = TASK_RE.match(line)
    if match is None:
        return "malformed task line"
    fields: dict[str, str] = {}
    for segment in match.group(2).split("|"):
        segment = segment.strip()
        if not segment:
            return "malformed task line (empty field)"
        if segment.startswith("Ruling:"):
            continue
        key, sep, value = segment.partition("=")
        key = key.strip()
        value = value.strip()
        if sep == "" or not KEY_RE.match(key) or not value:
            return f"malformed task field: {segment!r}"
        fields[key] = value
    missing = [key for key in TASK_KEYS if key not in fields]
    if missing:
        return "task line missing required field(s): " + ", ".join(missing)
    for key, choices in TASK_ALLOWED_VALUES.items():
        if fields[key] not in choices:
            return f"invalid {key}={fields[key]!r}; expected one of " + ", ".join(
                choices
            )
    if fields["verdict"] == "WAIVED" and "Ruling:" not in line:
        return "verdict=WAIVED requires Ruling: in the same line"
    return None


def validate_ledger(path: Path) -> list[str]:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return [f"{path}: cannot read ledger: {exc}"]
    if not text.strip():
        return [f"{path}: empty ledger"]
    lines = text.splitlines()
    errors: list[str] = []
    header = lines[0]
    rest = header[len(HEADER_PREFIX) :] if header.startswith(HEADER_PREFIX) else ""
    if not header.startswith(HEADER_PREFIX) or not rest.strip():
        errors.append(f"{path}: line 1: header must be {HEADER_FORMAT!r}")
    for number, line in enumerate(lines[1:], start=2):
        if not line.strip():
            continue
        if WAVE_RE.match(line):
            continue
        if line.startswith("- Task"):
            problem = validate_task_line(line)
            if problem is None:
                continue
            errors.append(f"{path}: line {number}: {problem}")
        # All other lines (markdown tables, prose, standalone "Ruling:" lines,
        # fix-round notes, non-task bullets) are ignored: the validator's scope
        # is line-1 header, wave lines, and task lines only.
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="check_ledger.py",
        description="Validate SDD ledger files.",
    )
    parser.add_argument(
        "paths", nargs="*", metavar="PATH", help="ledger file(s) to validate"
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="validate docs/plans/*-ledger.md outside archive/",
    )
    args = parser.parse_args(argv)
    if args.all and args.paths:
        print("ERROR: pass either ledger paths or --all, not both.", file=sys.stderr)
        return 1
    if not args.all and not args.paths:
        print("ERROR: pass at least one ledger path or --all.", file=sys.stderr)
        return 1
    targets = discover_ledgers() if args.all else [Path(p) for p in args.paths]
    errors: list[str] = []
    for target in targets:
        errors.extend(validate_ledger(target))
    if errors:
        for error in errors:
            print(f"FAIL {error}", file=sys.stderr)
        return 1
    print(f"OK: {len(targets)} ledger(s) valid.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
