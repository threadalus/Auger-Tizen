#!/usr/bin/env python3

import importlib.util
from pathlib import Path
import re
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    "pr_gate", Path(__file__).resolve().parent / "pr-gate.py"
)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

HEAD = "350887ea7ddadc34d4b53c7eb489fd56c6a6f704"


def check(
    name, conclusion="SUCCESS", started="2026-11-22T06:00:00Z", status="COMPLETED"
):
    return {
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "startedAt": started,
    }


def ready_pr(**changes):
    pr = {
        "state": "OPEN",
        "mergeable": "MERGEABLE",
        "headRefOid": HEAD,
        "statusCheckRollup": [check(name) for name in gate.REQUIRED_CHECKS],
        "comments": [],
    }
    pr.update(changes)
    return pr


class VerdictTest(unittest.TestCase):
    def test_ready_when_every_gate_passes(self):
        self.assertEqual(
            f"READY {HEAD}",
            gate.verdict(ready_pr(), [{"isResolved": True, "path": "a", "line": 1}]),
        )

    def test_a_later_passing_run_replaces_a_stale_failure(self):
        rollup = ready_pr()["statusCheckRollup"] + [
            check(
                "Typecheck, build, and native unit tests",
                "FAILURE",
                "2026-11-22T05:00:00Z",
            )
        ]
        self.assertTrue(
            gate.verdict(ready_pr(statusCheckRollup=rollup), []).startswith("READY")
        )
        rollup.append(
            check(
                "Typecheck, build, and native unit tests",
                "FAILURE",
                "2026-11-22T07:00:00Z",
            )
        )
        self.assertEqual(
            "check not passing: Typecheck, build, and native unit tests=FAILURE",
            gate.verdict(ready_pr(statusCheckRollup=rollup), []),
        )

    def test_a_running_check_is_pending(self):
        rollup = ready_pr()["statusCheckRollup"] + [
            check("Kody Code Review", None, "2026-11-22T07:00:00Z", "IN_PROGRESS")
        ]
        self.assertEqual(
            "check not passing: Kody Code Review=PENDING",
            gate.verdict(ready_pr(statusCheckRollup=rollup), []),
        )

    def test_a_queued_rerun_outranks_an_older_pass(self):
        rollup = ready_pr()["statusCheckRollup"] + [
            check(
                "Typecheck, build, and native unit tests",
                None,
                "0001-01-01T00:00:00Z",
                "QUEUED",
            )
        ]
        self.assertEqual(
            "check not passing: Typecheck, build, and native unit tests=PENDING",
            gate.verdict(ready_pr(statusCheckRollup=rollup), []),
        )

    def test_a_stuck_older_run_does_not_mask_a_newer_pass(self):
        rollup = ready_pr()["statusCheckRollup"] + [
            check(
                "Typecheck, build, and native unit tests",
                None,
                "2026-11-22T05:00:00Z",
                "IN_PROGRESS",
            )
        ]
        self.assertTrue(
            gate.verdict(ready_pr(statusCheckRollup=rollup), []).startswith("READY")
        )

    def test_unknown_mergeability_asks_for_a_retry(self):
        self.assertEqual(
            "mergeability UNKNOWN: GitHub is still computing it, run again shortly",
            gate.verdict(ready_pr(mergeable="UNKNOWN"), []),
        )

    def test_a_conflicting_branch_names_the_fix_not_the_missing_checks(self):
        result = gate.verdict(
            ready_pr(mergeable="CONFLICTING", statusCheckRollup=[]), []
        )
        self.assertEqual("conflicts with main: merge main into the branch", result)

    def test_a_required_check_that_never_reported_fails(self):
        for name in (
            "Playwright UI tests (shard 16/16)",
            "All build and test checks",
            "Package and sign .wgt",
            "Gitleaks secret scan",
            "API v2 guard and automation script tests",
            "Standards / Repository baseline",
            "Standards / Pull request hygiene",
        ):
            with self.subTest(name=name):
                rollup = [
                    c for c in ready_pr()["statusCheckRollup"] if c["name"] != name
                ]
                self.assertEqual(
                    f"check not reported: {name}",
                    gate.verdict(ready_pr(statusCheckRollup=rollup), []),
                )

    def test_unresolved_threads_are_listed(self):
        threads = [
            {"isResolved": False, "path": "src/ui/a.ts", "line": 4},
            {"isResolved": True, "path": "b", "line": 1},
        ]
        self.assertEqual(
            "1 unresolved thread(s): src/ui/a.ts:4", gate.verdict(ready_pr(), threads)
        )


