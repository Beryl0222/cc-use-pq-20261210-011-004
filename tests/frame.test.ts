import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, encodeFrame, type Frame, FrameReader, PAYLOAD_LIMIT, wrapPayload } from '../src/capture/frame.js';
import { parseJson } from '../src/common/json.js';
import { hasCode } from './support.js';

test('all two-chunk cuts preserve record bytes, order and positions', () => {
  const records = [{body:'汉A📌',seq:1},['下一段',true],{body:'}\\\\',seq:3}];
  const encoded = records.map(encodeFrame);
  const wire = Buffer.concat(encoded);
  for (let split = 0; split <= wire.length; split++) {
    const frames: Frame[] = [];
    const scanner = new FrameReader(frame => frames.push(frame));
    scanner.push(wire.subarray(0,split));
    scanner.push(wire.subarray(split));
    const ended = scanner.finish();
    assert.equal(frames.length,records.length,'split ' + split);
    assert.deepEqual(frames.map(f => JSON.parse(JSON.stringify(f.value))),records);
    let offset = 0;
    for (const [index,frame] of frames.entries()) {
      assert.equal(frame.start,offset);
      assert.equal(frame.end,offset + encoded[index]!.length);
      assert.deepEqual(frame.raw,encoded[index]);
      offset = frame.end;
    }
    assert.deepEqual(ended,{nextOffset:wire.length,partialBytes:0,expectedBytes:12,phase:'header'});
  }
});

test('one-byte reads do not alias reusable input', () => {
  const wire = encodeFrame({body:'切开四字节字符🧾'});
  const scratch = Buffer.alloc(1);
  const frames: Frame[] = [];
  const scanner = new FrameReader(frame => frames.push(frame));
  for (const value of wire) {
    scratch[0] = value;
    scanner.push(scratch);
  }
  scanner.finish();
  scratch[0] = 255;
  assert.equal(frames.length,1);
  assert.deepEqual(frames[0]!.raw,wire);
  assert.equal((frames[0]!.value as {body:string}).body,'切开四字节字符🧾');
});

test('an incomplete second header leaves the first frame committed', () => {
  const first = encodeFrame({seq:1});
  const next = encodeFrame({seq:2});
  const frames: Frame[] = [];
  const scanner = new FrameReader(frame => frames.push(frame));
  scanner.push(Buffer.concat([first,next.subarray(0,3)]));
  assert.deepEqual(scanner.finish(true),{nextOffset:first.length,partialBytes:3,expectedBytes:12,phase:'header'});
  assert.equal(frames.length,1);
  assert.deepEqual(frames[0]!.raw,first);
  assert.throws(() => scanner.push(next),hasCode('reader-closed'));
});

test('exact frame payload limit passes while a declared overage is rejected at the header', () => {
  const bytes = Buffer.from('"' + 'x'.repeat(PAYLOAD_LIMIT-2) + '"');
  const frame = wrapPayload(bytes);
  const scanner = new FrameReader(entry => assert.equal((entry.value as string).length,PAYLOAD_LIMIT-2));
  scanner.push(frame.subarray(0,12));
  assert.deepEqual(scanner.progress(),{nextOffset:0,partialBytes:12,expectedBytes:frame.length,phase:'payload'});
  scanner.push(frame.subarray(12));
  assert.equal(scanner.finish().nextOffset,frame.length);
  const oversized = Buffer.from(frame.subarray(0,12));
  oversized.writeUInt32BE(PAYLOAD_LIMIT+1,4);
  const invalid = new FrameReader(() => assert.fail('oversized frame delivered'));
  assert.throws(() => invalid.push(oversized),hasCode('frame-size',0));
  assert.throws(() => wrapPayload(Buffer.alloc(PAYLOAD_LIMIT+1)),hasCode('frame-size'));
});

test('the ordinary finish path rejects a partial payload', () => {
  const raw = encodeFrame({body:'剩余字节没有到'});
  const scanner = new FrameReader(() => assert.fail('partial frame delivered'));
  scanner.push(raw.subarray(0,-2));
  assert.equal(scanner.progress().partialBytes,raw.length-2);
  assert.equal(scanner.progress().expectedBytes,raw.length);
  assert.throws(() => scanner.finish(),hasCode('truncated',0));
  assert.throws(() => scanner.finish(true),hasCode('reader-closed'));
});

test('bad CRC terminates the reader with the last verified boundary intact', () => {
  const first = encodeFrame({seq:1});
  const second = encodeFrame({seq:2});
  second[second.length-1] = 0;
  const last = encodeFrame({seq:3});
  const seen: number[] = [];
  const scanner = new FrameReader(f => seen.push((f.value as {seq:number}).seq));
  assert.throws(() => scanner.push(Buffer.concat([first,second,last])),hasCode('frame-crc',first.length));
  assert.deepEqual(seen,[1]);
  assert.equal(scanner.progress().nextOffset,first.length);
  assert.throws(() => scanner.push(last),hasCode('reader-closed'));
});

test('frame marker mismatch gives an absolute byte offset', () => {
  const valid = encodeFrame(null);
  const reader = new FrameReader(() => undefined);
  reader.push(valid);
  reader.push(Buffer.from('RV'));
  assert.throws(() => reader.push(Buffer.from('?')),hasCode('frame-magic',valid.length+2));
});

test('valid CRC cannot make invalid UTF-8 or trailing JSON admissible', () => {
  const badUtf8 = wrapPayload(Buffer.from([0x22,0xf0,0x9f,0x22]));
  const extra = wrapPayload(Buffer.from('{"ok":true}{}'));
  for (const [raw,code] of [[badUtf8,'utf8'],[extra,'json']] as const) {
    const scanner = new FrameReader(() => assert.fail('damaged payload delivered'));
    assert.throws(() => scanner.push(raw),hasCode(code,0));
    assert.equal(scanner.progress().nextOffset,0);
  }
});

test('payload JSON rejects decoded duplicate keys before the ledger sees an event', () => {
  const raw = wrapPayload(Buffer.from('{"seq":1,"\\u0073eq":2}'));
  const scanner = new FrameReader(() => assert.fail('duplicate member reached ledger'));
  assert.throws(() => scanner.push(raw),hasCode('json',0));
  const value = parseJson('{"__proto__":{"yes":true},"other":[1,-3,0.1,true,false,null]}') as Record<string,unknown>;
  assert.equal(Object.getPrototypeOf(value),null);
  assert.equal(Object.hasOwn(value,'__proto__'),true);
});

test('JSON nesting limits and failure cases have deterministic results', () => {
  const strings = ['[1,]','{"a":1,}','{"a":1 "b":2}','[0e]','"not closed','[1e400]','01','{"a":{"a":1,"a":2}}'];
  for (const value of strings) assert.throws(() => parseJson(value),hasCode('json'),value);
  const nesting = 35;
  assert.throws(() => parseJson('['.repeat(nesting) + '0' + ']'.repeat(nesting)),hasCode('json'));
  assert.deepEqual(parseJson('['.repeat(3) + '0' + ']'.repeat(3)),[[[0]]]);
  assert.equal(crc32(Buffer.from('123456789')),0xcbf43926);
});
