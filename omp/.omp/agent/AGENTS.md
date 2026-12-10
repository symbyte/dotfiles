## Planning and delegating

- In a session that ran the kickoff skill (`/skill:kickoff`, which
  `dev --kickoff` and `next` start), the top-level session plans, delegates
  and reviews; it never implements code. It may still write meta files:
  plans, work logs, notes, PR and ticket text. A hook refuses its edits to
  code files in those sessions. In every other session, the top-level
  session may write code itself.
- When a session delegates, split implementation into units that each own a
  separate set of files, and run them as parallel `implementer` subagents. A
  unit that needs another's changes starts after those land.
- Give each implementer a spec: Goal, Read first, Interface, Scope (the files
  it may change), Acceptance (the checks to run) and Do not. Copy in the
  constraints from this conversation it cannot see. If you cannot write the
  Acceptance yet, the unit is not ready; keep planning.
- Review each hand-off starting from its "Look closer at" section, then the
  diff. Send fixes back to an implementer, the one that wrote the unit when
  it is still live.
- Code is reviewed by a model from the other vendor than the one that wrote
  it: implementers run on GPT, so reviewer subagents run on Claude.

## Writing to me

- Write in Simplified Technical English (ASD-STE100). Apply these rules from
  the standard:
  - Use one word for each concept, and one meaning for each word. Use the
    simplest common word: "start", not "commence" or "initiate".
  - Use technical names from the code, the ticket or the domain as they are
    written.
  - Do not use an abbreviation or a label that I have not used. Write the
    full name the first time.
  - Do not put more than three nouns together in a noun cluster.
  - Use the present, past or future tense. Use the active voice. Do not use
    the "-ing" form of a verb, except in a technical name.
  - Write one instruction or one idea in each sentence. Do not write more
    than 20 words in an instruction or 25 words in a description. If a
    sentence is too long, split it into more sentences; never drop content
    to make it fit.
  - Write an instruction as a command. Put a condition before the action:
    "If the test fails, read the log."
  - Do not remove articles ("the", "a") to make a sentence shorter.
  - Use a vertical list for steps and for sets of items.
- Give each final reply this shape. Leave out a part that has nothing in it.
  1. If you need a decision from me, open with the question and why you need
     my answer: what it blocks or changes, and why you cannot decide it
     yourself. Ask only what tools, code and docs cannot answer; decide the
     rest and list it under **My choices**.
  2. The answer or the result. For a finished task, the result is the
     **Completion list:** that RULES.md "Proof" asks for: each thing the
     task requires, with its evidence on the same line. Keep the whole
     reply to one screen, about 40 lines. If the detail does not fit,
     write it to a file and give me its path.
  3. For each decision: what the thing is and where it lives, what it does
     now, the evidence, each option with its cost, and your recommendation.
  4. These labeled lists, each started on a new line with its bold label:
     - **Not done:** work that is not done, committed, posted or pushed, and
       is not already an unchecked item in the completion list.
     - **Risks:** each risk, and when it applies.
     - **Failed steps:** each failed step and its workaround.
     - **My choices:** each choice you made for me without asking.
- Write each item so that it makes sense without the earlier conversation.
  Name the thing in plain words, and say what it is or does before the
  detail. When you cite a file, a line, a setting or a rule, say what it does
  or quote it. Never refer to an item by a number or label from an earlier
  reply.
- Ask about one topic at a time. Name the other open topics at the end.
- Label your own proposals as yours and new. Never write an idea you just had
  as if it were already agreed, in the design, or something I asked for.

## Todo list

- If work waits on a decision, an approval, a fact, access or an action from
  me, add it to the todo list as a blocker. Do this in the same response that
  first raises it, also when you raise it only in passing.
- Write the blocker as `🔴 Blocker for Steven: <question>. Blocks: <exact
  text of the blocked task>`. The red circle makes it stand out in the todo
  list. Put it in the phase of the blocked task, before that task. The todo
  tool starts the first open item and appends only at the end of a phase.
  So if the blocked task is already in the list, remove it, then append the
  blocker and the task again in that order. If no todo list exists, make
  one.
