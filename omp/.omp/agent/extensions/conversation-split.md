# Terminal extensions for OMP 19.4.9

OMP loads these extensions from `~/.omp/agent/extensions/`. Restart OMP after a change. The painters change the terminal display, not the session messages or the provider context. Tern's native view keeps its own display and controls.

## Conversation split

`conversation-split.ts` opens the split on launch and when you start a new session, if the terminal has at least 40 columns.

- **Left, activity:** Tool calls and results, errors, custom messages and the pulse that OMP shows when it hides thinking.
- **Right, conversation:** User messages, assistant replies (including images and charts), visible thinking and `ask` forms. The existing editor and status area stay under the conversation.

| Control | Action |
| --- | --- |
| Alt+Shift+M or `/conversation-split` | Toggle the split. |
| Drag the divider with the left mouse button | Resize both panes. |
| Wheel or trackpad over a pane | Scroll only that pane. |
| Ctrl+Alt+PageUp / Ctrl+Alt+PageDown | Scroll the conversation toward older / newer messages. |
| Alt+Shift+PageUp / Alt+Shift+PageDown | Scroll the activity toward older / newer messages. |

Alt+PageUp and Alt+PageDown remain OMP's prompt navigation keys. The split does not take any pane key that OMP reports is already bound. Use the wheel if your terminal does not send the key or the key is already bound. Hold Shift and drag for native text selection.

The conversation pane starts at 75% of the width beside the divider. The panes scroll separately. The divider position survives resizing and toggling within the same OMP run. If an open split shrinks below 40 columns, it shows activity and the editor at full width until there is room again.

The split paints OMP's transcript nodes as a full-screen layer below overlays. It intercepts pane input through OMP's interactive shell. The split uses the alternate screen; close it to return to the full-width transcript and native scrollback. If the extension cannot find the interactive shell, it logs a warning and notifies you; the regular transcript still works.

## Delta diffs

`delta-diffs/index.ts` calls the installed `delta` executable at the width of each card or Markdown block. It uses the main checkout's Git configuration for shared transcript rendering. Write patches use the checkout where the tool ran.

- **Tool cards:** Edit and apply-patch previews and results, local file writes, and patches in supported Bash results and read cells. A write to a URL or a target with a colon selector, such as an archive member or SQLite row, keeps OMP's native card. A copied `[path#TAG]` header for an ordinary file still gets a diff.
- **Markdown:** Diff and patch fences in replies and other Markdown blocks. A pinned `marked` lexer keeps tabs intact for Delta.
- **Not covered:** Grouped reads, eval, ast-edit, `!` shell runs, custom tool renderers and the Git staging viewer. Annotation reviews use a separate renderer.

OMP's card headers, diagnostics and collapsed row limits remain. Expand a card to see all rows. A successful write stores the final patch with the result so it can be drawn when you resume. If Delta is pending, missing, too slow, or fails, OMP keeps its own rows. Use `/delta-refresh` to clear the render cache after a Git or Delta configuration change.

The extension wraps the terminal painters for built-in tool cards, Markdown and assistant replies. It does not replace the tools. Review the painter checks after an OMP upgrade.

## Annotation shortcuts

| Control | Action |
| --- | --- |
| Alt+Shift+A | Open the plain annotation overlay on the latest non-empty assistant reply. |
| Alt+Shift+G | Start annotation threads on the latest assistant reply, or open the menu for an active run. |
| Alt+Shift+D | The pull request for the branch, if `gh pr view` finds one. Otherwise, the commit diff between the merge base with `origin/HEAD` and `HEAD`. |

The local review excludes uncommitted changes. If its patch exceeds 50,000 characters or 20 reviewable files, OMP shows a notice instead of opening the overlay. Open a pull request or annotate a smaller patch. Pull requests use OMP's native pull-request source, not the local supplied patch.

## Annotation threads

Use Alt+Shift+G or `/annotate-threads` to add notes to the latest assistant reply in a saved session. Each note, including a whole-reply note, starts its own branch from that reply. Discuss the note with the main model. Keep changes for the final turn.

The line below **Annotate Text** says **Annotate Threads · Latest assistant reply** when you start threads. Plain annotation shows only **Latest assistant reply** on that line.

| Control | Action |
| --- | --- |
| Alt+Shift+G or `/annotate-threads` during a run | Start or resume a thread, or abandon the run without removing its branches. |
| `d` in an open thread view | Draft a conclusion in the view when no turn runs. |
| `/annotate-threads done` from the main view | Open the current thread and draft its conclusion in the view. |
| **Send conclusions** | Open the thread view in review mode. This choice is available after every thread is done. |

The thread view shows the quote, note, and recorded exchanges. Each recorded exchange shows only the final answer, not tool activity or intermediate text. A done thread also shows its saved conclusion. Older runs start with an empty log; the extension does not copy prior messages from the branch.

Press `r` to open the reply field at the bottom of the thread view. Press Shift+Enter for a new line. Press Enter to send a non-empty reply or Escape to discard the draft. PageUp and PageDown scroll the editor when the text does not fit, or scroll the log otherwise.

Press `a` to annotate the latest agent answer in the thread with the same view as `/annotate`. Add notes to its lines, then choose **Paste annotations into prompt**. The notes go to the agent as one reply in the same thread, as with `r`. If you discard the notes or add none, the thread sends nothing.

The reply and streamed answer appear in the same view, which stays open after the answer. The view shows `working…` during tool use, without tool calls or results. You cannot start another reply until the turn ends. Messages from the normal composer never enter the thread log. A reply reopens a done thread and keeps its previous conclusion until you save a new one.

