/**
 * What git may do in this process while a restored factory is in Restore Hold
 * (ADR-0083, ADR-0098). Every git command of the runtime asks here first, so
 * none can be missed. Only commands known to read are allowed: a new one is
 * refused until it is added.
 *
 * - `local_reads`: reads of local repositories. Nothing reaches a remote.
 * - `remote_reads`: also `ls-remote`, for the checks a human asked for.
 */
export type GitLimit = 'none' | 'local_reads' | 'remote_reads';

const LOCAL_READS = new Set([
  '--version',
  'cat-file',
  'diff',
  'for-each-ref',
  'log',
  'ls-tree',
  'merge-base',
  'patch-id',
  'rev-list',
  'rev-parse',
]);

let limit: GitLimit = 'none';

export function limitGit(to: GitLimit): void {
  limit = to;
}

/** Throws when the hold doesn't allow the command in `args` (its options before it are skipped). */
export function assertGitAllowed(args: readonly string[]): void {
  if (limit === 'none') return;
  let i = 0;
  while (args[i] === '-C' || args[i] === '-c') i += 2;
  const command = args[i] ?? '';
  if (LOCAL_READS.has(command)) return;
  if (command === 'config' && args[i + 1] === '--get') return;
  if (command === 'ls-remote' && limit === 'remote_reads') return;
  throw new Error(`git ${command} is not allowed in Restore Hold`);
}
