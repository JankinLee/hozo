import { runInit } from './config/init.js';

void runInit().catch((error) => {
  console.error(error);
  process.exit(1);
});
