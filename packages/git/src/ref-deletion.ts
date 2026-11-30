/**
 * Ref deletion waits while a backup runs (ADR-0083, ADR-0097). Every function of
 * this package that can delete a ref, or a Worktree whose HEAD keeps commits,
 * goes through {@link deletingRefs}, so no caller can forget to wait. One
 * runtime uses a Factory Clone, so this is kept in memory.
 */
let paused: Promise<void> | undefined;
const deleting = new Set<Promise<unknown>>();

/** Runs `body` once no backup runs. Never call one inside another: the inner one could wait forever. */
export async function deletingRefs<T>(body: () => Promise<T>): Promise<T> {
  while (paused !== undefined) await paused;
  const work = body();
  deleting.add(work);
  try {
    return await work;
  } finally {
    deleting.delete(work);
  }
}

/** Runs `body` while no ref is deleted: waits for a deletion in progress, and holds back new ones. */
export async function pauseRefDeletion<T>(body: () => Promise<T>): Promise<T> {
  if (paused !== undefined) throw new Error('ref deletion is already paused');
  let resume = (): void => undefined;
  paused = new Promise((resolve) => {
    resume = resolve;
  });
  try {
    await Promise.allSettled([...deleting]);
    return await body();
  } finally {
    paused = undefined;
    resume();
  }
}
