import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('dist-bundle', { recursive: true });

await build({
  entryPoints: ['src/attention/cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'dist-bundle/attention.cjs',
  logLevel: 'warning',
});

console.log('bundled dist-bundle/attention.cjs');
