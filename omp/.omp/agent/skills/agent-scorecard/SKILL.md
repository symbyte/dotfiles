---
name: agent-scorecard
description: Improve the agent configuration from past OMP conversations about Codenta ENG tickets. Scores them on rubrics (efficiency, code quality, procedure compliance, verbosity), keeps the scores as a review ledger, and turns findings no review has acted on into proposed config changes. Use when asked to run the scorecard, score sessions, review scorecard feedback, show score trends, or improve the agent setup from past conversations.
---

# agent-scorecard

Three procedures share one store: **Score** grades conversations about Codenta ENG tickets and saves one record per conversation; **Review** turns the findings no review has acted on into proposed configuration changes; **Loop** runs both end to end. Invoked without a named procedure, run **Loop**. Nothing runs on a schedule: only when asked.

Load the helper first, in a Python eval cell:

```python
%load ~/.omp/agent/skills/agent-scorecard/scorecard.py
```

It defines `candidates`, `transcript`, `failed_steps`, `facts`, `rules_at`, `save`, `unconsumed`, `watched`, `consume`, `trend`. Records live in `~/.omp/agent/scorecard/scores/<session-id>@<first turn>.json`, one per scored range of user turns; together they are the review ledger, and no turn is scored twice, including history a continued or forked session copied from its parent. Never copy transcripts, records, or quotes from them into `~/dotfiles`: that repository is public. Never send them anywhere outside this machine and the model provider.

## Loop

1. Check plan usage with `omp usage`. Scoring spends it. When the Claude 5-hour window is at 60% or more, or the 7-day window at 85% or more, report the figures and ask before going on.
2. Score with `agent-scorecard score` in a background `bash` job; it takes several minutes and runs the Score procedure in a fresh headless session. It refuses to start over those usage limits; pass `--max-five-hour`/`--max-week` only with the user's say-so.
3. Run **Review**.
4. Report within the reply budget: conversations scored, the proposals applied and rejected, findings still unconsumed, and the `trend()` rows for weeks that changed.

## Score

