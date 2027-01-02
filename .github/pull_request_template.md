## Summary

<!-- What changed, and why is it needed? -->

## Behavior and boundaries

<!-- Describe user-visible behavior, authority changes, source receipts, and any local-data impact. -->

## Attention value

<!-- Which of allocation / transformation / optimization does this improve? Expected effect on the value of human attention (v) and its cost (c)? Effect on window / urgent / never / A_attn? -->

## Validation

- [ ] `pnpm exec tsc --noEmit -p tsconfig.json`
- [ ] Sequential full test suite from `CONTRIBUTING.md`
- [ ] UI changes: relevant real-browser checks, plus Simplified Chinese and English impact
- [ ] Packaging changes: applicable Windows portable/NSIS and/or macOS CLI/Web preview or Electron alpha checks; CI smoke is not a substitute for real-Mac manual acceptance

## Review checklist

- [ ] The attention-value lens from [docs/QUALITY-GATES.md](../docs/QUALITY-GATES.md) is addressed: the change improves the value of human attention, respects window / urgent / never, and does not replace A_attn with deterministic routing.
- [ ] The change stays within Hozo's attention-manager scope and keeps unrelated refactors separate.
- [ ] Source writeback remains explicit, receipt-backed, and fail-closed when completion cannot be verified.
- [ ] No credentials, personal paths, private ledgers, screenshots with sensitive input, or session transcripts are included.
- [ ] User-visible behavior and contributor-facing instructions are reflected in the relevant docs.
