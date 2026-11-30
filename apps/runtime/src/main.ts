/**
 * The runtime's composition root. `start.ts` is the process entry that loads
 * it, for `factory start` and for the scenario tests.
 *
 * Environment: FACTORY_HOME (default ~/.factory), FACTORY_PORT (overrides the
 * configured port; 0 picks a free one).
 */
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { appendEvent, openDatabase } from '@factory/db';
import {
  ConfigError,
  RUNTIME_HOST,
  ensureHomeDirs,
  githubSettings,
  isProcessAlive,
  readConfig,
  readRuntimeRecord,
  readToken,
  removeRuntimeRecord,
  resolveHome,
  writeRuntimeRecord,
  type HarnessConfig,
} from '@factory/home';
import {
  ClaudeCodeHarness,
  FakeHarness,
  FakeScriptError,
  loadFakeScript,
  redactingHarness,
  type AgentHarness,
  type HarnessDetection,
} from '@factory/harness';
import {
  API_KEY_MISSING,
  describeAccountChangeState,
  createLearningRedactor,
  secretsFromEnv,
  FEATURE_RECIPE_VERSIONS,
} from '@factory/domain';
import { GitHubPort, TokenSource } from '@factory/github';
import { BackupService } from './backups.js';
import { BudgetService } from './budgets.js';
import { accountChangeState, AccountChangeService, settleAccounts } from './account-change.js';
import { AccountPauseTimer } from './account-pause.js';
import { HarnessAccountService } from './harness-accounts.js';
import { HarnessRuns } from './harness-runs.js';
import { clockFromEnv } from './clock.js';
import { createApp, type RuntimeStatus } from './app.js';
import { InboxService } from './inbox.js';
import { ArtifactStore } from './artifacts.js';
import { onboardingEnvironment, runDoctor, staleConfigKeys } from './doctor.js';
import { OnboardingService } from './onboarding.js';
import { ConfigImportService } from './config-import.js';
import { FactoryLevelService } from './factory-level.js';
import { JobService } from './jobs.js';
import { jobLogs } from './logs.js';
import { ActivityService } from './activity.js';
import { Outbox } from './outbox.js';
import { ProjectService } from './projects.js';
import { RepositoryService } from './repositories.js';
import { StageScheduler } from './scheduler.js';
import { CRASH_POINTS, TaskScheduler } from './execution.js';
import { recoverTasks } from './recovery.js';
import { CleanupWorker, openMissingCleanupItems } from './cleanup.js';
import { Merger } from './merger.js';
import { GitHubPauseGate } from './github-pause.js';
import { GitHubPoller } from './poller.js';
import { createFromIssue, IssueIntakePoller } from './issue-intake.js';
import { secretScansOf, type SecretScanDeps } from './secret-scan.js';
import { learnSecretVariables } from './secret-variables.js';
import { enterRestoreHold, holdReason, refuseGitHub } from './restore-hold.js';
import { takeOverRestore } from './restore-takeover.js';
import { RestoredJobs } from './restore-resume.js';
import { RestoreService } from './restores.js';
import { RetentionService } from './retention.js';
import { applyLeaseKnobs, parseLeaseKnobs } from './sweeper.js';

const ACTOR = 'system:runtime';

function log(message: string): void {
  process.stderr.write(`factory runtime: ${message}\n`);
}

function fail(message: string): never {
  process.stderr.write(`factory runtime: ${message}\n`);
  process.exit(1);
}

/** Test-only lease knobs (ADR-0024); an unknown value is refused, never ignored. */
const leaseKnobs = parseLeaseKnobs(process.env);
if (!leaseKnobs.ok) fail(leaseKnobs.error);
applyLeaseKnobs(leaseKnobs.knobs);

/** The clock of the long waits; a scenario may move it (ADR-0091). */
const clockChoice = clockFromEnv(process.env);
if (!clockChoice.ok) fail(clockChoice.error);
const { clock } = clockChoice;

