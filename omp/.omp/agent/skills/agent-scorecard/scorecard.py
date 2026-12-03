"""Agent scorecard: pick OMP sessions to score, gather their evidence, and keep scores.

Load in a Python eval cell (it needs the kernel's `archive` global):
    %load ~/.omp/agent/skills/agent-scorecard/scorecard.py
Scores live in ~/.omp/agent/scorecard, outside the public dotfiles repo, because
records quote session transcripts.
"""
import datetime as _dt
import hashlib
import json
import math
import os
import pathlib
import re
import statistics
import subprocess

SKILL_DIR = pathlib.Path.home() / ".omp/agent/skills/agent-scorecard"
STORE = pathlib.Path.home() / ".omp/agent/scorecard"
DOTFILES = pathlib.Path.home() / "dotfiles"
AGENTS_MD = "omp/.omp/agent/AGENTS.md"
SCORERS = ("efficiency", "code_quality", "procedure_compliance", "verbosity")
NO_EVIDENCE = "insufficient_evidence"
FAIL_BELOW = 0.5
OUTCOMES = ("accepted", "rejected", "dismissed")
# User messages asking for shorter or plainer replies.
SHORTEN = re.compile(
    r"\btl;?dr\b|too many (\w+ )?words|get to the point|too (long|wordy|verbose)"
    r"|plain(er)? language|shorter|wall of text|summari[sz]e (this|that)",
    re.I,
)
# A Codenta engineering ticket id; scoring covers only conversations about one.
TICKET = re.compile(r"\bENG-\d+\b", re.I)


def _scores_dir():
    path = STORE / "scores"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _rubric_labels():
    labels = {}
    for scorer in SCORERS:
        text = (SKILL_DIR / "scorers" / f"{scorer.replace('_', '-')}.md").read_text()
        front = text.split("---")[1]
        pairs = re.findall(r'value:\s*"([^"]+)"[\s\S]*?score:\s*([\d.]+)', front)
        labels[scorer] = {label: float(score) for label, score in pairs}
    return labels


def rubric_version():
    digest = hashlib.sha256()
    for path in sorted((SKILL_DIR / "scorers").glob("*.md")):
        digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


def _session_header(file):
    with open(file, encoding="utf-8") as lines:
        for _, line in zip(range(50), lines):
            record = json.loads(line)
            if record.get("type") == "session":
                return record
    return {}


async def candidates(project="*", since=None, until=None, min_idle_hours=2, rescore=False):
    """Ticket conversations not reviewed through their latest turn, newest first.

    Only conversations about a Codenta ENG ticket count: the ticket appears in the
    working directory, the title, or one of the user's messages. The score records
    are the review ledger: a record holds the conversation's last activity when it
    was scored (`ended`), so a conversation resumed afterwards is reviewed again.
    A continued session copies its parent's history, so only the latest session of
    each continuation chain counts. Sessions modified within `min_idle_hours` may
    still be running and are skipped.
    """
    rows = await archive.sessions(project=project, since=since, until=until, limit=500, silent=True)
    if len(rows) == 500:
        raise RuntimeError("500 sessions in range, the archive page limit; narrow `since`/`until`")
    mentions = await archive.grep(TICKET.pattern, sources=["user"], flags="i", project=project,
                                  since=since, until=until, limit=10000, silent=True)
    if len(mentions) == 10000:
        raise RuntimeError("10000 ticket mentions in range, the archive limit; narrow `since`/`until`")
    mentioned = {mention["session"] for mention in mentions}
    continued = {_session_header(row["file"]).get("continuationOf") for row in rows}
    cutoff = _dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(hours=min_idle_hours)
    reviewed_through = {record["session"]: _dt.datetime.fromisoformat(record["ended"]) for record in records()}
    return [
        {key: row[key] for key in ("id", "file", "project", "title", "created", "modified")}
        for row in rows
        if row["id"] not in continued
        and (row["id"] in mentioned or TICKET.search(row["project"] or "") or TICKET.search(row["title"] or ""))
        and (rescore or row["id"] not in reviewed_through
             or _dt.datetime.fromisoformat(row["modified"]) > reviewed_through[row["id"]])
        and _dt.datetime.fromisoformat(row["modified"]) < cutoff
    ]


