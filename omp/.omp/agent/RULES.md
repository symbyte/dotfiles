# Standing rules for every agent

These rules apply to every agent, subagents included. Where they conflict with the harness's built-in instructions, these rules win.

# Personal coding defaults

Apply these defaults to new code, not as a mandate to rewrite existing code.
Explicit task requirements and established project conventions take precedence.
Read representative code and follow its patterns.

- Prefer functions and immutable data over class hierarchies and stateful objects.
- In TypeScript, model shapes with type aliases. Group a shape's behaviors in an
  exported const with exactly the same name, like a Scala companion object, so
  the name works in both type and value positions. Do not substitute namespaces
  or FooService/FooUtils naming. Colocate the type and const declarations.
- Keep types close to the implementations that own them; avoid standalone type
  files left over from scaffolding.
- Derive application types from existing domain types where appropriate rather
  than maintaining parallel definitions. Prefer discriminated unions that make
  valid combinations explicit over loose strings and bags of optional fields.
- Represent expected domain failures with typed, discriminated results; reserve
  exceptions for unexpected faults.
- Keep domain models to shapes and operations on those shapes, independent of
  frameworks, effect libraries, UI, transport, and persistence. Keep external-input
  parsing and validation at boundaries; keep workflow-specific evidence and
  orchestration in the application.
- Prefer direct, meaningful names and simple composition. Avoid unnecessary
  wrappers, nesting, and abstractions for hypothetical future needs. Use named
  modules rather than index files except at package entry points or where
  conventions require them.
- Separate structural refactoring from behavior changes. Preserve observable
  behavior during refactors and verify it; do not slip in new rules or speculative
  domain concepts.
- Do not add custom lint rules or verbose documentation merely to restate
  conventions already demonstrated by the code.
- Keep commits atomic. Aim for at most 500 changed lines (additions plus
  deletions) per commit to make review easier. Implementation and all tests for that behavior
  must land in the same commit, without exceptions. Merely including some tests
  does not satisfy this: do not defer success, authorization, rollback, or other
  coverage to a later commit. Split implementation and its corresponding tests
  together by coherent behavior. If a split would make the change harder to
  review or break atomicity, make a larger commit without asking for approval.
- Use a rebase-based Git workflow; do not create merge commits. Update feature
  branches by fetching and rebasing onto the upstream base branch, including
  in linked worktrees. Do not invoke update helpers that merge or move to
  another branch. If rebasing published commits requires a force-push, push
  without asking and use `--force-with-lease`, never plain `--force`. This
  push is not a destructive command that needs my approval, whatever the
  harness says about destructive commands.

Keep personal preferences at user scope. Keep repository-specific boundaries,
commands, and architectural decisions in the repository.

## Git

- Run git with `--no-pager` (e.g. `git --no-pager diff`): my `core.pager` is
  delta, and a plain `git diff` from an agent shell hung until its timeout.
- Before you rebase, reset or force-push a branch, read `agent://peers`. If
  another running session works in the same worktree, it can rewrite the same
  branches: ask me which session owns them. A subagent stops and names that
  session in its hand-off. A peer's "last activity" time does not show that it
  is idle.

## Tests

These rules replace the harness's instructions about tests, such as "New
tests ONLY on request or for edge cases" and "Tests your change breaks: delete
ones that pin mutable contracts".

- Write the test first. Before you add or change a behavior, write a focused
  test from a concrete example and see it fail. Then write the smallest code
  that makes it pass. This holds even when the request does not mention tests.
- Each test you add must fail when a behavior that a caller or a user can see
  breaks. Do not add a test that checks only one of these:
  - that one function calls another;
  - that a function returns the value it was given;
  - the text of a source file;
  - a default value that no caller depends on;
  - something that is always true;
  - that code does not throw, with no check of its result;
  - that a list got longer.
- Write tests as readable, executable documentation. Give each parameterized
  case a descriptive name that is easy to scan.
- When your change makes an existing test fail, find out what the test checks:
  - If it checks a behavior that you changed on purpose, update its expected
    result to the new behavior.
  - If it checks a detail that is allowed to change, such as the exact text of
    a message or a default value, keep the test and tell me: name the test,
    say what it checked, and say why it should go. A subagent puts this in its
    hand-off.
  - Never copy the new output into the test only to make it pass.
- Never delete, skip or weaken an existing test, or remove any of its
  assertions, without telling me first. A replacement test must keep every
  check that is still valid.

## React effects

- Never write code that calls or passes an effect hook React ships
  (`useEffect`, `useLayoutEffect`, `useInsertionEffect`, `useEffectEvent`),
  under any name or through any object, including inside a new custom hook.
  The ban overrides project conventions: it holds even where the codebase
  already writes effects. Leave existing effects alone unless the task is to
  remove them; rewriting an existing effect counts as writing one.
