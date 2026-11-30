/**
 * Splits a shell script into its simple commands, for the dangerous-operation
 * rules (ADR-0103). It finds commands in lists, pipelines, groups, functions
 * and substitutions, and knows which words the shell would still expand. It is
 * not a shell: what it can't follow is a {@link ShellParseError}. No I/O, and
 * no imports, since a hook loads it for every tool call.
 */

export interface ShellWord {
  /** Its text without quotes; what the shell expands is left out. */
  text: string;
  /** The shell expands part of it (`$x`, `$(…)`, a brace list), so its value is unknown. */
  dynamic: boolean;
}

export interface SimpleCommand {
  words: ShellWord[];
  /** Here-documents and here-strings it reads. */
  input: ShellWord[];
  /** The command whose output it reads through a pipe. */
  pipedFrom: SimpleCommand | undefined;
}

export class ShellParseError extends Error {}

const MAX_DEPTH = 40;

/** Every simple command of `script`, those inside substitutions included. */
export function parseShell(script: string, depth = 0): SimpleCommand[] {
  if (depth > MAX_DEPTH) throw new ShellParseError('too deeply nested');
  return new Parser(script, depth).parse();
}

/** `<<EOF`, with its tabs, quotes or backslash. */
const HERE_DOCUMENT = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s;&|<>()'"]+))/;

interface HereDocument {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  command: SimpleCommand;
}

class Parser {
  private at = 0;
  private readonly commands: SimpleCommand[] = [];
  private current: SimpleCommand = { words: [], input: [], pipedFrom: undefined };
  private word: ShellWord | undefined;
  /** What the next word is, when a redirection takes it. */
  private target: 'file' | 'here_string' | undefined;
  private documents: HereDocument[] = [];

  constructor(
    private readonly text: string,
    private readonly depth: number,
  ) {}

  parse(): SimpleCommand[] {
    while (this.at < this.text.length) this.step();
    this.endWord();
    this.endCommand(false);
    if (this.documents.length > 0) throw new ShellParseError('unfinished here-document');
    return this.commands;
  }

  private step(): void {
    const { text } = this;
    const c = text.charAt(this.at);
    const next = text.charAt(this.at + 1);
    if (c === '\\') {
      // A backslash and a newline join two lines.
      if (next !== '\n') this.add(next);
      this.at += 2;
    } else if (c === "'") {
      this.add(text.slice(this.at + 1, this.closing("'")));
      this.at = this.closing("'") + 1;
    } else if (c === '"') {
      this.at++;
      this.doubleQuoted();
    } else if (c === '$' || c === '`') {
      this.expansion();
    } else if ((c === '<' || c === '>') && next === '(') {
      this.add('', true);
      this.substitution(this.at + 2);
    } else if (c === '<' || c === '>') {
      this.redirection();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      this.endWord();
      this.at++;
    } else if (c === '\n') {
      this.endWord();
      this.endCommand(false);
      this.at++;
      this.readDocuments();
    } else if (c === '#' && this.word === undefined) {
      const end = text.indexOf('\n', this.at);
      this.at = end === -1 ? text.length : end;
    } else if (c === '&' && next === '>') {
      this.endWord();
      this.at++;
    } else if (c === '|') {
      this.endWord();
      this.endCommand(next !== '|');
      this.at += next === '|' || next === '&' ? 2 : 1;
    } else if (c === ';' || c === '&' || c === '(' || c === ')') {
      this.endWord();
      this.endCommand(false);
      this.at++;
    } else {
      // A brace list, such as {git,push}, becomes several words.
      const list = c === '{' && /^\{[^\s{}]*(?:,|\.\.)[^\s{}]*\}/.exec(text.slice(this.at));
      if (list) {
        this.add(list[0], true);
        this.at += list[0].length;
      } else {
        this.add(c);
        this.at++;
      }
    }
  }

  private add(text: string, dynamic = false): void {
    this.word ??= { text: '', dynamic: false };
    this.word.text += text;
    this.word.dynamic ||= dynamic;
  }

  private endWord(): void {
    const { word, target } = this;
    if (word === undefined) return;
    this.word = undefined;
    this.target = undefined;
    if (target === undefined) this.current.words.push(word);
    else if (target === 'here_string') this.current.input.push(word);
  }

