import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { cliEntry, repoRoot, tinyTsScript } from './paths.js';

declare module 'vitest' {
  interface ProvidedContext {
    /** Holds `home` (what `factory init` made) and `tiny-ts` (what the fixture generator made). */
    templateDir: string;
  }
}

/**
 * Scenario tests run the built runtime and CLI, so build them first. Then run
 * `factory init` and the fixture generator once: nearly every scenario starts
 * from their output, so `initializedHome` and `tinyTsRepo` copy it instead of
 * starting the same two processes hundreds of times.
 */
export default function setup(project: TestProject): () => void {
  execFileSync('pnpm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-templates-')));
  const env = { PATH: process.env['PATH'], HOME: dir, FACTORY_HOME: join(dir, 'home') };
  execFileSync(process.execPath, [cliEntry, 'init', '--workspace-root', join(dir, 'workspace')], {
    env,
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [tinyTsScript, join(dir, 'tiny-ts')], { stdio: 'pipe' });
  project.provide('templateDir', dir);
  return () => {
    rmSync(dir, { recursive: true, force: true });
  };
}
