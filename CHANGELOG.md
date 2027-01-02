# Changelog

## Unreleased

### Added
- A reproducible real demo: actual Claude Code 2.1.283 `PermissionRequest` → Hozo daemon/Web UI → LLM Judge/Prepare via Magpie 0.1.8185 (`deepseek/deepseek-flash`) → real Chrome UI click on Allow once → Claude continues → Hozo ledger receipt `submitted → succeeded` (`source=claude`, `outcome=allowed-once`). Includes a 2-minute narrated video, real screenshots, evidence JSON, a Chinese transcript and the isolated runner script in `docs/demo` / `scripts/claude-permission-demo.mjs`; the automated click is not a human usability study and this is not Mac or community acceptance.
- macOS Keychain backend for model key save/migration (`keychain:` references via `/usr/bin/security`), with injected-runner unit tests and fail-closed handling when Keychain is unavailable or locked. Not yet verified on a physical Mac; Windows keeps DPAPI (`dpapi:`).
- Dozing-cat card usage statistics: `pnpm attention dozing-cat usage [--json]` joins read-only card references offered to Prepare in the ledger to later request outcomes (distinct requests/merged outcome units, archive overlay, acted, latest disposition, resolution/receipt). Known cards remain visible at zero and unknown card ids are flagged. The shared `request-outcome.ts` lookup now backs both policy and card outcome joins. References mean a card was offered to Prepare — not that the model adopted it, and not causal or value proof; the command is read-only.
- Dozing-cat due-review sentinel: on A_attn-ready daemon ticks, cards past their `reviewAt` produce one `sentinel:dozing-cat-review:<date>` candidate through the normal Judge/ingest flow, with a seven-day throttle covering both received reminders and `notManaged` audit records. It never bypasses Frame/budget/allocation and never auto-reviews, rewrites card dates/index or writes Dozing-cat; the manual `pnpm attention dozing-cat due [--days N]` queue remains available.
- Community intake for external evidence: added macOS first-run feedback and source adapter/integration proposal issue forms, linked them from the READMEs and macOS preview guide, and extended CONTRIBUTING with macOS preview/Electron alpha checks. Reports are voluntary public feedback (no telemetry); these forms reduce intake friction but are not external acceptance evidence by themselves.
- macOS arm64 Electron alpha build path (unreleased): standard Mac application menu roles, native login-item settings (Windows keeps `path`/`--hidden` args), Template tray icon and POSIX process-group force restart. Adds `build/icon.icns`, `electron-builder.mac.yml`, `pnpm package:mac-alpha` and `pnpm smoke:electron-mac`. macOS CI produces an ad-hoc-signed `Hozo.app`/zip, verifies metadata/signature/checksum, then launches the packaged app with isolated HOME and checks its screenshot and daemon shutdown. Not Developer ID-signed/notarized, not publicly released, and not real-Mac interactive GUI/Keychain/tray/login-item acceptance.

### Fixed
- Electron force-restart on macOS/Linux no longer invokes the Windows-only `taskkill`; it uses the shared POSIX process-group termination path.
- Auto-memory index injection no longer lets the generated `# Memory Index` title consume the 320-character budget and drop every pointer: only one-line memory entries are composed, so long first entries remain visible in Judge/Prepare context.

## 1.1.0 — 2027-01-02

