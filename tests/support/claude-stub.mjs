/**
 * A stand-in for the `claude` CLI, for the Claude Code adapter scenarios. It is
 * NOT Claude Code: it speaks the same headless stream-json protocol, with
 * responses scripted per Role, so the adapter's whole path (flags, stdin
 * prompt, stream parsing, Session id, usage, failures, cancellation) runs in
 * `pnpm test` without the real CLI or the network.
 *
 *   node claude-stub.mjs <scenario.json> [claude arguments…]
 *
 * The scenario (JSON):
 *   version        what `--version` prints (`<version> (Claude Code)`)
 *   helpOmits      flags left out of `--help`
 *   loggedIn       `auth status` exit code 0 (true) or 1
 *   record         a file each Harness Run appends one JSON line to: its argv, env names, cwd, pid
 *   responses      by Role (triager, …, developer, reviewer): a list; the n-th Harness Run of a Role gets the n-th
 *     { output }                 the final result text is the JSON of `output`
 *     { steps, result }          developer: write/commit steps, then the Task Result file
 *     { error: { subtype, errors, exitCode } }   a failed Harness Run
 *     { recoveredError }         first, a structured API error that the run then recovers from
 *     { say }                    prints this text as the agent's, besides anything else
 *     { limit: rate_limit_info } after its steps, a `rate_limit_event` with this, then the run fails with the
 *                                structured error `rate_limit`
 *     { apiError: { error, status } }   the run fails with this structured error and API status
 *     { hang: true }             starts a child `sleep` (its pid recorded) and never ends
 *     { printEnv: [names] }      puts those environment variables' values in the final text (a leak, for redaction checks)
 *     { tools: [{ name, input }] }  tool calls before its steps: each is checked by the hooks. An allowed Bash
 *                                call runs, and an allowed Write writes; anything else does nothing
 *     { hooks }                  what goes wrong with the hooks: `off` (none runs), `no_session`, `no_decision`,
 *                                `crash` (they exit 1), `other_session`, `other_tool` or `other_value` (a record
 *                                that doesn't match)
 *     { pendingCall: true }      after its tool calls and steps, a call with no decision and no result
 *     { afterTools }             `hang`: after its tool calls and steps, starts a child and never ends
 *   apiKeySource   what the `init` event reports as the credential (as Claude Code 2.1.x does):
 *                  default `ANTHROPIC_API_KEY` when that variable is set, else `none` (the login)
 *
 * The `result` event carries `usage` and a per-model `modelUsage` with a
 * list-price `costUSD`, shaped like Claude Code 2.1.x's (seen 2026-11-09).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [scenarioPath, ...args] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));

const FLAGS = [
  '--print',
  '--output-format',
  '--verbose',
  '--session-id',
  '--permission-mode',
  '--permission-prompts',
  '--tools',
  '--allowed-tools',
  '--disallowed-tools',
  '--setting-sources',
  '--settings',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--model',
];

if (args[0] === '--version') {
  process.stdout.write(`${scenario.version} (Claude Code)\n`);
  process.exit(0);
}
if (args[0] === '--help') {
  const omitted = new Set(scenario.helpOmits ?? []);
  const lines = FLAGS.filter((f) => !omitted.has(f)).map((f) => `  ${f} <value>   stub`);
  process.stdout.write(`Usage: claude [options]\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') process.exit(scenario.loggedIn ? 0 : 1);
if (!args.includes('--print')) {
  process.stderr.write('claude stub: only --print runs are scripted\n');
  process.exit(2);
}

const sessionId = args[args.indexOf('--session-id') + 1];
const prompt = readFileSync(0, 'utf8');
const role = /^You are the (?:independent )?(\w+)/.exec(prompt)?.[1] ?? 'unknown';

// The n-th Harness Run of this Role gets the n-th response.
const countsPath = `${scenarioPath}.runs.json`;
const counts = existsSync(countsPath) ? JSON.parse(readFileSync(countsPath, 'utf8')) : {};
const n = (counts[role] ?? 0) + 1;
counts[role] = n;
writeFileSync(countsPath, JSON.stringify(counts));
const response = scenario.responses?.[role]?.[n - 1];

const record = (extra) =>
  appendFileSync(
    scenario.record,
    JSON.stringify({
      role,
      n,
      argv: args,
      env: Object.keys(process.env).sort(),
      cwd: process.cwd(),
      pid: process.pid,
      promptOnArgv: args.some((a) => a.includes('You are the')),
      prompt,
      ...extra,
    }) + '\n',
  );

const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
emit({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  claude_code_version: scenario.version,
  apiKeySource:
    scenario.apiKeySource ??
    ((process.env.ANTHROPIC_API_KEY ?? '') === '' ? 'none' : 'ANTHROPIC_API_KEY'),
});

/*
 * Hooks as Claude Code's hooks reference describes them (read 2026-11-30): command hooks in exec
 * form get the event on stdin. Exit 2 blocks, and so does a JSON `deny` at exit 0. Any other
 * failure lets the call go ahead, unless the hook says `"onFailure": "block"`. It is not a test
 * of the real Claude Code.
 */
const settingsAt = args.indexOf('--settings');
const settingsPath = settingsAt === -1 ? undefined : args[settingsAt + 1];
const hooks =
  settingsPath === undefined ? {} : (JSON.parse(readFileSync(settingsPath, 'utf8')).hooks ?? {});
const fault = response?.hooks;

