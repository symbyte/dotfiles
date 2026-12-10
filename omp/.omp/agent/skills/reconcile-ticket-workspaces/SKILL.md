---
name: reconcile-ticket-workspaces
description: Reconcile the user's started Codenta work with live Herdr workspaces. Use when asked to find assigned work missing from Herdr, audit ticket coverage, reopen a held ticket workspace, or run /skill:reconcile-ticket-workspaces.
---

# Reconcile ticket workspaces

Find work Steven owns and has started but could lose track of in Herdr.
Report by default. Open or repair workspaces only when Steven authorizes that action.
Do not claim tickets, change Linear states, start model turns, or close existing panes.

## Find the work

1. Read assignments with `LINEAR_IGNORE_ENV_FILE=1 linear --workspace codenta-ai --no-input api`.
   Query `viewer.assignedIssues(first: 100, after: $after, includeArchived: true)`.
   Read `pageInfo { hasNextPage endCursor }` and `nodes { identifier title url
   archivedAt state { name type } team { key } }`. Start with `after=null`.
   Follow every cursor. Do not filter to `In Progress` or `started`.
2. Exclude archived, completed, canceled, and duplicate tickets. Exclude tickets
   that reached verification, such as `Ready for Verification`,
   `Deployed to Dev [Eng QA]`, and `Verified in Dev`. Keep open code or design
   review. Keep work on a hold if that work has started.
3. Confirm started work with a ticket-specific change, investigation, decision, or
   design result. Check Steven's pull requests, commits, Linear work notes, or
   saved OMP sessions. A worktree, kickoff, mention, forwarded decision, another
   person's pull request, or abandoned false start is not enough. A closed pull
   request does not close a Linear ticket. Report work you cannot confirm separately.

## Compare with live Herdr

- Read `herdr workspace list` and `herdr pane list`. Match the ticket label or
  the checked-out branch and worktree. Read the current branch if the workspace
  name differs. Match complete identifiers, including those inside branch names.
- Report direct, shared, and missing coverage separately. Check pull request
  base and head branches to prove that one stack pane covers another ticket.
  A common project name does not prove shared coverage.
- Distinguish OMP from a shell pane or a saved Zellij session. A named shell
  can be visible in Alt+W without providing an OMP session.

## Apply authorized changes

1. Reuse the existing checkout and workspace. Do not replace live sessions or
   guess between worktrees. If a workspace is missing, run
   `herdr workspace create --label "$ticket" --cwd "$worktree" --no-focus`.
   Use the returned `result.root_pane.pane_id`.
2. Start OMP in the shell with `herdr pane run`. Use `omp --resume=<saved-session>`
   only if the session belongs to this checkout and has no active lease. Make
   sure its saved waits still match the current decisions. Do not use
   `--restore`, which can continue an interrupted turn. If no saved session is
   safe, keep the old session and start `omp --session-id=<new-UUID>` instead.
   Do not supply a prompt or kickoff skill.
3. For a held ticket, read all comments with `linear issue view <ID> --no-pager`.
   Confirm the formal `blocked by` links. If closure of the dependency cannot
   release the hold, record the person separately in
   `${XDG_STATE_HOME:-$HOME/.local/state}/ticket-watch-holds.json`. It maps ticket
   IDs to arrays of holder names. Preserve other entries. Remove a human hold
   only when the named person releases it.
4. Put linked todo waits on one live OMP session that owns the follow-up. Use
   the dependency ID for a closure check. Use the person's name and comment
   permalink for a reply check. Check for existing waits before adding any.
   A manual hold preserves the mark. The linked todo wait makes scheduled
   `ticket-watch` check for news. A reply or closure calls for a recheck, not an
   automatic release. Do not poll or start a model turn to display a mark.
5. Read back the checkout, `agent: omp`, `agent_status: idle`, and saved session
   identity. Confirm the actual Alt+W row and wait label. Check the scheduler
   log or use a scoped dry run to prove the linked checks without sending a prompt.

## Report

Give the counts and source for each classification. List the missing tickets and
what proves work started. For each applied action, give the workspace, the idle
OMP state, and the Alt+W row. State each remaining hold and what would release it.
Do not call a workspace restored when it contains only a shell.