OUTAGE = "## Code Review Could Not Complete \u26a0\ufe0f\n\n**Reason:** Your ChatGPT plan's usage limit is reached."


def kody_comment(body, created="2026-11-22T06:05:00Z", login="plaintext-review"):
    return {"author": {"login": login}, "body": body, "createdAt": created}


def kody_failed_pr(comments, **changes):
    rollup = [
        check(name, "FAILURE" if name == "Kody Code Review" else "SUCCESS")
        for name in gate.REQUIRED_CHECKS
    ]
    return ready_pr(statusCheckRollup=rollup, comments=comments, **changes)


class KodyOutageTest(unittest.TestCase):
    def test_without_the_flag_an_outage_still_fails(self):
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(kody_failed_pr([kody_comment(OUTAGE)]), []),
        )

    def test_each_outage_message_bypasses_with_the_flag(self):
        for body in (
            OUTAGE,
            "## Code Review Could Not Complete\n\nTransient error reaching the provider (HTTP 503)",
            "## Code Review Could Not Complete\n\nThe review failed before suggestions could be generated.",
        ):
            with self.subTest(body=body):
                self.assertEqual(
                    f"READY {HEAD} (kody-outage-bypass)",
                    gate.verdict(kody_failed_pr([kody_comment(body)]), [], True),
                )

    def test_spoofed_outage_substring_without_header_is_rejected(self):
        spoofed = kody_comment(
            "## Kody found 1 issue\n\nQuoting PR text: usage limit is reached"
        )
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(kody_failed_pr([spoofed]), [], True),
        )

    def test_equal_timestamp_or_missing_start_time_is_rejected(self):
        equal_ts = kody_failed_pr([kody_comment(OUTAGE, "2026-11-22T06:00:00Z")])
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(equal_ts, [], True),
        )
        no_start = kody_failed_pr([kody_comment(OUTAGE, "2026-11-22T06:05:00Z")])
        no_start["statusCheckRollup"] = [
            {**c, "startedAt": ""} if c["name"] == "Kody Code Review" else c
            for c in no_start["statusCheckRollup"]
        ]
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(no_start, [], True),
        )

    def test_a_real_kody_failure_still_fails_with_the_flag(self):
        pr = kody_failed_pr(
            [kody_comment("## Kody found 2 issues\n\n- src/ui/a.ts: unbounded loop")]
        )
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE", gate.verdict(pr, [], True)
        )

    def test_no_kody_comment_still_fails_with_the_flag(self):
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(kody_failed_pr([]), [], True),
        )

    def test_only_kodys_own_comments_count(self):
        pr = kody_failed_pr(
            [
                kody_comment(OUTAGE, login="chatgpt-codex-connector"),
                kody_comment(OUTAGE, login="threadalus"),
            ]
        )
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE", gate.verdict(pr, [], True)
        )

    def test_the_latest_kody_comment_decides(self):
        real_after_outage = [
            kody_comment(OUTAGE, "2026-11-22T06:05:00Z"),
            kody_comment("Found 1 issue", "2026-11-22T06:09:00Z"),
        ]
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE",
            gate.verdict(kody_failed_pr(real_after_outage), [], True),
        )
        outage_after_real = [
            kody_comment(OUTAGE, "2026-11-22T06:09:00Z"),
            kody_comment("Found 1 issue", "2026-11-22T06:05:00Z"),
        ]
        self.assertEqual(
            f"READY {HEAD} (kody-outage-bypass)",
            gate.verdict(kody_failed_pr(outage_after_real), [], True),
        )

    def test_an_outage_comment_from_an_earlier_run_does_not_excuse_a_newer_failure(
        self,
    ):
        pr = kody_failed_pr([kody_comment(OUTAGE, "2026-11-22T05:30:00Z")])
        self.assertEqual(
            "check not passing: Kody Code Review=FAILURE", gate.verdict(pr, [], True)
        )

    def test_another_failing_check_blocks_the_bypass(self):
        pr = kody_failed_pr([kody_comment(OUTAGE)])
        pr["statusCheckRollup"].append(
            check("Gitleaks secret scan", "FAILURE", "2026-11-22T07:00:00Z")
        )
        self.assertEqual(
            "check not passing: Gitleaks secret scan=FAILURE, Kody Code Review=FAILURE",
            gate.verdict(pr, [], True),
        )

    def test_a_pending_kody_run_is_not_bypassed(self):
        rollup = ready_pr()["statusCheckRollup"] + [
            check("Kody Code Review", None, "2026-11-22T07:00:00Z", "IN_PROGRESS")
        ]
        pr = ready_pr(
            statusCheckRollup=rollup,
            comments=[kody_comment(OUTAGE, "2026-11-22T07:01:00Z")],
        )
        self.assertEqual(
            "check not passing: Kody Code Review=PENDING", gate.verdict(pr, [], True)
        )

    def test_unresolved_threads_block_the_bypass(self):
        threads = [{"isResolved": False, "path": "src/ui/a.ts", "line": 4}]
        self.assertEqual(
            "1 unresolved thread(s): src/ui/a.ts:4",
            gate.verdict(kody_failed_pr([kody_comment(OUTAGE)]), threads, True),
        )

    def test_the_flag_leaves_a_fully_passing_pr_unchanged(self):
        self.assertEqual(
            f"READY {HEAD}",
            gate.verdict(ready_pr(comments=[kody_comment(OUTAGE)]), [], True),
        )


