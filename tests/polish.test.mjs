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
// 항목 순서: 1 요약, 2 제목, 3 본문, 4 맥락, 5 인용 풀이, 6 한계, 7 질문('왜 저장했나'는 원문으로 확인할 수 없어 고치지 않는다)

test('confusing items are replaced and missing terms are added once', async () => {
  reply({ fixes: [{ n: 1, why: '비교 대상', text: '에이전트의 시험 통과율이 52%에서 79%로 올랐다.' }, { n: 3, why: '', text: '에이전트가 과제를 통과한 비율이 52%에서 79%로 올랐다.' }], terms: [{ group: 2, term: '통과율', text: '맡긴 과제 가운데 성공한 비율이다. (추정)' }, { group: 2, term: '에이 전트', text: '겹치는 풀이다.' }, { group: 1, term: '요약용', text: '요약에는 용어 칸이 없다.' }, { group: 9, term: 'x', text: 'y다.' }] });
  const v = make();
  const r = await polishReduced('t', RAW, RAW, v);
  assert.deepEqual([r.fixed, r.kept, r.provider], [2, 0, 'agy']);
  assert.match(v.summary[0], /52%에서/);
  assert.match(v.claims[0].body, /과제를 통과한/);
  assert.deepEqual(v.claims[0].terms.map((t) => t.term), ['에이전트', '통과율']);
});

test('a rewrite that invents a number, turns polite, drops (추정) or breaks the title keeps the original', async () => {
  reply({ fixes: [{ n: 1, text: '통과율이 91%로 올랐다.' }, { n: 2, text: '통과율 상승' }, { n: 3, text: '통과율이 올랐습니다.' }, { n: 4, text: '연구진이 에이전트 40개를 시험했다. (추정)' }, { n: 5, text: '가'.repeat(130) + '다.' }, { n: 6, text: '다른 과제에서는 다르다.' }, { n: 99, text: '없는 항목이다.' }, { n: 7, text: { a: 1 } }], terms: 'none' });
  const v = make();
  const r = await polishReduced('t', RAW, RAW, v);
  assert.equal(r.fixed, 0);
  assert.equal(r.provider, undefined);
  assert.deepEqual(v, make());
});

