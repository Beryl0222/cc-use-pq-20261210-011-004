import { fail } from './value.js';

const MAX_DEPTH = 34;
const MAX_MEMBERS = 262_144;
const WHITE = /[ \t\r\n]/y;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

class StrictJson {
  private at = 0;
  private total = 0;

  constructor(private readonly input: string) {}

  read(): unknown {
    const result = this.value(0);
    this.whitespace();
    if (this.at !== this.input.length) this.reject('trailing bytes after JSON value');
    return result;
  }

  private reject(message: string): never {
    return fail('json', message + ' at character ' + this.at);
  }

  private whitespace(): void {
    WHITE.lastIndex = this.at;
    while (WHITE.test(this.input)) this.at++;
  }

  private value(depth: number): unknown {
    if (depth > MAX_DEPTH) this.reject('JSON is nested too deeply');
    if (++this.total > MAX_MEMBERS) this.reject('JSON has too many values');
    this.whitespace();
    const ch = this.input[this.at];
    if (ch === '"') return this.string();
    if (ch === '{') return this.record(depth + 1);
    if (ch === '[') return this.array(depth + 1);
    if (ch === 't') return this.word('true', true);
    if (ch === 'f') return this.word('false', false);
    if (ch === 'n') return this.word('null', null);
    NUMBER.lastIndex = this.at;
    const match = NUMBER.exec(this.input);
    if (match) {
      this.at = NUMBER.lastIndex;
      const n = Number(match[0]);
      if (!Number.isFinite(n)) this.reject('JSON number is not finite');
      return n;
    }
    return this.reject('expected a JSON value');
  }

  private string(): string {
    const from = this.at++;
    while (this.at < this.input.length) {
      const ch = this.input[this.at++];
      if (ch === '\\') {
        this.at++;
        continue;
      }
      if (ch !== '"') continue;
      try {
        return JSON.parse(this.input.slice(from, this.at)) as string;
      } catch {
        return this.reject('invalid JSON string');
      }
    }
    return this.reject('unclosed JSON string');
  }

  private record(depth: number): Record<string, unknown> {
    this.at++;
    const row: Record<string, unknown> = Object.create(null);
    this.whitespace();
    if (this.input[this.at] === '}') {
      this.at++;
      return row;
    }
    for (;;) {
      this.whitespace();
      if (this.input[this.at] !== '"') this.reject('expected an object key');
      const key = this.string();
      if (Object.hasOwn(row, key)) this.reject('duplicate object key ' + key);
      this.whitespace();
      if (this.input[this.at++] !== ':') this.reject('expected a colon');
      row[key] = this.value(depth);
      this.whitespace();
      const terminator = this.input[this.at++];
      if (terminator === '}') return row;
      if (terminator !== ',') this.reject('expected an object comma or closing brace');
    }
  }

  private array(depth: number): unknown[] {
    this.at++;
    const values: unknown[] = [];
    this.whitespace();
    if (this.input[this.at] === ']') {
      this.at++;
      return values;
    }
    for (;;) {
      values.push(this.value(depth));
      this.whitespace();
      const terminator = this.input[this.at++];
      if (terminator === ']') return values;
      if (terminator !== ',') this.reject('expected an array comma or closing bracket');
    }
  }

  private word<T>(word: string, value: T): T {
    if (!this.input.startsWith(word, this.at)) return this.reject('invalid JSON keyword');
    this.at += word.length;
    return value;
  }
}

export function parseJson(input: string): unknown {
  return new StrictJson(input).read();
}
