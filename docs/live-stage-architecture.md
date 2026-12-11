# Live Stage architecture

OfficeDex previews real content while an agent is generating an Office file. The
stage never edits or saves the eventual artifact. OfficeCLI's `agent-bridge` and
the paragraph-draft tool are generation inputs; the final file is registered by
Host and opened in its own editable Kit session.

## Data flow

| Suite | Shell input and draft | Native preview |
| --- | --- | --- |
| Presentation | Outline and sanitized SVG slides; page count comes from the outline or slide stream. | The slide writer chooses a full, compressed or immediate draw. A replacement uses the static cover acknowledgment before clearing a page. |
| Workbook | Workbook metadata, headers and row/region events; the draft shows the received table content. | A scratch workbook queues regions per sheet. Selecting a sheet pauses the camera without stopping writes to other sheets. |
| Document | `doc_block` events or stable blocks projected from the paragraph-draft tool. | A scratch Writer session applies blocks by ID at their ordered anchors. Replacements and a late title retain their position. |

## Lifecycle

1. Research shows a skeleton. When the suite is known, a hidden scratch iframe
   may open. The first real content replaces the skeleton with a draft.
2. A confirmed native write brings the scratch editor forward. The iframe
   container remains `inert` and busy; navigation outside it is read-only.
3. Isolated frame failures receive one retry. A lost session shows the retained
   draft and tries a single recovery. The replacement scratch session is checked
   before replay; unsuccessful recovery leaves the draft visible. Cancel stops
   further writes and retains received content.
4. After completion, the draft or live stage remains while the artifact opens.
   The final iframe starts hidden and locked. The editor reports a first paint
   opportunity after Kit confirms content readiness. The adapter attempts to
   restore the live camera before revealing the final editor, then disposes of
   the scratch session. The 10-second timeout only changes the status text.

Pause/resume applies to the camera, not the generation or the writer. Reduced
motion skips gradual drawing and fades. Background tabs pause decorative motion.
PPT page and Excel sheet/cell restoration are covered in Electron; precise
long-document positioning and nontrivial Excel viewports need broader device
coverage. Trace data is local to the renderer and test harness.

The preview does not provide editable draft inputs or a guarantee of offline
generation. Replay across a runtime reconnect, richer streaming frames and visual
parity against final artifacts are separate milestones.

## Style consistency exceptions

The writers consume the runtime metadata tokens. Theme and number-format
values are not duplicated in OfficeDex.

| Surface | Live-stage exception |
| --- | --- |
| Writer lists | The scratch Writer does not register the named `ListParagraph` style. It uses native numbering or bullets and applies the supplied text style and indentation directly. The final DOCX retains its named style. |
| Writer page and script-specific fonts | The scratch document keeps its existing page geometry and font fallback. It applies the token's main font without changing the page preset or East Asian run properties. |
| Writer callouts and tables | The stage applies text and caption tokens but uses Kit's native table appearance and omits callout paragraph borders and fills. The final DOCX contains the complete OOXML decoration. |
| Sheet layout | The live stage estimates widths before it has all rows and cannot reproduce the final workbook's value-dependent width calculations until handoff. |
