---
name: brief
description: Brief the user on a Linear ticket before any work starts. Research the ticket, the system it changes and the systems around it, then write one visual HTML explainer (what the ticket expects, the systems, the work, the proposed plan) and open it. Read-only; never edits code. Triggers on /skill:brief ENG-NNNN, "brief me on ENG-NNNN", and the first launch of a dev layout session for a ticket worktree.
---

# Brief

The brief puts the user fully in the loop before any change. The user must
understand the system that the work changes, and the systems around it, well
enough to judge the plan. Put most of the research and most of the page into
that understanding. The ticket summary, the work and the plan come after it in
importance, but each must be on the page.

## Rules

- Read-only. Do not edit code, change branches, or write to Linear or GitHub.
  The only file you write is the brief.
- Each claim about the system cites its evidence: `path:line`, a ticket
  comment, a query result, a PR or a log line. If you cannot check a claim,
  leave it out. If the plan needs a fact that only a person can give, ask
  for it under "Decisions for you".
- The plan is your proposal. Label it as yours. An approach that the ticket or
  a comment proposes is context to check, not the plan. A "CPO agent draft"
  comment is not a ruling.
- The page is a reply to the user, so the "Writing to me" rules in the global
  AGENTS.md apply to its text.
- Stop when the brief is delivered. Implementation starts only when the user
  says so, with the skill the user names.

## 1. Get the ticket

- Take the ticket id from the arguments (`ENG-1234`, a Linear URL, or pasted
  text). With no argument, `linear issue view` resolves the issue from the
  current branch. If that fails too, ask for the id.
- Run `linear issue view ENG-1234 --no-pager` to get the description and the
  comments. Read every comment, attachment and linked issue.
- Follow these sections of `skill://linear-hands-on`, with the `linear` CLI
  in place of the Linear MCP tools it names:
  - "Getting ticket context"
  - "QA kickbacks / previously worked tickets"
  - "Check for related work"
  - "Classify the ticket"

## 2. Map the systems

- Find the system that the change lands in. Start from the documentation
  index in the repository's `AGENTS.md`, then read the `AGENTS.md` of each
  package or app that the work touches.
- Trace the system end to end, not only the lines that change:
  - Entry points: routes, tRPC procedures, worker handlers, schedules, scripts.
  - The code that changes, and its callers.
  - The data it reads and writes: Prisma models, queues, S3, PMS reads and writes.
  - Downstream consumers: UI, reports, billing, other workers.
- Find the related systems: systems that the change does not touch but that
  share its data, run beside it, or depend on its behaviour. Say why each
  matters.
- If the ticket is about data state or a production failure, read the
  evidence with `skill://query-database` or `skill://inspect-infra`.
- If there are two or more systems, spawn one `scout` for each system in one
  batch. Each scout returns raw findings as
  `<finding> | <ref> | <why it matters>`, never a verdict. Check each
  load-bearing finding yourself before it goes on the page.

## 3. Write the page

Copy `skill://brief/references/template.html` to
`${XDG_STATE_HOME:-$HOME/.local/state}/brief/<TICKET_ID>.html` and fill it.
Replace every `{{...}}` placeholder and every sample row, diagram and card with
real content. Remove a card or row that has no real content; do not keep a
placeholder.

The template sections, in order:

| Section                  | Content                                                                                                                                                                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header                   | Ticket id and link, title, type (Bug, Feature, Spike), status, priority, assignee, and one sentence on what works for the user when the ticket ships.                                                                                                                       |
| At a glance              | Four cards: the work, what the ticket expects, the systems, the main risk.                                                                                                                                                                                                    |
| What the ticket expects  | Each acceptance criterion with its source. Mark each one Clear or Gap. A Gap is a case that the ticket does not decide. Then what is out of scope.                                                                                                                            |
| The system               | The largest section. A system map (Mermaid flowchart) that marks each part as Changes, Touched or Context with the template's `classDef`s. One card for each part: its role, key files, the data it owns, its neighbours. A sequence diagram of how the flow runs today. |
| Before → after           | The observable behaviour now and after the change, side by side.                                                                                                                                                                                                              |
| The plan                 | The approach in one sentence, then numbered steps with their files and the check that proves each step. Then the blast radius, the verification, and the data and rollout work (migration, backfill, flag, deploy order).                                                     |
| Decisions for you        | Each decision the user must make: the question, the options with their cost, and your recommendation.                                                                                                                                                                         |
| Related work             | Tickets and PRs from the related-work search, with how each one bears on this work. Write "No related work found" if the search found nothing.                                                                                                                              |
| Sources                  | Each load-bearing claim and its reference.                                                                                                                                                                                                                                  |

Make the page visual:

- Lead each section with a diagram, a table or cards. Keep prose to two
  sentences for each block.
- Use the names that the code uses: file paths, symbols, models, routes.
- Use the Changes, Touched and Context marks in the same way on every diagram
  and card, so the user can find the change point at a glance.
- Add a diagram when it explains something the cards cannot: a state machine
  (`stateDiagram-v2`), a data model (`erDiagram`), or the changed flow next to
  the current one.
- Keep each Mermaid diagram to about 15 nodes. If a system is larger, draw an
  overview, then one diagram for the area that changes.

## 4. Check the page

Load the page in a managed browser (`browser.open` with `app: "auto"`). Wait
for `document.body.dataset.render`:

- `ok`: all diagrams rendered.
- A value that starts with `error:`: fix the Mermaid source and load again.
- No value: the Mermaid script did not load; check the network and the import
  URL.

Then take a full-page screenshot and look at it. Fix text that overflows,
diagrams that are too small to read, and placeholders that remain. Close the
browser when the check passes.

## 5. Deliver

- Show the page in the user's Windows default browser. Under WSL, `open`
  starts a Linux browser that the user does not use. Run:
  `cd /mnt/c && powershell.exe -NoProfile -Command "Start-Process '$(wslpath -w <path>)'"`
- Reply in three lines or fewer: the work in one sentence, the path of the
  page, and the decisions that need the user's answer.
- If the user corrects or asks about the brief, update the same file, check
  it again, and open it again.