const home = resolveHome();
const config = (() => {
  try {
    return readConfig(home);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
})();
const token = readToken(home);
if (config === undefined || token === undefined) {
  fail(`factory home ${home.root} is not initialized. Run: factory init`);
}
ensureHomeDirs(home);

/**
 * Secret values never reach history (ADR-0011): the values of the runtime's
 * secret-named variables and the factory's own token, plus known secret
 * patterns, are redacted from every database write, Artifact, Harness prompt
 * and output, and from this process's own output (the runtime log). The
 * GitHub token is learned too, whatever its variable is called, and again
 * each time the token reference resolves (ADR-0033).
 */
const redaction = createLearningRedactor([
  ...secretsFromEnv(process.env),
  { name: 'FACTORY_TOKEN', value: token },
]);
const redact = redaction.redact;
const github = githubSettings(config);
const githubToken = new TokenSource(github.tokenReference, process.env, redaction.learn);
githubToken.primeRedaction();
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stream.write = (chunk: unknown, ...rest: unknown[]) =>
    write(
      typeof chunk === 'string'
        ? redact(chunk)
        : chunk instanceof Uint8Array
          ? redact(Buffer.from(chunk).toString('utf8'))
          : chunk,
      ...rest,
    );
}

// Node would print an uncaught error from native code, past the redacted streams.
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (err: unknown) => {
    process.stderr.write(
      `factory runtime: ${event}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}

const existing = readRuntimeRecord(home);
if (existing !== undefined && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
  fail(`a runtime is already running for ${home.root} (pid ${String(existing.pid)})`);
}

const version = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
const portEnv = process.env['FACTORY_PORT'];
const requestedPort = portEnv === undefined || portEnv === '' ? config.port : Number(portEnv);
if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
  fail(`invalid port: ${String(portEnv)}`);
}

const database = openDatabase(home.dbPath, { redact });
/** Before anything else is made or started: a restored factory starts in Restore Hold (ADR-0098). */
const restored = takeOverRestore({
  db: database.db,
  home,
  workspaceRoot: config.workspaceRoot,
  clock,
});
if (restored.kind === 'refused') {
  database.close();
  fail(restored.problem);
}
const held = restored.kind === 'held';
if (held) {
  enterRestoreHold();
  log('this factory is in Restore Hold: nothing runs, and nothing outside it changes');
}
// The Factory Level (ADR-0056): created on the first start, `config.json`'s concurrency.global copied in once.
const factoryLevel = new FactoryLevelService(database.db, () => {
  configChanged();
});
factoryLevel.ensure(config);
/** The variables a human marked secret, learned before a Harness is probed and on each change (ADR-0087). */
const learnMarked = () => {
  learnSecretVariables(factoryLevel.show().config, process.env, redaction.learn);
};
learnMarked();
const configChanged = () => {
  learnMarked();
  budgets.startPeriods();
  notify();
};

/**
 * The Harness with these settings, or why there can't be one. API-key billing
 * is a permission expansion (ADR-0015): the runtime's key reaches every Claude
 * Code Harness Run, so without a key it can't be honoured.
 */
function buildHarness(
  settings: HarnessConfig,
): { ok: true; harness: AgentHarness } | { ok: false; problem: string } {
  if (settings.id === 'claude-code') {
    const apiKey = process.env['ANTHROPIC_API_KEY'] ?? '';
    if (settings.billing === 'api_key' && apiKey === '') {
      return { ok: false, problem: `harness 'claude-code': ${API_KEY_MISSING}` };
    }
    const harness = new ClaudeCodeHarness({
      command: settings.command,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      env: process.env,
      // An agent that read the API token could decide its own Approvals.
      protectedPaths: [
        ...[home.tokenPath, home.spoolDir],
        // SQLite keeps recent rows beside the database.
        ...['', '-wal', '-shm'].map((suffix) => home.dbPath + suffix),
      ],
      billing:
        settings.billing === 'api_key' ? { kind: 'api_key', apiKey } : { kind: 'subscription' },
      ...(settings.prices === undefined ? {} : { prices: settings.prices }),
    });
    return { ok: true, harness: redactingHarness(harness, redact) };
  }
  try {
    // The Run counts survive a restart, so a restarted runtime goes on with the next response.
    const harness = new FakeHarness(
      loadFakeScript(settings.script),
      `${settings.script}.runs.json`,
    );
    return { ok: true, harness: redactingHarness(harness, redact) };
  } catch (err) {
    if (err instanceof FakeScriptError) {
      return { ok: false, problem: `harness 'fake': ${err.message}` };
    }
    throw err;
  }
}

/** Why a detected Harness can't be driven: no Run would be honest. */
function detectionProblem(id: string, found: HarnessDetection): string | undefined {
  if (!found.installed) return `harness '${id}' is not installed: ${found.problems.join('; ')}`;
  return found.problems.length === 0
    ? undefined
    : `harness '${id}' ${found.version ?? ''} can't be used: ${found.problems.join('; ')}`;
}

async function usableHarness(
  settings: HarnessConfig,
): Promise<
  { ok: true; harness: AgentHarness; detection: HarnessDetection } | { ok: false; problem: string }
> {
  const built = buildHarness(settings);
  if (!built.ok) return built;
  const { harness } = built;
  const detection = await harness.detect();
  const problem = detectionProblem(harness.id, detection);
  return problem === undefined ? { ok: true, harness, detection } : { ok: false, problem };
}

/** Set once every part the runtime wakes exists. */
let notify = (): void => undefined;
/** Test-only fault injection (ADR-0012); an unknown point is refused, never ignored. */
const crashEnv = process.env['FACTORY_TEST_CRASH_AT'];
const crashAt = CRASH_POINTS.find((p) => p === crashEnv);
if (crashEnv !== undefined && crashAt === undefined) {
  fail(`unknown FACTORY_TEST_CRASH_AT: ${crashEnv}`);
}
const harnessRuns = new HarnessRuns({
  db: database.db,
  crashAt,
  clock,
  onCommit: () => {
    notify();
  },
  log,
});
const accounts = new HarnessAccountService(database.db, clock, () => {
  notify();
});
/**
 * The Harness comes from runtime configuration only, and from the active Harness
 * Account: an account change is applied here, before recovery reads what was
 * left running, and a hand edit is never adopted (ADR-0096).
 */
const harnessConfig =
  // In Restore Hold no Harness is used, and no account change is applied.
  config.harness === undefined || held
    ? undefined
    : await settleAccounts({
        db: database.db,
        home,
        accounts,
        file: config.harness,
        checkRuns: () => {
          harnessRuns.check();
        },
        problem: async (settings) => {
          const found = await usableHarness(settings);
          return found.ok ? undefined : found.problem;
        },
        crash: () => {
          if (crashAt === 'account_change.after_activate') process.kill(process.pid, 'SIGKILL');
        },
        log,
      });
/** Nothing may start a Harness Run now, so a Harness that can't be used must not stop the runtime. */
const harnessHeld = describeAccountChangeState(accountChangeState(database.db)) !== undefined;
const usable = harnessConfig === undefined ? undefined : await usableHarness(harnessConfig);
if (usable?.ok === false) {
  if (!harnessHeld) fail(usable.problem);
  log(`${usable.problem}; no Harness is used until the account change or hand edit is settled`);
}
const { harness, detection } =
  usable?.ok === true ? usable : { harness: undefined, detection: undefined };
if (harness !== undefined) {
  if (detection.credentials === 'absent') {
    log(`warning: harness '${harness.id}' reports no login; its Runs will fail until there is one`);
  }
}

const startedAt = new Date();
let state: RuntimeStatus['state'] = 'running';
let port = 0;

const outbox = new Outbox(database.db);
const artifacts = new ArtifactStore(database.db, home.root, redact);
const holder = `runtime:${String(process.pid)}`;
const accountPause = new AccountPauseTimer({
  db: database.db,
  clock,
  onChange: () => {
    notify();
  },
});
const budgets = new BudgetService(database.db, clock, () => {
  notify();
});
/**
 * Crash recovery (ADR-0012), before anything is scheduled and before the API
 * listens: every Task a previous runtime left in progress is re-attached,
 * resumed, retried or blocked. Only with a Harness: without one nothing runs.
 */
const recovered =
  harness === undefined
    ? []
    : await recoverTasks({
        db: database.db,
        holder,
        spoolRoot: home.spoolDir,
        harnessRuns,
        onCommit: () => undefined,
        log,
      });

const backups = new BackupService({
  database,
  home,
  workspaceRoot: config.workspaceRoot,
  version,
  redact,
  clock,
  crashAt,
  onCommit: () => {
    notify();
  },
  log,
});
backups.recover();
const retention = new RetentionService({
  db: database.db,
  clock,
  homeRoot: home.root,
  artifacts,
  crashAt,
  onCommit: () => {
    notify();
  },
  log,
});
if (!held) retention.settle();

/** A cancel a crash cut short opens its cleanup item now (ADR-0027). */
if (!held) openMissingCleanupItems(database.db);

/** Test-only (ADR-0034): new Jobs freeze this earlier `feature` Recipe version; unknown is refused. */
const recipeEnv = process.env['FACTORY_TEST_RECIPE_VERSION'];
const recipeVersion = FEATURE_RECIPE_VERSIONS.find((v) => String(v) === recipeEnv);
if (recipeEnv !== undefined && recipeVersion === undefined) {
  fail(`unknown FACTORY_TEST_RECIPE_VERSION: ${recipeEnv}`);
}

const scheduler = new StageScheduler({
  db: database.db,
  holder,
  harness,
  harnessRuns,
  artifacts,
  spoolRoot: home.spoolDir,
  onCommit: () => {
    notify();
  },
  log: (message) => process.stderr.write(`factory runtime: ${message}\n`),
});
// A rate limit pauses every GitHub call until the reset (ADR-0045).
const githubPause = new GitHubPauseGate({
  db: database.db,
  clock,
  onChange: () => {
    notify();
    poller.wake();
    intake.wake();
  },
  log,
});
// The token reference is resolved for each request, never held (ADR-0033).
const githubPort = new GitHubPort({
  apiBaseUrl: github.apiBaseUrl,
  token: () => githubToken.resolve(),
  refuse: refuseGitHub,
  rateLimit: githubPause,
});
// Carries out the cleanup a human decided after a cancel: Worktrees, the PR, its branch (ADR-0043).
const cleanup = new CleanupWorker(
  database.db,
  githubPort,
  () => {
    notify();
  },
  log,
);
const tasks = new TaskScheduler({
  db: database.db,
  harness,
  harnessRuns,
  harnessVersion: detection?.version ?? null,
  globalConcurrency: () => factoryLevel.globalConcurrency(),
  artifacts,
  workspaceRoot: config.workspaceRoot,
  runtimeEnv: process.env,
  spoolRoot: home.spoolDir,
  cacheDir: home.cacheDir,
  recovered,
  ...(crashAt === undefined ? {} : { crashAt }),
  github: githubPort,
  redact,
  knownSecrets: redaction.known,
  onCommit: () => {
    notify();
  },
  log,
});
if (tasks.leaseHolder !== holder) throw new Error('lease holders disagree');
// The secret-scan Gate outside Attempts and pushes: open PRs, merges and decisions (ADR-0090).
const scan: SecretScanDeps = {
  db: database.db,
  knownSecrets: redaction.known,
  onCommit: () => {
    notify();
  },
  log,
};
// Polls each open PR whose Job waits in merge_approval (ADR-0037).
const poller = new GitHubPoller({
  db: database.db,
  github: githubPort,
  pause: githubPause,
  artifacts,
  redact,
  scan,
  crashAt,
  pollIntervalMs: github.pollIntervalMs,
  checksGraceMs: github.checksGraceMs,
  onCommit: () => {
    notify();
  },
  log,
});
// Offers each newly labeled issue of an intake Repository as an issue_job item (#112, ADR-0072).
const intake = new IssueIntakePoller({
  db: database.db,
  github: githubPort,
  pause: githubPause,
  pollIntervalMs: github.pollIntervalMs,
  onCommit: () => {
    notify();
  },
  log,
});
// Merges an approved PR under human_approval (ADR-0038); a transient failure retries at the poll interval.
const merger = new Merger({
  db: database.db,
  github: githubPort,
  scan,
  retryMs: github.pollIntervalMs,
  onCommit: () => {
    notify();
  },
  log,
});
notify = () => {
  if (held) {
    outbox.notify();
    return;
  }
  accountPause.schedule();
  harnessRuns.enforceBudgets();
  budgets.closeFinished();
  outbox.notify();
  scheduler.wake();
  tasks.wake();
  cleanup.wake();
  merger.wake();
};

const jobs = new JobService(
  database.db,
  notify,
  async (jobId) => {
    await Promise.all([scheduler.cancelJob(jobId), tasks.cancelJob(jobId)]);
  },
  artifacts,
  recipeVersion,
);

const repositories = new RepositoryService(database.db, config.workspaceRoot, notify);
const doctor = () =>
  runDoctor(
    process.env,
    { token: githubToken, apiBaseUrl: github.apiBaseUrl },
    harnessConfig?.id === 'claude-code' ? harnessConfig.command : 'claude',
    harnessConfig?.id === 'claude-code' ? harnessConfig.billing : undefined,
    staleConfigKeys(home, factoryLevel.show()),
    repositories.undetectedProfiles(),
  );
// The onboarding wizard (ADR-0074): its finish checks read doctor's probes.
const onboarding = new OnboardingService(
  database.db,
  repositories,
  async () => onboardingEnvironment(await doctor()),
  notify,
);
onboarding.ensure();
const accountChanges = new AccountChangeService({
  db: database.db,
  home,
  accounts,
  budgets,
  onCommit: () => {
    notify();
  },
});
const restores = new RestoreService({
  db: database.db,
  github: githubPort,
  homeRoot: home.root,
  clock,
  onCommit: () => {
    notify();
  },
});
const restoredJobs = new RestoredJobs({
  db: database.db,
  github: githubPort,
  homeRoot: home.root,
  onCommit: () => {
    notify();
  },
});
const app = createApp({
  token,
  status: () => ({
    state,
    pid: process.pid,
    version,
    startedAt: startedAt.toISOString(),
    uptimeMs: Date.now() - startedAt.getTime(),
    host: RUNTIME_HOST,
    port,
    home: home.root,
    workspaceRoot: config.workspaceRoot,
    database: { journalMode: database.journalMode, migrations: database.appliedMigrations },
    harness:
      harness === undefined
        ? null
        : {
            id: harness.id,
            version: detection.version,
            installed: detection.installed,
            credentials: detection.credentials,
            billing: harnessConfig?.id === 'claude-code' ? harnessConfig.billing : null,
          },
    account: accounts.activePause(),
    accountChange: accountChanges.state(),
    github: { pause: githubPause.state() },
    backups: backups.state(),
    retention: retention.show(),
    restore: restores.current(),
    onboarding: onboarding.show(),
  }),
  github: () => ({ pause: githubPause.state() }),
  accounts,
  accountChanges,
  backups,
  retention,
  restores,
  restoredJobs,
  holdReason: () => holdReason(database.db),
  budgets,
  doctor,
  factoryLevel,
  onboarding,
  configImport: new ConfigImportService(database.db, configChanged),
  projects: new ProjectService(database.db, notify),
  repositories,
  jobs,
  createJobFromIssue: async (input) => {
    const id = await createFromIssue(
      {
        db: database.db,
        github: githubPort,
        createJob: (tx, job, opts) => jobs.createIn(tx, job, opts),
      },
      input,
    );
    notify();
    return id;
  },
  inbox: new InboxService(
    database.db,
    artifacts,
    notify,
    harnessConfig?.id === 'claude-code' ? harnessConfig.billing : null,
    // A Blocker Approval's "cancel the Job" is the cancel operation itself (ADR-0026).
    (jobId, input) => jobs.cancel(jobId, input),
    githubPort,
    // A contract step's follow-up Job (#110): created with the decision, by its decider.
    (tx, input, opts) => jobs.createIn(tx, input, opts),
    scan,
    clock,
  ),
  artifacts,
  logs: (jobId) => jobLogs(database.db, artifacts, jobId),
  secretScans: (jobId) => secretScansOf(database.db, jobId),
  activity: new ActivityService(database.db, redaction.redactUnfinished),
  redact,
  outbox,
  requestShutdown: () => {
    shutdown('api');
  },
});

// No createServer option is passed, so serve() returns a plain node:http Server.
const server = serve({ fetch: app.fetch, hostname: RUNTIME_HOST, port: requestedPort }, (info) => {
  port = info.port;
  database.db.transaction((tx) => {
    appendEvent(tx, {
      entityKind: 'runtime',
      entityId: 'runtime',
      type: 'runtime.started',
      actor: ACTOR,
      payload: { pid: process.pid, version, port },
    });
  });
  outbox.start();
  if (!held) {
    scheduler.start();
    tasks.start();
    cleanup.start();
    githubPause.start();
    accountPause.schedule();
    budgets.startPeriods();
    poller.start();
    intake.start();
    merger.start();
    retention.start();
  }
  writeRuntimeRecord(home, {
    pid: process.pid,
    host: RUNTIME_HOST,
    port,
    startedAt: startedAt.toISOString(),
    version,
  });
  process.stdout.write(
    `factory runtime ${version} listening on http://${RUNTIME_HOST}:${String(port)} (pid ${String(process.pid)})\n`,
  );
}) as Server;

server.on('error', (err) => {
  database.close();
  fail(`cannot listen on ${RUNTIME_HOST}:${String(requestedPort)}: ${err.message}`);
});

function shutdown(reason: string): void {
  if (state === 'stopping') return;
  state = 'stopping';
  process.stdout.write(`factory runtime stopping (${reason})\n`);
  const force = setTimeout(() => {
    server.closeAllConnections();
  }, 3_000);
  force.unref();
  // Ends every SSE stream; events written from here on are released at the next start.
  outbox.close();
  githubPause.close();
  accountPause.close();
  budgets.close();
  // A Harness Run in flight is cancelled; its Stage Run is resumed at the next start.
  // So is a developer Harness Run or verification command; its Attempt is recovered at the next start.
  const stopped = Promise.all([
    scheduler.close(),
    tasks.close(),
    cleanup.close(),
    poller.close(),
    intake.close(),
    merger.close(),
    backups.close(),
    retention.close(),
  ]);
  server.close(() => {
    void stopped.then(() => {
      finish(reason);
    });
  });
  server.closeIdleConnections();
}

function finish(reason: string): void {
  database.db.transaction((tx) => {
    appendEvent(tx, {
      entityKind: 'runtime',
      entityId: 'runtime',
      type: 'runtime.stopped',
      actor: ACTOR,
      payload: { reason },
    });
  });
  database.close();
  const record = readRuntimeRecord(home);
  if (record?.pid === process.pid) removeRuntimeRecord(home);
  process.stdout.write('factory runtime stopped\n');
  process.exit(0);
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
