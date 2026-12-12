# ADR 010: Channel drafts go through the owner's own Wechatsync, one confirmed channel at a time

**Status:** Accepted. Behaviour and acceptance are in [20 运营 · 跨平台草稿](../20-operations.md#跨平台草稿知乎掘金小红书长文).

The Owner wants a finished article in the Juejin, Zhihu and Xiaohongshu long-form draft boxes without retyping it. Those platforms have no draft API we can hold credentials for; the only working path is a browser where he is already signed in. That puts his platform sessions one step away from the daemon, so the boundary has to be written down.

## Decision

- **Who holds the sessions.** The Owner installs the Wechatsync extension and `@wechatsync/cli` himself, signs in with his own browser profile and pairs them. The daemon only learns the CLI's absolute path from `PERPETUA_WECHATSYNC_BIN`. Nothing installs, updates or configures the extension or CLI, and no cookie, token or browser profile enters Perpetua's database, the secretary or a writer session.
- **What the CLI is given.** Each run gets a private temporary folder holding `article.md` and copies of the article's own pictures, never the article folder. The child process sees only an allow-listed environment (path, home, locale, temp and Wechatsync's own settings), so daemon tokens and model keys stay out. A picture reference that would make the CLI read a real image outside that folder, even inside a code example, stops the save.
- **Who starts a run.** Only the Owner's confirmation on the article page, for one channel, bound to the revision and a digest of the title, Markdown and pictures. The secretary may point him at the article but cannot start a save. The CLI is always run with `--json` and never with `--publish`; a receipt counts only if it says `draftOnly` for that channel.
- **When the result is unclear.** The attempt is recorded before the CLI runs. Without a matching draft receipt it stays 「结果待核对」 and blocks another run for that channel until the Owner records 「确认已存」 or 「确认未存」. Nothing retries on its own.
- **What it does not touch.** The WeChat layout, upload, publication state and ticket status are unchanged by a channel draft.

## Why not

- *Storing platform cookies or tokens in Perpetua* would make the daemon a credential store for accounts it has no API contract with, and any agent with daemon access could post as him.
- *Letting the secretary start saves from conversation* conflicts with his rule that a public-facing action is his explicit decision; a draft box is private, but the account and the content still need his look.
- *Bundling or patching Wechatsync* would copy GPL-3.0 code into the repository and make us responsible for its platform adapters. A separately installed tool he chose keeps that line clear.
- *Retrying after a lost receipt* risks a second draft on the platform; the platform's draft box is the only place that knows.

## Verify

`test/operations.test.mjs` runs a stand-in CLI: the environment does not carry daemon secrets, the CLI sees a private package with only the article's pictures, a stale preview is refused, a repeat confirmation does not run again, a lost receipt stays pending until reconciled, code examples that point outside the package are refused and the WeChat publication view is unchanged. `test/owner-dashboard.test.mjs` checks nothing is posted before confirmation. Real-account acceptance is the checklist in 20 运营; the stand-in does not replace it.
