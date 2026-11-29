/**
 * The setup wizard's write path (ADR-0074, beside the Inbox's, ADR-0022). Each
 * step's form posts here and becomes one runtime call, as `user:local`, with
 * the wizard version the page showed. The runtime checks the version and the
 * step order, and writes the step's configuration and its completion together,
 * so a refusal changed nothing. Nothing is kept here. A write is accepted only
 * addressed to a loopback `Host` from the dashboard's own `Origin`.
 *
 * The forms work without scripts: success is a 303 to the next step's page,
 * a refusal a small HTML page with the reason and a link back.
 */
import {
  DetectedProfileSchema,
  MergePolicySchema,
  nextOnboardingStep,
  OnboardingStepSchema,
  PlanApprovalPolicySchema,
  PolicyPresetIdSchema,
  type OnboardingStep,
} from '@factory/domain';
import { z } from 'zod';
import { checkWriteOrigin } from '@/lib/loopback';
import { refusal } from '@/lib/refusal';
import { RuntimeUnavailable, setupWrite } from '@/lib/runtime';

export const dynamic = 'force-dynamic';

const version = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);
/** An optional limit: empty leaves the key as it is; the runtime checks the range. */
const limit = z
  .string()
  .regex(/^\d{0,3}$/)
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : Number(v)));

const NextForm = z.object({ expectedVersion: version });
const RegisterForm = NextForm.extend({
  action: z.literal('register'),
  project: z.string().trim().min(1).max(100),
  path: z.string().trim().min(1).max(4096),
  /** The detected profile the page showed, as JSON: what the human confirms. */
  profile: z.string().min(2).max(100_000),
});
const PresetForm = NextForm.extend({
  preset: PolicyPresetIdSchema,
  planApproval: PlanApprovalPolicySchema.optional(),
  mergePolicy: MergePolicySchema.optional(),
});
const ConcurrencyForm = NextForm.extend({
  global: limit,
  perRepository: limit,
  perJob: limit,
  perProjectJobs: limit,
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ step: string }> },
): Promise<Response> {
  const forbidden = checkWriteOrigin(request.headers);
  if (forbidden !== undefined) return Response.json({ error: forbidden }, { status: 403 });
  const parsedStep = OnboardingStepSchema.safeParse((await params).step);
  if (!parsedStep.success) return Response.json({ error: 'not_found' }, { status: 404 });
  const step = parsedStep.data;
  let fields: Record<string, string>;
  try {
    fields = Object.fromEntries(
      [...(await request.formData()).entries()].flatMap(([k, v]) =>
        typeof v === 'string' ? [[k, v]] : [],
      ),
    );
  } catch {
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  }
  const back = {
    href: `/setup/${step}`,
    label: 'Back to the step',
    then: ', re-read it, and try again.',
  };
  const body = bodyOf(step, fields);
  if (body === undefined) return Response.json({ error: 'invalid_request' }, { status: 400 });
  try {
    const result = await setupWrite(step, body);
    if (!result.ok) return refusal(result.status, 'The step was refused', result.message, back);
    const after = nextOnboardingStep(step);
    const location = after === null ? '/setup' : `/setup/${after}`;
    return new Response(null, { status: 303, headers: { location } });
  } catch (err) {
    if (err instanceof RuntimeUnavailable) {
      return refusal(503, 'The factory runtime is unavailable', err.message, back);
    }
    throw err;
  }
}

/** The runtime's request for a step's form, or `undefined` when the form is malformed. */
function bodyOf(step: OnboardingStep, fields: Record<string, string>): unknown {
  if (step === 'project' && fields['action'] === 'register') {
    const form = RegisterForm.safeParse(fields);
    const profile = form.success ? parseProfile(form.data.profile) : undefined;
    if (!form.success || profile === undefined) return undefined;
    // The Project is created when it doesn't exist yet: the human named it here.
    const { expectedVersion, project, path } = form.data;
    return { expectedVersion, register: { project, path, profile } };
  }
  if (step === 'preset') {
    const form = PresetForm.safeParse(fields);
    if (!form.success) return undefined;
    const { expectedVersion, preset, planApproval, mergePolicy } = form.data;
    return preset === 'advanced'
      ? { expectedVersion, preset, planApproval, mergePolicy }
      : { expectedVersion, preset };
  }
  if (step === 'concurrency') {
    const form = ConcurrencyForm.safeParse(fields);
    if (!form.success) return undefined;
    const { expectedVersion, ...limits } = form.data;
    return { expectedVersion, limits };
  }
  return NextForm.safeParse(fields).data;
}

function parseProfile(text: string): z.infer<typeof DetectedProfileSchema> | undefined {
  try {
    const parsed = DetectedProfileSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
