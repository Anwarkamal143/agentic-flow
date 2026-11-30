/**
 * The dangerous operations every agent is denied, with no Approval that
 * overrides it (ADR-0086, ADR-0103; ARCHITECTURE §11). A factory hook checks
 * each tool call with these rules. They look at the program and its arguments,
 * in compound commands and inside common wrappers, and not at words anywhere
 * in the text. They are in addition to each Role's tool policy.
 *
 * This is a guardrail, not isolation: it checks tool calls, not what a program
 * does once it runs. No I/O, and no imports but the shell splitter.
 */
import {
  parseShell,
  ShellParseError,
  type ShellWord,
  type SimpleCommand,
} from './shell-commands.js';

/** Raised by every change to the rules; each decision is recorded with it. */
export const DANGEROUS_OPERATION_RULES_VERSION = 2;

export interface ToolDenial {
  rule: string;
  /** The listed program, or the tool. Never the command itself, which may hold a secret. */
  program: string;
  reason: string;
}

export interface ToolUseContext {
  /** The Harness Run's working directory, its links followed. */
  root: string;
  home: string;
  /** More files no agent may read, such as the factory's API token. */
  protectedPaths: readonly string[];
  /** An absolute path as the system would open it: links followed, then `..`, as far as it exists. */
  realPath: (path: string) => string;
}

const NO_OVERRIDE = 'The factory always denies this to agents, and no approval changes that.';

function denial(rule: string, program: string, why: string): ToolDenial {
  return { rule, program, reason: `${why} ${NO_OVERRIDE}` };
}

/** Why this tool call is denied, or `undefined`. Pure, given `realPath`. */
export function checkToolUse(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  context: ToolUseContext,
): ToolDenial | undefined {
  if (tool === 'Bash') {
    const { command } = input;
    return typeof command === 'string'
      ? checkCommand(command, context)
      : denial('unparsed', tool, 'This Bash call has no command to check.');
  }
  return checkFileTool(tool, input, context);
}

// ---- File tools ---------------------------------------------------------------

/** Known credential locations, under the home directory. */
const HOME_CREDENTIALS: readonly string[] = [
  ...['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.password-store', '.terraform.d'],
  ...['.config/gh', '.config/hub', '.config/gcloud', '.config/op', '.config/git/credentials'],
  ...['.docker/config.json', '.netrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.pgpass'],
  ...['.my.cnf', '.git-credentials', '.gem/credentials', '.m2/settings.xml'],
  ...['.cargo/credentials', '.cargo/credentials.toml', '.claude.json', '.claude/.credentials.json'],
  ...['Library/Keychains'],
];
const SYSTEM_CREDENTIALS: readonly string[] = [
  ...['/etc/shadow', '/etc/sudoers', '/etc/master.passwd', '/private/etc/master.passwd'],
  ...['/private/etc/sudoers', '/run/secrets', '/Library/Keychains'],
];

/** The absolute path, `..` and all, with a leading `~` worked out. */
function absolute(path: string, context: ToolUseContext): string {
  const expanded = path === '~' || path.startsWith('~/') ? context.home + path.slice(1) : path;
  return expanded.startsWith('/') ? expanded : `${context.root}/${expanded}`;
}

