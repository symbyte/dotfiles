from contextlib import redirect_stdout
import fcntl
from io import StringIO
import json
import runpy
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch


WATCH = runpy.run_path(str(Path(__file__).resolve().parents[1] / "local-bin/.local/bin/ticket-watch"))
ticket_of_branch = WATCH["ticket_of_branch"]
split_blockers = WATCH["split_blockers"]
decide = WATCH["decide"]
plan_renames = WATCH["plan_renames"]
todo_blockers = WATCH["todo_blockers"]
read_mirror = WATCH["read_mirror"]
news_of = WATCH["news_of"]
plan_wakes = WATCH["plan_wakes"]
references = WATCH["references"]
slack_activity = WATCH["slack_activity"]
slack_prompt = WATCH["slack_prompt"]
run_fact = WATCH["run_fact"]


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


def wait(on, item=None, since="2026-12-10T12:00:00.000Z"):
    return {"on": on, "item": item or f"⏸ Waiting on {on}: something. Blocks: Work", "since": since}


def fact(state, closed=False, activity=()):
    return {"state": state, "closed": closed, "activity": list(activity)}


class TodoBlockersTest(unittest.TestCase):
    def test_a_wait_on_a_ticket_follows_the_ticket_state_on_linear(self):
        facts = {"ENG-6062": fact("Assigned"), "ENG-5994": fact("Verified in Dev", closed=True)}
        self.assertEqual(
            todo_blockers([wait("ENG-6062"), wait("ENG-5994")], facts),
            ([{"id": "ENG-6062", "state": "Assigned"}], [{"id": "ENG-5994", "state": "Verified in Dev"}]),
        )

    def test_a_wait_on_a_person_stays_open_under_their_name_until_the_agent_closes_it(self):
        self.assertEqual(todo_blockers([wait("Daniel")], {}), ([{"id": "Daniel", "state": "waiting"}], []))

    def test_a_wait_naming_two_tickets_waits_on_each(self):
        facts = {"ENG-6062": fact("Assigned"), "ENG-6063": fact("Canceled", closed=True)}
        self.assertEqual(
            todo_blockers([wait("ENG-6062 and ENG-6063")], facts),
            ([{"id": "ENG-6062", "state": "Assigned"}], [{"id": "ENG-6063", "state": "Canceled"}]),
        )


DANIEL_LINK = "⏸ Waiting on Daniel: his reply on https://linear.app/codenta-ai/issue/ENG-5788/prep-seat#comment-fd42. Blocks: Work"
PR_LINK = "⏸ Waiting on Dave: a review of https://github.com/codenta-ai/codenta-web/pull/7812. Blocks: Work"
PR = "codenta-ai/codenta-web#7812"


class NewsOfTest(unittest.TestCase):
    def test_a_closed_ticket_in_the_wait_is_news(self):
        self.assertEqual(news_of(wait("ENG-5994"), {"ENG-5994": fact("Verified in Dev", closed=True)}), "ENG-5994 is Verified in Dev")

    def test_comments_on_an_awaited_ticket_are_not_news_until_it_closes(self):
        facts = {"ENG-6062": fact("Assigned", activity=[{"by": "dave", "at": "2026-12-10T13:00:00Z"}])}
        self.assertIsNone(news_of(wait("ENG-6062"), facts))

    def test_a_reply_after_the_wait_started_on_a_linked_ticket_is_news(self):
        facts = {"ENG-5788": fact("Assigned", activity=[
            {"by": "daniel_shimunov", "at": "2026-12-10T11:00:00.000Z"},
            {"by": "daniel_shimunov", "at": "2026-12-10T13:30:00.000Z"},
        ])}
        self.assertEqual(news_of(wait("Daniel", DANIEL_LINK), facts), "ENG-5788 has a new reply from daniel_shimunov at 2026-12-10T13:30:00.000Z")

    def test_a_reply_from_before_the_wait_started_is_not_news(self):
        facts = {"ENG-5788": fact("Assigned", activity=[{"by": "daniel_shimunov", "at": "2026-12-10T11:59:59Z"}])}
        self.assertIsNone(news_of(wait("Daniel", DANIEL_LINK), facts))

    def test_a_merged_linked_pull_request_is_news(self):
        self.assertEqual(news_of(wait("Dave", PR_LINK), {PR: fact("MERGED", closed=True)}), f"{PR} is MERGED")

    def test_a_review_after_the_wait_started_on_a_linked_pull_request_is_news(self):
        facts = {PR: fact("OPEN", activity=[{"by": "daveminer", "at": "2026-12-10T12:00:01Z"}])}
        self.assertEqual(news_of(wait("Dave", PR_LINK), facts), f"{PR} has a new reply from daveminer at 2026-12-10T12:00:01Z")

    def test_a_wait_without_a_start_time_reports_only_closed_links(self):
        facts = {"ENG-5788": fact("Assigned", activity=[{"by": "daniel_shimunov", "at": "2026-12-10T13:30:00Z"}])}
        self.assertIsNone(news_of(wait("Daniel", DANIEL_LINK, since=None), facts))


