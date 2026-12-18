const legacyAllowed = process.env.HOZO_LEGACY_REPL === '1' || process.argv.includes('--legacy');

if (legacyAllowed) {
  import('./main.js').then(m => m.startAgent().catch(console.error));
} else {
  console.error('The legacy REPL harness is frozen. The default Hozo entry is `pnpm start` (attention CLI) or `pnpm app`; to run the old REPL explicitly, set HOZO_LEGACY_REPL=1.');
  process.exit(1);
}
