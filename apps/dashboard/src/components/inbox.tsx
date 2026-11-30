/**
 * An Inbox Item (PRODUCT_SPEC §10) with everything the operator needs to
 * decide it, and its actions as plain HTML forms (no scripts needed). The
 * forms post to the dashboard's own `/api/inbox/:id/:action`, which calls the
 * runtime server-side (ADR-0022). Options are rendered from the item, so any
 * kind's options show the same way; an agent-proposed option says so.
 */
import {
  GRANT_DEFAULT,
  GRANT_MAX,
  REBUILD_REASONS,
  rebuildHeads,
  type Approval,
  type PlanView,
} from '@factory/domain';
import Link from 'next/link';
import { CleanupChoices } from '@/components/cleanup-choices';
import { Field, State } from '@/components/job-sections';
import { PlanRisks } from '@/components/plan-view';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatTime, humanize } from '@/lib/format';

const EXPIRY: Readonly<Record<Approval['expiresPolicy'], string>> = {
  remain_pending: 'Stays pending until a human decides; never auto-approved.',
};

export interface ItemContext {
  projectName: string | undefined;
  repositoryName: string | undefined;
  /** The Job's plan view, for a `plan` item: its risks are the Plan's. */
  plan: PlanView | null;
  /** Where the browser goes back to after an action. */
  returnTo: string;
}

const button =
  'inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';

