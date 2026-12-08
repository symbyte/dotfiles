import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCORECARD_PATH = Path(__file__).resolve().parents[1] / "scorecard.py"
SPEC = importlib.util.spec_from_file_location("scorecard", SCORECARD_PATH)
scorecard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scorecard)

LABELS = {scorer: {"good": 1} for scorer in scorecard.SCORERS}


def late_error(turn, found_by, error):
    return {"turn": turn, "found_by": found_by, "error": error}


def record(**fields):
    return {
        "session": "example-session",
        "turns": [2, 4],
        "summary": "Reviewed the proposed change.",
        "rules_version": "example-commit",
        "scores": {
            scorer: {"label": "good", "score": 1, "reason": "The work met the rubric."}
            for scorer in scorecard.SCORERS
        },
        "hidden_failures": [],
        "evidence": [],
        **fields,
    }


class LateErrorValidationTest(unittest.TestCase):
    def test_new_records_require_late_errors_and_accept_an_empty_list(self):
        with self.assertRaisesRegex(ValueError, r"late_errors:"):
            scorecard._validate(record(), LABELS)
        scorecard._validate(record(late_errors=[]), LABELS)

    def test_late_error_turns_must_be_in_the_inclusive_scored_range(self):
        for name, turn in [("before first turn", 1), ("after last turn", 5), ("noninteger turn", 3.0)]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, r"late_errors.*turn:"):
                scorecard._validate(record(late_errors=[late_error(turn, "user", "Wrong date in chat.")]), LABELS)
        scorecard._validate(record(late_errors=[
            late_error(2, "agent", "Wrong date in chat."),
            late_error(4, "user", "Wrong date in the PR description."),
        ]), LABELS)

    def test_late_errors_report_each_invalid_field(self):
        with self.assertRaises(ValueError) as rejected:
            scorecard._validate(record(late_errors=[late_error(5, "reviewer", "")]), LABELS)
        for field in ("turn", "found_by", "error"):
            with self.subTest(field=field):
                self.assertRegex(str(rejected.exception), rf"late_errors[^\n]*{field}:")

    def test_late_errors_must_be_a_list_of_objects(self):
        for name, value in [("not a list", {}), ("entry is not an object", ["Wrong date in chat."])]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, r"late_errors"):
                scorecard._validate(record(late_errors=value), LABELS)


class LateErrorLedgerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        store = patch.object(scorecard, "STORE", Path(directory.name))
        store.start()
        self.addCleanup(store.stop)

    def write_record(self, record_id, started, **fields):
        stored = record(
            schema=2,
            project="example-project",
            started=started,
            turns_at=[started],
            facts={"replies": 0, "reply_chars_median": 0, "shorten_asks": 0, "tool_calls": 1, "failed_calls": 0},
            consumed={},
        )
        stored.update(fields)
        (scorecard._scores_dir() / f"{record_id}.json").write_text(json.dumps(stored), encoding="utf-8")

    def test_late_error_keeps_its_key_through_review_outcomes(self):
        self.write_record("example-session@2", "2026-06-08T12:00:00+00:00", schema=3,
                          late_errors=[late_error(3, "user", "Wrong date in chat.")])
        key = "example-session@2:late:0"
        [finding] = scorecard.unconsumed()
        self.assertEqual(finding, {
            "key": key,
            "kind": "late_error",
            "reason": "found by user: Wrong date in chat.",
            "turn": 3,
            "found_by": "user",
            "session": "example-session",
            "project": "example-project",
            "started": "2026-06-08T12:00:00+00:00",
            "summary": "Reviewed the proposed change.",
            "evidence": [],
        })
        scorecard.consume([key], "watched", "Only one occurrence.")
        self.assertEqual(scorecard.watched(), [{**finding, "watch_note": "Only one occurrence."}])
        scorecard.consume([key], "accepted")
        self.assertEqual(scorecard.unconsumed(), [])
        self.assertEqual(scorecard.watched(), [])

    def test_legacy_findings_still_load_and_trend_distinguishes_unknown_from_zero(self):
        self.write_record("legacy@2", "2026-06-01T12:00:00+00:00", hidden_failures=["Failed upload not reported."])
        self.write_record("empty@2", "2026-06-08T12:00:00+00:00", schema=3, late_errors=[])
        self.write_record("mixed-old@2", "2026-06-15T12:00:00+00:00")
        self.write_record("mixed-first@2", "2026-06-15T12:00:00+00:00", schema=3, late_errors=[
            late_error(2, "agent", "Wrong date in chat."),
            late_error(3, "user", "Wrong date in the PR description."),
        ])
        self.write_record("mixed-second@2", "2026-06-16T12:00:00+00:00", schema=3, late_errors=[
            late_error(3, "user", "Wrong date in a posted comment."),
        ])

        legacy_findings = [finding for finding in scorecard.unconsumed() if finding["key"].startswith("legacy@2:")]
        self.assertEqual([finding["key"] for finding in legacy_findings], ["legacy@2:hidden:0"])

        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            scorecard.trend()
        header, separator, *rows = [
            [cell.strip() for cell in line.split("|")[1:-1]] for line in output.getvalue().splitlines()
        ]
        index = header.index("failed calls") + 1
        self.assertEqual(header[index:index + 2], ["late errors (agent)", "late errors (user)"])
        self.assertEqual(len(separator), len(header))
        self.assertEqual({row[0]: row[index:index + 2] for row in rows}, {
            "2026-06-01": ["–", "–"],
            "2026-06-08": ["0", "0"],
            "2026-06-15": ["1", "2"],
        })
