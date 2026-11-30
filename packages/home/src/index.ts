/**
 * The factory home directory (default `~/.factory`, overridable with FACTORY_HOME).
 * Shared by the CLI and the runtime. Holds files only: the database inside it is
 * owned by the runtime, which is its single writer.
 *
 *   token          API bearer token, mode 0600
 *   config.json    bootstrap config (workspace root, port, Harness, GitHub); factory-wide
 *                  settings live in the database's Factory Level (ADR-0056)
 *   runtime.json   pid record of the running runtime (pidfile)
 *   factory.db     SQLite database (runtime only)
 *   artifacts/     immutable Artifact contents, named by content hash (runtime only)
 *   logs/runtime.log
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  BillingSchema,
  DEFAULT_CHECKS_GRACE_MS,
  DEFAULT_GITHUB_API_BASE_URL,
  GitHubApiBaseUrlSchema,
  PriceTableSchema,
  TokenReferenceTextSchema,
  tokenReferenceOf,
  type AccountSettings,
  type TokenReference,
} from '@factory/domain';
import { z } from 'zod';

export const DEFAULT_PORT = 7420;
export const RUNTIME_HOST = '127.0.0.1';

export interface FactoryHome {
  readonly root: string;
  readonly tokenPath: string;
  readonly configPath: string;
  readonly runtimeRecordPath: string;
  readonly dbPath: string;
  readonly artifactDir: string;
  readonly logDir: string;
  readonly runtimeLogPath: string;
  /**
   * Spool directories of the processes the factory starts (pid, start time,
   * exit status, raw output), so they can outlive a runtime crash. Each is
   * removed once its process's end is recorded (ADR-0012).
   */
  readonly spoolDir: string;
  /**
   * The package managers' shared cache (npm cache, pnpm store, yarn cache),
   * used by every Worktree's setup run (ADR-0047). Created on first use.
   */
  readonly cacheDir: string;
  /** What `factory restore` left for the first start of a restored home (ADR-0098). */
  readonly restorePath: string;
  /** Where a running backup works before it copies anything out (ADR-0097). Emptied at each start. */
  readonly backupWorkDir: string;
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): FactoryHome {
  // The comment tells the dashboard's bundler (Turbopack) this is a runtime path, not a file to trace.
  const root = resolve(
    /*turbopackIgnore: true*/ env['FACTORY_HOME'] ?? join(homedir(), '.factory'),
  );
  const logDir = join(root, 'logs');
  return {
    root,
    tokenPath: join(root, 'token'),
    configPath: join(root, 'config.json'),
    runtimeRecordPath: join(root, 'runtime.json'),
    dbPath: join(root, 'factory.db'),
    artifactDir: join(root, 'artifacts'),
    logDir,
    runtimeLogPath: join(logDir, 'runtime.log'),
    spoolDir: join(root, 'run'),
    cacheDir: join(root, 'cache'),
    restorePath: join(root, 'restore.json'),
    backupWorkDir: join(root, 'backup-work'),
  };
}

export function ensureHomeDirs(home: FactoryHome): void {
  mkdirSync(home.root, { recursive: true, mode: 0o700 });
  chmodSync(home.root, 0o700);
  mkdirSync(home.logDir, { recursive: true, mode: 0o700 });
  mkdirSync(home.artifactDir, { recursive: true, mode: 0o700 });
  mkdirSync(home.spoolDir, { recursive: true, mode: 0o700 });
}

// ---- config ---------------------------------------------------------------

/**
 * Which Harness the runtime drives. Runtime configuration is the only way to
 * choose it: the runtime has no other switch. Unset: no Harness, so queued
 * Stages wait.
 */
export const HarnessConfigSchema = z.discriminatedUnion('id', [
  z.object({
    id: z.literal('fake'),
    /** The Fake Harness's YAML script. */
    script: z.string().refine((p) => isAbsolute(p), 'must be an absolute path'),
  }),
  z
    .object({
      id: z.literal('claude-code'),
      /** The `claude` executable: an absolute path, or a name looked up on the runtime's PATH. */
      command: z.string().min(1).default('claude'),
      /** `--model` for every Run; the CLI's default when unset. */
      model: z.string().min(1).optional(),
      /**
       * How Harness Runs are billed. `subscription` (default): the operator's
       * own `claude` login, and no credential is passed. `api_key`: the
       * runtime's `ANTHROPIC_API_KEY` is passed to every Claude Code Harness
       * Run, so the Harness and every command it runs can read it (Tier 0 is
       * a guardrail, not isolation). A permission expansion (ADR-0015).
       */
      billing: BillingSchema.default('subscription'),
      /** USD per million tokens by model, for cost estimates under `api_key`; else the CLI's list price. */
      prices: PriceTableSchema.optional(),
    })
    .strict(),
]);
export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;

/** The settings that say which Harness Account Harness Runs use (ADR-0092). */
export function accountSettings(harness: HarnessConfig): AccountSettings {
  return {
    harnessId: harness.id,
    billing: harness.id === 'claude-code' ? harness.billing : null,
  };
}

