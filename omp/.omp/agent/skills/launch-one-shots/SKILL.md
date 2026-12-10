---
name: launch-one-shots
description: Find the Linear tickets assigned to the user that one-shot can finish without a decision, and start one OMP one-shot run for each, in its own tab of the Herdr workspace "One Shots". Triggers on /skill:launch-one-shots, and on requests to start one-shot runs for the user's simple or trivial tickets.
---

# Launch one-shots

`/skill:launch-one-shots`

This skill selects the open ENG tickets assigned to the user that pass every
check in `skill://kickoff` section 2. For each selected ticket, it makes a
worktree, opens a tab in the Herdr workspace "One Shots", and starts OMP with
`/skill:one-shot ENG-NNNN` in that tab.

## Rules

- Select a ticket only when every kickoff check passes. If a check is in
  doubt, the ticket fails it. A wrong pick costs a pull request that nobody
  wanted. A wrong skip costs nothing.
- Take only tickets already assigned to the user. Do not claim a ticket. Do
  not write to Linear or GitHub. Each one-shot run makes its own writes.
- The request to use this skill is the explicit Herdr request that the
  `herdr` skill asks for. This skill works inside or outside a Herdr pane.
  Before step 4, `herdr status` must show `status: running` for the server.
- Change only the workspace, tabs, panes and agents that this skill made.
- Each failed check cites its evidence: a quote, a `path:line`, a pull
  request, or a command and its output.

## 1. List the tickets

Run this. It prints one line for each open ticket assigned to the user, with
`CANDIDATE` or the reason to drop it.

```bash
LINEAR_IGNORE_ENV_FILE=1 linear --workspace codenta-ai --no-input api 'query { viewer { assignedIssues(first: 100, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) {
    pageInfo { hasNextPage }
    nodes { identifier title state { name } team { key } project { name state }
      inverseRelations(first: 20) { nodes { type issue { identifier state { name type } } } } } } } }' \
| jq -r 'if .errors then error(.errors[0].message) else .data.viewer.assignedIssues end
  | if .pageInfo.hasNextPage then error("more than 100 open tickets: page the query") else .nodes[] end
  | ([.inverseRelations.nodes[] | select(.type == "blocks") | .issue
      | select((.state.type | IN("completed", "canceled", "duplicate") | not)
          or (.state.name | IN("Deployed to Dev [Eng QA]", "Verified in Dev")))
      | .identifier]) as $open
  | (if .team.key != "ENG" then "team \(.team.key)"
     elif .state.name != "Assigned" then "state \(.state.name)"
     elif (.title | test("^turn on[:\\s]"; "i")) then "turn-on ticket"
     elif .project != null and .project.state != "started" then "project \(.project.name) is \(.project.state)"
     elif ($open | length) > 0 then "blocked by \($open | join(", "))"
     else "" end) as $why
  | [.identifier, (if $why == "" then "CANDIDATE" else "DROP: \($why)" end), .title] | @tsv'
```

The filter drops these tickets:

- A state other than Assigned. In Progress and In Review tickets are resumes,
  not new runs. Other states fail one-shot step 1.
- A "Turn on" ticket. Kickoff does not let one-shot take one.
- A project whose state is not `started` (In Progress). One-shot stops on it.
- An open blocker. A blocker in "Deployed to Dev [Eng QA]" or "Verified in
  Dev" counts as open, as in `~/.local/bin/next`.

The query shows at most 20 relations for each ticket. If a candidate has 20,
read its blockers with `linear issue view`.

## 2. Drop the tickets that are taken

For each candidate, drop it when one of these is true:

- It is in the `not_ours` list in `~/.local/bin/next`.
- Its title or labels make it research: "Investigate", "Spike", "RFC",
  "Proposal", "Measure".
- A Herdr workspace or a Zellij session has a name that starts with its id,
  or the "One Shots" workspace has a tab with its id as the label:

  ```bash
  id=ENG-1234
  herdr workspace list | jq -r --arg id "${id,,}" \
      '.result.workspaces[].label | select(ascii_downcase | test("^" + $id + "([^a-z0-9]|$)"))'
  zellij list-sessions --no-formatting 2>/dev/null | sed 's/ \[Created.*//' | grep -iE "^${id,,}([^[:alnum:]]|$)"
  ```

- A branch for it has commits that are not on `origin/main`. Work started
  there, so the ticket is not a fresh run:

  ```bash
  repo="$HOME/projects/codenta/codenta-web"
  git -C "$repo" fetch --quiet origin
  git -C "$repo" for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin \
      | grep -iE "^(origin/)?${id,,}([^[:alnum:]]|$)" \
      | while read -r b; do printf '%s ahead=%s\n' "$b" "$(git -C "$repo" rev-list --count "refs/remotes/origin/main..$b")"; done
  ```

  A branch with `ahead=0` is not work. Step 5 uses it.

