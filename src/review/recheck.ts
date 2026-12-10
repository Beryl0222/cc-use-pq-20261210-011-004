import { fail } from '../common/value.js';
import type { AssessedClaim, CheckedCitation, IssueCode } from '../evidence/assessment.js';
import { resolveSourceRecord, type CaseScope, type SourceRecord } from '../evidence/catalog.js';
import type { CorrectionView } from '../evidence/corrections.js';
import type { DraftView } from '../reply/draft.js';
import type { Citation } from '../reply/markup.js';
import type { JournalReport } from './journal.js';

/** Why a registered decision may need another look. */
export type RecheckReason =
  | 'fragment-changed'      // the exact cited UTF-8 span now reads differently
  | 'fragment-unavailable'   // the span is out of bounds / splits a scalar / edition gone
  | 'validity-changed'      // effective/expiration window of the cited edition changed
  | 'case-scope-changed';   // kind or applicable case of the edition changed

export type RecheckStatus =
  | 'unaffected'            // no post-seal correction touches this check
  | 'recheck-needed'        // a correction after the active decision changed the check
  | 'rechecked'             // a later decision already postdates the affecting correction
  | 'awaiting-review';       // the claim has no active decision yet

export interface CheckSnapshot {
  found: boolean;
  issue: IssueCode | null;
  quote: string | null;
  recordDigest: string | null;
  effective: string | null;
  expires: string | null;
  kind: string | null;
  caseKey: string | null;
}

export interface CorrectionImpact {
  seq: number;
  correction: string;
  clerk: string;
  reason: string;
  changedFields: string[];
  reasons: RecheckReason[];
  previousQuote: string | null;
  currentQuote: string | null;
}

export interface CitationRecheck {
  marker: Citation;
  /** The segment and applicability actually checked when the draft was sealed. */
  original: CheckSnapshot;
  /** The same marker re-resolved against the material state at report end. */
  current: CheckSnapshot;
  /** Every post-seal correction targeting this edition and its concrete effect. */
  impacts: CorrectionImpact[];
  reasons: RecheckReason[];
  required: boolean;
  affectedBy: number[];
}

export interface ClaimRecheck {
  revision: number;
  ordinal: number;
  topic: string;
  sealSeq: number | null;
  status: RecheckStatus;
  required: boolean;
  pending: boolean;
  reasons: RecheckReason[];
  citations: CitationRecheck[];
  activeReviewer: string | null;
  latestDecisionSeq: number | null;
  lastAffectingSeq: number | null;
  /** Every reviewer who decided this clause, active decision first. */
  reviewers: string[];
  /** Material clerks behind the corrections that actually affect the claim. */
  clerks: string[];
  correctionIds: string[];
  followUp: {
    reReviewer: string | null;
    materialClerks: string[];
    correctionIds: string[];
  };
}

export interface DraftRecheck {
  revision: number;
  sealSeq: number | null;
  claims: ClaimRecheck[];
}

export interface RecheckWorkItem {
  revision: number;
  ordinal: number;
  topic: string;
  reasons: RecheckReason[];
  lastAffectingSeq: number | null;
  reReviewer: string | null;
  materialClerks: string[];
  correctionIds: string[];
}

function snapshotFromResolution(record: SourceRecord | null, marker: Citation, scope: CaseScope): CheckSnapshot {
  if (!record) {
    const outcome = resolveSourceRecord({
      id: marker.source, edition: marker.edition, kind: 'policy', caseKey: null,
      title: '', effective: '0000-01-01', expires: null, body: '',
    }, marker, scope);
    return {found:false, issue: outcome.found ? null : outcome.issue, quote:null,
      recordDigest:null, effective:null, expires:null, kind:null, caseKey:null};
  }
  const outcome = resolveSourceRecord(record, marker, scope);
  if (outcome.found) {
    return {
      found:true, issue:null, quote:outcome.evidence.quote, recordDigest:outcome.evidence.digest,
      effective: outcome.evidence.effective, expires: outcome.evidence.expires,
      kind: outcome.evidence.kind, caseKey: outcome.evidence.caseKey,
    };
  }
  return {found:false, issue:outcome.issue, quote:null, recordDigest:null,
    effective:record.effective, expires:record.expires, kind:record.kind, caseKey:record.caseKey};
}

