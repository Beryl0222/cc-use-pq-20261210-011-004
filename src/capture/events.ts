import { date, exact, fail, integer, key, list, object, oneOf, text } from '../common/value.js';
import { sourceRecordOf, type SourceRecord } from '../evidence/catalog.js';
import type { CorrectionPatch, SourceCorrectionEvent } from '../evidence/corrections.js';

export const DRAFT_LIMIT = 64;
export const EVENT_LIMIT = 16_384;
export const PART_LIMIT = 2048;
export const FRAGMENT_LIMIT = 8_192;
export const CORRECTION_BODY_LIMIT = 12_000;
export const CORRECTION_ID_LIMIT = 64;

export const TOPIC_KINDS = ['policy', 'fact', 'question'] as const;
export type TopicKind = typeof TOPIC_KINDS[number];

export interface Topic {
  name: string;
  basis: TopicKind;
}

export type Verdict = 'accept' | 'return';

type Data =
  | {type: 'open'; caseKey: string; asOf: string; topics: Topic[]}
  | {type: 'begin'; revision: number; author: string}
  | {type: 'append'; revision: number; part: number; body: string}
  | {type: 'seal'; revision: number}
  | {type: 'review'; revision: number; clause: number; claimDigest: string; reviewer: string; verdict: Verdict; note: string}
  | {type: 'abandon'; revision: number; reason: string}
  | {type: 'close'; reason: string}
  | Omit<SourceCorrectionEvent, 'seq'>;

export type JournalEvent = Data & {seq: number};
type EventType = Data['type'];
const EVENT_FIELDS: Record<EventType, string[]> = {
  open: ['caseKey', 'asOf', 'topics'],
  begin: ['revision', 'author'],
  append: ['revision', 'part', 'body'],
  seal: ['revision'],
  review: ['revision', 'clause', 'claimDigest', 'reviewer', 'verdict', 'note'],
  abandon: ['revision', 'reason'],
  close: ['reason'],
  'source-correction': ['correction', 'clerk', 'reason', 'target', 'record'],
};
const TYPES = Object.keys(EVENT_FIELDS) as EventType[];

/**
 * The canonical event type is `source-correction`. A few common spellings are
 * accepted on the wire and normalized to it so daily collection variants keep
 * working; the normalized event is what the ledger fingerprints and replays.
 */
const TYPE_ALIASES: Record<string, EventType> = {
  'source-correction': 'source-correction',
  source_correction: 'source-correction',
  'source-correct': 'source-correction',
  'correct-source': 'source-correction',
  'source-update': 'source-correction',
  correction: 'source-correction',
};

const CORRECTION_ID_KEYS = ['correction', 'correctionId', 'correctionNo', 'orderId', 'order', 'number', 'code', 'ref'] as const;
const CLERK_KEYS = ['clerk', 'materialClerk', 'sender', 'operator', 'issuedBy', 'by'] as const;
const REASON_KEYS = ['reason', 'note', 'comment', 'description'] as const;
const RECORD_KEYS = ['record', 'sourceRecord'] as const;
const SOURCE_ID_KEYS = ['id', 'source'] as const;
const BODY_KEYS = ['body', 'text', 'content', 'newBody', 'paragraph'] as const;
const EFFECTIVE_KEYS = ['effective', 'effectiveDate', 'startDate'] as const;
const EXPIRES_KEYS = ['expires', 'expiresAt', 'endDate'] as const;
const TITLE_KEYS = ['title', 'name'] as const;

function topic(value: unknown): Topic {
  const row = object(value, 'topic');
  exact(row, ['name','basis'], 'topic');
  return {name: key(row.name, 'topic name'), basis: oneOf(row.basis, TOPIC_KINDS, 'topic basis')};
}

function firstField(row: Record<string, unknown>, keys: readonly string[]): {key: string; value: unknown} | undefined {
  for (const candidate of keys) {
    if (Object.hasOwn(row, candidate)) return {key: candidate, value: row[candidate]};
  }
  return undefined;
}

