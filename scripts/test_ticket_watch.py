import json
import runpy
import tempfile
from pathlib import Path
import unittest


WATCH = runpy.run_path(str(Path(__file__).resolve().parents[1] / "local-bin/.local/bin/ticket-watch"))
ticket_of_branch = WATCH["ticket_of_branch"]
split_blockers = WATCH["split_blockers"]
decide = WATCH["decide"]
plan_renames = WATCH["plan_renames"]
todo_blockers = WATCH["todo_blockers"]
read_mirror = WATCH["read_mirror"]


def relation(kind, identifier, state_type, state_name="Some State"):
    return {"type": kind, "issue": {"identifier": identifier, "state": {"type": state_type, "name": state_name}}}


OPEN = [{"id": "ENG-6062", "state": "Assigned"}]
CLOSED = [{"id": "ENG-5994", "state": "Verified in Dev"}]


class TicketOfBranchTest(unittest.TestCase):
    def test_worktree_branch_names_their_ticket(self):
        self.assertEqual(ticket_of_branch("eng-5788-prep-seat-dismiss-question"), "ENG-5788")

    def test_prefixed_branch_names_their_ticket(self):
        self.assertEqual(ticket_of_branch("fix/eng-4224"), "ENG-4224")

    def test_branches_without_a_ticket_have_none(self):
        for branch in ["main", "visit-replica-slice-0", "release-eng-notes", "feng-12", ""]:
            with self.subTest(branch=branch):
                self.assertIsNone(ticket_of_branch(branch))


class SplitBlockersTest(unittest.TestCase):
    def test_only_blocking_relations_count_and_closed_states_clear_them(self):
        open_blockers, closed_blockers = split_blockers([
            relation("blocks", "ENG-6062", "unstarted", "Assigned"),
            relation("blocks", "ENG-6100", "started", "In Review"),
            relation("blocks", "ENG-5994", "completed", "Verified in Dev"),
            relation("blocks", "ENG-6001", "canceled", "Canceled"),
            relation("blocks", "ENG-6002", "duplicate", "Duplicate"),
            relation("related", "ENG-3501", "unstarted"),
        ])
        self.assertEqual([b["id"] for b in open_blockers], ["ENG-6062", "ENG-6100"])
        self.assertEqual(
            closed_blockers,
            [
                {"id": "ENG-5994", "state": "Verified in Dev"},
                {"id": "ENG-6001", "state": "Canceled"},
                {"id": "ENG-6002", "state": "Duplicate"},
            ],
        )


class DecideTest(unittest.TestCase):
    def test_an_open_blocker_parks_the_ticket_and_names_the_blocker(self):
        self.assertEqual(decide(OPEN, CLOSED, None, working=False), ("⏸ ENG-6062", False, {"notified": False}))

    def test_every_open_blocker_is_named(self):
        token, _, _ = decide(OPEN + [{"id": "ENG-6063", "state": "Assigned"}], [], None, working=False)
        self.assertEqual(token, "⏸ ENG-6062 ENG-6063")

    def test_a_parked_ticket_whose_blockers_all_close_is_announced_once(self):
        first = decide([], CLOSED, {"notified": False}, working=False)
        self.assertEqual(first, ("▶ unblocked", True, {"notified": True}))
        second = decide([], CLOSED, first[2], working=False)
        self.assertEqual(second, ("▶ unblocked", False, {"notified": True}))

    def test_work_resuming_after_the_unblock_clears_the_mark(self):
        self.assertEqual(decide([], CLOSED, {"notified": True}, working=True), (None, False, None))

    def test_a_new_open_blocker_parks_an_unblocked_ticket_again(self):
        self.assertEqual(decide(OPEN, CLOSED, {"notified": True}, working=False), ("⏸ ENG-6062", False, {"notified": False}))

    def test_a_ticket_never_seen_parked_gets_no_mark(self):
        for open_blockers, closed_blockers in [([], CLOSED), ([], [])]:
            with self.subTest(closed=closed_blockers):
                self.assertEqual(decide(open_blockers, closed_blockers, None, working=False), (None, False, None))

    def test_a_remembered_ticket_whose_blocker_relations_were_removed_is_forgotten(self):
        self.assertEqual(decide([], [], {"notified": False}, working=False), (None, False, None))

    def test_a_parked_ticket_stays_parked_while_its_agent_works(self):
        self.assertEqual(decide(OPEN, [], None, working=True), ("⏸ ENG-6062", False, {"notified": False}))

    def test_a_question_for_steven_hides_the_mark_while_it_is_open(self):
        self.assertEqual(
            decide(OPEN, [], {"notified": False}, working=False, waiting_on_steven=True),
            (None, False, {"notified": False}),
        )

    def test_the_mark_comes_back_once_steven_answers(self):
        self.assertEqual(decide(OPEN, [], {"notified": False}, working=False, waiting_on_steven=False), ("⏸ ENG-6062", False, {"notified": False}))


