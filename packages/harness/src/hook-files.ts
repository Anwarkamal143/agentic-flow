/**
 * The files the factory's Claude Code hook uses (ADR-0103, ADR-0104), in the
 * Harness Run's spool. Loaded by the hook for every tool call, so it imports
 * only Node's own modules.
 *
 * In Tier 0 the agent runs as the same user, so it can read and forge them.
 * They show that the hook ran; they can't prove it.
 */
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** What the hook checks with, written before the Harness Run starts. */
export interface HookConfig {
  /** This Harness Run's one-time value, in every record. */
  value: string;
  root: string;
  home: string;
  protectedPaths: string[];
}

/** One line of the records: the session's start, or the decision on one tool call. */
export interface HookRecord {
  value: string;
  sessionId: string;
  event: 'SessionStart' | 'PreToolUse';
  toolUseId?: string;
  tool?: string;
  decision?: 'allow' | 'deny';
  rulesVersion?: number;
  rule?: string;
  program?: string;
  reason?: string;
}

export const hookConfigPath = (spool: string) => join(spool, 'hook-config.json');
export const hookSettingsPath = (spool: string) => join(spool, 'hook-settings.json');
export const hookRecordsPath = (spool: string) => join(spool, 'hook-records.jsonl');

export function readHookConfig(spool: string): HookConfig {
  return JSON.parse(readFileSync(hookConfigPath(spool), 'utf8')) as HookConfig;
}

const MAX_LINKS = 40;

/** An absolute path as the system would open it: links followed, then `..`, as far as it exists. */
export function realPath(path: string): string {
  let real = '/';
  let rest = path.split('/');
  let links = 0;
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      real = dirname(real);
      continue;
    }
    const next = join(real, part);
    let target: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next);
    } catch (err) {
      // What doesn't exist has no links to follow. Anything else can't be checked.
      const { code } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
    if (target === undefined) {
      real = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`too many links in ${path}`);
    if (target.startsWith('/')) real = '/';
    rest = [...target.split('/'), ...rest];
  }
  return real;
}
