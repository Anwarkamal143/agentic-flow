/**
 * The Claude Code Harness (ARCHITECTURE §6): drives the installed `claude` CLI
 * headless (`--print`, `--output-format stream-json`), one process per Harness
 * Harness Run, under the Tier 0 guardrail like any process the factory starts.
 *
 * - **Flags.** `detect` checks every flag the adapter passes against the
 *   installed version's `--help` (shared with `factory doctor` through
 *   {@link probeClaudeCode}). A flag the CLI hides from `--help` but accepts
 *   (`--max-turns`) can't be checked offline; it is listed as unverified, and a
 *   CLI that rejects it fails the Harness Run with its own reason.
 * - **Policy.** The Role's tool policy (Effective Configuration) becomes
 *   `--tools`, `--allowed-tools` and `--disallowed-tools`, under
 *   `--permission-mode dontAsk`: anything the policy doesn't allow is denied,
 *   never prompted for. No settings file is loaded (`--setting-sources ''`), so
 *   neither the Repository's `.claude/` nor the operator's own settings can
 *   widen the policy; no MCP server and no skill is loaded either.
 * - **Hooks.** `--settings` names a file the factory writes for each Harness
 *   Run, with its one hook (ADR-0103). Each tool call must have the hook's
 *   decision, or the Harness Run is stopped and not accepted (ADR-0104). A
 *   guardrail: the check may come after a tool has run, and in Tier 0 the
 *   records can be forged. Not tested with the real Claude Code.
 * - **Session.** The adapter picks the Session id (`--session-id`, a UUID), so
 *   it is known, and recorded, before the process starts.
 * - **Prompt.** Given on stdin (a file in the spool), never on the command
 *   line.
 * - **Output.** The stream is read from the spool's output file while the
 *   process runs (progress events) and once it ends (the `result` event: the
 *   final text, usage, and whether it failed). A Harness Run whose stream has no
 *   successful `result` fails, with the reason the CLI gave.
 * - **Usage.** Token counts are what the CLI reports (`actual`). The cost
 *   follows what the Harness Run was actually billed to, as the `init` event's
 *   `apiKeySource` reports it (`harnessRunCost`): the subscription login
 *   gives `unknown/subscription` (the CLI's list-price `costUSD` is not what
 *   it cost); an API key gives an `estimated` cost from the configured price
 *   table, else the CLI's per-model list price (ADR-0015).
 * - **Version.** Detected once at startup and recorded on each Attempt; the
 *   CLI's auto-updater is off in every Harness Run (`DISABLE_AUTOUPDATER=1`), so a Harness Run
 *   doesn't update the CLI under the runtime.
 * - **Credentials.** Under `subscription` billing (the default) none is
 *   passed: the guardrail env has no secret, so the CLI uses its stored login
 *   (found through `HOME`), and an `ANTHROPIC_API_KEY` in the runtime's
 *   environment never reaches it. Under `api_key` billing, exactly that key is
 *   added to each Harness Run's env, so the Harness and every command it runs
 *   can read it (ADR-0015).
 * - **GitHub.** Locked out (ADR-0032): every Role denies `Bash(gh:*)`, and
 *   the guarded env never has the GitHub credentials (`ENV_SCRUBBED`). A
 *   guardrail: the `gh` login on disk stays readable under Tier 0.
 *
 * Everything the CLI prints is untrusted: the runtime validates the output,
 * and the reason text only explains a failure.
 */
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  harnessRunCost,
  toolsOf,
  type Billing,
  type HarnessLimit,
  type ModelTokens,
  type PriceTable,
  type ToolPolicy,
} from '@factory/domain';
import { z } from 'zod';
import {
  checkHooks,
  CLAUDE_CODE_HOOKS_VERSION,
  HookTracker,
  prepareHooks,
  supportsHooks,
} from './claude-hooks.js';
import {
  attachGuarded,
  guardrailEnv,
  spawnGuarded,
  type GuardedExit,
  type GuardedProcess,
} from './guardrail.js';
import type {
  AgentHarness,
  HarnessDetection,
  HarnessEvent,
  HarnessExit,
  HarnessRawResult,
  HarnessReattachInput,
  HarnessRun,
  HarnessStartInput,
  HarnessUsage,
} from './index.js';

