#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { MergePolicySchema } from '@factory/domain';
import {
  retentionDisable,
  retentionEnable,
  retentionPreview,
  retentionShow,
} from './commands/retention.js';
import { RETENTION_DAYS_DEFAULT } from '@factory/domain';
import { holdCheck, holdConfirm, holdRelease, holdShow } from './commands/hold.js';
import {
  accountChange,
  accountList,
  accountResume,
  accountSet,
  accountWithdraw,
} from './commands/account.js';
import { activity, DEFAULT_TAIL_LINES } from './commands/activity.js';
import { backupCreate, backupList, backupVerify, restore } from './commands/backup.js';
import { budgetList, budgetSet } from './commands/budget.js';
import { configExport, configImport, configSet, configShow } from './commands/config.js';
import { doctor } from './commands/doctor.js';
import {
  inboxAnswer,
  inboxDecide,
  inboxDefer,
  inboxList,
  inboxShow,
  planShow,
} from './commands/inbox.js';
import { init } from './commands/init.js';
import {
  jobCancel,
  jobCreate,
  jobCreateFromIssue,
  jobList,
  jobReplan,
  jobResume,
  jobShow,
} from './commands/job.js';
import { logs } from './commands/logs.js';
import { planEdit, planRaw, planRequestChanges } from './commands/plan.js';
import { projectConfigSet, projectCreate, projectList, projectShow } from './commands/project.js';
import { repoAdd, repoIntakeSet, repoProfileDetect, repoProfileSet } from './commands/repo.js';
import { start, status, stop } from './commands/lifecycle.js';

