import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeFrame } from '../src/capture/frame.js';
import { atomicNewFile, readJournal } from '../src/io/files.js';
import { catalog, cli, draft, fullReview, hasCode, numbered, openEvent, sourcePack } from './support.js';

async function fixtures(dir: string) {
  const sources = join(dir,'sources.json');
  const list = join(dir,'events.jsonl');
  const raw = join(dir,'capture.rvw');
  const packet = join(dir,'packet.json');
  const initial = [openEvent(),...draft()];
  const withReviews = [...initial,...fullReview(initial)];
  await writeFile(sources,JSON.stringify(sourcePack));
  await writeFile(list,numbered(withReviews).map(row=>JSON.stringify(row)).join('\n')+'\n');
  return {sources,list,raw,packet,last:withReviews.length};
}

test('CLI operates on journal files and verifies the exact prior cutoff after continuation', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-cli-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const f = await fixtures(dir);
  const encoded = cli(['encode',f.list,f.raw]);
  assert.equal(encoded.frames,f.last);
  const report = cli(['inspect',f.raw,f.sources,'--chunk','1']);
  assert.equal(report.lastSequence,f.last);
  const found = cli(['locate',f.raw,f.sources,'--revision','1','--clause','1','--chunk','5']);
  assert.equal(found.topic,'rule');
  assert.equal(found.statement,'需先核对来件日');
  const issued = cli(['issue',f.raw,f.sources,f.packet,'--chunk','13']);
  const more = encodeFrame({type:'close',seq:f.last+1,reason:'清点完成'});
  await appendFile(f.raw,more.subarray(0,-1));
  const partial = cli(['inspect',f.raw,f.sources,'--chunk','2']);
  assert.equal((partial.framing as {partialBytes:number}).partialBytes,more.length-1);
  assert.equal(cli(['issue',f.raw,f.sources,join(dir,'blocked.json')],1).code,'truncated');
  const replay = cli(['verify',f.raw,f.sources,f.packet,'--chunk','17']);
  assert.deepEqual(replay,{verified:true,revision:1,packetSha256:issued.packetSha256});
  await appendFile(f.raw,more.subarray(-1));
  assert.equal(cli(['inspect',f.raw,f.sources]).status,'closed');
  assert.equal(cli(['verify',f.raw,f.sources,f.packet]).verified,true);
});

test('packet and capture outputs never overwrite a prior user file', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-output-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const f = await fixtures(dir);
  await writeFile(f.raw,'existing capture');
  const failure = cli(['encode',f.list,f.raw],1);
  assert.equal(failure.code,'output-exists');
  assert.equal(await readFile(f.raw,'utf8'),'existing capture');
  const fresh = join(dir,'new.rvw');
  cli(['encode',f.list,fresh]);
  await writeFile(f.packet,'existing packet');
  assert.equal(cli(['issue',fresh,f.sources,f.packet],1).code,'output-exists');
  assert.equal(await readFile(f.packet,'utf8'),'existing packet');
  assert.equal((await readdir(dir)).some(name=>name.endsWith('.tmp')),false);
});

test('concurrent new-file publication picks one complete value and leaves no temporary files', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-atomic-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path = join(dir,'packet.json');
  const values = ['甲'.repeat(10000),'乙'.repeat(10000)];
  const result = await Promise.allSettled(values.map(value=>atomicNewFile(path,value)));
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  const at = result.findIndex(r=>r.status==='fulfilled');
  const failed = result[1-at]!;
  assert.equal(failed.status,'rejected');
  if (failed.status==='rejected') assert.equal(hasCode('output-exists')(failed.reason),true);
  assert.equal(await readFile(path,'utf8'),values[at]);
  assert.deepEqual(await readdir(dir),['packet.json']);
});

test('invalid input arguments and a damaged event file do not leave captures', async t => {
  const dir = await mkdtemp(join(tmpdir(),'review-invalid-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const f = await fixtures(dir);
  await appendFile(f.list,'{"seq":98,"seq":99}\n');
  assert.equal(cli(['encode',f.list,f.raw],1).code,'json');
  await assert.rejects(stat(f.raw),{code:'ENOENT'});
  assert.equal(cli(['locate',f.raw,f.sources,'--clause','1'],2).code,'usage');
  assert.equal(cli(['compare',f.raw,f.sources,'--before','1'],2).code,'usage');
  assert.equal(cli(['inspect',f.raw,f.sources,'--chunk','1','--chunk','2'],2).code,'usage');
  await assert.rejects(readJournal(f.list,catalog(),{chunkSize:1,prefix:1_000_000}),hasCode('input-prefix'));
});
