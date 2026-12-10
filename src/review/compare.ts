import { canonical, fail } from '../common/value.js';
import type { AssessedClaim } from '../evidence/assessment.js';
import type { Decision, DraftView } from '../reply/draft.js';
import { assessReadiness, type Readiness } from './handoff.js';
import type { JournalReport } from './journal.js';

interface ClaimVersion {
  ordinal: number;
  digest: string;
  evidence: string[];
  issues: string[];
  verdict: Decision['verdict'] | null;
}

interface ComparisonEntry {
  topic: string;
  statement: string;
  relation: 'new' | 'removed' | 'same-text' | 'ambiguous';
  before: ClaimVersion[];
  after: ClaimVersion[];
  evidenceChanged: boolean | null;
  reviewChanged: boolean | null;
  ordinalChanged: boolean | null;
}

export interface DraftComparison {
  caseKey: string;
  before: {revision:number; readiness:Readiness};
  after: {revision:number; readiness:Readiness};
  claims: ComparisonEntry[];
}

interface TopicEntry {
  topic: string;
  statement: string;
  before: ClaimVersion[];
  after: ClaimVersion[];
}

function referenceKey(claim: AssessedClaim): string[] {
  return claim.references.map(({marker,evidence,issue}) => canonical({
    source:marker.source, edition:marker.edition, from:marker.from, until:marker.until,
    digest:evidence?.digest ?? null, issue,
  })).sort();
}

function issueKey(claim: AssessedClaim): string[] {
  return claim.issues.map(issue => issue.code).sort();
}

function indexDraft(index: Map<string,TopicEntry>, draft: DraftView, side: 'before'|'after'): void {
  const reviews = new Map(draft.activeReviews.map(review => [review.ordinal,review.verdict]));
  for (const claim of draft.claims) {
    const {topic,text,ordinal,digest} = claim.claim;
    const match = canonical([topic,text]);
    let group = index.get(match);
    if (!group) {
      group = {topic,statement:text,before:[],after:[]};
      index.set(match,group);
    }
    group[side].push({
      ordinal,digest,evidence:referenceKey(claim),issues:issueKey(claim),
      verdict:reviews.get(ordinal) ?? null,
    });
  }
}

function classify(group: TopicEntry): ComparisonEntry {
  const {before,after} = group;
  const empty = {evidenceChanged:null,reviewChanged:null,ordinalChanged:null};
  if (!before.length) return {...group,relation:'new',...empty};
  if (!after.length) return {...group,relation:'removed',...empty};
  if (before.length !== 1 || after.length !== 1) return {...group,relation:'ambiguous',...empty};
  const first = before[0]!;
  const next = after[0]!;
  return {...group,relation:'same-text',
    evidenceChanged:canonical([first.evidence,first.issues]) !== canonical([next.evidence,next.issues]),
    reviewChanged:first.verdict !== next.verdict,
    ordinalChanged:first.ordinal !== next.ordinal,
  };
}

export function compareDrafts(report: JournalReport, earlier: number, later: number): DraftComparison {
  if (earlier >= later) fail('compare-order','compare requires two increasing revisions');
  const before = report.drafts.find(draft => draft.revision === earlier);
  const after = report.drafts.find(draft => draft.revision === later);
  if (!report.case || before?.state !== 'sealed' || after?.state !== 'sealed') {
    fail('compare-state','both revisions must be sealed drafts of this case');
  }
  const index = new Map<string,TopicEntry>();
  indexDraft(index,before,'before');
  indexDraft(index,after,'after');
  return {
    caseKey:report.case.caseKey,
    before:{revision:earlier,readiness:assessReadiness(report.case,before,report.corrections)},
    after:{revision:later,readiness:assessReadiness(report.case,after,report.corrections)},
    claims:[...index.values()].map(classify),
  };
}