export function InboxItemCard({ item, context }: { item: Approval; context: ItemContext }) {
  const label = (id: string) => item.options.find((o) => o.id === id)?.label ?? id;
  return (
    <Card data-testid="inbox-item">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Link href={`/inbox/${item.id}`} className="underline-offset-4 hover:underline">
            {item.question}
          </Link>
          <Badge variant="outline">{humanize(item.kind)}</Badge>
          <State value={item.state} />
          {item.deferred && <Badge variant="secondary">Deferred</Badge>}
        </CardTitle>
        <CardDescription>
          {item.jobId === null ? (
            // An issue_job item comes before its Job (#112).
            <span>No Job yet: Start the Job creates one</span>
          ) : (
            <Link href={`/jobs/${item.jobId}`} className="underline-offset-4 hover:underline">
              {item.jobTitle}
            </Link>
          )}{' '}
          · <span className="font-mono text-xs">{item.id}</span>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Field label="Project">
            {context.projectName ?? 'unknown'}{' '}
            <span className="font-mono text-xs">{item.projectId}</span>
          </Field>
          <Field label="Repository">
            {context.repositoryName ?? 'unknown'}{' '}
            <span className="font-mono text-xs">{item.repositoryId}</span>
          </Field>
          <Field label="Where">
            {item.stageId === null ? 'No Stage' : `Stage ${item.stageId}`}
            {item.taskId !== null && ` · Task ${item.taskId}`}
          </Field>
          <Field label="Opened">
            {formatTime(item.createdAt)} · Requested by {item.requestedBy}
          </Field>
        </dl>
        <div className="text-sm">
          <p className="text-xs text-muted-foreground">Why it needs you</p>
          <p>{item.why}</p>
        </div>
        {item.questions !== null && <Questions item={item} />}
        <div className="text-sm">
          <p className="text-xs text-muted-foreground">Options</p>
          <ul className="space-y-1">
            {item.options.map((o) => (
              <li key={o.id}>
                <span className="font-medium">{o.label}</span>
                {o.agentProposed && (
                  <Badge variant="warning" className="ml-2">
                    proposed by an agent
                  </Badge>
                )}
                {item.recommended === o.id && (
                  <Badge variant="success" className="ml-2">
                    recommended
                  </Badge>
                )}
                <span className="text-muted-foreground"> — {o.description}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1">Recommended: {item.recommended ?? 'none'}</p>
        </div>
        {item.scopeRequest !== null && <ScopeRequest item={item} request={item.scopeRequest} />}
        {item.rebuild !== null && <RebuildDetails rebuild={item.rebuild} />}
        <div className="text-sm">
          <p className="text-xs text-muted-foreground">Risks</p>
          {item.kind === 'plan' && context.plan !== null ? (
            <PlanRisks plan={context.plan} />
          ) : (
            <p className="text-muted-foreground">None recorded for this item.</p>
          )}
        </div>
        <div className="text-sm">
          <p className="text-xs text-muted-foreground">Evidence</p>
          {item.evidence.length === 0 ? (
            <p className="text-muted-foreground">None attached.</p>
          ) : (
            <ul className="flex flex-wrap gap-3">
              {item.evidence.map((a) => (
                <li key={a}>
                  <Link
                    href={`/artifacts/${a}`}
                    className="font-mono text-xs underline underline-offset-4"
                  >
                    {a}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {item.kind === 'plan' && item.jobId !== null && (
            <p className="mt-1">
              <Link href={`/jobs/${item.jobId}#plan`} className="underline underline-offset-4">
                Review the Plan
              </Link>
            </p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {EXPIRY[item.expiresPolicy]} Version {item.version}.
        </p>
        {item.state === 'open' ? (
          item.kind === 'cleanup' && item.questions !== null ? (
            <CleanupForm item={item} returnTo={context.returnTo} />
          ) : item.kind === 'question' ? (
            <AnswerForm item={item} returnTo={context.returnTo} />
          ) : (
            <ItemActions item={item} returnTo={context.returnTo} />
          )
        ) : (
          <p className="text-sm">
            {item.decision === null
              ? `This item is ${humanize(item.state)}.`
              : `Decided: ${label(item.decision.option)}${item.decision.grant === undefined ? '' : ` +${String(item.decision.grant)}`} by ${String(item.decidedBy)} at ${formatTime(item.decidedAt)}`}
            {item.decision?.comment != null && (
              <span className="block text-muted-foreground">Comment: {item.decision.comment}</span>
            )}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * An item's questions with the answers once given: a `question` item's,
 * labelled as the agent's, or the cleanup Approval's, decided per question.
 */
function Questions({ item }: { item: Approval }) {
  const answers = item.decision?.answers ?? [];
  const byAgent = (item.questions ?? []).some((q) => q.agentProposed);
  return (
    <div className="text-sm">
      <p className="text-xs text-muted-foreground">
        {byAgent ? 'Questions' : 'Decide each'}{' '}
        {byAgent ? (
          <Badge variant="warning" className="ml-1">
            proposed by an agent
          </Badge>
        ) : (
          <Badge variant="secondary" className="ml-1">
            fixed options; unanswered keeps
          </Badge>
        )}
      </p>
      <ol className="space-y-2" data-testid="questions">
        {(item.questions ?? []).map((q) => {
          const a = answers.find((x) => x.questionId === q.id);
          return (
            <li key={q.id}>
              <span className="font-mono text-xs">{q.id}</span>{' '}
              <Badge variant={q.blocking ? 'outline' : 'secondary'}>
                {q.blocking ? 'blocking' : 'optional'}
              </Badge>
              {q.source === 'scope_change_request' && (
                <Badge variant="outline" className="ml-1">
                  scope change request
                </Badge>
              )}
              <CategoryBadge question={q} /> {q.text}
              {q.paths.length > 0 && (
                <span className="block text-muted-foreground">
                  Paths asked for (never granted): {q.paths.join(', ')}
                </span>
              )}
              {q.options.length > 0 && (
                <span className="block text-muted-foreground">
                  Options: {q.options.join(' · ')}
                  {q.recommended !== null &&
                    (q.agentProposed
                      ? ` (recommended by the agent: ${q.recommended})`
                      : ` (default: ${q.recommended})`)}
                </span>
              )}
              {item.decision !== null && (
                <span className="block">
                  Answer:{' '}
                  {a === undefined
                    ? q.agentProposed
                      ? 'not answered'
                      : `not answered (${q.recommended ?? 'keep'})`
                    : a.option !== undefined
                      ? `option ${a.option}`
                      : a.text}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const scopeFormId = (item: Approval) => `scope-${item.id}`;

/**
 * A scope request (agent output, ADR-0081). While it is open, its choices
 * belong to the item's decision form. Nothing starts chosen, and each
 * Sensitive Path has its own box, apart from the ordinary paths.
 */
function ScopeRequest({
  item,
  request,
}: {
  item: Approval;
  request: NonNullable<Approval['scopeRequest']>;
}) {
  const choosable = item.state === 'open' && item.options.some((o) => o.id === 'approve_selected');
  const sensitive = request.paths.filter((p) => p.kind === 'sensitive');
  const ordinary = request.paths.filter((p) => p.kind === 'ordinary');
  const refused = request.paths.filter((p) => p.kind === 'refused');
  const choice = (p: (typeof request.paths)[number], name: string) => (
    <li key={p.path}>
      <label className="inline-flex items-center gap-2">
        {choosable && <input type="checkbox" name={name} value={p.path} form={scopeFormId(item)} />}
        <code className="font-mono text-xs break-all">{p.path}</code>
      </label>
      {p.note !== null && <span className="block text-muted-foreground">{p.note}</span>}
      {p.conflicts.map((c) => (
        <span key={c.taskKey} className="block">
          <Badge variant="warning">conflict</Badge> Task {c.taskKey} is unfinished and may write{' '}
          <code className="font-mono text-xs">{c.writable}</code>. Grant less, or replan.
        </span>
      ))}
    </li>
  );
  return (
    <div className="space-y-3 text-sm" data-testid="scope-request">
      <p>
        <Badge variant="warning">from an agent</Badge> {request.reason}
      </p>
      {ordinary.length > 0 && (
        <fieldset>
          <legend className="text-xs text-muted-foreground">Paths asked for</legend>
          <ul className="space-y-1">{ordinary.map((p, n) => choice(p, `path.${String(n)}`))}</ul>
        </fieldset>
      )}
      {sensitive.length > 0 && (
        <fieldset className="rounded-md border p-3">
          <legend className="font-medium">Sensitive Paths: decide each by itself</legend>
          <ul className="space-y-2">
            {sensitive.map((p, n) => choice(p, `sensitive.${String(n)}`))}
          </ul>
        </fieldset>
      )}
      {refused.length > 0 && (
        <div>
          <p className="text-xs text-muted-foreground">Can’t be granted</p>
          <ul className="space-y-1">
            {refused.map((p) => (
              <li key={p.path}>
                <code className="font-mono text-xs break-all">{p.path}</code>
                <span className="block text-muted-foreground">{p.note}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {choosable && (
        <p className="text-xs text-muted-foreground">
          The boxes are used only by “{item.options.find((o) => o.id === 'approve_selected')?.label}
          ”. To grant one exact file inside a requested glob, use the CLI (factory inbox show).
        </p>
      )}
      {item.decision?.granted !== undefined && (
        <p>
          Granted:{' '}
          {[
            ...item.decision.granted.paths,
            ...item.decision.granted.sensitivePaths.map((p) => `${p} (Sensitive Path)`),
          ].join(', ')}
        </p>
      )}
    </div>
  );
}

/** Everything a rebuild would undo (ADR-0089). The decision names these heads. */
function RebuildDetails({ rebuild }: { rebuild: NonNullable<Approval['rebuild']> }) {
  return (
    <div className="text-sm" data-testid="rebuild">
      <p className="text-xs text-muted-foreground">
        A rebuild would set this work aside. It is kept, never deleted.
      </p>
      <ul className="space-y-1">
        {rebuild.tasks.map((t) => (
          <li key={t.taskId}>
            Task {t.key}: {REBUILD_REASONS[t.why]}{' '}
            <span className="font-mono text-xs break-all">{t.headSha ?? 'no head yet'}</span>
          </li>
        ))}
        {rebuild.branches.map((b) => (
          <li key={b.repositoryId}>
            Unpublished {b.branch}, built again{' '}
            <span className="font-mono text-xs break-all">{b.headSha ?? 'no head yet'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A proposal Stage question's category (ADR-0071); Security needs approver rights. */
function CategoryBadge({ question }: { question: NonNullable<Approval['questions']>[number] }) {
  if (question.category === undefined) return null;
  return (
    <Badge variant={question.requiresApprover === true ? 'warning' : 'outline'} className="ml-1">
      {question.category}
      {question.requiresApprover === true ? ' · needs approver rights' : ''}
    </Badge>
  );
}

/**
 * A `question` item's answer form: per question, its offered options (the
 * agent's) or your own words, then one submit (`answerQuestion`). It carries
 * the version the page was rendered with and the asking Attempt.
 */
function AnswerForm({ item, returnTo }: { item: Approval; returnTo: string }) {
  const version = String(item.version);
  return (
    <div className="flex flex-wrap items-end gap-4 border-t pt-4">
      <form
        method="post"
        action={`/api/inbox/${item.id}/answer`}
        className="w-full space-y-4"
        data-testid="answer-form"
      >
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="subjectRef" value={item.subjectRef} />
        <input type="hidden" name="return" value={returnTo} />
        {(item.questions ?? []).map((q) => (
          <fieldset key={q.id} className="space-y-1 text-sm">
            <legend className="font-medium">
              {q.id}: <CategoryBadge question={q} /> {q.text}{' '}
              {q.blocking ? '(required)' : '(optional)'}
            </legend>
            {q.options.map((o) => (
              <label key={o} className="mr-4 inline-flex items-center gap-1">
                <input type="radio" name={`choice.${q.id}`} value={o} required={q.blocking} />
                {o}
                {q.recommended === o && (
                  <span className="text-xs text-muted-foreground">(agent recommends)</span>
                )}
              </label>
            ))}
            {q.options.length > 0 && (
              <label className="mr-4 inline-flex items-center gap-1">
                <input type="radio" name={`choice.${q.id}`} value="__text" />
                My own answer
              </label>
            )}
            <label
              htmlFor={`text-${item.id}-${q.id}`}
              className="block text-xs text-muted-foreground"
            >
              {q.options.length > 0 ? 'Your own answer (with “My own answer”)' : 'Your answer'}
            </label>
            <textarea
              id={`text-${item.id}-${q.id}`}
              name={`text.${q.id}`}
              rows={2}
              maxLength={5000}
              required={q.blocking && q.options.length === 0}
              className="block w-full min-w-72 rounded-md border bg-background p-2 text-sm"
            />
          </fieldset>
        ))}
        <p className="text-xs text-muted-foreground">
          {item.taskId === null
            ? 'Your answers start a new Stage Run; the output that asked stays an Artifact. They never grant a permission.'
            : 'Your answers are guidance for a fresh Attempt on the same Task Branch. They never widen the Task’s scope or grant a permission.'}
        </p>
        <button type="submit" className={`${button} bg-primary text-primary-foreground`}>
          Send answers
        </button>
      </form>
      <form method="post" action={`/api/inbox/${item.id}/${item.deferred ? 'undefer' : 'defer'}`}>
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="return" value={returnTo} />
        <button type="submit" className={button}>
          {item.deferred ? 'Undefer' : 'Defer'}
        </button>
      </form>
    </div>
  );
}

/**
 * The cleanup Approval's form (ADR-0043): decided per question, its options
 * only (no free text), the default (keep) checked, then one submit
 * (`answer`). A question left at keep is sent unanswered, so only an explicit
 * choice does anything.
 */
function CleanupForm({ item, returnTo }: { item: Approval; returnTo: string }) {
  const version = String(item.version);
  return (
    <div className="flex flex-wrap items-end gap-4 border-t pt-4">
      <form
        method="post"
        action={`/api/inbox/${item.id}/answer`}
        className="w-full space-y-4"
        data-testid="cleanup-form"
      >
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="subjectRef" value={item.subjectRef} />
        <input type="hidden" name="return" value={returnTo} />
        <CleanupChoices questions={item.questions ?? []} />
        <p className="text-xs text-muted-foreground">
          Nothing is removed, closed or deleted unless you choose it. Task Branches are always kept
          in the Factory Clone, and each PR gets a comment saying the factory stopped tracking it.
        </p>
        <button type="submit" className={`${button} bg-primary text-primary-foreground`}>
          Clean up
        </button>
      </form>
      <form method="post" action={`/api/inbox/${item.id}/${item.deferred ? 'undefer' : 'defer'}`}>
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="return" value={returnTo} />
        <button type="submit" className={button}>
          {item.deferred ? 'Undefer' : 'Defer'}
        </button>
      </form>
    </div>
  );
}

/**
 * The item's actions: one form deciding it (a button per option, with an
 * optional comment, which "Request changes" needs as its feedback), and one
 * deferring or undeferring it. Each carries the version the page was rendered
 * with, and a decision its subject.
 */
function ItemActions({ item, returnTo }: { item: Approval; returnTo: string }) {
  const version = String(item.version);
  const commentId = `comment-${item.id}`;
  // "Request changes" (a Replan or a re-specification) is refused without the comment.
  const changes = item.options.find((o) => o.id === 'request_changes');
  const commentLabel =
    item.kind === 'scope_change'
      ? 'Comment (optional; required as guidance with “Reject with guidance”)'
      : changes === undefined
        ? 'Comment (optional)'
        : `Comment (optional; required with “${changes.label}”, as the ${item.kind === 'plan' ? 'planner’s ' : ''}feedback)`;
  return (
    <div className="flex flex-wrap items-end gap-4 border-t pt-4">
      <form
        id={scopeFormId(item)}
        method="post"
        action={`/api/inbox/${item.id}/decide`}
        className="space-y-2"
      >
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="subjectRef" value={item.subjectRef} />
        <input type="hidden" name="return" value={returnTo} />
        {item.rebuild !== null && (
          <input type="hidden" name="heads" value={JSON.stringify(rebuildHeads(item.rebuild))} />
        )}
        <label htmlFor={commentId} className="block text-xs text-muted-foreground">
          {commentLabel}
        </label>
        <textarea
          id={commentId}
          name="comment"
          rows={2}
          maxLength={5000}
          className="block w-full min-w-72 rounded-md border bg-background p-2 text-sm"
        />
        {item.options.some((o) => o.id === 'grant') && (
          <div>
            <label htmlFor={`grant-${item.id}`} className="block text-xs text-muted-foreground">
              Grant size (used by “{item.options.find((o) => o.id === 'grant')?.label}”
              {item.taskId === null ? '' : '; your comment becomes guidance for the next Attempt'})
            </label>
            <input
              id={`grant-${item.id}`}
              type="number"
              name="grant"
              min={1}
              max={GRANT_MAX}
              step={1}
              defaultValue={GRANT_DEFAULT}
              className="block w-24 rounded-md border bg-background p-2 text-sm"
            />
          </div>
        )}
        {item.kind === 'budget' && (
          <div>
            <label htmlFor={`amount-${item.id}`} className="block text-xs text-muted-foreground">
              Amount to add, in tokens or dollars (used by “
              {item.options.find((o) => o.id === 'authorize')?.label}”)
            </label>
            <input
              id={`amount-${item.id}`}
              type="number"
              name="amount"
              min={0}
              step="any"
              className="block w-40 rounded-md border bg-background p-2 text-sm"
            />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {item.options.map((o) => (
            <button
              key={o.id}
              type="submit"
              name="option"
              value={o.id}
              title={o.description}
              className={`${button} ${item.recommended === o.id ? 'bg-primary text-primary-foreground' : ''}`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </form>
      <form method="post" action={`/api/inbox/${item.id}/${item.deferred ? 'undefer' : 'defer'}`}>
        <input type="hidden" name="expectedVersion" value={version} />
        <input type="hidden" name="return" value={returnTo} />
        <button type="submit" className={button}>
          {item.deferred ? 'Undefer' : 'Defer'}
        </button>
      </form>
    </div>
  );
}