function correctionId(value: unknown, seq: number): string {
  if (value === undefined) return 'correction-' + seq;
  const candidate = text(value, CORRECTION_ID_LIMIT, 'correction number');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(candidate)) {
    fail('key', 'correction number must be a bounded identifier');
  }
  return candidate;
}

function correctionEventOf(row: Record<string, unknown>, seq: number): JournalEvent {
  const known = new Set<string>([
    'seq','type',
    ...CORRECTION_ID_KEYS, ...CLERK_KEYS, ...REASON_KEYS, ...RECORD_KEYS,
    'target', 'patch',
    ...SOURCE_ID_KEYS, 'edition', 'kind', 'caseKey',
    ...TITLE_KEYS, ...EFFECTIVE_KEYS, ...EXPIRES_KEYS, ...BODY_KEYS,
  ]);
  for (const field of Object.keys(row)) {
    if (!known.has(field)) fail('shape', 'source-correction has unexpected field ' + field);
  }

  const idField = firstField(row, CORRECTION_ID_KEYS);
  const clerkField = firstField(row, CLERK_KEYS);
  const reasonField = firstField(row, REASON_KEYS);
  if (!clerkField) fail('shape', 'source-correction is missing clerk');
  if (!reasonField) fail('shape', 'source-correction is missing reason');
  const correction = correctionId(idField?.value, seq);
  const clerk = key(clerkField.value, 'correction clerk');
  const reason = text(reasonField.value, 512, 'correction reason');

  // Internal normalized form produced by a previous encode/decode round trip.
  if (Object.hasOwn(row, 'target')) {
    const targetRow = object(row.target, 'correction target');
    exact(targetRow, ['source','edition'], 'correction target');
    const target = {source: key(targetRow.source, 'correction source id'), edition: integer(targetRow.edition, 1, 99_999_999, 'correction edition')};
    if (Object.hasOwn(row, 'record')) {
      const record = sourceRecordOf(row.record, 'correction record', CORRECTION_BODY_LIMIT);
      if (record.id !== target.source || record.edition !== target.edition) {
        fail('correction-identity', 'correction target does not match its record identity');
      }
      return {type:'source-correction', seq, correction, clerk, reason, target, record};
    }
    if (Object.hasOwn(row, 'patch')) {
      const patch = correctionPatchOf(row.patch);
      return {type:'source-correction', seq, correction, clerk, reason, target, patch};
    }
    fail('shape', 'source-correction target requires a record or patch');
  }

  const nested = firstField(row, RECORD_KEYS);
  if (nested) {
    const record = sourceRecordOf(nested.value, 'correction record', CORRECTION_BODY_LIMIT);
    return {type:'source-correction', seq, correction, clerk, reason,
      target: {source: record.id, edition: record.edition}, record};
  }

  // Flat form: either the complete amended record or a targeted patch.
  const sourceField = firstField(row, SOURCE_ID_KEYS);
  if (!sourceField) fail('shape', 'source-correction is missing source id');
  const target = {
    source: key(sourceField.value, 'correction source id'),
    edition: integer(row.edition, 1, 99_999_999, 'correction edition'),
  };
  const fullRecordKeys = ['kind','caseKey','title','effective','expires','body'] as const;
  if (fullRecordKeys.every(field => Object.hasOwn(row, field))) {
    const title = firstField(row, TITLE_KEYS)!.value;
    const effective = firstField(row, EFFECTIVE_KEYS)!.value;
    const expiresField = firstField(row, EXPIRES_KEYS)!;
    const body = firstField(row, BODY_KEYS)!.value;
    const record: SourceRecord = sourceRecordOf({
      id: target.source, edition: target.edition, kind: row.kind, caseKey: row.caseKey,
      title, effective, expires: expiresField.value, body,
    }, 'correction record', CORRECTION_BODY_LIMIT);
    return {type:'source-correction', seq, correction, clerk, reason, target, record};
  }
  const patch: CorrectionPatch = {};
  const title = firstField(row, TITLE_KEYS);
  const effective = firstField(row, EFFECTIVE_KEYS);
  const expires = firstField(row, EXPIRES_KEYS);
  const body = firstField(row, BODY_KEYS);
  if (title) patch.title = text(title.value, 192, 'corrected source title');
  if (effective) patch.effective = date(effective.value, 'corrected effective date');
  if (expires) patch.expires = expires.value === null ? null : date(expires.value, 'corrected expiration date');
  if (body) patch.body = text(body.value, CORRECTION_BODY_LIMIT, 'corrected source text');
  if (!Object.keys(patch).length) {
    fail('shape', 'source-correction must carry a full record or at least one amended field');
  }
  return {type:'source-correction', seq, correction, clerk, reason, target, patch};
}

