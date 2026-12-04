# Dotfiles

Personal configuration in GNU Stow packages, plus explicit Windows configuration copies.

## One-step setup

Prerequisites: Git, Make, and [Homebrew](https://brew.sh). On Linux/WSL, install
`build-essential`, `curl`, and `git` with the system package manager before installing
Homebrew. Put Homebrew on PATH using `brew shellenv` from its installation prefix.

```bash
git clone https://github.com/symbyte/dotfiles.git ~/dotfiles
cd ~/dotfiles
make
```

`make` (also `make setup` or `make all`) runs these steps in order:

1. Setup grants **formula-specific** Homebrew trust to the fully qualified recipes
   declared in the Brewfile, then runs
   `brew bundle install --no-upgrade --file=homebrew/Brewfile`. This installs missing
   committed dependencies without an unrelated bulk upgrade. Mac-only taps, casks,
   fonts, and VS Code extensions are conditional on macOS.
2. Bun installs the locked dependencies of the personal OMP Delta extension.
3. GNU Stow links the selected packages into your home directory. Existing files
   are moved to a timestamped backup under `~/.local/state/dotfiles/backups/`;
   unexpected directory/file collisions fail before any files are moved.
4. Zellij's **directory** is linked to `zellij/.config/zellij`. Zellij replaces its
   config when saving preferences; a directory link keeps those saves in Git rather
   than allowing a replaced file symlink to drift away from the repository.
5. Under WSL, Windows configs are copied to the detected Windows user profile.
   Unchanged copies are not rewritten. Changed copies are backed up alongside the
   Linux backups. Windows Developer Mode or elevation is not required.

Setup does not start/restart applications, change the login shell, or install
native Windows applications. Windows applications must already be installed;
see [Komorebi setup](komorebi/README.md). Writing a changed config can trigger an
application's own automatic reload, so run setup when such changes are appropriate.

Existing Homebrew packages can still be upgraded if required by a newly installed
dependency. Trust is limited to the named third-party formulae in the selected
Brewfile (OMP, Bun, CockroachDB, kt, Vault, Lazynpm, Snyk, and Graphite in the default
list), not entire taps or all Homebrew code. Review new third-party recipes before
adding them: running setup authorizes their installation code.

## Commands

| Command | Behavior |
| --- | --- |
| `make` / `make setup` | Install dependencies, then link/copy configurations |
| `make deps` | Install Brewfile and locked OMP extension dependencies only |
| `make link` | Link/copy configurations without installing dependencies |
| `make check` | Fail if a managed home link is missing/broken or a Windows copy differs |
| `make capture-windows` | Copy Windows-side edits back into tracked sources; review and commit afterward |
| `make delete` | Remove managed home links; keep backups, Windows copies, and application data |
| `make add ARGS='package path/relative/to/home'` | Collect another configuration using the existing add helper |

Windows capture refuses to overwrite uncommitted repository changes to the same
file. It does not silently discard a missing Windows config. Run `make check`
before setup when you want to detect Windows edits before deploying repository
versions over them.

Overrides:

```bash
make link TARGET=/tmp/dotfiles-home WINDOWS_HOME=  # Linux-only staging home
make link WINDOWS_HOME=/mnt/c/Users/steve          # Explicit Windows profile
make deps BREWFILE=/path/to/Brewfile               # Alternate dependency list
```

`WINDOWS_HOME=auto` is the default. Auto-detection is enabled only under WSL when
installing into the current user's actual home. Empty `WINDOWS_HOME` disables
Windows deployment. Never use `stow --restow */`: `komorebi`, `windows`, and
`scripts` are not home-directory Stow packages.

## Bash startup

Bash loads NVM on the first `nvm`, `node`, `npm`, `npx`, or `corepack` command,
or the first NVM tab completion, instead of resolving Node versions for every
new shell. The first use pays the initialization cost; subsequent calls use
the loaded functions and executables directly. Vite+ keeps its PATH precedence.
Scripts launched before that first use inherit the existing PATH, without
activating NVM's default version; use `nvm use` first when they require it.

## Codenta issue worktrees

`codenta-worktrees` is installed by the `local-bin` package into `~/.local/bin`.
Run it from any directory after authenticating the Linear CLI:

```bash
codenta-worktrees --dry-run
codenta-worktrees
```

It queries all pages of your assigned, non-archived open issues across all teams
in the `codenta-ai` workspace (triage, backlog, unstarted, and started). Missing
worktrees are created under
`~/projects/codenta/codenta-web/WT/<lowercase-issue-id>-<title-slug>`; the slug is
the issue title in lowercase words, cut at a word boundary to at most 30
characters. New branches stay `<lowercase-issue-id>`. Existing issue worktrees
anywhere in that repository are skipped by issue ID in their branch or directory
name. Existing local issue branches take precedence over remote ones; ambiguous
branches, stale worktrees, and destination collisions fail without overwriting
them.

Legacy `WT/<lowercase-issue-id>` worktrees of open issues are renamed with
`git worktree move` to the slugged name; branches are never renamed. A worktree
stays put (`KEEP`) while any process has its working directory or an open file
inside it, or while a live or saved Zellij session points into it; rerun after
closing or deleting that session. A rename moves the worktree's OMP conversations
with `omp session pack`/`unpack` (so `omp --continue` finds them) and renames its
persistence.nvim session files, rewriting their paths.

Finally it cleans up: every worktree inside the repository (not the main checkout)
whose directory or branch names an issue that is not open and assigned to you is
looked up in Linear, and is removed with `git worktree remove` when that issue's
state type is completed, canceled, or duplicate. This workspace counts states such
as `Decided`, `QA in Progress`, and `Deployed to Dev [Eng QA]` as completed. The
same `KEEP` rules apply, plus uncommitted or untracked changes. An exited Zellij
session named after the worktree (as `dev` creates) is deleted along with it; any
other session pointing into it keeps the worktree. Branches, OMP conversations,
and Neovim sessions are kept, so a reopened issue gets its worktree back on the
next run.

When creation is needed, it fetches `origin` once. New branches start from
`origin/main`; matching existing branches retain their history. It does not
update Linear statuses, copy environment files, install dependencies, or build.
`--dry-run` does not fetch or change Git, files, or sessions. Use `--repo PATH` or
`--workspace SLUG` to override the defaults. Keep `/WT/` in the target repository's
local `.git/info/exclude` so nested worktrees do not appear as untracked files.

Run `dev` from any directory to pick one of those worktrees (any registered
worktree inside `codenta-web`, such as `WT/` and `.worktrees/`) with fzf. The
Zellij session is named after the worktree directory. A live or exited session
with that name is attached or resurrected unchanged; otherwise `dev` creates one
with the `dev` layout, with layout panes and later panes rooted in the worktree.
Inside Zellij it switches sessions instead of nesting.

The `dev` layout starts Neovim through `dev-nvim` and OMP with `--continue`.
`dev-nvim` loads the worktree's persistence.nvim session and, when the branch has
a pull request, opens it with Octo in a last tab without taking focus; Octo tabs
are left out of the saved session because they are reopened on every start.
Zellij saves each pane's running command line (for Neovim, the one `dev-nvim`
execs), so a resurrected session does the same and resumes the worktree's most
recent OMP conversation. Either starts fresh when nothing was saved.
Persistence.nvim saves automatically on exit, per directory and branch, except
when Neovim was started on files: one-off editors (OMP prompts, Zellij
scrollback, git messages) open `/tmp` files in the worktree and would otherwise
replace its session with them. Resurrected panes stay suspended until you press
Enter, as usual for Zellij.