class MainTest(unittest.TestCase):
    def test_a_push_between_reads_asks_for_a_rerun(self):
        threads = {
            "data": {
                "repository": {
                    "pullRequest": {
                        "headRefOid": "0" * 40,
                        "reviewThreads": {"totalCount": 0, "nodes": []},
                    }
                }
            }
        }
        with (
            mock.patch.object(gate, "gh", side_effect=[ready_pr(), threads]),
            mock.patch.object(gate.sys, "argv", ["pr-gate.py", "826"]),
            mock.patch("builtins.print") as printed,
        ):
            self.assertEqual(1, gate.main())
        printed.assert_called_once_with(
            "#826 was pushed to while being checked; run again"
        )

    def run_main(self, argv, pr):
        threads = {
            "data": {
                "repository": {
                    "pullRequest": {
                        "headRefOid": HEAD,
                        "reviewThreads": {"totalCount": 0, "nodes": []},
                    }
                }
            }
        }
        with (
            mock.patch.object(gate, "gh", side_effect=[pr, threads]) as gh,
            mock.patch.object(gate.sys, "argv", ["pr-gate.py", *argv]),
            mock.patch("builtins.print") as printed,
        ):
            result = gate.main()
        view, graphql = gh.call_args_list
        self.assertEqual("threadalus/Auger-Tizen", view.args[view.args.index("-R") + 1])
        self.assertIn("owner=threadalus", graphql.args)
        self.assertIn("name=Auger-Tizen", graphql.args)
        return result, printed

    def test_the_flag_reaches_the_verdict(self):
        pr = kody_failed_pr([kody_comment(OUTAGE)])
        status, printed = self.run_main(["--allow-kody-outage", "826"], pr)
        self.assertEqual(0, status)
        printed.assert_called_once_with(f"#826 READY {HEAD} (kody-outage-bypass)")
        status, printed = self.run_main(["826"], pr)
        self.assertEqual(1, status)
        printed.assert_called_once_with(
            "#826 check not passing: Kody Code Review=FAILURE"
        )

    def test_graphql_latest_comments_override_truncated_pr_view_comments(self):
        pr = kody_failed_pr([kody_comment(OUTAGE, "2026-11-22T06:05:00Z")])
        threads = {
            "data": {
                "repository": {
                    "pullRequest": {
                        "headRefOid": HEAD,
                        "reviewThreads": {"totalCount": 0, "nodes": []},
                        "comments": {
                            "nodes": [
                                kody_comment(
                                    "## Kody found 1 issue", "2026-11-22T06:09:00Z"
                                )
                            ]
                        },
                    }
                }
            }
        }
        with (
            mock.patch.object(gate, "gh", side_effect=[pr, threads]),
            mock.patch.object(
                gate.sys, "argv", ["pr-gate.py", "--allow-kody-outage", "826"]
            ),
            mock.patch("builtins.print") as printed,
        ):
            self.assertEqual(1, gate.main())
        printed.assert_called_once_with(
            "#826 check not passing: Kody Code Review=FAILURE"
        )

    def test_a_non_numeric_pull_request_is_a_usage_error(self):
        with (
            mock.patch.object(gate.sys, "argv", ["pr-gate.py", "abc"]),
            mock.patch("builtins.print"),
        ):
            self.assertEqual(2, gate.main())


