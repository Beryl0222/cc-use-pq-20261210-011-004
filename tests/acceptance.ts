import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, draft, fullReview, numbered, openEvent, sourcePack, validText } from './support.js';

const dir = await mkdtemp(join(tmpdir(),'reply-review-acceptance-'));
try {
  const sources = join(dir,'catalog.json');
  const events = join(dir,'case.jsonl');
  const wire = join(dir,'journal.rvw');
  const packet = join(dir,'desk.packet.json');
  await writeFile(sources,JSON.stringify(sourcePack));
  const oldText = validText.replace('intake@1','intake@2');
  const first = [openEvent(),...draft(oldText,1),];
  const [returned] = fullReview(first,1,'return');
  const second = [...first,returned!,...draft(validText,2,validText.indexOf('@')+2)];
  await writeFile(events,numbered([...second,...fullReview(second,2)]).map(row=>JSON.stringify(row)).join('\n')+'\n');

  cli(['encode',events,wire]);
  const byteByByte = cli(['inspect',wire,sources,'--chunk','1']);
  const ordinary = cli(['inspect',wire,sources,'--chunk','512']);
  assert.deepEqual(byteByByte,ordinary);
  const difference = cli(['compare',wire,sources,'--before','1','--after','2']);
  const result = difference.claims as {topic:string;evidenceChanged:boolean}[];
  assert.equal(result.find(entry=>entry.topic==='rule')?.evidenceChanged,true);
  assert.equal(cli(['issue',wire,sources,join(dir,'old.packet.json'),'--revision','1'],1).code,'packet-blocked');
  const proof = cli(['locate',wire,sources,'--revision','2','--clause','1']);
  const citations = proof.citations as {wire:unknown[];evidence:{quote:string}}[];
  assert.equal(citations[0]!.wire.length,2);
  assert.equal(citations[0]!.evidence.quote,'记日');

  const issued = cli(['issue',wire,sources,packet,'--revision','2']);
  await appendFile(wire,Buffer.from('RV'));
  const verified = cli(['verify',wire,sources,packet,'--chunk','17']);
  assert.equal(verified.packetSha256,issued.packetSha256);
  assert.equal(verified.verified,true);
  const saved = JSON.parse(await readFile(packet,'utf8')) as {revision:number; claims:unknown[]};
  assert.equal(saved.revision,2);
  assert.equal(saved.claims.length,3);
  console.log(JSON.stringify({committee:'sample',revision:saved.revision,verified:verified.verified,
    earlierEditionBlocked:true,referenceSpans:citations[0]!.wire.length,oldPrefixReadable:true}));
} finally {
  await rm(dir,{recursive:true,force:true});
}
