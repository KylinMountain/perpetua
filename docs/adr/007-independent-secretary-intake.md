# ADR 007: Keep independent owner intake out of the blocked conversation

**Status:** Accepted for the limited path in [#131](https://github.com/KylinMountain/perpetua/issues/131).

## Context

Web and Feishu durably admit messages without waiting for the secretary to answer. One unresolved native secretary turn can nevertheless block unrelated instructions in the same Web conversation. Removing the in-process lock would make concurrent turns share the same native session, context and tool mailbox. Splitting only by channel would not address this case.

## Decision

Keep the ordered conversation and its native session. While a prior operation is running or awaiting reconciliation, the existing daemon can activate **one** fresh coordinator. It gets one bound owner message and completed context and IDs of unresolved earlier messages from that exact conversation. The same configured agent interprets natural language; there is no phrase matching or alternate model. The coordinator has a different workspace, native session and tool mailbox. Its call uses the ordinary secretary budget and provider gate.

Only authorized new engineering work or a direct-material editorial brief or first standalone Lab research on an explicitly identified existing idea can advance in this lane. Commands that change or continue existing work, use conversational selections, or approve an action are not available. The original owner message and existing typed domain checks still control idempotency, project version and authorization. A contextual progress question can use the same conversation’s confirmed ticket IDs to read live status locally. The coordinator answers only from an exact read receipt or a matching domain acceptance. It returns an action-free turn to ordinary conversation order if no answer was obtained. Timeout or generic desktop idle is not proof of a native exit. A detached attempt durably holds its original message before probing the journal; an archive error retains the exact attempt and cannot block other scopes. A settled hold with a recorded write intent but no confirmed department ticket answers the original message once in Web or Feishu without replaying that intent. A progress question did not ask for a new ticket and must not be answered as though it did. A later accepted domain receipt can correct the owner view and an unclaimed reply, but cannot resend a reply Feishu already claimed with the original message ID. A detached attempt fences only its original message, native session and mailbox; an independent request may use one separate spare mailbox, not a growing pool. When both mailboxes are held, the normal coordinator still serves other authenticated conversations; same-conversation requests that might depend on the held turn wait for proof. A frozen engineering tool request is not acceptance: authority is rechecked in the first domain transaction after placement, while exact accepted work remains recoverable. Restart first reconciles the original operation; it must neither replay an uncertain turn nor replace a known department receipt.

This does not add a scheduler, infer independence from channel alone, switch providers, or promise parallelism when the same provider already enforces a limit. It does not enable speculative approvals, attachment-based intake, or same-directory business execution.

## Verification

See [the #131 acceptance steps](../pika-user-acceptance.md#blocked-secretary--independent-web-intake-131). The local system regression uses the actual daemon and authenticated Web route with a scripted provider. Live DSH and Feishu results have separate acceptance.
