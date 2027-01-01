# dsh-hozo-attention

DSH host plugin: forwards `session/event` turn ends and approval-like tool calls to a local hozo hook server.

## Settings file location

Plugin settings live in `$DSH_HOME/hozo-attention.json` when `DSH_HOME` is non-empty, otherwise `~/.dsh/hozo-attention.json` (the same resolution used by Hozo's `dshHome()`, `installDshPlugin`, and the read-only capability matrix). `approvals`, `questions`, and `replies` are separate strict-boolean opt-ins (default off; installation never enables them).

## Compatibility

Keeps the previously declared DSH 0.2.2-rc.5 lower bound and adds the **0.4.x** line (`engines.dsh: >=0.2.2-rc.5 <0.5.0-0`); the current verification baseline is 0.4.0-rc.1. The upper bound deliberately excludes 0.5 prereleases too, because DSH checks this range before loading. A new DSH line needs a compatibility check before widening it. The plugin uses the public Host contracts `session/event`, `approval/request`, `user-questions/request`, `ctx.sessions.get`, and `ctx.sessionController.prompt`; it does not import DSH internals.

In DSH 0.4, blocking `user-questions/request` asks carry a Host `timeout`, while only timed asks carry `wait`. The plugin claims blocking asks (no `wait`) and leaves timed asks to DSH's native UI.

- Reads `~/.hozo/hook.json` (written by `pnpm attention start` / `pnpm attention daemon`; the installed app starts it automatically. Legacy `pnpm attention serve` also writes it, but is hook-only: it does not wire the approval/question decision broker or the reply endpoints below, and its hook.json omits `dsh_reply_next_url` / `dsh_reply_ack_url`).
- Posts to `dsh_url` with a bearer token.
- No-op when hozo is not running.

> Approval/question answering requires `pnpm attention start` or the installed Hozo app. Standalone `pnpm attention ui` and legacy `pnpm attention serve` do not share a live decision broker, so those prompts fall back to DSH's native UI.

Install (documented DSH flow):

```sh
dsh plugin --profile <profile> add <path-to-this-directory>
```

The plugin declares `inject = ['sessions']` and uses the public `session/event` feed.

## Approval answering (opt-in)

Set `"approvals": true` in `$DSH_HOME/hozo-attention.json` (or `~/.dsh/hozo-attention.json` when `DSH_HOME` is unset/blank) to let Hozo answer DSH `approval/request` prompts (允许一次 / 拒绝). It is off by default; Hozo's hook server is called at `dsh_approval_url` (fallback: `dsh_url` + `/approval`). Requests excluded by `excludeCwd` / `excludeSessionIds` are passed through via `next()`.


Note: the answerer registers with `prepend: true` so it runs before DSH Web's `api-remotes` approval listener when `approvals: true`. Without the opt-in it immediately calls `next()`. The server owns the deadline timer and records a timeout as `resolution.status=timeout` with outcome `unavailable`; the caller-supplied `signal` always cancels (never timeout). A client fallback abort 5s after the deadline only guards an unresponsive server.

## User-question answering (opt-in)

Set `"questions": true` in `$DSH_HOME/hozo-attention.json` (or `~/.dsh/hozo-attention.json` when `DSH_HOME` is unset/blank) to let Hozo answer blocking DSH `ask_user_question` prompts through the real `user-questions/request` waterfall. `questions` is separate from `approvals` and off by default. Example:

```json
{ "excludeCwd": [], "excludeSessionIds": [], "approvals": true, "questions": true }
```

- The plugin registers a `prepend: true` listener for `user-questions/request` and only claims a request when `questions` is enabled, the request is blocking (`wait === undefined`), `request.agent.session` exists, the session/cwd is not excluded, and no question carries an `approval` or `plan-review` intent. Timed asks (`wait` present) and those intents always call `next()`, so DSH's native UI keeps them.
- It POSTs `{ kind: 'question_request', request_id, session_id, agent_id, questions, timeout_ms }` to `dsh_question_url` (fallback: `dsh_approval_url` → `/hook/dsh/question`, then `dsh_url` → `/hook/dsh/question`), using the same bearer token as the other DSH hooks.
- Pending questions appear in the Hozo inbox/UI as radio (single-select) / checkbox (multi-select) options with descriptions and an optional custom/"Other" text field. Submit answers via `POST /api/resolution` with `{ requestId, answers: [{ id, selected, custom? }] }` and the UI token.
- Answers must cover every question exactly once: no missing/duplicate/unknown ids, selected values must be offered option labels, single-select accepts at most one option and lets custom override it, and multi-select allows multiple selections plus custom text. Incomplete or invalid batches are rejected (400) without resolving the pending question.
- When the user answers, the daemon records a `submitted` resolution, returns the answer batch to DSH, and the plugin validates the exact batch then POSTs an explicit ack to `/hook/dsh/question/ack`; only that ack records `succeeded` (unacked answers become `timeout` after 30s, never a false success). On timeout (default 120 seconds), cancellation, or when Hozo is offline/errors, the plugin calls `next()` so the native DSH UI can answer; the ledger records `timeout`/`cancelled` rather than a false success. `actionGrants` never auto-answer questions.
- `ask_user_question` `tool/call` events are not forwarded as generic `tool_call` cards, avoiding a duplicate approval-like card next to the question form.

## DSH reply — “处理 / 回复 DSH” (opt-in)

Set `"replies": true` in `$DSH_HOME/hozo-attention.json` (or `~/.dsh/hozo-attention.json` when `DSH_HOME` is unset/blank; separate from `approvals` / `questions`; default off) to let Hozo send a user-authored instruction back into a DSH session. Enable it with e.g. `{ "approvals": true, "questions": true, "replies": true }` and restart/reload the DSH host plugin. Hozo still requires explicit user clicks; `actionGrants` / the judge never auto-send.

- On `session/event` `user/message`, the plugin remembers `event.data.source.rpcId`; the next `turn/end` payload gets `reply_request_ids: [...]` (empty array if none). This is the correlation Hozo uses to confirm a completed turn. rpc ids do not carry into another turn. If that `turn_end` POST fails (network/non-2xx) and has reply ids, the plugin retries the same payload with backoff (up to ~2 min); retry timers are cleared on plugin disposal.
- While `replies` is true, the plugin starts (only if `ctx.inject` is available) `ctx.inject(['sessionController'], ...)` and polls `GET dsh_reply_next_url` every 1.5 s with `Authorization: Bearer <hook.json token>`. `dsh_reply_next_url` / `dsh_reply_ack_url` are written to `~/.hozo/hook.json` by `pnpm attention start` / the installed app (daemon); legacy `attention serve` leaves them absent and nothing is polled.
- Each job is `{ requestId, sessionId, text, mode: 'queue' }`. The plugin validates non-empty requestId/sessionId, non-blank text (≤ 4000 Unicode code points, not UTF-16 units) and mode `queue`; if a session lookup shows it is excluded by `excludeCwd` / `excludeSessionIds` it rejects the job. **If the session header is unavailable (cold/unverified), it fails closed**: no prompt is sent and the ack is `rejected` with code `session_unverified` (excludeSessionIds is still checked first). Then it calls the public `ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30000))` and POSTs `{ requestId, state: 'accepted' | 'rejected', code?, message? }` to `POST dsh_reply_ack_url`. It never writes session files or reaches into the inbox directly.
- `accepted` only means DSH's SessionController admitted the prompt to the inbox; it is not execution or completion. Hozo marks `accepted` after that ack, and marks `completed` only after a correlated `turn/end` with `reason.kind === 'completed'` and the reply's `requestId` in `reply_request_ids`. `blocked`, `aborted`, `error`, `max-tokens`, `interrupted`, `forked` mark failed; no evidence before the timeout marks unconfirmed (`timeout`), never success.
- The plugin retries by re-fetching the same job until Hozo records an ack. `prompt` is idempotent on the same `requestId` (DSH's own durable `source.rpcId` check); a retry never mints a new requestId. After `accepted`, jobs are not redelivered.
- The polling loop is stopped when its Cordis child effect is disposed. The plugin keeps no durable reply state; the Hozo ledger (`dsh_reply` events) is the outbox and crash-recovery record. The DSH host plugin runs only when DSH is alive; Hozo keeps the job submitted and eventually times out if DSH is not running.
- UI: DSH focus cards render the reply textarea inline; DSH turn_end items in glance / upcoming / missed / paused-by-Hozo / deferred-by-you / digest rows and technical anomaly rows (e.g. an error / aborted / interrupted / max-tokens turn_end) get a collapsed `<details class="rowreply">` with the same “处理 / 回复 DSH” form and status, so leaving focus does not lose reply access. Handled rows (shown under Closed) keep an explicitly marked recovery reply (`data-reply-recovery="true"`) that only sends to the source session and does not change the handled record; closed and needsRepair rows remain read-only and render no reply slot.
- Timeout is computed by Hozo: submitted but unacknowledged > 120 s gets `errorCode=ack_timeout`; accepted but no completed turn_end > 30 min gets `errorCode=completion_timeout`. **Only `ack_timeout` may be retried with the same replyId/requestId** (DSH never accepted it). `completion_timeout` means DSH already accepted this prompt; retrying the same requestId is dead because DSH's `hasPromptRequest` dedupe returns accepted without re-running it, so Hozo neither queues nor accepts that retry and the UI says unconfirmed/check DSH. Pre-turn `failed` may also be retried with the same replyId; failures carrying a `turn_*` outcome cannot. One DSH turn_end item accepts one reply; after `completed` no new reply is offered on that card (handle the new turn_end card instead).
