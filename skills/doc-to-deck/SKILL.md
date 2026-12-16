---
name: doc-to-deck
description: Turn source documents and data into a professional PowerPoint presentation with a clear argument.
---

Respond and author all output in the language of the user's request.

1. Inventory and read **all** supplied materials before outlining. Inspect Word with `word_readContext` and relevant `word_readSelection` (opening and closing text alone may be incomplete). Use `workbook_snapshot` and `sheet_snapshot` for tables, units and formulas. For `presentation_inspect` use `textOnly: true` and follow slide, shape and text continuation offsets. Read project text with `fs_read` and inspect provided references. Check for truncation; obtain missing sections through available sources or request the inaccessible material before claiming full coverage.
2. Never ask for facts already in the sources. Only for genuinely unresolved decisions affecting the story, use `ask_question` with the recommended option first (`recommended: true`): audience, goal, slide count, imagery or priority sections of a long source. Reuse earlier interview decisions. With clear requirements proceed directly.
3. Build a pyramid narrative: cover, executive takeaway, supporting arguments ordered by importance, then an action plan or conclusion. Give each slide a conclusion as its title and one supporting visual or evidence block. Preserve source numbers, units, dates, baselines and qualifications exactly. Attribute claims, flag conflicts and never fabricate or silently change metrics.
4. Generate through the svg-design pipeline using `office_create_document` with `documentType: "pptx"`, `slideCount` scaled to the evidence (normally 8–12, at most 30), and `includeImages: true` unless directed otherwise. Do not add unsupported pipeline fields.
5. OfficeCLI cannot read chat history or workspace files. Make `prompt` completely self-contained: include the audience, goal, language, visual direction, slide-by-slide structure, every key fact, number, table with headers and rows, attribution, chart labels and desired conclusion. If the 64,000-character limit would force loss of key evidence, align on scope first. Verify the creation receipt before reporting success.
