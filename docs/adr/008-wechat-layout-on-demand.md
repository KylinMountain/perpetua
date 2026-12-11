# ADR 008: WeChat layout is an on-demand export

**Status:** Accepted. First drafts are superseded by [ADR 009](009-one-session-first-draft.md): the writer session lays out its own first draft.

Preparing HTML, drawing optional illustrations and checking the mobile layout were delaying an otherwise readable draft. The DSH receipt must confirm delivery of Markdown, not that a visual export exists.

- Writer and revision turns hand off `final.md` and the editorial evidence. Review remains optional and reads only the source package.
- The article's ordinary read endpoint does not render. An explicit layout preview or preparation request runs the bundled minimal renderer locally, without a model. Existing usable layouts are retained; new layouts carry the source Markdown digest so an edit cannot reuse old output even when timestamps are preserved.
- Preparing layout never authorizes upload. An upload still needs a separate owner decision bound to the staged bytes and channel account. A confirmed late writer receipt can reconcile a Markdown-only handoff; an uncertain attempt cannot be treated as finished just because a file exists.

Keeping render inside the writing skill (even as a separate invocation) still delays the handoff. Making every article read render would spend time without a layout request.

Acceptance: exercise the Markdown-only handoff, authenticated layout preview, and explicit draft-box decision through the control server; replay exact DSH completion with and without legacy layout. Check edited Markdown invalidates rendered output and does not trigger upload.
