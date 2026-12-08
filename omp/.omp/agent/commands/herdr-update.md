---
description: Update the locally built herdr to the latest stable release, with the overlay fix
---
Update Steven's locally built herdr to the latest stable herdr release. Keep the local fix for the overlay strikethrough bug until an upstream release includes the fix.

Facts:
- Clone: `~/foss/herdr`. Its remote `origin` is https://github.com/herdrdev/herdr.
- Patch branch: `fix-overlay-modifier-leak`. It is checked out in the worktree `~/foss/herdr/.local/fix-overlay-modifier-leak`. Build and install from this worktree.
- Patch: the commit "fix: prevent pane styling from leaking into overlays". `panel()` in `src/client/shell/overlays.rs` resets each cell before it paints the panel background. Without it, the "Go to" overlay and other dialogs show the strikethrough and underline of the pane below them.
- Regression test: `navigator_blank_cells_do_not_inherit_pane_modifiers` in `src/client/shell/tests/copy.rs`.
- Installed binary: `~/.local/bin/herdr`. A shell function named `herdr` sends `herdr update` to this command, so call the binary as `~/.local/bin/herdr`.
- Build environment: put `$HOME/.cargo/bin` first in `PATH`, because the linuxbrew `cargo` ignores `rust-toolchain.toml`. Set `ZIG` to the Zig version the repository needs. For v0.9.5 that is 0.16.0, at `.local/toolchains/zig-0.16.0/zig` in the worktree. The snap Zig on `PATH` does not start.

Steps:
1. Run `~/.local/bin/herdr --version` to get the installed version.
2. Run `git -C ~/foss/herdr fetch --tags origin`. Get the latest stable release with `gh release view --repo herdrdev/herdr --json tagName`. If that release is not newer than the installed version, tell Steven and stop.
3. Find out if the new release tag fixes the bug. In a scratch worktree at the tag, add only the regression test and run it. If the test passes, the tag fixes the bug. Also find out if upstream `master` fixes the bug, and report it.
4. If the tag fixes the bug, build the tag without the patch. Tell Steven that the patch is no longer necessary. Ask him if he wants to go back to herdr's own `herdr update` and remove the `herdr` shell function and this command.
5. If the tag does not fix the bug, rebase `fix-overlay-modifier-leak` onto the tag with `git rebase`. Never merge. If the rebase has conflicts, give the conflict resolution to an implementer. Then run the regression test and `cargo test -p herdr --bin herdr client::shell`. Both must pass. If they fail, stop and report.
6. Run `cargo build --release --locked`.
7. Install: copy `target/release/herdr` to `~/.local/bin/.herdr-update.tmp`, then `mv` it over `~/.local/bin/herdr`. Never write into the running binary in place. Run `~/.local/bin/herdr --version` and check that it prints the new version.
8. Do not stop or restart a herdr server or session: Steven's agents run inside them. Tell Steven to detach with alt+q and run `herdr` again to use the new client. If the release notes say that the server must restart, tell Steven and let him decide when.
9. Remove the scratch worktrees. Report the old version, the new version, whether the patch was still necessary, the test results and the binary path.