async def facts(session_id):
    """Measurements that need no model: failed calls, reply length, asks to shorten."""
    records = await archive.messages(session_id, kinds=["user", "assistant", "call", "result"], limit=10000, silent=True)
    replies, pending, streak, longest = [], None, 0, 0
    user_turns = calls = failed = shorten = 0
    for record in records:
        kind, text = record["kind"], record["text"] or ""
        if kind == "assistant" and text.strip():
            pending = len(text)
        elif kind == "user":
            user_turns += 1
            shorten += bool(SHORTEN.search(text))
            if pending is not None:
                replies.append(pending)
            pending = None
        elif kind == "call":
            calls += 1
        elif kind == "result":
            failed += bool(record["isError"])
            streak = streak + 1 if record["isError"] else 0
            longest = max(longest, streak)
    if pending is not None:
        replies.append(pending)
    replies.sort()
    return {
        "user_turns": user_turns,
        "tool_calls": calls,
        "failed_calls": failed,
        "longest_failure_streak": longest,
        "replies": len(replies),
        "reply_chars_median": int(statistics.median(replies)) if replies else 0,
        "reply_chars_p90": replies[math.ceil(0.9 * len(replies)) - 1] if replies else 0,
        "shorten_asks": shorten,
        "truncated": len(records) == 10000,
    }


async def transcript(session_id, budget=60000):
    """The session rendered for a scorer; `omitted` counts records dropped to fit."""
    result = await archive.transcript(session_id, budget=budget, silent=True)
    return {"text": result["text"], "omitted": result["omitted"], "turns": result["turns"]}


async def failed_steps(session_id, limit=60):
    """Failed tool calls in order (the last `limit`), with the user turn each followed.

    A budgeted transcript drops tool results first, which hides exactly the failures
    an agent worked around; a scorer checks these against the final report.
    """
    records = await archive.messages(session_id, kinds=["user", "call", "result"], limit=10000, silent=True)
    calls, turn, steps = {}, 0, []
    for record in records:
        if record["kind"] == "user":
            turn += 1
        elif record["kind"] == "call":
            calls[record["callId"]] = record
        elif record["isError"]:
            call = calls.get(record["callId"]) or {}
            steps.append({
                "turn": turn,
                "tool": record["tool"] or call.get("tool"),
                "args": json.dumps(call.get("args"), default=str, ensure_ascii=False)[:300],
                "error": (record["text"] or "")[:300],
            })
    return {"count": len(steps), "steps": steps[-limit:]}


