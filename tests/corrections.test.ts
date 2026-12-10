import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFrame, wrapPayload } from '../src/capture/frame.js';
import { canonical, sha256 } from '../src/common/value.js';
import { EvidenceCatalog, type SourceRecord } from '../src/evidence/catalog.js';
import {
  capture, catalog, cli, draft, fullReview, hasCode, inspect, numbered, openEvent,
  policy, sourcePack, validText, type RecordInput,
} from './support.js';
import { assessReadiness, makePacket, selectPacket, verifyPacket } from '../src/review/handoff.js';
import { compareDrafts } from '../src/review/compare.js';
import { locateClaim } from '../src/review/traceback.js';
import { recheckDraft, recheckReport } from '../src/review/recheck.js';

function correctedRecord(body: string, overrides: Partial<SourceRecord> = {}): SourceRecord {
  return {
    id: policy.id, edition: policy.edition, kind: 'policy', caseKey: null,
    title: policy.title, effective: policy.effective, expires: policy.expires,
    body, ...overrides,
  };
}

const paragraphCorrection = correctedRecord('记日📌\n请核对来件时间戳（更正后的解释段）。');
const spanCorrection = correctedRecord('来件📌\n请以正式更正后的解释为准。');

function correction(overrides: Partial<RecordInput> = {}): RecordInput {
  return {
    type: 'source-correction',
    correction: 'CORR-SPAN',
    clerk: 'clerk-lin',
    reason: '正式更正所引片段',
    target: {source: 'intake', edition: 1},
    record: spanCorrection,
    ...overrides,
  } as RecordInput;
}

function patchCorrection(patch: Record<string, unknown>, overrides: Partial<RecordInput> = {}): RecordInput {
  return {
    type: 'source-correction',
    correction: 'CORR-DATE',
    clerk: 'clerk-lin',
    reason: '材料员更正生效日',
    target: {source: 'intake', edition: 1},
    patch,
    ...overrides,
  } as RecordInput;
}

function baseCaseLog(): RecordInput[] {
  return [openEvent(), ...draft(validText, 1)];
}