SLACK_DM = "⏸ Waiting on Geof: Stripe access (https://codenta.slack.com/archives/D0CGUD0EZ7Z/p1796915237175519). Blocks: Work"
SLACK_REPLY = "⏸ Waiting on Daniel: his answer https://codenta.slack.com/archives/C0ABC/p1796920000000100?thread_ts=1796915237.175519&cid=C0ABC. Blocks: Work"
HEADLESS_OUTPUT = """Extension error (<todo.backend>): something unrelated
Working...
{"messages":[{"user":"U0CHD4JH36G","name":"Steven Chambers","ts":"1796915237.175519"},{"user":"U069W2QJ30Q","name":"Geof","ts":"1796918212.571249"}]}
"""


class SlackTest(unittest.TestCase):
    def test_a_slack_link_names_its_thread(self):
        self.assertEqual(references(wait("Geof", SLACK_DM)), ([], ["Slack D0CGUD0EZ7Z 1796915237.175519"]))

    def test_a_link_to_a_reply_names_the_thread_it_belongs_to(self):
        self.assertEqual(references(wait("Daniel", SLACK_REPLY)), ([], ["Slack C0ABC 1796915237.175519"]))

    def test_the_headless_read_gives_messages_from_others_with_their_times(self):
        self.assertEqual(slack_activity(HEADLESS_OUTPUT, "U0CHD4JH36G"), [{"by": "Geof", "at": "2026-12-10T15:56:52.571249+00:00"}])

    def test_a_reply_from_someone_else_after_the_wait_started_is_news(self):
        facts = {"Slack D0CGUD0EZ7Z 1796915237.175519": fact("open", activity=slack_activity(HEADLESS_OUTPUT, "U0CHD4JH36G"))}
        self.assertEqual(
            news_of(wait("Geof", SLACK_DM, since="2026-12-10T15:40:00.000Z"), facts),
            "Slack D0CGUD0EZ7Z 1796915237.175519 has a new reply from Geof at 2026-12-10T15:56:52.571249+00:00",
        )
        self.assertIsNone(news_of(wait("Geof", SLACK_DM, since="2026-12-10T16:00:00.000Z"), facts))

    def test_a_direct_message_also_reads_new_messages_outside_the_thread(self):
        prompt = slack_prompt("Slack D0CGUD0EZ7Z 1796915237.175519", "1796917200.000000")
        self.assertIn('mcp__slack_read_thread with channel_id "D0CGUD0EZ7Z", message_ts "1796915237.175519", oldest "1796917200.000000"', prompt)
        self.assertIn('mcp__slack_read_channel with channel_id "D0CGUD0EZ7Z", oldest "1796917200.000000"', prompt)

    def test_a_channel_reads_only_the_thread(self):
        self.assertNotIn("mcp__slack_read_channel", slack_prompt("Slack C0ABC 1796915237.175519", "1796917200.000000"))

    def test_unreadable_output_is_an_error_not_silence(self):
        with self.assertRaises(ValueError):
            slack_activity("Working...\nI could not read the thread.\n", "U0CHD4JH36G")

    def test_the_headless_reader_may_only_read_slack(self):
        rules = dict(line.strip().split(": ") for line in WATCH["SLACK_APPROVALS"].splitlines()[2:])
        self.assertEqual({tool for tool, rule in rules.items() if rule == "allow"}, {"mcp__slack_read_thread", "mcp__slack_read_channel"})
        self.assertIn("mcp__slack_send_message", rules)
        self.assertEqual(set(rules.values()), {"allow", "deny"})
        self.assertIn("--approval-mode=always-ask", WATCH["SLACK_READER"])


