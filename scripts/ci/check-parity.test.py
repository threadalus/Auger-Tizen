#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "check_parity", Path(__file__).resolve().parent / "check-parity.py"
)
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)

APPROVED = 'Approved: owner, 26 December 2026, T3 thread 429b29dc: "First title"'
LIMIT = "Tizen limit: [S95C test](tizen-platform.md#hls)"
UNAPPROVED = "Not approved: must match Apple TV (LTV-26)"
NOTES = "## Release Notes\n\n### Fixed\n\n- Made the guide wider.\n\n"
PICTURE = "[both TVs](https://github.com/user-attachments/assets/1)"
SWIFT = "`TVLiveTVGuideView.swift:10-20`"


def doc(*rows: str, prose: str = "") -> str:
    table = "\n".join(f"| D{n} | Guide | {row} |" for n, row in enumerate(rows, 1))
    return (
        "# Parity\n\n## Differences from Apple TV\n\n| ID | Difference | Status |\n"
        f"|---|---|---|\n{table}\n\n## Live TV\n\n- Guide opens at now.\n{prose}"
    )


def body(*rows: str, notes: str = NOTES, commit: str = "`b4e4855e`") -> str:
    table = "\n".join(rows)
    return (
        f"## Problem\n\nText.\n\n## Apple TV parity\n\nsilo-apple commit: {commit}\n\n"
        f"| State | Source | Auger | Picture |\n|---|---|---|---|\n{table}\n\n{notes}"
    )


GOOD = f"| Guide, focused | {SWIFT} | Match | {PICTURE} |"


class DocTest(unittest.TestCase):
    def errors(self, base: str, head: str) -> list[str]:
        return checker.check_doc(base, head)

    def test_approved_and_tested_rows_pass(self):
        self.assertEqual(self.errors(doc(), doc(APPROVED, LIMIT)), [])

    def test_rows_without_proof_fail(self):
        for status in (
            "Approved by the owner",
            "Approved: owner, 26 December 2026",
            'Approved: owner, 26 December 2026, a chat: "First title"',
            'Approved: owner, T3 thread 429b29dc: "First title"',
            "Tizen limit: AVPlay cannot do it",
            "Owner decision",
            "",
        ):
            with self.subTest(status):
                self.assertEqual(len(self.errors(doc(), doc(status))), 1)

    def test_a_new_unapproved_row_fails(self):
        for status in (UNAPPROVED, "Waiting for the owner (LTV-26)"):
            with self.subTest(status):
                errors = self.errors(doc(APPROVED), doc(APPROVED, status))
                self.assertEqual(len(errors), 1)
                self.assertIn("D2", errors[0])

    def test_the_first_table_may_list_unapproved_rows(self):
        self.assertEqual(self.errors("# Parity\n", doc(UNAPPROVED)), [])

    def test_an_unapproved_row_can_shrink_or_go_but_not_grow(self):
        both = "Not approved: must match Apple TV (LTV-14, LTV-15)"
        one = "Not approved: must match Apple TV (LTV-15)"
        self.assertEqual(self.errors(doc(both), doc(one)), [])
        self.assertEqual(self.errors(doc(both), doc()), [])
        self.assertEqual(len(self.errors(doc(one), doc(both))), 1)

    def test_rewording_an_unapproved_difference_fails(self):
        wider = doc(UNAPPROVED).replace("| Guide |", "| Guide and On Now |")
        self.assertEqual(len(self.errors(doc(UNAPPROVED), wider)), 1)

    def test_widening_an_approved_row_needs_a_new_approval(self):
        wider = doc(APPROVED).replace("| Guide |", "| Guide and On Now |")
        self.assertEqual(len(self.errors(doc(APPROVED), wider)), 1)
        renewed = wider.replace("26 December", "27 December")
        self.assertEqual(self.errors(doc(APPROVED), renewed), [])

    def test_an_approval_cannot_move_to_another_difference(self):
        base = doc(APPROVED)
        row = f"| D1 | Guide | {APPROVED} |"
        moved = base.replace(row, f"| D2 | Guide and On Now | {APPROVED} |")
        added = base.replace(row, f"{row}\n| D2 | On Now | {APPROVED} |")
        self.assertEqual(len(self.errors(base, moved)), 1)
        self.assertEqual(len(self.errors(base, added)), 1)
        self.assertEqual(self.errors(base, base.replace("| D1 |", "| D2 |")), [])

    def test_prose_under_the_table_is_checked(self):
        note = "Apple TV asks once. Auger asks twice.\n\n## Live TV"
        head = doc(APPROVED).replace("## Live TV", note)
        self.assertEqual(len(self.errors(doc(APPROVED), head)), 1)

    def test_duplicate_ids_and_a_removed_table_fail(self):
        twice = doc(APPROVED, APPROVED).replace("| D2 |", "| D1 |")
        self.assertEqual(len(self.errors(doc(), twice)), 1)
        self.assertEqual(len(self.errors(doc(APPROVED), "# Parity\n")), 1)

    def test_new_apple_prose_needs_a_row_or_a_match(self):
        line = "- Apple TV asks once. Auger asks twice."
        for prose, count in (
            (line, 1),
            (f"{line} See D2.", 1),
            (f"{line} See D9.", 1),
            (f"{line} See D1.", 0),
            ("- Auger asks once. Matches Apple TV.", 0),
            ("- Matches Apple TV except that Auger asks twice.", 1),
            ("- The Server sends one page.", 0),
        ):
            with self.subTest(prose):
                base = doc(APPROVED, UNAPPROVED)
                head = doc(APPROVED, UNAPPROVED, prose=prose)
                self.assertEqual(len(self.errors(base, head)), count)

    def test_unchanged_prose_is_left_alone(self):
        old = doc(APPROVED, prose="- Apple TV asks once. Auger asks twice.")
        self.assertEqual(self.errors(old, old), [])


