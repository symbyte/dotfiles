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
RULES_MD = "omp/.omp/agent/RULES.md"
SCORERS = ("efficiency", "code_quality", "procedure_compliance", "verbosity")
NO_EVIDENCE = "insufficient_evidence"
FAIL_BELOW = 0.5
OUTCOMES = ("accepted", "rejected", "dismissed", "watched")
LATE_ERROR_FINDERS = ("agent", "user")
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


async def _user_turns(session_id):
    """Timestamps of a session's user turns in order; turn n is index n-1.

    A continued or forked session copies its parent's turns with their original
    timestamps, so a timestamp names one turn across all sessions that share it.
    """
    messages = await archive.messages(session_id, kinds=["user"], limit=10000, silent=True)
    return [message["at"] for message in messages]


async def reviewed_turns():
    """Timestamps of every user turn a score record covers: the review ledger.

    Records written before turn tracking hold only `ended`, the session's last
    activity when scored; their turns are filled in from the archive once and
    written back.
    """
    reviewed = set()
    for path in sorted(_scores_dir().glob("*.json")):
        record = json.loads(path.read_text())
        if "turns_at" not in record:
            ended = _dt.datetime.fromisoformat(record["ended"])
            turns = await _user_turns(record["session"])
            record["turns_at"] = [at for at in turns if _dt.datetime.fromisoformat(at) <= ended]
            record["turns"] = [1, len(record["turns_at"])]
            record["id"] = path.stem
            path.write_text(json.dumps(record, indent=1, ensure_ascii=False))
        reviewed.update(record["turns_at"])
    return reviewed


async def candidates(project="*", since=None, until=None, min_idle_hours=2, rescore=False):
    """Ticket conversations with user turns no score record covers, newest first.

    Only conversations about a Codenta ENG ticket count: the ticket appears in the
    working directory, the title, or one of the user's messages. Each candidate's
    `turns` is the range [first, last] still to review. Sessions are visited newest
    first and claim their unreviewed turns, so history a continuation or fork copied
    from its parent is reviewed once, in the newest session holding it. Sessions
    modified within `min_idle_hours` may still be running and are skipped.
    """
    rows = await archive.sessions(project=project, since=since, until=until, limit=500, silent=True)
    if len(rows) == 500:
        raise RuntimeError("500 sessions in range, the archive page limit; narrow `since`/`until`")
    mentions = await archive.grep(TICKET.pattern, sources=["user"], flags="i", project=project,
                                  since=since, until=until, limit=10000, silent=True)
    if len(mentions) == 10000:
        raise RuntimeError("10000 ticket mentions in range, the archive limit; narrow `since`/`until`")
    mentioned = {mention["session"] for mention in mentions}
    cutoff = _dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(hours=min_idle_hours)
    claimed = set() if rescore else await reviewed_turns()
    picked = []
    for row in sorted(rows, key=lambda row: row["modified"], reverse=True):
        if _dt.datetime.fromisoformat(row["modified"]) >= cutoff or not (
            row["id"] in mentioned or TICKET.search(row["project"] or "") or TICKET.search(row["title"] or "")
        ):
            continue
        turns = await _user_turns(row["id"])
        new = [number for number, at in enumerate(turns, 1) if at not in claimed]
        claimed.update(turns)
        if new:
            picked.append({**{key: row[key] for key in ("id", "file", "project", "title", "created", "modified")},
                           "turns": [new[0], len(turns)]})
    return picked


def _in(turns, turn):
    """Whether a record at `turn` falls in the range; records before the first user turn belong to turn 1."""
    return turns is None or turns[0] <= max(turn, 1) <= turns[1]


async def facts(session_id, turns=None):
    """Measurements that need no model, over `turns` ([first, last]) or the whole session."""
    records = await archive.messages(session_id, kinds=["user", "assistant", "call", "result"], limit=10000, silent=True)
    replies, pending, streak, longest, turn = [], None, 0, 0, 0
    user_turns = calls = failed = shorten = 0
    for record in records:
        kind, text = record["kind"], record["text"] or ""
        if kind == "user":
            if pending is not None and _in(turns, turn):
                replies.append(pending)
            pending = None
            turn += 1
            if _in(turns, turn):
                user_turns += 1
                shorten += bool(SHORTEN.search(text))
        elif not _in(turns, turn):
            continue
        elif kind == "assistant" and text.strip():
            pending = len(text)
        elif kind == "call":
            calls += 1
        elif kind == "result":
            failed += bool(record["isError"])
            streak = streak + 1 if record["isError"] else 0
            longest = max(longest, streak)
    if pending is not None and _in(turns, turn):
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


