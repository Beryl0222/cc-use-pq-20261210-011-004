import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaimAssessor } from '../src/evidence/assessment.js';
import { EvidenceCatalog } from '../src/evidence/catalog.js';
import { ReplyParser } from '../src/reply/markup.js';
import { catalog, fact, hasCode, laterPolicy, policy, sourcePack, topics } from './support.js';

function finished(body: string, split?: number) {
  const p = new ReplyParser();
  if (split === undefined) p.append(body);
  else {
    p.append(body.slice(0,split));
    p.append(body.slice(split));
  }
  return p.finish();
}

test('a marker, escaped brace and next topic retain state across all scalar cuts', () => {
  const s = 'rule|先核对📌\\{标记\\}{intake@1:0..6}{intake@1:6..10}\nask|补日期\\\\？\n';
  const baseline = finished(s);
  let index = 0;
  for (const character of Array.from(s).concat('')) {
    assert.deepEqual(finished(s,index),baseline,'character boundary ' + index);
    index += character.length;
  }
  const first = baseline[0]!;
  assert.equal(first.text,'先核对📌{标记}');
  assert.equal(baseline[1]!.text,'补日期\\？');
  assert.deepEqual(first.citations.map(ref => [ref.source,ref.from,ref.until]),[['intake',0,6],['intake',6,10]]);
  const bytes = Buffer.from(s);
  for (const [i,ref] of first.citations.entries()) {
    assert.equal(bytes.subarray(ref.markerStart,ref.markerEnd).toString(),
      i === 0 ? '{intake@1:0..6}' : '{intake@1:6..10}');
  }
  assert.equal(bytes.subarray(first.start,first.end).at(-1),10);
  assert.equal(baseline[1]!.end,bytes.length);
});

test('parser progress reports partially received syntax', () => {
  const parser = new ReplyParser();
  parser.append('ru');
  assert.deepEqual(parser.progress(),{state:'topic',bytes:2,clauses:0,lineStart:0});
  parser.append('le|先查{int');
  assert.equal(parser.progress().state,'marker');
  assert.equal(parser.progress().clauses,0);
  parser.append('ake@1:0..6}\nask|把斜线留住\\');
  const pending = parser.progress();
  assert.equal(pending.state,'escape');
  assert.equal(pending.clauses,1);
  assert.throws(() => parser.finish(),hasCode('incomplete-clause'));
  parser.append('\\\n');
  assert.equal(parser.finish()[1]!.text,'把斜线留住\\');
  assert.throws(() => parser.append('ask|下一段\n'),hasCode('draft-ended'));
});

test('malformed references and topic delimiters cannot finish a claim', () => {
  const examples = [
    ['|无主题\n','clause-topic'],
    ['A|大小写\n','clause-topic'],
    ['ask|有未配对的}\n','citation-syntax'],
    ['rule|证据{intake@0:0..6}\n','citation-syntax'],
    ['rule|证据{intake@1:3..3}\n','citation-range'],
    ['rule|证据{intake@1:0...\n','citation-syntax'],
    ['ask|引号\\a\n','clause-escape'],
    ['ask|字中混入\r\n','clause-character'],
    ['ask|只有空格 \udc00\n','clause-character'],
    ['rule| \t{intake@1:0..6}\n','clause-text'],
    ['ask|丢了末尾换行','incomplete-clause'],
    ['','empty-draft'],
  ];
  for (const [input,code] of examples) assert.throws(() => finished(input!),hasCode(code!),input);
});

test('bounded claim state rejects excess text, citations, draft bytes and number of lines', () => {
  const oversized = 'ask|' + '字'.repeat(2050) + '\n';
  assert.throws(() => finished(oversized),hasCode('clause-text'));
  const manyRefs = 'rule|复核' + '{intake@1:0..3}'.repeat(13) + '\n';
  assert.throws(() => finished(manyRefs),hasCode('citation-count'));
  assert.throws(() => finished('ask|核对\n'.repeat(257)),hasCode('clause-count'));
  const longLine = 'ask|' + 'a'.repeat(6130) + 'x'.repeat(15) + '\n';
  assert.throws(() => finished(longLine),hasCode('clause-text'));
  const manyLong = ('ask|' + 'a'.repeat(6000) + '\n').repeat(45);
  assert.throws(() => finished(manyLong),hasCode('draft-size'));
});

