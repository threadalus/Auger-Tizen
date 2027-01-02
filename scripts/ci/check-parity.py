#!/usr/bin/env python3
"""Fail a pull request that adds an unapproved difference from Apple TV.

Checks the "Differences from Apple TV" table in docs/parity-decisions.md and, for
user-facing changes, the "Apple TV parity" table in the pull request body. It can
tell that an approval, test, source line or picture is referenced. It cannot tell
that the reference is genuine or that the list of states is complete.
"""

import argparse
import importlib.util
import re
import subprocess
import sys
from pathlib import Path

DOC = "docs/parity-decisions.md"
ROW_ID = re.compile(r"\bD\d+\b")
APPROVED = re.compile(
    r"Approved: owner, \d{1,2} [A-Z][a-z]+ \d{4}, "
    r"[^\"“]*(?:T3 thread \w{8}|https?://\S+)[^\"“]*: [\"“].+[\"”]"
)
LIMIT = re.compile(r"Tizen limit: .*\]\([^)]+\)")
UNAPPROVED = re.compile(
    r"(?:Not approved: must match Apple TV|Waiting for the owner) \((.+)\)"
)
SOURCE = re.compile(r"\w\.swift:\d+")
COMMIT = re.compile(r"silo-apple commit:\s*`?[0-9a-f]{7,40}\b")


def load_notes():
    path = Path(__file__).resolve().parents[1] / "generate-changelog.py"
    spec = importlib.util.spec_from_file_location("generate_changelog", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def section(text: str, title: str) -> str | None:
    match = re.search(
        rf"^## {re.escape(title)}[ \t]*$(.*?)(?=^## |\Z)", text, re.M | re.S
    )
    return match.group(1) if match else None


def table(text: str) -> list[list[str]]:
    """Body rows of the first table, without its heading and divider."""
    lines = [line.strip() for line in text.splitlines()]
    rows = [line for line in lines if line.startswith("|")][2:]
    return [
        [cell.strip() for cell in re.split(r"(?<!\\)\|", row.strip("|"))]
        for row in rows
    ]


def allowed(status: str) -> bool:
    return bool(APPROVED.fullmatch(status) or LIMIT.fullmatch(status))


def findings(status: str) -> set[str] | None:
    match = UNAPPROVED.fullmatch(status)
    return set(re.split(r",\s*", match.group(1))) if match else None


def check_doc(base: str, head: str) -> list[str]:
    title = "Differences from Apple TV"
    old, new = section(base, title), section(head, title)
    if new is None:
        return [f'{DOC} needs its "## {title}" table.']
    before = {row[0]: row[1:] for row in table(old or "")}
    used = {rest[-1] for rest in before.values() if rest}
    after: dict[str, list[str]] = {}
    errors = []
    for row in table(new):
        name, rest = row[0], row[1:]
        if len(row) != 3 or not ROW_ID.fullmatch(name) or name in after:
            errors.append(f"{DOC} {name}: use a unique D number and three cells.")
            continue
        after[name] = rest
        was = before.get(name)
        if rest == was:
            continue
        if allowed(rest[1]):
            if rest not in before.values() and rest[1] in used:
                errors.append(
                    f"{DOC} {name}: this approval or test already covers another "
                    "wording. Cite the one that covers this difference."
                )
            continue
        ids = findings(rest[1])
        if ids is None:
            errors.append(
                f"{DOC} {name}: name the proof. Use `Approved: owner, <date>, T3 thread "
                '<id>: "<their words>"`, or `Tizen limit: [<test>](<link>)`.'
            )
        elif old is not None:
            known = findings(was[1]) if was else None
            if was is None or known is None or was[0] != rest[0] or not ids <= known:
                errors.append(
                    f"{DOC} {name}: this adds or widens a difference nobody approved. "
                    "Match Apple TV, or ask the owner first."
                )
    if old is None:
        return errors
    permits = {name for name, rest in after.items() if allowed(rest[1])}
    rows = [line for line in new.splitlines() if line.lstrip().startswith("|")]
    seen = {*base.splitlines(), *rows}
    for line in head.splitlines():
        if line in seen or not re.search(r"apple|tvos", line, re.I):
            continue
        cited = set(ROW_ID.findall(line))
        if line.rstrip().endswith("Matches Apple TV.") or (cited and cited <= permits):
            continue
        errors.append(
            f'{DOC}: "{line.strip()[:60]}" mentions Apple TV. End it with "Matches '
            'Apple TV." or cite an approved row, such as D1.'
        )
    return errors


def check_pr(title: str, body: str, paths: list[str], doc: str) -> list[str]:
    notes = load_notes()
    text = notes.strip_comments_and_fences(body.replace("\r\n", "\n"))
    if title.startswith("revert") or not any(
        path.startswith(("src/", "app/")) for path in paths
    ):
        return []
    parsed = notes.parse_release_notes_section(notes.release_notes_section(text))
    if parsed is None or parsed.suppressed:
        return []  # generate-changelog.py decides which titles may leave notes out.
    parity = section(text, "Apple TV parity")
    rows = table(parity or "")
    if not rows or not COMMIT.search(parity or ""):
        return [
            'User-facing changes need the template\'s "## Apple TV parity" section: '
            "the silo-apple commit and one row for each Apple TV state, action and "
            "screen of the feature."
        ]
    listed = table(section(doc, "Differences from Apple TV") or "")
    permits = {row[0] for row in listed if len(row) == 3 and allowed(row[2])}
    errors = []
    for row in rows:
        name = f'Apple TV parity row "{row[0]}"'
        if len(row) != 4 or not row[0]:
            errors.append(f"{name}: fill in all four cells.")
            continue
        _, source, result, picture = row
        cited = set(ROW_ID.findall(result))
        if result != "Match" and not (cited and cited <= permits):
            errors.append(
                f'{name}: "{result}" is an unapproved gap. Write Match, or cite an '
                f"approved row of {DOC}, such as D1."
            )
        elif not SOURCE.search(source) and not (source == "None" and cited):
            errors.append(
                f"{name}: cite the Swift file and line, such as View.swift:10."
            )
        elif not re.search(r"https?://|^Not visible: \S", picture):
            errors.append(f"{name}: link a picture, or write `Not visible: <reason>`.")
    return errors


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], capture_output=True, text=True, check=True
    ).stdout


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--title", required=True)
    parser.add_argument("--body-file", type=Path, required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--head", required=True)
    args = parser.parse_args()
    base = git("merge-base", args.base, args.head).strip()
    doc = git("show", f"{args.head}:{DOC}")
    paths = git("diff", "--name-only", "--no-renames", base, args.head).splitlines()
    errors = check_doc(git("show", f"{base}:{DOC}"), doc)
    errors += check_pr(args.title, args.body_file.read_text(), paths, doc)
    for error in errors:
        print(f"::error::{error}")
    if not errors:
        print("Apple TV parity: every listed difference has a reference.")
    return bool(errors)


if __name__ == "__main__":
    sys.exit(main())
