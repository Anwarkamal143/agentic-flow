/**
 * Environment checks behind `GET /v1/doctor` (PRODUCT_SPEC §13). Detects the
 * tools the factory shells out to, as seen from the runtime's own PATH, and
 * whether credentials are present.
 *
 * Credentials are reported as present/absent only. A value is tested for being
 * non-empty and never copied, logged, returned or passed to a probe.
 *
 * Tool output is untrusted: only a parsed version number leaves this module,
 * never the raw text.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  API_KEY_EXPOSURE,
  factoryGlobalConcurrency,
  HOOK_GUARDRAIL_NOTE,
  HOOK_UNTESTED_NOTE,
  staleBootstrapKeys,
  type Billing,
  type FactoryLevel,
  type OnboardingCheckInput,
} from '@factory/domain';
import { readConfig, type FactoryHome } from '@factory/home';
import type { TokenSource } from '@factory/github';
import { findExecutable, probeClaudeCode } from '@factory/harness';

export interface ToolCheck {
  id: 'node' | 'git' | 'gh' | 'claude';
  name: string;
  command: string;
  /** `ok`: found and reported a version. `failed`: found, but `--version` did not work. */
  status: 'ok' | 'missing' | 'failed';
  version?: string;
  path?: string;
  /** What the operator can do about a missing or failed tool. */
  fix?: string;
  /** Things worth knowing that don't make it fail (e.g. a flag that can't be checked). */
  notes?: string[];
}

export interface CredentialCheck {
  id:
    | 'anthropic_api_key'
    | 'claude_oauth_token'
    | 'claude_login'
    | 'gh_token'
    | 'github_token'
    | 'gh_login';
  name: string;
  /** Where presence was looked for: an environment variable name, or a command. */
  source: string;
  present: boolean;
  /** `false` when presence could not be detected safely (then `present` is false too). */
  detected?: false;
}

/**
 * How the configured Claude Code Harness is billed, and what that exposes
 * (ADR-0015). `subscription`: no credential is passed (the CLI's own login).
 * `api_key`: `ANTHROPIC_API_KEY` is passed to every Harness Run.
 */
export type BillingCheck =
  | { mode: 'subscription' }
  | {
      mode: 'api_key';
      credential: 'ANTHROPIC_API_KEY';
      /** Whether it is in the runtime's environment (presence only). */
      present: boolean;
      /** Who can read it. */
      exposure: string;
    };

/**
 * Whether the GitHub token reference resolves (ADR-0033): `gh` runs
 * `gh auth token`, `env:NAME` reads the variable. Only the outcome is
 * reported, never the token, and GitHub itself is not called.
 */
export interface GitHubCheck {
  tokenReference: string;
  apiBaseUrl: string;
  resolves: boolean;
  /** Why it doesn't resolve. */
  problem?: string;
}

/**
 * A `config.json` key the runtime no longer reads (ADR-0056): the Factory Level
 * in the database holds it. Edits to the file have no effect.
 */
export interface StaleConfigKey {
  key: string;
  message: string;
}

export interface UndetectedProfile {
  repositoryId: string;
  name: string;
  message: string;
}

export interface DoctorReport {
  checkedAt: string;
  /** `config.json` keys that are stale; empty when there are none. */
  staleConfigKeys: StaleConfigKey[];
  /** Repositories whose profile was upgraded from v1 without detection (ADR-0060); empty when none. */
  undetectedProfiles: UndetectedProfile[];
  tools: ToolCheck[];
  credentials: CredentialCheck[];
  /** `null` when the configured Harness isn't Claude Code. */
  billing: BillingCheck | null;
  github: GitHubCheck;
}

interface ToolSpec {
  id: ToolCheck['id'];
  name: string;
  command: string;
  install: string;
}