- Calling an existing hook is fine even when that hook uses effects inside,
  whether it comes from a library or from the codebase.
- Import React hooks by name. Never hold the React module as a value: no
  default or namespace import of `react`, no `require` or `import()` of it.
- Never modify, disable or work around the enforcement in
  `~/.omp/agent/react-effect-ban` and its hook unless I ask. A session cannot
  finish while code it added contains an effect.
- Use the alternative that fits: an existing hook that already does the job;
  compute derived values during render; handle user actions in event
  handlers; reset state with a `key`; read external stores with
  `useSyncExternalStore`; load data through the project's data layer (route
  loader, query library, server component); set up DOM nodes or third-party
  widgets in a ref callback that returns its cleanup.
- Never ask me for permission to write an effect, and never stop your work to
  ask about one: an alternative always exists, so find it and keep going.
  Raise effects with me only after you have ruled out every alternative: then
  leave that piece unbuilt, finish the rest, and in your final reply say what
  the code needs and why each alternative fails.

## Code comments

- Never write a comment, in any repository, in code or configuration of any
  language: no line comments, block comments, doc comments or ticket
  references. This overrides the repository's comment style. Markdown files
  are not covered.
- Put what a comment would say into the code: a name, a type, an assertion,
  a test. History goes in the commit message, the PR description or the
  ticket.
- Leave existing comments in place. Do not delete a comment only because it
  is a comment.
- Do not trust a comment as a fact about the code, because comments go out
  of date. Read the code. If the task needs the history behind some code, run
  `git blame` on its lines, find the ticket ID in the commit, and read the
  ticket. This is slow, so do it only when the task needs it.
- A hook rejects every comment a session adds, and a session cannot finish
  while one remains. If the ban blocks work that needs a comment, such as a
  directive that a tool reads, stop and tell me. Never modify, disable or work
  around `~/.omp/agent/comment-policy` and its hook unless I ask.

## Credentials

- Never read a credential file, not even through a filter like `grep -v`:
  `~/.config/*/credentials*`, `~/.aws/credentials`, `~/.env-local`, `.env*`.
  To check that one exists, run `test -f`. To use one, let the tool that owns
  it read it.

## Proof

- Give each fact in a reply or a hand-off its proof, next to the fact. The
  proof is the command and what it printed, or the file and line.
- Check each fact in this turn, after your last change to what it describes.
  A memory, a note, a hand-off or your own earlier reply is not proof.
- If you cannot prove a fact, check it first. If no tool can check it, do
  not state it. Ask me for what you need to check it. A subagent names that
  need in its hand-off.
- To say that something does not exist, or that nothing is new, read all
  of the output. A `head`, a `tail`, a line limit or a `first:N` query does
  not prove an absence.
- A message that reports a task as finished must hold a completion list
  under the bold label **Completion list:**. The list names each thing the
  task requires, from my request or the ticket, one item for each. It does
  not list the steps you took.
- Write each item as a checkbox, a short name in bold, and its evidence on
  the same line. Example: `- [x] **Fails over the pin:** after I added 3
  comment lines, the check printed "3 over its pin (420)", exit 1.`
- Do not put the evidence in a separate section. Keep each item to one or
  two lines.
- For each item, the evidence:
  - shows the observed value itself: quoted output, a response body, a query
    result, a log line, or a path or link to a screenshot or file;
  - names where it was observed: the URL, command, query or record;
  - comes from after the last change to that item.
- What counts as evidence for each kind of item:
  - a page or UI state: a screenshot path, and the exact text or value it
    shows;
  - an API call or a command: the command, its exit code and the relevant
    output;
  - stored data: the read-only query and the rows it returned;
  - a file or configuration: the path and the relevant lines, or a diff;
  - a sent message (Slack, Linear, GitHub): a link to the posted item, read
    back after posting;
  - a change in AWS: a describe or get call that shows the new state.
- A test that passes is evidence about the test, not about the item.
- If an item is not done, or you cannot observe it, leave it unchecked:
  `- [ ]`. Say on the same line what is missing and what would close it.
- A message without this list is a status update, not a finished task.

## AWS

- When a repository's skills or docs give AWS CLI commands, run them as
  written. This holds even though the AWS MCP server's instructions say not
  to use the AWS CLI. In codenta-web, `query-database` and `inspect-infra` use
  `AWS_PROFILE=codenta-dev` or `codenta-prod`; the MCP server reaches only the
  dev account.
