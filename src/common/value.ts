import { createHash, timingSafeEqual } from 'node:crypto';

export class FormatError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly at?: number,
  ) {
    super(message);
    this.name = 'FormatError';
  }
}

export function fail(code: string, message: string, at?: number): never {
  throw new FormatError(code, message, at);
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('shape', label + ' must be an object');
  }
  return value as Record<string, unknown>;
}

export function exact(row: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) fail('shape', label + ' is missing ' + key);
  }
  for (const key of Object.keys(row)) {
    if (!keys.includes(key)) fail('shape', label + ' has unexpected field ' + key);
  }
}

export function integer(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('range', label + ' is outside its allowed integer range');
  }
  return value;
}

export function text(value: unknown, maxBytes: number, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > maxBytes) {
    fail('text', label + ' is missing or exceeds its byte limit');
  }
  if (Buffer.from(value).toString('utf8') !== value || value.includes('\0')) {
    fail('text', label + ' contains an invalid Unicode scalar or NUL');
  }
  return value;
}

export function key(value: unknown, label: string): string {
  const candidate = text(value, 64, label);
  if (!/^[a-z][a-z0-9_-]*$/.test(candidate)) fail('key', label + ' must be a lowercase identifier');
  return candidate;
}

export function list<T>(value: unknown, max: number, label: string, parse: (v: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) fail('shape', label + ' must be a bounded array');
  return value.map(parse);
}

export function unique<T>(items: T[], label: string): T[] {
  if (new Set(items).size !== items.length) fail('duplicate', label + ' has duplicate entries');
  return items;
}

export function date(value: unknown, label: string): string {
  const candidate = text(value, 10, label);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) fail('date', label + ' must be an ISO calendar date');
  const time = Date.parse(candidate);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== candidate) {
    fail('date', label + ' is invalid');
  }
  return candidate;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail('choice', label + ' has an unsupported value');
  }
  return value as T;
}

export function utf8(buffer: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(buffer);
  } catch {
    return fail('utf8', label + ' contains invalid or incomplete UTF-8');
  }
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashField(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail('digest', label + ' is not a SHA-256 digest');
  return value;
}

export function equalHash(actual: string, expected: string): boolean {
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const fields = object(value, 'canonical value');
  return '{' + Object.keys(fields).sort().map(name => JSON.stringify(name) + ':' + canonical(fields[name])).join(',') + '}';
}

export function ordered(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
