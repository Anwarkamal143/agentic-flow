import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // The `[real]` tests run only on demand: `pnpm test:real` (vitest.real.config.ts).
    exclude: [...configDefaults.exclude, 'tests/real/**'],
    globalSetup: ['tests/support/global-setup.ts'],
    // Each scenario runs a runtime, the CLI and git as processes of its own, so one worker per
    // hardware thread (about Vitest's default) starves them and tests time out; far fewer leaves
    // CPU idle while scenarios wait. Measured in ADR-0075.
    maxWorkers: Math.max(1, Math.floor(availableParallelism() * 0.75)),
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