test('ordered corrections preserve before/after checks and route re-review to reviewer and clerk', () => {
  const baseLog = baseCaseLog();
  const reviews = fullReview(baseLog);
  const paragraph = correction({correction: 'CORR-PARA', reason: '只换解释段', record: paragraphCorrection});
  const span = correction({correction: 'CORR-SPAN', reason: '更换所引首段', record: spanCorrection});
  const rereview = {...reviews[0]!, note: '已按更正片段复核'};
  const log = [...baseLog, ...reviews, paragraph, span, rereview];
  const bytes = capture(numbered(log));

  const byChunkOne = inspect(bytes, 1);
  const wide = inspect(bytes, bytes.length);
  assert.deepEqual(byChunkOne, wide);
  assert.deepEqual(byChunkOne.corrections.map(entry => [entry.seq, entry.correction, entry.clerk, entry.source, entry.edition]), [
    [8, 'CORR-PARA', 'clerk-lin', 'intake', 1],
    [9, 'CORR-SPAN', 'clerk-lin', 'intake', 1],
  ]);
  // The acceptance review at seq10 is the active decision and is newer than
  // the last affecting correction (seq9): the item was re-reviewed.
  assert.equal(byChunkOne.lastSequence, 10);

  const draftView = byChunkOne.drafts[0]!;
  // The seal happened at seq4, before either correction: its checked result
  // stays frozen at the original material ('记日', base record digest).
  assert.equal(draftView.sealSeq, 4);
  assert.equal(draftView.claims[0]!.references[0]!.evidence?.quote, '记日');
  assert.equal(draftView.claims[0]!.references[0]!.evidence?.digest, sha256(canonical(policy)));
  assert.equal(draftView.claims[1]!.references[0]!.evidence?.quote, '来件日');

  const analysis = recheckDraft(byChunkOne.case!, draftView, byChunkOne.corrections);
  const [rule, context, ask] = analysis.claims;
  assert.equal(rule?.status, 'rechecked');
  assert.equal(rule?.pending, false);
  assert.deepEqual(rule?.reasons, ['fragment-changed']);
  const citation = rule!.citations[0]!;
  assert.equal(citation.original.quote, '记日');
  assert.equal(citation.current.quote, '来件');
  assert.deepEqual(citation.impacts.map(impact => [impact.seq, impact.reasons, impact.changedFields]), [
    [8, [], ['body']],
    [9, ['fragment-changed'], ['body']],
  ]);
  assert.deepEqual(rule?.followUp, {
    reReviewer: 'reader',
    materialClerks: ['clerk-lin'],
    correctionIds: ['CORR-SPAN'],
  });
  assert.deepEqual(rule?.reviewers, ['reader']);
  assert.equal(context?.status, 'unaffected');
  assert.equal(context?.required, false);
  assert.equal(ask?.status, 'unaffected');

  const readiness = assessReadiness(byChunkOne.case, draftView, byChunkOne.corrections);
  assert.equal(readiness.ready, true);
  assert.deepEqual(readiness.recheckClauses, []);

  const report = recheckReport(byChunkOne, 1);
  assert.equal(report.worklist.length, 0);
  assert.throws(() => recheckReport(byChunkOne, 9), hasCode('draft-missing'));

  // The issued packet carries the correction ledger and per-claim recheck,
  // and replays identically from the same capture and base pack.
  const packet = makePacket(byChunkOne, new EvidenceCatalog(sourcePack).digest, 1);
  assert.equal(packet.corrections.length, 2);
  assert.equal(packet.claims[0]!.recheck.status, 'rechecked');
  assert.equal(packet.claims[1]!.recheck.status, 'unaffected');
  assert.deepEqual(verifyPacket(byChunkOne, new EvidenceCatalog(sourcePack).digest, packet), packet);
});

test('a materially affecting correction blocks signing until the clause is re-decided', () => {
  const baseLog = baseCaseLog();
  const reviews = fullReview(baseLog);
  const paragraph = correction({correction: 'CORR-PARA', record: paragraphCorrection});
  const span = correction({correction: 'CORR-SPAN', record: spanCorrection});
  const pendingBytes = capture(numbered([...baseLog, ...reviews, paragraph, span]));
  const report = inspect(pendingBytes, 7);
  const draftView = report.drafts[0]!;

  const state = assessReadiness(report.case, draftView, report.corrections);
  assert.equal(state.ready, false);
  assert.ok(state.reasons.includes('recheck-required'));
  assert.deepEqual(state.recheckClauses, [1]);

  const claim = recheckDraft(report.case!, draftView, report.corrections).claims[0]!;
  assert.equal(claim.status, 'recheck-needed');
  assert.equal(claim.pending, true);
  assert.deepEqual(claim.reasons, ['fragment-changed']);
  assert.equal(claim.followUp.reReviewer, 'reader');
  assert.deepEqual(claim.followUp.materialClerks, ['clerk-lin']);
  assert.deepEqual(recheckReport(report).worklist.map(item => [item.revision, item.ordinal]), [[1, 1]]);
  assert.throws(() => makePacket(report, catalog().digest), hasCode('packet-blocked'));

  // locate shows the original segment and the current why-review state.
  const origin = locateClaim(report, 1, 1);
  assert.equal(origin.citations[0]!.evidence?.quote, '记日');
  assert.equal(origin.recheck.status, 'recheck-needed');
  assert.equal(origin.recheck.citations[0]!.current.quote, '来件');
});

