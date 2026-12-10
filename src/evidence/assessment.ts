import type { Topic } from '../capture/events.js';
import type { Citation, Clause } from '../reply/markup.js';
import { type CaseScope, type SelectedEvidence, type SourceIssue } from './catalog.js';
import type { SourceResolver } from './corrections.js';

export type IssueCode = SourceIssue | 'undeclared-topic' | 'duplicate-reference' | 'undeclared-question-evidence' | 'missing-basis';

export interface ClaimIssue {
  code: IssueCode;
  markerStart: number | null;
}

export interface CheckedCitation {
  marker: Citation;
  evidence: SelectedEvidence | null;
  issue: IssueCode | null;
}

export interface AssessedClaim {
  claim: Clause;
  basis: Topic['basis'] | null;
  references: CheckedCitation[];
  issues: ClaimIssue[];
}

function report(code: IssueCode, marker?: Citation): ClaimIssue {
  return {code,markerStart:marker?.markerStart ?? null};
}

function refKey(marker: Citation): string {
  return [marker.source,marker.edition,marker.from,marker.until].join(':');
}

export class ClaimAssessor {
  private readonly topicByName = new Map<string, Topic>();

  constructor(
    private readonly resolver: SourceResolver,
    private readonly scope: CaseScope,
    topics: readonly Topic[],
  ) {
    for (const topic of topics) this.topicByName.set(topic.name,topic);
  }

  assess(claim: Clause): AssessedClaim {
    const basis = this.topicByName.get(claim.topic)?.basis ?? null;
    const references: CheckedCitation[] = [];
    const issues: ClaimIssue[] = [];
    if (!basis) issues.push(report('undeclared-topic'));
    const seen = new Set<string>();
    for (const marker of claim.citations) {
      const markerKey = refKey(marker);
      let evidence: SelectedEvidence | null = null;
      let issue: IssueCode | null = null;
      if (seen.has(markerKey)) {
        issue = 'duplicate-reference';
      } else {
        const outcome = this.resolver.resolve(marker,this.scope);
        if (outcome.found) evidence = outcome.evidence;
        else issue = outcome.issue;
        seen.add(markerKey);
      }
      if (issue) issues.push(report(issue,marker));
      references.push({marker,evidence,issue});
    }
    if (basis === 'question' && references.length) {
      issues.push(report('undeclared-question-evidence'));
    } else if (basis && basis !== 'question' &&
               !references.some(ref => ref.evidence?.kind === basis)) {
      issues.push(report('missing-basis'));
    }
    return {claim,basis,references,issues};
  }
}
