/**
 * Loading the factory's Claude Code hook, and confirming that it was active
 * (ADR-0103, ADR-0104): its session start must be recorded with this Harness
 * Run's one-time value, and so must a decision for every tool call in the
 * stream. A missing record can be found after a tool has run.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  hookConfigPath,
  hookRecordsPath,
  hookSettingsPath,
  readHookConfig,
  realPath,
  type HookConfig,
} from './hook-files.js';
import type { HookDenial, HookReport } from './index.js';

/** Before it, Claude Code ignores `onFailure`, so a hook that fails lets the call go ahead. */
export const CLAUDE_CODE_HOOKS_VERSION = '2.1.295';

/** Whether this version stops a tool call when its hook fails. */
export function supportsHooks(version: string): boolean {
  const parts = (v: string) => v.split('.').map(Number);
  const [have, need] = [parts(version), parts(CLAUDE_CODE_HOOKS_VERSION)];
  const i = need.findIndex((n, at) => (have[at] ?? 0) !== n);
  return i === -1 || (have[i] ?? 0) > (need[i] ?? 0);
}

/** Seconds. A hook that takes longer fails, so its call is denied. */
const TIMEOUT_S = 30;

/** What a Harness Run's records must show. */
export interface ExpectedHooks {
  value: string;
  sessionRef: string;
}

/** Writes the hook's files for a new Harness Run. Returns its settings file and one-time value. */
export function prepareHooks(
  spool: string,
  input: { cwd: string; home: string; protectedPaths: readonly string[] },
): { settings: string; value: string } {
  mkdirSync(spool, { recursive: true, mode: 0o700 });
  const value = randomUUID();
  const config: HookConfig = {
    value,
    root: realPath(input.cwd),
    home: realPath(input.home),
    protectedPaths: [...input.protectedPaths],
  };
  const hook = {
    type: 'command',
    command: process.execPath,
    args: [fileURLToPath(new URL('./claude-hook.js', import.meta.url)), spool],
    timeout: TIMEOUT_S,
    onFailure: 'block',
  };
  const settings = {
    disableAllHooks: false,
    hooks: {
      SessionStart: [{ hooks: [hook] }],
      PreToolUse: [{ matcher: '*', hooks: [hook] }],
    },
  };
  const write = (path: string, content: unknown) => {
    writeFileSync(path, JSON.stringify(content), { mode: 0o600 });
  };
  write(hookConfigPath(spool), config);
  write(hookSettingsPath(spool), settings);
  return { settings: hookSettingsPath(spool), value };
}

const RecordSchema = z.object({
  value: z.string(),
  sessionId: z.string(),
  event: z.enum(['SessionStart', 'PreToolUse']),
  toolUseId: z.string().optional(),
  tool: z.string().optional(),
  decision: z.enum(['allow', 'deny']).optional(),
  rulesVersion: z.number().optional(),
  rule: z.string().optional(),
  program: z.string().optional(),
  reason: z.string().optional(),
});
type Recorded = z.infer<typeof RecordSchema>;

/** The records with this Harness Run's one-time value and Session. Lines that aren't records are skipped. */
function readRecords(spool: string, expected: ExpectedHooks): Recorded[] {
  const path = hookRecordsPath(spool);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        const record = RecordSchema.parse(JSON.parse(line));
        const own = record.value === expected.value && record.sessionId === expected.sessionRef;
        return own ? [record] : [];
      } catch {
        return [];
      }
    });
}

/** A malformed field counts as missing, so its tool call can't be matched, and never as not there. */
const text = z.string().optional().catch(undefined);
const ContentSchema = z
  .looseObject({ type: text, id: text, name: text, tool_use_id: text })
  .catch({});
const StreamSchema = z.looseObject({
  type: text,
  subtype: text,
  is_error: z.boolean().optional().catch(undefined),
  message: z
    .looseObject({ content: z.array(ContentSchema) })
    .optional()
    .catch(undefined),
});

/** Follows a Harness Run's stream, and matches its tool calls with the hook's records. */
export class HookTracker {
  /** The tool calls by id, with the tool's name and whether it has a result. */
  private readonly calls = new Map<string, { tool: string; done: boolean }>();
  private started = false;

  constructor(
    private readonly spool: string,
    /** `undefined`: it was started without hooks, so nothing can confirm them. */
    private readonly expected: ExpectedHooks | undefined,
  ) {}

