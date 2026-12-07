# Conversation split

User-level Pi TypeScript extension for OMP's row-rendered interactive TUI. Installed as `~/.omp/agent/extensions/conversation-split.ts`; OMP discovers it automatically on the next launch. Restart OMP and resume your session to load it. No config changes or dependency installation are required.

The split starts open on launch and when creating a new session, provided the terminal has at least 40 columns. You can still close it with Alt+Shift+M or `/conversation-split`. It initially creates equal-width panes separated by a draggable vertical divider:

- Left: tool calls/results, errors, custom messages, and other non-conversation output, in transcript order. While thinking is hidden, its `✻ Thinking` pulse stays here.
- Right: user messages, assistant text, `ask` calls (the context a form gives before its first question, then the recorded answers) and, when thinking is shown, the assistant's thinking traces, including live streaming updates, in conversation order, with the existing editor and status area directly under them. These are hidden from the left while the split is open.

Closing the split restores the normal full-width transcript and native terminal scrollback. This is display-only: persisted session messages and provider context are unchanged.

| Control | Action |
| --- | --- |
| Alt+Shift+M | Toggle the split |
| `/conversation-split` | Toggle using a slash command |
| Left-click and drag the divider | Resize the activity and conversation panes |
| Mouse wheel / trackpad over a pane | Scroll only the pane under the pointer |
| Alt+PageUp / Alt+PageDown | Scroll conversation history / toward the live tail |
| Alt+Shift+PageUp / Alt+Shift+PageDown | Scroll activity history / toward the live tail |

While split, scroll with the wheel/trackpad over the pane you want to browse, or use its pane-scrolling keys. Each pane keeps a separate scroll offset, and scrolling either leaves the other unchanged. Both are bounded views of the retained semantic transcript; native terminal scrollback is rebuilt when you close the split. The editor stays under the conversation pane while browsing history. Hold Shift while dragging for native text selection. Existing tool expansion controls still apply. Opening requires at least 40 terminal columns.

Drag the `│` separator with the left mouse button to resize both panes live; release to finish. Each pane keeps at least 20 columns when the terminal has room (the minimum adapts in smaller terminals). The chosen proportion survives terminal resizing and closing/reopening the split during the current OMP run; it is not saved across restarts. Wheel hit-testing follows the moved divider. Ordinary pane clicks, modified clicks, and native Shift-drag selection do not resize it; overlays retain pointer ownership.

## Compatibility and verification

Verified against the installed OMP **18.12.6** executable using a real PTY and an emulated terminal screen: resumed conversations, exact-once pane placement, tool/thinking order, hotkey and command toggles, 60/118/160-column resizes, long-history independent scrolling, live partial/final assistant updates, toggling during streaming, component metadata rerenders, and unchanged persisted message contents. Synthetic streaming components exercised the actual production renderer without making model requests.

Independent wheel up/down, keyboard scrolling, horizontal-wheel/divider/release handling, and overlay mouse ownership were verified in the real executable with long histories and with OMP's own mouse capture both enabled and disabled. Closing the split restores that original mouse-capture preference.

Draggable-divider verification on OMP **18.13.1** used the real executable in a PTY: live press/motion/release, final release position, minimum-width bounds, secondary/modified/off-divider gestures, lost-release recovery, keyboard cancellation, 160→120→40→160-column resizing, proportion retention across toggles, independent wheel scrolling against the moved boundary, overlay ownership, and absence of mouse-report text in the editor. Delta diffs reflowed in both resized panes.

OMP currently exposes no public extension API for transcript routing or side-by-side root layouts. The extension therefore adapts `Composer` frame methods, `TranscriptContainer.renderTail`, `AssistantMessageComponent.updateContent`, and TUI mouse-provider/input-listener registration, scoped to its owning TUI. Recheck compatibility after upgrading OMP. RPC/headless and native semantic terminal surfaces are not supported by this panel.

## Delta diffs

`~/.omp/agent/extensions/delta-diffs/index.ts` is a separate, auto-discovered extension. Restart OMP to activate it. It runs the installed `delta` executable with your Git configuration at the width available to each diff; it does not imitate Delta with OMP theme colors. Paging and terminal probing are disabled, and backgrounds use spaces so Delta never erases the card rails OMP draws after a row. Git configuration is not modified.

OMP 19.2 has no extension hook for built-in tool bodies or Markdown code blocks, so the extension wraps OMP's terminal painters (`@oh-my-pi/pi-tui/term/paint`): the `omp.tool.*` tool-card painter, the generic `md` painter and the assistant-reply painter. The host draws a copy of each block with a one-cell placeholder where the diff goes, and Delta's rows replace that placeholder row. No tool is re-registered, so tools, their results and everything the model sees are unchanged.

Coverage: edit/apply-patch previews and results (including multiple files), write before/after diffs, bash output and read cells that contain a patch, and Markdown diff/patch fences in replies and other Markdown blocks. Card headers, errors and diagnostics remain. Row limits follow the native cards: edit and write results show 40 Delta rows, previews the last 12 (20 expanded), bash output the last 20, read cells the first 12; expand a card to see all rows. Write snapshots are captured only when the local before/after contents are available; new write results keep their patch in display metadata (without altering model-facing result text), so resumed sessions draw them again, including writes recorded by the 18.x version of this extension.

