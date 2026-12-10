# Sanitized workflow replay cases

A case has a stable `caseId`, `provenance`, `inputs`, `observed` state, explicit not-reached stages and limitations.
The manifest describes what was observed, including misbehaviors. Separately state what the regression should enforce.
Do not turn an observed incorrect status into the expected result.

The Mac Web archive case was captured through the normal authenticated Web API, not by clicking in the rendered UI.
Its owner list and read-only status questions are retained. The selected row and public source are retained; private write wording is summarized.
Replay seeds the other archive rows with dummy records and scripts both agents. The writer shim expresses the measured
completion/no-delivery categories without copying raw prompt/output, native identifiers, auth or file content. Mock timing,
generated IDs, and example sources are not claims about the Mac. Replaying this case never calls a model, Feishu or WeChat.
The status question exercises the real lookup and ticket status tools without mutation. Its scripted answer follows those
canonical facts; the contradictory Mac wording and timing are evidence, not expected behavior or model-quality coverage.
Exact native DSH wire/journal fixtures are separate: a headless scripted process does not certify Desktop receipt framing.

Add one case per independently observed workflow; use aliases, exact scoped evidence, and synthetic inputs labeled as
such. For Lab→editorial include the committed report/draft linkage, for Engineering→QA the same ticket and explicit
acceptance/review transition, and for revisions/WeChat draft-box the exact revised source and separately authorized upload
receipt. Until those stages have genuine samples, existing local fixture tests cover contracts only.
