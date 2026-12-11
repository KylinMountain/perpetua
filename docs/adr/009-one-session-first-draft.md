# ADR 009: A first draft is written, self-reviewed, revised and laid out in one session

**Status:** Accepted. Supersedes the first-draft part of [ADR 008](008-wechat-layout-on-demand.md); revisions and on-demand layout there still apply.

The Owner wants an article straight from his words: one writer session, no topic questions, no separate review turn before he reads it.

## Decision

- **Brief.** The secretary passes his message verbatim as `--note`; a title or angle goes in only when he said one. The first-draft prompt carries his words, the links or research tickets, and one line: write with the writing skill, review it with the review skill, revise, then lay it out. It asks for `final.md` in the article folder and nothing else (no JSON reply, no source or verification rules). Editor instructions and memories are appended only when they exist.
- **Handoff.** The draft goes to the Owner as `writer_handoff`; no independent reviewer runs unless he chooses 「安排独立审稿」. The title comes from the JSON reply when there is one, otherwise from the article's first `#` heading outside code; the draft ticket takes that title.
- **Push.** 「推到公众号草稿箱」 needs `final.md`, a current layout and matching frozen research reports; saved source text in `sources/` is not required. If the layout is missing, 「准备公众号排版」 still renders it locally. Pushing still needs his decision and only fills the 草稿箱.
- **Retries.** A rewrite folder keeps the article's name with an increasing number (`…-retry-1`, `…-retry-2`); numbers are never reused, so each attempt keeps its own writer operation id. An empty earlier folder is removed after the retry is recorded.
- **Staging.** DSH writer staging under `/private/tmp` is used only for article folders under macOS-protected folders (Documents, Desktop, Downloads, iCloud Drive), after resolving links and ignoring case.

## Why not

Keeping an independent review before he sees the first draft doubled the wait and asked him nothing he needed to decide. Requiring source text before push blocked drafts whose writing skill read the links but kept no copy; the independent review, when he asks for it, still needs that text.

## Verify

`test/operations.test.mjs`: first-draft prompt carries only his words and links; heading title and ticket retitle; link draft offered for push without `sources/`; retry folder numbering. `test/writer-staging.test.mjs`: staging only for protected folders. Through the control server: send a link with 「写这篇」, confirm one writer turn, a 「写好了」 report with the push option, and an upload to the 草稿箱 after choosing it.
