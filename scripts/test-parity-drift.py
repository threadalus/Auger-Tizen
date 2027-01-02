#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "parity_drift", Path(__file__).resolve().parent / "parity-drift.py"
)
assert spec is not None and spec.loader is not None
drift = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drift)

ANDROID = """# Silo Android — Feature List

## Playback

| Feature | Phone | TV | Notes |
|---|:---:|:---:|---|
| Direct Play | ✅ | ✅ | Progressive HTTP |
| Sleep timer | ✅ | 🟡 | |

## Reading (ebooks)

| Feature | Phone | TV | Notes |
|---|:---:|:---:|---|
| Reader | ✅ | ➖ | Phone only |

## Platform summary

Prose with a | pipe that is not a table.
"""


class ParseTest(unittest.TestCase):
    def test_reads_the_tv_column_per_section(self):
        self.assertEqual(
            {
                "Playback / Direct Play": "✅",
                "Playback / Sleep timer": "🟡",
                "Reading (ebooks) / Reader": "➖",
            },
            drift.parse_android_tv(ANDROID),
        )

    def test_a_document_without_tables_is_an_error(self):
        with self.assertRaises(drift.DriftError):
            drift.parse_android_tv("# Features\n\nNothing here.\n")

    def test_keeps_only_tvos_sources(self):
        tree = {
            "truncated": False,
            "tree": [
                {
                    "type": "blob",
                    "path": "iosApp/iosApp/Screens/Player/tvOS/HoldSeekIndicator.swift",
                },
                {
                    "type": "blob",
                    "path": "iosApp/iosApp/Onboarding/OnboardingTourPresentation+tvOS.swift",
                },
                {"type": "blob", "path": "iosApp/TopShelf/ContentProvider.swift"},
                {"type": "blob", "path": "iosApp/iosApp/Screens/iOS/HomeView.swift"},
                {"type": "blob", "path": "docs/tvos-player/README.md"},
                {"type": "tree", "path": "iosApp/iosApp/Screens/Player/tvOS"},
            ],
        }
        self.assertEqual(
            [
                "iosApp/TopShelf/ContentProvider.swift",
                "iosApp/iosApp/Onboarding/OnboardingTourPresentation+tvOS.swift",
                "iosApp/iosApp/Screens/Player/tvOS/HoldSeekIndicator.swift",
            ],
            drift.tvos_files(json.dumps(tree)),
        )

    def test_a_truncated_tree_is_an_error(self):
        with self.assertRaises(drift.DriftError):
            drift.tvos_files(json.dumps({"truncated": True, "tree": []}))


class ReportTest(unittest.TestCase):
    old = {
        "android_tv": {
            "Playback / Direct Play": "✅",
            "Playback / Sleep timer": "➖",
            "Playback / Gone": "✅",
        },
        "apple_tvos_files": ["a/tvOS/Old.swift", "a/tvOS/Kept.swift"],
    }

    def test_no_change_is_an_empty_report(self):
        self.assertEqual("", drift.drift_report(self.old, self.old))

    def test_lists_added_removed_and_changed_rows_and_files(self):
        new = {
            "android_tv": {
                "Playback / Direct Play": "✅",
                "Playback / Sleep timer": "🟡",
                "Playback / Chapters": "✅",
            },
            "apple_tvos_files": ["a/tvOS/Kept.swift", "a/tvOS/New.swift"],
        }
        report = drift.drift_report(self.old, new)
        for expected in [
            "- Added: Playback / Chapters (✅)",
            "- Removed: Playback / Gone",
            "- Changed: Playback / Sleep timer (➖ → 🟡)",
            "- Added: `a/tvOS/New.swift`",
            "- Removed: `a/tvOS/Old.swift`",
            "python3 scripts/parity-drift.py update",
        ]:
            self.assertIn(expected, report)
        self.assertNotIn("Direct Play", report)

    def test_a_missing_snapshot_reports_everything_as_added(self):
        report = drift.drift_report({}, self.old)
        self.assertIn("- Added: Playback / Gone (✅)", report)
        self.assertIn("- Added: `a/tvOS/Old.swift`", report)


SHA = "0b9a7c079d694136ae682b74bcda63149b8e8ec3"
OTHER = "44089dd782abb70c095cdbf9829b22f78afbcb70"
COMMITS = [
    (SHA, "fix(tvos): remove Play from the card menu (#1707)"),
    (OTHER, "fix(tvos): stop cutting off the Play button (#1710)"),
]


def changes(reviewed=None):
    return {
        "since": "b4e4855e6ea2922f8ccc0172a2d4a54c439d2669",
        "reviewed": reviewed or {},
    }


def issue(body, title="fix(ui): menu"):
    return {"number": 1483, "title": title, "body": body}