test('edition windows are exclusive at expiration and never substitute another edition', () => {
  const first = finished('rule|旧材料{intake@1:0..6}\n')[0]!.citations[0]!;
  const second = finished('rule|新材料{intake@2:0..6}\n')[0]!.citations[0]!;
  const book = catalog();
  const old = book.resolve(first,{caseKey:'sample',asOf:'2026-12-31'});
  assert.equal(old.found,true);
  if (old.found) assert.equal(old.evidence.quote,'记日');
  assert.deepEqual(book.resolve(first,{caseKey:'sample',asOf:'2027-01-01'}),{found:false,issue:'outside-validity'});
  assert.deepEqual(book.resolve(second,{caseKey:'sample',asOf:'2026-12-31'}),{found:false,issue:'outside-validity'});
  const current = book.resolve(second,{caseKey:'sample',asOf:'2027-01-01'});
  if (!current.found) assert.fail('new edition missing');
  assert.equal(current.evidence.quote,'新句');
  assert.notEqual(current.evidence.digest,old.found ? old.evidence.digest : '');
  assert.deepEqual(book.resolve({...second,edition:9},{caseKey:'sample',asOf:'2027-02-01'}),
    {found:false,issue:'unknown-edition'});
});

test('catalog validates identity, authoritative windows and deterministic digest', () => {
  const {format,sources} = sourcePack;
  const reverse = new EvidenceCatalog({format,sources:[...sources].reverse()});
  assert.equal(reverse.digest,catalog().digest);
  assert.notEqual(new EvidenceCatalog({format,sources:[{...policy,body:policy.body+'补'}]}).digest,
    new EvidenceCatalog({format,sources:[policy]}).digest);
  assert.throws(() => new EvidenceCatalog({format,sources:[policy,policy]}),hasCode('source-duplicate'));
  assert.throws(() => new EvidenceCatalog({format,sources:[policy,{...laterPolicy,effective:'2026-12-31'}]}),hasCode('source-overlap'));
  assert.throws(() => new EvidenceCatalog({format,sources:[fact,{...laterPolicy,id:fact.id}]}),hasCode('source-identity'));
  assert.throws(() => new EvidenceCatalog({format,sources:[{...fact,caseKey:null}]}),hasCode('text'));
  assert.throws(() => new EvidenceCatalog({format,sources:[{...policy,caseKey:'sample'}]}),hasCode('source-scope'));
  assert.throws(() => new EvidenceCatalog({format,sources:[{...policy,effective:'2026-02-31'}]}),hasCode('date'));
});

test('an exact UTF-8 span has local bytes and a digest while a split scalar is blocked', () => {
  const claim = finished('rule|三处引文{intake@1:6..10}{intake@1:7..10}{intake@1:0..9999}\n')[0]!;
  const checker = new ClaimAssessor(catalog(),{caseKey:'sample',asOf:'2026-03-10'},topics);
  const res = checker.assess(claim);
  const [one,two,three] = res.references;
  assert.equal(one?.evidence?.quote,'📌');
  assert.equal(one?.evidence?.from,6);
  assert.equal(one?.evidence?.until,10);
  assert.match(one?.evidence?.digest ?? '',/^[0-9a-f]{64}$/);
  assert.equal(two?.evidence,null);
  assert.equal(three?.evidence,null);
  assert.deepEqual(res.issues,[
    {code:'split-scalar',markerStart:two!.marker.markerStart},
    {code:'outside-text',markerStart:three!.marker.markerStart},
  ]);
});

test('claim basis, cross-case records and repeated markers block independent mistakes', () => {
  const checker = new ClaimAssessor(catalog(),{caseKey:'sample',asOf:'2026-03-10'},topics);
  const parsed = finished('context|外案{archive@1:0..6}\nrule|只给事实{receipt@1:0..6}\nask|附了材料{intake@1:0..6}\nextra|没声明\nrule|重复{intake@1:0..6}{intake@1:0..6}\n');
  assert.deepEqual(parsed.map(claim => checker.assess(claim).issues.map(issue=>issue.code)),[
    ['wrong-case','missing-basis'],['missing-basis'],['undeclared-question-evidence'],
    ['undeclared-topic'],['duplicate-reference'],
  ]);
  const question = checker.assess(finished('ask|请补时间？\n')[0]!);
  assert.equal(question.basis,'question');
  assert.equal(question.references.length,0);
  assert.equal(question.issues.length,0);
});
