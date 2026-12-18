#!/usr/bin/env node
// npm bin shim: execute the TypeScript Hozo attention CLI through the local tsx loader.
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const req = createRequire(__filename);
let loader = 'tsx';
try { loader = pathToFileURL(req.resolve('tsx')).href; } catch {}
const result = spawnSync(process.execPath, ['--import', loader, path.join(root, 'src', 'attention', 'cli.ts'), ...process.argv.slice(2)], { stdio: 'inherit', cwd: process.cwd() });
process.exit(result.status === null ? 1 : result.status);
