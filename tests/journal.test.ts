import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFrame, wrapPayload } from '../src/capture/frame.js';
import { canonical, sha256 } from '../src/common/value.js';
import { EvidenceCatalog } from '../src/evidence/catalog.js';
import { compareDrafts } from '../src/review/compare.js';
import { assessReadiness, makePacket, selectPacket, verifyPacket } from '../src/review/handoff.js';
import { AnswerOrigins, locateClaim } from '../src/review/traceback.js';
import { capture, catalog, draft, fullReview, hasCode, inspect, numbered, openEvent, type RecordInput, sourcePack, validText } from './support.js';

test('a split reference links the claim, the appropriate evidence, and the review packet', () => {
  const log = [openEvent(),...draft(validText,1,validText.indexOf('@')+1)];
  const good = [...log,...fullReview(log)];
  const bytes = capture(numbered(good));
  const wide = inspect(bytes,bytes.length);
  const tiny = inspect(bytes,1);
  const odd = inspect(bytes,37);
  assert.deepEqual(tiny,wide);
  assert.deepEqual(odd,wide);
  assert.equal(tiny.lastSequence,good.length);
  assert.equal(tiny.capture.sha256,sha256(bytes));
  const revision = tiny.drafts[0]!;
  assert.equal(revision.state,'sealed');
  assert.equal(revision.claims[0]!.references[0]!.evidence?.quote,'记日');
  assert.equal(revision.claims[1]!.references[0]!.evidence?.quote,'来件日');
  const origin = locateClaim(tiny,1,1);
  assert.equal(origin.currentReview?.verdict,'accept');
  assert.deepEqual(origin.wire.map(w=>w.part),[1,2]);
  const ref = origin.citations[0]!;
  assert.deepEqual(ref.wire.map(w=>w.part),[1,2]);
  assert.equal(ref.wire[0]!.answer.start,ref.marker.start);
  assert.equal(ref.wire[0]!.answer.end,ref.wire[1]!.answer.start);
  assert.equal(ref.wire[1]!.answer.end,ref.marker.end);
  const packet = makePacket(tiny,catalog().digest);
  assert.deepEqual(packet.claims[0]!.answerFrames,origin.wire);
  assert.ok(packet.claims[0]!.review.frameStart > origin.wire[1]!.frame.end);
  assert.equal(packet.claims[1]!.statement.claim.ordinal,2);
  assert.deepEqual(verifyPacket(odd,catalog().digest,packet),packet);
});

test('semantic replays do not duplicate evidence spans or make uncertified reviews count twice', () => {
  const log = [openEvent(),...draft()];
  const numberedLog = numbered([...log,...fullReview(log)]);
  const original = capture(numberedLog);
  const duplicate = wrapPayload(Buffer.from(JSON.stringify(numberedLog[2],null,2)));
  const review = encodeFrame(numberedLog.at(-1));
  const withRetries = Buffer.concat([original,duplicate,review]);
  const report = inspect(withRetries,13);
  const baseline = inspect(original);
  assert.equal(report.lastSequence,baseline.lastSequence);
  assert.equal(report.capture.repeatedFrames,2);
  assert.equal(report.capture.frames,baseline.capture.frames+2);
  assert.notEqual(report.capture.sha256,baseline.capture.sha256);
  assert.deepEqual(report.drafts,baseline.drafts);
  assert.deepEqual(assessReadiness(report.case,report.drafts[0]),assessReadiness(baseline.case,baseline.drafts[0]));
});

test('sequence disagreements, missing events and fragment disagreement fail before issuance', () => {
  const history = numbered([openEvent(),...draft()]);
  const original = capture(history);
  const conflicting = encodeFrame({...history[2],body:'ask|不同内容\n'});
  assert.throws(() => inspect(Buffer.concat([original,conflicting])),hasCode('sequence-conflict',original.length));
  const gapped = capture([history[0]!,history[2]!]);
  assert.throws(() => inspect(gapped),hasCode('sequence-gap',encodeFrame(history[0]).length));
  const badPart = [...history.slice(0,2),{...history[2],part:2} as typeof history[number]];
  assert.throws(() => inspect(capture(badPart)),hasCode('fragment-order'));
  assert.throws(() => inspect(capture(numbered([{type:'begin',revision:1,author:'assistant'}]))),hasCode('case-not-open'));
});