function snapshotFromChecked(checked: CheckedCitation): CheckSnapshot {
  const evidence = checked.evidence;
  if (evidence) {
    return {
      found:true, issue:null, quote:evidence.quote, recordDigest:evidence.digest,
      effective:evidence.effective, expires:evidence.expires,
      kind:evidence.kind, caseKey:evidence.caseKey,
    };
  }
  return {found:false, issue:checked.issue, quote:null, recordDigest:null,
    effective:null, expires:null, kind:null, caseKey:null};
}

function quoteOf(record: SourceRecord, marker: Citation, scope: CaseScope): string | null {
  const outcome = resolveSourceRecord(record, marker, scope);
  return outcome.found ? outcome.evidence.quote : null;
}

/** Compare one correction transition against the exact cited marker. */
function impactOf(entry: CorrectionView, marker: Citation, scope: CaseScope): CorrectionImpact {
  const reasons = new Set<RecheckReason>();
  const changedFields: string[] = [];
  const {previous, record} = entry;
  if (record.body !== previous.body) changedFields.push('body');
  if (record.title !== previous.title) changedFields.push('title');
  if (record.effective !== previous.effective) {
    changedFields.push('effective');
    reasons.add('validity-changed');
  }
  if (record.expires !== previous.expires) {
    changedFields.push('expires');
    reasons.add('validity-changed');
  }
  if (record.kind !== previous.kind || record.caseKey !== previous.caseKey) {
    changedFields.push('scope');
    reasons.add('case-scope-changed');
  }
  const before = resolveSourceRecord(previous, marker, scope);
  const after = resolveSourceRecord(record, marker, scope);
  if (before.found && after.found) {
    if (before.evidence.quote !== after.evidence.quote) reasons.add('fragment-changed');
  } else if (before.found !== after.found ||
      (!before.found && !after.found && before.issue !== after.issue)) {
    if (!after.found && (after.issue === 'outside-text' || after.issue === 'split-scalar')) {
      reasons.add('fragment-unavailable');
    } else if (!after.found && after.issue === 'outside-validity') {
      reasons.add('validity-changed');
    } else if (!after.found && after.issue === 'wrong-case') {
      reasons.add('case-scope-changed');
    } else {
      reasons.add('fragment-changed');
    }
  }
  return {
    seq: entry.seq, correction: entry.correction, clerk: entry.clerk, reason: entry.reason,
    changedFields, reasons: [...reasons],
    previousQuote: quoteOf(previous, marker, scope),
    currentQuote: quoteOf(record, marker, scope),
  };
}

export function recheckCitation(
  draft: DraftView,
  checked: CheckedCitation,
  corrections: readonly CorrectionView[],
  scope: CaseScope,
): CitationRecheck {
  const marker = checked.marker;
  const original = snapshotFromChecked(checked);
  const targeting = corrections.filter(entry => entry.source === marker.source && entry.edition === marker.edition);
  const postSeal = draft.sealSeq === null ? targeting : targeting.filter(entry => entry.seq > draft.sealSeq!);
  const impacts = postSeal.map(entry => impactOf(entry, marker, scope));
  const reasons = [...new Set(impacts.flatMap(impact => impact.reasons))];
  const affectedBy = impacts.filter(impact => impact.reasons.length > 0).map(impact => impact.seq);
  const latest = targeting.at(-1);
  const current = latest
    ? snapshotFromResolution(latest.record, marker, scope)
    : original;
  return {marker, original, current, impacts, reasons, required: reasons.length > 0, affectedBy};
}