class WorkflowAlignmentTest(unittest.TestCase):
    def test_required_checks_match_local_workflows_and_release_trigger(self):
        workflows_dir = Path(__file__).resolve().parent.parent / ".github" / "workflows"
        job_names: set[str] = set()
        workflow_names: dict[str, str] = {}
        reusable_jobs: dict[str, set[str]] = {}
        pr_calls: list[tuple[str, str]] = []
        for path in sorted(workflows_dir.glob("*.yml")):
            text = path.read_text(encoding="utf-8")
            wf_match = re.search(r"^name:\s*(.+?)\s*$", text, re.MULTILINE)
            if wf_match:
                workflow_names[path.name] = wf_match.group(1).strip("'\"")
            header, _, jobs = text.partition("\njobs:\n")
            on_pr = "\n  pull_request:" in header
            names: set[str] = set()
            for block in re.split(r"(?m)^  [a-zA-Z0-9_-]+:\s*(?:#.*)?$", jobs)[1:]:
                jm = re.search(r"^    name:\s*(.+?)\s*$", block, re.MULTILINE)
                if not jm:
                    continue
                name = jm.group(1).strip("'\"")
                if_match = re.search(r"^    if:\s*(.+?)\s*$", block, re.MULTILINE)
                if if_match and if_match.group(1).strip() == "false":
                    continue
                uses_match = re.search(r"^    uses:\s*(\S+)", block, re.MULTILINE)
                if uses_match:
                    if on_pr:
                        pr_calls.append((name, uses_match.group(1).strip("'\"")))
                    continue
                if "${{ matrix.shard }}" in name:
                    shard_match = re.search(
                        r"^\s+shard:\s*\[([^\]]+)\]", block, re.MULTILINE
                    )
                    self.assertIsNotNone(
                        shard_match, f"matrix.shard list not found in {path.name}"
                    )
                    shards = [
                        s.strip().strip("'\"")
                        for s in shard_match.group(1).split(",")
                        if s.strip()
                    ]
                    self.assertTrue(
                        shards, f"matrix.shard list is empty in {path.name}"
                    )
                    for shard in shards:
                        names.add(name.replace("${{ matrix.shard }}", shard))
                else:
                    names.add(name)
            if on_pr:
                job_names.update(names)
            if "\n  workflow_call:" in header:
                reusable_jobs[f"./.github/workflows/{path.name}"] = names

        for caller, ref in pr_calls:
            for child in reusable_jobs.get(ref, ()):
                job_names.add(f"{caller} / {child}")

        external_apps = {"Kody Code Review"}
        for required in gate.REQUIRED_CHECKS:
            if required in external_apps:
                continue
            self.assertIn(
                required,
                job_names,
                f"REQUIRED_CHECKS entry {required!r} has no matching workflow job name",
            )
        self.assertIn("Standards / Secret scan", job_names)

        baseline_text = (workflows_dir / "baseline.yml").read_text(encoding="utf-8")
        self.assertRegex(baseline_text, r"(?m)^  pull-requests:\s*read\s*$")

        release_text = (workflows_dir / "release.yml").read_text(encoding="utf-8")
        trigger_match = re.search(r'workflows:\s*\["([^"]+)"\]', release_text)
        self.assertIsNotNone(
            trigger_match, "release.yml workflow_run.workflows not found"
        )
        self.assertEqual(trigger_match.group(1), workflow_names["tizen-build.yml"])


if __name__ == "__main__":
    unittest.main()
