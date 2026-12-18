## Summary

<!-- What changed, and why is it needed? -->

## Behavior and boundaries

<!-- Describe user-visible behavior, authority changes, source receipts, and any local-data impact. -->

## Validation

- [ ] `pnpm exec tsc --noEmit -p tsconfig.json`
- [ ] Sequential full test suite from `CONTRIBUTING.md`
- [ ] UI changes: relevant real-browser checks, plus Simplified Chinese and English impact
- [ ] Packaging changes: applicable portable/NSIS smoke check

## Review checklist

- [ ] The change stays within Hozo's attention-manager scope and keeps unrelated refactors separate.
- [ ] Source writeback remains explicit, receipt-backed, and fail-closed when completion cannot be verified.
- [ ] No credentials, personal paths, private ledgers, screenshots with sensitive input, or session transcripts are included.
- [ ] User-visible behavior and contributor-facing instructions are reflected in the relevant docs.