export const FactoryConfigSchema = z.object({
  version: z.literal(1),
  workspaceRoot: z.string().min(1),
  port: z.number().int().min(0).max(65535),
  harness: HarnessConfigSchema.optional(),
  /**
   * Stale (ADR-0056): `global` is copied into the Factory Level once, on the
   * first start with the Factory Level, and ignored after; `factory doctor`
   * warns while it is set. Still accepted so an older file stays valid.
   */
  concurrency: z
    .object({ global: z.number().int().min(1).max(64).optional() })
    .strict()
    .optional(),
  /**
   * How the factory reaches GitHub (ADR-0033). `token`: a token reference,
   * `gh` (the `gh` login, the default) or `env:NAME`, never a token value.
   * `apiBaseUrl`: GitHub's REST API (tests point it at the fake GitHub).
   * `pollIntervalMs`: how often each open PR is polled (default 30 s, Q23).
   * `checksGraceMs`: how long after a push no check reported still means
   * "wait" (default 2 min, Q13; ADR-0037).
   */
  github: z
    .object({
      token: TokenReferenceTextSchema.optional(),
      apiBaseUrl: GitHubApiBaseUrlSchema.optional(),
      pollIntervalMs: z.number().int().min(100).max(3_600_000).optional(),
      checksGraceMs: z.number().int().min(0).max(86_400_000).optional(),
    })
    .strict()
    .optional(),
});
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;

export interface GitHubSettings {
  tokenReference: TokenReference;
  apiBaseUrl: string;
  pollIntervalMs: number;
  checksGraceMs: number;
}

/** Each open PR is polled every 30 s unless `github.pollIntervalMs` says otherwise (Q23). */
export const DEFAULT_GITHUB_POLL_INTERVAL_MS = 30_000;

/** The GitHub settings `config` sets, or the defaults (`gh`, github.com). */
export function githubSettings(config: FactoryConfig): GitHubSettings {
  return {
    tokenReference: tokenReferenceOf(config.github?.token ?? 'gh'),
    apiBaseUrl: (config.github?.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, ''),
    pollIntervalMs: config.github?.pollIntervalMs ?? DEFAULT_GITHUB_POLL_INTERVAL_MS,
    checksGraceMs: config.github?.checksGraceMs ?? DEFAULT_CHECKS_GRACE_MS,
  };
}

/**
 * Throws a {@link ConfigError} naming each invalid field and why. Values are
 * never quoted in it: a field may hold a secret by mistake.
 */
export function readConfig(home: FactoryHome): FactoryConfig | undefined {
  const raw = readIfExists(home.configPath);
  if (raw === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${home.configPath} is not valid JSON`);
  }
  const parsed = FactoryConfigSchema.safeParse(json);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (i) => `${i.path.length === 0 ? '(top level)' : i.path.join('.')}: ${i.message}`,
    );
    throw new ConfigError(`${home.configPath} is invalid: ${problems.join('; ')}`);
  }
  return parsed.data;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function writeConfig(home: FactoryHome, config: FactoryConfig): void {
  writeFileSync(
    home.configPath,
    JSON.stringify(FactoryConfigSchema.parse(config), null, 2) + '\n',
    {
      mode: 0o600,
    },
  );
}

/**
 * Replaces only `config.json`'s Harness settings (an account change, ADR-0096);
 * everything else in it stays as it is. Renamed into place, so a crash leaves
 * the old file or the new one.
 */
export function writeHarnessConfig(home: FactoryHome, harness: HarnessConfig): void {
  const config = JSON.parse(readFileSync(home.configPath, 'utf8')) as Record<string, unknown>;
  const next = `${home.configPath}.new`;
  const content = { ...config, harness: HarnessConfigSchema.parse(harness) };
  writeFileSync(next, JSON.stringify(content, null, 2) + '\n', { mode: 0o600 });
  renameSync(next, home.configPath);
}

// ---- token ----------------------------------------------------------------

/** Creates the API token. Never overwrites an existing one. */
export function createToken(home: FactoryHome): void {
  writeFileSync(home.tokenPath, randomBytes(32).toString('hex') + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  chmodSync(home.tokenPath, 0o600);
}

export function readToken(home: FactoryHome): string | undefined {
  const raw = readIfExists(home.tokenPath)?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

// ---- restore ---------------------------------------------------------------

/**
 * What `factory restore` did (ADR-0098). It writes no database: the new home's
 * runtime takes these paths over at its first start. Never read after that.
 */
export const RestoreRecordSchema = z
  .object({
    version: z.literal(1),
    backupId: z.string(),
    restoredAt: z.string(),
    /** The workspace root in the backup. */
    previousWorkspaceRoot: z.string(),
    /** Each Repository's new Factory Clone, by its id. */
    clones: z.record(z.string(), z.string()),
  })
  .strict();
export type RestoreRecord = z.infer<typeof RestoreRecordSchema>;

export function writeRestoreRecord(home: FactoryHome, record: RestoreRecord): void {
  writeFileSync(home.restorePath, JSON.stringify(record, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
}

/** Undefined when this home wasn't restored, or the file isn't valid. */
export function readRestoreRecord(home: FactoryHome): RestoreRecord | undefined {
  const raw = readIfExists(home.restorePath);
  if (raw === undefined) return undefined;
  const parsed = RestoreRecordSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

// ---- runtime record (pidfile) ---------------------------------------------

export const RuntimeRecordSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string(),
  port: z.number().int().positive(),
  startedAt: z.string(),
  version: z.string(),
});
export type RuntimeRecord = z.infer<typeof RuntimeRecordSchema>;

export function readRuntimeRecord(home: FactoryHome): RuntimeRecord | undefined {
  const raw = readIfExists(home.runtimeRecordPath);
  if (raw === undefined) return undefined;
  const parsed = RuntimeRecordSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

/** Written atomically (a temp file, then a rename), so a reader never sees it half-written. */
export function writeRuntimeRecord(home: FactoryHome, record: RuntimeRecord): void {
  const tmp = `${home.runtimeRecordPath}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600 });
  renameSync(tmp, home.runtimeRecordPath);
}

export function removeRuntimeRecord(home: FactoryHome): void {
  rmSync(home.runtimeRecordPath, { force: true });
}

export function runtimeUrl(record: RuntimeRecord): string {
  return `http://${record.host}:${String(record.port)}`;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}
