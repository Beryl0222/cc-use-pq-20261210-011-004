import { createHash } from 'node:crypto';
import { type JournalEvent, type Topic, eventOf } from '../capture/events.js';
import { CAPTURE_LIMIT, type Frame, FrameReader, type FramingProgress } from '../capture/frame.js';
import { canonical, fail, FormatError, sha256 } from '../common/value.js';
import { ClaimAssessor } from '../evidence/assessment.js';
import { type CaseScope, EvidenceCatalog } from '../evidence/catalog.js';
import { MaterialTimeline, type CorrectionView } from '../evidence/corrections.js';
import { Draft, type DraftView } from '../reply/draft.js';

const PHYSICAL_FRAME_LIMIT = 32_768;

export interface CaseHeader extends CaseScope {
  topics: Topic[];
}

export interface JournalReport {
  case: CaseHeader | null;
  status: 'awaiting-open' | 'open' | 'closed';
  lastSequence: number;
  closeReason: string | null;
  drafts: DraftView[];
  corrections: CorrectionView[];
  capture: CapturePrefix;
  framing: FramingProgress;
}

export interface CapturePrefix {
  bytes: number;
  sha256: string;
  frames: number;
  repeatedFrames: number;
}

export class ReviewJournal {
  private readonly drafts = new Map<number,Draft>();
  private readonly accepted: string[] = [];
  private readonly timeline: MaterialTimeline;
  private inputCase: CaseHeader | null = null;
  private assessor: ClaimAssessor | null = null;
  private closed: string | null = null;

  constructor(private readonly catalog: EvidenceCatalog) {
    this.timeline = new MaterialTimeline(catalog);
  }

  apply(event: JournalEvent, frame: Frame): 'accepted' | 'duplicate' {
    const fingerprint = sha256(canonical(event));
    if (event.seq <= this.accepted.length) {
      if (this.accepted[event.seq - 1] !== fingerprint) {
        fail('sequence-conflict','retransmitted sequence has different contents',frame.start);
      }
      return 'duplicate';
    }
    if (event.seq !== this.accepted.length + 1) fail('sequence-gap','journal sequence is not consecutive',frame.start);
    if (this.closed !== null) fail('journal-closed','a closed case cannot take new events',frame.start);
    if (!this.inputCase && event.type !== 'open') fail('case-not-open','the first event must open the case',frame.start);
    this.applyNew(event,frame);
    this.accepted.push(fingerprint);
    return 'accepted';
  }

  view(): Omit<JournalReport,'capture'|'framing'> {
    return {
      case:this.inputCase ? structuredClone(this.inputCase) : null,
      status:this.closed !== null ? 'closed' : this.inputCase ? 'open' : 'awaiting-open',
      lastSequence:this.accepted.length,
      closeReason:this.closed,
      drafts:[...this.drafts.values()].map(draft => draft.view()),
      corrections:this.timeline.ledgerView(),
    };
  }

  /** The ordered correction ledger for the prefix processed so far. */
  corrections(): readonly CorrectionView[] {
    return this.timeline.entries();
  }

  private applyNew(event: JournalEvent, frame: Frame): void {
    switch (event.type) {
      case 'open': {
        if (this.inputCase) fail('case-already-open','a capture may contain one case',frame.start);
        const {caseKey,asOf,topics} = event;
        this.inputCase = {caseKey,asOf,topics};
        this.assessor = new ClaimAssessor(this.timeline,this.inputCase,topics);
        break;
      }
      case 'begin': {
        const latest = this.drafts.get(this.drafts.size);
        if (latest?.isWriting()) fail('draft-overlap','finish or abandon the current draft first',frame.start);
        if (event.revision !== this.drafts.size + 1) fail('draft-order','draft revisions must be consecutive',frame.start);
        this.drafts.set(event.revision,new Draft(event.revision,event.author));
        break;
      }
      case 'close': {
        if (this.drafts.get(this.drafts.size)?.isWriting()) {
          fail('draft-unfinished','a writing draft must be sealed or abandoned before closing',frame.start);
        }
        this.closed = event.reason;
        break;
      }
      case 'append':
        this.draft(event.revision,frame.start).append(event,frame.start,frame.end);
        break;
      case 'seal':
        this.draft(event.revision,frame.start).seal(this.assessor!,event.seq,frame.start);
        break;
      case 'review':
        this.draft(event.revision,frame.start).review(event,frame.start);
        break;
      case 'abandon':
        this.draft(event.revision,frame.start).abandon(event.reason);
        break;
      case 'source-correction':
        this.timeline.apply(event,frame.start);
        break;
    }
  }

  private draft(revision: number, at: number): Draft {
    const draft = this.drafts.get(revision);
    if (!draft) fail('unknown-draft','event references a draft that has not started',at);
    return draft;
  }
}

export class JournalReader {
  private readonly journal: ReviewJournal;
  private readonly wire: FrameReader;
  private readonly hash = createHash('sha256');
  private inputBytes = 0;
  private frames = 0;
  private duplicates = 0;

  constructor(catalog: EvidenceCatalog) {
    this.journal = new ReviewJournal(catalog);
    this.wire = new FrameReader(frame => this.onFrame(frame));
  }

  append(bytes: Buffer): void {
    this.inputBytes += bytes.length;
    if (this.inputBytes > CAPTURE_LIMIT) fail('capture-size','capture exceeds its byte limit');
    this.wire.push(bytes);
  }

  finish(allowPartial = false): JournalReport {
    const framing = this.wire.finish(allowPartial);
    return {...this.journal.view(),framing,capture:{
      bytes:framing.nextOffset, sha256:this.hash.digest('hex'), frames:this.frames, repeatedFrames:this.duplicates,
    }};
  }

  private onFrame(frame: Frame): void {
    if (this.frames >= PHYSICAL_FRAME_LIMIT) fail('frame-count','too many physical frames',frame.start);
    try {
      const event = eventOf(frame.value);
      if (this.journal.apply(event,frame) === 'duplicate') this.duplicates++;
    } catch (error) {
      if (error instanceof FormatError && error.at === undefined) {
        throw new FormatError(error.code,error.message,frame.start);
      }
      throw error;
    }
    this.hash.update(frame.raw);
    this.frames++;
  }
}
