/**
 * Confirming the factory's Claude Code hook from its files (#151, ADR-0104),
 * for streams the stand-in CLI can't make: a spool that a crash left, and tool
 * calls with malformed ids. It writes the spool itself, and uses the built
 * `inspectHooks`.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkHooks, inspectHooks } from '@factory/harness';
import { beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../support/factory.js';

const VALUE = 'one-time-value';
const SESSION = 'session-1';
let spool: string;

beforeEach(() => {
  spool = join(tempDir('factory-hook-records-'), 'spool');
  mkdirSync(spool);
  const config = { value: VALUE, root: '/w', home: '/h', protectedPaths: [] };
  writeFileSync(join(spool, 'hook-config.json'), JSON.stringify(config));
  stream({ type: 'system', subtype: 'init', session_id: SESSION });
});

function stream(...events: unknown[]): void {
  for (const e of events) appendFileSync(join(spool, 'output'), JSON.stringify(e) + '\n');
}
function record(values: Record<string, unknown>): void {
  const line = { value: VALUE, sessionId: SESSION, ...values };
  appendFileSync(join(spool, 'hook-records.jsonl'), JSON.stringify(line) + '\n');
}
const call = (content: Record<string, unknown>) => {
  stream({ type: 'assistant', message: { content: [{ type: 'tool_use', ...content }] } });
};
const result = (tool_use_id: unknown) => {
  stream({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id }] } });
};
const started = () => {
  record({ event: 'SessionStart' });
};
const problem = () => inspectHooks(spool, SESSION)?.problem;

describe('the hook records a crash left', () => {
  it('confirm a run whose every tool call that ran was decided', () => {
    started();
    call({ id: 't1', name: 'Bash' });
    record({ event: 'PreToolUse', toolUseId: 't1', tool: 'Bash', decision: 'allow' });
    result('t1');
    expect(inspectHooks(spool, SESSION)).toEqual({ denials: [] });
    expect(inspectHooks(spool, undefined)).toEqual({ denials: [] });
    // It was killed before this call's hook could finish: nothing ran.
    call({ id: 't2', name: 'Bash' });
    expect(problem()).toBeUndefined();
    result('t2');
    expect(problem()).toContain('t2');
  });

  it('list what was denied', () => {
    started();
    record({
      ...{ event: 'PreToolUse', toolUseId: 't1', tool: 'Bash', decision: 'deny' },
      ...{ rulesVersion: 1, rule: 'git.push', program: 'git', reason: 'no' },
    });
    expect(inspectHooks(spool, SESSION)?.denials).toEqual([
      ...[{ toolUseId: 't1', tool: 'Bash', rulesVersion: 1 }].map((d) => ({
        ...{ ...d, rule: 'git.push', program: 'git', reason: 'no' },
      })),
    ]);
  });

  it('don’t count for another Session, or with another value', () => {
    started();
    call({ id: 't1', name: 'Bash' });
    expect(problem()).toBeUndefined();
    expect(inspectHooks(spool, 'session-2')?.problem).toContain('start of this Session');
    writeFileSync(
      join(spool, 'hook-records.jsonl'),
      JSON.stringify({ value: 'old', sessionId: SESSION, event: 'SessionStart' }) + '\n',
    );
    expect(problem()).toContain('start of this Session');
  });

  it.each([[7], [null], [undefined], [{}]])(
    'never confirm a tool call whose id is malformed (%j)',
    (id) => {
      started();
      call({ id, name: 'Bash' });
      result(id);
      expect(problem()).toContain('no matching decision');
    },
  );

  it('find an unchecked call early in more output than the factory keeps', () => {
    started();
    call({ id: 't1', name: 'Bash' });
    result('t1');
    const text = 'x'.repeat(1000);
    for (let i = 0; i < 2000; i++) {
      stream({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    }
    expect(problem()).toContain('t1');
  });

  it('accept no successful result without a Session start, even with nothing else in the stream', () => {
    writeFileSync(join(spool, 'output'), '');
    expect(problem()).toBeUndefined();
    expect(inspectHooks(spool, undefined)).toEqual({ denials: [] });
    stream({ type: 'result', subtype: 'success', is_error: false, result: '{}' });
    expect(checkHooks(spool, { value: VALUE, sessionRef: SESSION }).problem).toContain(
      'start of this Session',
    );
  });

  it('need a Session start once a call was made, even one that was killed', () => {
    expect(problem()).toBeUndefined();
    call({ id: 't1', name: 'Bash' });
    expect(problem()).toContain('start of this Session');
  });

  it('can’t be checked without readable files, and a run with no hook has none', () => {
    writeFileSync(join(spool, 'hook-config.json'), '{');
    expect(problem()).toContain("can't be read");
    expect(inspectHooks(join(spool, 'other'), SESSION)).toBeUndefined();
  });
});
