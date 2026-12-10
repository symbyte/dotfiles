---
name: kickoff
description: Start work on one Linear ticket by choosing its route. Read the ticket without writes, then continue as one-shot when the ticket is simple and clear in scope, else run brief and wait for the user. Triggers on /skill:kickoff ENG-NNNN, and on the Zellij session that `dev --kickoff` (and so `next`) opens for a ticket.
---

# Kickoff

`/skill:kickoff ENG-NNNN [one-shot flags]`

Kickoff chooses how a ticket starts. `one-shot` takes a ticket to a reviewed
pull request without a plan approval, so it fits only a ticket that is simple
and clear in scope. Every other ticket goes to `brief`. The user reads the
brief and then starts the work with the skill they choose.

## Rules

- Read-only until the route is chosen. Do not edit code, change branches, or
  write to Linear or GitHub. `one-shot` makes its own writes after the route.
- Keep the check small. Read the ticket and enough code to judge the premise
  and the size. Do not plan, and do not spawn subagents.
- If a check is in doubt, the ticket fails it. A wrong one-shot run costs a
  pull request that nobody wanted. A wrong brief costs one read.
- Each failed check cites its evidence: a quote from the ticket or a comment,
  a `path:line`, a pull request, or a command and its output.
- An open question that applies only under a condition ("if the dry run finds
  any") does not fail Ready or No ruling by itself. Check the condition with
  data and quote the result in the check's line. The check fails only if the
  data shows that the condition holds now, or if you cannot check it.
- Do not report that the work waits on a person unless the ticket or a
  comment shows an open question that blocks the work now.

## 1. Read the ticket

- Take the ticket id from the first argument. If there is none, ask for it.
  Keep the other arguments (`--merge`, `--no-writes`) for `one-shot`.
- Run `linear issue view ENG-1234 --no-pager`. Read the description, every
  comment and reply, the attachments and the relations.
- For each pull request under the attachments, run
  `gh pr view <N> --json state,mergedAt,title`. Then run
  `gh pr list --state merged --search "ENG-1234"`.
- Read the code that the ticket names, in this worktree.

## 2. Check the fit

The checks come from the stops and the vetting in `skill://one-shot`. A ticket
that fails one of them would stop the run, or would need a decision that
one-shot does not wait for.

| Check         | The ticket passes when                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ready         | Its status and owner pass one-shot step 1. Its project, if any, is In Progress. No open ticket blocks it. The description has no placeholder ("TBD", "to be decided"). No comment holds an open question that changes the work now; for a question open only under a condition, see the rule above. |
| Not done      | No merged pull request for the ticket ships the change, and the code does not already do what the ticket asks.                                                                                                                             |
| Clear outcome | Each expected result is stated so that a test or a named check can prove it. A bug states the wrong behaviour and the expected behaviour, and has a way to reproduce it or recorded evidence (a log line, a row, a capture).              |
| No ruling     | No product, clinical or design decision is open now; for a decision open only under a condition, see the rule above. A "CPO agent draft" comment is not a ruling. Each customer-visible change is fully specified in the ticket: the copy, the condition it shows under, and where it goes. |
| Premise holds | What the ticket says about the code or the data agrees with what you read.                                                                                                                                                                |
| One change    | The work is one coherent change in one pull request, about 500 changed lines or fewer with its tests. It needs no sequence of pull requests or deploys, no backfill in prod, no extraction from a large file first, and no turn-on ticket. |
| Not research  | The ticket is a bug, a feature or a chore. It is not a spike, an RFC or an investigation.                                                                                                                                                  |

## 3. Report the route

Print the route in chat before the next step, one line for each check:

```
Kickoff ENG-1234: one-shot | brief
- Ready: pass | fail: <evidence>
- ...
```

## 4. Start the route

- **Every check passes:** read `skill://one-shot` and follow it for the
  ticket from its step 1, with the arguments kept in step 1 above. The reads
  in this skill do not replace the vetting in one-shot.
- **A check fails:** read `skill://brief` and follow it for the ticket. Stop
  when the brief is delivered. Do not start `one-shot` or `linear-hands-on`
  after it; the user chooses the next skill.