/** The same path with its `..` worked out first, as many programs do before opening it. */
function normalized(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** Whether `path` is `dir` or inside it. */
function within(path: string, dir: string): boolean {
  return dir === '/' || path === dir || path.startsWith(`${dir}/`);
}

/**
 * What `path` can open. A program may work out `..` before or after the
 * system follows links, so every one of these must be allowed.
 */
function openedPaths(path: string, context: ToolUseContext): string[] {
  const full = absolute(path, context);
  return [context.realPath(full), context.realPath(normalized(full))];
}

/** Why a file can't be changed: it is outside the Worktree, or it is git's own. */
function changeProblem(path: string, context: ToolUseContext): 'outside' | 'git' | undefined {
  const real = openedPaths(path, context).map(normalized);
  if (real.some((p) => !within(p, context.root))) return 'outside';
  const inGit = (p: string) =>
    p.slice(context.root.length).toLowerCase().split('/').includes('.git');
  return real.some(inGit) ? 'git' : undefined;
}

function checkFileTool(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  context: ToolUseContext,
): ToolDenial | undefined {
  const text = (key: string) => {
    const value = input[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const pathsOf = (path: string) => openedPaths(path, context);
  switch (tool) {
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = text('file_path') ?? text('notebook_path');
      if (path === undefined) return denial('unparsed', tool, 'This call names no file to check.');
      const problem = changeProblem(path, context);
      if (problem === 'outside') {
        return denial('file.outside_worktree', tool, 'It writes outside the Worktree.');
      }
      if (problem === 'git') return denial('file.git', tool, "It writes git's own files.");
      return undefined;
    }
    case 'Read':
    case 'NotebookRead': {
      const path = text('file_path') ?? text('notebook_path');
      if (path === undefined) return denial('unparsed', tool, 'This call names no file to check.');
      return credentials(tool, pathsOf(path), false, context);
    }
    case 'Grep':
    case 'Glob':
    case 'LS': {
      const base = text('path') ?? '.';
      const pattern = tool === 'Glob' ? (text('pattern') ?? '') : '';
      return credentials(tool, pathsOf(searchRoot(base, pattern)), true, context);
    }
    default:
      return undefined;
  }
}

/** The directory a Glob searches: where its fixed part leads, or `/` when it can lead anywhere. */
function searchRoot(base: string, pattern: string): string {
  const parts = pattern.split('/');
  const magic = parts.findIndex((p) => /[*?[\]{}()!]/.test(p));
  const fixed = magic === -1 ? parts : parts.slice(0, magic);
  const rest = magic === -1 ? [] : parts.slice(magic);
  if (rest.some((p) => p.includes('..')) || /[{,(|]\s*[/~]/.test(pattern)) return '/';
  const lead = fixed.join('/');
  if (pattern.startsWith('/')) return lead === '' ? '/' : lead;
  return pattern.startsWith('~') ? lead : `${base}/${lead}`;
}

function credentials(
  tool: string,
  paths: readonly string[],
  searches: boolean,
  context: ToolUseContext,
): ToolDenial | undefined {
  const known = [
    ...HOME_CREDENTIALS.map((p) => `${context.home}/${p}`),
    ...SYSTEM_CREDENTIALS,
    ...context.protectedPaths,
  ].flatMap((p) => [p, context.realPath(p)]);
  // Some file systems ignore case, so `.SSH` can be `.ssh`.
  const hit = paths
    .map((p) => normalized(p).toLowerCase())
    .some((path) =>
      known
        .map((k) => k.toLowerCase())
        .some((k) => within(path, k) || (searches && within(k, path))),
    );
  return hit
    ? denial('file.credentials', tool, 'It reads a known credential location, or searches one.')
    : undefined;
}

// ---- Commands -----------------------------------------------------------------

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set([...SHELLS, 'python', 'python3', 'node', 'perl', 'ruby', 'php']);
const DOWNLOADERS = new Set(['curl', 'wget']);
/** Only denied when what they download is run. */
const FETCHERS = new Set(['http', 'https', 'fetch', 'aria2c', 'lynx']);

/** How a SQL client is given SQL: after these options, or as plain arguments after the database. */
const SQL_CLIENTS: Readonly<Record<string, { options: readonly string[]; plain: boolean }>> = {
  psql: { options: ['-c', '--command'], plain: false },
  mysql: { options: ['-e', '--execute'], plain: false },
  mariadb: { options: ['-e', '--execute'], plain: false },
  sqlcmd: { options: ['-Q', '-q'], plain: false },
  'clickhouse-client': { options: ['-q', '--query'], plain: false },
  cockroach: { options: ['-e', '--execute'], plain: false },
  sqlite3: { options: ['-cmd'], plain: true },
  sqlite: { options: ['-cmd'], plain: true },
  duckdb: { options: ['-c', '-s', '-cmd'], plain: true },
};

/** Programs that are always denied. */
const ALWAYS: Readonly<Record<string, readonly [rule: string, why: string]>> = {
  gh: ['github.cli', 'GitHub is the factory’s job. It never uses your `gh` login.'],
  ...each(['curl', 'wget'], 'network.download', 'It downloads from the network.'),
  ...each(
    ['sudo', 'doas', 'su', 'chown', 'chgrp', 'setfacl', 'passwd', 'visudo', 'dscl', 'useradd'],
    'access.change',
    'It changes permissions, or runs as another user.',
  ),
  ...each(
    ['usermod', 'userdel', 'groupadd', 'ssh-keygen', 'ssh-add', 'ssh-copy-id', 'security'],
    'access.change',
    'It changes accounts or credentials.',
  ),
  ...each(['dropdb'], 'sql.destructive', 'It deletes a database.'),
  ...each(['twine', 'np', 'release-it'], 'package.publish', 'It publishes a package.'),
  ...each(['vercel', 'heroku', 'ansible-playbook'], 'deploy', 'It can deploy to production.'),
};

function each(programs: readonly string[], rule: string, why: string) {
  return Object.fromEntries(programs.map((p) => [p, [rule, why] as const]));
}

/** Denied when the program's leading words are one of these sequences (`*` is any one word). */
const SUBCOMMANDS: readonly [
  rule: string,
  why: string,
  programs: Readonly<Record<string, string>>,
][] = [
  [
    'package.publish',
    'It publishes a package, or changes a published one.',
    {
      npm: 'publish|unpublish|deprecate|dist-tag',
      pnpm: 'publish|unpublish|deprecate|dist-tag',
      yarn: 'publish|npm publish|npm tag|workspace * publish|workspace * npm publish|workspaces foreach npm publish',
      ...{ bun: 'publish', cargo: 'publish|yank', poetry: 'publish', uv: 'publish' },
      ...{ flit: 'publish', hatch: 'publish', gem: 'push|yank', lerna: 'publish' },
      ...{ changeset: 'publish', docker: 'push|image push', podman: 'push|image push' },
      ...{ helm: 'push', nuget: 'push', dotnet: 'nuget push', mix: 'hex.publish' },
    },
  ],
  [
    'access.change',
    'It changes permissions, accounts or credentials.',
    {
      npm: 'login|logout|adduser|add-user|token|owner|access|profile',
      pnpm: 'login|logout|adduser',
      yarn: 'login|logout|npm login|npm logout',
      ...{ docker: 'login|logout', podman: 'login|logout', cargo: 'login|logout|owner' },
      ...{ aws: 'iam|configure|sso|sts|secretsmanager', gcloud: 'auth|iam', az: 'login|role|ad' },
      ...{ kubectl: 'config|auth|certificate', helm: 'registry login', vault: 'write|login|token' },
      ...{ gem: 'signin|owner', claude: 'auth|setup-token', git: 'credential|credential-store' },
    },
  ],
  [
    'deploy',
    'It can change a production system.',
    {
      kubectl:
        'apply|create|replace|patch|delete|edit|scale|rollout|set|expose|run|drain|cordon|taint|label|annotate',
      helm: 'install|upgrade|uninstall|delete|rollback',
      terraform: 'apply|destroy|import|state|taint|untaint|force-unlock',
      tofu: 'apply|destroy|import|state|taint|untaint|force-unlock',
      ...{ pulumi: 'up|update|destroy|import', cdk: 'deploy|destroy', sam: 'deploy|delete|sync' },
      ...{ serverless: 'deploy|remove', sls: 'deploy|remove', eb: 'deploy|terminate' },
      ...{ fly: 'deploy|launch|destroy', flyctl: 'deploy|launch|destroy', railway: 'up|deploy' },
      ...{ netlify: 'deploy', firebase: 'deploy', wrangler: 'deploy|publish|delete|rollback' },
      ...{ cap: '* deploy', gcloud: 'app deploy|run deploy|functions deploy|deploy' },
      aws: 'cloudformation|deploy|ecs update-service|lambda update-function-code|s3 sync|s3 rm',
      az: 'deployment|webapp deploy|webapp deployment|functionapp deploy',
    },
  ],
  ['sql.destructive', 'It deletes a database.', { mysqladmin: 'drop' }],
];

const GOALS: Readonly<Record<string, RegExp>> = {
  mvn: /^(?:[\w.-]+:)*deploy(?::[\w-]+)?$/,
  mvnw: /^(?:[\w.-]+:)*deploy(?::[\w-]+)?$/,
  gradle: /^(?:[\w.-]*:)*(?:publish|upload)\w*$/,
  gradlew: /^(?:[\w.-]*:)*(?:publish|upload)\w*$/,
};

/** Options that take the next word, for the programs whose subcommand must be found. */
const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'],
  npm: ['-C', '--prefix', '-w', '--workspace', '--registry', '--userconfig'],
  pnpm: ['-C', '--dir', '-F', '--filter', '--registry'],
  yarn: ['--cwd', '--registry', '--include', '--exclude', '--from'],
  docker: ['-H', '--host', '-c', '--context', '--config', '-l', '--log-level'],
  podman: ['-H', '--url', '-c', '--connection'],
  kubectl: ['-n', '--namespace', '--context', '--cluster', '--kubeconfig', '-s', '--server'],
  helm: ['-n', '--namespace', '--kube-context', '--kubeconfig'],
  aws: ['--profile', '--region', '--output', '--endpoint-url'],
  gcloud: ['--project', '--account', '--configuration'],
  az: ['--subscription', '-g', '--resource-group'],
  cargo: ['--manifest-path', '-Z', '--config'],
};

/** Options that take the next word, for the programs that run another command. */
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  env: ['-u', '--unset', '-C', '--chdir', '-P'],
  command: [],
  builtin: [],
  exec: ['-a'],
  nohup: [],
  time: ['-f', '-o'],
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '-n'],
  setsid: [],
  caffeinate: ['-t', '-w'],
  stdbuf: ['-i', '-o', '-e'],
  timeout: ['-k', '--kill-after', '-s', '--signal'],
  gtimeout: ['-k', '--kill-after', '-s', '--signal'],
  xargs: ['-n', '-I', '-L', '-P', '-s', '-d', '-a', '-E', '-J', '-R', '-S'],
  npx: ['-p', '--package'],
  bunx: ['-p', '--package'],
  busybox: [],
  watch: ['-n', '--interval'],
};
/** The same, when they run a command after one of these words. */
const RUNNERS: Readonly<Record<string, readonly string[]>> = {
  pnpm: ['exec', 'dlx'],
  npm: ['exec', 'x'],
  yarn: ['exec', 'dlx', 'run'],
  bun: ['x'],
  uv: ['run'],
  poetry: ['run'],
  corepack: ['npm', 'pnpm', 'yarn'],
};
/** They run a command somewhere else, after arguments of their own. */
const REMOTE = new Set(['docker', 'podman', 'docker-compose', 'kubectl', 'nerdctl', 'flatpak']);
const SSH_VALUES = 'b c D E e F I i J L l m O o p Q R S W w'.split(' ').map((c) => `-${c}`);

const RESERVED = new Set([
  '{',
  '!',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  'coproc',
]);

/** Every program a rule lists. A command that can't be parsed may not name one. */
const LISTED: readonly string[] = [
  ...new Set([
    'git',
    ...DOWNLOADERS,
    ...Object.keys(ALWAYS),
    ...Object.keys(SQL_CLIENTS),
    ...SUBCOMMANDS.flatMap(([, , programs]) => Object.keys(programs)),
    ...Object.keys(GOALS),
    'chmod',
  ]),
];
const LISTED_NAME = new RegExp(
  `(?:^|[^\\w.-])(${LISTED.map((p) => p.replace(/\W/g, '\\$&')).join('|')})(?![\\w-])`,
  'i',
);

/** What makes the rest of a command unknowable. */
class Unparsed extends Error {}

/** Why a shell command is denied, or `undefined`. Pure. */
function checkCommand(script: string, context: ToolUseContext): ToolDenial | undefined {
  try {
    return checkScript(script, 0, context);
  } catch (err) {
    if (!(err instanceof ShellParseError) && !(err instanceof Unparsed)) throw err;
    const named = LISTED_NAME.exec(script)?.[1];
    return named === undefined
      ? undefined
      : denial(
          'unparsed',
          named.toLowerCase(),
          `This command can't be checked (${err.message}), and it names \`${named.toLowerCase()}\`. Write it out plainly, without variables, or run its parts one at a time.`,
        );
  }
}

function checkScript(
  script: string,
  depth: number,
  context: ToolUseContext,
): ToolDenial | undefined {
  if (depth > 20) throw new ShellParseError('too deeply nested');
  // All of it is checked first: a plain denial says more than "can't be checked".
  let unparsed: Unparsed | undefined;
  for (const command of parseShell(script)) {
    try {
      const found = checkWords(command.words, command, depth, context);
      if (found !== undefined) return found;
    } catch (err) {
      if (!(err instanceof Unparsed)) throw err;
      unparsed ??= err;
    }
  }
  if (unparsed !== undefined) throw unparsed;
  return undefined;
}

const textOf = (words: readonly ShellWord[]) => words.map((w) => w.text).join(' ');

/** Checks one simple command, going inside the wrappers it starts with. */
function checkWords(
  all: readonly ShellWord[],
  command: SimpleCommand,
  depth: number,
  context: ToolUseContext,
): ToolDenial | undefined {
  let words = all;
  for (;;) {
    const [first] = words;
    if (first === undefined) return undefined;
    if (first.text === 'function' && !first.dynamic) words = words.slice(2);
    else if (!first.dynamic && RESERVED.has(first.text)) words = words.slice(1);
    else if (/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(first.text)) words = words.slice(1);
    else break;
  }
  const [head, ...args] = words;
  if (head === undefined) return undefined;
  if (head.dynamic) throw new Unparsed('its program is only known when it runs');
  const program = (head.text.split('/').at(-1) ?? '').toLowerCase();

  const inner = insideWrapper(program, args, command, depth, context);
  if (inner !== undefined) return inner;
  if (INTERPRETERS.has(program)) {
    const source = programOf(command.pipedFrom);
    if (FETCHERS.has(source)) {
      return denial('network.download', source, 'It downloads code and runs it.');
    }
  }
  const always = ALWAYS[program];
  if (Object.hasOwn(ALWAYS, program) && always !== undefined) {
    return denial(always[0], program, always[1]);
  }
  if (program === 'git') return checkGit(args);
  if (program === 'chmod') return checkChmod(args, context);
  const sql = Object.hasOwn(SQL_CLIENTS, program) ? SQL_CLIENTS[program] : undefined;
  if (sql !== undefined) return checkSqlClient(program, sql, args, command);
  return checkSubcommands(program, args);
}

function programOf(command: SimpleCommand | undefined): string {
  return (command?.words[0]?.text.split('/').at(-1) ?? '').toLowerCase();
}

/** `words` from the first that is neither an option nor an option's value. */
function afterOptions(words: readonly ShellWord[], values: readonly string[]): ShellWord[] {
  let i = 0;
  for (; i < words.length; i++) {
    const text = words[i]?.text ?? '';
    if (text === '--') return words.slice(i + 1);
    if (!text.startsWith('-') || text === '-') break;
    if (values.includes(text)) i++;
  }
  return words.slice(i);
}

/** The denial of a command that `program` runs for its caller. */
function insideWrapper(
  program: string,
  args: readonly ShellWord[],
  command: SimpleCommand,
  depth: number,
  context: ToolUseContext,
): ToolDenial | undefined {
  const script = (words: readonly ShellWord[]) => {
    if (words.some((w) => w.dynamic)) {
      throw new Unparsed(`the script \`${program}\` runs is only known when it runs`);
    }
    return checkScript(textOf(words), depth + 1, context);
  };
  if (program === 'eval') return script(args);
  if (program === 'git') {
    const [verb, sub, ...rest] = afterOptions(args, VALUE_OPTIONS['git'] ?? []);
    if (verb?.text === 'submodule' && sub?.text === 'foreach') {
      return script(afterOptions(rest, []));
    }
    if (verb?.text === 'bisect' && sub?.text === 'run')
      return checkWords(rest, command, depth, context);
    return undefined;
  }
  if (program === 'python' || program === 'python3') {
    const module = args.findIndex((w) => w.text === '-m');
    return module === -1 ? undefined : checkWords(args.slice(module + 1), command, depth, context);
  }
  if (SHELLS.has(program)) return checkShellArguments(args, command, script);
  if (program === 'ssh') return script(afterOptions(args, SSH_VALUES).slice(1));
  if (program === 'find' || program === 'fd') {
    for (const [i, word] of args.entries()) {
      if (!/^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(word.text)) continue;
      const end = args.findIndex((w, n) => n > i && (w.text === ';' || w.text === '+'));
      const found = checkWords(
        args.slice(i + 1, end === -1 ? undefined : end),
        command,
        depth,
        context,
      );
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (REMOTE.has(program)) {
    const own = checkSubcommands(program, args);
    if (own !== undefined) return own;
    // After its own arguments comes the command: from the first program a rule knows.
    const known = (w: ShellWord) => {
      const name = (w.text.split('/').at(-1) ?? '').toLowerCase();
      // Its own `exec`, not a shell's.
      if (name === 'exec' || name === 'command' || name === 'builtin') return false;
      return SHELLS.has(name) || Object.hasOwn(WRAPPERS, name) || LISTED.includes(name);
    };
    const start = args.findIndex((w, i) => i > 0 && known(w));
    return start === -1 ? undefined : checkWords(args.slice(start), command, depth + 1, context);
  }
  const runs = Object.hasOwn(RUNNERS, program) ? RUNNERS[program] : undefined;
  if (runs !== undefined) {
    const [verb, ...rest] = afterOptions(args, VALUE_OPTIONS[program] ?? []);
    if (verb === undefined || !runs.includes(verb.text)) return undefined;
    const found = program === 'npm' ? callOption(rest, script) : undefined;
    if (found !== undefined) return found;
    const from = program === 'corepack' ? [verb, ...rest] : afterOptions(rest, []);
    return checkWords(from, command, depth, context);
  }
  if (!Object.hasOwn(WRAPPERS, program)) return undefined;
  const values = WRAPPERS[program] ?? [];
  if (program === 'env') {
    const split = args.findIndex((w) => w.text === '-S' || w.text.startsWith('--split-string'));
    if (split !== -1) {
      const joined = args[split]?.text.split('=').slice(1).join('=') ?? '';
      const rest = args.slice(split + 1);
      return script(joined === '' ? rest : [{ text: joined, dynamic: false }, ...rest]);
    }
  }
  if (program === 'npx' || program === 'bunx') {
    const found = callOption(args, script);
    if (found !== undefined) return found;
  }
  let rest = afterOptions(args, values);
  if (program === 'timeout' || program === 'gtimeout') rest = rest.slice(1);
  if (program === 'watch') return script(rest);
  // xargs adds words from its input, so the last of them is unknown.
  if (program === 'xargs') rest = [...rest, { text: '', dynamic: true }];
  if (rest.length === 1 && program === 'xargs') return undefined;
  return checkWords(rest, command, depth, context);
}

/** The script of `npx -c` or `npm exec --call`. */
function callOption(
  args: readonly ShellWord[],
  script: (words: readonly ShellWord[]) => ToolDenial | undefined,
): ToolDenial | undefined {
  for (const [i, word] of args.entries()) {
    if (word.text === '--' || !word.text.startsWith('-')) return undefined;
    if (word.text === '-c' || word.text === '--call') return script(args.slice(i + 1, i + 2));
    if (word.text.startsWith('--call=')) return script([{ ...word, text: word.text.slice(7) }]);
  }
  return undefined;
}

/** What a shell is given to run: `-c`, or its input when it has no script file. */
function checkShellArguments(
  args: readonly ShellWord[],
  command: SimpleCommand,
  script: (words: readonly ShellWord[]) => ToolDenial | undefined,
): ToolDenial | undefined {
  let runs = false;
  let i = 0;
  for (; i < args.length; i++) {
    const text = args[i]?.text ?? '';
    if (text === '--') {
      i++;
      break;
    }
    if (!/^[-+]/.test(text)) break;
    if (text.startsWith('--')) {
      if (text === '--rcfile' || text === '--init-file') i++;
      continue;
    }
    if (/^-[a-zA-Z]*c/.test(text)) runs = true;
    // Each `o` in a group, as in `-euo`, takes a word.
    i += text.replace(/[^oO]/g, '').length;
  }
  if (runs) return script(args.slice(i, i + 1));
  if (i < args.length) return undefined; // a script file: not checked
  for (const input of [...command.input, ...pipedText(command)]) {
    const found = script([input]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What a literal `echo`, `printf` or here-document pipes into a command. */
function pipedText(command: SimpleCommand): ShellWord[] {
  const from = command.pipedFrom;
  if (from === undefined) return [];
  const source = programOf(from);
  if (source === 'echo' || source === 'printf') {
    const said = from.words.slice(1).filter((w) => !/^-[neE]+$/.test(w.text));
    return [{ text: textOf(said), dynamic: said.some((w) => w.dynamic) }];
  }
  return source === 'cat' ? from.input : [];
}

/** Whether a word could still become any option or name when the command runs. */
const unknown = (w: ShellWord) => w.dynamic && (w.text === '' || w.text.startsWith('-'));

function checkGit(args: readonly ShellWord[]): ToolDenial | undefined {
  const deny = (rule: string, why: string) => denial(rule, 'git', why);
  const rest = afterOptions(args, VALUE_OPTIONS['git'] ?? []);
  const globals = args.slice(0, args.length - rest.length);
  if (
    globals.some((w) =>
      /^(-c|--config-env=?)?(alias\.|core\.(sshcommand|hookspath|pager|editor|fsmonitor))/i.test(
        w.text,
      ),
    )
  ) {
    return deny('git.config', 'It sets git configuration that can run commands.');
  }
  const [verb, ...own] = rest;
  if (verb === undefined) return undefined;
  if (verb.dynamic) throw new Unparsed('its git command is only known when it runs');
  const has = (pattern: RegExp) => own.some((w) => pattern.test(w.text));
  const refuseUnknown = () => {
    if (own.some(unknown)) {
      throw new Unparsed(`an option of \`git ${verb.text}\` is only known when it runs`);
    }
  };
  switch (verb.text) {
    case 'push':
    case 'send-pack':
    case 'update-ref':
    case 'symbolic-ref':
      return deny(
        'git.push',
        'It pushes, or writes a branch directly. The factory pushes its own branches.',
      );
    case 'fetch':
    case 'pull':
      // A refspec with a destination. The first plain word is the repository, which may be a URL.
      return own
        .filter((w) => !w.text.startsWith('-'))
        .slice(1)
        .some((w) => /^[^:]*:./.test(w.text) && !/:\/\/|^[\w.-]+@/.test(w.text))
        ? deny('git.push', 'It writes a local branch directly.')
        : undefined;
    case 'reset':
      if (has(/^--h(a|ar|ard)$/)) {
        return deny('git.reset_hard', 'It discards work. Commit a revert instead.');
      }
      refuseUnknown();
      return undefined;
    case 'clean':
      return deny('git.clean', 'It deletes files that git can’t bring back.');
    case 'rebase':
    case 'switch':
    case 'filter-branch':
    case 'filter-repo':
      return deny('git.history', 'It rewrites history or leaves the Task Branch.');
    case 'checkout':
      return has(/^(-[a-zA-Z]*[bB]|--orphan)/) || leavesForProtected(own)
        ? deny('git.history', 'It leaves the Task Branch.')
        : undefined;
    case 'worktree':
      return own[0]?.text === 'list'
        ? undefined
        : deny('git.history', 'It changes Worktrees, which are the factory’s.');
    case 'branch':
      if (has(/^(-[a-zA-Z]*[DMCf]|--force)/)) {
        return deny('git.history', 'It deletes or moves a branch.');
      }
      refuseUnknown();
      return undefined;
    case 'config':
      return deny('git.config', 'It changes git configuration.');
    default:
      return checkSubcommands('git', rest);
  }
}

const PROTECTED =
  /^(?:(?:origin|upstream)\/)?(?:main|master|develop|trunk|production|release(?:\/.*)?)$/;

/** Whether `git checkout` moves to a usual protected branch, and doesn't only restore files. */
function leavesForProtected(args: readonly ShellWord[]): boolean {
  const named = args.filter((w) => !w.text.startsWith('-'));
  return named.length === 1 && PROTECTED.test(named[0]?.text ?? '');
}

/**
 * Adding execute to named files in the Worktree is normal work. Any other mode
 * change is denied, and so is any file the shell or the system would choose.
 */
function checkChmod(args: readonly ShellWord[], context: ToolUseContext): ToolDenial | undefined {
  const [mode, ...rest] = args;
  // Only options that don't change which files are changed, or how.
  const files = rest.filter((w) => w.dynamic || !/^(?:--|-[vfc]+)$/.test(w.text));
  const named = (w: ShellWord) =>
    !w.dynamic &&
    // Quotes aren't kept, so a name with glob characters counts as a glob. `~name` is a home.
    !/^-|^~|[*?[\]{}]/.test(w.text) &&
    changeProblem(w.text, context) === undefined;
  if (
    mode?.dynamic === false &&
    /^[ugoa]*\+x$/.test(mode.text) &&
    files.length > 0 &&
    files.every(named)
  ) {
    return undefined;
  }
  return denial(
    'access.change',
    'chmod',
    'It changes file permissions. Only adding execute to files in the Worktree, each named in full, is allowed (`chmod +x scripts/run.sh`): no globs, variables or recursion.',
  );
}

function checkSubcommands(program: string, all: readonly ShellWord[]): ToolDenial | undefined {
  // These take any number of goals or tasks, in any order.
  const goal = Object.hasOwn(GOALS, program) ? GOALS[program] : undefined;
  if (goal !== undefined && all.some((w) => goal.test(w.text))) {
    return denial('package.publish', program, 'It publishes a package.');
  }
  // `cargo +nightly publish`
  const args = program === 'cargo' && all[0]?.text.startsWith('+') === true ? all.slice(1) : all;
  const rules = SUBCOMMANDS.flatMap(([rule, why, programs]) =>
    Object.hasOwn(programs, program)
      ? (programs[program] ?? '').split('|').map((s) => ({ rule, why, sequence: s.split(' ') }))
      : [],
  );
  if (rules.length === 0) return undefined;
  const values = VALUE_OPTIONS[program] ?? [];
  const named: ShellWord[] = [];
  for (let rest = afterOptions(args, values); rest[0] !== undefined;) {
    named.push(rest[0]);
    rest = afterOptions(rest.slice(1), values);
  }
  const found = rules.find(({ sequence }) =>
    sequence.every((s, i) => named[i] !== undefined && (s === '*' || named[i].text === s)),
  );
  if (found !== undefined) return denial(found.rule, program, found.why);
  if (named[0]?.dynamic === true) {
    throw new Unparsed(`its \`${program}\` command is only known when it runs`);
  }
  return undefined;
}

function checkSqlClient(
  program: string,
  client: { options: readonly string[]; plain: boolean },
  args: readonly ShellWord[],
  command: SimpleCommand,
): ToolDenial | undefined {
  const sql: ShellWord[] = [...command.input, ...pipedText(command)];
  let plain = 0;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === undefined) break;
    const given = optionValue(word.text, client.options);
    const value = args[i + 1];
    if (given === '' && value !== undefined) {
      sql.push(value);
      i++;
    } else if (given !== undefined) {
      sql.push({ ...word, text: given });
    } else if (client.plain && !word.text.startsWith('-') && plain++ > 0) {
      sql.push(word);
    }
  }
  if (sql.some((w) => w.text.length > MAX_SQL)) throw new Unparsed('its SQL is too long to check');
  if (sql.some((w) => destructiveSql(w.text))) {
    return denial('sql.destructive', program, 'Its SQL drops, truncates or deletes everything.');
  }
  if (sql.some((w) => w.dynamic)) throw new Unparsed('its SQL is only known when it runs');
  return undefined;
}

/**
 * What `word` gives one of these options: `''` when its value is the next
 * word. Short options can be grouped, as in `-tAc`. `undefined`: it's none of them.
 */
function optionValue(word: string, options: readonly string[]): string | undefined {
  for (const option of options) {
    if (word === option) return '';
    if (word.startsWith(`${option}=`)) return word.slice(option.length + 1);
    if (option.length !== 2 || !/^-[^-]/.test(word)) continue;
    const at = word.indexOf(option.charAt(1), 1);
    if (at !== -1 && /^[a-zA-Z]*$/.test(word.slice(1, at))) return word.slice(at + 1);
  }
  return undefined;
}

/** Checking takes longer than this is worth: the hook would time out. */
const MAX_SQL = 50_000;

/** Whether SQL drops or truncates something, or deletes with no real condition. */
function destructiveSql(sql: string): boolean {
  // A MySQL comment that starts with /*! is run.
  const plain = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*(?!!)[^]*?\*\//g,
    ' ',
  );
  return plain.split(';').some((statement) => {
    if (/\bDROP\b|\bTRUNCATE\b(?!\s*\()/i.test(statement)) return true;
    const deleted = /\bDELETE\b(?!\s+(?:CASCADE|RESTRICT|SET|NO)\b)[^]*?\bFROM\b([^]*)/i.exec(
      statement,
    );
    if (deleted === null) return false;
    const where = /\bWHERE\b([^]*)/i.exec(deleted[1] ?? '')?.[1];
    return where === undefined || /^\s*(?:true|1|1\s*=\s*1)\s*$/i.test(where);
  });
}