  private endCommand(piped: boolean): void {
    const { current } = this;
    this.target = undefined;
    const empty = current.words.length === 0 && current.input.length === 0;
    if (!empty) this.commands.push(current);
    this.current = { words: [], input: [], pipedFrom: piped && !empty ? current : undefined };
  }

  private closing(quote: string): number {
    const end = this.text.indexOf(quote, this.at + 1);
    if (end === -1) throw new ShellParseError(`unclosed ${quote}`);
    return end;
  }

  /** From after the opening quote to after the closing one. */
  private doubleQuoted(): void {
    this.add('');
    for (;;) {
      const c = this.text.charAt(this.at);
      if (c === '') throw new ShellParseError('unclosed "');
      if (c === '"') {
        this.at++;
        return;
      }
      if (c === '\\') {
        const next = this.text.charAt(this.at + 1);
        if (next !== '\n') this.add('$`"\\'.includes(next) ? next : `\\${next}`);
        this.at += 2;
      } else if (c === '$' || c === '`') {
        this.expansion(true);
      } else {
        this.add(c);
        this.at++;
      }
    }
  }

  private expansion(quoted = false): void {
    const { text } = this;
    const rest = text.slice(this.at, this.at + 3);
    if (rest.startsWith('`')) {
      const end = this.closing('`');
      this.nested(text.slice(this.at + 1, end).replace(/\\([$`\\])/g, '$1'));
      this.add('', true);
      this.at = end + 1;
    } else if (rest === '$((') {
      // Arithmetic runs no command, except in a substitution inside it.
      const end = this.matching(this.at + 2);
      this.nestedIn(text.slice(this.at + 3, end - 1));
      this.add('', true);
      this.at = end + 1;
    } else if (rest.startsWith('$(')) {
      this.add('', true);
      this.substitution(this.at + 2);
    } else if (rest.startsWith('${')) {
      const end = this.closingBrace(this.at + 2);
      this.nestedIn(text.slice(this.at + 2, end));
      this.add('', true);
      this.at = end + 1;
    } else if (!quoted && rest.startsWith("$'")) {
      const end = /^\$'(?:[^'\\]|\\[^])*'/.exec(text.slice(this.at));
      if (end === null) throw new ShellParseError("unclosed $'");
      // Its escapes aren't decoded, so its value counts as unknown.
      this.add('', true);
      this.at += end[0].length;
    } else if (!quoted && rest.startsWith('$"')) {
      this.at += 2;
      this.doubleQuoted();
    } else {
      const name = /^\$(?:\w+|[@*#?$!-])/.exec(text.slice(this.at, this.at + 200));
      this.add(name === null ? '$' : '', name !== null);
      this.at += name === null ? 1 : name[0].length;
    }
  }

  /** A command substitution whose text starts at `start`, after its parenthesis. */
  private substitution(start: number): void {
    const end = this.matching(start - 1);
    const script = this.text.slice(start, end);
    // A pattern's `)` in `case` would look like the end of the substitution.
    if (/(?:^|[\s;&|(])case\s/.test(script)) {
      throw new ShellParseError('a `case` inside a substitution');
    }
    this.nested(script);
    this.at = end + 1;
  }

  private nested(script: string): void {
    this.commands.push(...parseShell(script, this.depth + 1));
  }

  /** The substitutions inside text that isn't a script itself, as in double quotes. */
  private nestedIn(text: string): void {
    if (!/[$`]/.test(text)) return;
    if (this.depth >= MAX_DEPTH) throw new ShellParseError('too deeply nested');
    const inner = new Parser(`${text.replace(/["\\]/g, ' ')}"`, this.depth + 1);
    inner.doubleQuoted();
    this.commands.push(...inner.commands);
  }

  /** The parenthesis that closes the one at `open`, quotes and comments skipped. */
  private matching(open: number, depth = 0): number {
    if (depth > MAX_DEPTH) throw new ShellParseError('too deeply nested');
    let level = 0;
    const bodies: { delimiter: string; stripTabs: boolean }[] = [];
    for (let i = open; i < this.text.length; i++) {
      const c = this.text.charAt(i);
      const before = this.text.charAt(i - 1);
      if (c === '\\') i++;
      else if (c === "'" || c === '"' || c === '`') i = this.afterQuote(i, c, depth);
      else if (c === '#' && /[\s;&|(]/.test(before)) {
        // A comment, which may hold a quote.
        const end = this.text.indexOf('\n', i);
        if (end === -1) break;
        i = end - 1;
      } else if (c === '<' && before !== '<' && this.text.charAt(i + 1) === '<') {
        const found = HERE_DOCUMENT.exec(this.text.slice(i, i + 200));
        if (found !== null && this.text.charAt(i + 2) !== '<') {
          const [all, tabs, single, double, , bare] = found;
          bodies.push({
            delimiter: single ?? double ?? bare ?? '',
            stripTabs: tabs === '-',
          });
          i += all.length - 1;
        }
      } else if (c === '\n' && bodies.length > 0) {
        // A here-document's body isn't part of the command around it.
        for (const { delimiter, stripTabs } of bodies.splice(0)) {
          for (let line: string | undefined; line !== delimiter;) {
            if (i === -1 || i + 1 >= this.text.length) {
              throw new ShellParseError('unfinished here-document');
            }
            const end = this.text.indexOf('\n', i + 1);
            line = this.text.slice(i + 1, end === -1 ? undefined : end);
            if (stripTabs) line = line.replace(/^\t+/, '');
            i = end;
          }
        }
        if (i === -1) break;
        // This newline can start the next one's body.
        i--;
      } else if (c === '(') level++;
      else if (c === ')' && --level === 0) return i;
    }
    throw new ShellParseError('unclosed (');
  }

  private afterQuote(start: number, quote: string, depth: number): number {
    for (let i = start + 1; i < this.text.length; i++) {
      const c = this.text.charAt(i);
      if (c === '\\' && quote !== "'") i++;
      else if (c === quote) return i;
      else if (quote === '"' && c === '$' && this.text.charAt(i + 1) === '(') {
        i = this.matching(i + 1, depth + 1);
      }
    }
    throw new ShellParseError(`unclosed ${quote}`);
  }

  private closingBrace(start: number): number {
    let level = 1;
    for (let i = start; i < this.text.length; i++) {
      const c = this.text.charAt(i);
      if (c === '\\') i++;
      else if (c === '{') level++;
      else if (c === '}' && --level === 0) return i;
    }
    throw new ShellParseError('unclosed {');
  }

  private redirection(): void {
    // A number right before it is the file descriptor, not a word.
    if (this.word !== undefined && /^\d+$/.test(this.word.text)) this.word = undefined;
    this.endWord();
    const rest = this.text.slice(this.at);
    if (rest.startsWith('<<<')) {
      this.at += 3;
      this.target = 'here_string';
      return;
    }
    const document = HERE_DOCUMENT.exec(rest);
    if (document !== null) {
      const [all, tabs, single, double, escaped, bare] = document;
      this.documents.push({
        delimiter: single ?? double ?? bare ?? '',
        stripTabs: tabs === '-',
        quoted: single !== undefined || double !== undefined || escaped === '\\',
        command: this.current,
      });
      this.at += all.length;
      return;
    }
    if (rest.startsWith('<<')) throw new ShellParseError('unclear here-document');
    this.at += /^(?:<>|>>|>\||[<>]&|[<>])/.exec(rest)?.[0].length ?? 1;
    this.target = 'file';
  }

  /** The here-documents whose bodies start here, after the newline. */
  private readDocuments(): void {
    for (const { delimiter, stripTabs, quoted, command } of this.documents.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (this.at >= this.text.length) throw new ShellParseError('unfinished here-document');
        const end = this.text.indexOf('\n', this.at);
        const line = this.text.slice(this.at, end === -1 ? undefined : end);
        this.at = end === -1 ? this.text.length : end + 1;
        const body = stripTabs ? line.replace(/^\t+/, '') : line;
        if (body === delimiter) break;
        lines.push(body);
      }
      const text = lines.join('\n');
      if (!quoted) this.nestedIn(text);
      command.input.push({ text, dynamic: !quoted && /[$`]/.test(text) });
    }
  }
}
