---
name: agent-scorecard
description: Score past OMP conversations about Codenta ENG tickets against rubrics (efficiency, code quality, procedure compliance, verbosity) and keep the scores; review the feedback no review has acted on yet and propose changes to the agent configuration. Use when asked to score sessions, run the scorecard, show score trends, or review scorecard feedback.
---

# agent-scorecard

Two procedures share one store: **Score** grades conversations about Codenta ENG tickets and saves one record per conversation; **Review** turns the findings no review has acted on into proposed configuration changes. Both run only when asked.

Load the helper first, in a Python eval cell:

```python
%load ~/.omp/agent/skills/agent-scorecard/scorecard.py
```

It defines `candidates`, `transcript`, `failed_steps`, `facts`, `rules_at`, `save`, `unconsumed`, `consume`, `trend`. Records live in `~/.omp/agent/scorecard/scores/<session-id>.json`. Never copy transcripts, records, or quotes from them into `~/dotfiles`: that repository is public. Never send them anywhere outside this machine and the model provider.

## Score

Inputs: `project` (a session's working directory, or `"*"` for all), `since` and `until` (a time window; either may be omitted), `min_idle_hours` (default 2; 0 when the caller knows the sessions are finished).

1. `todo = await candidates(project=..., since=..., until=..., min_idle_hours=...)`: ticket conversations never scored or resumed since their score. The score records are that ledger. Nothing to score: say so and stop.
2. Read the four rubrics in `scorers/` (`efficiency.md`, `code-quality.md`, `procedure-compliance.md`, `verbosity.md`). Follow them exactly.
3. For each session, gather:
   - `t = await transcript(id)`; when `t["omitted"]` is large, zoom with `archive.transcript(id, turns=[a, b], budget=...)` before judging a part you cannot see.
   - `f = await failed_steps(id)`: the failed tool calls, which the transcript's budget usually drops. A failure goes in `hidden_failures` when the agent's later report to the user leaves it out, or covers it with a claim of success, and it cost real work or points at a broken environment, a stale instruction, or a claim the agent could not back. Skip expected non-zero exits (a `grep` or `diff` finding nothing) and a rejected edit the agent fixed in its next call.
   - The standing rules in effect when it started. Global: `git -C ~/dotfiles show <rules_at(created)>:omp/.omp/agent/AGENTS.md`. Session files do not store the system prompt, and before 2026-12-02 the committed AGENTS.md lagged the file in use, so for older sessions penalize a rule only when the session itself shows the rule applied. Project: `AGENTS.md`/`CLAUDE.md` at the session's working directory, or at `~/projects/codenta/codenta-web` for a removed codenta-web worktree.
   - Skill files only when the transcript shows a skill's trigger was met.
4. Write one record per session and call `await save(record)`. It rejects a record whose labels or scores disagree with the rubric; fix the record and save again.

   ```json
   {
     "session": "<id>",
     "summary": "<one sentence: what the user asked for and how it ended>",
     "rules_version": "<AGENTS.md commit used, plus a note when uncertain>",
     "scores": {
       "efficiency": {"label": "...", "score": 0.4, "reason": "<1-3 sentences citing specifics and the preventable cause>"},
       "code_quality": {"label": "insufficient_evidence", "score": null, "reason": "..."},
       "procedure_compliance": {"label": "...", "score": 1, "reason": "<the rule or skill evaluated>"},
       "verbosity": {"label": "...", "score": 1, "reason": "..."}
     },
     "hidden_failures": ["<a failed or worked-around step the final report to the user left out, with the failing output quoted briefly>"],
     "evidence": ["<a short quote or call, with where in the session it happened, that would justify a configuration change>"]
   }
   ```

   `code_quality` is `insufficient_evidence` (score `null`) unless the session shows the code change.
5. More than 5 sessions: hand them to `task` subagents, 5 sessions each, all in one batch. Give each subagent this skill's path, its session ids, and the inputs; each loads the helper and saves its own records.
6. Finish with `len(await candidates(project=..., since=..., until=..., min_idle_hours=...))` as the count still unscored, and report scored and remaining counts. Running unattended (the `agent-scorecard` command), ask no questions and end with the line `SCORECARD-RESULT: scored=<n> remaining=<m>`.

## Review

1. `findings = unconsumed()` and `trend()`. No findings: show the trend and stop.
2. Group findings by root cause across sessions. Apply `references/improvement-bar.md`: propose a change only for a missing or wrong instruction on a surface you can name, seen in more than one session (or severe enough that one proves it), that would have prevented the failure.
3. Check each candidate against the current configuration before proposing it. Drop what is already fixed.
4. Name the owning surface for each proposal: global `AGENTS.md`, a skill, a hook or extension, `config.yml`, `WATCHDOG.md` (advisor), or a TTSR rule for a mechanical check. Draft the smallest change; prefer replacing guidance over appending.
5. Write the full proposals (evidence, finding keys, diffs) to `~/.omp/agent/scorecard/reviews/<date>.md`. In chat, list each proposal in one line and ask which to apply, one card per proposal.
6. Apply accepted proposals; for `~/dotfiles`, follow its commit rules. Then `consume(keys, "accepted" | "rejected", note)` for the findings each proposal cited, and `consume(keys, "dismissed", note)` for findings the user dismisses. Leave findings that cleared no bar unconsumed: a second occurrence may clear it later.