Use Up, Down, PageUp, PageDown, Home or End to scroll. The view follows the newest text until you scroll up. Press End to follow new text again. Press Escape to close the view. This does not stop the turn or prevent the final answer from entering the log. Use OMP's normal stop key from the main view to stop it.

Select a pending thread to send its first message and see the answer in the thread view. If the thread has no reply yet and you leave its branch, use `/tree` to restore it.

If a turn fails or a tree switch is cancelled, the view shows a notice and stays open.

Press `d` outside the reply field. The view shows `Drafting conclusion…` until the draft is ready. Edit the draft in the view. Press Shift+Enter for a new line, Enter to save a non-empty conclusion, or Escape to cancel. If the draft fails, the error appears in the view and the thread stays open.

The side turn sends the current conversation context to the model provider. The prompt asks the model to use only the quote, note, and thread log. After you save, the next pending thread starts in the same view.

After you save the last conclusion, the same view shows a preview of all conclusions. Use Up, Down, PageUp, PageDown, Home or End to scroll. Press Enter to send the message from the original reply. The view closes after the message is saved and the run is cleared. The main conversation shows the answer.

Press `e` to edit the preview in the view. Press Shift+Enter for a new line, Enter to save the edit, or Escape to discard it.

Press Escape in the preview to return to the thread without sending. The saved thread conclusions do not change. Press Escape again to leave the view. **Send conclusions** stays in the run menu, even when you resume the session.

Outside the terminal interface, choose **Send**, **Edit**, or **Cancel** from the menu. The `done` command uses the host editor there.

## Annotation rendering

`annotate-render/index.ts` changes syntax spans in the terminal annotation overlay. It adds no command.

- **Markdown:** Headings, lists, tasks, quotes, alerts, tables and fenced code draw as formatted text. The overlay hides Markdown markers and link URLs where possible. It still gives each source line a row, so notes refer to the original text.
- **Code-review diffs:** Delta colors non-Markdown files with checkout-local Git settings. OMP keeps the gutter and selection colors. Delta's side-by-side layout and line numbers are off in this overlay. If Delta fails, OMP keeps its own highlighting.

For a Markdown diff, the renderer uses the checkout file to find fences or tables that start above a hunk, if the file still matches the new side. Otherwise it renders per hunk. It always renders the old side per hunk. Subagent worktrees do not change the review checkout.

OMP does not expose a public extension hook for these rows. This extension wraps the `omp.annotationReview` painter and supplies syntax spans through the review model's `sourceSyntax()` method.

## Annotation search and scroll

`annotate-search/index.ts` adds Vim-style controls to the body of the terminal annotation overlay. They do not change note editing or file selection.

| Control | Action |
| --- | --- |
| `/` / `?` | Search forward / backward. Enter confirms the match. Escape restores the starting position. |
| `n` / `N` | Repeat the search in the same / opposite direction. |
| Ctrl+L | Clear the search highlights. |
| Ctrl+D / Ctrl+U | Scroll half a page down / up. |
| Ctrl+F / Ctrl+B | Scroll a page down / up. |
| Ctrl+E / Ctrl+Y | Scroll one row down / up. OMP's external-editor binding takes priority over Ctrl+E by default. |

Search matches literal text in the displayed body of the current file or message. It ignores case unless the query contains an uppercase letter. It previews matches as you type and wraps at the ends. The extension hooks the review model's `key()` and `frame()` methods through the same terminal painter that the rendering extension uses.

## Replies held for stop hooks

`evidence-guard/index.ts` holds a final reply until omp's stop hooks finish. If the hooks request another attempt, the conversation pane does not show that reply. Hook warnings stay in the activity pane.

- A final reply does not stream. It shows complete when omp can stop.
- Text before a tool call shows when the tool call starts. A reply that you stop with Escape, or that fails, shows at once.
- A reply also shows when the run pauses for background work, without a guard check.
- The same gate applies to the evidence guard and to other stop hooks, including the comment policy.
- `config.yml` sets `extensionRenderers.assistantText: true`, because the gate needs it.
- When you resume or switch branches, the gate uses the saved `session-stop-continuation` entries to hide those replies again. The session, `/export` and the model context keep the original text.

## Verification

Run these checks with the installed OMP 19.4.9 executable and Delta 0.18.2. Re-run them after an upgrade. The host checks load the actual terminal painters or extension APIs without sending a model request.

```sh
for check in test/verify.ts annotate-render/test/verify.ts annotate-search/test/verify.ts delta-diffs/test/verify.ts annotate-threads/test/verify.ts; do
  omp --no-extensions --trusted-extension "$HOME/.omp/agent/extensions/$check" \
    --no-session --no-skills --no-rules --no-context-files --no-lsp --no-title --mode rpc </dev/null || exit
done
bun test "$HOME/.omp/agent/extensions/delta-diffs/test/cache.test.ts"
```

The split and shortcut check prints `Annotation shortcut and conversation split verification passed.` The host reports a failed session check as `extension_error`.

To test the terminal display in a separate OMP instance with an empty `PI_CODING_AGENT_DIR`, set `OMP_SKIP_SETUP=1`. Without it, OMP opens its first-run setup wizard. A key sent to the wizard can start a provider login and open the OpenAI sign-in page in your browser.

```sh
directory=$(mktemp -d)
env OMP_SKIP_SETUP=1 PI_CODING_AGENT_DIR="$directory" omp --no-extensions \
  -e "$HOME/.omp/agent/extensions/annotate-threads/index.ts" --offline
```
