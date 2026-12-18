# Security policy

Hozo is a local-first prototype and is **not hardened for exposure to untrusted networks**. Do not bind its UI/hook servers to public interfaces.

## Reporting a vulnerability

Use this repository's GitHub private vulnerability reporting form (**Security → Report a vulnerability**). Do not disclose secrets, tokens, prompt contents, or user ledger data in a public issue.

Please include the affected version or commit, reproduction steps, impact, and any constraints on safe disclosure. Only the latest public preview is supported until a formal release policy is published.

## Security model (summary)

- The UI and source hook endpoints listen on loopback and use local bearer tokens.
- Model keys are stored locally (`.env`, protected config or OS secret storage depending on setup); they must never be committed.
- DSH and Claude reply transports may send a user-authored message into a real source session. They are explicit user actions, not autonomous actions, and DSH/Claude replies have distinct receipt/idempotency semantics.
- AgentOS integration is read-only handoff because it does not expose a public decision writeback API.
- User data under `attention/` (or `~/.hozo/attention`) is private by default and gitignored.