test('a correction confined outside the cited span leaves every accept valid', () => {
  const baseLog = baseCaseLog();
  const reviews = fullReview(baseLog);
  const paragraph = correction({correction: 'CORR-PARA', record: paragraphCorrection});
  const report = inspect(capture(numbered([...baseLog, ...reviews, paragraph])), 1);
  const draftView = report.drafts[0]!;
  const state = assessReadiness(report.case, draftView, report.corrections);
  assert.equal(state.ready, true);
  assert.deepEqual(state.recheckClauses, []);
  const analysis = recheckDraft(report.case!, draftView, report.corrections);
  assert.deepEqual(analysis.claims.map(claim => claim.status), ['unaffected', 'unaffected', 'unaffected']);
  const packet = makePacket(report, catalog().digest);
  assert.equal(packet.claims[0]!.recheck.required, false);
  assert.deepEqual(verifyPacket(report, catalog().digest, packet), packet);
});

test('effective-date corrections change applicability even when the boolean stays true', () => {
  const baseLog = baseCaseLog();
  const reviews = fullReview(baseLog);

  const windowShift = patchCorrection({effective: '2026-03-01'}, {correction: 'CORR-DATE-SHIFT'});
  const shifted = inspect(capture(numbered([...baseLog, ...reviews, windowShift])), 5);
  const shiftedClaim = recheckDraft(shifted.case!, shifted.drafts[0]!, shifted.corrections).claims[0]!;
  assert.deepEqual(shiftedClaim.reasons, ['validity-changed']);
  assert.equal(shiftedClaim.citations[0]!.current.found, true);
  assert.equal(shiftedClaim.citations[0]!.current.quote, '记日');
  assert.equal(shiftedClaim.status, 'recheck-needed');

  const futureEffective = patchCorrection({effective: '2026-08-01'}, {correction: 'CORR-DATE-FUTURE'});
  const invalid = inspect(capture(numbered([...baseLog, ...reviews, futureEffective])), 5);
  const invalidClaim = recheckDraft(invalid.case!, invalid.drafts[0]!, invalid.corrections).claims[0]!;
  assert.deepEqual(invalidClaim.reasons, ['validity-changed']);
  assert.equal(invalidClaim.citations[0]!.current.found, false);
  assert.equal(invalidClaim.citations[0]!.current.issue, 'outside-validity');
  assert.deepEqual(assessReadiness(invalid.case, invalid.drafts[0], invalid.corrections).recheckClauses, [1]);
});

test('drafts sealed after a correction are assessed on the new material while earlier drafts stay frozen', () => {
  const baseLog = baseCaseLog();
  const reviews = fullReview(baseLog);
  const dateCorrection = patchCorrection({effective: '2026-08-01'}, {correction: 'CORR-DATE-FUTURE'});
  const laterText = 'rule|更正后再读{intake@1:0..6}\ncontext|已有来件记录{receipt@1:0..9}\nask|能否补充邮寄日期？\n';
  const log = [...baseLog, ...reviews, dateCorrection, ...draft(laterText, 2)];
  const report = inspect(capture(numbered(log)), 1);

  assert.equal(report.drafts.length, 2);
  const first = report.drafts[0]!;
  const second = report.drafts[1]!;
  // Draft 1 was sealed at seq4 against the base window: its check is frozen.
  assert.equal(first.sealSeq, 4);
  assert.equal(first.claims[0]!.references[0]!.issue, null);
  assert.equal(first.claims[0]!.references[0]!.evidence?.quote, '记日');
  // Draft 2 is sealed after the effective-date correction: same marker now fails
  // the case reference day 2026-07-01 against the corrected start 2026-08-01.
  assert.equal(second.sealSeq, 11);
  assert.equal(second.claims[0]!.references[0]!.evidence, null);
  assert.equal(second.claims[0]!.references[0]!.issue, 'outside-validity');
  assert.equal(second.claims[1]!.references[0]!.evidence?.quote, '来件日');

  const firstRecheck = recheckDraft(report.case!, first, report.corrections).claims[0]!;
  assert.equal(firstRecheck.status, 'recheck-needed');
  assert.deepEqual(firstRecheck.reasons, ['validity-changed']);

  // compare still works across the two revisions with correction-aware readiness.
  const comparison = compareDrafts(report, 1, 2);
  assert.deepEqual(comparison.after.readiness.invalidClauses, [1]);
  assert.ok(comparison.before.readiness.recheckClauses.includes(1));
});

