/**
 * The factory's Claude Code hook (ADR-0103), run as `node claude-hook.js
 * <spool>` at session start and before each tool call, with the event on
 * stdin. It records every decision before it answers. Claude Code lets a call
 * go ahead when a hook fails, unless it exits 2, so any failure here exits 2.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import {
  checkToolUse,
  DANGEROUS_OPERATION_RULES_VERSION,
} from '@factory/domain/dangerous-operations';
import { hookRecordsPath, readHookConfig, realPath, type HookRecord } from './hook-files.js';

function main(): void {
  const spool = process.argv[2];
  if (spool === undefined) throw new Error('no spool given');
  const config = readHookConfig(spool);
  const input = JSON.parse(readFileSync(0, 'utf8')) as Record<string, unknown>;
  const text = (key: string): string => {
    const value = input[key];
    if (typeof value !== 'string' || value === '') throw new Error(`the event has no ${key}`);
    return value;
  };
  const record = (values: Omit<HookRecord, 'value' | 'sessionId'>) => {
    const line: HookRecord = { value: config.value, sessionId: text('session_id'), ...values };
    appendFileSync(hookRecordsPath(spool), JSON.stringify(line) + '\n', { mode: 0o600 });
  };

  const event = text('hook_event_name');
  if (event === 'SessionStart') {
    record({ event });
    return;
  }
  if (event !== 'PreToolUse') throw new Error(`unexpected event ${event}`);
  const tool = text('tool_name');
  const toolInput = input['tool_input'];
  if (typeof toolInput !== 'object' || toolInput === null) throw new Error('no tool_input');
  const denied = checkToolUse(tool, toolInput as Record<string, unknown>, { ...config, realPath });
  record({
    ...{ event, tool, toolUseId: text('tool_use_id'), decision: denied ? 'deny' : 'allow' },
    rulesVersion: DANGEROUS_OPERATION_RULES_VERSION,
    ...denied,
  });
  if (denied === undefined) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: 'deny',
        permissionDecisionReason: `[${denied.rule}] ${denied.reason}`,
      },
    }),
  );
}

try {
  main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`The factory could not check this call, so it is denied: ${message}\n`);
  process.exitCode = 2;
}
