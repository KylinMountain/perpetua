# Perpetua user acceptance before enabling Pika

Run on the actual Workbench, existing DSH client, and an isolated test project. Use one recognizable marker per case. A code-level fixture is useful regression evidence, not the result of this acceptance run. Do not manually move a failed ticket forward to claim the automatic path passed.

## What to collect for each action

Record the channel and owner message, its one work ticket, department, expected project folder and visible DSH workspace, native session and turn, actual agent reply, actual files or report, and the Workbench ticket timeline. For a handoff, keep separate **admitted**, **dispatched**, **native execution started**, and **verified result adopted** evidence. Include the expected effect, current version and whether cancellation was requested or confirmed. Photograph or quote only your disposable test material. A tool error, queued card, or local file alone is not a verified receipt.

| Case | As the owner | Pass condition, including negative controls |
| --- | --- | --- |
| Message → work | Submit a marked request in the Workbench and independently through the configured private Feishu channel. Repeat delivery of the same message; send status while long work is running. | One ticket and one first attempt; correct routing; immediate status or a clear wait reason; exactly one final reply on the expected channel. No duplicate after transport reconnect. |
| Same owner message, two interpretations | On isolated Lab and editorial projects, authorize one research or writing ticket in normal language. In the controlled run, interrupt between domain acceptance and acknowledgement, then let the contextual agent restate the tool call. Repeat with a deliberate second owner message. | Same original operation, ticket, work scope and receipt; no second job, provider attempt, or material change. A genuinely new message can open its own ticket. If interrupted before acceptance, recover only the saved scope and refuse a stale project or source version. |
| Write → review | Send a public example link and a required headline to the secretary. Open the test workspace in DSH, view the writer's final reply and compare the actual Markdown and layout. Do not click Retry. Open the reviewer session once it appears. | Correct workspace and headline; exact writer reply advances the same ticket automatically. Distinct reviewer gets current Markdown and allowed sources, not render HTML. Check the reviewer's final native reply against the saved review. Provider completion after a wait timeout is adopted once; a second unrelated real user prompt cannot certify the first. |
| Modify → approve → draft box | Ask for two named changes and a new test cover, inspect the manuscript version and approve only that version for draft-box upload. Before approval try uploading from the previous review/card. | Revision and worker reply belong to the same ticket; changes are visible; old approval refuses. Current approved upload creates or updates exactly one matching draft in the designated WeChat draft box. Verify its current content and returned media ID in WeChat. Do not publish publicly or click “Confirm published.” If acknowledgement goes missing, no duplicate upload occurs. Use an explicitly approved test target; otherwise record “not verified.” |
| Cancel | Cancel separate synthetic work before dispatch and after observed native launch; repeat the command and try an old attempt number. | No prelaunch native work. In-flight cancellation does not claim stop prematurely. After proof of stop, ticket, attempt, native state and history agree; no review, upload or commit happens afterwards. Repeating cancellation does not re-dispatch or duplicate an event. |
| Idea → research → writing | Ask the secretary to save an idea, then separately authorize one attempt, with two synthetic evidence excerpts. In DSH compare its original research response with the recorded report. Ask for a post based only on that report. Try the handoff before completion and with an old report version. | Capture alone does not start work. One research session, a validated report for that turn, and one linked editorial ticket carrying the exact version and original permitted sources. Unknown or stale reports cannot launch writing as if verified. |
| Project change → revision → accepted | In a no-remote disposable repository, ask for one exact file. Compare the native reply, real Git status and Workbench diff. Request a revision in the same ticket, then accept. | Correct workspace and attempt-to-session association; exact two output versions and changed files. In Review is not Done; acceptance moves it to Done once. No push, PR, or change in another directory. |

Treat each case as Passed, Failed, or Blocked, with one concrete observation. Keep old failures intact and validate fixes with new markers and tickets.

## System regressions from historical PRs

Run `pnpm build && node --test test/system-regression.test.mjs` to rerun the system tier. The file is included in the existing Core P1 job through `pnpm test`; it is not another required CI check. Each case starts the production CLI on an ephemeral loopback port and uses the Workbench HTTP contract, real SQLite, and real scheduled observers. Only the model executable and its quota response are scripted. The fixture never reads production credentials or sends to Feishu or WeChat.

| Historical PRs | Automated system assertion |
| --- | --- |
| #127 (archive intake), #112 and #121 (review inputs and recovery) | An older saved source appears in the archive without a scheduled topic round. A no-link oral brief writes a real Markdown file, exposes only Markdown and approved sources to the scripted independent reviewer, and does not run the writer or reviewer again when the same admission is replayed across restart. |
| #124 and #126 (secretary identity and safe recovery) | A repeated message ID still resolves to one captured idea and one reply after restart; different text on that ID is refused. |
| #124 and #125 (Lab execution and report handling) | Capturing an idea starts no exploration. Explicit research files a report; replay after daemon restart does not spend a second call or run a second reviewer. |
| #124 (shared execution and department hand-back) | A real Engineering output file is visible before Owner review. Restart and replay retain the same ticket and attempt rather than reporting accepted or doing the work again. |

The next system cases are **not covered by this suite yet**. Keep the current narrower tests, then transfer each to the system tier without making a known bug look like a pass:

- **#108, #112, #121, #128, and #132:** supply exact native terminal evidence, a late reply, and an unrelated-turn negative control. A verified ended review with no report must release the directory without accepting the draft (#128). The equivalent writer case still needs #132; test the writer's missing deliverable and a second queued draft as separate observations. These require a native protocol fixture, not the scripted Claude adapter used above.
- **#55, #124, and #126:** replay a Feishu envelope and lose its outbound acknowledgment. Check channel/thread identity and no duplicate send. Run transport simulation separately from live Feishu acceptance.
- **#106, #121, and #127:** reject a stale publication/revision approval and do not upload when the owner only asks to edit. Check the design with an explicitly approved test draft box for live acceptance.
- **#124:** extend the Lab case through the current research report's transfer to editorial and reject a stale report. Extend Engineering through an actual revision and the explicit Owner-acceptance step.

Track these and the real-client runs in [#134](https://github.com/KylinMountain/perpetua/issues/134). A scripted model is not evidence that a real model interprets arbitrary language the same way, and an HTTP test is not a browser or native-app UI test.


### Blocked secretary / independent Web intake (#131)

From the same Web chat, hold A at its native reply, then ask in plain language to open a clearly separate engineering ticket B. Verify B's exact source message and one accepted ticket before A returns. While A is still held, send C that depends on A; C remains queued, cannot change an existing ticket or use past approvals, and continues after A settles. Restart after B's ticket is committed but before its reply: the original B receipt must be reused, with no extra dispatch or guessed reply destination. The system regression uses a scripted local provider and an isolated auth token/database; it does not establish live DSH or Feishu behavior. An attached or context-dependent request, missing project authority, or provider limit can still require waiting.


### A detached independent intake cannot stop another conversation

When an independent DSH turn B loses its result without a department acceptance, verify only B shows “needs reconciliation,” and its exact native attempt remains unknown even if the desktop appears idle. Once the primary turn A returns, an independent ticket C in the same Web conversation can use the one spare coordinator mailbox. A linked follow-up still waits, and exhausting both side mailboxes must not block an authorized message in a different channel/thread through the normal coordinator. A late exact terminal updates only B's attempt; it cannot replay B or claim a ticket that does not exist. A frozen engineering intent whose authorization expires during placement creates no ticket unless the underlying domain acceptance had already committed.
