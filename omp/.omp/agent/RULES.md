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
  another branch. If rebasing published commits requires a force-push, ask
  first and use `--force-with-lease`, never plain `--force`.

Keep personal preferences at user scope. Keep repository-specific boundaries,
commands, and architectural decisions in the repository.

## Git

- Run git with `--no-pager` (e.g. `git --no-pager diff`): my `core.pager` is
  delta, and a plain `git diff` from an agent shell hung until its timeout.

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

