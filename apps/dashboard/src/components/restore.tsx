import { describeRestore, type Restore } from '@factory/domain';
import { connection } from 'next/server';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { restore, RuntimeUnavailable } from '@/lib/runtime';

/** On every page: the factory is in Restore Hold (ADR-0098). Nothing is shown otherwise. */
export async function RestoreHoldNotice() {
  await connection();
  let current: Restore | null;
  try {
    current = await restore();
  } catch (err) {
    // The page itself says that the runtime is unavailable.
    if (err instanceof RuntimeUnavailable) return null;
    throw err;
  }
  if (current?.state !== 'held') return null;
  return (
    <Card role="status" data-testid="restore-hold" className="mb-4">
      <CardHeader>
        <CardTitle>Restore Hold</CardTitle>
        <CardDescription>{describeRestore(current)}</CardDescription>
      </CardHeader>
    </Card>
  );
}
