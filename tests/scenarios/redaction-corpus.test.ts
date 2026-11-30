/**
 * E3: no secret of the corpus appears in logs, Artifacts, events or SSE, nor in
 * the live tail, errors or a configuration export (#125, ADR-0087), nor in a
 * backup's database, Artifacts, configuration or manifest (#141, ADR-0097). Extra variables are marked secret by
 * name only. Each search has a control: the raw output or the Repository holds
 * the value, so the search would find one that was not redacted.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  declareCommands,
  json,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import {
  initializedHome,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import {
  FIXTURE_COMMANDS,
  scriptWith,
  validOutput,
  validTaskResponse,
} from '../support/scripts.js';
import {
  fakeAwsKeyId,
  fakeAwsSecretKey,
  fakeFineGrainedToken,
  fakeGitHubToken,
  fakePlainValue,
  fakePrivateKey,
} from '../support/secrets.js';
import { openStream } from '../support/sse.js';

const KEY = 'redaction.secretVariables';

async function mark(rt: RunningRuntime, names: string[]): Promise<string> {
  const res = await rt.home.cli(['config', 'set', KEY, JSON.stringify(names)]);
  expect(res.code, res.stderr).toBe(0);
  return res.stdout;
}

/** Searches a backup's files, except its git bundles, for every secret. */
function expectClean(backup: string, secrets: readonly string[]): void {
  const files = filesUnder(backup).filter((f) => !f.endsWith('.bundle'));
  for (const part of ['factory.db', 'manifest.json', 'config.json', 'artifacts']) {
    expect(files.some((f) => f.startsWith(join(backup, part)))).toBe(true);
  }
  for (const path of files) {
    const bytes = readFileSync(path);
    for (const secret of secrets) {
      expect(bytes.includes(secret), `${path}: ${secret}`).toBe(false);
    }
  }
}