def wait(on):
    return {"on": on, "item": f"⏸ Waiting on {on}: something. Blocks: Work"}


class TodoBlockersTest(unittest.TestCase):
    def test_a_wait_on_a_ticket_follows_the_ticket_state_on_linear(self):
        states = {"ENG-6062": {"state": "Assigned", "type": "unstarted"}, "ENG-5994": {"state": "Verified in Dev", "type": "completed"}}
        self.assertEqual(
            todo_blockers([wait("ENG-6062"), wait("ENG-5994")], states),
            ([{"id": "ENG-6062", "state": "Assigned"}], [{"id": "ENG-5994", "state": "Verified in Dev"}]),
        )

    def test_a_wait_on_a_person_stays_open_under_their_name_until_the_agent_closes_it(self):
        self.assertEqual(todo_blockers([wait("Daniel")], {}), ([{"id": "Daniel", "state": "waiting"}], []))

    def test_a_wait_naming_two_tickets_waits_on_each(self):
        states = {"ENG-6062": {"state": "Assigned", "type": "unstarted"}, "ENG-6063": {"state": "Canceled", "type": "canceled"}}
        self.assertEqual(
            todo_blockers([wait("ENG-6062 and ENG-6063")], states),
            ([{"id": "ENG-6062", "state": "Assigned"}], [{"id": "ENG-6063", "state": "Canceled"}]),
        )


class ReadMirrorTest(unittest.TestCase):
    def test_the_mirror_of_a_pane_session_gives_its_questions_and_waits(self):
        with tempfile.TemporaryDirectory() as directory:
            session = "/home/u/.omp/agent/sessions/-tmp/2026-12-09T15-39-38-207Z_01a25b75-d35f.jsonl"
            mirror = {"steven": ["🔴 Blocker for Steven: Which license?"], "others": [wait("ENG-6062")]}
            (Path(directory) / "01a25b75-d35f.json").write_text(json.dumps(mirror))
            self.assertEqual(read_mirror(Path(directory), session), (True, [wait("ENG-6062")]))

    def test_a_session_without_a_mirror_waits_on_nobody(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(read_mirror(Path(directory), "/sessions/-tmp/2026-12-09T15-39-38-207Z_01a2.jsonl"), (False, []))
            self.assertEqual(read_mirror(Path(directory), None), (False, []))


class PlanRenamesTest(unittest.TestCase):
    def test_a_parked_pane_is_named_once_with_its_mark(self):
        desired = {"w1:p1": "ENG-5788 ⏸ ENG-6062"}
        renames, named = plan_renames(desired, {}, kept=set())
        self.assertEqual(renames, {"w1:p1": "ENG-5788 ⏸ ENG-6062"})
        self.assertEqual(plan_renames(desired, named, kept=set()), ({}, named))

    def test_a_changed_mark_renames_the_pane_again(self):
        renames, named = plan_renames({"w1:p1": "ENG-5788 ▶ unblocked"}, {"w1:p1": "ENG-5788 ⏸ ENG-6062"}, kept=set())
        self.assertEqual(renames, {"w1:p1": "ENG-5788 ▶ unblocked"})
        self.assertEqual(named, {"w1:p1": "ENG-5788 ▶ unblocked"})

    def test_a_pane_this_script_named_gets_its_name_cleared_when_no_longer_parked(self):
        self.assertEqual(plan_renames({"w1:p1": None}, {"w1:p1": "ENG-5788 ▶ unblocked"}, kept=set()), ({"w1:p1": None}, {}))

    def test_a_pane_this_script_never_named_keeps_its_name(self):
        self.assertEqual(plan_renames({"w1:p2": None}, {}, kept=set()), ({}, {}))

    def test_a_closed_pane_is_forgotten_without_a_rename(self):
        self.assertEqual(plan_renames({}, {"w1:p9": "ENG-5788 ⏸ ENG-6062"}, kept=set()), ({}, {}))

    def test_a_pane_whose_ticket_could_not_be_read_keeps_its_name(self):
        self.assertEqual(
            plan_renames({"w1:p1": None}, {"w1:p1": "ENG-5788 ⏸ ENG-6062"}, kept={"w1:p1"}),
            ({}, {"w1:p1": "ENG-5788 ⏸ ENG-6062"}),
        )


if __name__ == "__main__":
    unittest.main()
