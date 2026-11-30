import {
  describeRetention,
  RETENTION_KEEPS_NOTE,
  type Retention,
  type RetentionPreview,
} from '@factory/domain';
import { client } from './job.js';
import { EXIT_NOT_RUNNING } from './lifecycle.js';

/** A preview looks at every stored file. */
const PREVIEW_TIMEOUT_MS = 120_000;

/** `factory retention show`. */
export async function retentionShow(opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const retention = await api.json<Retention>('GET', '/v1/retention');
  process.stdout.write(
    opts.json
      ? JSON.stringify(retention, null, 2) + '\n'
      : `Retention is ${describeRetention(retention)}.\n${RETENTION_KEEPS_NOTE}\n`,
  );
  return 0;
}

/** `factory retention preview [--days <n>]`: what that period would delete now. It deletes nothing. */
export async function retentionPreview(days: number, opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const preview = await api.json<RetentionPreview>('POST', '/v1/retention/preview', {
    body: { days },
    timeoutMs: PREVIEW_TIMEOUT_MS,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
    return 0;
  }
  const size = (p: { files: number; bytes: number }) =>
    `${String(p.files)} files, ${String(p.bytes)} bytes`;
  process.stdout.write(
    [
      `Kept for ${String(days)} days after a Job finishes. Deleted now, if this were on: ${size(preview)}.`,
      ...preview.jobs.map((j) => `  ${j.jobId} ${j.title}: ${size(j)}`),
      'Every later run deletes what is old enough by then.',
      RETENTION_KEEPS_NOTE,
      `Nothing was deleted. To turn on exactly this period: factory retention enable --preview ${preview.id} --days ${String(days)}`,
    ].join('\n') + '\n',
  );
  return 0;
}

/** `factory retention enable --preview <id> --days <n>`: the period of the newest preview. */
export function retentionEnable(preview: string, days: number): Promise<number> {
  return change('/v1/retention/enable', { preview, days });
}

/** `factory retention disable`. What was deleted stays deleted. */
export function retentionDisable(): Promise<number> {
  return change('/v1/retention/disable', {});
}

async function change(path: string, body: unknown): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const retention = await api.json<Retention>('POST', path, { body });
  process.stdout.write(`Retention is ${describeRetention(retention)}.\n`);
  return 0;
}