test('uncaptured tail stays out of the report hash and blocks a new packet', () => {
  const log = [openEvent(),...draft()];
  const ready = [...log,...fullReview(log)];
  const bytes = capture(numbered(ready));
  const [close] = numbered([{type:'close',reason:'当班结束'}],ready.length);
  const extra = encodeFrame(close);
  const partial = Buffer.concat([bytes,extra.subarray(0,extra.length-1)]);
  const report = inspect(partial,7,true);
  assert.equal(report.capture.bytes,bytes.length);
  assert.equal(report.capture.sha256,sha256(bytes));
  assert.equal(report.framing.partialBytes,extra.length-1);
  assert.equal(report.status,'open');
  assert.throws(() => inspect(partial,7),hasCode('truncated'));
  assert.throws(() => makePacket(report,catalog().digest),hasCode('packet-partial'));
  const closed = inspect(Buffer.concat([bytes,extra]),7);
  assert.equal(closed.status,'closed');
  assert.equal(closed.closeReason,'当班结束');
  assert.equal(closed.capture.bytes,bytes.length+extra.length);
  assert.equal(makePacket(closed,catalog().digest).claims.length,3);
});

test('missing required topics, evidence errors and return-to-author stay distinct', () => {
  const log = [openEvent(),...draft('rule|有过期引文{intake@2:0..6}\nask|补来件时间？\n')];
  const reviewed = fullReview(log,1,'return');
  const received = inspect(capture(numbered([...log,reviewed[1]!])));
  const state = assessReadiness(received.case,received.drafts[0]);
  assert.deepEqual(state.missingTopics,['context']);
  assert.deepEqual(state.invalidClauses,[1]);
  assert.deepEqual(state.unreviewedClauses,[1]);
  assert.deepEqual(state.returnedClauses,[2]);
  assert.equal(state.ready,false);
  assert.throws(() => makePacket(received,catalog().digest),hasCode('packet-blocked'));
  const approvals = fullReview(log);
  assert.throws(() => inspect(capture(numbered([...log,approvals[0]!]))),hasCode('accept-blocked'));
});

test('review decisions are pinned to the exact claim, with current decision and history', () => {
  const log = [openEvent(),...draft()];
  const approvals = fullReview(log);
  const [first,...others] = approvals;
  if (first?.type !== 'review') assert.fail('expected review');
  assert.throws(() => inspect(capture(numbered([...log,{...first,claimDigest:'a'.repeat(64)}]))),hasCode('stale-review'));
  assert.throws(() => inspect(capture(numbered([...log,{...first,reviewer:'assistant'}]))),hasCode('self-review'));
  const returned = {...first,verdict:'return',note:'先复核来件日期'} as const;
  const reopened = inspect(capture(numbered([...log,first,...others,returned])));
  assert.deepEqual(assessReadiness(reopened.case,reopened.drafts[0]).returnedClauses,[1]);
  const repaired = inspect(capture(numbered([...log,first,...others,returned,first])));
  const origin = locateClaim(repaired,1,1);
  assert.equal(origin.currentReview?.verdict,'accept');
  assert.deepEqual(origin.previousReviews.map(rev=>rev.verdict),['accept','return']);
  assert.equal(assessReadiness(repaired.case,repaired.drafts[0]).ready,true);
});

test('a withdrawn unfinished draft releases the slot without inventing a sealed claim', () => {
  const writing: RecordInput[] = [
    openEvent(),{type:'begin',revision:1,author:'assistant'},
    {type:'append',revision:1,part:1,body:'rule|仍在等待{intake@'},
  ];
  assert.throws(() => inspect(capture(numbered([...writing,{type:'begin',revision:2,author:'assistant'}]))),hasCode('draft-overlap'));
  assert.throws(() => inspect(capture(numbered([...writing,{type:'close',reason:'下班'}]))),hasCode('draft-unfinished'));
  const abandoned = [...writing,{type:'abandon',revision:1,reason:'不再送审'} as const];
  const result = inspect(capture(numbered([...abandoned,...draft(validText,2)])));
  assert.equal(result.drafts[0]!.state,'abandoned');
  assert.equal(result.drafts[0]!.parser.state,'marker');
  assert.equal(result.drafts[0]!.claims.length,0);
  assert.equal(result.drafts[0]!.reason,'不再送审');
  assert.equal(result.drafts[1]!.state,'sealed');
  assert.throws(() => locateClaim(result,1,1),hasCode('origin-claim'));
});