RUN_WAIT = "⏸ Waiting on Deploy to Dev: the deploy (https://github.com/codenta-ai/codenta-web/actions/runs/48589935154, then https://github.com/codenta-ai/codenta-web/actions/runs/48592357161/job/1374). Blocks: Work"
RUN_A = "codenta-ai/codenta-web run 48589935154"
RUN_B = "codenta-ai/codenta-web run 48592357161"


class RunTest(unittest.TestCase):
    def test_run_links_name_their_runs_with_or_without_a_job(self):
        self.assertEqual(references(wait("Deploy to Dev", RUN_WAIT)), ([], [RUN_A, RUN_B]))

    def test_a_pull_request_link_is_not_read_as_a_run(self):
        self.assertEqual(references(wait("Dave", PR_LINK)), ([], [PR]))

    def test_a_completed_run_is_news_whatever_its_conclusion(self):
        for conclusion in ["success", "failure"]:
            with self.subTest(conclusion=conclusion):
                facts = {RUN_A: run_fact({"status": "completed", "conclusion": conclusion}), RUN_B: run_fact({"status": "in_progress", "conclusion": ""})}
                self.assertEqual(news_of(wait("Deploy to Dev", RUN_WAIT), facts), f"{RUN_A} is completed: {conclusion}")

    def test_a_run_in_progress_is_not_news(self):
        facts = {ref: run_fact({"status": "in_progress", "conclusion": ""}) for ref in [RUN_A, RUN_B]}
        self.assertIsNone(news_of(wait("Deploy to Dev", RUN_WAIT), facts))


def pane(status, waits, pane_id="w1:p1", session="01a2"):
    return {"pane_id": pane_id, "status": status, "session": session, "waits": waits}


CLOSED_FACTS = {"ENG-5994": fact("Verified in Dev", closed=True)}


class PlanWakesTest(unittest.TestCase):
    def test_an_idle_agent_with_news_is_woken_once(self):
        prompts, woken = plan_wakes([pane("idle", [wait("ENG-5994")])], CLOSED_FACTS, {})
        self.assertEqual(list(prompts), ["w1:p1"])
        self.assertIn("⏸ Waiting on ENG-5994: something. Blocks: Work", prompts["w1:p1"])
        self.assertIn("ENG-5994 is Verified in Dev", prompts["w1:p1"])
        self.assertEqual(plan_wakes([pane("done", [wait("ENG-5994")])], CLOSED_FACTS, woken), ({}, woken))

    def test_a_busy_agent_is_not_woken_and_gets_the_news_later(self):
        for status in ["working", "blocked"]:
            with self.subTest(status=status):
                self.assertEqual(plan_wakes([pane(status, [wait("ENG-5994")])], CLOSED_FACTS, {}), ({}, {}))

    def test_new_news_on_the_same_wait_wakes_the_agent_again(self):
        def facts(at):
            return {"ENG-5788": fact("Assigned", activity=[{"by": "daniel_shimunov", "at": at}])}
        _, woken = plan_wakes([pane("idle", [wait("Daniel", DANIEL_LINK)])], facts("2026-12-10T13:00:00Z"), {})
        prompts, _ = plan_wakes([pane("idle", [wait("Daniel", DANIEL_LINK)])], facts("2026-12-10T14:00:00Z"), woken)
        self.assertIn("2026-12-10T14:00:00Z", prompts["w1:p1"])

    def test_a_wait_without_news_wakes_nobody(self):
        self.assertEqual(plan_wakes([pane("idle", [wait("ENG-6062")])], {"ENG-6062": fact("Assigned")}, {}), ({}, {}))

    def test_closed_waits_leave_the_memory(self):
        _, woken = plan_wakes([pane("idle", [wait("ENG-5994")])], CLOSED_FACTS, {})
        self.assertEqual(plan_wakes([pane("idle", [])], CLOSED_FACTS, woken), ({}, {}))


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