const TOOLS: readonly ToolSpec[] = [
  {
    id: 'node',
    name: 'Node.js',
    command: 'node',
    install: 'Install Node.js 22.12+: https://nodejs.org',
  },
  { id: 'git', name: 'git', command: 'git', install: 'Install git: https://git-scm.com/downloads' },
  {
    id: 'gh',
    name: 'GitHub CLI',
    command: 'gh',
    install: 'Install the GitHub CLI: https://cli.github.com',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    install: 'Install Claude Code: https://docs.claude.com/en/docs/claude-code/setup',
  },
];

const PROBE_TIMEOUT_MS = 10_000;

const ENV_CREDENTIALS: readonly Omit<CredentialCheck, 'present'>[] = [
  { id: 'anthropic_api_key', name: 'Claude API key', source: 'ANTHROPIC_API_KEY' },
  {
    id: 'claude_oauth_token',
    name: 'Claude subscription token',
    source: 'CLAUDE_CODE_OAUTH_TOKEN',
  },
  { id: 'gh_token', name: 'GitHub token', source: 'GH_TOKEN' },
  { id: 'github_token', name: 'GitHub token', source: 'GITHUB_TOKEN' },
];

/**
 * `claudeCommand`: the configured Claude Code Harness's `command`, so doctor
 * checks the same executable the Harness runs (default `claude` on PATH).
 */
export async function runDoctor(
  env: NodeJS.ProcessEnv,
  github: { token: TokenSource; apiBaseUrl: string },
  claudeCommand = 'claude',
  billing?: Billing,
  staleConfigKeys: StaleConfigKey[] = [],
  undetectedProfiles: UndetectedProfile[] = [],
): Promise<DoctorReport> {
  const tools = await Promise.all(
    TOOLS.map((spec) =>
      checkTool(spec.id === 'claude' ? { ...spec, command: claudeCommand } : spec, env),
    ),
  );
  const credentials: CredentialCheck[] = ENV_CREDENTIALS.map((c) => ({
    ...c,
    present: (env[c.source] ?? '') !== '',
  }));
  // The Claude Code Harness's own check (shared with its `detect`): the flags it passes, and its login.
  const claude = tools.find((t) => t.id === 'claude');
  if (claude?.status === 'ok' && claude.path !== undefined) {
    const probe = await probeClaudeCode(claude.path, env);
    if (probe.problems.length > 0) {
      claude.status = 'failed';
      claude.fix = `${probe.problems.join('; ')}. Update Claude Code (\`claude update\`) or pin a version the factory supports.`;
    }
    claude.notes = [
      ...(probe.unverifiedFlags.length === 0
        ? []
        : [
            `${probe.unverifiedFlags.join(', ')} not listed in --help, so not verified; a Run the CLI rejects it for fails with the CLI's reason`,
          ]),
      `hooks: ${HOOK_GUARDRAIL_NOTE}. ${HOOK_UNTESTED_NOTE}`,
    ];
    credentials.push({
      id: 'claude_login',
      name: 'Claude Code login',
      source: 'claude auth status',
      // Exit code only; the output is discarded.
      present: probe.loggedIn === true,
      // `claude auth status` could not run to an exit code, so the login is unknown (#114).
      ...(probe.loggedIn === null ? { detected: false } : {}),
    });
  }
  const gh = tools.find((t) => t.id === 'gh');
  credentials.push({
    id: 'gh_login',
    name: 'GitHub CLI login',
    source: 'gh auth status',
    // Exit code only; the output is discarded. Without the probe env's tokens this
    // reflects gh's stored login, not GH_TOKEN/GITHUB_TOKEN (reported above).
    present: gh?.path !== undefined && (await run(gh.path, ['auth', 'status'], toolEnv(env))).ok,
  });
  const token = await github.token.resolve();
  return {
    checkedAt: new Date().toISOString(),
    staleConfigKeys,
    undetectedProfiles,
    tools,
    credentials,
    billing: billing === undefined ? null : billingCheck(billing, env),
    github: {
      tokenReference: github.token.label,
      apiBaseUrl: github.apiBaseUrl,
      resolves: token.ok,
      ...(token.ok ? {} : { problem: token.problem }),
    },
  };
}

