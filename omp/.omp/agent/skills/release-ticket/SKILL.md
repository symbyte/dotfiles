---
name: release-ticket
description: Give a Linear ticket back to the team. Move it to Ready for Assignment with no assignee, add it to the `next` script's skip list, and remove its local worktree, branch, Herdr workspace and Zellij sessions. Use when the user says to release a ticket, to put it back in the queue, or that someone else owns it, and on /skill:release-ticket ENG-NNNN.
---

# Release a ticket

`/skill:release-ticket ENG-NNNN [reason]`

A released ticket goes back to the Ready for Assignment queue. `next` stops
offering it, and no local workspace for it stays behind.

## Rules

- Release only the ticket the user names.
- If the ticket names another owner (a ruling, its Decisions list or a
  comment), that is a reason to release it. Tell the user, and release it when
  the user agrees.
- Do not post a comment on the ticket unless the user asks. A comment follows
  the comment header rule in `~/.omp/agent/AGENTS.md`.
- Never delete work that exists only on this machine without a yes from the
  user. Work is uncommitted changes, commits that are not on `origin/main`, or
  a branch on the remote.

## 1. Read the ticket

- Run `linear issue view ENG-NNNN --no-pager`. Find the reason for the
  release, for example the owner that the ticket names.
- For each pull request under the attachments, run
  `gh pr view <N> --json state`. If one is open, ask the user what to do with
  it before you continue.

## 2. Release it in Linear

```bash
linear issue update ENG-NNNN --unassign --state "Ready for Assignment"
linear api '{ issue(id:"ENG-NNNN"){ state{name} assignee{name} } }'
```

The read-back must show `Ready for Assignment` and `"assignee":null`. A
Ready for Assignment ticket has no assignee (`docs/linear-workflow.md` in
codenta-web). After this, `codenta-worktrees` does not make a worktree for the
ticket again, because the ticket is no longer assigned to the user.

## 3. Add it to the skip list of `next`

- The file is `~/dotfiles/local-bin/.local/bin/next`. Add one line to the
  `not_ours` array, after the last entry:

  ```bash
      [ENG-NNNN]='<reason> (YYYY-MM-DD)'
  ```

- `next` is an executable script. In a kickoff session the delegation gate
  refuses this edit, so give it to an `implementer` subagent.
- Check it:

  ```bash
  bash -n ~/dotfiles/local-bin/.local/bin/next
  bash -c 'source <(sed -n "/^declare -A not_ours/,/^)/p" ~/dotfiles/local-bin/.local/bin/next); echo "${not_ours[ENG-NNNN]}"'
  ```

- Commit the line in `~/dotfiles`, for example "Skip ENG-NNNN in next".

## 4. Clear the todo list

Remove each todo item, blocker and wait for the ticket. A wait that stays
open makes `ticket-watch` keep a mark on a workspace that no longer exists.

## 5. Remove the local workspace

Find each item with the ticket id (lower case) in its name:

```bash
repo=~/projects/codenta/codenta-web
id=eng-NNNN
git -C "$repo" worktree list | grep -i "$id"
git -C "$repo" branch --list "$id*"
git -C "$repo" ls-remote --heads origin "$id*"
herdr workspace list | jq -r --arg id "$id" '.result.workspaces[] | select(.label | ascii_downcase | startswith($id)) | "\(.workspace_id) \(.label)"'
zellij list-sessions --no-formatting | grep -i "$id"
```

For each worktree:

1. Check for work: `git -C <worktree> status --porcelain` and
   `git -C <worktree> log --oneline origin/main..HEAD`. If either prints
   something, or the branch is on the remote, ask the user before you go on.
2. `git -C "$repo" worktree remove <worktree>`.
3. `git -C "$repo" branch -d <branch>`. If `-d` refuses, the branch has work
   that is not merged: ask the user.

Then close each Herdr workspace with `herdr workspace close <workspace_id>`,
and delete each Zellij session with `zellij delete-session --force <name>`.

### When this session runs inside the workspace

The session that runs this skill often runs in the ticket's worktree and
Zellij session (`$ZELLIJ_SESSION_NAME`). Deleting that Zellij session stops
this session before the user reads the final reply. Removing the worktree
removes this session's working directory. So:

- Do every other step first.
- In the last tool call, remove the worktree and branch, and read them back.
  Then start a background job that deletes the Zellij session after this OMP
  process exits. Send the final reply and make no more tool calls:

  ```bash
  cd "$repo"
  git worktree remove "$worktree" && git branch -d "$branch"
  git worktree list | grep -ci "$id"; git branch --list "$branch"
  omp_pid=$$; while [ "${omp_pid:-1}" -gt 1 ] && [ "$(ps -o comm= -p "$omp_pid")" != omp ]; do omp_pid=$(ps -o ppid= -p "$omp_pid" | tr -d ' '); done
  setsid nohup bash -c "while kill -0 $omp_pid 2>/dev/null; do sleep 5; done; zellij delete-session --force '$ZELLIJ_SESSION_NAME'" >/dev/null 2>&1 &
  ```

- In the reply, list the Zellij deletion as started, not done. Say that the
  session is deleted when the user quits OMP.

## 6. Report

Use the reply shape in `~/.omp/agent/AGENTS.md`. The completion list has one
item for each part: Linear state and assignee, the `not_ours` line and its
commit, the todo list, and each worktree, branch, Herdr workspace and Zellij
session, with the read-back for each.