class AppleChangesTest(unittest.TestCase):
    def test_every_unhandled_change_is_listed_without_links(self):
        report = drift.apple_report(changes(), COMMITS, [])
        self.assertIn(
            "- `0b9a7c07` fix(tvos): remove Play from the card menu\n", report
        )
        self.assertIn(
            "- `44089dd7` fix(tvos): stop cutting off the Play button\n", report
        )
        # The daily watcher skips a change once any issue has its /commit/ link.
        self.assertNotIn("/commit/", report)
        self.assertNotIn("#17", report)

    def test_a_note_or_an_issue_clears_a_change(self):
        noted = changes({"0b9a7c07": "No effect: Auger has no such row"})
        fixed = issue(f"- [silo-apple](https://github.com/x/silo-apple/commit/{OTHER})")
        self.assertNotIn("0b9a7c07", drift.apple_report(noted, COMMITS, []))
        self.assertNotIn("44089dd7", drift.apple_report(changes(), COMMITS, [fixed]))
        self.assertEqual("", drift.apple_report(noted, COMMITS, [fixed]))

    def test_mentions_that_track_nothing_do_not_clear_a_change(self):
        for other in (
            issue(f"Compared at silo-apple {OTHER[:8]}"),
            issue(f"https://github.com/x/silo-apple/commit/{OTHER}", drift.ISSUE_TITLE),
            issue(f"https://github.com/x/silo-server/commit/{OTHER}"),
            issue(None),
        ):
            with self.subTest(other):
                report = drift.apple_report(changes(), COMMITS, [other])
                self.assertIn("44089dd7", report)

    def test_notes_need_a_reason_or_a_pull_request(self):
        for note in ("No effect: iPhone only", "Fixed: #1501"):
            self.assertEqual([], drift.bad_notes(changes({"0b9a7c07": note})))
        for key, note in (
            ("0b9a7c07", "No effect"),
            ("0b9a7c07", "No effect: "),
            ("0b9a7c07", "Separate work"),
            ("0b9a7c07", "Fixed: later"),
            ("0b9a", "No effect: iPhone only"),
        ):
            with self.subTest(note):
                self.assertEqual([key], drift.bad_notes(changes({key: note})))

    def test_the_recorded_notes_and_workflow_title_are_valid(self):
        recorded = json.loads(drift.APPLE_CHANGES.read_text(encoding="utf-8"))
        self.assertRegex(recorded["since"], r"^[0-9a-f]{40}$")
        self.assertEqual([], drift.bad_notes(recorded))
        workflow = drift.ROOT / ".github" / "workflows" / "parity-drift.yml"
        self.assertIn(f'TITLE: "{drift.ISSUE_TITLE}"', workflow.read_text())

    def test_reads_only_commits_that_can_reach_apple_tv(self):
        with tempfile.TemporaryDirectory() as tmp:

            def git(*args):
                return subprocess.run(
                    ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", tmp]
                    + [*args],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            git("init", "-q")
            shas = {}
            for path in (
                "README.md",
                "iosApp/iosApp/tvOS/A.swift",
                "iosApp/iosApp/Screens/Player/IntroSkipPrompt.swift",
                "iosApp/iosApp/Screens/Player/iOS/B.swift",
                "iosApp/iosApp/macOS/C.swift",
                "iosApp/iosApp/Screens/Detail/Phone/D.swift",
                "iosApp/Tests/E.swift",
            ):
                file = Path(tmp) / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("x")
                git("add", "-A")
                git("commit", "-q", "-m", path)
                shas[path] = git("rev-parse", "HEAD")
            found = drift.apple_commits(shas["README.md"], tmp)
            expected = [
                "iosApp/iosApp/tvOS/A.swift",
                "iosApp/iosApp/Screens/Player/IntroSkipPrompt.swift",
            ]
            self.assertEqual([(shas[path], path) for path in expected], found)
            with self.assertRaises(drift.DriftError):
                drift.apple_commits("0" * 40, tmp)


class MainTest(unittest.TestCase):
    def run_main(self, command, reviewed=None, gh_fails=False):
        """Exit code, report and programs started, with the network stubbed out."""
        started = []

        def run(args, **kwargs):
            started.append(args[0])
            if gh_fails and args[0] == "gh":
                raise subprocess.CalledProcessError(1, args)
            tracked = issue(f"https://github.com/x/silo-apple/commit/{OTHER}")
            return mock.Mock(stdout=json.dumps([tracked]))

        state = {"android_tv": {"Playback / Cast": "✅"}, "apple_tvos_files": []}
        with tempfile.TemporaryDirectory() as tmp:
            notes, report = Path(tmp) / "notes.json", Path(tmp) / "report.md"
            notes.write_text(json.dumps(changes(reviewed)))
            extra = ["--report", str(report)] if command == "check" else []
            with (
                mock.patch.object(drift, "APPLE_CHANGES", notes),
                mock.patch.object(drift, "SNAPSHOT", Path(tmp) / "snapshot.json"),
                mock.patch.object(drift, "current_state", return_value=state),
                mock.patch.object(drift, "apple_commits", return_value=COMMITS),
                mock.patch.object(drift.subprocess, "run", run),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                code = drift.main([command, *extra])
            return code, report.read_text() if report.exists() else None, started

    def test_check_reports_apple_and_android_changes(self):
        code, report, started = self.run_main("check")
        self.assertEqual((0, ["gh", "git"]), (code, started))
        self.assertIn("0b9a7c07", report)
        self.assertNotIn("44089dd7", report)
        self.assertIn("Playback / Cast", report)
        self.assertEqual((0, None, []), self.run_main("update"))

    def test_a_failure_exits_1_and_writes_no_report(self):
        self.assertEqual((1, None), self.run_main("check", gh_fails=True)[:2])
        self.assertEqual((1, None), self.run_main("check", {"0b9a7c07": "Later"})[:2])


if __name__ == "__main__":
    unittest.main()