/**
 * The stale keys `config.json` sets now (it is re-read, so an edit after the
 * start is seen). An unreadable file reports nothing here: the runtime started
 * from it, and the next start refuses it with the reason.
 */
export function staleConfigKeys(home: FactoryHome, level: FactoryLevel): StaleConfigKey[] {
  let file;
  try {
    file = readConfig(home);
  } catch {
    return [];
  }
  return staleBootstrapKeys(file).map((key) => ({
    key,
    message:
      `config.json sets ${key}, which the runtime ignores: the Factory Level holds it ` +
      `(now ${String(factoryGlobalConcurrency(level.config))}). Change it with ` +
      `\`factory config set ${key} <n>\` and remove the key from config.json.`,
  }));
}

function billingCheck(billing: Billing, env: NodeJS.ProcessEnv): BillingCheck {
  if (billing === 'subscription') return { mode: 'subscription' };
  return {
    mode: 'api_key',
    credential: 'ANTHROPIC_API_KEY',
    present: (env['ANTHROPIC_API_KEY'] ?? '') !== '',
    exposure: API_KEY_EXPOSURE,
  };
}

async function checkTool(spec: ToolSpec, env: NodeJS.ProcessEnv): Promise<ToolCheck> {
  const base = { id: spec.id, name: spec.name, command: spec.command };
  const path = isAbsolute(spec.command)
    ? existsSync(spec.command)
      ? spec.command
      : undefined
    : findExecutable(spec.command, env['PATH']);
  if (path === undefined) return { ...base, status: 'missing', fix: spec.install };

  const result = await run(path, ['--version'], toolEnv(env));
  const version = result.ok ? parseVersion(result.stdout) : undefined;
  if (version === undefined) {
    return {
      ...base,
      status: 'failed',
      path,
      fix: `\`${spec.command} --version\` ${result.ok ? 'printed no version' : result.reason}. ${spec.install}`,
    };
  }
  return { ...base, status: 'ok', version, path };
}

/** The first `x.y` or `x.y.z` on the first line of `--version` output. */
function parseVersion(stdout: string): string | undefined {
  const firstLine = stdout.split('\n', 1)[0] ?? '';
  return /\d+\.\d+(?:\.\d+)?/.exec(firstLine)?.[0];
}

/**
 * Probes run with a minimal environment: enough to locate their own config,
 * and nothing else, so no credential in the runtime's environment reaches them.
 */
function toolEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR'];
  return Object.fromEntries(keep.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]])));
}

type RunResult = { ok: true; stdout: string } | { ok: false; reason: string };

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err === null) {
          resolve({ ok: true, stdout });
        } else if (err.killed) {
          resolve({ ok: false, reason: `timed out after ${String(PROBE_TIMEOUT_MS / 1000)}s` });
        } else {
          const reason =
            typeof err.code === 'number' ? `exited with code ${String(err.code)}` : 'could not run';
          resolve({ ok: false, reason });
        }
      },
    );
  });
}

/**
 * What the onboarding finish checks read from a doctor report (ADR-0074):
 * node, git and Claude Code's statuses, its login (`null`: not detected
 * safely), and its billing.
 */
export function onboardingEnvironment(
  report: DoctorReport,
): Omit<OnboardingCheckInput, 'repositories'> {
  const status = (id: ToolCheck['id']) =>
    report.tools.find((t) => t.id === id)?.status ?? 'missing';
  const login = report.credentials.find((c) => c.id === 'claude_login');
  return {
    tools: { node: status('node'), git: status('git'), claude: status('claude') },
    claudeLogin: login === undefined || login.detected === false ? null : login.present,
    billing: report.billing?.mode ?? null,
  };
}