export function recheckClaim(
  draft: DraftView,
  claim: AssessedClaim,
  corrections: readonly CorrectionView[],
  scope: CaseScope,
): ClaimRecheck {
  const ordinal = claim.claim.ordinal;
  const citations = claim.references.map(checked => recheckCitation(draft, checked, corrections, scope));
  const reasons = [...new Set(citations.flatMap(citation => citation.reasons))];
  const required = reasons.length > 0;
  const affectingEntries = corrections.filter(entry =>
    citations.some(citation => citation.affectedBy.includes(entry.seq)));
  const lastAffectingSeq = affectingEntries.reduce<number | null>(
    (max, entry) => (max === null ? entry.seq : Math.max(max, entry.seq)), null);
  const active = draft.activeReviews.find(decision => decision.ordinal === ordinal) ?? null;
  const historyForClause = draft.reviewHistory.filter(decision => decision.ordinal === ordinal);
  const latestDecisionSeq = active?.seq ?? historyForClause.at(-1)?.seq ?? null;

  let status: RecheckStatus;
  if (!required) status = 'unaffected';
  else if (!active) status = 'awaiting-review';
  else if (lastAffectingSeq !== null && active.seq < lastAffectingSeq) status = 'recheck-needed';
  else status = 'rechecked';

  const reviewers: string[] = [];
  if (active && !reviewers.includes(active.reviewer)) reviewers.push(active.reviewer);
  for (const decision of historyForClause) {
    if (!reviewers.includes(decision.reviewer)) reviewers.push(decision.reviewer);
  }
  const clerks = [...new Set(affectingEntries.map(entry => entry.clerk))];
  const correctionIds = [...new Set(affectingEntries.map(entry => entry.correction))];
  return {
    revision: draft.revision, ordinal, topic: claim.claim.topic, sealSeq: draft.sealSeq,
    status, required, pending: status === 'recheck-needed', reasons, citations,
    activeReviewer: active?.reviewer ?? null, latestDecisionSeq, lastAffectingSeq,
    reviewers, clerks, correctionIds,
    followUp: {reReviewer: active?.reviewer ?? null, materialClerks: clerks, correctionIds},
  };
}

export function recheckDraft(
  scope: CaseScope,
  draft: DraftView,
  corrections: readonly CorrectionView[],
): DraftRecheck {
  return {
    revision: draft.revision, sealSeq: draft.sealSeq,
    claims: draft.claims.map(claim => recheckClaim(draft, claim, corrections, scope)),
  };
}

export function recheckReport(report: JournalReport, revision?: number): {
  caseKey: string | null;
  asOf: string | null;
  status: JournalReport['status'];
  lastSequence: number;
  corrections: CorrectionView[];
  drafts: DraftRecheck[];
  worklist: RecheckWorkItem[];
} {
  if (!report.case) fail('case-not-open', 'cannot recheck a capture without an open case');
  const selected = revision === undefined
    ? report.drafts
    : report.drafts.filter(draft => draft.revision === revision);
  if (revision !== undefined && selected.length === 0) {
    fail('draft-missing', 'no draft revision ' + revision + ' in this capture');
  }
  const drafts = selected.map(draft => recheckDraft(report.case!, draft, report.corrections));
  const worklist: RecheckWorkItem[] = drafts.flatMap(analysis =>
    analysis.claims.filter(claim => claim.status === 'recheck-needed').map(claim => ({
      revision: analysis.revision, ordinal: claim.ordinal, topic: claim.topic,
      reasons: claim.reasons, lastAffectingSeq: claim.lastAffectingSeq,
      reReviewer: claim.followUp.reReviewer, materialClerks: claim.followUp.materialClerks,
      correctionIds: claim.followUp.correctionIds,
    })));
  return {
    caseKey: report.case.caseKey, asOf: report.case.asOf, status: report.status,
    lastSequence: report.lastSequence, corrections: report.corrections, drafts, worklist,
  };
}

/** Convenience for callers that only need the issue-blocking clause numbers. */
export function recheckRequiredClauses(analysis: DraftRecheck): number[] {
  return analysis.claims.filter(claim => claim.status === 'recheck-needed').map(claim => claim.ordinal);
}
