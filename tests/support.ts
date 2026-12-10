import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { encodeFrame } from '../src/capture/frame.js';
import { FormatError } from '../src/common/value.js';
import { EvidenceCatalog } from '../src/evidence/catalog.js';
import { JournalReader } from '../src/review/journal.js';
import type { JournalEvent, Topic } from '../src/capture/events.js';

type WithoutSeq<T> = T extends unknown ? Omit<T,'seq'> : never;
export type RecordInput = WithoutSeq<JournalEvent>;

export const policy = {
  id:'intake',edition:1,kind:'policy',caseKey:null,title:'审阅前收集日期',
  effective:'2026-01-01',expires:'2027-01-01',body:'记日📌\n请核对来件日期。',
};
export const laterPolicy = {
  ...policy,edition:2,effective:'2027-01-01',expires:null,body:'新句📎\n请补看时间戳。',
};
export const fact = {
  id:'receipt',edition:1,kind:'fact',caseKey:'sample',title:'合成来件',
  effective:'2026-01-01',expires:null,body:'来件日：三月十日。',
};
export const outsideFact = {...fact,id:'archive',caseKey:'elsewhere'};
export const sourcePack = {
  format:'review-sources/1',sources:[policy,laterPolicy,fact,outsideFact],
};

export const topics: Topic[] = [
  {name:'rule',basis:'policy'}, {name:'context',basis:'fact'}, {name:'ask',basis:'question'},
];

export const validText = 'rule|需先核对来件日{intake@1:0..6}\ncontext|已有来件记录{receipt@1:0..9}\nask|能否补充邮寄日期？\n';

export function catalog(): EvidenceCatalog {
  return new EvidenceCatalog(sourcePack);
}

export function openEvent(overrides: Partial<Extract<RecordInput,{type:'open'}>> = {}): RecordInput {
  return {type:'open',caseKey:'sample',asOf:'2026-07-01',topics,...overrides};
}

export function draft(body = validText, revision = 1, startSplit?: number): RecordInput[] {
  const records: RecordInput[] = [{type:'begin',revision,author:'assistant'}];
  const parts = startSplit === undefined ? [body] : [body.slice(0,startSplit),body.slice(startSplit)];
  for (const [index,part] of parts.entries()) records.push({type:'append',revision,part:index+1,body:part});
  records.push({type:'seal',revision});
  return records;
}

export function numbered(records: readonly RecordInput[], after = 0): JournalEvent[] {
  return records.map((data,index) => ({...data,seq:index+after+1}));
}

export function capture(events: readonly JournalEvent[]): Buffer {
  return Buffer.concat(events.map(encodeFrame));
}

export function inspect(bytes: Buffer, width = bytes.length || 1, partial = false) {
  const read = new JournalReader(catalog());
  for (let at = 0; at < bytes.length; at += width) read.append(bytes.subarray(at,at+width));
  return read.finish(partial);
}

export function fullReview(log: readonly RecordInput[], revision = 1, verdict: 'accept'|'return' = 'accept'): RecordInput[] {
  const report = inspect(capture(numbered(log)));
  const selected = report.drafts[revision-1]!;
  return selected.claims.map(({claim}) => ({
    type:'review',revision,clause:claim.ordinal,claimDigest:claim.digest,reviewer:'reader',
    verdict,note:verdict === 'accept' ? '已核对原材料' : '补充适用范围',
  }));
}

export function hasCode(code: string, offset?: number): (error: unknown) => boolean {
  return error => error instanceof FormatError && error.code === code &&
    (offset === undefined || error.at === offset);
}

export function cli(args: string[], expected = 0) {
  const result = spawnSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf8',timeout:6000});
  assert.ifError(result.error);
  assert.equal(result.status,expected,result.stderr || result.stdout);
  if (expected === 0) return JSON.parse(result.stdout) as Record<string,unknown>;
  return JSON.parse(result.stderr) as Record<string,unknown>;
}