class PullRequestTest(unittest.TestCase):
    def errors(
        self, text: str, title: str = "fix(live): widen", paths=("src/ui/a.ts",)
    ):
        return checker.check_pr(title, text, list(paths), doc(APPROVED, UNAPPROVED))

    def test_a_complete_table_passes(self):
        approved = f"| Watchlist | {SWIFT} | D1 | {PICTURE} |"
        hidden = f"| Stop | {SWIFT} | Match | Not visible: one request |"
        none = f"| Updates | None | [D1](docs/parity-decisions.md) | {PICTURE} |"
        self.assertEqual(self.errors(body(GOOD, approved, hidden, none)), [])

    def test_crlf_bodies_pass(self):
        self.assertEqual(self.errors(body(GOOD).replace("\n", "\r\n")), [])

    def test_missing_or_empty_tables_fail(self):
        self.assertEqual(len(self.errors(NOTES)), 1)
        self.assertEqual(len(self.errors(body())), 1)
        self.assertEqual(len(self.errors(f"<!--\n{body(GOOD)}\n-->\n{NOTES}")), 1)
        self.assertEqual(len(self.errors(body(GOOD, commit="main"))), 1)

    def test_incomplete_rows_fail(self):
        for row in (
            f"|  | {SWIFT} | Match | {PICTURE} |",
            f"| Guide | TVLiveTVGuideView.swift | Match | {PICTURE} |",
            f"| Guide | None | Match | {PICTURE} |",
            f"| Guide | {SWIFT} | Match |  |",
            f"| Guide | {SWIFT} | Match | Not visible |",
            f"| Guide | {SWIFT} | Match |",
        ):
            with self.subTest(row):
                self.assertEqual(len(self.errors(body(GOOD, row))), 1)

    def test_gaps_fail(self):
        for result in ("", "Separate work", "#1218", "Not built", "D2", "D9"):
            with self.subTest(result):
                row = f"| Rewind | {SWIFT} | {result} | {PICTURE} |"
                self.assertEqual(len(self.errors(body(row))), 1)

    def test_work_that_viewers_cannot_see_needs_no_table(self):
        internal = "## Release Notes\n\nNone\n"
        self.assertEqual(self.errors(internal), [])
        self.assertEqual(self.errors("", title="chore(contracts): sync"), [])
        self.assertEqual(self.errors(NOTES, title="revert: widen"), [])
        self.assertEqual(self.errors(NOTES, paths=("workers/a.ts", "docs/a.md")), [])


class MainTest(unittest.TestCase):
    def run_main(self, base: str, head: str, text: str) -> int:
        outputs = {
            ("merge-base", "b", "h"): "base\n",
            ("show", f"h:{checker.DOC}"): head,
            ("show", f"base:{checker.DOC}"): base,
            ("diff", "--name-only", "--no-renames", "base", "h"): "src/ui/a.ts\n",
        }
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "body.md"
            file.write_text(text)
            argv = ["check-parity.py", "--title", "fix(live): widen"]
            argv += ["--body-file", str(file), "--base", "b", "--head", "h"]
            with (
                mock.patch.object(sys, "argv", argv),
                mock.patch.object(checker, "git", lambda *args: outputs[args]),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                return checker.main()

    def test_exit_code_covers_both_checks_in_the_right_order(self):
        short, long = doc(APPROVED), doc(APPROVED, UNAPPROVED)
        self.assertEqual(self.run_main(long, short, body(GOOD)), 0)
        self.assertEqual(self.run_main(short, long, body(GOOD)), 1)
        self.assertEqual(self.run_main(short, short, NOTES), 1)


if __name__ == "__main__":
    unittest.main()
