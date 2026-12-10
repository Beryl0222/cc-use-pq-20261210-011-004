import { fail } from '../common/value.js';
import type { ClaimIssue, IssueCode } from '../evidence/assessment.js';
import type { SelectedEvidence } from '../evidence/catalog.js';
import type { Decision, InputSpan } from '../reply/draft.js';
import { recheckClaim, type ClaimRecheck } from './recheck.js';
import type { JournalReport } from './journal.js';

export interface AnswerRange {
  start: number;
  end: number;
}

export interface WireOrigin {
  part: number;
  frame: AnswerRange;
  answer: AnswerRange;
  fragment: AnswerRange;
}

export interface CitationOrigin {
  marker: AnswerRange;
  wire: WireOrigin[];
  evidence: SelectedEvidence | null;
  issue: IssueCode | null;
}

export interface ClaimOrigin {
  caseKey: string;
  revision: number;
  ordinal: number;
  topic: string;
  statement: string;
  digest: string;
  answer: AnswerRange;
  wire: WireOrigin[];
  citations: CitationOrigin[];
  issues: ClaimIssue[];
  currentReview: Decision | null;
  previousReviews: Decision[];
  /** Original citation segment plus correction impact and re-review routing. */
  recheck: ClaimRecheck;
}

export class AnswerOrigins {
  constructor(private readonly fragments: readonly InputSpan[]) {
    let cursor = 0;
    let lastFrameEnd = 0;
    for (const [index, fragment] of fragments.entries()) {
      if (fragment.part !== index + 1 || fragment.answerStart !== cursor || fragment.answerEnd <= cursor ||
          fragment.frameStart < lastFrameEnd || fragment.frameStart >= fragment.frameEnd) {
        fail('origin-order','fragment coverage is inconsistent');
      }
      cursor = fragment.answerEnd;
      lastFrameEnd = fragment.frameEnd;
    }
  }

  trace(range: AnswerRange): WireOrigin[] {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.end <= range.start) {
      fail('origin-range','answer range must be nonempty and use integer byte offsets');
    }
    let low = 0;
    let high = this.fragments.length;
    while (low < high) {
      const mid = low + ((high - low) >>> 1);
      if (this.fragments[mid]!.answerEnd > range.start) high = mid;
      else low = mid + 1;
    }
    const origins: WireOrigin[] = [];
    let cursor = range.start;
    for (let index = low; index < this.fragments.length && cursor < range.end; index++) {
      const fragment = this.fragments[index]!;
      if (fragment.answerStart > cursor) break;
      const until = Math.min(range.end,fragment.answerEnd);
      origins.push({
        part:fragment.part,
        frame:{start:fragment.frameStart,end:fragment.frameEnd},
        answer:{start:cursor,end:until},
        fragment:{start:cursor - fragment.answerStart,end:until - fragment.answerStart},
      });
      cursor = until;
    }
    if (cursor !== range.end) fail('origin-range','answer range extends beyond captured fragments');
    return origins;
  }
}

export function locateClaim(report: JournalReport, revision: number, ordinal: number): ClaimOrigin {
  const draft = report.drafts.find(candidate => candidate.revision === revision);
  if (!report.case || !draft) fail('origin-draft','no such draft in this capture');
  const selected = draft.claims[ordinal - 1];
  if (!selected || selected.claim.ordinal !== ordinal) fail('origin-claim','no sealed claim at that ordinal');
  const origins = new AnswerOrigins(draft.fragments);
  const claim = selected.claim;
  const answer = {start:claim.start,end:claim.end};
  const currentReview = draft.activeReviews.find(decision => decision.ordinal === ordinal) ?? null;
  const recheck = recheckClaim(draft,selected,report.corrections,report.case);
  return {
    caseKey:report.case.caseKey,revision,ordinal,topic:claim.topic,statement:claim.text,
    digest:claim.digest,answer,wire:origins.trace(answer),
    citations:selected.references.map(checked => {
      const marker = {start:checked.marker.markerStart,end:checked.marker.markerEnd};
      return {marker,wire:origins.trace(marker),evidence:checked.evidence,issue:checked.issue};
    }),
    issues:selected.issues,currentReview,
    previousReviews:draft.reviewHistory.filter(decision => decision.ordinal === ordinal && decision.seq !== currentReview?.seq),
    recheck,
  };
}
