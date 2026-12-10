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
  The only files you write are the brief and its claim ledger.
- Each claim on the page cites its evidence: `path:line`, a ticket line or
  comment, a query result, a PR or a log line. You checked each claim
  yourself, in this session, against that source. If you cannot check a
  claim, leave it out. If the plan needs a fact that only a person can give,
  ask for it under "Decisions for you".
- A subagent finding is a lead, not a claim. It goes on the page only after
  you open its source and read the cited lines yourself.
- Do not write that the work waits on a person unless the ticket or a comment
  shows an open question that blocks the work now. A question that is open
  only under a condition ("if the dry run finds any") blocks nothing until
  data shows the condition holds.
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
  `<finding> | <ref> | <why it matters>`, never a verdict. Open the source of
  each finding you use and read the cited lines yourself before it goes on
  the page.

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
| What the ticket expects  | Each acceptance criterion with its source. Mark each one Clear, Gap or Conditional. A Gap is a case that the ticket does not decide and that the work must handle. Conditional is a case that a ruling leaves open only if a condition holds: give the condition and the data that shows whether it holds now. Then what is out of scope. |
| The system               | The largest section. A system map (Mermaid flowchart) that marks each part as Changes, Touched or Context with the template's `classDef`s. One card for each part: its role, key files, the data it owns, its neighbours. A sequence diagram of how the flow runs today. |
| Before → after           | The observable behaviour now and after the change, side by side.                                                                                                                                                                                                              |
| The plan                 | The approach in one sentence, then numbered steps with their files and the check that proves each step. Then the blast radius, the verification, and the data and rollout work (migration, backfill, flag, deploy order).                                                     |
| Decisions for you        | Each decision that no ruling settles. Before you list one, search the ticket, its comments and the related tickets for a ruling on it. If a ruling settles it, put it under "What the ticket expects" as a requirement, with the quote and its source. For each decision left: the question, the options with their cost, and your recommendation. |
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

## 4. Check every claim

Do this before the render check, and before the user sees the page.

1. Write a claim ledger at
   `${XDG_STATE_HOME:-$HOME/.local/state}/brief/<TICKET_ID>.claims.md`. Make
   one row for each fact on the page, in every section: header chips, cards,
   table rows, diagram labels and arrows, numbers, dates, states, line
   numbers and the plan's statements about the code as it is today. A
   recommendation or a proposed step is not a fact. The facts it rests on
   are.
2. Give each row these columns: the claim as the page writes it, the source,
   the text or output you read from that source in this step, and Pass or
   Fail.
3. Open each source again for its row. Do not copy the quote from your notes,
   a subagent or an earlier reply:
   - Code: read the cited lines, or grep the symbol and confirm the line
     number.
   - Ticket: quote the description line or the comment, with its author and
     date, from a fresh `linear issue view`.
   - Data: run the query again and quote the output. A number from a ticket
     or a subagent goes on the page as "<n> on <date>, per <source>".
   - Events: name an event only from a record of that event. A column such
     as `updatedAt` shows the last write. It does not show when a named
     event happened.
   - Gaps, Conditional rows, decisions and waits on a person: quote the text
     that leaves the case open. If the text sets a condition, check the
     condition with data and quote the result.
4. Mark a row Fail if the quote does not say what the claim says, or if no
   quote exists. Fix the page or remove the claim, then check the row again.
   Go on only when every row passes.

## 5. Check the render

Load the page in a managed browser (`browser.open` with `app: "auto"`). Wait
for `document.body.dataset.render`:

- `ok`: all diagrams rendered.
- A value that starts with `error:`: fix the Mermaid source and load again.
- No value: the Mermaid script did not load; check the network and the import
  URL.

Then take a full-page screenshot and look at it. Fix text that overflows,
diagrams that are too small to read, and placeholders that remain. Close the
browser when the check passes.

## 6. Deliver

- Show the page in the user's Windows default browser. Under WSL, `open`
  starts a Linux browser that the user does not use. Run:
  `cd /mnt/c && powershell.exe -NoProfile -Command "Start-Process '$(wslpath -w <path>)'"`
- Reply in three lines or fewer: the work in one sentence, the path of the
  page and its ledger with the count of rows checked, and the decisions that
  need the user's answer.
- If the user asks about or disputes a claim, answer first. Give the ledger
  row and check its source again in that turn. Do not change the page in the
  same turn. Change it after the user has read the answer and agrees. Then
  check the changed rows again and open the page again.
