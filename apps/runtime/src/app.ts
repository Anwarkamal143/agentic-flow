import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CancelJobInputSchema,
  RequestReplanInputSchema,
  CreateJobInputSchema,
  AnswerQuestionInputSchema,
  CreateBackupInputSchema,
  DecideInputSchema,
  DeferInputSchema,
  PlanDecisionInputSchema,
  EditPlanInputSchema,
  RequestPlanChangesInputSchema,
  InspectRepositoryInputSchema,
  CreateProjectInputSchema,
  ProjectConfigSchema,
  ResumeAccountInputSchema,
  AccountChangeTargetSchema,
  ConfirmAccountChangeInputSchema,
  ResumeJobInputSchema,
  SetAccountInputSchema,
  SetBudgetInputSchema,
  SetFactoryConfigInputSchema,
  ImportConfigInputSchema,
  SetProjectConfigInputSchema,
  RegisterRepositoryInputSchema,
  ApplyProfileDetectionInputSchema,
  SetProfileFieldInputSchema,
  SetIntakeLabelInputSchema,
  CreateJobFromIssueInputSchema,
  type CreateJobFromIssueInput,
  type AccountChangeState,
  type AccountPause,
  type BackupsState,
  type Retention,
  EnableRetentionInputSchema,
  PreviewRetentionInputSchema,
  type Restore,
  ConfirmOriginalStoppedInputSchema,
  ReleaseRestoreInputSchema,
  type ApiError,
  type Billing,
  type GitHubState,
  type JobLogEntry,
  type Onboarding,
  redactJson,
  type Redactor,
  type SecretScan,
  OnboardingStepInputSchemas,
  OnboardingStepSchema,
  type OnboardingStepInput,
} from '@factory/domain';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { HarnessCredentials } from '@factory/harness';
import type { AccountChangeService } from './account-change.js';
import type { BackupService } from './backups.js';
import type { BudgetService } from './budgets.js';
import type { HarnessAccountService } from './harness-accounts.js';
import type { ActivityService } from './activity.js';
import type { ArtifactStore } from './artifacts.js';
import type { DoctorReport } from './doctor.js';
import type { Outbox } from './outbox.js';
import { MAX_EVENT_PAGE } from './events.js';
import { ApiFailure } from './errors.js';
import type { InboxService } from './inbox.js';
import type { JobService } from './jobs.js';
import type { ProjectService } from './projects.js';
import type { ConfigImportService } from './config-import.js';
import type { FactoryLevelService } from './factory-level.js';
import type { OnboardingService } from './onboarding.js';
import { refusedInHold } from './restore-hold.js';
import type { RestoredJobs } from './restore-resume.js';
import type { RestoreService } from './restores.js';
import type { RetentionService } from './retention.js';
import type { RepositoryService } from './repositories.js';

export interface RuntimeStatus {
  state: 'running' | 'stopping';
  pid: number;
  version: string;
  startedAt: string;
  uptimeMs: number;
  host: string;
  port: number;
  home: string;
  workspaceRoot: string;
  database: { journalMode: string; migrations: number };
  /** The Harness chosen by runtime configuration, or `null` when none is. */
  harness: {
    id: string;
    version: string | null;
    installed: boolean;
    credentials: HarnessCredentials;
    /** Claude Code's billing (ADR-0015); `null` for a Harness without one. */
    billing: Billing | null;
  } | null;
  /** The active Harness Account and its pause, if any (ADR-0094); `null` before a Harness is configured. */
  account: { id: string; name: string; pause: AccountPause | null } | null;
  /** A pending account change or a hand edit, which stops every Harness Run (ADR-0096). */
  accountChange: AccountChangeState;
  /** The GitHub-wide state: the rate-limit pause in force, if any (ADR-0045). */
  github: GitHubState;
  /** The running backup, and the newest that succeeded and failed (ADR-0097). */
  backups: BackupsState;
  /** Retention's period and last run (ADR-0101). */
  retention: Retention;
  /** The restore it was made by, with its Restore Hold (ADR-0098); null when it wasn't restored. */
  restore: Restore | null;
  /** The onboarding wizard's progress (ADR-0074). */
  onboarding: Onboarding;
}

