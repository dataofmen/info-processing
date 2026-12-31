// 읽어 보고 고치기(D32): 고친 문장이 규칙에 맞을 때만 쓰고, 어떤 실패에도 처음 쓴 노트를 잃지 않는다
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-'));
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
Object.assign(process.env, {
  KNOWLEDGE_DIR: path.join(root, 'k'), STATE_DIR: path.join(root, 's'), ASSETS_DIR: path.join(root, 'a'), INDEX_DB: path.join(root, 'i.db'), QUEUE_DIR: path.join(root, 'q'),
  TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', LLM_POLISH_ORDER: 'agy', PATH: `${bin}:${process.env.PATH}`,
});
const { cutSentences } = await import('../src/explain.ts');
const { polishReduced, polishExplained } = await import('../src/stages/polish.ts');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const reply = (v) => {
  fs.writeFileSync(path.join(root, 'out.json'), typeof v === 'string' ? v : JSON.stringify(v));
  fs.writeFileSync(path.join(bin, 'agy'), `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(root, 'out.json'))},'utf8')));process.stdin.on('error',()=>{});\n`, { mode: 0o755 });
};
const RAW = 'The team tested 40 agents. Pass rate rose from 52 to 79 percent.';
const make = () => ({
  summary: ['통과율이 올랐다.'],
  why_saved: '참고',
  claims: [{ title: '에이전트 통과율이 52%에서 79%로 올랐다', body: '통과율이 79%로 올랐다.', context: '연구진이 에이전트 40개를 시험한 결과다.', quotes: [{ text: 'Pass rate rose', gloss: '통과율 상승' }], limits: ['다른 과제에서는 다를 수 있다. (추정)'], question: '왜 올랐는가?', terms: [{ term: '에이전트', text: '스스로 일하는 프로그램이다.' }] }],
});
// 항목 순서: 1 요약, 2 왜 저장했나, 3 제목, 4 본문, 5 맥락, 6 인용 풀이, 7 한계, 8 질문

test('confusing items are replaced and missing terms are added once', async () => {
  reply({ fixes: [{ n: 1, why: '비교 대상', text: '에이전트의 시험 통과율이 52%에서 79%로 올랐다.' }, { n: 4, why: '', text: '에이전트가 과제를 통과한 비율이 52%에서 79%로 올랐다.' }], terms: [{ group: 2, term: '통과율', text: '맡긴 과제 가운데 성공한 비율이다. (추정)' }, { group: 2, term: '에이 전트', text: '겹치는 풀이다.' }, { group: 1, term: '요약용', text: '요약에는 용어 칸이 없다.' }, { group: 9, term: 'x', text: 'y다.' }] });
  const v = make();
  const r = await polishReduced('t', RAW, RAW, v);
  assert.deepEqual([r.fixed, r.kept, r.provider], [2, 0, 'agy']);
  assert.match(v.summary[0], /52%에서/);
  assert.match(v.claims[0].body, /과제를 통과한/);
  assert.deepEqual(v.claims[0].terms.map((t) => t.term), ['에이전트', '통과율']);
});

test('a rewrite that invents a number, turns polite, drops (추정) or breaks the title keeps the original', async () => {
  reply({ fixes: [{ n: 1, text: '통과율이 91%로 올랐다.' }, { n: 3, text: '통과율 상승' }, { n: 4, text: '통과율이 올랐습니다.' }, { n: 5, text: '연구진이 에이전트 40개를 시험했다. (추정)' }, { n: 6, text: '가'.repeat(130) + '다.' }, { n: 7, text: '다른 과제에서는 다르다.' }, { n: 99, text: '없는 항목이다.' }, { n: 8, text: { a: 1 } }], terms: 'none' });
  const v = make();
  const r = await polishReduced('t', RAW, RAW, v);
  assert.equal(r.fixed, 0);
  assert.equal(r.provider, undefined);
  assert.deepEqual(v, make());
});

test('a body rewrite that starts talking about the author keeps the original', async () => {
  reply({ fixes: [{ n: 4, text: '글쓴이는 통과율이 79%로 올랐다고 말한다.' }] });
  const v = make();
  assert.equal((await polishReduced('t', RAW, RAW, v)).kept, 1);
  assert.deepEqual(v, make());
});