describe('variables marked secret by name', () => {
  it('are stored, shown, audited and exported by name, and no value is ever accepted', async () => {
    const value = fakePlainValue().replaceAll('-', '_');
    const rt = await startRuntime(undefined, { env: { PAYMENTS_DSN: value } });
    expect(await mark(rt, ['PAYMENTS_DSN', 'NOT_SET_HERE'])).toContain('PAYMENTS_DSN');

    const show = await rt.home.cli(['config', 'show']);
    expect(show.stdout).toMatch(/redaction\.secretVariables +\["PAYMENTS_DSN","NOT_SET_HERE"\]/);
    const exported = await rt.home.cli(['config', 'export']);
    expect(exported.stdout).toContain('- PAYMENTS_DSN');
    const audit = await json<{ actor: string; after: unknown }[]>(
      rt.request('/v1/factory/config/audit'),
    );
    expect(audit.at(-1)).toMatchObject({
      actor: 'user:local',
      after: { redaction: { secretVariables: ['PAYMENTS_DSN', 'NOT_SET_HERE'] } },
    });

    // A value in place of a name is refused, and the refusal doesn't repeat it.
    const token = fakeGitHubToken();
    for (const wrong of [value, token, `PAYMENTS_DSN=${value}`]) {
      const refused = await rt.home.cli(['config', 'set', KEY, JSON.stringify([wrong])]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('name');
      expect(refused.stderr + refused.stdout).not.toContain(wrong);
      const document = (
        await json<{ document: Record<string, unknown> }>(rt.request('/v1/config/export'))
      ).document;
      const imported = await post(rt, '/v1/config/import', {
        document: { ...document, factory: { redaction: { secretVariables: [wrong] } } },
      });
      expect(imported.status).toBe(400);
      expect(await imported.text()).not.toContain(wrong);
    }
    expect(await rt.stop()).toBe(0);
    for (const file of filesUnder(rt.home.dir)) {
      expect(readFileSync(file).includes(value), file).toBe(false);
    }
  });

  it('are redacted as soon as they are marked, and after a restart', async () => {
    const value = fakePlainValue();
    const home = await initializedHome();
    const env = { PAYMENTS_DSN: value };
    const first = await startRuntime(home, { env });
    const repo = await registeredRepo(first);

    // Control: an unmarked value is ordinary text.
    const before = await createJob(first, repo.id, `Before ${value}`);
    expect(before.title).toContain(value);

    await mark(first, ['PAYMENTS_DSN']);
    const after = await createJob(first, repo.id, `After ${value}`);
    expect(after.title).toBe('After [REDACTED:PAYMENTS_DSN]');
    // What was stored before it was marked is redacted when shown.
    const shown = await json<JobBody>(first.request(`/v1/jobs/${before.id}`));
    expect(shown.title).toBe('Before [REDACTED:PAYMENTS_DSN]');
    expect(await first.stop()).toBe(0);

    const second = await startRuntime(home, { env });
    const again = await createJob(second, repo.id, `Again ${value}`);
    expect(again.title).toBe('Again [REDACTED:PAYMENTS_DSN]');
  });
});

describe('E3: the corpus', () => {
  it("is not in a backup when it was stored before it was marked, though it is in the factory's own files", async () => {
    const value = fakePlainValue();
    const home = await initializedHome();
    const task = validTaskResponse();
    task.result['summary'] = `Added sum() ${value}.`;
    useFakeHarness(home, scriptWith({}, { 'add-sum': [task] }));
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: value } });
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id, `Before ${value}`);
    await waitForJob(rt, job.id, (j) => j.status === 'completed', 20_000);
    await mark(rt, ['PAYMENTS_DSN']);

    const backup = join(tempDir('factory-backup-'), 'backup');
    const made = await home.cli(['backup', 'create', backup]);
    expect(made.code, made.stderr).toBe(0);
    expectClean(backup, [value]);
    const verified = await home.cli(['backup', 'verify', backup]);
    expect(verified.code, verified.stderr).toBe(0);

    // Control: the search would find it, in the database and in an Artifact.
    expect(await rt.stop()).toBe(0);
    const holding = filesUnder(home.dir).filter((f) => readFileSync(f).includes(value));
    expect(holding.some((f) => f.endsWith('factory.db'))).toBe(true);
    expect(holding.some((f) => f.includes('/artifacts/'))).toBe(true);
  });

  it('is in no log, Artifact, event, SSE message, error or export, in any of its forms', async () => {
    const marked = fakePlainValue();
    const awsKeyId = fakeAwsKeyId();
    const awsSecret = fakeAwsSecretKey();
    const token = fakeGitHubToken();
    const fineGrained = fakeFineGrainedToken();
    const splitToken = fakeGitHubToken();
    const truncated = fakeGitHubToken().slice(0, 25);
    const key = fakePrivateKey();
    const output = [
      `marked ${marked}`,
      `aws ${awsKeyId}`,
      `aws_secret_access_key=${awsSecret}`,
      `github ${token} ${fineGrained}`,
      `split ${splitToken.slice(0, 20)}`,
      splitToken.slice(20),
      `truncated ${truncated}...`,
      JSON.stringify({
        nested: JSON.stringify({ marked, text: `line\n${awsKeyId}`, key: key.pem }),
      }),
      key.pem,
    ].join('\n');
    const secrets = [
      marked,
      awsKeyId,
      awsSecret,
      token,
      fineGrained,
      splitToken.slice(0, 20),
      splitToken.slice(20),
      truncated,
      ...key.body,
    ];

    // The Harness and a verification command both print the whole corpus.
    const file = join(tempDir('factory-corpus-'), 'output.txt');
    writeFileSync(file, output + '\n');
    for (const secret of secrets) expect(readFileSync(file, 'utf8')).toContain(secret); // control
    const task = validTaskResponse();
    task.steps.push({ run: `cat ${file}` });
    task.result['summary'] = `Added sum().\n${output}`;
    const planning = validOutput('planning') as { tasks: { verification: unknown[] }[] };
    planning.tasks[0]?.verification.push({ key: 'leak', command: 'leak', required: true });
    const home = await initializedHome();
    useFakeHarness(home, scriptWith({ planning: [{ output: planning }] }, { 'add-sum': [task] }));
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: marked } });
    await mark(rt, ['PAYMENTS_DSN']);
    const repo = await registeredRepo(rt);
    await declareCommands(rt, repo.id, { ...FIXTURE_COMMANDS, leak: { run: `cat ${file}` } });
    const created = await json<JobBody>(
      post(rt, '/v1/jobs', {
        repositoryId: repo.id,
        title: 'Add sum()',
        description: output,
      }),
    );
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 20_000);
    expect(job.status).toBe('completed');

    const seen: [string, string][] = [['the runtime log', rt.output()]];
    const read = async (path: string) => {
      const text = await (await rt.request(path)).text();
      seen.push([path, text]);
      return text;
    };
    const logs = await read(`/v1/jobs/${job.id}/logs`);
    expect(logs.match(/marked \[REDACTED:PAYMENTS_DSN\]/g)?.length).toBeGreaterThanOrEqual(2);
    expect(logs).toContain('[REDACTED:aws_secret_access_key]');
    expect(logs).toContain('[REDACTED:private_key]');
    const artifacts = JSON.parse(await read(`/v1/jobs/${job.id}/artifacts`)) as { id: string }[];
    for (const a of artifacts) await read(`/v1/artifacts/${a.id}/content`);
    const events = JSON.parse(await read('/v1/events?limit=1000')) as EventBody[];
    for (const path of ['', '/attempts', '/reviews', '/tasks']) {
      await read(`/v1/jobs/${job.id}${path}`);
    }
    await read('/v1/config/export');
    const stream = await openStream(rt, `/v1/events/stream?job=${job.id}&after=0`);
    const last = events.filter((e) => e.jobId === job.id).at(-1);
    seen.push(['SSE', JSON.stringify(await stream.until((m) => m.id === String(last?.seq)))]);

    // An error that names what it was given.
    for (const secret of [marked, token, awsKeyId]) {
      const error = await post(rt, '/v1/factory/config/set', { key: secret, value: 1 });
      expect(error.status).toBe(400);
      const text = await error.text();
      expect(text).toContain('unknown Factory Level config key');
      seen.push(['an error', text]);
    }
    for (const [where, text] of seen) {
      for (const secret of secrets)
        expect(text.includes(secret), `${where}: ${secret}`).toBe(false);
    }

    // Nor in a backup's database, Artifacts, configuration or manifest. Its git bundles
    // aren't covered (ADR-0083).
    const backup = join(tempDir('factory-backup-'), 'backup');
    const made = await home.cli(['backup', 'create', backup]);
    expect(made.code, made.stderr).toBe(0);
    expectClean(backup, secrets);

    // Nor in any file of the factory home: the database, its WAL, Artifacts and logs.
    expect(await rt.stop()).toBe(0);
    for (const path of filesUnder(home.dir)) {
      const bytes = readFileSync(path);
      for (const secret of secrets) {
        expect(bytes.includes(secret), `${path}: ${secret}`).toBe(false);
      }
    }
  });

  it('is not in the live tail while a secret is still being written', async () => {
    const marked = fakePlainValue();
    const token = fakeGitHubToken();
    const marker = tempDir('factory-tail-');
    const task = validTaskResponse();
    task.steps.push({
      run:
        `printf 'ready\\nvalue ${marked.slice(0, 12)}'; touch ${marker}/a; ` +
        `while [ ! -e ${marker}/go ]; do sleep 0.1; done; ` +
        `printf '${marked.slice(12)}\\ntoken ${token.slice(0, 8)}'; touch ${marker}/b; ` +
        'while :; do sleep 0.2; done',
    });
    const home = await initializedHome();
    useFakeHarness(home, scriptWith({}, { 'add-sum': [task] }));
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: marked } });
    killGroupsOnFinish(rt);
    await mark(rt, ['PAYMENTS_DSN']);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const written = (name: string) =>
      waitFor(
        () => filesUnder(marker).some((f) => f.endsWith(`/${name}`)),
        20_000,
        `the Harness to write ${name}`,
      );
    const tail = async () => {
      const [attempt] = await json<{ id: string }[]>(rt.request(`/v1/jobs/${job.id}/attempts`));
      return json<{ lines: string[] }>(rt.request(`/v1/attempts/${attempt?.id ?? ''}/tail`));
    };
    const raw = () =>
      filesUnder(join(home.dir, 'run'))
        .map((f) => readFileSync(f, 'utf8'))
        .join('');

    await written('a');
    expect(raw()).toContain(marked.slice(0, 12)); // control
    expect((await tail()).lines.slice(-2)).toEqual(['ready', 'value [REDACTED:PAYMENTS_DSN]']);

    writeFileSync(join(marker, 'go'), '');
    await written('b');
    expect(raw()).toContain(token.slice(0, 8)); // control
    expect((await tail()).lines.slice(-2)).toEqual([
      'value [REDACTED:PAYMENTS_DSN]',
      'token [REDACTED:github_token]',
    ]);
  });
});
