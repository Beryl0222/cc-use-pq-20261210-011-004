import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SourceRecord } from '../src/evidence/catalog.js';
import { capture, cli, draft, fullReview, numbered, openEvent, sourcePack, validText, type RecordInput } from './support.js';

const paragraphRecord: SourceRecord = {
  id: 'intake', edition: 1, kind: 'policy', caseKey: null, title: '审阅前收集日期',
  effective: '2026-01-01', expires: '2027-01-01',
  body: '记日📌\n请核对来件时间戳（材料员正式更正解释段）。',
};
const spanRecord: SourceRecord = {
  id: 'intake', edition: 1, kind: 'policy', caseKey: null, title: '审阅前收集日期',
  effective: '2026-01-01', expires: '2027-01-01',
  body: '来件📌\n请以正式更正后的解释为准：核对时间戳。',
};

function correction(id: string, record: SourceRecord, reason: string): RecordInput {
  return {
    type: 'source-correction',
    correction: id,
    clerk: 'clerk-lin',
    reason,
    target: {source: record.id, edition: record.edition},
    record,
  } as RecordInput;
}

const dir = await mkdtemp(join(tmpdir(), 'reply-correction-acceptance-'));
try {
  const sources = join(dir, 'sources.json');
  const earlyJsonl = join(dir, 'early.jsonl');
  const wire = join(dir, 'journal.rvw');
  const earlyPacket = join(dir, 'early.packet.json');
  const stalePacket = join(dir, 'stale.packet.json');
  const finalPacket = join(dir, 'final.packet.json');
  await writeFile(sources, JSON.stringify(sourcePack));

  const baseLog = [openEvent(), ...draft(validText, 1)];
  const reviews = fullReview(baseLog);
  const earlyRecords = [...baseLog, ...reviews];
  await writeFile(earlyJsonl, numbered(earlyRecords).map(row => JSON.stringify(row)).join('\n') + '\n');
  cli(['encode', earlyJsonl, wire]);
  const issuedEarly = cli(['issue', wire, sources, earlyPacket, '--chunk', '11']);

  // Daily collection appends the two formal corrections as new frames.
  const first = correction('MAT-CORR-01', paragraphRecord, '更换解释段，所引首段不变');
  const second = correction('MAT-CORR-02', spanRecord, '更正首段用字，原引用片段内容改变');
  await appendFile(wire, capture(numbered([first, second], earlyRecords.length)));

  // The packet handed over before the corrections still replays from its prefix.
  const oldReplay = cli(['verify', wire, sources, earlyPacket, '--chunk', '17']);
  assert.equal(oldReplay.verified, true);
  assert.equal(oldReplay.packetSha256, issuedEarly.packetSha256);

  // Duty staff see the worklist, identical at every read chunk width.
  const recheckOne = cli(['recheck', wire, sources, '--chunk', '1']);
  const recheckWide = cli(['recheck', wire, sources, '--chunk', '512']);
  assert.deepEqual(recheckOne, recheckWide);
  const worklist = recheckOne.worklist as {ordinal: number; reasons: string[]; reReviewer: string; materialClerks: string[]; correctionIds: string[]}[];
  assert.equal(worklist.length, 1);
  assert.equal(worklist[0]!.ordinal, 1);
  assert.deepEqual(worklist[0]!.reasons, ['fragment-changed']);
  assert.equal(worklist[0]!.reReviewer, 'reader');
  assert.deepEqual(worklist[0]!.materialClerks, ['clerk-lin']);
  assert.deepEqual(worklist[0]!.correctionIds, ['MAT-CORR-02']);

  // Signing a packet while the accept is stale is refused with the clause number.
  const blocked = cli(['issue', wire, sources, stalePacket], 1);
  assert.equal(blocked.code, 'packet-blocked');
  const blockedMessage = String(blocked.message);
  assert.match(blockedMessage, /recheck-required/);
  assert.match(blockedMessage, /"recheckClauses":\[1\]/);

  // The reviewer re-decides clause 1 after the correction; the new decision is
  // a later journal event and clears the re-review worklist.
  const rereview = {...reviews[0]!, note: '已按 MAT-CORR-02 复核所引片段'} as RecordInput;
  await appendFile(wire, capture(numbered([rereview], earlyRecords.length + 2)));

  const recheckFinal = cli(['recheck', wire, sources]);
  assert.equal((recheckFinal.worklist as unknown[]).length, 0);
  const clauseOne = (recheckFinal.drafts as {claims: {ordinal: number; status: string}[]}[])[0]!.claims[0]!;
  assert.equal(clauseOne.status, 'rechecked');

  const issuedFinal = cli(['issue', wire, sources, finalPacket, '--chunk', '13']);
  const finalVerify = cli(['verify', wire, sources, finalPacket, '--chunk', '17']);
  assert.equal(finalVerify.packetSha256, issuedFinal.packetSha256);
  const savedFinal = JSON.parse(await readFile(finalPacket, 'utf8')) as {
    revision: number; claims: {recheck: {status: string}; statement: {claim: {ordinal: number}}}[];
    corrections: {correction: string}[];
  };
  assert.equal(savedFinal.revision, 1);
  assert.equal(savedFinal.corrections.length, 2);
  assert.equal(savedFinal.claims[0]!.recheck.status, 'rechecked');
  assert.equal(savedFinal.claims[1]!.recheck.status, 'unaffected');

  // locate still shows the segment originally cited and the current reason.
  const located = cli(['locate', wire, sources, '--revision', '1', '--clause', '1', '--chunk', '5']);
  const citations = located.citations as {evidence: {quote: string}}[];
  assert.equal(citations[0]!.evidence.quote, '记日');
  const locateRecheck = located.recheck as {citations: {current: {quote: string}}[]};
  assert.equal(locateRecheck.citations[0]!.current.quote, '来件');

  // The old packet remains replayable against the fully grown capture.
  const oldAgain = cli(['verify', wire, sources, earlyPacket, '--chunk', '1']);
  assert.equal(oldAgain.verified, true);
  assert.equal(oldAgain.packetSha256, issuedEarly.packetSha256);

  console.log(JSON.stringify({
    committee: 'sample-corrections',
    corrections: 2,
    pendingWorklistAtCorrection: worklist.length,
    blockedCode: blocked.code,
    finalStatus: clauseOne.status,
    oldPacketReplay: oldAgain.verified,
    finalPacketVerified: finalVerify.verified,
  }));
} finally {
  await rm(dir, {recursive: true, force: true});
}
