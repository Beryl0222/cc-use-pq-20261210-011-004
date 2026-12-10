import { canonical, date, exact, fail, integer, key, list, object, oneOf, ordered, sha256, text } from '../common/value.js';
import type { Citation } from '../reply/markup.js';

export const PACK_BYTE_LIMIT = 2 * 1024 * 1024;
const QUOTE_LIMIT = 2048;
const SOURCE_LENGTH_LIMIT = 64 * 1024;

export type EvidenceKind = 'policy' | 'fact';
export type SourceIssue = 'unknown-source' | 'unknown-edition' | 'outside-validity' | 'wrong-case' | 'outside-text' | 'split-scalar';

interface Source {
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
  record: Source;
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

function sourceOf(value: unknown): Source {
  const row = object(value, 'source record');
  exact(row, ['id','edition','kind','caseKey','title','effective','expires','body'], 'source record');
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
    body: text(row.body, SOURCE_LENGTH_LIMIT,'source text'),
  };
}

function continuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

export class EvidenceCatalog {
  private readonly byId = new Map<string, Map<number, CatalogEntry>>();
  readonly digest: string;

  constructor(value: unknown) {
    const input = object(value,'source pack');
    exact(input,['format','sources'],'source pack');
    if (input.format !== 'review-sources/1') fail('source-version','unsupported source pack format');
    const sources = list(input.sources, 1024, 'sources',sourceOf)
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
    for (const versions of this.byId.values()) this.checkTimeline(versions);
    this.digest = sha256(canonical({format: input.format,sources}));
  }

  resolve(ref: Citation, scope: CaseScope): Resolution {
    const versions = this.byId.get(ref.source);
    if (!versions) return {found:false,issue:'unknown-source'};
    const entry = versions.get(ref.edition);
    if (!entry) return {found:false,issue:'unknown-edition'};
    const {record,bytes,digest} = entry;
    if (scope.asOf < record.effective || (record.expires && scope.asOf >= record.expires)) {
      return {found:false,issue:'outside-validity'};
    }
    if (record.caseKey && record.caseKey !== scope.caseKey) return {found:false,issue:'wrong-case'};
    if (ref.from < 0 || ref.until <= ref.from || ref.until > bytes.length || ref.until - ref.from > QUOTE_LIMIT) {
      return {found:false,issue:'outside-text'};
    }
    if (continuationByte(bytes[ref.from]) || continuationByte(bytes[ref.until])) {
      return {found:false,issue:'split-scalar'};
    }
    const {body: _body, ...metadata} = record;
    return {found:true,evidence:{...metadata,digest,from:ref.from,until:ref.until,quote:bytes.toString('utf8',ref.from,ref.until)}};
  }

  private checkTimeline(versions: Map<number, CatalogEntry>): void {
    const entries = [...versions.values()].map(entry => entry.record)
      .sort((a,b) => ordered(a.effective,b.effective));
    const first = entries[0]!;
    let previous = first;
    for (const entry of entries.slice(1)) {
      if (entry.kind !== first.kind || entry.caseKey !== first.caseKey) fail('source-identity', 'edition changed kind or case');
      if (previous.expires === null || previous.expires > entry.effective) {
        fail('source-overlap', 'validity intervals overlap for ' + entry.id);
      }
      previous = entry;
    }
  }
}