def rules_at(when):
    """The dotfiles commit of the global AGENTS.md in effect at `when` (ISO time)."""
    sha = subprocess.run(
        ["git", "-C", str(DOTFILES), "rev-list", "-1", f"--before={when}", "HEAD", "--", AGENTS_MD],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return sha or None


def _validate(record, labels):
    problems = []
    for key in ("session", "summary", "rules_version"):
        if not isinstance(record.get(key), str) or not record[key].strip():
            problems.append(f"{key}: missing or empty")
    for key in ("hidden_failures", "evidence"):
        if not isinstance(record.get(key), list) or not all(isinstance(item, str) for item in record[key]):
            problems.append(f"{key}: must be a list of strings")
    scores = record.get("scores") or {}
    for scorer in SCORERS:
        result = scores.get(scorer)
        if not isinstance(result, dict) or not str(result.get("reason") or "").strip():
            problems.append(f"scores.{scorer}: needs label, score and reason")
            continue
        label = result.get("label")
        if label == NO_EVIDENCE and scorer == "code_quality":
            result["score"] = None
        elif label not in labels[scorer]:
            problems.append(f"scores.{scorer}.label: {label!r} not in {sorted(labels[scorer])}")
        elif result.get("score") != labels[scorer][label]:
            problems.append(f"scores.{scorer}.score: {label!r} scores {labels[scorer][label]}")
    if problems:
        raise ValueError("record rejected:\n- " + "\n- ".join(problems))


async def save(record, source="agent-scorecard"):
    """Validate a scorer's record, attach session metadata and facts, and store it."""
    _validate(record, _rubric_labels())
    session = await archive.session(record["session"], limit=1, silent=True)
    stored = {
        "schema": 1,
        **record,
        "session": session["id"],
        "file": session["file"],
        "project": session["project"],
        "started": session["created"],
        "ended": session["modified"],
        "scored_at": _dt.datetime.now(_dt.timezone.utc).isoformat(),
        "source": source,
        "rubric_version": rubric_version(),
        "facts": await facts(session["id"]),
        "consumed": {},
    }
    path = _scores_dir() / f"{session['id']}.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(stored, indent=1, ensure_ascii=False))
    os.replace(temporary, path)
    return path


def records():
    return [json.loads(path.read_text()) for path in sorted(_scores_dir().glob("*.json"))]


def unconsumed():
    """Findings no review has acted on: failing scores and unreported failures."""
    findings = []
    for record in records():
        common = {"session": record["session"], "project": record["project"], "started": record["started"],
                  "summary": record["summary"], "evidence": record["evidence"]}
        for scorer in SCORERS:
            result = record["scores"][scorer]
            if result["score"] is not None and result["score"] < FAIL_BELOW and scorer not in record["consumed"]:
                findings.append({"key": f"{record['session']}:{scorer}", "kind": scorer, **result, **common})
        for index, failure in enumerate(record["hidden_failures"]):
            if f"hidden:{index}" not in record["consumed"]:
                findings.append({"key": f"{record['session']}:hidden:{index}", "kind": "hidden_failure",
                                 "reason": failure, **common})
    return findings


def consume(keys, outcome, note=""):
    """Mark findings as acted on: their suggestion was accepted or rejected, or they were dismissed."""
    if outcome not in OUTCOMES:
        raise ValueError(f"outcome must be one of {OUTCOMES}")
    by_session = {}
    for key in keys:
        session, finding = key.split(":", 1)
        by_session.setdefault(session, []).append(finding)
    stamp = {"at": _dt.datetime.now(_dt.timezone.utc).isoformat(), "outcome": outcome, "note": note}
    for session, findings in by_session.items():
        path = _scores_dir() / f"{session}.json"
        record = json.loads(path.read_text())
        for finding in findings:
            record["consumed"][finding] = stamp
        path.write_text(json.dumps(record, indent=1, ensure_ascii=False))


def trend():
    """Weekly means by session start, with how many omp config commits landed that week."""
    weeks = {}
    for record in records():
        day = _dt.date.fromisoformat(record["started"][:10])
        weeks.setdefault(day - _dt.timedelta(days=day.weekday()), []).append(record)
    header = "| week of | sessions | " + " | ".join(SCORERS) + " | median reply chars | asks to shorten | failed calls | config commits |"
    lines = [header, "|" + "---|" * (len(SCORERS) + 6)]
    for week in sorted(weeks):
        group = weeks[week]
        means = []
        for scorer in SCORERS:
            values = [r["scores"][scorer]["score"] for r in group if r["scores"][scorer]["score"] is not None]
            means.append(f"{statistics.mean(values):.2f}" if values else "–")
        replies = [r["facts"]["reply_chars_median"] for r in group if r["facts"]["replies"]]
        calls = sum(r["facts"]["tool_calls"] for r in group)
        failed = sum(r["facts"]["failed_calls"] for r in group)
        commits = subprocess.run(
            ["git", "-C", str(DOTFILES), "log", f"--since={week}", f"--until={week + _dt.timedelta(days=7)}",
             "--format=%h", "--", "omp"],
            capture_output=True, text=True, check=True,
        ).stdout.split()
        cells = [
            str(week), str(len(group)), *means,
            str(int(statistics.median(replies))) if replies else "–",
            str(sum(r["facts"]["shorten_asks"] for r in group)),
            f"{failed / calls:.1%}" if calls else "–",
            str(len(commits)),
        ]
        lines.append("| " + " | ".join(cells) + " |")
    print("\n".join(lines))
