/**
 * One setup at a time per Factory Clone: whatever fetches into it, or moves
 * its branches or Worktrees, runs under this lock. In memory: only the runtime
 * works in its clones. Not re-entrant.
 */
const locks = new Map<string, Promise<void>>();

export async function withCloneLock<T>(clone: string, body: () => Promise<T>): Promise<T> {
  const before = locks.get(clone) ?? Promise.resolve();
  const run = before.then(body);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(clone, settled);
  try {
    return await run;
  } finally {
    if (locks.get(clone) === settled) locks.delete(clone);
  }
}
