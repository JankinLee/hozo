import 'dotenv/config';
import { createRuntime } from './bootstrap.js';
import { runRepl } from './repl.js';

const runtime = createRuntime();

export async function startAgent(): Promise<void> {
  await runRepl(runtime);
}
