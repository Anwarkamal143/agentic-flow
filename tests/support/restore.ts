/** Backing up one factory home and restoring it into another, with the commands an operator uses. */
import { join } from 'node:path';
import { expect } from 'vitest';
import { emptyHome, tempDir, type TestHome } from './factory.js';

/** `factory backup create` into a new directory, which must succeed. Returns the directory. */
export async function makeBackup(home: TestHome): Promise<string> {
  const dir = join(tempDir('factory-backup-'), 'backup');
  const made = await home.cli(['backup', 'create', dir]);
  expect(made.code, made.stderr).toBe(0);
  return dir;
}

/** `factory restore` of the backup into a new home, which must succeed. Nothing is started. */
export async function restoreInto(backup: string): Promise<TestHome> {
  const home = emptyHome();
  const restored = await home.cli(['restore', backup, '--workspace-root', home.workspaceRoot]);
  expect(restored.code, restored.stderr).toBe(0);
  return home;
}