test('model failure never loses the note', async () => {
  for (const bad of ['not json', { fixes: 'x' }, 'usage limit reached']) {
    reply(bad);
    const v = make();
    assert.equal((await polishReduced('t', RAW, RAW, v)).fixed, 0);
    assert.deepEqual(v, make());
  }
});

test('explainer prose is polished in place, quotes stay verbatim', async () => {
  const v = { summary: ['올랐다.'], flow: [{ heading: '결과', text: '비율이 올랐다.' }], concepts: [], evidence: [{ text: 'Pass rate rose', gloss: '상승이다.' }], implications: ['쓸 만하다. (추정)'], dropped: 0, lint: [], covered: 0, total: 0 };
  reply({ fixes: [{ n: 1, text: '에이전트의 통과율이 올랐다.' }, { n: 2, text: '통과율이 52%에서 79%로 올랐다.' }, { n: 4, text: '다른 팀도 써 볼 만하다. (추정)' }], terms: [{ group: 1, term: '통과율', text: '성공한 과제의 비율이다.' }] });
  assert.equal((await polishExplained('t', RAW, RAW, v)).fixed, 3);
  assert.equal(v.evidence[0].text, 'Pass rate rose');
  assert.match(v.implications[0], /\(추정\)$/);
  assert.equal(v.concepts[0].term, '통과율');
});

test('a concept whose defining first sentence is cut disappears instead of leaving an orphan', () => {
  const v = { summary: [], flow: [], concepts: [{ term: '웨이퍼', text: '둥근 실리콘 원판이다. 이 원판 위에 회로를 새긴다. (추정)' }, { term: '통과율', text: '성공한 과제의 비율이다. 높을수록 좋다.' }], evidence: [], implications: [], dropped: 0, lint: [], covered: 0, total: 0 };
  assert.deepEqual(cutSentences(v, new Set([0])).concepts.map((c) => c.term), ['통과율']);
  assert.equal(cutSentences(v, new Set()).concepts.length, 2);
});

test('when only the polisher could review and the others are limited, the draft is reviewed instead of waiting', async () => {
  const { distill } = await import('../src/stages/process.ts');
  const { config } = await import('../src/config.ts');
  const RAW2 = 'The team tested 40 agents on repair tasks. Pass rate rose from 52 to 79 percent after the change. '.repeat(20);
  const claim = { title: '에이전트의 과제 통과율이 52%에서 79%로 올랐다', body: '연구진이 에이전트 40개를 시험했더니 통과율이 52%에서 79%로 올랐다.', context: '연구진이 에이전트 40개에게 수리 과제를 맡긴 시험의 결과다.', evidence: '데이터', quotes: [{ text: 'Pass rate rose from 52 to 79 percent', gloss: '통과율이 52%에서 79%로 올랐다는 뜻이다.' }], limits: [], question: '왜 올랐는가?' };
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('usage limit reached');process.exit(1)});\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'agy'), `#!${process.execPath}
let p='';process.stdin.on('data',d=>p+=d).on('end',()=>{p+=process.argv.join(' ');
if(p.includes('까다로운 첫 독자'))return process.stdout.write(JSON.stringify({fixes:[{n:1,text:'고친 요약이다.'}],terms:[]}));
if(process.argv.join(' ').includes('neon'))return process.stdout.write('{"error":"검수 응답 아님"}');
process.stdout.write(JSON.stringify({title:'시험 결과',summary:['에이전트 40개를 시험한 글이다.'],why_saved:'참고하려고 저장했다.',quotes:[],tags:['x'],claims:[${JSON.stringify(claim)}]}))});`, { mode: 0o755 });
  Object.assign(config.limits, { polishOnDistill: true, reviewOnDistill: true });
  config.llm.polish = ['agy:gemini-4-neon-medium'];
  config.llm.review = ['claude', 'agy:gemini-4-neon-medium'];
  const r = await distill({ title: 't' }, RAW2, true, ['agy']);
  assert.equal(r.value.summary[0], '에이전트 40개를 시험한 글이다.', '고치기 전 글로 돌아간다');
  assert.equal(r.provider, 'agy');
});