const USAGE = `Usage: factory <command> [options]

Commands:
  init [--workspace-root <dir>]   Create the factory home, API token and config
  start                           Start the runtime in the background (localhost only)
  status [--json]                 Report whether the runtime is running
  stop                            Stop the runtime cleanly
  doctor [--json]                 Check tools and credential presence (via the runtime)
  account list [--json]           Show each Harness Account and what it used
  account set <account> <key> <value> [--expect-version <n>]
                                  Change one Harness Account setting: name, or
                                  maxConcurrentRuns (1-64, or unlimited)
  account resume <account> [--expect-version <n>]
                                  End an account's pause, once what caused it is fixed
  account change (--to <account> | --new <name> [--billing subscription|api_key])
                 [--from-config] [--confirm <preview>] [--json]
                                  Preview a change of account: both accounts, the
                                  unfinished Jobs, the Budgets and the limits; --confirm
                                  records it, and the next restart applies it.
                                  --from-config confirms a hand edit of config.json
  account withdraw                Withdraw the pending change
  backup create <dir>             Back up the running factory to an empty directory;
                                  Jobs go on. Not encrypted, and has no uncommitted work
  backup verify <dir>             Check a backup's files; changes nothing, needs no
                                  runtime, and doesn't test a restore
  backup list [--json]            Show each backup, and why one failed
  restore <backup> [--workspace-root <dir>]
                                  Make a new factory home (FACTORY_HOME) from a backup.
                                  Both directories must be empty. It starts in Restore
                                  Hold, where nothing runs
  hold show [--json]              Show Restore Hold, and the report of its checks
  hold confirm-original-stopped --expect-version <n>
                                  Say that the original factory is stopped, which the
                                  factory can't verify. Only then do the read-only
                                  checks run
  hold check                      Run the checks again (needed after each restart)
  hold release --report <id> --expect-version <n>
                                  Release the hold on that report. Restart the runtime
                                  after it. Every unfinished Job stays paused
  retention show [--json]         Show whether retention is on, and its last run
  retention preview [--days <n>] [--json]
                                  Show what a period (30 days unless named) would
                                  delete now. Deletes nothing
  retention enable --preview <id> --days <n>
                                  Turn on exactly that previewed period. It runs at
                                  each start and once a day
  retention disable               Turn it off
  budget list [--json]            Show each Budget, what its period used and its limits
  budget set <job|project|account> <id|name> <tokens|usd> [--warn <n|off>]
             [--soft <n|off>] [--hard <n|off>] [--cancel-on-hard true|false]
             [--expect-version <n>]
                                  Set a Budget's limits (audited, off by default); a
                                  limit already reached is raised only through its
                                  Inbox Item; Project and account Budgets start again
                                  each month (timezone: budgets.timezone)
  config show [--json]            Show the Factory Level (factory-wide configuration):
                                  its version, each key's value and source
  config set <key> <value> [--expect-version <n>]
                                  Set one Factory Level key (for example
                                  concurrency.global); a stale version is refused
  config export                   Print the Factory Level, Projects and Repositories as
                                  YAML, keyed by name (no token values)
  config import <file> [--apply --expect-version <n>] [--json]
                                  Validate a YAML export and print its diff; --apply
                                  applies exactly that diff in one audited change (it
                                  may create Projects, never registers a Repository)
  project create <name> [--json] Create a Project (the only way one comes to exist)
  project list [--json]           List Projects with their Repositories and active Jobs
  project show <project> [--json] Show a Project: the config set on it, its Repositories
                                  and active Jobs
  project config set <project> <key> <value>
                                  Set one Project config key (dotted when nested, for
                                  example concurrency.perJob); new Jobs use it, Jobs
                                  already created keep their frozen configuration
  repo add <path> [--project <name>] [--test-command <cmd>]
           [--typecheck-command <cmd>] [--github <owner/name>]
           [--required-check <name>]... [--merge-policy never_auto|human_approval]
           [--merge-method merge|squash|rebase] [--setup <cmd>]
           [--intake-label <label>] [--yes]
                                  Register a Repository in an existing Project (unset:
                                  the only Project; an unknown one is refused): make its
                                  Factory Clone and save its confirmed commands (your
                                  checkout is never modified);
                                  --setup runs in each Worktree before the Harness and
                                  verification (for example "npm ci"); every field of the
                                  detected Repository Profile is shown first (--yes
                                  accepts them); setup is never detected;
                                  --intake-label opts it into GitHub Issues intake
  repo intake set <repo> <label> | repo intake off <repo>
                                  GitHub Issues intake: each open issue with the label
                                  becomes an Inbox item "Start a Job from owner/name#N?"
                                  (needs GitHub coordinates); off cancels the open ones
  repo profile detect <repo> [--yes]
                                  Re-run Profile Detection on the source's HEAD and show
                                  the diff against the saved profile; saved once confirmed
  repo profile set <repo> <key> <value>
                                  Set one profile field: commands.<name> (empty removes),
                                  commands.<name>.acceptsArgs true|false, packageManager,
                                  sensitivePaths, instructionFiles, requiredChecks (JSON
                                  arrays), setup (empty removes)
  job create --title <text> [--project <id|name>] [--repo <id|name>]...
             [--description <text>] [--per-repository <n>] [--per-job <n>]
             [--merge-policy <policy>]
                                  Create a Job (unset --project: the only Project;
                                  unset --repo: the Project's only Repository, or with
                                  several, triage chooses; repeat --repo for a
                                  multi-repo Job, all of one Project); the
                                  concurrency flags override its Task limits, and
                                  --merge-policy may only make each Repository's stricter
  job create --from-issue <owner/name#N> [--repo <id|name>]... [--per-repository <n>]
             [--per-job <n>] [--merge-policy <policy>]
                                  Create a Job from a GitHub issue of a registered
                                  Repository: its title, and its text as an untrusted
                                  description; the issue's Repository plus any --repo;
                                  an issue starts at most one Job
  job list [--json]               List Jobs, newest first
  job show <id> [--json]          Show a Job: status, Stages, Workflow Snapshot, config
  job cancel <id> [--reason <text>]
                                  Cancel a Job, stopping its running work
  job resume <id>                 Let a Job go on after the Harness Account changed
  job replan <id> --feedback <text>
                                  Ask for a Replan during execution: nothing new is
                                  dispatched, planning starts once no Attempt is in
                                  flight, and unaffected Tasks keep their work
  logs <job> [--json]             Show the (redacted) Harness and verification output
                                  of a Job's Attempts
  plan show <job> [--json|--raw]  Show the Job's Plan for approval: Specification, DAG,
                                  parallel waves, risks, decision points, estimate
                                  (--raw: the Plan itself, as JSON for plan edit)
  plan edit <job> --file <plan.json>
                                  Replace the waiting Plan with yours (a Plan Edit:
                                  validated, not a Replan)
  plan request-changes <job> --feedback <text>
                                  Send the waiting Plan back to the planner (a Replan,
                                  capped by maxReplans)
  inbox [--all] [--json]          List open Inbox Items (--all: every item, deferred too)
  inbox show <id> [--json]        Show an Inbox Item, its version and options
  inbox decide <id> <option> --expect-version <n> [--subject <ref>] [--comment <text>] [--grant <n>]
               [--amount <n>]   (a Budget's authorize only: how many more tokens or dollars)
               [--head <task>=<sha|none>]...   (rebuild only: every head 'inbox show' lists)
               [--path <path>]... [--sensitive-path <path>]...   (approve_selected only, for a scope
                                  request; each Sensitive Path must be named by itself)
                                  Decide an item (a stale version or subject is refused)
  inbox answer <id> (--answer [<q>=]<text>... | --file <answers.json>) [--expect-version <n>]
                                  Answer a Question (an option or free text per question);
                                  a fresh Attempt continues the Task with the answers.
                                  A cleanup Approval: --answer worktrees=discard|keep,
                                  pull_request=close|keep, remote_branch=delete|keep
                                  (a multi-repo Job's keys start with the Repository:
                                  web.pull_request=close)
  inbox defer <id> | undefer <id> Hide an item from the default view, or show it again
  activity [--lines <n>] [--json] What is running now: each running Attempt with its
                                  Harness, model, Repository, tier, heartbeat, ports and
                                  the redacted tail of its output (default 20 lines)

Environment:
  FACTORY_HOME   factory home directory (default ~/.factory)
  FACTORY_PORT   override the configured runtime port (0 = any free port)
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'init': {
      const { values } = parseArgs({
        args: rest,
        options: { 'workspace-root': { type: 'string' } },
      });
      return init({ workspaceRoot: values['workspace-root'] });
    }
    case 'start':
      parseArgs({ args: rest, options: {} });
      return start();
    case 'status': {
      const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' } } });
      return status({ json: values.json === true });
    }
    case 'stop':
      parseArgs({ args: rest, options: {} });
      return stop();
    case 'doctor': {
      const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' } } });
      return doctor({ json: values.json === true });
    }
    case 'repo': {
      const [sub, ...subArgs] = rest;
      if (sub === 'profile') return repoProfile(subArgs);
      if (sub === 'intake') return repoIntake(subArgs);
      if (sub !== 'add') {
        process.stderr.write(`factory: unknown repo command '${sub ?? ''}'\n\n${USAGE}`);
        return 2;
      }
      const { values, positionals } = parseArgs({
        args: subArgs,
        allowPositionals: true,
        options: {
          project: { type: 'string' },
          'test-command': { type: 'string' },
          'typecheck-command': { type: 'string' },
          github: { type: 'string' },
          'required-check': { type: 'string', multiple: true },
          'merge-policy': { type: 'string' },
          'merge-method': { type: 'string' },
          setup: { type: 'string' },
          'intake-label': { type: 'string' },
          yes: { type: 'boolean', short: 'y' },
        },
      });
      const [path, ...extra] = positionals;
      if (path === undefined || extra.length > 0) {
        process.stderr.write(`factory: repo add takes exactly one path\n\n${USAGE}`);
        return 2;
      }
      return repoAdd({
        path,
        project: values.project,
        testCommand: values['test-command'],
        typecheckCommand: values['typecheck-command'],
        github: values.github,
        requiredChecks: values['required-check'] ?? [],
        mergePolicy: values['merge-policy'],
        mergeMethod: values['merge-method'],
        setup: values.setup,
        intakeLabel: values['intake-label'],
        yes: values.yes === true,
      });
    }
    case 'account':
      return account(rest);
    case 'backup':
      return backup(rest);
    case 'restore': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { 'workspace-root': { type: 'string' } },
      });
      const [from, ...extra] = positionals;
      if (from === undefined || extra.length > 0) {
        process.stderr.write(`factory: restore takes exactly one backup\n\n${USAGE}`);
        return 2;
      }
      return restore(from, { workspaceRoot: values['workspace-root'] });
    }
    case 'hold':
      return hold(rest);
    case 'retention':
      return retention(rest);
    case 'budget':
      return budget(rest);
    case 'config':
      return config(rest);
    case 'project':
      return project(rest);
    case 'job':
      return job(rest);
    case 'inbox':
      return inbox(rest);
    case 'plan':
      return plan(rest);
    case 'logs': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { json: { type: 'boolean' } },
      });
      const [id, ...extra] = positionals;
      if (id === undefined || extra.length > 0) {
        process.stderr.write(`factory: logs takes exactly one Job id\n\n${USAGE}`);
        return 2;
      }
      return logs(id, { json: values.json === true });
    }
    case 'activity': {
      const { values } = parseArgs({
        args: rest,
        options: { json: { type: 'boolean' }, lines: { type: 'string' } },
      });
      const lines = values.lines === undefined ? DEFAULT_TAIL_LINES : Number(values.lines);
      if (!Number.isInteger(lines) || lines < 0) {
        process.stderr.write(`factory: --lines takes a whole number\n\n${USAGE}`);
        return 2;
      }
      return activity({ json: values.json === true, lines });
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return command === undefined ? 2 : 0;
    default:
      process.stderr.write(`factory: unknown command '${command}'\n\n${USAGE}`);
      return 2;
  }
}

function backup(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { json: { type: 'boolean' } },
  });
  const [directory, ...extra] = positionals;
  if (sub === 'list' && directory === undefined) return backupList({ json: values.json === true });
  if (directory !== undefined && extra.length === 0) {
    if (sub === 'create') return backupCreate(directory);
    if (sub === 'verify') return backupVerify(directory);
  }
  process.stderr.write(
    `factory: usage: backup create <dir> | backup verify <dir> | backup list\n\n${USAGE}`,
  );
  return Promise.resolve(2);
}

function hold(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      report: { type: 'string' },
      'expect-version': { type: 'string' },
    },
  });
  const { report } = values;
  const version = /^\d+$/.test(values['expect-version'] ?? '')
    ? Number(values['expect-version'])
    : undefined;
  if (positionals.length === 0) {
    if (sub === 'show') return holdShow({ json: values.json === true });
    if (sub === 'check') return holdCheck();
    if (sub === 'confirm-original-stopped' && version !== undefined) return holdConfirm(version);
    if (sub === 'release' && version !== undefined && report !== undefined) {
      return holdRelease({ report, expectedVersion: version });
    }
  }
  process.stderr.write(
    `factory: usage: hold show | hold confirm-original-stopped --expect-version <n> | hold check | hold release --report <id> --expect-version <n>\n\n${USAGE}`,
  );
  return Promise.resolve(2);
}

function retention(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      days: { type: 'string' },
      preview: { type: 'string' },
    },
  });
  const days = values.days === undefined ? undefined : Number(values.days);
  const valid = days === undefined || (Number.isInteger(days) && days >= 1 && days <= 3650);
  if (positionals.length === 0 && valid) {
    const json = values.json === true;
    if (sub === 'show') return retentionShow({ json });
    if (sub === 'preview') return retentionPreview(days ?? RETENTION_DAYS_DEFAULT, { json });
    if (sub === 'disable') return retentionDisable();
    if (sub === 'enable' && days !== undefined && values.preview !== undefined) {
      return retentionEnable(values.preview, days);
    }
  }
  process.stderr.write(
    `factory: usage: retention show | retention preview [--days <1-3650>] | retention enable --preview <id> --days <1-3650> | retention disable\n\n${USAGE}`,
  );
  return Promise.resolve(2);
}

function budget(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      warn: { type: 'string' },
      soft: { type: 'string' },
      hard: { type: 'string' },
      'cancel-on-hard': { type: 'string' },
      'expect-version': { type: 'string' },
    },
  });
  if (sub === 'list' && positionals.length === 0) return budgetList({ json: values.json === true });
  if (sub === 'set' && positionals.length === 3) return budgetSet(positionals, values);
  process.stderr.write(`factory: usage: budget list | budget set …\n\n${USAGE}`);
  return Promise.resolve(2);
}

function account(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      'expect-version': { type: 'string' },
      to: { type: 'string' },
      new: { type: 'string' },
      billing: { type: 'string' },
      'from-config': { type: 'boolean' },
      confirm: { type: 'string' },
    },
  });
  if (sub === 'change' && positionals.length === 0) return accountChange(values);
  if (sub === 'withdraw' && positionals.length === 0) return accountWithdraw();
  if (sub === 'list' && positionals.length === 0)
    return accountList({ json: values.json === true });
  const [id, key, value] = positionals;
  const version = values['expect-version'];
  if (
    sub === 'set' &&
    positionals.length === 3 &&
    id !== undefined &&
    key !== undefined &&
    value !== undefined &&
    (version === undefined || /^[1-9]\d*$/.test(version))
  ) {
    return accountSet(id, {
      key,
      value,
      ...(version === undefined ? {} : { expectVersion: Number(version) }),
    });
  }
  if (
    sub === 'resume' &&
    positionals.length === 1 &&
    id !== undefined &&
    (version === undefined || /^[1-9]\d*$/.test(version))
  ) {
    return accountResume(id, version === undefined ? undefined : Number(version));
  }
  process.stderr.write(
    `factory: usage: account list | account set <account> <key> <value> | account resume <account> | account change … | account withdraw\n\n${USAGE}`,
  );
  return Promise.resolve(2);
}

function config(argv: string[]): Promise<number> | number {
  const [sub, ...args] = argv;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      'expect-version': { type: 'string' },
      apply: { type: 'boolean' },
    },
  });
  const raw = values['expect-version'];
  const expectVersion = raw === undefined ? undefined : Number(raw);
  if (expectVersion !== undefined && (!Number.isInteger(expectVersion) || expectVersion < 1)) {
    process.stderr.write(`factory: --expect-version takes a version number\n\n${USAGE}`);
    return 2;
  }
  const apply = values.apply === true;
  if (apply && sub !== 'import') {
    process.stderr.write(`factory: --apply is for config import\n\n${USAGE}`);
    return 2;
  }
  switch (sub) {
    case 'show':
      if (positionals.length > 0 || expectVersion !== undefined) {
        process.stderr.write(`factory: config show takes no arguments\n\n${USAGE}`);
        return 2;
      }
      return configShow({ json: values.json === true });
    case 'set': {
      const [key, value, ...extra] = positionals;
      if (key === undefined || value === undefined || extra.length > 0) {
        process.stderr.write(`factory: config set takes <key> <value>\n\n${USAGE}`);
        return 2;
      }
      return configSet(key, value, expectVersion === undefined ? {} : { expectVersion });
    }
    case 'export':
      if (positionals.length > 0 || expectVersion !== undefined || values.json === true) {
        process.stderr.write(`factory: config export takes no arguments\n\n${USAGE}`);
        return 2;
      }
      return configExport();
    case 'import': {
      const [file, ...extra] = positionals;
      if (file === undefined || extra.length > 0) {
        process.stderr.write(`factory: config import takes <file>\n\n${USAGE}`);
        return 2;
      }
      if (apply !== (expectVersion !== undefined)) {
        process.stderr.write(
          `factory: --apply takes --expect-version <n>, the version its diff was shown at\n\n${USAGE}`,
        );
        return 2;
      }
      return configImport(file, {
        apply,
        json: values.json === true,
        ...(expectVersion === undefined ? {} : { expectVersion }),
      });
    }
    default:
      process.stderr.write(`factory: unknown config command '${sub ?? ''}'\n\n${USAGE}`);
      return 2;
  }
}

function repoIntake(argv: string[]): Promise<number> | number {
  const [action, ...args] = argv;
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  if (action === 'set' && positionals.length === 2) {
    const [ref = '', label = ''] = positionals;
    return repoIntakeSet(ref, label);
  }
  if (action === 'off' && positionals.length === 1)
    return repoIntakeSet(positionals[0] ?? '', null);
  process.stderr.write(`factory: repo intake takes set <repo> <label> or off <repo>\n\n${USAGE}`);
  return 2;
}

function repoProfile(argv: string[]): Promise<number> | number {
  const [action, ...args] = argv;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: action === 'detect' ? { yes: { type: 'boolean', short: 'y' } } : {},
  });
  if (action === 'detect') {
    const [ref, ...extra] = positionals;
    if (ref === undefined || extra.length > 0) {
      process.stderr.write(`factory: repo profile detect takes one Repository\n\n${USAGE}`);
      return 2;
    }
    return repoProfileDetect(ref, { yes: values.yes === true });
  }
  if (action === 'set') {
    const [ref, key, value, ...extra] = positionals;
    if (ref === undefined || key === undefined || value === undefined || extra.length > 0) {
      process.stderr.write(
        `factory: repo profile set takes <repo> <key> <value> (quote the value)\n\n${USAGE}`,
      );
      return 2;
    }
    return repoProfileSet(ref, key, value);
  }
  process.stderr.write(`factory: unknown repo profile command '${action ?? ''}'\n\n${USAGE}`);
  return 2;
}

function project(argv: string[]): Promise<number> | number {
  const [sub, ...args] = argv;
  if (sub === 'config') {
    const [action, ...setArgs] = args;
    const { positionals } = parseArgs({ args: setArgs, allowPositionals: true, options: {} });
    const [ref, key, value, ...extra] = positionals;
    if (action !== 'set' || ref === undefined || key === undefined || value === undefined) {
      process.stderr.write(`factory: project config set takes <project> <key> <value>\n\n${USAGE}`);
      return 2;
    }
    if (extra.length > 0) {
      process.stderr.write(`factory: project config set takes one value; quote it\n`);
      return 2;
    }
    return projectConfigSet(ref, key, value);
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean' } },
  });
  const json = values.json === true;
  switch (sub) {
    case 'create':
    case 'show': {
      const [ref, ...extra] = positionals;
      if (ref === undefined || extra.length > 0) {
        process.stderr.write(`factory: project ${sub} takes exactly one Project\n\n${USAGE}`);
        return 2;
      }
      return sub === 'create' ? projectCreate(ref, { json }) : projectShow(ref, { json });
    }
    case 'list':
      if (positionals.length > 0) {
        process.stderr.write(`factory: project list takes no arguments\n\n${USAGE}`);
        return 2;
      }
      return projectList({ json });
    default:
      process.stderr.write(`factory: unknown project command '${sub ?? ''}'\n\n${USAGE}`);
      return 2;
  }
}

function job(argv: string[]): Promise<number> | number {
  const [sub, ...args] = argv;
  switch (sub) {
    case 'create': {
      const { values } = parseArgs({
        args,
        options: {
          project: { type: 'string' },
          repo: { type: 'string', multiple: true },
          title: { type: 'string' },
          description: { type: 'string' },
          'from-issue': { type: 'string' },
          'per-repository': { type: 'string' },
          'per-job': { type: 'string' },
          'merge-policy': { type: 'string' },
        },
      });
      const fromIssue = values['from-issue'];
      if (
        fromIssue !== undefined &&
        (values.title !== undefined ||
          values.description !== undefined ||
          values.project !== undefined)
      ) {
        process.stderr.write(
          `factory: job create --from-issue takes its title, description and Project from the issue: drop --title, --description and --project\n\n${USAGE}`,
        );
        return 2;
      }
      if (fromIssue === undefined && values.title === undefined) {
        process.stderr.write(`factory: job create needs --title (or --from-issue)\n\n${USAGE}`);
        return 2;
      }
      const perRepository = limitFlag('--per-repository', values['per-repository']);
      const perJob = limitFlag('--per-job', values['per-job']);
      if (perRepository === null || perJob === null) return 2;
      const mergePolicy =
        values['merge-policy'] === undefined
          ? undefined
          : MergePolicySchema.safeParse(values['merge-policy']);
      if (mergePolicy?.success === false) {
        process.stderr.write(
          `factory: --merge-policy takes ${MergePolicySchema.options.join(' or ')} (auto_if_low_risk_and_green is not available yet: Phase F)\n\n${USAGE}`,
        );
        return 2;
      }
      const concurrency = {
        ...(perRepository === undefined ? {} : { perRepository }),
        ...(perJob === undefined ? {} : { perJob }),
      };
      if (fromIssue !== undefined) {
        return jobCreateFromIssue({
          ...(mergePolicy === undefined ? {} : { mergePolicy: mergePolicy.data }),
          issue: fromIssue,
          repos: values.repo ?? [],
          concurrency,
        });
      }
      return jobCreate({
        ...(mergePolicy === undefined ? {} : { mergePolicy: mergePolicy.data }),
        project: values.project,
        repos: values.repo ?? [],
        title: values.title ?? '',
        description: values.description,
        concurrency,
      });
    }
    case 'list': {
      const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } });
      return jobList({ json: values.json === true });
    }
    case 'replan': {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { feedback: { type: 'string' } },
      });
      const [id, ...extra] = positionals;
      if (id === undefined || extra.length > 0) {
        process.stderr.write(`factory: job replan takes exactly one Job id\n\n${USAGE}`);
        return 2;
      }
      if (values.feedback === undefined || values.feedback.trim() === '') {
        process.stderr.write(`factory: job replan needs --feedback <text>\n`);
        return 2;
      }
      return jobReplan(id, { feedback: values.feedback });
    }
    case 'show':
    case 'resume':
    case 'cancel': {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: 'boolean' }, reason: { type: 'string' } },
      });
      const [id, ...extra] = positionals;
      if (id === undefined || extra.length > 0) {
        process.stderr.write(`factory: job ${sub} takes exactly one Job id\n\n${USAGE}`);
        return 2;
      }
      if (sub === 'resume') return jobResume(id);
      return sub === 'show'
        ? jobShow(id, { json: values.json === true })
        : jobCancel(id, { reason: values.reason });
    }
    default:
      process.stderr.write(`factory: unknown job command '${sub ?? ''}'\n\n${USAGE}`);
      return 2;
  }
}

function plan(argv: string[]): Promise<number> | number {
  const [sub, ...subArgs] = argv;
  const { values, positionals } = parseArgs({
    args: subArgs,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      raw: { type: 'boolean' },
      file: { type: 'string' },
      feedback: { type: 'string' },
    },
  });
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) {
    process.stderr.write(`factory: plan ${sub ?? ''} takes exactly one Job id\n\n${USAGE}`);
    return 2;
  }
  switch (sub) {
    case 'show':
      return values.raw === true ? planRaw(id) : planShow(id, { json: values.json === true });
    case 'edit':
      if (values.file === undefined) {
        process.stderr.write(`factory: plan edit needs --file <plan.json>\n`);
        return 2;
      }
      return planEdit(id, { file: values.file });
    case 'request-changes':
      if (values.feedback === undefined || values.feedback.trim() === '') {
        process.stderr.write(`factory: plan request-changes needs --feedback <text>\n`);
        return 2;
      }
      return planRequestChanges(id, { feedback: values.feedback });
    default:
      process.stderr.write(`factory: unknown plan command '${sub ?? ''}'\n\n${USAGE}`);
      return 2;
  }
}

function inbox(argv: string[]): Promise<number> | number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      'expect-version': { type: 'string' },
      subject: { type: 'string' },
      comment: { type: 'string' },
      grant: { type: 'string' },
      amount: { type: 'string' },
      head: { type: 'string', multiple: true },
      path: { type: 'string', multiple: true },
      'sensitive-path': { type: 'string', multiple: true },
      answer: { type: 'string', multiple: true },
      file: { type: 'string' },
    },
  });
  const [sub, id, ...extra] = positionals;
  const json = values.json === true;
  switch (sub) {
    case undefined:
      return inboxList({ all: values.all === true, json });
    case 'show':
    case 'defer':
    case 'undefer':
      if (id === undefined || extra.length > 0) {
        process.stderr.write(`factory: inbox ${sub} takes exactly one item id\n\n${USAGE}`);
        return 2;
      }
      return sub === 'show' ? inboxShow(id, { json }) : inboxDefer(id, sub === 'defer');
    case 'answer': {
      if (id === undefined || extra.length > 0) {
        process.stderr.write(`factory: inbox answer takes exactly one item id\n\n${USAGE}`);
        return 2;
      }
      const answers = values.answer ?? [];
      if (answers.length > 0 === (values.file !== undefined)) {
        process.stderr.write(
          `factory: inbox answer needs --answer <text>... or --file <path>, not both\n`,
        );
        return 2;
      }
      const raw = values['expect-version'];
      const version = Number(raw);
      if (raw !== undefined && (!Number.isInteger(version) || version < 0)) {
        process.stderr.write(`factory: --expect-version needs a whole number, not '${raw}'\n`);
        return 2;
      }
      return inboxAnswer(id, {
        answers,
        file: values.file,
        expectVersion: raw === undefined ? undefined : version,
      });
    }
    case 'decide': {
      const [option, ...more] = extra;
      const version = Number(values['expect-version']);
      if (id === undefined || option === undefined || more.length > 0) {
        process.stderr.write(`factory: inbox decide takes an item id and an option\n\n${USAGE}`);
        return 2;
      }
      if (values['expect-version'] === undefined || !Number.isInteger(version) || version < 0) {
        process.stderr.write(
          `factory: inbox decide needs --expect-version <n> (the version 'inbox show' printed)\n`,
        );
        return 2;
      }
      const grant = values.grant === undefined ? undefined : Number(values.grant);
      if (grant !== undefined && !Number.isInteger(grant)) {
        process.stderr.write(
          `factory: --grant needs a whole number, not '${String(values.grant)}'\n`,
        );
        return 2;
      }
      const heads = Object.fromEntries(
        (values.head ?? []).map((h): [string, string] => {
          const eq = h.indexOf('=');
          return eq === -1 ? [h, ''] : [h.slice(0, eq), h.slice(eq + 1)];
        }),
      );
      return inboxDecide(id, option, {
        heads: values.head === undefined ? undefined : heads,
        paths: values.path,
        sensitivePaths: values['sensitive-path'],
        expectVersion: version,
        subject: values.subject,
        comment: values.comment,
        grant,
        amount: values.amount === undefined ? undefined : Number(values.amount),
      });
    }
    default:
      process.stderr.write(`factory: unknown inbox command '${sub}'\n\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`factory: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);

/** A concurrency limit flag: `undefined` when absent, `null` (reported) when not a whole number. */
function limitFlag(flag: string, raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    process.stderr.write(`factory: ${flag} needs a whole number, not '${raw}'\n`);
    return null;
  }
  return Number(raw);
}
