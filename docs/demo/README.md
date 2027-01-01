# Hozo × Claude Code real permission-request demo

**Magpie routes models. Hozo routes attention.**

[Watch the 2-minute demo (Chinese narration, 1600×900, 2:13)](hozo-claude-code-demo.mp4) · [Transcript](transcript-zh.md)

> Real run captured on Windows, 2027-01-02: **Claude Code 2.1.283** → **Hozo 1.1.0 daemon + real Web UI** → **LLM Judge/Prepare via Magpie 0.1.8185 (`deepseek/deepseek-flash`)** → **Allow once** click in the real Hozo UI → Claude continues → Hozo records a real source receipt.

## What happens in the run

1. Claude Code attempts a Bash command (`mkdir HOZO_DEMO_DIR && echo HOZO_DEMO_OK`). Hozo's `PermissionRequest` hook blocks the permission prompt and waits for Hozo.
2. Hozo sends the request to its LLM Judge through Magpie. Hozo intentionally does not retain raw tool arguments, so the Judge sees only the tool name `Bash` (plus source facts). The Judge returns `class=decide, priority=2, intent=decision`, origin `llm`, and `m10.sufficiency=value_tradeoff`: it flags the missing command body, reports that neither `ledger_similar` nor `memory_recall` supplies prior grounds, and recommends showing the request to the user. The demo Frame has no `m10.source_return` grant, so Hozo does not fetch the missing command on its own.
3. The real Hozo Web UI shows the card with known grounds, missing facts, recommended next step, and two explicit choices: **允许一次** (Allow once) and **拒绝** (Reject). Hozo does not display a raw shell command and does not approve on its own.
4. In a real Chrome session, the demo clicks **允许一次** in the Hozo UI (the same button a user clicks). Hozo answers the Claude hook and records the decision as `submitted`.
5. Claude continues, runs the Bash tool, exits with code `0`, and returns `HOZO_DEMO_OK`. Hozo's ledger settles the resolution as `succeeded`, with receipt `source=claude`, `outcome=allowed-once`.

## Recorded evidence

All fields are in [evidence.json](evidence.json). Key facts:

| Fact | Recorded value |
|---|---|
| Claude Code | `2.1.283` · exit `0` · result `HOZO_DEMO_OK` · `permission_denials: []` |
| Model / gateway | Magpie `0.1.8185`, model `deepseek/deepseek-flash` |
| Judge | origin `llm`, class `decide`, priority `2`, M10 sufficiency `value_tradeoff`, request allocation `form=now`, `visibility=surfaced` |
| UI decision | `allow_once` via a real click on **允许一次** in Chrome |
| Hozo ledger | `submitted` → `succeeded`; receipt `source=claude`, `outcome=allowed-once` |
| Request id | `claude-hook:55216336-efcd-4d0b-aa6b-3c50d2f95d9f:PermissionRequest:1b3bd72b964f:50ea8c26-e780-4580-8802-497a38a658f9` |

![Hozo shows the Claude Code permission request](screenshots/01-blocked.png)

*The real Hozo Web UI while Claude Code is blocked. The card shows what is known, what is missing, and the two explicit choices.*

![Hozo card details with paths, impacts and missing evidence](screenshots/01b-blocked-details.png)

*Scrolled card details: two paths, impacts, missing grounds, recommendation, and the Judge rationale. Hozo's raw shell command is not shown and was not sent to Hozo.*

![Hozo after the user clicks Allow once](screenshots/02-decision.png)

*After the real Chrome UI click: the notice reports the submitted result, and Hozo's Recent panel shows `resolution succeeded allow_once allowed-once`.*

## Reproduce it locally

Requirements: Windows (the demo helper uses `taskkill` and the installed Claude CLI), Node.js 22+, `pnpm install`, Chrome/Edge, Claude Code CLI 2.1.283, and a running Magpie gateway on `http://127.0.0.1:3425` exposing `deepseek/deepseek-flash`. The run makes real Claude Code/model calls through Magpie and consumes tokens.

```powershell
pnpm install
# Start Magpie locally first; it is the optional model gateway, not a Hozo Source.
node scripts/claude-permission-demo.mjs
# artifacts: ./demo-output/*.png and ./demo-output/evidence.json
# optional: $env:HOZO_DEMO_OUT = 'path/to/output'
```

Overrides: `HOZO_DEMO_MAGPIE_URL`, `HOZO_DEMO_MAGPIE_KEY` (default `magpie-hozo`, the local gateway key), `HOZO_DEMO_MODEL`, `CLAUDE_EXE`, `HOZO_CHROME_EXE`, `HOZO_DEMO_OUT`.

The script creates isolated temp `HOZO_HOME`, attention data, Claude config/HOME, workdir, and Chrome profile; it does not read or write the live `~/.hozo` or `~/.claude` configuration. It uses the Magpie gateway key written by the Magpie Agent plugin, never a real upstream API key. Temp data is removed afterwards. The demo Frame puts the weekly asset-review sentinel in `never` so only the real Claude permission request appears; this is a demo Frame, not the default `general` Frame.

The repository copies of the screenshots and evidence in this directory come from run `claude-hook:55216336-efcd-4d0b-aa6b-3c50d2f95d9f` on 2027-01-02. The script itself is [scripts/claude-permission-demo.mjs](../../scripts/claude-permission-demo.mjs).

## Honest scope

- **This is an automated real run, not a human usability study.** The script clicks the same **允许一次** button a user sees in Chrome; the Claude Code process, Hozo daemon/UI/ledger, Magpie model calls, and source receipt are real.
- **The terminal slide in the video is a rendered run summary** from the actual evidence, not a terminal screen recording. The Hozo UI screenshots are direct captures from the real Chrome session. The video is a narrated replay built from those captures and evidence.
- **Hozo intentionally lacks raw tool arguments** for Claude `PermissionRequest`. The Judge marks the missing command body and refuses to auto-approve; the user is still asked even though the demo operator knows the command. That limitation is part of the story, not hidden.
- **Not a claim of Mac desktop, Electron, signing, or community acceptance.** The Mac preview and its limits are documented in [docs/MAC-PREVIEW.md](../MAC-PREVIEW.md); external users/contributions and 7-day evidence remain separate G3 work.
