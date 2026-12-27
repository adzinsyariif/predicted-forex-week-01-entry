// Sandbox entrypoint: copy PREDICTED.json (next to this file) to /output.
// The live bot is node/bot.mjs and runs outside the sandbox.

import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const botDir = process.env.MAKEFUN_BOT_DIR ?? here;
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log(`PREDICTED.json copied to ${join(outputDir, 'PREDICTED.json')}`);
} catch (err) {
  console.error(`PREDICTED.json copy failed: ${(err as Error).message}`);
  process.exit(1);
}