export interface AppDeps {
  token: string;
  status(): RuntimeStatus;
  /** The persisted GitHub-wide state (ADR-0045). */
  github(): GitHubState;
  /** Runs the environment checks (tools, credential presence). */
  doctor(): Promise<DoctorReport>;
  /** The Factory Level: factory-wide configuration (ADR-0056). */
  factoryLevel: FactoryLevelService;
  /** The onboarding wizard's record and finish checks (ADR-0074). */
  onboarding: OnboardingService;
  /** `config export | import` (ADR-0073). */
  configImport: ConfigImportService;
  projects: ProjectService;
  repositories: RepositoryService;
  jobs: JobService;
  /** `job create --from-issue` (#112): reads the issue, creates its Job, returns the Job's id. */
  createJobFromIssue(input: CreateJobFromIssueInput): Promise<string>;
  inbox: InboxService;
  artifacts: ArtifactStore;
  /** The (redacted) Harness and verification output of a Job's Attempts. */
  logs(jobId: string): JobLogEntry[];
  /** Account changes: previewed, confirmed or withdrawn (ADR-0096). */
  accountChanges: AccountChangeService;
  /** Backups of the running factory (ADR-0097). */
  backups: BackupService;
  /** Deleting old, non-essential files, once a human turned it on (ADR-0101). */
  retention: RetentionService;
  /** The restore this factory was made by, if any, and its hold (ADR-0099). */
  restores: RestoreService;
  /** Resumes the Jobs a restore paused (ADR-0100). */
  restoredJobs: RestoredJobs;
  /** Why Restore Hold refuses something now. */
  holdReason(): string;
  /** Budgets and where their periods stand (ADR-0095). */
  budgets: BudgetService;
  /** The Harness Accounts, and what each Harness Run used (ADR-0092). */
  accounts: HarnessAccountService;
  /** The Job's secret scans: rules and places, never values (ADR-0088). */
  secretScans(jobId: string): SecretScan[];
  /** The running Attempts and their redacted tails (ADR-0018). */
  activity: ActivityService;
  outbox: Outbox;
  /** Every JSON response and SSE message is redacted on its way out too (ADR-0087). */
  redact: Redactor;
  /** Begins a graceful shutdown after the response is sent. */
  requestShutdown(): void;
}