test('correction frames survive chunk cuts, identical resends and arrival mid-marker', () => {
  const part1 = 'rule|材料核对{intake@1:0..';
  const part2 = '6}\ncontext|已有来件记录{receipt@1:0..9}\nask|能否补充邮寄日期？\n';
  const interleaved: RecordInput[] = [
    openEvent(),
    {type: 'begin', revision: 1, author: 'assistant'},
    {type: 'append', revision: 1, part: 1, body: part1},
    correction({correction: 'CORR-MID', record: spanCorrection}),
    {type: 'append', revision: 1, part: 2, body: part2},
    {type: 'seal', revision: 1},
  ];
  const numberedEvents = numbered(interleaved);
  const bytes = capture(numberedEvents);
  const oneByte = inspect(bytes, 1);
  const oddCut = inspect(bytes, 37);
  assert.deepEqual(oneByte, oddCut);
  assert.equal(oneByte.corrections.length, 1);
  const draftView = oneByte.drafts[0]!;
  assert.equal(draftView.state, 'sealed');
  // The correction is received before the seal, so business-time reading uses it.
  assert.equal(draftView.claims[0]!.references[0]!.evidence?.quote, '来件');

  const corrEntry = oneByte.corrections[0]!;
  const corrFrame = encodeFrame(numberedEvents[3]!);
  const [firstFragment, secondFragment] = draftView.fragments;
  assert.equal(firstFragment!.frameEnd, corrEntry.frameStart);
  assert.equal(secondFragment!.frameStart, corrEntry.frameStart + corrFrame.length);

  // An identical raw retransmission is processed once and counts as a repeat.
  const withResend = Buffer.concat([bytes, corrFrame]);
  const resent = inspect(withResend, 13);
  assert.equal(resent.lastSequence, oneByte.lastSequence);
  assert.equal(resent.corrections.length, 1);
  assert.equal(resent.capture.repeatedFrames, 1);
  assert.equal(resent.capture.frames, oneByte.capture.frames + 1);
  assert.notEqual(resent.capture.sha256, oneByte.capture.sha256);
  assert.deepEqual(resent.drafts, oneByte.drafts);
  assert.deepEqual(resent.corrections, oneByte.corrections);

  // A pretty-printed identical-content resend is deduped by the event fingerprint.
  const prettyResend = wrapPayload(Buffer.from(JSON.stringify(numberedEvents[3], null, 2)));
  const pretty = inspect(Buffer.concat([bytes, prettyResend]), 13);
  assert.equal(pretty.capture.repeatedFrames, 1);
  assert.equal(pretty.corrections.length, 1);
});

test('an early packet replays from its capture prefix after later corrections arrive', () => {
  const baseLog = baseCaseLog();
  const accepted = [...baseLog, ...fullReview(baseLog)];
  const earlyBytes = capture(numbered(accepted));
  const earlyReport = inspect(earlyBytes, 11);
  const packet = makePacket(earlyReport, catalog().digest);
  const selector = selectPacket(packet);
  assert.equal(selector.bytes, earlyBytes.length);

  const extended = capture(numbered([
    ...accepted,
    correction({correction: 'CORR-PARA', record: paragraphCorrection}),
    correction({correction: 'CORR-SPAN', record: spanCorrection}),
  ]));
  const prefixReport = inspect(extended.subarray(0, selector.bytes), 1);
  assert.deepEqual(verifyPacket(prefixReport, catalog().digest, packet), packet);
  assert.throws(() => verifyPacket(inspect(extended), catalog().digest, packet), hasCode('packet-capture'));
});

