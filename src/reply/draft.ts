import type { JournalEvent, Verdict } from '../capture/events.js';
import { fail } from '../common/value.js';
import { ClaimAssessor, type AssessedClaim } from '../evidence/assessment.js';
import { type ParserProgress, ReplyParser } from './markup.js';

export interface InputSpan {
  part: number;
  frameStart: number;
  frameEnd: number;
  answerStart: number;
  answerEnd: number;
}

export interface Decision {
  seq: number;
  ordinal: number;
  claimDigest: string;
  reviewer: string;
  verdict: Verdict;
  note: string;
  frameStart: number;
}

export interface DraftView {
  revision: number;
  author: string;
  state: 'writing' | 'sealed' | 'abandoned';
  reason: string | null;
  sealSeq: number | null;
  sealFrameStart: number | null;
  parser: ParserProgress;
  claims: AssessedClaim[];
  reviewHistory: Decision[];
  activeReviews: Decision[];
  fragments: InputSpan[];
}

type Append = Extract<JournalEvent,{type:'append'}>;
type Review = Extract<JournalEvent,{type:'review'}>;

export class Draft {
  private readonly parser = new ReplyParser();
  private readonly spans: InputSpan[] = [];
  private readonly history: Decision[] = [];
  private readonly active = new Map<number,Decision>();
  private assessed: AssessedClaim[] = [];
  private state: DraftView['state'] = 'writing';
  private reason: string | null = null;
  private sealSeq: number | null = null;
  private sealFrameStart: number | null = null;

  constructor(readonly revision: number, readonly author: string) {}

  isWriting(): boolean {
    return this.state === 'writing';
  }

  append(event: Append, frameStart: number, frameEnd: number): void {
    if (!this.isWriting()) fail('draft-state','only a writing draft accepts fragments',frameStart);
    if (event.part !== this.spans.length + 1) fail('fragment-order','draft fragments must be consecutive',frameStart);
    const answerStart = this.parser.progress().bytes;
    this.parser.append(event.body);
    this.spans.push({part:event.part,frameStart,frameEnd,answerStart,answerEnd:this.parser.progress().bytes});
  }

  seal(assessor: ClaimAssessor, seq: number, frameStart: number): void {
    if (!this.isWriting()) fail('draft-state','only a writing draft can be sealed');
    this.assessed = this.parser.finish().map(claim => assessor.assess(claim));
    this.sealSeq = seq;
    this.sealFrameStart = frameStart;
    this.state = 'sealed';
  }

  review(event: Review, frameStart: number): void {
    if (this.state !== 'sealed') fail('draft-state','only a sealed draft can receive a review',frameStart);
    const entry = this.assessed[event.clause - 1];
    if (!entry || entry.claim.digest !== event.claimDigest) {
      fail('stale-review','the review points to a different or missing claim',frameStart);
    }
    if (event.reviewer === this.author) fail('self-review','a draft author cannot review their own claim',frameStart);
    if (event.verdict === 'accept' && entry.issues.length) {
      fail('accept-blocked','a claim with evidence issues cannot be accepted',frameStart);
    }
    const decision: Decision = {
      seq:event.seq,ordinal:event.clause,claimDigest:event.claimDigest,
      reviewer:event.reviewer,verdict:event.verdict,note:event.note,frameStart,
    };
    this.history.push(decision);
    this.active.set(decision.ordinal,decision);
  }

  abandon(reason: string): void {
    if (this.state === 'abandoned') fail('draft-state','this draft has already been abandoned');
    this.state = 'abandoned';
    this.reason = reason;
  }

  view(): DraftView {
    return {
      revision:this.revision,author:this.author,state:this.state,reason:this.reason,
      sealSeq:this.sealSeq,sealFrameStart:this.sealFrameStart,
      parser:this.parser.progress(),
      claims:structuredClone(this.assessed),
      reviewHistory:this.history.map(row => ({...row})),
      activeReviews:[...this.active.values()].sort((a,b) => a.ordinal - b.ordinal).map(row => ({...row})),
      fragments:this.spans.map(span => ({...span})),
    };
  }
}
