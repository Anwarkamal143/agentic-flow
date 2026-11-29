/**
 * The entry `factory start` and the scenario tests run. A module's static
 * imports load before its own code, so the resolver is set up here, before
 * the runtime (`main.ts`) is imported (ADR-0077).
 */
import { resolveDrizzleOnce } from './resolve-once.js';

resolveDrizzleOnce();
await import('./main.js');