## agent-scorecard

The `agent-scorecard` OMP skill (in the `omp` package) grades past OMP
conversations about Codenta ENG tickets on four rubrics adapted from Warp's
MIT-licensed
[Skill Doctor](https://github.com/warpdotdev/common-skills/tree/main/.agents/skills/skill-doctor):
efficiency, code quality, procedure compliance, and verbosity. A conversation is
about a ticket when its working directory, title, or one of your messages names
one. Each record also carries measurements that need no model: failed tool calls,
reply length, and requests to shorten replies. Its Review procedure groups the
findings no review has acted on and proposes changes to the agent configuration.

Everything runs only on demand. In OMP, `/skill:agent-scorecard` runs the whole
loop: check plan usage, score, review, apply the proposals you accept, and record
the outcome. Scoring alone:

```bash
agent-scorecard score                      # every ticket conversation not yet reviewed
agent-scorecard score --project PATH       # one working directory's conversations
```

The command runs the skill in a headless `omp -p` session that is not saved, on
Opus, and spends Claude plan usage: it does not start while the 5-hour window is
at 60% or the 7-day window at 85% (`--max-five-hour`/`--max-week` change that).
Scores, reviews, and run logs live in `~/.omp/agent/scorecard`, outside this
repository, because they quote conversations. The score records double as the
review ledger: each records which of your turns it covered, so a run scores only
turns no record covers (new conversations, resumed ones, and continuations past
the point they copied) and never the same turn twice. Findings a review leaves
below the bar are marked watched and stay out of reviews until a new finding of
the same kind appears.

## Codenta session picker

Run `a` from any directory to fuzzy-find active Zellij sessions with panes in
`~/projects/codenta/*` repositories or any of their registered Git worktrees.
The picker shows session names, projects, branches, and worktree paths. Press
**Ctrl+A** to toggle between active sessions and all sessions, including saved
inactive sessions marked `(inactive)`. The search query survives toggling, and
the toggle works even when no active sessions match.

Matching uses live pane working directories or saved pane directories for
inactive sessions, not session names. Nested worktrees take precedence over
their parent checkout; main checkouts are included. Saved layout templates and
plugin panes do not count as worktree matches.

Enter attaches or resurrects the selection, or switches sessions when already
inside Zellij. Resurrected commands retain Zellij's normal confirmation prompt;
they are not force-run. Esc cancels; selecting the current session does nothing.
Installed by `local-bin` into `~/.local/bin`; requires Python 3, Git, fzf, and
Zellij with `list-panes --command --json`, `switch-session`, and the
`contract_version_1` saved-layout format (verified with Zellij 0.45.1).

Run directory-matching regression tests with `python3 scripts/test_session_picker.py`.

## Neovim memory

Marksman is disabled through LazyVim's `nvim-lspconfig` server options. Its
workspace diagnostics indexed nested worktrees and retained hundreds of thousands
of related references in Neovim. Markdown highlighting, rendering, and formatting
remain available; Markdown language-server navigation and diagnostics do not.
Restart an existing Neovim session to release memory retained by its allocator.

Copilot next-edit suggestions are disabled in Sidekick, and the Copilot language
server is explicitly disabled so Mason cannot auto-enable the installed server.
Sidekick's other features remain available.

## Octo PR auto-refresh

Octo polling starts automatically when an issue or PR buffer opens, using its
default 10-second interval. Clean buffers reload when remote changes are detected;
buffers with unsaved edits are preserved and a notification is shown instead.
Restart Neovim to load the setting, or use `:Octo poll start` in an existing
session. `:Octo poll status` shows tracked buffers and whether the timer is running.

## Lazygit stacked GitHub PRs

Stack operations use GitHub's official `github/gh-stack` extension, not Graphite.
Install it once with `gh extension install github/gh-stack`; update it with
`gh extension upgrade stack`. It uses your existing GitHub CLI authentication.
See the [native stack documentation](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands).

Restart Lazygit after changing its config. Initialization with `i` targets the
**highlighted local branch**; `s`, `y`, and the `g` menu use the **checked-out
branch's stack**.

| Key | Context | Action |
| --- | --- | --- |
| `i` | Local branches (`3`) | Initialize a stack from the highlighted branch; prompt for its base, adopt the branch, and check it out |
| `s` | Local branches (`3`) | Run `gh stack submit`; edit PRs interactively, then press `Ctrl+S` to submit |
| `y` | Local branches (`3`) | Run `gh stack sync`: fetch, rebase, push stack branches, and sync PR state |
| `g` | Any panel | Open the native stack menu: submit, view, initialize, add, checkout, switch, rebase, restructure, continue, or sync |

Submission pushes stack branches and creates/updates GitHub PRs with their
correct bases and native stack links. It is not merely Lazygit's normal `P`
push. No `--auto` or `--open` flags are forced; choose draft/review-ready state
in the submit editor. Conflicting built-ins move to Shift: `I` opens Git-flow
options in Local Branches; `G` opens reset options in Commits and pops an entry
in Stash. Branch sorting stays on `O`. File stashing and commit squashing keys
are unchanged.

Use **Checkout stack** to bring an existing GitHub stack into local tracking.
For an existing local branch, highlight it and press `i`, then enter its base
branch (for example, `main`). For a new stack, use **Initialize stack** in the
`g` menu, or adopt multiple existing branches from bottom to top with
`gh stack init --base main branch1 branch2`. Select the actual trunk instead of
`main` when appropriate. Then commit normally in Lazygit and use **Add branch
on top** for the next layer.

After amending a lower branch, use **Restack locally** to cascade rebase without
fetching or updating trunk. **Rebase from remote** also fetches remote changes.
Resolve and stage conflicts, then use **Continue rebase**. **Restructure stack**
opens the reorder/fold/rename UI, not a commit amend operation; its conflicts use
**Continue restructure** instead. To abort, run `gh stack rebase --abort` or
`gh stack modify --abort`, matching the interrupted operation.

**Sync with remote** fetches, rebases, pushes branches, and synchronizes PR state;
it does not create PRs. Use **Submit stack** for that.

## Configuration coverage

| Package / source | Active destination and purpose |
| --- | --- |
| `bash`, `zsh`, `gitconfig` | Home shell startup, aliases, environment, and Git configuration |
| `linux` | Linux-only `.profile`, `.bash_aliases`, `.XmodMap`, GTK and Monaspace fontconfig preferences |
| `bin`, `local-bin` | Home helpers and `~/.local/bin`, including `delta-adaptive` |
| `nvim` | `~/.config/nvim`; matches the active plugin overrides, not removed or backup Lua files |
| `zellij` | `~/.config/zellij`; Tokyo Night Moon palette, locked-mode bindings, `Alt+t` for a new tab in normal/locked modes, pane-only `Alt+h`/`Alt+l` navigation in normal/locked/scroll modes, and saved layouts |
| `kitty`, `alacritty`, `starship`, `wezterm` | Linux/macOS terminal/prompt configurations; Kitty includes the Rustlings session |
| `gh`, `lazygit`, `fd`, `pgcli`, `glow`, `graphite`, `vite-plus` | Developer CLI preferences; authentication and database history remain local |
| `claude` | `~/.claude` settings and personal agents/commands/plugins |
| `omp` | `~/.omp/agent` preferences, LSP settings, personal instructions, extensions, and review skill |
| `homebrew` | Committed `Brewfile`, also linked as `~/Brewfile` |
| `aerospace`, `lazynpm` | macOS-only Stow packages |
| `komorebi` | Windows profile: manager JSON, AHK bindings, bar settings, and customized application rules |
| `windows/.wezterm.lua` | Windows-specific VS Code Dark palette, WSL and GPU settings, and AHK shortcut bridge |
| `windows/.config`, `windows/.glzr` | Whkd, GlazeWM, and Zebar settings with the referenced starter widgets |
| `windows/AppData` | Windows Terminal profiles/actions and PowerToys preferences/custom layouts |

Windows and non-Windows WezTerm configs are intentionally distinct: the Windows
file selects the installed WSL distribution and renders through WebGpu on the
discrete GPU's DirectX 12 adapter: NVIDIA's OpenGL and Vulkan paths crash when a
stream swaps the display topology. Renderer changes should be checked in a fresh
window; reloading configuration does not replace an existing window's renderer.
Other device-specific paths and preferences are preserved rather than guessed;
review them when moving to a different machine.

Both WezTerm configs keep the tab bar visible and highlight ringing tabs in amber
with a bell icon. A ringing active tab keeps the amber bell cap and shows its title
in active-tab colors. Alerts remain until the ringing pane is focused, with a
minimum visibility of about three seconds; another bell restarts that interval.
The pane also flashes amber briefly. Existing sound settings are unchanged.
Test with `printf '\a'`, or `sleep 3; printf '\a'` before switching to another tab.
Reloading the config clears pending tab alerts.

The Windows WezTerm tab bar (at the bottom) also shows WSL memory on the right as
usage bars with used/total figures: RAM in use (`MemTotal - MemAvailable`) and swap
in use, read from the distro's `/proc/meminfo` through `\\wsl.localhost` every five
seconds. The RAM meter turns amber when less than 10% of RAM is available.
Next to RAM and swap, usage bars show the percentage used in Claude's rolling
5-hour and 7-day limits and in each 5-hour or 7-day limit Codex reports. Five-hour
meters also show the time until reset in hours and minutes. The data comes from
`omp usage` in WSL and refreshes every two minutes; the tab bar updates every
five seconds. A usage meter turns amber at 90% used or when the provider reports
a non-OK status for the limit.

## Deliberately local data

Do not collect credentials, OAuth hosts, private keys, database query history,
logs, session transcripts, caches, node_modules, browser profiles, game saves, or
application databases. In particular:

- GitHub `hosts.yml`, Claude credentials, OMP databases/secrets/sessions, and
  PowerToys Mouse Without Borders credentials stay outside version control.
- Zellij backups and duplicate Windows `*.pending.json` files are not active
  configurations and are not deployed.
- Generated Vite+/Cargo environment scripts belong to their installers. Startup
  files source them only if present; Vite+ and Cargo themselves remain optional.
- Blank/default-only Ghostty, Spacemacs, and WSL templates, telemetry identifiers,
  update-check timestamps, and browser/game/hardware application state are not
  configuration sources for this repository.
- `pgcli` history/log files are ignored even if an older local checkout still has
  them. Existing local data is not deleted by setup.

To add another maintained package, preserve its home-relative directory layout
and add it to `PACKAGES` (or the platform-specific selection) in `scripts/setup.py`.
Windows files belong under `windows/` using Windows-profile-relative paths. Keep
settings separate from secrets and generated state before adding either.
