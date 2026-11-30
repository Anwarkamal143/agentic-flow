import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import {
  AcceptanceCriteria,
  JobOverview,
  PullRequests,
  HarnessRunUsage,
  SecretScans,
  StageRuns,
  Tasks,
} from '@/components/job-sections';
import { EffectiveConfigCard } from '@/components/effective-config';
import { JobTimeline } from '@/components/live';
import { PlanViewCard } from '@/components/plan-view';
import {
  AccountPauseNotice,
  GitHubPauseNotice,
  RuntimeUnavailableNotice,
} from '@/components/states';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  describePausedJob,
  type GitHubState,
  type HarnessAccount,
  type PlanView,
} from '@factory/domain';
import {
  githubState,
  harnessAccounts,
  jobDetail,
  planView,
  RuntimeApiError,
  RuntimeUnavailable,
  type JobDetail,
} from '@/lib/runtime';

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  let detail: JobDetail;
  let plan: PlanView | null;
  let github: GitHubState;
  let accounts: HarnessAccount[];
  try {
    detail = await jobDetail(id);
    [plan, github, accounts] = await Promise.all([planView(id), githubState(), harnessAccounts()]);
  } catch (err) {
    if (err instanceof RuntimeApiError && err.status === 404) notFound();
    if (err instanceof RuntimeUnavailable)
      return <RuntimeUnavailableNotice message={err.message} />;
    throw err;
  }
  const { job, criteria, tasks, attempts, reviews, pullRequests, secretScans, usage, events } =
    detail;

  return (
    <div className="space-y-6">
      <AccountPauseNotice accounts={accounts} />
      <GitHubPauseNotice github={github} />
      {job.pausedByRestore !== null && (
        <p role="status" className="rounded-xl border p-5 text-sm">
          This Job is {describePausedJob(job.id, job.pausedByRestore)}
        </p>
      )}
      <JobOverview job={job} />
      <StageRuns job={job} />
      <PullRequests pullRequests={pullRequests} />
      <SecretScans scans={secretScans} />
      <HarnessRunUsage usage={usage} />
      <AcceptanceCriteria criteria={criteria} />
      <EffectiveConfigCard
        config={job.effectiveConfig}
        title="Configuration (frozen at creation)"
        description="The Effective Configuration this Job froze when it was created. A later config change reaches only new Jobs."
      />
      {plan === null ? (
        <Card data-testid="plan" id="plan">
          <CardHeader>
            <CardTitle>Plan</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              No Plan yet: planning hasn’t produced one.
            </p>
          </CardContent>
        </Card>
      ) : (
        <PlanViewCard plan={plan} />
      )}
      <Tasks tasks={tasks} attempts={attempts} reviews={reviews} />
      <Card>
        <CardHeader>
          <CardTitle>Timeline</CardTitle>
        </CardHeader>
        <CardContent>
          <JobTimeline jobId={job.id} events={events} />
        </CardContent>
      </Card>
    </div>
  );
}
