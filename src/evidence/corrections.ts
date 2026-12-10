import { fail } from '../common/value.js';
import type { Citation } from '../reply/markup.js';
import {
  assertSourceTimeline,
  type CaseScope,
  type EvidenceCatalog,
  type Resolution,
  type SourceRecord,
  resolveSourceRecord,
} from './catalog.js';

/** A partial amendment carried by a flat correction event. */
export interface CorrectionPatch {
  title?: string;
  effective?: string;
  expires?: string | null;
  body?: string;
}

/** The normalized in-record source correction accepted by the journal. */
export interface SourceCorrectionEvent {
  type: 'source-correction';
  seq: number;
  correction: string;
  clerk: string;
  reason: string;
  target: {source: string; edition: number};
  /** Full corrected record (canonical envelope or flat full record). */
  record?: SourceRecord;
  /** Partial amendment applied onto the previously effective record. */
  patch?: CorrectionPatch;
}

/** One ordered correction as retained in the report, with before/after records. */
export interface CorrectionView {
  seq: number;
  frameStart: number;
  correction: string;
  clerk: string;
  reason: string;
  source: string;
  edition: number;
  /** The record that was effective immediately before this correction. */
  previous: SourceRecord;
  /** The record effective after this correction. */
  record: SourceRecord;
}

export interface SourceResolver {
  resolve(ref: Citation, scope: CaseScope): Resolution;
}

function mergePatch(previous: SourceRecord, patch: CorrectionPatch): SourceRecord {
  return {
    ...previous,
    title: patch.title ?? previous.title,
    effective: patch.effective ?? previous.effective,
    expires: Object.hasOwn(patch, 'expires') ? patch.expires ?? null : previous.expires,
    body: patch.body ?? previous.body,
  };
}

/**
 * Material state of one capture prefix: the immutable base pack plus the
 * source corrections received in journal order. A correction only affects
 * seals performed after its event; earlier drafts keep their frozen checks.
 */
export class MaterialTimeline implements SourceResolver {
  private readonly overrides = new Map<string, Map<number, SourceRecord>>();
  private readonly ledger: CorrectionView[] = [];

  constructor(private readonly base: EvidenceCatalog) {}

  /** The record currently effective for an edition (corrected or base). */
  effectiveRecord(id: string, edition: number): SourceRecord | undefined {
    return this.overrides.get(id)?.get(edition) ?? this.base.recordOf(id, edition);
  }

  entries(): readonly CorrectionView[] {
    return this.ledger;
  }

  ledgerView(): CorrectionView[] {
    return this.ledger.map(entry => ({...entry}));
  }

  apply(event: SourceCorrectionEvent, frameStart: number): CorrectionView {
    const {source, edition} = event.target;
    const baseRecord = this.base.recordOf(source, edition);
    if (!baseRecord) {
      fail('correction-target', 'correction targets an edition absent from the source pack: ' + source + '@' + edition, frameStart);
    }
    const previous = this.effectiveRecord(source, edition)!;
    const next = event.record ? event.record : mergePatch(previous, event.patch ?? {});
    if (next.id !== source || next.edition !== edition) {
      fail('correction-identity', 'correction target does not match its record identity', frameStart);
    }
    // The README contract: editions of one id keep kind and applicable scope.
    if (next.kind !== baseRecord.kind || next.caseKey !== baseRecord.caseKey) {
      fail('source-identity', 'a correction cannot change the source kind or case scope', frameStart);
    }
    if (next.expires && next.expires <= next.effective) {
      fail('source-validity', 'corrected source validity interval is empty', frameStart);
    }
    let versions = this.overrides.get(source);
    if (!versions) {
      versions = new Map<number, SourceRecord>();
      this.overrides.set(source, versions);
    }
    versions.set(edition, next);
    // Re-check the whole edition timeline with the amended window.
    const timeline = this.base.recordsOf(source).map(record =>
      record.edition === edition ? next : (this.effectiveRecord(source, record.edition) ?? record));
    assertSourceTimeline(timeline, frameStart);
    const entry: CorrectionView = {
      seq: event.seq, frameStart, correction: event.correction, clerk: event.clerk, reason: event.reason,
      source, edition, previous: structuredClone(previous), record: structuredClone(next),
    };
    this.ledger.push(entry);
    return entry;
  }

  resolve(ref: Citation, scope: CaseScope): Resolution {
    const record = this.effectiveRecord(ref.source, ref.edition);
    if (!record) {
      if (this.base.hasSource(ref.source)) return {found:false, issue:'unknown-edition'};
      return {found:false, issue:'unknown-source'};
    }
    return resolveSourceRecord(record, ref, scope);
  }
}
