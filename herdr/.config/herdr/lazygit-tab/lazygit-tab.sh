#!/bin/sh
# Mirrors the git tab of the Zellij dev layout. LazyGit runs inside the tab's shell rather
# than as its process, so quitting LazyGit leaves the tab open, as a Zellij command pane does.
set -eu

pane=$("$HERDR_BIN_PATH" tab create --workspace "$HERDR_WORKSPACE_ID" --label LazyGit --no-focus |
  jq -r .result.root_pane.pane_id)
"$HERDR_BIN_PATH" pane run "$pane" lazygit
