import { canonical, date, exact, fail, integer, key, list, object, oneOf, ordered, sha256, text } from '../common/value.js';
import type { Citation } from '../reply/markup.js';

export const PACK_BYTE_LIMIT = 2 * 1024 * 1024;
const QUOTE_LIMIT = 2048;
const SOURCE_LENGTH_LIMIT = 64 * 1024;

export type EvidenceKind = 'policy' | 'fact';
export type SourceIssue = 'unknown-source' | 'unknown-edition' | 'outside-validity' | 'wrong-case' | 'outside-text' | 'split-scalar';

export interface SourceRecord {
  id: string;
  edition: number;
  kind: EvidenceKind;
  caseKey: string | null;
  title: string;
  effective: string;
  expires: string | null;
  body: string;
}

interface CatalogEntry {
  record: SourceRecord;
  bytes: Buffer;
  digest: string;
}

export interface CaseScope {
  caseKey: string;
  asOf: string;
}

export interface SelectedEvidence {
  id: string;
  edition: number;
  kind: EvidenceKind;
  caseKey: string | null;
  title: string;
  effective: string;
  expires: string | null;
  digest: string;
  from: number;
  until: number;
  quote: string;
}

export type Resolution = {found: true; evidence: SelectedEvidence} | {found: false; issue: SourceIssue};

export function sourceRecordOf(value: unknown, label: string, bodyLimit: number = SOURCE_LENGTH_LIMIT): SourceRecord {
  const row = object(value, label);
  exact(row, ['id','edition','kind','caseKey','title','effective','expires','body'], label);
  const kind = oneOf(row.kind, ['policy','fact'] as const, 'source kind');
  let caseKey: string | null = null;
  if (kind === 'fact') caseKey = key(row.caseKey,'source case key');
  else if (row.caseKey !== null) fail('source-scope', 'policy records must be global');
  const effective = date(row.effective,'source start date');
  const expires = row.expires === null ? null : date(row.expires,'source expiration date');
  if (expires && expires <= effective) fail('source-validity', 'source validity interval is empty');
  return {
    id: key(row.id,'source ID'),
    edition: integer(row.edition, 1, 99_999_999, 'edition'),
    kind, caseKey,
    title: text(row.title, 192, 'source title'),
    effective, expires,
    body: text(row.body, bodyLimit,'source text'),
  };
}

function continuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

/** Evaluate one citation against one concrete source record (base or corrected). */
export function resolveSourceRecord(record: SourceRecord, ref: Citation, scope: CaseScope): Resolution {
  if (scope.asOf < record.effective || (record.expires && scope.asOf >= record.expires)) {
    return {found:false,issue:'outside-validity'};
  }
  if (record.caseKey && record.caseKey !== scope.caseKey) return {found:false,issue:'wrong-case'};
  const bytes = Buffer.from(record.body);
  if (ref.from < 0 || ref.until <= ref.from || ref.until > bytes.length || ref.until - ref.from > QUOTE_LIMIT) {
    return {found:false,issue:'outside-text'};
  }
  if (continuationByte(bytes[ref.from]) || continuationByte(bytes[ref.until])) {
    return {found:false,issue:'split-scalar'};
  }
  const {body: _body, ...metadata} = record;
  return {found:true,evidence:{...metadata,digest:sha256(canonical(record)),from:ref.from,until:ref.until,quote:bytes.toString('utf8',ref.from,ref.until)}};
}

/** Validate the identity and non-overlapping windows of all editions of one source. */
export function assertSourceTimeline(records: readonly SourceRecord[], at?: number): void {
  const entries = [...records]
    .sort((a,b) => ordered(a.effective,b.effective) || a.edition - b.edition);
  const first = entries[0]!;
  let previous = first;
  for (const entry of entries.slice(1)) {
    if (entry.kind !== first.kind || entry.caseKey !== first.caseKey) {
      fail('source-identity', 'edition changed kind or case', at);
    }
    if (previous.expires === null || previous.expires > entry.effective) {
      fail('source-overlap', 'validity intervals overlap for ' + entry.id, at);
    }
    previous = entry;
  }
}

export class EvidenceCatalog {
  private readonly byId = new Map<string, Map<number, CatalogEntry>>();
  readonly digest: string;

  constructor(value: unknown) {
    const input = object(value,'source pack');
    exact(input,['format','sources'],'source pack');
    if (input.format !== 'review-sources/1') fail('source-version','unsupported source pack format');
    const sources = list(input.sources, 1024, 'sources', entry => sourceRecordOf(entry,'source record'))
      .sort((a,b) => ordered(a.id,b.id) || a.edition - b.edition);
    let bytes = 0;
    for (const record of sources) {
      const entry: CatalogEntry = {record, bytes: Buffer.from(record.body), digest: sha256(canonical(record))};
      bytes += entry.bytes.length;
      if (bytes > PACK_BYTE_LIMIT) fail('source-size', 'combined source text exceeds the catalog byte limit');
      let versions = this.byId.get(record.id);
      if (!versions) {
        versions = new Map<number,CatalogEntry>();
        this.byId.set(record.id, versions);
      }
      if (versions.has(record.edition)) fail('source-duplicate', 'duplicate edition of ' + record.id);
      versions.set(record.edition, entry);
    }
    for (const versions of this.byId.values()) {
      assertSourceTimeline([...versions.values()].map(entry => entry.record));
    }
    this.digest = sha256(canonical({format: input.format,sources}));
  }

  /** The immutable base-pack record for an edition, if the pack contains it. */
  recordOf(id: string, edition: number): SourceRecord | undefined {
    return this.byId.get(id)?.get(edition)?.record;
  }

  hasSource(id: string): boolean {
    return this.byId.has(id);
  }

  /** All base-pack records of one source, ordered by edition. */
  recordsOf(id: string): SourceRecord[] {
    const versions = this.byId.get(id);
    return versions ? [...versions.values()].map(entry => entry.record).sort((a,b) => a.edition - b.edition) : [];
  }

  resolve(ref: Citation, scope: CaseScope): Resolution {
    const versions = this.byId.get(ref.source);
    if (!versions) return {found:false,issue:'unknown-source'};
    const entry = versions.get(ref.edition);
    if (!entry) return {found:false,issue:'unknown-edition'};
    return resolveSourceRecord(entry.record, ref, scope);
  }
}
