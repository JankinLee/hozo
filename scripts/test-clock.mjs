// Pin the local timezone used by the test fixtures (window/quiet/sentinel scheduling) so
// the suite behaves the same on UTC CI runners. Node honors runtime TZ changes here.
process.env.TZ = process.env.HOZO_TEST_TZ || 'Asia/Singapore';
// Node 22's test runner multiplexes raw child stdout with its framed report messages. Config-load
// chatter from many daemon fixtures is enough to hit its known FF 0F framing-desync bug on macOS.
// Keep that noise out of test logs; product CLI output is unchanged outside the test preload.
process.env.HOZO_TEST_QUIET_CONFIG_LOG = '1';

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Hermetic default data root for every test process (and inherited CLI children).
// Tests that need a specific root still override HOZO_ATTENTION_DIR/HOZO_HOME explicitly.
// The root test process always starts isolated (unless explicitly opted out).
// Child test-runner/CLI processes inherit the marker and keep any fixture env chosen by a test.
if (process.env.HOZO_TEST_REAL_ENV !== '1' && !process.env.HOZO_TEST_ISOLATED_ROOT) {
  const testRoot = mkdtempSync(join(tmpdir(), 'hozo-test-root-'));
  process.env.HOZO_ATTENTION_DIR = join(testRoot, 'attention');
  process.env.HOZO_HOME = join(testRoot, 'home');
  // Pin config and env-file discovery to absent temp paths; repo/user config/.env can never leak in.
  // Tests that need a real fixture override HOZO_CONFIG / HOZO_ENV_FILE explicitly.
  process.env.HOZO_CONFIG = join(testRoot, 'absent.config.json');
  process.env.HOZO_ENV_FILE = join(testRoot, 'absent.env');
  process.env.HOZO_TEST_ISOLATED_ROOT = testRoot;
  process.once('exit', () => {
    try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best-effort process-exit cleanup */ }
  });
}

// Node's test runner spawns each test file, and CLI tests spawn more Node processes.
// Hand the same preload to those children through NODE_OPTIONS; otherwise a fixed
// parent clock silently reverts to wall time in an execFileSync child.
const existingNodeOptions = process.env.NODE_OPTIONS ?? '';
if (!existingNodeOptions.includes('test-clock.mjs')) {
  process.env.NODE_OPTIONS = `${existingNodeOptions}${existingNodeOptions.trim() ? ' ' : ''}--import=${import.meta.url}`;
}

// A repeated preload must not double-apply the offset.
const realDateKey = Symbol.for('hozo.test-clock.real-date');
const RealDate = globalThis[realDateKey] ?? globalThis.Date;
globalThis[realDateKey] = RealDate;
const fixedTime = RealDate.parse('2026-12-16T12:00:00.000Z');
const offset = fixedTime - RealDate.now();

class TestDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      super(RealDate.now() + offset);
    } else {
      super(...args);
    }
  }

  static now() {
    return RealDate.now() + offset;
  }
}

globalThis.Date = TestDate;
