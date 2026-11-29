/**
 * Test-only preload (`node --import`) for `runtime-start.test.ts`. It is
 * registered before the runtime's own hooks, so it sees only what they pass on
 * to Node. On exit it writes to the file in `RECORD_MODULES`: how many
 * drizzle-orm lookups reached Node, and every module loaded, with its format.
 */
import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

let drizzleLookups = 0;
const loaded = new Set();

registerHooks({
  resolve(specifier, context, nextResolve) {
    const answer = nextResolve(specifier, context);
    if (answer.url.includes('/node_modules/drizzle-orm/')) drizzleLookups++;
    return answer;
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    loaded.add(`${result.format ?? 'unknown'} ${url}`);
    return result;
  },
});

process.on('exit', () => {
  writeFileSync(
    process.env.RECORD_MODULES,
    JSON.stringify({ drizzleLookups, loaded: [...loaded].sort() }),
  );
});