Not covered: the code-review annotation overlay (OMP 19.2 removed its row-renderer hook and draws rows privately; see [Annotation rendering](#annotation-rendering)), other tools' outputs (eval, grouped reads, ast-edit), `!` shell runs, Tern's native view and custom tool renderers. The interactive Git/staging viewer is deliberately unchanged.

Use `/delta-refresh` after changing Delta/Git styling: it clears the rendering cache and repaints the diffs OMP still draws (whether rows already in terminal scrollback are replayed was not checked). The extension includes the pinned `marked` lexer dependency because OMP's lexer expands tabs before rendering; Delta must receive the original tabs. Rerun `delta-diffs/test/verify.ts` with the command in its header after upgrading OMP.

Verified with OMP **19.2.0** and Delta **0.18.2**: `test/verify.ts` paints real host nodes through the installed painters and checks direct Delta ANSI parity at 40/80/120/180 columns; compact hunks and snapshots; top-level, list and blockquote fences in `md` blocks and replies at 40/80/120 columns, quoted fences, open (streaming) fences; edit results with diagnostics, multi-file previews with per-file errors, collapsed and preview row limits; partial, binary, combined and mixed bash output; anchored read output; write previews and results through the extension's own `tool_call`/`tool_result` handlers; `/delta-refresh` repainting with repository-local styling; explicit rendering failures; reinstalling without double wrapping. In a real PTY: no load warning at startup, `/delta-refresh` ran, and a resumed session drew its edit and historical write cards with Delta. Markdown fences were verified through the painters only, not in a live model reply.

## Annotation rendering

`~/.omp/agent/extensions/annotate-render/index.ts` is a separate, auto-discovered extension that changes how the `/annotate` overlay draws its lines. It adds no command. Restart OMP to activate it.

- Markdown (replies and session messages via `last`/`session`, typed text, `.md`/`.markdown`/`.mdx` files, and Markdown files in code-review diffs) is rendered in the style of render-markdown.nvim: heading markers, emphasis markers, link URLs and code-span backticks are hidden; bullets, task boxes, quote bars and GitHub alerts are drawn; tables are column-aligned; fenced code is highlighted in its language between rules.
- Other files in code-review diffs are colored by the installed `delta` (`--color-only`) with your Git configuration, including repository-local settings: its syntax theme and word-level emphasis. The overlay's own gutter, cursor and add/remove tint stay, so Delta's line-numbers and side-by-side settings are forced off for this view and its line background is dropped.

Each source line still occupies its own row, so notes, quotes and the prompt `/annotate` builds are unchanged: lines cannot be hidden (fences show as rules, a table's `|---|` row as `├─┼─┤`) and prose is not reflowed. In diffs, the new side renders from the checkout file when it still matches the diff, so fences and tables opened above a hunk are recognized; otherwise, and always for the old side, each hunk renders on its own. If `delta` is missing or fails, OMP's own highlighting is kept. Tern's native view is unchanged.

OMP 19.3 has no extension hook for these rows. The extension wraps the `omp.annotationReview` terminal painter and replaces the review model's `sourceSyntax()` (per-line spans), so it fails to load with an explicit error if OMP renames that painter. Rerun `annotate-render/test/verify.ts` with the command in its header after upgrading OMP.

Verified with OMP **19.3.0** and Delta **0.18.2**: `test/verify.ts` mounts OMP's own overlay through `showTextReviewOverlay`/`showCodeReviewOverlay` and paints it with the installed painters. It checks Markdown rows (headings, setext, emphasis and links across lines, hard breaks, nested and task lists, quotes and alerts, aligned tables, closed and unclosed fences, rules, HTML) and that every source line keeps one row; replies rendered with their source lines intact; non-Markdown files and never-painted (Tern) models keeping OMP's spans; Delta rows aligned to diff rows under repository `line-numbers`/`side-by-side`/color settings; Markdown diffs with a fence opened above the hunk; stale checkouts; a missing `delta`; reinstalling without double wrapping.

## Hide interrupted replies

`~/.omp/agent/extensions/hide-interrupted-replies.ts` hides text from the main agent's replies that TTSR interrupts in the interactive TUI when `ttsr.contextMode` is `discard`. It leaves the rule notice and the rewrite visible. Normal replies, passive rule reminders and replies interrupted with Esc are unchanged.

OMP discovers the extension on launch. `config.yml` sets `extensionRenderers.assistantText: true` to let the renderer run. This setting turns off the smooth-streaming typing reveal for all replies. The extension does not change the session, `/export` or the model context. It does not hide drafts from previous OMP runs.

After an OMP upgrade, recheck the `TTSR matched rule(s):` abort-reason text and the `ttsr.contextMode` setting ID.

Verified with OMP **19.4.8** in a real PTY: a TTSR interrupt removed the visible draft after the retry, while a normal reply, a passive tool reminder and a reply interrupted with Esc kept their text.