### Changed
- The Other windows view now uses a settings-style `.subtabs` tab bar for its six groups (upcoming / deferred / missed / digest / anomaly / closed): one framed group is visible at a time, tabs carry counts and are keyboard-operable, the Pending / Nothing-to-handle group note stays visible, and the selected group is remembered in localStorage.
- Other-windows request actions moved from a top-right column into a bottom `.qactions` footer after the source and reply disclosures. The reply form keeps the full row width for long inputs, the footer has its own top divider, and DOM focus order now matches the visual order.
- Other-windows attention lists use Magpie-style connector rails instead of nested item cards: the bucket is the only framed group, each request is a flat `.qrow.item-row` linked by a 1px trunk, a branch and a round node, and the view intro / Pending / Nothing-to-handle headings are unframed page sections.
- Judge is the sole semantic authority: the rule-origin judge fallback is removed, and escape cues are audit-only and never change disposition.
- Hozo's attention-judgment layer requires both usable Judge/Prepare models and a defined Frame. When not ready, source events are held/unprocessed (no allocation, prepared draft, delivery or attention surface); blocking source decisions stay with the native UI; once ready, a bounded daemon batch evaluates held items and automatically releases them into the normal lifecycle; legacy `A_attn unavailable` allocations are adopted by appending a new revision + `held_transition` (old events are never rewritten); evaluation/adoption failures append `held_transition outcome=needs_repair` and surface a visible anomaly record.
- Learning verification uses attention outcomes inside the fixed evaluation window (acted for promotions, ignored for demotions, counter-evidence rejects) instead of delivered counts.
- DSH approval/question protocol timeouts are transport leases (`sourceRef.responseDeadline`), not attention deadlines; they no longer force urgent delivery during quiet hours or over budget.
- Judge and Prepare share one budgeted ContextPack containing the real request payload (including DSH questions/options/detail, grounds and evidence refs), Frame boundaries and memory. Runtime and direct paths use the same text; section lengths/hashes/omissions are recorded in spans and Distinction.withheld.
- Memory recall is relevance-gated (zero-relevance evidence is not injected) and treats source/class/kind as ranking features. Recalled memories, `ledger_similar` and `allocation.priorRefs` carry decision evidence: allocation reason, judge rationale, user action/receipt and bounded edit diffs.
- Auto memory now follows the Claude Code memdir pattern and is Hozo-maintained: `<attention>/memory/MEMORY.md` is a one-line index into per-topic `.md` files (frontmatter name/description/type user|feedback|project|reference); Judge/Prepare auto-load a bounded index and get a write-capable `memory` tool to save/search/read/update/delete notes. Memory is context, not truth/instructions; reading never creates files; `HOZO_ATTENTION_MEMORY=0` disables both loading and the tool.
- Memory recall and `ledger_similar` now use a fielded BM25 text (summaries weighted highest, then allocation reason, judge rationale, user action and edited before/after; self-exposed refs excluded), so reasons or corrections can retrieve a decision even when the summary does not match.
- Allocation now records attention cost `c_i` and `value_density`; Judge v factors and cost adjust only the borderline batch↔defer decision (thresholds are constants pending replay calibration). `pnpm attention replay [--json]` replays the current policy over historical judged requests without model calls or ledger writes and reports agreement, v/c adjustments and later attention outcomes.
- Blocking source decisions now judge before ingestion as well: DSH approval/question and Claude PermissionRequest reuse the verdict they already wait for; `notManaged` falls back to the source (`handled:false` / no permission decision) with no request, allocation, judge, prepared or failure record. DSH `turn_end` bursts remain the only provisional path for burst-anchor merging.
- `notManaged` now drops non-blocking daemon requests before ingestion: Claude normal hooks use a durable `pending-judge.jsonl` queue (the hook response does not wait for the Judge and arrival time is preserved), and source pulls/sentinels pre-judge in the tick; no request, allocation, judge or prepared event is written. DSH `turn_end` bursts and blocking approval/question leases keep the provisional path for merge/lease semantics, with late `notManaged` superseded as before.
- The Judge now classifies Frame boundaries semantically (`boundary`/`boundaryItem` for never/outOfScope/notManaged); routing honors the verdict and literal Frame matches stay as a safety fallback. A pre-ingest notManaged verdict writes no request record; a late daemon judgment supersedes the provisional allocation as non-deliverable and skips prepare.
- UI state and receipt contracts: ordinary glance rows offer Defer and local-only Acknowledge; search covers paused/deferred buckets and labels the current window truthfully; handled rows without a source receipt say local record only instead of showing a receipt.
- Observability tells the truth about the model gate and freshness: configured autonomy is shown as ineffective when Judge/Prepare are not ready, Prepare's empty state explains the model gate, raw trace fields render through the real fetch chain, and the idle poll refreshes observability data when only observability files change.

- Other windows sibling groups (`已排期` / `已延后` / `已过期` and `无需关注` / `异常记录` / `已结束`) render as separate framed sections with tinted header bands and spacing, so groups under the same parent cannot be mistaken for one list.

- Item presentation across Current window and Other windows is judgment-first and Magpie-style compact: triage tags show attention cost/priority/urgency, analysis is structured into sections/options/recommendation instead of raw dumps, handling/authority/receipt wording is humanized, and only raw source plus a nested technical-details block are collapsed. Internal terms such as A_hozo, M10, Hozo handle, cut/Pack/transform and raw enum codes are not shown in primary UI.