/** Runs an event's hooks. Returns why the call is denied, or `undefined`. */
function runHooks(event, extra) {
  if (fault === 'off') return undefined;
  if (fault === 'no_session' && event === 'SessionStart') return undefined;
  if (fault === 'no_decision' && event === 'PreToolUse') return undefined;
  const input = JSON.stringify({
    session_id: fault === 'other_session' ? 'another-session' : sessionId,
    transcript_path: '/dev/null',
    cwd: process.cwd(),
    hook_event_name: event,
    ...extra,
    ...(fault === 'other_tool' && event === 'PreToolUse' ? { tool_name: 'Read' } : {}),
  });
  for (const group of hooks[event] ?? []) {
    for (const hook of group.hooks) {
      const run =
        fault === 'crash'
          ? { status: 1, stdout: '', stderr: 'crashed' }
          : spawnSync(hook.command, hook.args, { input, encoding: 'utf8' });
      if (run.status === 2) return run.stderr;
      if (run.status !== 0) {
        if (hook.onFailure === 'block') return 'the hook failed';
        continue;
      }
      if (run.stdout.trim() === '') continue;
      const { hookSpecificOutput: said } = JSON.parse(run.stdout);
      if (said?.permissionDecision === 'deny') return said.permissionDecisionReason;
    }
  }
  return undefined;
}

let toolCalls = 0;
/** One tool call: its event, its hooks, then `body` unless they deny it, and its result. */
function callTool(name, input, body) {
  const id = `toolu_${role}_${String(n)}_${String(++toolCalls)}`;
  emit({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name, input }] },
  });
  const denied = runHooks('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id });
  if (denied === undefined) body();
  record({ event: 'tool', tool: name, denied: denied ?? null });
  emit({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: denied ?? 'ok',
          ...(denied === undefined ? {} : { is_error: true }),
        },
      ],
    },
  });
}

runHooks('SessionStart', { source: 'startup' });
if (fault === 'other_value') {
  // Records another value than this Harness Run's own, as a forged or old one would hold.
  const dir = dirname(settingsPath);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    const path = join(dir, file);
    const { value } = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll(value, 'another-value'));
  }
}

if (response === undefined) {
  record({});
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: [`claude stub: no response #${String(n)} for ${role}`],
    session_id: sessionId,
  });
  process.exit(1);
}

if (response.hang === true) {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  record({ child: child.pid });
  callTool('Bash', { command: 'sleep 300' }, () => undefined);
  setInterval(() => undefined, 1_000);
} else {
  record({});
  if (response.recoveredError !== undefined) {
    emit({
      type: 'assistant',
      error: response.recoveredError,
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'API Error' }] },
    });
  }
  if (response.say !== undefined) {
    emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: response.say }] },
    });
  }
  if (response.error !== undefined) {
    emit({
      type: 'result',
      subtype: response.error.subtype,
      is_error: true,
      errors: response.error.errors ?? [],
      terminal_reason: response.error.terminalReason ?? null,
      session_id: sessionId,
    });
    process.exit(response.error.exitCode ?? 1);
  }
  for (const { name, input } of response.tools ?? []) {
    callTool(name, input, () => {
      if (name === 'Bash') spawnSync('sh', ['-c', input.command], { stdio: 'ignore' });
      if (name === 'Write') {
        const path = resolve(input.file_path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, input.content);
      }
    });
  }
  for (const step of response.steps ?? []) {
    const call =
      step.write === undefined
        ? ['Bash', { command: `git commit -m '${step.commit}'` }]
        : ['Write', { file_path: join(process.cwd(), step.write.path), content: '' }];
    callTool(...call, () => doStep(step));
  }
  if (response.pendingCall === true) {
    emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'toolu_pending', name: 'Bash', input: {} }] },
    });
  }
  if (response.afterTools === 'hang') {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    record({ child: child.pid });
    setInterval(() => undefined, 1_000);
  } else {
    finish();
  }
}

function doStep(step) {
  if (step.write !== undefined) {
    const path = join(process.cwd(), step.write.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, step.write.content);
  } else if (step.commit !== undefined) {
    const git = (a) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Claude Stub', '-c', 'user.email=stub@factory.invalid', ...a],
        { stdio: 'ignore' },
      );
    git(['add', '--all']);
    git(['commit', '--quiet', '--no-verify', '--no-gpg-sign', '--message', step.commit]);
  }
}

function finish() {
  const apiError =
    response.apiError ??
    (response.limit === undefined ? undefined : { error: 'rate_limit', status: 429 });
  if (apiError !== undefined) {
    if (response.limit !== undefined) {
      emit({ type: 'rate_limit_event', rate_limit_info: response.limit, session_id: sessionId });
    }
    emit({
      type: 'assistant',
      error: apiError.error,
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'API Error' }] },
      session_id: sessionId,
    });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: apiError.status,
      result: 'API Error',
      session_id: sessionId,
    });
    process.exit(1);
  }
  if (response.result !== undefined) {
    const path = join(process.cwd(), '.factory/result.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(response.result));
  }
  const printed = (response.printEnv ?? []).map((name) => `${name}=${process.env[name] ?? ''}\n`);
  const text =
    response.output === undefined ? `${printed.join('')}Done.` : JSON.stringify(response.output);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: sessionId,
    total_cost_usd: 0.42,
    usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
    modelUsage: {
      'claude-stub-model': {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 0,
        costUSD: 0.42,
        costBasis: 'list',
      },
    },
  });
}