test('a valid early packet keeps its cutoff after a later return', () => {
  const log = [openEvent(),...draft()];
  const decisions = fullReview(log);
  const accepted = [...log,...decisions];
  const earlier = capture(numbered(accepted));
  const revision1 = inspect(earlier,11);
  const packet = makePacket(revision1,catalog().digest);
  const [returned] = fullReview(log,1,'return');
  const expanded = capture(numbered([...accepted,returned!]));
  const revised = inspect(expanded);
  assert.throws(() => makePacket(revised,catalog().digest),hasCode('packet-blocked'));
  const selected = selectPacket(packet);
  assert.equal(selected.bytes,earlier.length);
  assert.deepEqual(verifyPacket(inspect(expanded.subarray(0,selected.bytes),1),catalog().digest,packet),packet);
  assert.throws(() => verifyPacket(revised,catalog().digest,packet),hasCode('packet-capture'));
});

test('recomputing a packet hash cannot substitute another quote or decision', () => {
  const log = [openEvent(),...draft()];
  const report = inspect(capture(numbered([...log,...fullReview(log)])));
  const issued = makePacket(report,catalog().digest);
  const forged = structuredClone(issued);
  forged.claims[0]!.statement.references[0]!.evidence!.quote = '替换';
  assert.throws(() => verifyPacket(report,catalog().digest,forged),hasCode('packet-digest'));
  const {packetSha256: _old, ...body} = forged;
  const redigested = {...body,packetSha256:sha256(canonical(body))};
  assert.throws(() => verifyPacket(report,catalog().digest,redigested),hasCode('packet-replay'));
  const changed = new EvidenceCatalog({...sourcePack,sources:sourcePack.sources.map(s=>s.id==='receipt'?{...s,body:s.body+'补页'}:s)});
  assert.throws(() => verifyPacket(report,changed.digest,issued),hasCode('packet-catalog'));
});

test('comparison separates a moved claim, revised citation, and indistinguishable duplicate questions', () => {
  const firstText = 'rule|同样说法{intake@1:0..3}\nask|请补日期？\nask|请补日期？\ncontext|此前的来件{receipt@1:0..6}\n';
  const nextText = 'ask|请补日期？\nrule|同样说法{intake@1:0..6}\ncontext|新来件已读{receipt@1:0..9}\n';
  const first = [openEvent(),...draft(firstText)];
  const log = [...first,...fullReview(first),...draft(nextText,2)];
  const report = inspect(capture(numbered(log)));
  const difference = compareDrafts(report,1,2);
  assert.equal(difference.before.readiness.ready,true);
  assert.equal(difference.after.readiness.ready,false);
  const [rule,questions,oldFact,newFact] = difference.claims;
  assert.equal(rule?.relation,'same-text');
  assert.equal(rule?.ordinalChanged,true);
  assert.equal(rule?.evidenceChanged,true);
  assert.equal(rule?.reviewChanged,true);
  assert.equal(questions?.relation,'ambiguous');
  assert.deepEqual(questions?.before.map(h=>h.ordinal),[2,3]);
  assert.deepEqual(questions?.after.map(h=>h.ordinal),[1]);
  assert.equal(questions?.reviewChanged,null);
  assert.equal(oldFact?.relation,'removed');
  assert.equal(newFact?.relation,'new');
  assert.throws(()=>compareDrafts(report,2,1),hasCode('compare-order'));
});

test('source mapping refuses holes and exposes exact fragment-relative bounds', () => {
  const fragments = [
    {part:1,frameStart:30,frameEnd:77,answerStart:0,answerEnd:9},
    {part:2,frameStart:80,frameEnd:138,answerStart:9,answerEnd:19},
  ];
  const origins = new AnswerOrigins(fragments);
  assert.deepEqual(origins.trace({start:7,end:12}),[
    {part:1,frame:{start:30,end:77},answer:{start:7,end:9},fragment:{start:7,end:9}},
    {part:2,frame:{start:80,end:138},answer:{start:9,end:12},fragment:{start:0,end:3}},
  ]);
  assert.throws(()=>origins.trace({start:9,end:20}),hasCode('origin-range'));
  assert.throws(()=>new AnswerOrigins([fragments[0]!,{...fragments[1]!,answerStart:10}]),hasCode('origin-order'));
});
