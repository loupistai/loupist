import unittest
from unittest.mock import patch

import release_ci_proof as proof


SHA = "a" * 40
RUN = {
    "id": 12,
    "run_attempt": 2,
    "path": proof.WORKFLOW,
    "head_sha": SHA,
    "status": "completed",
    "conclusion": "success",
    "event": "push",
    "head_branch": "main",
    "head_repository": {"full_name": proof.REPOSITORY},
    "repository": {"full_name": proof.REPOSITORY},
}
MARKER = {
    "name": "Certify full release coverage v2",
    "status": "completed",
    "conclusion": "success",
}
LEGACY_MARKER = {**MARKER, "name": "Certify full release coverage v1"}
JOB = {
    "id": 99,
    "run_id": 12,
    "run_attempt": 2,
    "head_sha": SHA,
    "name": proof.AGGREGATE,
    "status": "completed",
    "conclusion": "success",
    "steps": [MARKER],
}


def pages(key, *items):
    return [{"total_count": len(items), key: [item]} for item in items] or [
        {"total_count": 0, key: []}
    ]


class ReleaseCIProofTests(unittest.TestCase):
    def decide(self, *, runs=None, jobs=None, current=RUN, dry=False, force=False):
        with patch.object(
            proof,
            "api",
            side_effect=[
                pages("workflow_runs", RUN) if runs is None else runs,
                pages("jobs", JOB) if jobs is None else jobs,
                current,
            ],
        ) as api:
            result = proof.decide(SHA, dry_run=dry, force=force)
        return result, api

    def test_exact_success_across_paginated_run_and_attempt_jobs(self):
        (repeat, verified, message), api = self.decide(
            runs=pages(
                "workflow_runs", {**RUN, "id": 11, "event": "pull_request"}, RUN
            ),
            jobs=pages("jobs", {**JOB, "id": 98, "name": "Rust lint"}, JOB),
        )
        self.assertEqual((repeat, verified), (False, True))
        self.assertIn("/runs/12/attempts/2", message)
        api.assert_any_call(
            "/actions/runs/12/attempts/2/jobs?per_page=100", paginate=True
        )
        api.assert_any_call("/actions/runs/12")

    def test_legacy_full_coverage_included_every_current_release_check(self):
        jobs = pages("jobs", {**JOB, "steps": [LEGACY_MARKER]})
        self.assertEqual(self.decide(jobs=jobs)[0][:2], (False, True))

    def test_force_keeps_full_repeat_and_dry_modes_do_not_read_main(self):
        self.assertEqual(self.decide(force=True)[0][:2], (True, True))
        for force in (False, True):
            result, api = self.decide(dry=True, force=force)
            self.assertEqual(result[:2], (force, False))
            api.assert_not_called()

    def test_no_successful_protected_push_blocks_even_forced_ci(self):
        for changed in (
            {"path": ".github/workflows/other.yml"},
            {"head_sha": "b" * 40},
            {"event": "workflow_dispatch"},
            {"head_branch": "other"},
            {"repository": {"full_name": "fork/loupist"}},
            {"head_repository": {"full_name": "fork/loupist"}},
            {"status": "in_progress"},
            {"conclusion": "cancelled"},
            {"conclusion": "failure"},
        ):
            with self.subTest(changed=changed), self.assertRaises(proof.EvidenceError):
                self.decide(runs=pages("workflow_runs", {**RUN, **changed}), force=True)
        for bad in ([], {"workflow_runs": [RUN]}, proof.EvidenceError("403")):
            with self.subTest(bad=bad), self.assertRaises(proof.EvidenceError):
                self.decide(runs=bad)

    def test_unproved_full_coverage_falls_back(self):
        for jobs in (
            pages("jobs"),
            pages("jobs", JOB, {**JOB, "id": 100}),
            pages("jobs", {**JOB, "steps": []}),
            pages("jobs", {**JOB, "steps": [MARKER, MARKER]}),
            pages("jobs", {**JOB, "steps": [LEGACY_MARKER, MARKER]}),
            pages("jobs", {**JOB, "steps": [{**MARKER, "name": "Unknown version"}]}),
            pages("jobs", {**JOB, "steps": [{**MARKER, "conclusion": "skipped"}]}),
            pages("jobs", {**JOB, "steps": [{**MARKER, "conclusion": "failure"}]}),
            pages("jobs", {**JOB, "conclusion": "cancelled"}),
            pages("jobs", {**JOB, "run_attempt": 1}),
            pages("jobs", {**JOB, "run_id": 3}),
            pages("jobs", {**JOB, "head_sha": "c" * 40}),
            [{"total_count": 2, "jobs": [JOB]}],
            {"jobs": [JOB]},
            proof.EvidenceError("403"),
        ):
            with self.subTest(jobs=jobs):
                self.assertEqual(self.decide(jobs=jobs)[0][:2], (True, False))
        current = {**RUN, "run_attempt": 3, "conclusion": "failure"}
        self.assertEqual(self.decide(current=current)[0][:2], (True, False))