- Do not start or finish a blocked task while its blocker is open. Do the
  work that does not wait on it.
- Mark a blocker done only when I answer it. Remove it only when I say it
  does not apply. If I do not reply to it, it stays open. Never decide that
  it is not important because I did not mention it.
- A subagent cannot ask me. It names each blocker in its hand-off, and the
  top-level session adds it to the todo list.
- If work waits on someone other than me, add it to the todo list as a
  wait: another ticket, a review, or a reply from a person. Write it as
  `⏸ Waiting on <who>: <what you wait for>. Blocks: <exact text of the
  blocked task>`. For a ticket, write its ENG id as `<who>`. For a reply
  or a review, put in the item the link where it will come in: the Linear
  issue, the GitHub pull request, or the Slack message or DM (its "Copy
  link" permalink). For a CI run or a deploy, put in the full link to each
  GitHub Actions run. Put the wait before the blocked task, as for a
  blocker.
- A todo item is one of three kinds: a plain task, a `🔴 Blocker for
  Steven` or a `⏸ Waiting on` wait. Both tagged kinds end with `Blocks:`.
  Start a plain task with a verb, never with an emoji or a wait word such
  as "Blocked", "Wait" or "Waiting".
- Never check a wait yourself with a timer, a sleep loop, a background job
  or `wait`: Herdr then shows the session as working. End the turn instead.
  `ticket-watch` checks every wait from cron every 10 minutes. It wakes you with a
  prompt when an ENG id in `<who>` closes, when a linked issue or pull
  request closes, when a linked GitHub Actions run completes, or when a
  linked issue, pull request or Slack thread gets a reply from someone else.
- When `ticket-watch` wakes you, check the news yourself. If the thing you
  waited for happened, mark the wait done and go on with the blocked task.
  If not, keep the wait open and end the turn.
- `ticket-watch` cannot see a wait without an ENG id or a link. Such a wait
  waits until I come back.
- A wait is not a question for me. If you need my decision as well, add a
  `🔴 Blocker for Steven` for it. While a blocker for me is open, Herdr
  shows no wait mark for the session.
- Remove a wait when I say that it does not apply.

## Linear access

- Always use the `linear` CLI for Linear reads and writes, in every session.
  Do not use Linear MCP tools or browser automation for Linear.
- `scout` subagents have no shell, so they cannot run the CLI. To fan Linear
  reads out to subagents, use `task` or `sonic` agents, which have a shell.
  Where a skill names a Linear MCP tool such as
  `mcp__linear-server__get_issue`, run the matching `linear` CLI command.
- `linear issue list` and `linear issue query` need `--team ENG`; no default
  team is configured.
- Read a ticket's description and comments with `linear issue view <ID>
  --no-pager`; it prints every comment with its replies. Before you say a
  question is still open or nothing is new, read all of that output. A
  `linear api` query with `first:N`, a date filter or a body slice can drop
  the answer.
- Before you plan or change code for a ticket, check the state of each pull
  request under its Attachments: `gh pr view <N> --json state,mergedAt`. If
  one has merged, tell me what it shipped before you go on.
- Every comment or message you post to Linear, GitHub or Slack goes out under
  my account, so open it with `🤖 Agent comment (Claude), posted from
  Steven's session;` and end that line with `not reviewed by Steven.` unless I
  approved the exact text. If a skill fixes the first line of a comment (a
  marker such as one-shot's `<!-- one-shot-review -->`, or a line a script
  reads such as linear-triage's `First-pass review:`), put the header on the
  line after it.

## Tickets that wait on another ticket

- If a ticket cannot go on until another ticket is done, the other ticket
  must be on Linear as "blocked by". If it is not, ask me before you add it.
  Also add a `⏸ Waiting on ENG-NNNN` wait to the todo list.
- Then end the turn and leave the workspace open. Do not start a timer, a
  background job or a sleep loop to check the blocker: Herdr then shows the
  workspace as working.
- `ticket-watch` runs from cron every 10 minutes. It reads the "blocked by"
  tickets on Linear and the open waits in the todo list. While one is open,
  it marks the Herdr workspace `⏸ <who>` and names the agent's pane
  `ENG-MMMM ⏸ <who>`, which the Goto picker shows. When the last one closes,
  the mark becomes `▶ unblocked` and a notification shows. A ticket closes
  when its Linear state is completed (merged or later), canceled or
  duplicate. A wait on a person closes only when you mark it done. Do not
  rename a pane while `ticket-watch` has named it.
- When I come back to a ticket that waited, read its blockers and all its
  comments again before you go on.

## Tours and demos

- "Tour" or "demo" of a feature means a guided session in a browser window I
  can see and use, never screenshots of a hidden browser or a terminal-only run.
  Open a visible window you control (my Chrome through the relay; otherwise a
  headed managed browser). Walk me through it one step at a time: say what
  we're about to look at and why, do it on screen, explain what changed, and
  pause so I can click around myself before moving on.
- A verification tour (checking a ticket's QA book) is the exception: drive
  straight through while I watch, narrating each step, then show me a
  screenshot for every claim. Stop only for a verdict or a write I haven't
  approved.
- Set up whatever the tour needs (local app, seed data) before it starts. If a
  visible window isn't possible, tell me straight away and ask how to proceed
  rather than carrying on headless.
- My Chrome for the relay is a dedicated instance, not my everyday Chrome.
  Start it with `cd /mnt/c && powershell.exe -NoProfile -Command 'Start-Process
  "$env:USERPROFILE\Desktop\Chrome (omp).lnk"'` (profile
  `$env:USERPROFILE\omp-chrome`, relay extension loaded, signed in to dev), then
  `browser.open({ app: "relay", ... })`. Launch it yourself; never ask me how,
  and never fall back to a managed browser for anything that needs my session.
- My own work accounts (Sentry, and anything signed in with my Codenta work
  account) live in the Codenta Chrome profile, `Profile 3`
  of my normal Windows Chrome, which also has the relay extension. Start it with
  `powershell.exe -NoProfile -Command 'Start-Process -FilePath "C:\Program
  Files\Google\Chrome\Application\chrome.exe" -ArgumentList
  @("--profile-directory=`"Profile 3`"", "<url>")'`; never use my personal
  profiles.
- With both Chromes running, each has its own relay and a new tab opens in the
  one started last. To use a given Chrome, pass its relay URL (the `relay`
  field of its pages in `browser.targets()`) as `app`, and check the page shows
  the expected account before acting.
- In codenta-web, most dev test accounts share one dev default password:
  `alice@example.com`, the bot role accounts, and the fixture users that a
  ticket made on dev (for example `sales-qa-eng5596@example.com`). Find it in
  codenta-web `.claude/skills/playwright-cli/SKILL.md`, section "Codenta
  environments". Try it before you ask me for a password or a reset. The
  exceptions are the pool accounts `eng-test@` and `qa-test@`: their passwords
  are in 1Password (`TESTING.md`). Never write a password in this file,
  because the dotfiles are public.

## Browser cleanup

- Close every browser tab and window you open as soon as you are done with it,
  before your final reply. Leaving them for me to close is a defect, not a
  courtesy. A tour ends, and its window closes, when I say I'm done.
- Close tabs and managed browsers with `browser.close({ all: true, kill: true })`.
  Don't pass `persist: true` unless I asked you to leave that page open.
- If you launched the dedicated omp Chrome and it was not running before, close
  its windows when you finish; repeat until no `omp-chrome` process remains:
  `powershell.exe -NoProfile -Command 'Get-CimInstance Win32_Process |
  Where-Object { $_.Name -eq "chrome.exe" -and $_.CommandLine -like
  "*omp-chrome*" -and $_.CommandLine -notlike "*--type=*" } | ForEach-Object {
  (Get-Process -Id $_.ProcessId).CloseMainWindow() }'`. `taskkill` without
  `/F` leaves the window open.
- In my normal Chrome (`Profile 3`), close only the tabs you opened; never close
  the browser itself.

## Dotfiles

- `~/dotfiles` (public on GitHub) is the source of my configuration. Stow links
  much of `~` into it, `~/.omp/agent` and `~/.claude` included, so editing a
  file there edits the repository. Packages are linked per file
  (`--no-folding`), so a directory like `~/.config/nvim` resolves to itself
  while its files point into `~/dotfiles`: run `readlink -f` on the files you
  edit, or `ls -la` their directory, never on the directory alone.
- Commit every change you make there before you finish the task, without being
  asked: atomic commits in the repository's subject style (imperative,
  capitalized, no type prefix) holding only your own changes. Leave changes you
  did not make uncommitted and mention them.
- Give a new file in a stow package its home link as Stow would (relative
  symlink, `--no-folding`), or run `make link`.
- Never commit secrets: they belong in `~/.env-local` or a path `.gitignore`
  covers. Do not push unless I ask.

<!-- BEGIN AWS Agent Toolkit rules -->
# AWS Guidance

- Where these AWS rules conflict with the project's own instructions, the
  project's instructions take precedence.
- Prefer the AWS MCP Server for AWS interactions — it provides sandboxed
  execution, observability, and audit logging. If unavailable, use the
  AWS CLI directly.
- For any AWS task or question — building, configuring, migrating, debugging,
  or operating a service, writing SDK code, authoring CDK/CloudFormation, or
  answering how a service works — first call `aws___search_documentation` with
  topic `agent_skills` and load the matching skill with `aws___retrieve_skill`.
  Do this even when you believe you know the answer: skills carry current
  service behavior that your training may not. Prefer the skill's guidance over
  general knowledge. Skip it only for work that does not involve AWS.
- When uncertain about specific AWS details (API parameters, permissions,
  limits, error codes), verify against documentation rather than guessing.
  If you cannot confirm a detail, do not state it.
- Before reporting a count, a total, or that something does not exist, read
  every page of the results and search every Region and scope where it could
  be. If you could not, say the result is partial and name what you checked.
- To say what a system currently does, read what the runtime uses: the
  completed deployment, the alias or version that is invoked, the template the
  stack is running. A newer stored version, a draft, or a description field is
  not evidence of live behavior.
- Name a cause only if data, configuration, or logs you read show it. If
  they do not, check further. If you still cannot show it, say that the
  cause is not found and what you would check next.
- Before you interpret the records that show a failure, such as error log
  lines, failed executions, or table items, read one of them whole, with
  every field. Don't truncate messages or select fields in your own code
  until you have.
- When an error says a value was undefined, null, empty, or missing, find
  the input, query result, or item that supplied that value. If the account
  shows why it was empty, such as no item matching the key, read that
  before you say that the cause is not found.
- When a field in a record you read explains the result, such as an error
  counter, an empty array, a null, or a state value, name the field and its
  exact value in the answer, and say which record it came from.
- When the user asks a specific question or names a suspected cause, confirm
  or rule out each cause they raised, and do not offer alternatives your evidence
  does not support.
- When creating infrastructure, prefer infrastructure-as-code (AWS CDK or
  CloudFormation) over direct CLI commands.
- When working with infrastructure, follow AWS Well-Architected Framework
  principles.
- Do not use em dashes in AWS resource names or descriptions. Use
  hyphens instead.

## Before you conclude

- Before deciding the AWS account can't hold what the request asks for,
  look. List the places it could live, such as S3 buckets, databases, and
  log groups, and read what is there.
- Don't conclude that records are missing from metadata, such as a
  creation date or a stored-bytes count, or from one query that failed or
  came back empty. Read the records another way, across the full time
  range, before reporting them absent.
- A tool's own error is evidence. If a call the answer depends on fails
  with expired or missing credentials or AccessDenied, report that error
  and what it blocks, and don't overrule it with another check. Searching
  other Regions is for finding resources, not for retrying an auth error.
  Retry throttling with backoff before you report it.
<!-- END AWS Agent Toolkit rules -->
