import { CAPTURE_LIMIT } from '../capture/frame.js';
import { canonical, equalHash, exact, fail, hashField, integer, object, sha256 } from '../common/value.js';
import type { AssessedClaim } from '../evidence/assessment.js';
import type { CorrectionView } from '../evidence/corrections.js';
import type { Decision, DraftView } from '../reply/draft.js';
import { AnswerOrigins, type WireOrigin } from './traceback.js';
import { recheckDraft, type ClaimRecheck } from './recheck.js';
import type { CaseHeader, CapturePrefix, JournalReport } from './journal.js';

const FORMAT = 'review-packet/1';

export interface Readiness {
  ready: boolean;
  reasons: string[];
  missingTopics: string[];
  returnedClauses: number[];
  unreviewedClauses: number[];
  invalidClauses: number[];
  recheckClauses: number[];
}

export function assessReadiness(
  header: CaseHeader | null,
  draft: DraftView | undefined,
  corrections?: readonly CorrectionView[],
): Readiness {
  const reasons: string[] = [];
  const missingTopics: string[] = [];
  const returnedClauses: number[] = [];
  const unreviewedClauses: number[] = [];
  const invalidClauses: number[] = [];
  let recheckClauses: number[] = [];
  if (!header) reasons.push('case-not-open');
  if (!draft) reasons.push('no-draft');
  else if (draft.state !== 'sealed') reasons.push('draft-not-sealed');

  if (header && draft?.state === 'sealed') {
    const topics = new Set(draft.claims.map(item => item.claim.topic));
    const decisions = new Map(draft.activeReviews.map(review => [review.ordinal,review]));
    for (const topic of header.topics) {
      if (!topics.has(topic.name)) missingTopics.push(topic.name);
    }
    for (const entry of draft.claims) {
      const ordinal = entry.claim.ordinal;
      if (entry.issues.length) invalidClauses.push(ordinal);
      const decision = decisions.get(ordinal);
      if (!decision) unreviewedClauses.push(ordinal);
      else if (decision.verdict === 'return') returnedClauses.push(ordinal);
    }
    if (corrections) {
      const analysis = recheckDraft(header,draft,corrections);
      // Only an active accept whose decision predates a material change blocks
      // signing; returned or unreviewed clauses already block on their own.
      recheckClauses = analysis.claims
        .filter(claim => claim.status === 'recheck-needed' &&
          decisions.get(claim.ordinal)?.verdict === 'accept')
        .map(claim => claim.ordinal)
        .sort((a,b) => a - b);
    }
  }
  if (missingTopics.length) reasons.push('missing-topics');
  if (invalidClauses.length) reasons.push('unresolved-evidence');
  if (returnedClauses.length) reasons.push('returned-claims');
  if (unreviewedClauses.length) reasons.push('unreviewed-claims');
  if (recheckClauses.length) reasons.push('recheck-required');
  return {ready:reasons.length === 0,reasons,missingTopics,returnedClauses,unreviewedClauses,invalidClauses,recheckClauses};
}

interface PacketClaim {
  statement: AssessedClaim;
  review: Decision;
  answerFrames: WireOrigin[];
  recheck: ClaimRecheck;
}

export interface PacketBody {
  format: typeof FORMAT;
  sourcePackSha256: string;
  capture: CapturePrefix;
  case: CaseHeader;
  revision: number;
  author: string;
  corrections: CorrectionView[];
  claims: PacketClaim[];
}

export type ReviewPacket = PacketBody & {packetSha256: string};

export function makePacket(report: JournalReport, sourcePackSha256: string, revision?: number): ReviewPacket {
  if (report.framing.partialBytes) fail('packet-partial','a partial capture tail cannot be included in a packet');
  const draft = revision === undefined
    ? report.drafts.at(-1)
    : report.drafts.find(candidate => candidate.revision === revision);
  const state = assessReadiness(report.case,draft,report.corrections);
  if (!state.ready || !draft || !report.case) fail('packet-blocked',canonical(state));
  const decisions = new Map(draft.activeReviews.map(review => [review.ordinal,review]));
  const origins = new AnswerOrigins(draft.fragments);
  const rechecks = new Map(
    recheckDraft(report.case,draft,report.corrections).claims.map(claim => [claim.ordinal,claim]),
  );
  const body: PacketBody = {
    format:FORMAT, sourcePackSha256, capture:report.capture, case:report.case,
    revision:draft.revision,author:draft.author,corrections:report.corrections,
    claims:draft.claims.map(statement => ({
      statement,
      review:decisions.get(statement.claim.ordinal)!,
      answerFrames:origins.trace({start:statement.claim.start,end:statement.claim.end}),
      recheck:rechecks.get(statement.claim.ordinal)!,
    })),
  };
  return {...body,packetSha256:sha256(canonical(body))};
}

export interface PacketSelector {
  bytes: number;
  sha256: string;
  sourcePackSha256: string;
  revision: number;
}

export function selectPacket(value: unknown): PacketSelector {
  const packet = object(value,'review packet');
  const required = ['format','sourcePackSha256','capture','case','revision','author','claims','packetSha256'] as const;
  for (const key of required) {
    if (!Object.hasOwn(packet,key)) fail('shape','review packet is missing ' + key);
  }
  for (const key of Object.keys(packet)) {
    if (!required.includes(key as typeof required[number]) && key !== 'corrections') {
      fail('shape','review packet has unexpected field ' + key);
    }
  }
  if (packet.format !== FORMAT) fail('packet-version','unsupported review packet format');
  const {packetSha256, ...body} = packet;
  if (!equalHash(sha256(canonical(body)),hashField(packetSha256,'packet digest'))) {
    fail('packet-digest','review packet has been modified');
  }
  const capture = object(packet.capture,'capture prefix');
  exact(capture,['bytes','sha256','frames','repeatedFrames'],'capture prefix');
  return {
    bytes:integer(capture.bytes,1,CAPTURE_LIMIT,'capture prefix bytes'),
    sha256:hashField(capture.sha256,'capture prefix digest'),
    sourcePackSha256:hashField(packet.sourcePackSha256,'source pack digest'),
    revision:integer(packet.revision,1,64,'packet revision'),
  };
}

export function verifyPacket(report: JournalReport, sourcePackSha256: string, packet: unknown): ReviewPacket {
  const selector = selectPacket(packet);
  if (!equalHash(sourcePackSha256,selector.sourcePackSha256)) fail('packet-catalog','wrong source pack for this packet');
  if (report.capture.bytes !== selector.bytes || !equalHash(report.capture.sha256,selector.sha256)) {
    fail('packet-capture','the capture prefix differs from the issued input');
  }
  const expected = makePacket(report,sourcePackSha256,selector.revision);
  if (canonical(expected) !== canonical(packet)) {
    fail('packet-replay','packet differs from the reconstructed claims, review decisions or source evidence');
  }
  return expected;
}