### Added
- Complete `general` Frame preset with per-field provenance (preset default / override / specific); the Frame setup can load/reset the preset into the form while saving still requires the explicit Save action. Hand-authored/specific Frames are not rewritten.
- Held/unprocessed state (`held`, `held_eval`, `held_release`, `held_archive`, `held_transition`): non-blocking source events are audited without attention allocation while Hozo is not ready; the UI shows held counts and archive while unready; after readiness a bounded daemon batch evaluates held items with Judge/Prepare and auto-releases them into the normal lifecycle, adopts legacy `A_attn unavailable` rows via an appended revision + `held_transition` (old events untouched), and turns failures into visible needs-repair anomaly records.
- User-first configuration discovery: explicit `HOZO_CONFIG` pins the file, otherwise user data directory (`HOZO_HOME` / `~/.hozo`) then install/exe-directory then cwd; `.env` precedence is explicit `HOZO_ENV_FILE`, user, install, cwd with process env always winning. `/api/status.configSources` and the Model page show paths/kinds without key values, and user-home config survives app updates.
- Memory governance P0: `MEMORY.md` hard caps (25KB / 200 lines), 200 topic files and 4000-char topic content; overflow is rejected, never silently truncated. Index/topic writes are atomic under an ordered-ticket memory-directory lock (no cross-owner ticket deletion; dead tickets are ignored) with index-alias and symlink path checks. Saves validate/sanitize frontmatter, reject similar entries unless `allowDuplicate`, and report lint warnings; each Judge/Prepare call budgets 2 successful saves/deletes; list/search/read and the injected index show age/stale-TTL hints; orphan files are lint-flagged. Every memory tool operation writes a metadata-only `memory_op` ledger event (excluded from the semantic fingerprint).
- Behavior-memory recall builds its BM25 query from structured request fields (summary ×2 plus oracle, root cause, scope, grounds, evidence refs and whitelisted `sourceRef` questions/options; secrets/cwd/unknown keys excluded) instead of summary alone.
- `pnpm attention memory-calibrate [--json]`: offline memory-recall A/B and calibration over historical arrivals (query variants, weights, boosts, top-k, later outcomes as correlation, real exposure counts, file-memory caps/stale/lint); no model calls, no ledger writes.
- Observability Memory tab (read-only): memory exposure events, memory tool operations/failures and file-memory cap/stale/lint status from a read-only bounded-prefix frontmatter scan.
- macOS arm64 developer preview: CLI + local Web preview package ([docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md)) with env-key auth; GitHub-hosted macOS 15 arm64 CI runs the full sequential suite, real Chrome DOM tests, CLI/HTTP first-run smoke and preview archive/checksum verification. No Electron mac GUI, Keychain, signing or notarization yet.
- Optional Magpie gateway support: `pnpm smoke:magpie` (read-only by default, `--live` opt-in) and the Magpie Agent plugin (source in `integrations/magpie-hozo-agent`, installable from the standalone public repo `JankinLee/magpie-agent-hozo`; verified on Magpie 0.1.8185 via CLI and Agents UI). npm is not published.
- Hozo Source Bridge prototype: JSONL Hook Bridge and stdio MCP `hozo_request_attention` (submit-only) in `integrations/hozo-source-bridge`.

### Fixed
- Ledger writes for a request or judge commit are appended as one batch; a request with only `request_received` is completed on replay, and concurrent ingests of the same id share one decision.
- Hook retry spool draining no longer overwrites events that arrive while it is processing; fragments left by a crashed drain are recovered on the next tick.
- Daemon ticks survive a corrupt `sources.yaml` and report the error via heartbeat and source status instead of crash-looping.
- Claude/Codex/generic JSONL cursors stop at malformed lines and half-written tails instead of silently skipping records; the source reports the warning as an error.
- The UI real-DOM test harness tears down the full browser process tree so the test suite exits cleanly.
- Claude reply writeback now follows source capability: `/api/status.claudeReplyAvailable` requires both an enabled Claude source and a runner (`claudeReplyRunnerAvailable` reports the runner alone); when the source is disabled the UI shows a source-disabled note without a form/retry and `POST /api/claude/reply` returns 409 without writing a reply record or starting the Claude CLI.
- DSH reply writeback now follows source capability: `/api/status.dshReplyAvailable` is true only while the DSH source is enabled; when disabled the UI shows an unavailable note instead of the reply form and `POST /api/dsh/reply` returns 409 without creating a stuck `dsh_reply` outbox record.
- Source resolution receipts are durable across daemon restarts: DSH approval/question acks settle a ledger `submitted` resolution when the in-memory pending map is gone (same outcome and capability only; replay is idempotent), stale submitted resolutions are swept to `timeout`, and late acks are rejected with timeout persisted.
- Window-arrival `delivery`/`surfaced` materialization moved out of `GET /api/inbox` into an explicit idempotent `POST /api/window-arrivals` (UI token required); the UI calls it on load, and GET inbox no longer appends ledger events.
- Source reply contract: handled DSH/Claude Stop rows expose a separately labelled recovery reply that states it only messages the source session without changing the handled record or reopening the request; closed and needs-repair rows no longer render source reply slots.

### Snapshot — 2026-12-18

First public preview snapshot of Hozo.

#### Initial includes

- Local-first Frame → judge/prepare → allocation → surface pipeline with append-only ledger.
- DSH and Claude Code CLI source integrations, including explicit user-triggered replies with source receipts.
- Approval/question/PermissionRequest decision paths with failure and timeout semantics.
- Configurable Judge + Prepare model readiness gate; no autonomy without both real stages.
- Autonomy 0–3 with empty default action grants, capability-scoped calibration holds and local memory/proposals.
- Today / Outside / Observability / Settings desktop UI, readiness onboarding and EN/ZH localization for the main flows.
- Windows x64 portable and NSIS packaging with keep/delete history choice on uninstall.
- AgentOS read-only handoff; Codex read-only transcripts; generic JSON/JSONL inputs.

#### Known limits at this snapshot

- Windows-first early preview, not production-hardened; loopback/local-trust security model.
- No unified source adapter protocol or plugin marketplace.
- Attention source layout still needs a responsibility-based split.
- Some older design/decision notes are archived outside the public repository.