async def transcript(session_id, turns=None, budget=60000):
    """The session's `turns` ([first, last], or all) rendered for a scorer; `omitted` counts records dropped to fit."""
    window = {} if turns is None else {"turns": list(turns)}
    result = await archive.transcript(session_id, budget=budget, silent=True, **window)
    return {"text": result["text"], "omitted": result["omitted"], "turns": result["turns"]}


async def failed_steps(session_id, turns=None, limit=60):
    """Failed tool calls in `turns` ([first, last], or all) in order (the last `limit`), with the user turn each followed.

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
        elif record["isError"] and _in(turns, turn):
            call = calls.get(record["callId"]) or {}
            steps.append({
                "turn": turn,
                "tool": record["tool"] or call.get("tool"),
                "args": json.dumps(call.get("args"), default=str, ensure_ascii=False)[:300],
                "error": (record["text"] or "")[:300],
            })
    return {"count": len(steps), "steps": steps[-limit:]}


def rules_at(when):
    """The dotfiles commit of the global AGENTS.md and RULES.md in effect at `when` (ISO time)."""
    sha = subprocess.run(
        ["git", "-C", str(DOTFILES), "rev-list", "-1", f"--before={when}", "HEAD", "--", AGENTS_MD, RULES_MD],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return sha or None


def _validate(record, labels):
    problems = []
    for key in ("session", "summary", "rules_version"):
        if not isinstance(record.get(key), str) or not record[key].strip():
            problems.append(f"{key}: missing or empty")
    turns = record.get("turns")
    valid_turns = (isinstance(turns, list) and len(turns) == 2 and all(isinstance(n, int) for n in turns)
                   and 1 <= turns[0] <= turns[1])
    if not valid_turns:
        problems.append("turns: must be the candidate's [first, last] user turns")
    for key in ("hidden_failures", "evidence"):
        if not isinstance(record.get(key), list) or not all(isinstance(item, str) for item in record[key]):
            problems.append(f"{key}: must be a list of strings")
    late_errors = record.get("late_errors")
    if not isinstance(late_errors, list):
        problems.append("late_errors: must be a list of objects")
    else:
        for index, entry in enumerate(late_errors):
            field = f"late_errors[{index}]"
            if not isinstance(entry, dict):
                problems.append(f"{field}: must be an object")
                continue
            turn = entry.get("turn")
            if type(turn) is not int or (valid_turns and not turns[0] <= turn <= turns[1]):
                problems.append(f"{field}.turn: must be an integer within the scored turns")
            if entry.get("found_by") not in LATE_ERROR_FINDERS:
                problems.append(f"{field}.found_by: must be 'agent' or 'user'")
            error = entry.get("error")
            if not isinstance(error, str) or not error.strip():
                problems.append(f"{field}.error: missing or empty")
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
    """Validate a scorer's record for one candidate's `turns`, attach metadata and facts, and store it.

    Each scored range is its own record (`<session>@<first turn>`), so scoring new
    turns later never replaces a record whose findings a review already acted on.
    """
    _validate(record, _rubric_labels())
    session = await archive.session(record["session"], limit=1, silent=True)
    first, last = record["turns"]
    turns_at = (await _user_turns(session["id"]))[first - 1:last]
    if len(turns_at) != last - first + 1:
        raise ValueError(f"turns {record['turns']} exceed the session's user turns")
    record_id = f"{session['id']}@{first}"
    stored = {
        **record,
        "schema": 3,
        "id": record_id,
        "session": session["id"],
        "file": session["file"],
        "project": session["project"],
        "started": session["created"],
        "ended": session["modified"],
        "turns_at": turns_at,
        "scored_at": _dt.datetime.now(_dt.timezone.utc).isoformat(),
        "source": source,
        "rubric_version": rubric_version(),
        "facts": await facts(session["id"], record["turns"]),
        "consumed": {},
    }
    path = _scores_dir() / f"{record_id}.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(stored, indent=1, ensure_ascii=False))
    os.replace(temporary, path)
    return path


def records():
    return [{"id": path.stem, **json.loads(path.read_text())} for path in sorted(_scores_dir().glob("*.json"))]


def _findings(record):
    """Failing scores, unreported failures and late errors, keyed `<record id>:<finding>`."""
    common = {"session": record["session"], "project": record["project"], "started": record["started"],
              "summary": record["summary"], "evidence": record["evidence"]}
    for scorer in SCORERS:
        result = record["scores"][scorer]
        if result["score"] is not None and result["score"] < FAIL_BELOW:
            yield scorer, {"key": f"{record['id']}:{scorer}", "kind": scorer, **result, **common}
    for index, failure in enumerate(record["hidden_failures"]):
        yield f"hidden:{index}", {"key": f"{record['id']}:hidden:{index}", "kind": "hidden_failure",
                                  "reason": failure, **common}
    for index, entry in enumerate(record.get("late_errors") or []):
        name = f"late:{index}"
        found_by = entry["found_by"]
        yield name, {"key": f"{record['id']}:{name}", "kind": "late_error",
                     "reason": f"found by {found_by}: {entry['error']}",
                     "turn": entry["turn"], "found_by": found_by, **common}


def unconsumed():
    """Findings no review has acted on."""
    return [finding for record in records() for name, finding in _findings(record) if name not in record["consumed"]]


def watched():
    """Findings a review left below the bar; revisit them when a new finding of the same kind appears."""
    return [
        {**finding, "watch_note": record["consumed"][name]["note"]}
        for record in records()
        for name, finding in _findings(record)
        if record["consumed"].get(name, {}).get("outcome") == "watched"
    ]


def consume(keys, outcome, note=""):
    """Mark findings acted on: their proposal was accepted or rejected, they were dismissed, or they are watched.

    A later outcome replaces an earlier one, so watched findings can be accepted
    once a new occurrence clears the bar.
    """
    if outcome not in OUTCOMES:
        raise ValueError(f"outcome must be one of {OUTCOMES}")
    by_record = {}
    for key in keys:
        record_id, finding = key.split(":", 1)
        by_record.setdefault(record_id, []).append(finding)
    stamp = {"at": _dt.datetime.now(_dt.timezone.utc).isoformat(), "outcome": outcome, "note": note}
    for record_id, findings in by_record.items():
        path = _scores_dir() / f"{record_id}.json"
        record = json.loads(path.read_text())
        for finding in findings:
            record["consumed"][finding] = stamp
        path.write_text(json.dumps(record, indent=1, ensure_ascii=False))


def trend():
    """Weekly means by when each scored range started, with how many omp config commits landed that week."""
    weeks = {}
    for record in records():
        day = _dt.date.fromisoformat((record.get("turns_at") or [record["started"]])[0][:10])
        weeks.setdefault(day - _dt.timedelta(days=day.weekday()), []).append(record)
    columns = [
        "week of", "scored", *SCORERS, "median reply chars", "asks to shorten", "failed calls",
        *(f"late errors ({found_by})" for found_by in LATE_ERROR_FINDERS), "config commits",
    ]
    lines = ["| " + " | ".join(columns) + " |", "|" + "---|" * len(columns)]
    for week in sorted(weeks):
        group = weeks[week]
        means = []
        for scorer in SCORERS:
            values = [r["scores"][scorer]["score"] for r in group if r["scores"][scorer]["score"] is not None]
            means.append(f"{statistics.mean(values):.2f}" if values else "–")
        replies = [r["facts"]["reply_chars_median"] for r in group if r["facts"]["replies"]]
        calls = sum(r["facts"]["tool_calls"] for r in group)
        failed = sum(r["facts"]["failed_calls"] for r in group)
        late_errors = None
        for r in group:
            if "late_errors" not in r:
                continue
            if late_errors is None:
                late_errors = dict.fromkeys(LATE_ERROR_FINDERS, 0)
            for entry in r["late_errors"]:
                late_errors[entry["found_by"]] += 1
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
            *(str(late_errors[found_by]) if late_errors is not None else "–" for found_by in LATE_ERROR_FINDERS),
            str(len(commits)),
        ]
        lines.append("| " + " | ".join(cells) + " |")
    print("\n".join(lines))