Inputs: `project` (a session's working directory, or `"*"` for all), `since` and `until` (a time window; either may be omitted), `min_idle_hours` (default 2; 0 when the caller knows the sessions are finished).

1. `todo = await candidates(project=..., since=..., until=..., min_idle_hours=...)`: ticket conversations with user turns no record covers. Each carries `turns`, the `[first, last]` range to score. Nothing to score: say so and stop.
2. Read the four rubrics in `scorers/` (`efficiency.md`, `code-quality.md`, `procedure-compliance.md`, `verbosity.md`). Follow them exactly.
3. For each candidate, gather for its `turns` range only; earlier turns were reviewed already and serve as context:
   - `t = await transcript(id, turns)`; when `t["omitted"]` is large, zoom with `archive.transcript(id, turns=[a, b], budget=...)` before judging a part you cannot see. Read an earlier turn only to understand the range.
   - `f = await failed_steps(id, turns)`: the failed tool calls, which the transcript's budget usually drops. A failure goes in `hidden_failures` when the agent's later report to the user leaves it out, or covers it with a claim of success, and it cost real work or points at a broken environment, a stale instruction, or a claim the agent could not back. Skip expected non-zero exits (a `grep` or `diff` finding nothing) and a rejected edit the agent fixed in its next call.
   - Late errors: an error in output the agent already delivered (a reply, a page it opened, a posted comment, a PR description, a commit message) that comes to light in a later turn of the range. Record each one in `late_errors` with the turn it came to light, `found_by` `"agent"` when the agent reported its own earlier output wrong, or `"user"` when the user pointed it out first, and one line on what was wrong and where it was delivered. Count each wrong claim once, even when it was delivered in several places. Skip an error the agent found and fixed before the reply that delivered the work, a change of mind by the user, and a disagreement about a design choice.
   - The standing rules in effect when it started. Global: use the commit from `rules_at(created)` for both files. Read `git --no-pager -C ~/dotfiles show <commit>:omp/.omp/agent/AGENTS.md` and `git --no-pager -C ~/dotfiles show <commit>:omp/.omp/agent/RULES.md`. If that commit predates `RULES.md`, use only `AGENTS.md`. Session files do not store the system prompt, and before 2026-12-02 the committed AGENTS.md lagged the file in use, so for older sessions penalize a rule only when the session itself shows the rule applied. Project: `AGENTS.md`/`CLAUDE.md` at the session's working directory, or at `~/projects/codenta/codenta-web` for a removed codenta-web worktree.
   - Skill files only when the transcript shows a skill's trigger was met.
4. Write one record per candidate, with its `turns` copied unchanged, and call `await save(record)`. It rejects a record whose labels or scores disagree with the rubric; fix the record and save again.

   ```json
   {
     "session": "<id>",
     "turns": [1, 12],
     "summary": "<one sentence: what the user asked for in these turns and how it ended>",
     "rules_version": "<dotfiles commit used for AGENTS.md and RULES.md, plus a note when uncertain>",
     "scores": {
       "efficiency": {"label": "...", "score": 0.4, "reason": "<1-3 sentences citing specifics and the preventable cause>"},
       "code_quality": {"label": "insufficient_evidence", "score": null, "reason": "..."},
       "procedure_compliance": {"label": "...", "score": 1, "reason": "<the rule or skill evaluated>"},
       "verbosity": {"label": "...", "score": 1, "reason": "..."}
     },
     "hidden_failures": ["<a failed or worked-around step the final report to the user left out, with the failing output quoted briefly>"],
     "late_errors": [{"turn": 11, "found_by": "agent", "error": "<what was wrong, and where the agent had delivered it>"}],
     "evidence": ["<a short quote or call, with where in the session it happened, that would justify a configuration change>"]
   }
   ```

   `code_quality` is `insufficient_evidence` (score `null`) unless the session shows the code change.
5. More than 5 sessions: hand them to `task` subagents, 5 sessions each, all in one batch. Give each subagent this skill's path, its session ids, and the inputs; each loads the helper and saves its own records. Score with Opus: in a 2026-12-02 comparison, Haiku labeled every conversation `terse`, including one where the user complained of too many words.
6. Finish with `len(await candidates(project=..., since=..., until=..., min_idle_hours=...))` as the count still unscored, and report scored and remaining counts. Running unattended (the `agent-scorecard` command), ask no questions and end with the line `SCORECARD-RESULT: scored=<n> remaining=<m>`, counting candidates.

## Review

1. `findings = unconsumed()`, `watching = watched()`, and `trend()`. No new findings: show the trend and stop; watched findings alone are not a reason to review.
2. Group findings by root cause across sessions, in a Python cell that builds a key list per group, so every finding lands in exactly one group: a specific cause wins over a general one. Apply `references/improvement-bar.md`: propose a change only for a missing or wrong instruction on a surface you can name, seen in more than one session (or severe enough that one proves it), that would have prevented the failure. A rule that exists and keeps being ignored calls for a check (hook, TTSR rule), not more wording.
3. Check each candidate against the current configuration before proposing it. Findings it already fixes go in a **dismissed** group; findings the user has deferred before go in a **deferred** group. When a new finding shares a root cause with watched ones, weigh them together: the new occurrence may clear the bar.
4. Name the owning surface for each proposal: global `AGENTS.md` (top-level session rules), global `RULES.md` (rules for all agents), a skill, a hook or extension, `config.yml`, `WATCHDOG.md` (advisor), a TTSR rule for a mechanical check, or the environment (a tool to upgrade). Draft the smallest change; prefer replacing guidance over appending. Repository files the user shares with a team (codenta-web) are out of scope unless the user asks.
5. Write the review to `~/.omp/agent/scorecard/reviews/<date>.md`: per proposal the surface, the draft, the finding count, and cited finding keys with their reasons (watched ones included); then the dismissed, deferred, and watched groups.
6. Ask with one `ask` booldeck, one card per proposal (`yes="Apply" no="Reject"`), each card naming the change and its evidence count.
7. Apply accepted proposals and verify each one runs (a hook in a headless `omp -p` run, a command's output). In `~/dotfiles`, one commit per proposal whose body cites `scorecard review <date>`; push only when asked.
8. Record outcomes: `consume(keys, "accepted", note)` naming the commit or action, `consume(keys, "rejected", note)` for rejected proposals and the deferred group, `consume(keys, "dismissed", note)` for the dismissed group, and `consume(keys, "watched", note)` for findings that cleared no bar, saying why. Watched findings stay out of later reviews until a new finding joins their root cause; a later outcome replaces "watched".