class ManualHoldTest(unittest.TestCase):
    def test_a_manual_hold_outlasts_a_linear_blocker_without_suppressing_wake_news(self):
        main = WATCH["main"]
        waiting = wait("ENG-6062")
        state_type, state_name = "started", "In Progress"

        def herdr(*args):
            self.assertEqual(args, ("pane", "list"))
            return {"result": {"panes": [{
                "pane_id": "w1:p1", "workspace_id": "w1", "cwd": "/work",
                "agent": "omp", "agent_status": "idle", "agent_session": {"value": "session_01a2.jsonl"},
            }]}}

        def run():
            with redirect_stdout(StringIO()) as log:
                self.assertEqual(main(), 0)
            return log.getvalue().splitlines()

        with tempfile.TemporaryDirectory() as directory:
            state_home = Path(directory)
            holds = state_home / "ticket-watch-holds.json"
            holds.write_text(json.dumps({"ENG-5788": ["Daniel", "Daniel"]}))
            memory = state_home / "ticket-watch.json"
            memory.write_text(json.dumps({"waits": {"ENG-5788": {"notified": False}}}))
            mirrors = state_home / "omp-blockers"
            mirrors.mkdir()
            (mirrors / "01a2.json").write_text(json.dumps({"steven": False, "others": [waiting]}))

            def linear_issue(ticket, query):
                if query == WATCH["BLOCKERS_QUERY"]:
                    self.assertEqual(ticket, "ENG-5788")
                    return {"inverseRelations": {"nodes": [relation("blocks", "ENG-6062", state_type, state_name)]}}
                self.assertEqual(ticket, "ENG-6062")
                return {"state": {"type": state_type, "name": state_name}, "comments": {"nodes": []}}

            with patch.object(sys, "argv", ["ticket-watch", "--dry-run"]), patch.dict(
                main.__globals__, STATE_HOME=state_home, MEMORY=memory, MIRRORS=mirrors,
                herdr=herdr, branch_of=lambda _: "eng-5788-prep-seat", linear_issue=linear_issue,
            ):
                self.assertEqual(run(), ["ENG-5788 ⏸ Daniel · ENG-6062", "w1:p1 name ENG-5788 ⏸ Daniel · ENG-6062"])

                state_type, state_name = "completed", "Done"
                wake = f"w1:p1 wake: - “{waiting['item']}”: ENG-6062 is Done"
                self.assertEqual(run(), ["ENG-5788 ⏸ Daniel", "w1:p1 name ENG-5788 ⏸ Daniel", wake])

                holds.unlink()
                self.assertEqual(run(), [
                    "ENG-5788 ▶ unblocked", "ENG-5788 notify: ENG-6062 Done",
                    "w1:p1 name ENG-5788 ▶ unblocked", wake,
                ])


class ScheduledRunTest(unittest.TestCase):
    def test_records_the_result_and_preserves_the_exit_code(self):
        for name, program, limit, outcome, code in [
            ("success", "pass", 5, "ok", 0),
            ("command failure", "raise SystemExit(3)", 5, "error", 3),
            ("deadline exceeded", "import time; time.sleep(30)", 0.1, "timeout", 124),
        ]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                log = StringIO()
                with redirect_stdout(log):
                    result = WATCH["scheduled_run"](
                        [sys.executable, "-c", program], Path(directory) / "watch.lock", limit,
                    )
                self.assertEqual(result, code)
                start, finish = log.getvalue().splitlines()
                self.assertRegex(start, r"^\S+ ticket-watch start run=\d+$")
                self.assertRegex(finish, rf"^\S+ ticket-watch finish {start.split()[-1]} status={outcome} exit={code} duration=\d+\.\d{{3}}s$")

    def test_records_a_lock_skip_without_running_the_command(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "watch.lock"
            with path.open("a") as lock, redirect_stdout(StringIO()) as log:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = WATCH["scheduled_run"]([sys.executable, "-c", "raise SystemExit(9)"], path, 5)
            self.assertEqual(result, 0)
            line, = log.getvalue().splitlines()
            self.assertRegex(line, r"^\S+ ticket-watch skip run=\d+ reason=lock-held$")


if __name__ == "__main__":
    unittest.main()
