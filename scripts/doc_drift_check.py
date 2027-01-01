#!/usr/bin/env python3
"""doc_drift_check.py - Documentation freshness, contract, link, and parity gate.

Purpose:
    Keep governing documentation synchronized with real code boundaries by
    evaluating docs/contracts/doc-contracts.json without forcing routine
    bugfixes or refactors to touch docs/ARCHITECTURE.md.

Data & Logic Flow:
    1. Resolve the repository root and load the contract map (fail-closed).
    2. Scan each contract's doc paths for prohibitedStaleReferences (blocking).
    3. Verify relative internal Markdown links across linkCheckDocs (blocking).
    4. Run any deterministic parityCheck (e.g. settings-registry keys vs docs/SETTINGS.md; blocking).
    5. Check staged code changes against narrow boundary contracts:
       severity="block" fails --check, severity="warn" reports advisory only.
       Git commit timestamp lag runs only when checkTimestamp=true on a contract.

Key Components:
    resolve_repo_root, expand_doc_paths, scan_stale_references, check_doc_links,
    check_settings_registry_parity, detect_drift, format_report, main
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

DEFAULT_CONFIG = Path("docs") / "contracts" / "doc-contracts.json"
DRIFT_TOLERANCE_SECONDS = 60
MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)(?:\s+[\"'][^\"']*[\"'])?\)")
FENCE_RE = re.compile(r"^(`{3,}|~{3,})")
INLINE_CODE_RE = re.compile(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)")
SETTINGS_KEY_RE = re.compile(r'^\s*key:\s*"([^"]+)"', re.MULTILINE)
TABLE_KEY_RE = re.compile(r"^\|\s*`([^`]+)`\s*\|", re.MULTILINE)


def resolve_repo_root(start: Path) -> Path:
    try:
        res = subprocess.run(
            ["git", "-C", str(start), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            return Path(res.stdout.strip())
    except OSError:
        pass
    return start


def git_output(repo_root: Path, args: list[str]) -> str:
    try:
        res = subprocess.run(
            ["git", "-C", str(repo_root), *args],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0:
            return res.stdout
    except OSError:
        pass
    return ""


def last_commit_time(
    repo_root: Path, spec: str, exclude_paths: list[str]
) -> int | None:
    pathspecs = [spec, *(f":(exclude){pattern}" for pattern in exclude_paths)]
    out = git_output(repo_root, ["log", "-1", "--format=%ct", "--", *pathspecs]).strip()
    return int(out) if out.isdigit() else None


def staged_paths(repo_root: Path) -> list[str]:
    out = git_output(
        repo_root,
        ["diff", "--cached", "--name-only", "--diff-filter=ACMR"],
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def path_matches(path: str, pattern: str) -> bool:
    pat = pattern.rstrip("/")
    if pat.endswith("/**"):
        prefix = pat[:-3]
        return path == prefix or path.startswith(prefix + "/")
    if any(ch in pat for ch in "*?["):
        return fnmatch.fnmatch(path, pat)
    return path == pat or path.startswith(pat + "/")


def matches_any(path: str, patterns: list[str]) -> bool:
    return any(path_matches(path, pattern) for pattern in patterns)


def expand_doc_paths(repo_root: Path, patterns: list[str]) -> list[str]:
    seen: set[str] = set()
    expanded: list[str] = []
    for pattern in patterns:
        if any(ch in pattern for ch in "*?["):
            for match in sorted(repo_root.glob(pattern)):
                if match.is_file():
                    rel = match.relative_to(repo_root).as_posix()
                    if rel not in seen:
                        seen.add(rel)
                        expanded.append(rel)
        else:
            candidate = repo_root / pattern
            if candidate.is_file() and pattern not in seen:
                seen.add(pattern)
                expanded.append(pattern)
    return expanded


def scan_stale_references(
    repo_root: Path, contract: dict[str, Any]
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    patterns = contract.get("prohibitedStaleReferences", []) or []
    if not patterns:
        return findings
    for rel in expand_doc_paths(repo_root, contract.get("docPaths", []) or []):
        doc_path = repo_root / rel
        try:
            content = doc_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        matched = [pattern for pattern in patterns if pattern in content]
        if matched:
            findings.append(
                {
                    "file": rel,
                    "matched": matched,
                    "contractId": contract.get("id"),
                    "contractName": contract.get("name"),
                }
            )
    return findings


def check_doc_links(
    repo_root: Path, patterns: list[str]
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for rel in expand_doc_paths(repo_root, patterns):
        doc_path = repo_root / rel
        try:
            lines = doc_path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        fence_char: str | None = None
        fence_len = 0
        for lineno, line in enumerate(lines, 1):
            fence_match = FENCE_RE.match(line.strip())
            if fence_match:
                marker = fence_match.group(1)
                if fence_char is None:
                    fence_char = marker[0]
                    fence_len = len(marker)
                elif marker[0] == fence_char and len(marker) >= fence_len:
                    fence_char = None
                    fence_len = 0
                continue
            if fence_char is not None:
                continue
            sanitized_line = INLINE_CODE_RE.sub("", line)
            for match in MD_LINK_RE.finditer(sanitized_line):
                raw_target = match.group(1)
                if raw_target.startswith(("#", "http://", "https://", "mailto:", "file://")):
                    continue
                target_path = raw_target.split("#", 1)[0]
                if not target_path:
                    continue
                resolved = (doc_path.parent / target_path).resolve()
                if not resolved.exists():
                    findings.append(
                        {
                            "file": rel,
                            "line": lineno,
                            "target": raw_target,
                        }
                    )
    return findings


def check_settings_registry_parity(
    repo_root: Path, contract: dict[str, Any]
) -> list[dict[str, Any]]:
    parity = contract.get("parityCheck")
    if not isinstance(parity, dict) or parity.get("type") != "settings-registry":
        return []
    source_rel = parity.get("source")
    target_rel = parity.get("target")
    if not isinstance(source_rel, str) or not isinstance(target_rel, str):
        return []
    source_path = repo_root / source_rel
    target_path = repo_root / target_rel
    if not source_path.is_file() or not target_path.is_file():
        return [
            {
                "contractId": contract.get("id"),
                "reason": f"parityCheck file missing ({source_rel} or {target_rel})",
                "missingInDocs": [],
                "extraInDocs": [],
            }
        ]
    source_text = source_path.read_text(encoding="utf-8", errors="replace")
    target_text = target_path.read_text(encoding="utf-8", errors="replace")
    array_start = source_text.find("export const SETTINGS")
    section = source_text[array_start:] if array_start != -1 else source_text
    registry_keys = set(SETTINGS_KEY_RE.findall(section))
    if not registry_keys:
        return [
            {
                "contractId": contract.get("id"),
                "reason": f"parityCheck extracted 0 keys from {source_rel}",
                "missingInDocs": [],
                "extraInDocs": [],
            }
        ]
    doc_keys = set(TABLE_KEY_RE.findall(target_text))
    missing_in_docs = sorted(registry_keys - doc_keys)
    extra_in_docs = sorted(doc_keys - registry_keys)
    if not missing_in_docs and not extra_in_docs:
        return []
    return [
        {
            "contractId": contract.get("id"),
            "source": source_rel,
            "target": target_rel,
            "missingInDocs": missing_in_docs,
            "extraInDocs": extra_in_docs,
        }
    ]


def detect_drift(
    repo_root: Path, contract: dict[str, Any], staged: list[str]
) -> dict[str, Any] | None:
    code_paths = contract.get("codePaths", []) or []
    doc_paths = contract.get("docPaths", []) or []
    exclude_paths = contract.get("excludePaths", []) or []
    severity = contract.get("severity", "block")
    if severity not in ("block", "warn"):
        severity = "block"
    check_timestamp = bool(contract.get("checkTimestamp", False))

    staged_docs = [path for path in staged if matches_any(path, doc_paths)]
    if staged_docs:
        return None

    staged_code = [
        path
        for path in staged
        if matches_any(path, code_paths) and not matches_any(path, exclude_paths)
    ]
    if staged_code:
        return {
            "contractId": contract.get("id"),
            "name": contract.get("name"),
            "severity": severity,
            "reason": "staged contract-boundary code changes without documentation updates",
            "docPaths": doc_paths,
            "codePaths": code_paths,
            "stagedCode": staged_code,
        }

    if not check_timestamp:
        return None

    max_code: int | None = None
    for spec in code_paths:
        spec = spec.removesuffix("/**")
        commit_time = last_commit_time(repo_root, spec, exclude_paths)
        if commit_time is not None and (max_code is None or commit_time > max_code):
            max_code = commit_time

    max_doc: int | None = None
    doc_specs = expand_doc_paths(repo_root, doc_paths) or [
        spec.removesuffix("/**") for spec in doc_paths
    ]
    for spec in doc_specs:
        commit_time = last_commit_time(repo_root, spec, [])
        if commit_time is not None and (max_doc is None or commit_time > max_doc):
            max_doc = commit_time

    if (
        max_code is not None
        and max_doc is not None
        and max_code > max_doc + DRIFT_TOLERANCE_SECONDS
    ):
        return {
            "contractId": contract.get("id"),
            "name": contract.get("name"),
            "severity": severity,
            "reason": "committed code is newer than its governing documentation",
            "lagSeconds": max_code - max_doc,
            "docPaths": doc_paths,
            "codePaths": code_paths,
        }
    return None


def load_config(config_path: Path) -> tuple[list[dict[str, Any]], list[str]]:
    data = json.loads(config_path.read_text(encoding="utf-8"))
    contracts = data.get("contracts")
    if not isinstance(contracts, list):
        raise TypeError("contract map must contain a 'contracts' list")
    link_check_docs = data.get("linkCheckDocs", []) or []
    if not isinstance(link_check_docs, list):
        raise TypeError("linkCheckDocs must be a list of paths or globs")
    return (
        [item for item in contracts if isinstance(item, dict)],
        [item for item in link_check_docs if isinstance(item, str)],
    )


def format_drift_section(
    title: str,
    items: list[dict[str, Any]],
    action_template: str,
    numbered: bool,
) -> list[str]:
    lines = ["", f"### {title}"]
    for idx, item in enumerate(items, 1):
        prefix = f"{idx}. " if numbered else "- "
        docs = ", ".join(f"`{value}`" for value in item["docPaths"])
        detail = (
            f"lag ~{max(1, item['lagSeconds'] // 86400)}d"
            if "lagSeconds" in item
            else f"staged: {', '.join(item['stagedCode'])}"
        )
        action = action_template.format(docs=docs)
        lines.append(
            f"{prefix}**{item.get('name') or 'Contract'}**: {item['reason']} ({detail}). {action}"
        )
    return lines


def format_report(
    stale: list[dict[str, Any]],
    broken_links: list[dict[str, Any]],
    parity: list[dict[str, Any]],
    drift_block: list[dict[str, Any]],
    drift_warn: list[dict[str, Any]],
    numbered: bool = False,
) -> str:
    lines = ["## Documentation Freshness & Drift Guard"]
    if not stale and not broken_links and not parity and not drift_block and not drift_warn:
        lines.append("")
        lines.append(
            "All documented contracts, links, and parity checks passed. "
            "No stale references detected."
        )
        return "\n".join(lines)

    if stale:
        lines.append("")
        lines.append("### Stale Entity References (Must Fix)")
        for idx, item in enumerate(stale, 1):
            prefix = f"{idx}. " if numbered else "- "
            matched = ", ".join(f"`{value}`" for value in item["matched"])
            name = item.get("contractName") or "Contract"
            lines.append(
                f"{prefix}**{name}**: `{item['file']}` mentions deprecated: {matched}"
            )

    if broken_links:
        lines.append("")
        lines.append("### Broken Internal Links (Must Fix)")
        for idx, item in enumerate(broken_links, 1):
            prefix = f"{idx}. " if numbered else "- "
            lines.append(
                f"{prefix}`{item['file']}:{item['line']}` -> missing target `{item['target']}`"
            )

    if parity:
        lines.append("")
        lines.append("### Registry / Doc Parity Drift (Must Fix)")
        for idx, item in enumerate(parity, 1):
            prefix = f"{idx}. " if numbered else "- "
            if "reason" in item:
                lines.append(f"{prefix}**{item['contractId']}**: {item['reason']}")
                continue
            parts: list[str] = []
            if item["missingInDocs"]:
                parts.append(f"missing in {item['target']}: {', '.join(item['missingInDocs'])}")
            if item["extraInDocs"]:
                parts.append(f"extra in {item['target']}: {', '.join(item['extraInDocs'])}")
            lines.append(f"{prefix}**{item['contractId']}**: {'; '.join(parts)}")

    if drift_block:
        lines.extend(
            format_drift_section(
                "Contract Boundary Drift (Must Fix)",
                drift_block,
                "Update {docs} or adjust docs/contracts/doc-contracts.json.",
                numbered,
            )
        )

    if drift_warn:
        lines.extend(
            format_drift_section(
                "Advisory Documentation Warnings (Non-Blocking)",
                drift_warn,
                "Consider reviewing {docs} if boundaries changed.",
                numbered,
            )
        )

    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="doc_drift_check.py",
        description=(
            "Check documentation freshness, contract boundaries, internal links, "
            "registry parity, and stale references."
        ),
    )
    parser.add_argument(
        "-c",
        "--check",
        action="store_true",
        help="Exit status 1 if any blocking drift, stale reference, broken link, or parity mismatch exists.",
    )
    parser.add_argument(
        "-r",
        "--report",
        action="store_true",
        help="Emit a markdown report.",
    )
    parser.add_argument(
        "-j",
        "--json",
        action="store_true",
        help="Output findings as structured JSON.",
    )
    parser.add_argument(
        "-n",
        "--numbered",
        action="store_true",
        help="Number findings in output.",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=None,
        help="Path to the contract map (default: docs/contracts/doc-contracts.json).",
    )
    args = parser.parse_args()

    repo_root = resolve_repo_root(Path(__file__).resolve().parent.parent)
    config_path = args.config or (repo_root / DEFAULT_CONFIG)

    if not config_path.is_file():
        message = f"[FAIL] Contract map not found: {config_path}"
        if args.json:
            print(json.dumps({"error": message, "staleReferences": [], "brokenLinks": [], "parity": [], "drift": [], "warnings": []}))
        else:
            print(message, file=sys.stderr)
        return 1 if args.check else 0

    try:
        contracts, link_check_docs = load_config(config_path)
    except (OSError, ValueError, TypeError) as exc:
        message = f"[FAIL] Cannot read contract map {config_path}: {exc}"
        if args.json:
            print(json.dumps({"error": message, "staleReferences": [], "brokenLinks": [], "parity": [], "drift": [], "warnings": []}))
        else:
            print(message, file=sys.stderr)
        return 1 if args.check else 0

    staged = staged_paths(repo_root)
    stale: list[dict[str, Any]] = []
    parity: list[dict[str, Any]] = []
    drift_block: list[dict[str, Any]] = []
    drift_warn: list[dict[str, Any]] = []
    for contract in contracts:
        stale.extend(scan_stale_references(repo_root, contract))
        parity.extend(check_settings_registry_parity(repo_root, contract))
        finding = detect_drift(repo_root, contract, staged)
        if finding:
            if finding.get("severity") == "warn":
                drift_warn.append(finding)
            else:
                drift_block.append(finding)

    broken_links = check_doc_links(repo_root, link_check_docs)

    if args.json:
        print(
            json.dumps(
                {
                    "staleReferences": stale,
                    "brokenLinks": broken_links,
                    "parity": parity,
                    "drift": drift_block,
                    "warnings": drift_warn,
                },
                indent=2,
            )
        )
    else:
        print(
            format_report(
                stale,
                broken_links,
                parity,
                drift_block,
                drift_warn,
                numbered=args.numbered,
            )
        )

    if args.check and (stale or broken_links or parity or drift_block):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