test('a body rewrite that starts talking about the author keeps the original', async () => {
  reply({ fixes: [{ n: 3, text: '글쓴이는 통과율이 79%로 올랐다고 말한다.' }] });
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

// ---------------- 고친 뒤의 검수 ----------------
const RAW2 = 'The team tested 40 agents on repair tasks. Pass rate rose from 52 to 79 percent after the change. '.repeat(20);
const DRAFT = '에이전트 40개를 시험한 글이다.';
const claim = { title: '에이전트의 과제 통과율이 52%에서 79%로 올랐다', body: '연구진이 에이전트 40개를 시험했더니 통과율이 52%에서 79%로 올랐다.', context: '연구진이 에이전트 40개에게 수리 과제를 맡긴 시험의 결과다.', evidence: '데이터', quotes: [{ text: 'Pass rate rose from 52 to 79 percent', gloss: '통과율이 52%에서 79%로 올랐다는 뜻이다.' }], limits: [], question: '왜 올랐는가?' };
const explained = { summary: [DRAFT], concepts: [], flow: [{ heading: '시험', text: '연구진은 에이전트 40개를 시험했다.' }], evidence: [{ quote: 'Pass rate rose from 52 to 79 percent', gloss: '통과율이 올랐다.' }], implications: [] };
/**
 * agy와 claude를 흉내 낸다. down에 든 쪽은 그 방식으로 실패한다.
 * agy의 neon 모델은 읽어 보고 고치기와 검수를, 나머지는 쓰기를 맡는다. judge는 검수에서 거절할 말이다.
 */
const models = ({ down = {}, reject = '', terms = [], neonJudges = true } = {}) => {
  const body = (name) => `#!${process.execPath}
let p='';process.stdin.on('data',d=>p+=d).on('error',()=>{}).on('end',()=>{p+=process.argv.join(' ');
const down=${JSON.stringify(down[name] || '')};const neon=process.argv.join(' ').includes('neon');
if(down&&!neon){process.stdout.write(down);process.exit(1)}
const say=(v)=>process.stdout.write(JSON.stringify(v));
if(p.includes('까다로운 첫 독자'))return say({fixes:[{n:1,text:'고친 요약이다.'}],terms:[]});
if(p.includes('저장소의 검수자입니다')){
  if(neon&&!${neonJudges})return process.stdout.write('{"error":"검수 응답 아님"}');
  const part=p.split('## 검수할 문장')[1].split('## 원문:')[0];
  return say({notes:part.split('### 노트 ').slice(1).map((b,i)=>({note:i+1,sentences:[...b.matchAll(/^(\\d+)\\. (.*)$/gm)].map((m)=>{const ok=!${JSON.stringify(reject)}||!m[2].includes(${JSON.stringify(reject)});return {n:Number(m[1]),supported:ok,scope:'match',quote:ok?'Pass rate rose from 52 to 79 percent':'',reason:ok?'':'없음'}})}))});
}
if(p.includes('"flow"'))return say(${JSON.stringify(explained)});
say({title:'시험 결과',summary:[${JSON.stringify(DRAFT)}],why_saved:'참고하려고 저장했다.',quotes:[],tags:['x'],claims:[${JSON.stringify({ ...claim, terms })}]});});`;
  for (const name of ['agy', 'claude']) fs.writeFileSync(path.join(bin, name), body(name), { mode: 0o755 });
};
const { distill } = await import('../src/stages/process.ts');
const { explain } = await import('../src/stages/explain.ts');
const { config } = await import('../src/config.ts');
const setup = (o) => {
  models(o);
  Object.assign(config.limits, { polishOnDistill: true, reviewOnDistill: true });
  config.llm.polish = ['agy:gemini-4-neon-medium'];
  config.llm.review = ['claude', 'agy:gemini-4-neon-medium'];
};

test('when the polished text cannot be reviewed for any reason, the draft is reviewed by the polisher instead', async () => {
  const cases = {
    limit: [['agy'], { claude: 'usage limit reached' }],
    outage: [['agy'], { claude: 'not logged in' }],
    'claude wrote it': [['claude'], {}],
  };
  for (const [name, [order, down]] of Object.entries(cases)) {
    setup({ down });
    // 재증류(strict)도 실패하지 않아야 한다
    const r = await distill({ title: 't' }, RAW2, true, order, true);
    assert.equal(r.value.summary[0], DRAFT, name);
    assert.equal(r.provider, order[0], name);
    assert.equal(r.value.claims[0].reviewed, 'agy:gemini-4-neon-medium', name);
    const e = await explain({ title: 't' }, RAW2, { order });
    assert.deepEqual([e.value.summary[0], e.value.reviewed, e.provider], [DRAFT, 'agy:gemini-4-neon-medium', order[0]], name);
  }
});

test('when nobody can review, the unreviewed polished text is not what gets written', async () => {
  setup({ down: { claude: 'usage limit reached' }, neonJudges: false });
  const r = await distill({ title: 't' }, RAW2, true, ['agy']);
  assert.equal(r.value.summary[0], DRAFT);
  assert.equal(r.provider, 'agy');
  assert.equal(r.value.claims[0].reviewed, undefined);
});

test('a glossary entry the original does not support is marked (추정) before the note is stamped reviewed', async () => {
  setup({ reject: '성공한', terms: [{ term: '통과율', text: '맡긴 과제 가운데 성공한 비율이다.' }, { term: '에이전트', text: '수리 과제를 맡은 프로그램이다.' }, { term: '점수', text: '512점이 만점인 값이다.' }] });
  const r = await distill({ title: 't' }, RAW2, true, ['agy']);
  assert.equal(r.value.claims[0].reviewed, 'claude');
  assert.equal(r.value.claims[0].body, claim.body, 'a glossary verdict does not touch the body');
  assert.deepEqual(r.value.claims[0].terms.map((t) => t.text), ['맡긴 과제 가운데 성공한 비율이다. (추정)', '수리 과제를 맡은 프로그램이다.', '512점이 만점인 값이다. (추정)']);
});

// ---------------- 검수가 보지 않던 항목(요약·맥락·인용 풀이·한계) ----------------
test('adding only a glossary entry still makes the model an author, and why_saved is never offered', async () => {
  reply({ fixes: [], terms: [{ group: 2, term: '통과율', text: '맡긴 과제 가운데 성공한 비율이다. (추정)' }] });
  const r = await polishReduced('t', RAW, RAW, make());
  assert.deepEqual([r.fixed, r.provider], [0, config.llm.polish[0]]);
  reply({ fixes: Array.from({ length: 9 }, (_, i) => ({ n: i + 1, text: '통과율이 올랐다.' })), terms: [] });
  const v = make();
  await polishReduced('t', RAW, RAW, v);
  assert.equal(v.why_saved, '참고');
});

test('fixing one style problem does not make room for a new one', async () => {
  reply({ fixes: [{ n: 2, text: '에이전트 통과율이 79%로 올랐다' }, { n: 3, text: '글쓴이는 통과율이 79%로 올랐다고 말한다.' }], terms: [] });
  const v = make();
  v.claims[0].title = '에이전트 통과율의 상승입니다'; // 처음부터 있던 위반
  await polishReduced('t', RAW, RAW, v);
  assert.equal(v.claims[0].title, '에이전트 통과율이 79%로 올랐다');
  assert.equal(v.claims[0].body, make().claims[0].body);
});

test('splitting one of two long sentences is accepted', async () => {
  const long = `${'통과율을 다시 재는 일은 '.repeat(12)}어렵다.`;
  reply({ fixes: [{ n: 3, text: '통과율이 79%로 올랐다. 다시 재는 일은 어렵다.' }], terms: [] });
  const v = make();
  v.claims[0].body = `통과율이 올랐다. ${long}`;
  v.claims[0].context = `연구진이 시험했다. ${long.replace('통과율', '점수')}`;
  assert.equal((await polishReduced('t', RAW, RAW, v)).fixed, 1);
  assert.match(v.claims[0].body, /^통과율이 79%로/);
});

test('polished side text the original does not support goes back to the draft, the rest of the review stands', async () => {
  setup({ reject: '고친 요약' });
  const r = await distill({ title: 't' }, RAW2, true, ['agy']);
  assert.equal(r.value.summary[0], DRAFT);
  assert.equal(r.value.claims[0].reviewed, 'claude');
  assert.equal(r.value.claims[0].body, claim.body);
  setup();
  assert.equal((await distill({ title: 't' }, RAW2, true, ['agy'])).value.summary[0], '고친 요약이다.');
});

test('a light text has its polished summary reviewed too, and keeps the draft when nobody can', async () => {
  setup();
  assert.equal((await distill({ title: 't' }, RAW2, false, ['agy'])).value.summary[0], '고친 요약이다.');
  setup({ reject: '고친 요약' });
  assert.equal((await distill({ title: 't' }, RAW2, false, ['agy'])).value.summary[0], DRAFT);
  setup({ down: { claude: 'usage limit reached' }, neonJudges: false });
  const r = await distill({ title: 't' }, RAW2, false, ['agy']);
  assert.deepEqual([r.value.summary[0], r.provider], [DRAFT, 'agy']);
});

test('when the writer also polished and nobody else can review, the draft is what remains', async () => {
  setup({ down: { claude: 'not logged in' } });
  const neon = 'agy:gemini-4-neon-medium';
  const r = await distill({ title: 't' }, RAW2, true, [neon]);
  assert.deepEqual([r.value.summary[0], r.value.claims[0].reviewed, r.provider], [DRAFT, undefined, neon]);
  await assert.rejects(distill({ title: 't' }, RAW2, true, [neon], true));
  await assert.rejects(explain({ title: 't' }, RAW2, { order: [neon] }));
});