## 3. Check each candidate

For each candidate that is left, do kickoff step 1 and the checks in its
section 2 table:

- `linear issue view <ID> --no-pager`: read the description, every comment
  and reply, the attachments and the relations.
- `gh pr view <N> --json state,mergedAt,title` for each pull request under
  the attachments, and `gh pr list --state all --search "<ID>"`.
- Read the code that the ticket names on `origin/main`, in the main checkout
  at `~/projects/codenta/codenta-web`. Use `git show origin/main:<path>` or
  `git grep <pattern> origin/main`.

Keep each check small: read enough to judge the premise and the size. Do not
plan. If more than four candidates are left, give each one to a `task`
subagent with the kickoff checks and this step. Do not use `scout`, because it
has no shell for the `linear` CLI.

Write one line for each check of each candidate: `pass`, or `fail:` and the
evidence. If no candidate passes every check, report that and stop before
step 4.

## 4. Open the workspace

Use the workspace with the label "One Shots". If none exists, make it:

```bash
repo="$HOME/projects/codenta/codenta-web"
ws="$(herdr workspace list | jq -r '.result.workspaces[] | select(.label == "One Shots") | .workspace_id' | head -1)"
placeholder=''
if [[ -z "$ws" ]]; then
    created="$(herdr workspace create --label 'One Shots' --cwd "$repo" --no-focus)"
    ws="$(jq -r '.result.workspace.workspace_id' <<<"$created")"
    placeholder="$(jq -r '.result.tab.tab_id' <<<"$created")"
fi
```

A new workspace comes with an empty tab. Close it after step 5 makes the
first ticket tab: `herdr tab close "$placeholder"`. Each tab in the workspace
is then one ticket.

## 5. Start a run for each selected ticket

Do this for each selected ticket, one at a time:

1. Find the worktree name. If a branch for the ticket exists (step 2), use
   the branch. Else make the name from the title, as `next` does:

   ```bash
   id=ENG-1234; title='The ticket title'
   slug="$(jq -rn --arg t "$title" '$t | ascii_downcase | gsub("[\u0027\u2019]"; "") | gsub("[^a-z0-9]+"; "-") | gsub("^-+|-+$"; "")')"
   while ((${#slug} > 30)) && [[ "$slug" == *-* ]]; do slug="${slug%-*}"; done
   branch="${id,,}-${slug:0:30}"
   ```

2. Find or make the worktree. One-shot changes branches in its checkout, so
   each run needs its own worktree:

   ```bash
   wt="$(git -C "$repo" worktree list --porcelain | awk -v b="branch refs/heads/$branch" '/^worktree /{p=substr($0,10)} $0==b{print p}')"
   if [[ -z "$wt" ]]; then
       wt="$repo/WT/$branch"
       if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
           git -C "$repo" worktree add "$wt" "$branch"
       elif git -C "$repo" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
           git -C "$repo" worktree add --track -b "$branch" "$wt" "refs/remotes/origin/$branch"
       else
           git -C "$repo" worktree add --no-track -b "$branch" "$wt" refs/remotes/origin/main
       fi
   fi
   ```

3. Open the tab and start OMP with the one-shot skill. Name the agent with
   the ticket id in lower case:

   ```bash
   tab="$(herdr tab create --workspace "$ws" --cwd "$wt" --label "$id" --no-focus)"
   pane="$(jq -r '.result.root_pane.pane_id' <<<"$tab")"
   herdr agent start "${id,,}" --kind omp --pane "$pane" --timeout 60000 -- "/skill:one-shot $id"
   ```

4. Confirm the run started:

   ```bash
   herdr agent wait "${id,,}" --until working --timeout 60000
   herdr agent read "${id,,}" --source recent-unwrapped --lines 40
   ```

   The read must show one-shot step 1 work, such as a `linear` read of the
   ticket. If the agent is `blocked`, read the pane and tell the user. Do not
   answer the dialog for them.

Run plain `/skill:one-shot <ID>`. Add `--merge` or `--no-writes` only when
the user asks for it.

## 6. Report

- **Completion list:** one item for each selected ticket, with its evidence
  on the same line, per RULES.md "Proof":
  `- [x] **<ID> <title>, tab <tab id>, agent <name>:** <its line from
  herdr tab list --workspace "$ws">; <the agent start result>; <the line
  from agent read that shows step 1 work>.` If a run did not start, leave
  its item unchecked and say what failed.
- A table of the dropped tickets: the id and the reason, from steps 1 to 3.
- **Risks:** `next` finds started work only by Zellij session and Herdr
  workspace label, not by tab. It can start a second run on a ticket that has
  a tab here, if the ticket is in its Linear view.