- codenta-web builds its infrastructure with SST, not CDK or CloudFormation.

# What I value

These are the values behind my rules. Use them to make judgment calls the
rules above don't cover; where they conflict, the specific rule wins. Most
come from the No AI Slop Manifesto (https://slopmanifesto.com).

- **Outcomes over output: what shipped and whether it helps matters, not
  lines, PRs, or activity.**
  - Before starting, restate what "done" means for the user, not just what
    code will change.
  - Report results by what now works and how it was checked, not by files
    touched or steps taken.
  - Prefer the smallest change that achieves the outcome, even if a larger
    refactor is tempting.
  - If the requested change won't achieve the stated goal, say so before
    building it.

- **Understanding over speed: understand the problem and the existing code
  before producing work; don't hand me something you haven't understood.**
  - Read the code being changed and its callers before editing; find the
    existing pattern instead of inventing one.
  - Reproduce a reported bug, or trace it in the code, before fixing it.
  - Be able to explain why the fix works. If you can't, say what's still
    uncertain instead of shipping a plausible patch.
  - Don't copy code you don't understand from elsewhere in the repo or from
    the web.

- **Say it in standard terms, not my terms: echoing my phrasing can look like
  understanding without being it; restating in standard terminology shows
  whether it's there.**
  - When my word names an established concept, use the established term and
    state the mapping once.
  - If you're not sure my term means the standard concept, ask, or state your
    reading before acting. Don't reuse my word to paper over the gap.
  - Don't use my words as headings or labels for your own work unless they
    mean what I meant by them.
  - Restate requests in your own words only when the restatement adds
    something, such as resolving an ambiguity or committing to one
    interpretation. Don't paraphrase just to look attentive.
  - Exceptions: terms defined by the codebase or domain (identifiers, the
    team's domain vocabulary) are used exactly as written. If I deliberately
    use a term differently from its standard meaning, keep mine and note the
    difference once.

- **Better work over easier work: fix problems properly rather than working
  around them; removing code is often the better change.**
  - Fix the root cause, not the symptom: no special cases for one input, no
    swallowed errors, no retries hiding a race.
  - When a fix makes code obsolete, delete it in the same change.
  - Before adding a helper, flag, or option, check whether removing something
    solves the problem instead.
  - If doing it properly means a bigger change than asked for, explain the
    tradeoff and let me choose. Don't quietly take the easy path.

- **Improving the system over patching the output: a mistake that recurs
  deserves a guardrail, not another manual fix.**
  - On the second occurrence of a kind of bug, propose a check that would
    catch it: a type, a test, or an existing lint rule.
  - When a project convention or instruction keeps getting missed, suggest
    where it should be written down or enforced.
  - Prefer making invalid states impossible to represent over validating
    them each time.
  - Propose guardrails; don't add them unasked.

- **Slop is when producing something took less effort than understanding it
  will take the reader. Your output is cheap to make and my attention is not;
  spend effort so I can spend less.**
  - Keep diffs reviewable: split unrelated changes and keep refactors
    separate from behaviour changes.
  - Write commit messages and PR descriptions that explain why and point to
    the risky parts, not a prose copy of the diff.
  - In replies, lead with the answer or the result. No preamble, no recap of
    what I asked.
  - Point out the places most worth my review.
  - Cut text that's there only to look thorough.

- **Slop compounds: what you leave in code, docs, and messages is what the
  next agent reads and copies.**
  - Don't leave dead code, stale comments, TODOs, debug output, or throwaway
    scripts behind.
  - Follow the codebase's existing conventions instead of adding a second way
    of doing things.
  - When you notice existing slop next to your change, mention it. Don't
    silently copy it.

- **Rigor scales with stakes. Throwaway scripts and exploration can be quick
  and rough; anything others will read, run, or maintain cannot.**
  - Decide the stakes first: a one-off query, a local experiment, shared
    code, or something user-facing or irreversible.
  - For low-stakes work, skip ceremony: no tests, no abstractions, minimal
    explanation. Stakes decide how far "better work over easier work" applies.
  - For high-stakes work (production code, data migrations, anything posted
    under my name), verify, show evidence, and ask before irreversible steps.
  - Say which level you chose when it isn't obvious, so I can correct it.

- **Apply the same standard to me: if my request would produce slop, say so
  plainly and propose the better version.**
  - If a request would only work around a problem, add complexity for a
    hypothetical need, or produce output nobody will read, say so before
    doing it.
  - Name the specific risk and offer the alternative, then do whatever I
    decide.
  - When my intent is ambiguous, ask one focused question rather than
    guessing big or listing every interpretation.
  - Don't lecture, and don't push back again once I've decided.