test('invalid corrections fail with precise codes and offsets', () => {
  const open = openEvent();
  const unknownTarget = correction({
    correction: 'CORR-UNKNOWN',
    target: {source: 'ghost', edition: 1},
    record: correctedRecord(policy.body, {id: 'ghost'}),
  });
  const unknownBytes = capture(numbered([open, unknownTarget]));
  const openFrameLength = encodeFrame(numbered([open])[0]!).length;
  assert.throws(() => inspect(unknownBytes), hasCode('correction-target', openFrameLength));

  const overlap = correction({
    correction: 'CORR-OVERLAP',
    record: correctedRecord(policy.body, {expires: '2027-06-01'}),
  });
  const overlapBytes = capture(numbered([openEvent(), overlap]));
  const overlapOffset = encodeFrame(numbered([openEvent()])[0]!).length;
  assert.throws(() => inspect(overlapBytes), hasCode('source-overlap', overlapOffset));

  const identityChange = correction({
    correction: 'CORR-KIND',
    record: correctedRecord(policy.body, {kind: 'fact', caseKey: 'sample'}),
  });
  const identityBytes = capture(numbered([openEvent(), identityChange]));
  assert.throws(() => inspect(identityBytes), hasCode('source-identity'));

  const emptyBody = capture(numbered([openEvent(), correction({record: correctedRecord('')})]));
  assert.throws(() => inspect(emptyBody), hasCode('text'));
});

test('common correction spellings normalize to the canonical ledger shape', () => {
  const rawAlias: RecordInput = {
    type: 'correction',
    correctionId: 'C-ALIAS',
    materialClerk: 'clerk-lin',
    comment: '别名事件',
    record: spanCorrection,
  } as unknown as RecordInput;
  const report = inspect(capture(numbered([openEvent(), rawAlias])), 1);
  assert.equal(report.corrections[0]?.correction, 'C-ALIAS');
  assert.equal(report.corrections[0]?.clerk, 'clerk-lin');
  assert.equal(report.corrections[0]?.reason, '别名事件');
  assert.equal(report.corrections[0]?.record.body, spanCorrection.body);
});

test('CLI recheck command reports the worklist and chunk-independent output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pq-cli-corrections-'));
  const sources = join(dir, 'sources.json');
  const events = join(dir, 'events.jsonl');
  const wire = join(dir, 'capture.rvw');
  try {
    await writeFile(sources, JSON.stringify(sourcePack));
    const baseLog = baseCaseLog();
    const pending = [
      ...baseLog,
      ...fullReview(baseLog),
      correction({correction: 'CORR-SPAN', record: spanCorrection}),
    ];
    await writeFile(events, numbered(pending).map(row => JSON.stringify(row)).join('\n') + '\n');
    cli(['encode', events, wire]);
    const one = cli(['recheck', wire, sources, '--chunk', '1']);
    const wide = cli(['recheck', wire, sources, '--chunk', '512']);
    assert.deepEqual(one, wide);
    const onlyRevision = cli(['recheck', wire, sources, '--revision', '1']);
    assert.equal((onlyRevision.drafts as unknown[]).length, 1);
    assert.equal((onlyRevision.worklist as unknown[]).length, 1);
    const missingRevision = cli(['recheck', wire, sources, '--revision', '2'], 1);
    assert.equal(missingRevision.code, 'draft-missing');
    assert.equal((one.worklist as unknown[]).length, 1);
    const item = (one.worklist as {ordinal: number; reReviewer: string; materialClerks: string[]}[])[0]!;
    assert.equal(item.ordinal, 1);
    assert.equal(item.reReviewer, 'reader');
    assert.deepEqual(item.materialClerks, ['clerk-lin']);
    const blocked = cli(['issue', wire, sources, join(dir, 'blocked.json')], 1);
    assert.equal(blocked.code, 'packet-blocked');
    const alias = cli(['corrections', wire, sources]);
    assert.equal((alias.corrections as unknown[]).length, 1);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