/**
 * The runtime HTTP API. Every route, without exception, requires the bearer
 * token from the factory home (ARCHITECTURE §1).
 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const expected = digest(deps.token);

  app.use('*', async (c, next) => {
    const match = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '');
    if (match?.[1] === undefined || !timingSafeEqual(digest(match[1]), expected)) {
      return c.json({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer' });
    }
    await next();
  });

  app.use('*', async (c, next) => {
    if (refusedInHold(c.req.method, c.req.path)) {
      throw new ApiFailure(409, 'restore_hold', deps.holdReason());
    }
    await next();
  });

  // Some responses were never stored (a Repository's manifest, an error naming its
  // input), and some were stored before their secret was known: redact them here.
  app.use('*', async (c, next) => {
    await next();
    if (!(c.res.headers.get('content-type') ?? '').startsWith('application/json')) return;
    const body = await c.res.clone().text();
    const redacted = JSON.stringify(redactJson(JSON.parse(body), deps.redact));
    // Untouched when nothing was redacted: an Artifact's bytes still match its hash.
    if (redacted === JSON.stringify(JSON.parse(body))) return;
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');
    c.res = new Response(redacted, { status: c.res.status, headers });
  });

  app.get('/v1/status', (c) => c.json(deps.status()));
  app.get('/v1/github', (c) => c.json(deps.github()));

  app.get('/v1/harness-accounts', (c) => c.json(deps.accounts.list()));
  app.post('/v1/harness-accounts/:id/set', async (c) => {
    const input = await parseBody(c, SetAccountInputSchema);
    return c.json(deps.accounts.set(c.req.param('id'), input, OPERATOR));
  });
  app.post('/v1/harness-accounts/:id/resume', async (c) => {
    const input = await parseBody(c, ResumeAccountInputSchema);
    return c.json(deps.accounts.resume(c.req.param('id'), input, OPERATOR));
  });
  app.get('/v1/harness-accounts/:id/audit', (c) => c.json(deps.accounts.audit(c.req.param('id'))));

  app.get('/v1/account-changes', (c) => c.json(deps.accountChanges.state()));
  app.get('/v1/account-changes/audit', (c) => c.json(deps.accountChanges.audit()));
  app.post('/v1/account-changes/preview', async (c) => {
    const target = await parseBody(c, AccountChangeTargetSchema);
    return c.json(deps.accountChanges.preview(target));
  });
  app.post('/v1/account-changes/confirm', async (c) => {
    const input = await parseBody(c, ConfirmAccountChangeInputSchema);
    return c.json(deps.accountChanges.confirm(input, OPERATOR));
  });
  app.post('/v1/account-changes/withdraw', (c) => c.json(deps.accountChanges.withdraw(OPERATOR)));

  app.get('/v1/retention', (c) => c.json(deps.retention.show()));
  app.get('/v1/retention/audit', (c) => c.json(deps.retention.audit()));
  app.post('/v1/retention/preview', async (c) => {
    const { days } = await parseBody(c, PreviewRetentionInputSchema);
    return c.json(deps.retention.preview(days, OPERATOR));
  });
  app.post('/v1/retention/enable', async (c) => {
    const input = await parseBody(c, EnableRetentionInputSchema);
    return c.json(deps.retention.enable(input, OPERATOR));
  });
  app.post('/v1/retention/disable', (c) => c.json(deps.retention.disable(OPERATOR)));

  app.get('/v1/restore', (c) => c.json(deps.restores.current()));
  app.get('/v1/restore/audit', (c) => c.json(deps.restores.audit()));
  app.post('/v1/restore/confirm-original-stopped', async (c) => {
    const input = await parseBody(c, ConfirmOriginalStoppedInputSchema);
    return c.json(await deps.restores.confirmOriginalStopped(input, OPERATOR));
  });
  app.post('/v1/restore/check', async (c) => c.json(await deps.restores.check()));
  app.post('/v1/restore/release', async (c) => {
    const input = await parseBody(c, ReleaseRestoreInputSchema);
    return c.json(deps.restores.release(input, OPERATOR));
  });

  app.get('/v1/backups', (c) => c.json(deps.backups.state()));
  app.get('/v1/backups/history', (c) => c.json(deps.backups.list()));
  app.get('/v1/backups/:id', (c) => c.json(deps.backups.get(c.req.param('id'))));
  // It goes on after the response: `GET /v1/backups/:id` says how it ended.
  app.post('/v1/backups', async (c) => {
    const input = await parseBody(c, CreateBackupInputSchema);
    return c.json(deps.backups.start(input.directory, OPERATOR), 202);
  });

  app.get('/v1/budgets', (c) => c.json(deps.budgets.list()));
  app.post('/v1/budgets/set', async (c) => {
    const input = await parseBody(c, SetBudgetInputSchema);
    return c.json(deps.budgets.set(input, OPERATOR));
  });
  app.get('/v1/budgets/:id/audit', (c) => c.json(deps.budgets.audit(c.req.param('id'))));

  app.get('/v1/doctor', async (c) => c.json(await deps.doctor()));

  app.get('/v1/factory/config', (c) => c.json(deps.factoryLevel.show()));
  app.post('/v1/factory/config/set', async (c) => {
    const input = await parseBody(c, SetFactoryConfigInputSchema);
    return c.json(deps.factoryLevel.setKey(input, OPERATOR));
  });
  app.get('/v1/factory/config/audit', (c) => c.json(deps.factoryLevel.audit()));

  app.get('/v1/onboarding', (c) => c.json(deps.onboarding.show()));
  app.get('/v1/onboarding/checks', async (c) => c.json(await deps.onboarding.checks()));
  app.post('/v1/onboarding/steps/:step', async (c) => {
    const step = OnboardingStepSchema.safeParse(c.req.param('step'));
    if (!step.success) return c.json({ error: 'not_found' }, 404);
    const body = await parseBody(c, OnboardingStepInputSchemas[step.data]);
    const input = { step: step.data, ...body } as OnboardingStepInput;
    return c.json(await deps.onboarding.completeStep(input, OPERATOR));
  });

  app.get('/v1/config/export', (c) => c.json(deps.configImport.export()));
  app.post('/v1/config/import', async (c) => {
    const input = await parseBody(c, ImportConfigInputSchema);
    return c.json(deps.configImport.import(input));
  });
  app.get('/v1/config/audit', (c) => c.json(deps.configImport.audit()));

  app.get('/v1/projects', (c) => c.json(deps.projects.list()));
  app.post('/v1/projects', async (c) => {
    const input = await parseBody(c, CreateProjectInputSchema);
    return c.json(deps.projects.create(input), 201);
  });
  app.get('/v1/projects/:ref', (c) => c.json(deps.projects.show(c.req.param('ref'))));
  app.get('/v1/projects/:ref/effective-config', (c) =>
    c.json(deps.projects.effectiveConfig(c.req.param('ref'))),
  );
  app.post('/v1/projects/:id/config', async (c) => {
    const config = await parseBody(c, ProjectConfigSchema);
    return c.json(deps.projects.replaceConfig(c.req.param('id'), config));
  });
  app.post('/v1/projects/:ref/config/set', async (c) => {
    const input = await parseBody(c, SetProjectConfigInputSchema);
    return c.json(deps.projects.setConfigKey(c.req.param('ref'), input));
  });
  app.get('/v1/repositories', (c) => c.json(deps.repositories.listRepositories()));
  app.get('/v1/repositories/:id/effective-config', (c) =>
    c.json(deps.repositories.effectiveConfig(c.req.param('id'))),
  );
  app.post('/v1/repositories/inspect', async (c) => {
    const input = await parseBody(c, InspectRepositoryInputSchema);
    return c.json(await deps.repositories.inspect(input.path));
  });
  app.post('/v1/repositories/:ref/profile/detect', async (c) =>
    c.json(await deps.repositories.detectProfile(c.req.param('ref'))),
  );
  app.post('/v1/repositories/:ref/profile/apply', async (c) => {
    const input = await parseBody(c, ApplyProfileDetectionInputSchema);
    return c.json(deps.repositories.applyDetection(c.req.param('ref'), input));
  });
  app.post('/v1/repositories/:ref/profile/set', async (c) => {
    const input = await parseBody(c, SetProfileFieldInputSchema);
    return c.json(deps.repositories.setProfileField(c.req.param('ref'), input));
  });
  app.post('/v1/repositories/:ref/intake', async (c) => {
    const input = await parseBody(c, SetIntakeLabelInputSchema);
    return c.json(deps.repositories.setIntakeLabel(c.req.param('ref'), input));
  });
  app.post('/v1/repositories', async (c) => {
    const input = await parseBody(c, RegisterRepositoryInputSchema);
    return c.json(await deps.repositories.register(input), 201);
  });

  app.get('/v1/jobs', (c) => c.json(deps.jobs.list()));
  app.post('/v1/jobs', async (c) => {
    const input = await parseBody(c, CreateJobInputSchema);
    return c.json(deps.jobs.create(input), 201);
  });
  app.post('/v1/jobs/from-issue', async (c) => {
    const input = await parseBody(c, CreateJobFromIssueInputSchema);
    return c.json(deps.jobs.get(await deps.createJobFromIssue(input)), 201);
  });
  app.get('/v1/jobs/:id', (c) => c.json(deps.jobs.get(c.req.param('id'))));
  app.get('/v1/jobs/:id/artifacts', (c) => {
    const id = c.req.param('id');
    deps.jobs.get(id); // 404 for an unknown Job
    return c.json(deps.artifacts.listForJob(id));
  });
  app.get('/v1/jobs/:id/acceptance-criteria', (c) =>
    c.json(deps.jobs.acceptanceCriteria(c.req.param('id'))),
  );
  app.get('/v1/jobs/:id/tasks', (c) => c.json(deps.jobs.tasks(c.req.param('id'))));
  app.get('/v1/jobs/:id/attempts', (c) => c.json(deps.jobs.attempts(c.req.param('id'))));
  app.get('/v1/jobs/:id/reviews', (c) => c.json(deps.jobs.reviews(c.req.param('id'))));
  app.get('/v1/jobs/:id/logs', (c) => {
    const id = c.req.param('id');
    deps.jobs.get(id); // 404 for an unknown Job
    return c.json(deps.logs(id));
  });
  app.get('/v1/jobs/:id/usage', (c) => {
    const id = c.req.param('id');
    deps.jobs.get(id); // 404 for an unknown Job
    return c.json(deps.accounts.jobUsage(id));
  });
  app.get('/v1/jobs/:id/secret-scans', (c) => {
    const id = c.req.param('id');
    deps.jobs.get(id); // 404 for an unknown Job
    return c.json(deps.secretScans(id));
  });
  app.get('/v1/jobs/:id/pull-requests', (c) => c.json(deps.jobs.pullRequests(c.req.param('id'))));
  app.get('/v1/jobs/:id/worktrees', (c) => c.json(deps.jobs.worktrees(c.req.param('id'))));
  app.get('/v1/activity', (c) => c.json(deps.activity.list()));
  app.get('/v1/attempts/:id/tail', (c) => c.json(deps.activity.tail(c.req.param('id'))));
  app.get('/v1/artifacts/:id', (c) => c.json(deps.artifacts.get(c.req.param('id'))));
  /** The exact bytes the content hash was computed over. */
  app.get('/v1/artifacts/:id/content', (c) => {
    const bytes = deps.artifacts.readContent(c.req.param('id'));
    return c.body(new Uint8Array(bytes), 200, { 'content-type': 'application/json' });
  });
  app.get('/v1/jobs/:id/events', (c) => {
    const id = c.req.param('id');
    deps.jobs.get(id); // 404 for an unknown Job
    const q = parseQuery(c, EventPageQuerySchema);
    return c.json(deps.outbox.list({ ...q, jobId: id }));
  });
  app.get('/v1/events', (c) => {
    const { job, ...q } = parseQuery(
      c,
      EventPageQuerySchema.extend({ job: z.string().optional() }),
    );
    return c.json(deps.outbox.list({ ...q, jobId: job }));
  });
  /**
   * The live event stream. Resumes after `Last-Event-ID` (or `?after=`);
   * with neither, it starts at the current end of the log. `?job=` limits it to
   * one Job. Each SSE `id` is the event's `seq`.
   */
  app.get('/v1/events/stream', (c) => {
    const q = parseQuery(
      c,
      z.object({ job: z.string().optional(), after: EventPageQuerySchema.shape.after }),
    );
    const lastEventId = c.req.header('last-event-id');
    const after =
      lastEventId === undefined
        ? (q.after ?? deps.outbox.head())
        : validated(z.coerce.number().int().nonnegative(), lastEventId);
    if (q.job !== undefined) deps.jobs.get(q.job); // 404 for an unknown Job
    const res = streamSSE(c, async (stream) => {
      const ended = new Promise<void>((resolve) => {
        const sub = deps.outbox.subscribe({
          after,
          ...(q.job === undefined ? {} : { jobId: q.job }),
          send: (event) =>
            stream.writeSSE({
              id: String(event.seq),
              event: 'factory',
              data: JSON.stringify(redactJson(event, deps.redact)),
            }),
          onClose: resolve,
        });
        stream.onAbort(() => {
          sub.close();
        });
      });
      const keepAlive = setInterval(() => {
        void stream.write(': keep-alive\n\n');
      }, 15_000);
      await ended;
      clearInterval(keepAlive);
    });
    // A stream's socket is never reused; this lets shutdown close it as soon as the stream ends.
    res.headers.set('connection', 'close');
    return res;
  });
  app.post('/v1/jobs/:id/cancel', async (c) => {
    const input = await parseBody(c, CancelJobInputSchema);
    return c.json(await deps.jobs.cancel(c.req.param('id'), input));
  });
  app.post('/v1/jobs/:id/resume', async (c) => {
    const input = await parseBody(c, ResumeJobInputSchema);
    const id = c.req.param('id');
    // A restore's pause comes first: an account change's hold is then resumed on its own.
    if (!deps.restoredJobs.isPaused(id)) return c.json(deps.jobs.resume(id, input, OPERATOR));
    const worktrees = await deps.restoredJobs.resume(id, input, OPERATOR);
    return c.json({ ...deps.jobs.get(id), resumedWorktrees: worktrees });
  });
  // `requestReplan` (ADR-0029): the Job, with `capApprovalId` when maxReplans held the request.
  app.post('/v1/jobs/:id/replan', async (c) => {
    const input = await parseBody(c, RequestReplanInputSchema);
    const { job, capApprovalId } = deps.jobs.requestReplan(c.req.param('id'), input);
    return c.json({ ...job, ...(capApprovalId === undefined ? {} : { capApprovalId }) });
  });

  // The operator is the only actor the API token stands for (ARCHITECTURE §16).
  app.get('/v1/jobs/:id/plan', (c) => c.json(deps.inbox.planView(c.req.param('id'))));
  app.post('/v1/jobs/:id/plan/approve', async (c) => {
    const input = await parseBody(c, PlanDecisionInputSchema);
    return c.json(await deps.inbox.decidePlan(c.req.param('id'), 'approve', input, OPERATOR));
  });
  app.post('/v1/jobs/:id/plan/reject', async (c) => {
    const input = await parseBody(c, PlanDecisionInputSchema);
    return c.json(await deps.inbox.decidePlan(c.req.param('id'), 'reject', input, OPERATOR));
  });
  app.post('/v1/jobs/:id/plan/request-changes', async (c) => {
    const input = await parseBody(c, RequestPlanChangesInputSchema);
    return c.json(await deps.inbox.requestPlanChanges(c.req.param('id'), input, OPERATOR));
  });
  app.post('/v1/jobs/:id/plan/edit', async (c) => {
    const input = await parseBody(c, EditPlanInputSchema);
    return c.json(await deps.inbox.editPlan(c.req.param('id'), input, OPERATOR));
  });
  // The Job's audit log: cap raises by Inbox grants (ADR-0026).
  app.get('/v1/jobs/:id/audit', (c) => c.json(deps.inbox.audit(c.req.param('id'))));
  app.get('/v1/inbox', (c) => {
    const { all } = parseQuery(c, z.object({ all: z.enum(['true', 'false']).optional() }));
    return c.json(deps.inbox.list({ all: all === 'true' }));
  });
  app.get('/v1/inbox/:id', (c) => c.json(deps.inbox.get(c.req.param('id'))));
  app.post('/v1/inbox/:id/decide', async (c) => {
    const input = await parseBody(c, DecideInputSchema);
    return c.json(await deps.inbox.decide(c.req.param('id'), input, OPERATOR));
  });
  app.post('/v1/inbox/:id/answer', async (c) => {
    const input = await parseBody(c, AnswerQuestionInputSchema);
    return c.json(deps.inbox.answer(c.req.param('id'), input, OPERATOR));
  });
  app.post('/v1/inbox/:id/defer', async (c) => {
    const input = await parseBody(c, DeferInputSchema);
    return c.json(deps.inbox.defer(c.req.param('id'), input, OPERATOR, true));
  });
  app.post('/v1/inbox/:id/undefer', async (c) => {
    const input = await parseBody(c, DeferInputSchema);
    return c.json(deps.inbox.defer(c.req.param('id'), input, OPERATOR, false));
  });

  app.post('/v1/shutdown', (c) => {
    setImmediate(() => {
      deps.requestShutdown();
    });
    return c.json({ state: 'stopping' }, 202);
  });

  app.notFound((c) => c.json({ error: 'not_found' } satisfies ApiError, 404));
  app.onError((err, c) => {
    if (err instanceof ApiFailure) {
      return c.json({ error: err.code, message: err.message } satisfies ApiError, err.status);
    }
    process.stderr.write(
      `factory runtime: ${c.req.method} ${c.req.path} failed: ${err.stack ?? err.message}\n`,
    );
    return c.json({ error: 'internal' } satisfies ApiError, 500);
  });
  return app;
}

const OPERATOR = 'user:local';

const EventPageQuerySchema = z.object({
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_EVENT_PAGE).optional(),
});

function parseQuery<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  return validated(schema, c.req.query());
}

/** Parses a JSON request body against a schema, failing with 400 `invalid_request`. */
async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  return validated(schema, await c.req.json().catch(() => undefined));
}

function validated<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
      .join('; ');
    throw new ApiFailure(400, 'invalid_request', message);
  }
  return parsed.data;
}

/** Fixed-length digests so the comparison is constant-time regardless of input length. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
