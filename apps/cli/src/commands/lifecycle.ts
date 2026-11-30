import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isProcessAlive,
  readConfig,
  readRuntimeRecord,
  readToken,
  resolveHome,
  runtimeUrl,
} from '@factory/home';
import {
  API_KEY_BILLING_NOTE,
  type BackupsState,
  type Retention,
  type Restore,
  type Billing,
  type GitHubState,
  type Onboarding,
  describeAccountChangeState,
  describeAccountPause,
  describeBackups,
  describeRetention,
  describeRestore,
  type AccountChangeState,
  type AccountPause,
} from '@factory/domain';
import { findRuntime, RuntimeClient } from '../client.js';

/** Exit code for `status` when the runtime is not running (LSB convention). */
export const EXIT_NOT_RUNNING = 3;

interface StatusBody {
  state: string;
  pid: number;
  version: string;
  uptimeMs: number;
  host: string;
  port: number;
  workspaceRoot: string;
  database: { journalMode: string; migrations: number };
  harness: { id: string; version: string | null; billing: Billing | null } | null;
  accountChange?: AccountChangeState;
  account?: { name: string; pause: AccountPause | null } | null;
  github: GitHubState;
  backups: BackupsState;
  retention: Retention;
  restore: Restore | null;
  onboarding: Pick<Onboarding, 'steps' | 'lastCompleted' | 'next' | 'finished'>;
}

export async function start(): Promise<number> {
  const home = resolveHome();
  const token = readToken(home);
  if (readConfig(home) === undefined || token === undefined) {
    process.stderr.write(`Factory home ${home.root} is not initialized. Run: factory init\n`);
    return 1;
  }
  const found = findRuntime(home);
  if (found.kind === 'running') {
    process.stdout.write(
      `Runtime already running (pid ${String(found.record.pid)}) at ${found.client.url}\n`,
    );
    return 0;
  }

  const entry = fileURLToPath(import.meta.resolve('@factory/runtime'));
  const log = openSync(home.runtimeLogPath, 'a', 0o600);
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: ['ignore', log, log],
    env: process.env,
  });
  closeSync(log);
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new Error('failed to spawn the runtime process');

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) break;
    const record = readRuntimeRecord(home);
    if (record?.pid === pid) {
      const client = new RuntimeClient(runtimeUrl(record), token);
      const res = await client.request('GET', '/v1/status').catch(() => undefined);
      if (res?.ok === true) {
        process.stdout.write(`Runtime started (pid ${String(pid)}) at ${client.url}\n`);
        process.stdout.write(`  log: ${home.runtimeLogPath}\n`);
        return 0;
      }
    }
    await sleep(100);
  }
  process.stderr.write(
    `Runtime failed to start (pid ${String(pid)}). See the log: ${home.runtimeLogPath}\n`,
  );
  return 1;
}

export async function status(opts: { json: boolean }): Promise<number> {
  const home = resolveHome();
  const found = findRuntime(home);
  if (found.kind === 'not_running') {
    if (opts.json) process.stdout.write(JSON.stringify({ state: 'not_running' }) + '\n');
    else process.stdout.write('Runtime: not running\n');
    return EXIT_NOT_RUNNING;
  }
  let body: StatusBody;
  try {
    body = await found.client.json<StatusBody>('GET', '/v1/status');
  } catch (err) {
    process.stderr.write(
      `Runtime process ${String(found.record.pid)} exists but is not responding at ` +
        `${found.client.url}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(body) + '\n');
    return 0;
  }
  const change =
    body.accountChange === undefined ? undefined : describeAccountChangeState(body.accountChange);
  process.stdout.write(
    `Runtime: ${body.state}\n` +
      (body.restore === null ? '' : `  restore:        ${describeRestore(body.restore)}\n`) +
      `  pid:            ${String(body.pid)}\n` +
      `  url:            http://${body.host}:${String(body.port)}\n` +
      `  version:        ${body.version}\n` +
      `  uptime:         ${formatUptime(body.uptimeMs)}\n` +
      `  workspace root: ${body.workspaceRoot}\n` +
      `  database:       journal ${body.database.journalMode}, ${String(body.database.migrations)} migration(s) applied\n` +
      `  harness:        ${body.harness === null ? 'none configured (queued Stages wait)' : `${body.harness.id} ${body.harness.version ?? '(version unknown)'}`}\n` +
      (body.harness?.billing === 'api_key'
        ? `  billing:        ${API_KEY_BILLING_NOTE}\n`
        : body.harness?.billing === 'subscription'
          ? '  billing:        your subscription login (no credential passed)\n'
          : '') +
      (body.account == null
        ? ''
        : `  account:        ${body.account.name}, ${body.account.pause === null ? 'not paused' : describeAccountPause(body.account.pause)}\n`) +
      (change === undefined ? '' : `  account change: ${change}\n`) +
      `  github:         ${describePause(body.github)}\n` +
      `  backup:         ${describeBackups(body.backups)}\n` +
      `  retention:      ${describeRetention(body.retention)}\n` +
      `  setup:          ${describeOnboarding(body.onboarding)}\n`,
  );
  return 0;
}

/** The onboarding wizard's progress (ADR-0074): the last step completed, and where it resumes. */
export function describeOnboarding(o: StatusBody['onboarding']): string {
  if (o.finished) return 'finished';
  const done = o.lastCompleted === null ? 0 : o.steps.indexOf(o.lastCompleted) + 1;
  return `${String(done)} of ${String(o.steps.length)} steps completed, resumes at ${String(o.next)} (the dashboard's /setup)`;
}

/** The GitHub-wide pause (ADR-0045): a rate limit is capacity; calls resume at the reset. */
export function describePause(github: GitHubState): string {
  const p = github.pause;
  return p === null
    ? 'not paused'
    : `paused until ${p.pausedUntil} (rate limited, HTTP ${String(p.status)}, since ${p.pausedAt}); no GitHub call is made until then, and calls resume on their own`;
}

export async function stop(): Promise<number> {
  const home = resolveHome();
  const found = findRuntime(home);
  if (found.kind === 'not_running') {
    process.stdout.write('Runtime: not running\n');
    return 0;
  }
  const { pid } = found.record;
  try {
    await found.client.json('POST', '/v1/shutdown');
  } catch (err) {
    // Never signal a pid we could not confirm is our runtime (pid reuse).
    process.stderr.write(
      `Could not ask runtime pid ${String(pid)} to stop at ${found.client.url}: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  if (await waitForExit(pid, 10_000)) {
    process.stdout.write(`Runtime stopped (pid ${String(pid)})\n`);
    return 0;
  }
  process.stderr.write(`Runtime pid ${String(pid)} did not exit within 10s\n`);
  return 1;
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }
  return false;
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${String(s)}s` : `${String(Math.floor(s / 60))}m ${String(s % 60)}s`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