function correctionPatchOf(value: unknown): CorrectionPatch {
  const row = object(value, 'correction patch');
  const known = new Set(['title','effective','expires','body']);
  for (const field of Object.keys(row)) {
    if (!known.has(field)) fail('shape', 'correction patch has unexpected field ' + field);
  }
  const patch: CorrectionPatch = {};
  if (Object.hasOwn(row, 'title')) patch.title = text(row.title, 192, 'corrected source title');
  if (Object.hasOwn(row, 'effective')) patch.effective = date(row.effective, 'corrected effective date');
  if (Object.hasOwn(row, 'expires')) patch.expires = row.expires === null ? null : date(row.expires, 'corrected expiration date');
  if (Object.hasOwn(row, 'body')) patch.body = text(row.body, CORRECTION_BODY_LIMIT, 'corrected source text');
  if (!Object.keys(patch).length) fail('shape', 'correction patch is empty');
  return patch;
}

export function eventOf(value: unknown): JournalEvent {
  const row = object(value, 'journal event');
  const rawType = row.type;
  if (typeof rawType !== 'string') fail('choice', 'event type has an unsupported value');
  const alias = TYPE_ALIASES[rawType];
  const known = TYPES.includes(rawType as EventType) ? rawType as EventType : undefined;
  const type: EventType = alias ?? known ?? oneOf(rawType, TYPES, 'event type');
  const seq = integer(row.seq, 1, EVENT_LIMIT, 'event sequence');
  if (type === 'source-correction') return correctionEventOf(row, seq);
  exact(row, ['seq','type',...EVENT_FIELDS[type]], type);
  if (type === 'open') {
    const topics = list(row.topics, 32, 'topics', topic);
    integer(topics.length, 1, 32, 'topic count');
    uniqueTopics(topics);
    return {type, seq, caseKey: key(row.caseKey,'case key'), asOf: date(row.asOf,'case date'), topics};
  }
  if (type === 'close') return {type, seq, reason: text(row.reason, 512, 'close reason')};
  const revision = integer(row.revision, 1, DRAFT_LIMIT, 'draft revision');
  if (type === 'begin') return {type, seq, revision, author: key(row.author,'draft author')};
  if (type === 'seal') return {type, seq, revision};
  if (type === 'abandon') return {type, seq, revision, reason: text(row.reason, 512,'abandon reason')};
  if (type === 'append') {
    return {type, seq, revision,
      part: integer(row.part, 1, PART_LIMIT, 'fragment ordinal'),
      body: text(row.body, FRAGMENT_LIMIT, 'answer fragment')};
  }
  return {type, seq, revision,
    clause: integer(row.clause, 1, 256, 'clause ordinal'),
    claimDigest: hashDigest(row.claimDigest),
    reviewer: key(row.reviewer,'reviewer'),
    verdict: oneOf(row.verdict, ['accept','return'] as const, 'review verdict'),
    note: text(row.note, 2048,'review note')};
}

function uniqueTopics(topics: Topic[]): void {
  const names = new Set(topics.map(entry => entry.name));
  if (names.size !== topics.length) fail('duplicate', 'topic names have duplicate entries');
}

function hashDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    fail('digest', 'reviewed claim digest is not a SHA-256 digest');
  }
  return value;
}
