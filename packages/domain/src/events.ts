/** Events (ARCHITECTURE §4.1, §17). */
import { z } from 'zod';

export const FactoryEventSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string(),
  entityKind: z.string(),
  entityId: z.string(),
  jobId: z.string().nullable(),
  type: z.string(),
  actor: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
export type FactoryEvent = z.infer<typeof FactoryEventSchema>;