/** Every flag the adapter passes that the CLI must list in `--help`. */
export const CLAUDE_CODE_FLAGS: readonly string[] = [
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

/** Flags the adapter passes that the CLI accepts but doesn't list in `--help`: not checkable offline. */
export const CLAUDE_CODE_UNLISTED_FLAGS: readonly string[] = ['--max-turns'];

const PROBE_TIMEOUT_MS = 10_000;
const POLL_MS = 200;
/** A failure reason is cut to this many characters. */
const MAX_REASON = 500;

export interface ClaudeCodeProbe {
  /** The executable, when found. */
  path: string | undefined;
  version: string | null;
  /** Flags of {@link CLAUDE_CODE_FLAGS} the installed `--help` doesn't list. */
  missingFlags: string[];
  /** Flags of {@link CLAUDE_CODE_UNLISTED_FLAGS} the installed `--help` doesn't list either. */
  unverifiedFlags: string[];
  /** `claude auth status` exit code; `null` when it couldn't run. Never its output. */
  loggedIn: boolean | null;
  /** Why the adapter can't drive it. Empty when it can. */
  problems: string[];
}

/**
 * Checks an installed Claude Code: its version, every flag the adapter needs,
 * and whether it has a login (exit code only). `command` is a path, or a name
 * looked up on `env.PATH`. Harness Runs with the guardrail's env, so no secret reaches it.
 */
export async function probeClaudeCode(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<ClaudeCodeProbe> {
  const path = isAbsolute(command) ? command : findExecutable(command, env['PATH']);
  const none = { path, version: null, missingFlags: [], unverifiedFlags: [], loggedIn: null };
  if (path === undefined) {
    return { ...none, problems: [`\`${command}\` was not found on PATH`] };
  }
  const probeEnv = guardrailEnv(env, {});
  const version = await run(path, ['--version'], probeEnv);
  const parsed = version.ok
    ? /\d+\.\d+(?:\.\d+)?/.exec(version.stdout.split('\n', 1)[0] ?? '')
    : null;
  if (parsed === null) {
    return {
      ...none,
      problems: [`\`${path} --version\` ${version.ok ? 'printed no version' : version.reason}`],
    };
  }
  const help = await run(path, ['--help'], probeEnv);
  const listed = (flag: string) =>
    help.ok && new RegExp(`(^|[\\s,])${flag}(?=[\\s,=<\\[]|$)`, 'm').test(help.stdout);
  const missingFlags = CLAUDE_CODE_FLAGS.filter((f) => !listed(f));
  const auth = await run(path, ['auth', 'status'], probeEnv);
  return {
    path,
    version: parsed[0],
    missingFlags,
    unverifiedFlags: CLAUDE_CODE_UNLISTED_FLAGS.filter((f) => !listed(f)),
    loggedIn: auth.ok ? true : auth.reason.startsWith('exited') ? false : null,
    problems: [
      ...(supportsHooks(parsed[0])
        ? []
        : [
            `Claude Code ${parsed[0]} would let a tool call go ahead when the factory's hook fails; the factory needs ${CLAUDE_CODE_HOOKS_VERSION} or later`,
          ]),
      ...(!help.ok
        ? [`\`${path} --help\` ${help.reason}`]
        : missingFlags.length === 0
          ? []
          : [
              `Claude Code ${parsed[0]} does not list ${missingFlags.join(', ')} in --help; the adapter needs ${missingFlags.length === 1 ? 'it' : 'them'}`,
            ]),
    ],
  };
}

/** Resolves a command against PATH the way a shell would: the first executable file wins. */
export function findExecutable(command: string, pathVar: string | undefined): string | undefined {
  for (const dir of (pathVar ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, command);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here, or not executable
    }
  }
  return undefined;
}

export interface ClaudeCodeOptions {
  /** The `claude` executable: a path, or a name looked up on the runtime's PATH. */
  command: string;
  /** `--model`, when set; otherwise the CLI's default. */
  model?: string;
  /** The runtime's environment, for `detect` (filtered through the guardrail). */
  env: NodeJS.ProcessEnv;
  /**
   * What each Harness Run is billed to. `api_key`: `apiKey` is passed as
   * `ANTHROPIC_API_KEY` (ADR-0015). Default `subscription`: no credential.
   */
  billing?: ClaudeCodeBilling;
  /** Prices for cost estimates under `api_key` billing. */
  prices?: PriceTable;
  /** Files the hook lets no agent read, such as the factory's API token. */
  protectedPaths?: readonly string[];
}

export type ClaudeCodeBilling = { kind: 'subscription' } | { kind: 'api_key'; apiKey: string };

/** The command line of one Harness Run (the prompt goes on stdin). Pure. */
export function claudeCodeArgs(input: {
  sessionRef: string;
  policy: ToolPolicy;
  /** The factory's settings file, with its hook. */
  settings: string;
  maxTurns?: number;
  model?: string;
}): string[] {
  const tools = toolsOf(input.policy);
  return [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--session-id',
    input.sessionRef,
    '--setting-sources',
    '',
    '--settings',
    input.settings,
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--tools',
    tools.join(','),
    ...(input.policy.allow.length === 0 ? [] : ['--allowed-tools', ...input.policy.allow]),
    ...(input.policy.deny.length === 0 ? [] : ['--disallowed-tools', ...input.policy.deny]),
    ...(input.maxTurns === undefined ? [] : ['--max-turns', String(input.maxTurns)]),
    ...(input.model === undefined ? [] : ['--model', input.model]),
  ];
}

/** What a Harness Run's re-attach needs. One from before hooks has no `hooks`, so nothing confirms it. */
const TokenSchema = z.object({ sessionRef: z.string(), hooks: z.string().optional() });
type Token = z.infer<typeof TokenSchema>;

export class ClaudeCodeHarness implements AgentHarness {
  readonly id = 'claude-code';
  readonly capabilities = ['structured_output', 'cancel'] as const;
  private path: string | undefined;

  constructor(private readonly opts: ClaudeCodeOptions) {}

  async detect(): Promise<HarnessDetection> {
    const probe = await probeClaudeCode(this.opts.command, this.opts.env);
    this.path = probe.path;
    return {
      installed: probe.path !== undefined && probe.version !== null,
      version: probe.version,
      credentials: probe.loggedIn === null ? 'unknown' : probe.loggedIn ? 'present' : 'absent',
      problems: probe.problems,
    };
  }

  start(input: HarnessStartInput): Promise<HarnessRun> {
    const command =
      this.path ??
      (isAbsolute(this.opts.command)
        ? this.opts.command
        : findExecutable(this.opts.command, this.opts.env['PATH']));
    if (command === undefined) {
      return Promise.reject(new Error(`\`${this.opts.command}\` was not found on PATH`));
    }
    const sessionRef = randomUUID();
    const { settings, value } = prepareHooks(input.spool, {
      cwd: input.cwd,
      home: input.env['HOME'] ?? homedir(),
      protectedPaths: this.opts.protectedPaths ?? [],
    });
    const proc = spawnGuarded({
      command,
      args: claudeCodeArgs({
        sessionRef,
        settings,
        policy: input.policy,
        ...(input.limits.maxTurns === undefined ? {} : { maxTurns: input.limits.maxTurns }),
        ...(this.opts.model === undefined ? {} : { model: this.opts.model }),
      }),
      cwd: input.cwd,
      // The version detected at startup is the one recorded on each Attempt: no update mid-way.
      env: { ...input.env, DISABLE_AUTOUPDATER: '1', ...this.credentialEnv() },
      timeoutMs: input.limits.wallClockMs,
      spool: input.spool,
      input: input.prompt,
    });
    return Promise.resolve(
      claudeRun(
        proc,
        { sessionRef, hooks: value },
        input.spool,
        input.limits.wallClockMs,
        this.costing(),
      ),
    );
  }

  /** The credential a Harness Run gets: the API key under `api_key` billing, else none. */
  private credentialEnv(): Record<string, string> {
    const billing = this.opts.billing;
    return billing?.kind === 'api_key' ? { ANTHROPIC_API_KEY: billing.apiKey } : {};
  }

  /** What a Harness Run's usage is costed with: the billing set up for it, and the prices. */
  private costing(): Costing {
    return { billing: this.opts.billing?.kind ?? 'subscription', prices: this.opts.prices };
  }

  /** A Harness Run started by an earlier runtime: watched to its end, never started again. */
  reattach(input: HarnessReattachInput): Promise<HarnessRun | undefined> {
    const token = TokenSchema.parse(JSON.parse(input.token));
    const proc = attachGuarded({
      spool: input.spool,
      startedAt: input.startedAt,
      timeoutMs: input.limits.wallClockMs,
    });
    if (proc === undefined) return Promise.resolve(undefined);
    return Promise.resolve(
      claudeRun(proc, token, input.spool, input.limits.wallClockMs, this.costing()),
    );
  }
}

function claudeRun(
  proc: GuardedProcess,
  token: Token,
  spool: string,
  wallClockMs: number,
  costing: Costing,
): HarnessRun {
  const { sessionRef, hooks } = token;
  const expected = hooks === undefined ? undefined : { value: hooks, sessionRef };
  const result = proc.exit.then((e) => ({
    ...rawResult(e, wallClockMs, costing),
    hooks: checkHooks(spool, expected),
  }));
  return {
    executionId: `claude_${randomBytes(8).toString('hex')}`,
    sessionRef,
    ...(proc.pid === undefined
      ? {}
      : { pid: proc.pid, process: { pid: proc.pid, token: JSON.stringify(token) } }),
    events: tailEvents(join(spool, 'output'), result, new HookTracker(spool, expected)),
    result,
    cancel: () => proc.cancel().then(() => undefined),
  };
}

/** How the Harness Run ended, from its process's exit and the stream it left. */
function rawResult(e: GuardedExit, wallClockMs: number, costing: Costing): HarnessRawResult {
  const stream = parseClaudeStream(e.output);
  const usage = usageOf(stream, costing);
  if (e.cancelled)
    return { exit: { kind: 'cancelled' }, output: e.output, usage, durationMs: e.durationMs };
  if (e.timedOut) {
    return {
      exit: { kind: 'timed_out', afterMs: wallClockMs },
      output: e.output,
      usage,
      durationMs: e.durationMs,
    };
  }
  const code = e.code ?? 128;
  const limit = limitOf(stream);
  const failed = (reason: string): HarnessRawResult => ({
    exit: {
      kind: 'exited',
      code: code === 0 ? 1 : code,
      reason: cut(reason),
      ...(limit === undefined ? {} : { limit }),
    } satisfies HarnessExit,
    output: e.output,
    usage,
    durationMs: e.durationMs,
  });
  const res = stream.result;
  if (res === undefined) {
    return failed(
      `Claude Code ended without a result event${
        stream.lastText === undefined ? '' : `; it last printed: ${stream.lastText}`
      }`,
    );
  }
  if (res.isError || code !== 0) return failed(`Claude Code reported ${describeFailure(res)}`);
  return {
    exit: { kind: 'exited', code: 0 },
    output: res.text ?? '',
    usage,
    durationMs: e.durationMs,
  };
}

function describeFailure(res: NonNullable<ClaudeStream['result']>): string {
  const kind = [
    res.subtype !== undefined && res.subtype !== 'success' ? res.subtype : res.terminalReason,
    res.apiErrorStatus === undefined ? undefined : `API status ${String(res.apiErrorStatus)}`,
  ]
    .filter((p) => p !== undefined)
    .join(', ');
  const detail = res.errors.length > 0 ? res.errors.join('; ') : (res.text ?? '');
  return `${kind === '' ? 'an error' : kind}${detail === '' ? '' : `: ${detail}`}`;
}

function cut(text: string): string {
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}…` : text;
}

/** What a Harness Run's usage is costed with. */
interface Costing {
  /** The billing set up for the Harness Run (whether the key was in its env); unset for a progress event. */
  billing: Billing | undefined;
  prices: PriceTable | undefined;
}

/**
 * A Harness Run's usage. `billing` is what the factory set up (so a Harness
 * Run given the key says so even if it died before reporting anything); the
 * cost follows what the Harness reported paying with.
 */
function usageOf(stream: ClaudeStream, costing: Costing): HarnessUsage {
  const u = stream.result?.usage;
  const cost = harnessRunCost({
    billedTo: stream.billedTo,
    models: stream.result?.models ?? [],
    prices: costing.prices,
  });
  return {
    tag: u?.inputTokens == null || u.outputTokens === null ? 'unknown' : 'actual',
    inputTokens: u?.inputTokens ?? null,
    outputTokens: u?.outputTokens ?? null,
    cacheReadTokens: u?.cacheReadTokens ?? null,
    cacheWriteTokens: u?.cacheWriteTokens ?? null,
    ...cost,
    ...(costing.billing === undefined ? {} : { billing: costing.billing }),
  };
}

/**
 * What the `init` event's `apiKeySource` says a Harness Run is billed to: `none` is
 * the CLI's own login; `ANTHROPIC_API_KEY` the key the factory passed. Any
 * other source is not one the factory set up, so it is left unknown.
 */
function billedToOf(apiKeySource: string | undefined): Billing | undefined {
  if (apiKeySource === 'none') return 'subscription';
  if (apiKeySource === 'ANTHROPIC_API_KEY') return 'api_key';
  return undefined;
}

// ---- the stream ---------------------------------------------------------------

const ResultEventSchema = z.looseObject({
  type: z.literal('result'),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().nullable().optional(),
  errors: z.array(z.string()).optional(),
  terminal_reason: z.string().nullable().optional(),
  api_error_status: z.number().nullable().optional(),
  usage: z
    .looseObject({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
    })
    .optional(),
  /** Per model (Claude Code 2.1.x); `costUSD` is a list price (`costBasis: "list"`). */
  modelUsage: z
    .record(
      z.string(),
      z.looseObject({
        inputTokens: z.number().optional(),
        outputTokens: z.number().optional(),
        cacheReadInputTokens: z.number().optional(),
        cacheCreationInputTokens: z.number().optional(),
        costUSD: z.number().optional(),
      }),
    )
    .optional(),
});

const InitEventSchema = z.looseObject({
  type: z.literal('system'),
  subtype: z.literal('init'),
  apiKeySource: z.string().optional(),
});

/**
 * The account's limits, as Claude Code 2.1.332 declares them. `resetsAt` is in
 * seconds. `rejected` doesn't by itself mean that the Harness Run failed.
 */
const RateLimitEventSchema = z.looseObject({
  type: z.literal('rate_limit_event'),
  rate_limit_info: z.looseObject({
    status: z.enum(['allowed', 'allowed_warning', 'rejected']),
    resetsAt: z.number().int().positive().optional().catch(undefined),
  }),
});

/**
 * Claude Code's own error about an API request, never the agent's text. An
 * assistant event without one means that the Harness Run went on.
 */
const ApiErrorEventSchema = z.looseObject({
  type: z.literal('assistant'),
  error: z.string().optional(),
  /** Set when a subagent's request failed; the Harness Run itself can go on. */
  parent_tool_use_id: z.string().nullable().optional(),
});

const AssistantEventSchema = z.looseObject({
  type: z.literal('assistant'),
  message: z.looseObject({
    content: z.array(
      z.looseObject({ type: z.string(), text: z.string().optional(), name: z.string().optional() }),
    ),
  }),
});

const DeniedEventSchema = z.looseObject({
  type: z.literal('system'),
  subtype: z.literal('permission_denied'),
  tool_name: z.string().optional(),
});

/** What a Harness Run's stream says, as far as the factory reads it. */
export interface ClaudeStream {
  /** The last `result` event. */
  result:
    | {
        subtype: string | undefined;
        isError: boolean;
        text: string | undefined;
        errors: string[];
        terminalReason: string | undefined;
        apiErrorStatus: number | undefined;
        /** `null`: the Harness didn't say, so it is unknown. */
        usage:
          | {
              inputTokens: number | null;
              outputTokens: number | null;
              cacheReadTokens: number | null;
              cacheWriteTokens: number | null;
            }
          | undefined;
        /** `modelUsage`, per model. */
        models: ModelTokens[];
      }
    | undefined;
  /** What the Harness Run was billed to, from the `init` event; `undefined` when it didn't say. */
  billedTo: Billing | undefined;
  /** The last `rate_limit_event`. */
  rateLimit: { status: string; resetsAt: number | undefined } | undefined;
  /** The last top-level assistant event's API error (`rate_limit`, …), if it has one. */
  apiError: string | undefined;
  /** The last line that isn't a stream event (the CLI's own error message, usually). */
  lastText: string | undefined;
}

/** Reads a Harness Run's stream-json output (stdout and stderr interleaved). Lines that aren't events are skipped. Pure. */
export function parseClaudeStream(output: string): ClaudeStream {
  let result: ClaudeStream['result'];
  let billedTo: Billing | undefined;
  let rateLimit: ClaudeStream['rateLimit'];
  let apiError: string | undefined;
  let lastText: string | undefined;
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const value = parseLine(trimmed);
    if (value === undefined) {
      lastText = cut(trimmed);
      continue;
    }
    const init = InitEventSchema.safeParse(value);
    if (init.success) {
      billedTo = billedToOf(init.data.apiKeySource);
      continue;
    }
    const limited = RateLimitEventSchema.safeParse(value);
    if (limited.success) {
      const { status, resetsAt } = limited.data.rate_limit_info;
      rateLimit = { status, resetsAt };
      continue;
    }
    const failed = ApiErrorEventSchema.safeParse(value);
    if (failed.success) {
      if (failed.data.parent_tool_use_id == null) apiError = failed.data.error;
      continue;
    }
    const r = ResultEventSchema.safeParse(value);
    if (!r.success) continue;
    result = {
      subtype: r.data.subtype,
      isError: r.data.is_error === true,
      text: r.data.result ?? undefined,
      errors: r.data.errors ?? [],
      terminalReason: r.data.terminal_reason ?? undefined,
      apiErrorStatus: r.data.api_error_status ?? undefined,
      usage: tokensOf(r.data),
      models: Object.entries(r.data.modelUsage ?? {}).map(([model, m]) => ({
        model,
        inputTokens: m.inputTokens ?? 0,
        outputTokens: m.outputTokens ?? 0,
        cacheReadTokens: m.cacheReadInputTokens ?? 0,
        cacheWriteTokens: m.cacheCreationInputTokens ?? 0,
        listCostUsd: m.costUSD ?? null,
      })),
    };
  }
  return { result, billedTo, rateLimit, apiError, lastText };
}

const API_ERROR_LIMITS: Readonly<Record<string, HarnessLimit['kind']>> = {
  rate_limit: 'rate_limited',
  overloaded: 'overloaded',
  authentication_failed: 'login',
  oauth_org_not_allowed: 'login',
  account_on_hold: 'login',
  verification_required: 'login',
  cloud_credential_error: 'login',
  billing_error: 'credit',
};
const API_STATUS_LIMITS: Readonly<Record<number, HarnessLimit['kind']>> = {
  401: 'login',
  402: 'credit',
  429: 'rate_limited',
  529: 'overloaded',
};

/**
 * The limit a failed Harness Run met, from Claude Code's structured events
 * only: its error name, or else the result's API status. A rate limit is the
 * Usage Window's if the last `rate_limit_event` was `rejected`; otherwise it is
 * temporary. Pure.
 */
function limitOf(stream: ClaudeStream): HarnessLimit | undefined {
  const { result, apiError, rateLimit } = stream;
  const status = result?.apiErrorStatus;
  const kind =
    (apiError === undefined ? undefined : API_ERROR_LIMITS[apiError]) ??
    (status === undefined ? undefined : API_STATUS_LIMITS[status]);
  if (kind !== 'rate_limited' || rateLimit?.status !== 'rejected') {
    return kind === undefined ? undefined : { kind, resetAt: null };
  }
  const { resetsAt } = rateLimit;
  // A time no date can hold is no reset time.
  const reset = resetsAt === undefined ? undefined : new Date(resetsAt * 1000);
  return {
    kind: 'usage_window',
    resetAt: reset === undefined || Number.isNaN(reset.getTime()) ? null : reset.toISOString(),
  };
}

/**
 * The tokens a result reports. Cached input is input too: the Harness Run read
 * it. A count that `usage` leaves out is taken from the per-model counts if
 * every model has it; otherwise it is unknown, never zero.
 */
function tokensOf(
  r: z.infer<typeof ResultEventSchema>,
): NonNullable<ClaudeStream['result']>['usage'] {
  const u = r.usage;
  if (u === undefined) return undefined;
  const models = Object.values(r.modelUsage ?? {});
  const overModels = (key: 'cacheReadInputTokens' | 'cacheCreationInputTokens') => {
    const counts = models.map((m) => m[key]).filter((n) => n !== undefined);
    return models.length === 0 || counts.length < models.length
      ? null
      : counts.reduce((a, b) => a + b, 0);
  };
  const cacheReadTokens = u.cache_read_input_tokens ?? overModels('cacheReadInputTokens');
  const cacheWriteTokens = u.cache_creation_input_tokens ?? overModels('cacheCreationInputTokens');
  return {
    inputTokens:
      u.input_tokens === undefined || cacheReadTokens === null || cacheWriteTokens === null
        ? null
        : u.input_tokens + cacheReadTokens + cacheWriteTokens,
    outputTokens: u.output_tokens ?? null,
    cacheReadTokens,
    cacheWriteTokens,
  };
}

function parseLine(line: string): unknown {
  if (!line.startsWith('{')) return undefined;
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/** The events of one stream line. */
function eventsOf(line: string): HarnessEvent[] {
  const value = parseLine(line.trim());
  if (value === undefined) return [];
  const assistant = AssistantEventSchema.safeParse(value);
  if (assistant.success) {
    return assistant.data.message.content.flatMap((c): HarnessEvent[] =>
      c.type === 'text' && c.text !== undefined && c.text !== ''
        ? [{ kind: 'text', text: c.text }]
        : c.type === 'tool_use'
          ? [{ kind: 'progress', message: `tool ${c.name ?? '?'}` }]
          : [],
    );
  }
  const denied = DeniedEventSchema.safeParse(value);
  if (denied.success) {
    return [{ kind: 'progress', message: `denied tool ${denied.data.tool_name ?? '?'}` }];
  }
  const result = ResultEventSchema.safeParse(value);
  if (result.success) {
    // A progress event (counted, not stored): the Run's recorded usage comes from its whole stream.
    const stream = parseClaudeStream(line);
    return [{ kind: 'usage', usage: usageOf(stream, { billing: undefined, prices: undefined }) }];
  }
  return [];
}

/**
 * The Harness Run's events, read from its output file as it grows, until the Harness Run has
 * ended and the file is read to its end.
 */
async function* tailEvents(
  path: string,
  ended: Promise<unknown>,
  hooks: HookTracker,
): AsyncGenerator<HarnessEvent> {
  const state = { ended: false };
  void ended.then(() => {
    state.ended = true;
  });
  let offset = 0;
  let pending = '';
  let reported = false;
  for (;;) {
    const finished = state.ended;
    const chunk = readFrom(path, offset);
    offset += chunk.length;
    pending += chunk.toString('utf8');
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      yield* eventsOf(line);
      // Once a tool has run, its decision must be there. The end checks everything again.
      const problem = hooks.read(line) && !reported ? hooks.problem('running') : undefined;
      if (problem === undefined) continue;
      reported = true;
      yield { kind: 'hook_unconfirmed', problem };
    }
    if (finished) {
      if (pending !== '') yield* eventsOf(pending);
      return;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** What the file holds from `offset` on (nothing, when it doesn't exist yet). */
function readFrom(path: string, offset: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return Buffer.alloc(0);
  }
  try {
    const size = statSync(path).size;
    if (size <= offset) return Buffer.alloc(0);
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

type RunResult = { ok: true; stdout: string } | { ok: false; reason: string };

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err === null) {
          resolve({ ok: true, stdout });
        } else if (err.killed) {
          resolve({ ok: false, reason: `timed out after ${String(PROBE_TIMEOUT_MS / 1000)}s` });
        } else {
          resolve({
            ok: false,
            reason:
              typeof err.code === 'number'
                ? `exited with code ${String(err.code)}`
                : 'could not run',
          });
        }
      },
    );
  });
}