  /** Reads one line of the stream. `true` when a tool call got its result. */
  read(line: string): boolean {
    let value: unknown;
    try {
      value = line.trimStart().startsWith('{') ? JSON.parse(line) : undefined;
    } catch {
      return false;
    }
    const parsed = StreamSchema.safeParse(value);
    if (!parsed.success) return false;
    const { type, subtype, message, is_error } = parsed.data;
    if ((type === 'system' && subtype === 'init') || type === 'assistant') this.started = true;
    // A success could be accepted, so it needs a Session too.
    if (type === 'result' && is_error !== true) this.started = true;
    let result = false;
    for (const content of message?.content ?? []) {
      if (type === 'assistant' && content.type === 'tool_use') {
        // Without an id, nothing can match it.
        const id = content.id ?? `(no id, call ${String(this.calls.size + 1)})`;
        if (!this.calls.has(id)) this.calls.set(id, { tool: content.name ?? '?', done: false });
      } else if (type === 'user' && content.type === 'tool_result') {
        const id = content.tool_use_id ?? '(no id)';
        this.calls.set(id, { tool: this.calls.get(id)?.tool ?? '?', done: true });
        result = true;
      }
    }
    return result;
  }

  /**
   * Why the hook can't be confirmed, or `undefined`. `running` (or killed): only
   * the calls that have a result must have a decision, since a hook may have
   * been at work, and the Session's start counts once there is a call.
   */
  problem(when: 'running' | 'ended'): string | undefined {
    if (this.expected === undefined) {
      return 'this Harness Run was started without the factory hook';
    }
    // A CLI that never started a Session ran nothing to check.
    if (this.calls.size === 0 && (when === 'running' || !this.started)) return undefined;
    const records = readRecords(this.spool, this.expected);
    if (!records.some((r) => r.event === 'SessionStart')) {
      return 'the hook did not record the start of this Session';
    }
    for (const [id, { tool, done }] of this.calls) {
      if (when === 'running' && !done) continue;
      const decided = records.some(
        (r) =>
          r.event === 'PreToolUse' &&
          r.toolUseId === id &&
          r.tool === tool &&
          r.decision !== undefined,
      );
      if (!decided) {
        return `the hook recorded no matching decision for ${tool} call ${id}`;
      }
    }
    return undefined;
  }

  denials(): HookDenial[] {
    if (this.expected === undefined) return [];
    return readRecords(this.spool, this.expected).flatMap((r) =>
      r.event === 'PreToolUse' && r.decision === 'deny'
        ? [
            {
              toolUseId: r.toolUseId ?? '',
              tool: r.tool ?? '?',
              rule: r.rule ?? 'unknown',
              program: r.program ?? '?',
              reason: r.reason ?? '',
              rulesVersion: r.rulesVersion ?? 0,
            },
          ]
        : [],
    );
  }
}

/**
 * Checks an ended Harness Run from its whole output file: the output the
 * factory keeps can be cut.
 */
export function checkHooks(spool: string, expected: ExpectedHooks | undefined): HookReport {
  const tracker = new HookTracker(spool, expected);
  readLines(join(spool, 'output'), (line) => tracker.read(line));
  return {
    problem: tracker.problem('ended'),
    problemIfKilled: tracker.problem('running'),
    denials: tracker.denials(),
  };
}

/**
 * The same for a spool whose Harness Run nothing watched to its end, such as
 * one a crash left. `undefined` when it has no hook to check.
 */
export function inspectHooks(
  spool: string,
  sessionRef: string | undefined,
): HookReport | undefined {
  if (!existsSync(hookConfigPath(spool))) return undefined;
  try {
    const { value } = readHookConfig(spool);
    // With no Session, nothing was started: then any records are another's.
    const session = sessionRef ?? sessionOf(spool) ?? '';
    const report = checkHooks(spool, { value, sessionRef: session });
    return { ...report, problem: report.problemIfKilled };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { problem: `the hook's files can't be read (${message})`, denials: [] };
  }
}

/** The Session its stream names, for a Harness Run whose own record of it was lost. */
function sessionOf(spool: string): string | undefined {
  let session: string | undefined;
  readLines(join(spool, 'output'), (line) => {
    session ??= /"session_id":"([^"]{1,100})"/.exec(line)?.[1];
  });
  return session;
}

function readLines(path: string, each: (line: string) => void): void {
  if (!existsSync(path)) return;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) {
      const lines = (pending + decoder.write(buffer.subarray(0, n))).split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(each);
    }
    if (pending !== '') each(pending);
  } finally {
    closeSync(fd);
  }
}
