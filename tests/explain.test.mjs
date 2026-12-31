import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// 해설 노트(D26): 원문을 풀어 쓴 별도 노트를 만들고, 출처·원자 노트·주제·원문과 서로 잇는다
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'explain-test-'));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// 가짜 Ollama: 정해 둔 응답을 차례로 돌려주고(없으면 마지막 것을 되풀이) 받은 프롬프트를 모은다
let replies = [];
const prompts = [];
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.url !== '/api/chat') return res.writeHead(404).end('{}');
    prompts.push(JSON.parse(body).messages[0].content);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
  });
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  STATE_DIR: path.join(root, 'state'),
  QUEUE_DIR: path.join(root, 'state', 'queue'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  ASSETS_DIR: path.join(root, 'assets'),
  INDEX_DB: path.join(root, 'index.db'),
  HOST: '127.0.0.1',
  MCP_PORT: String(await freePort()),
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`,
  LLM_REDUCE_ORDER: 'ollama',
  LLM_REDISTILL_ORDER: 'ollama',
  LLM_REFLECT_ORDER: 'ollama',
  // 검수는 쓴 모델과 다른 모델이어야 한다. 가짜 서버 하나가 모델 이름만 다른 요청을 모두 받는다
  LLM_REVIEW_ORDER: 'ollama:reviewer',
  REVIEW_ON_DISTILL: '0', // 검수는 전용 테스트에서만 켠다
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: '',
  EXPLAIN_PER_RUN: '',
  MCP_TOKEN: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const { stringifyDoc, readDoc } = await import('../src/util.ts');
const { verifyAll } = await import('../src/verify.ts');
const Q = await import('../src/queue.ts');
const E = await import('../src/explain.ts');
const EX = await import('../src/stages/explain.ts');
const RD = await import('../src/stages/redistill.ts');
const { runProcess, addExplainer } = await import('../src/stages/process.ts');
const { runReflect } = await import('../src/stages/reflect.ts');
const { buildIndex } = await import('../src/indexer.ts');
const S = await import('../src/query.ts');
const { mcpHttp, DOC_TYPES } = await import('../src/mcp.ts');
const { app } = await import('../src/web/server.ts');
const { doctor } = await import('../src/doctor.ts');

const mcp = mcpHttp();
test.after(() => {
  mcp.close();
  ollama.close();
});

const K = config.knowledgeDir;
const git = (...a) => execFileSync('git', ['-c', 'core.quotepath=false', ...a], { cwd: K, encoding: 'utf8' }).trim();
const put = (rel, s) => {
  fs.mkdirSync(path.dirname(path.join(K, rel)), { recursive: true });
  fs.writeFileSync(path.join(K, rel), s);
};
const read = (rel) => fs.readFileSync(path.join(K, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(K, rel));
const commit = (m) => {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', m);
};

initKnowledge();

const RAW = `# 평가는 실패 읽기에서 시작한다

자동 채점기를 만들기 전에 출력 100개를 직접 읽어야 한다. 실패 유형을 분류하지 않으면
개선할 방향을 알 수 없다. 우리 팀은 [정답률](https://example.com/acc)만 보다가 **회귀**를 석 달 동안 놓쳤다.

<!-- p.2 -->
목록의 1\\. 첫 항목은 형식 오류였다. 원문에는 [[지식 노트]]라는 표기도 있다.`;
const GOOD = '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다';

const claim = (title, over = {}) => ({
  title,
  body: '출력을 직접 읽고 실패를 분류해야 무엇을 고칠지 정할 수 있다. 분류 없이 만든 채점기는 엉뚱한 것을 잰다.',
  context: 'LLM 제품 팀의 평가 담당자가 자기 팀의 회귀 사고를 돌아보며 쓴 글이다.',
  evidence: '경험',
  quotes: [{ text: GOOD }],
  limits: [],
  question: '',
  ...over,
});
const reduced = (claims) => ({ summary: ['요약 한 줄'], why_saved: '평가 방법', quotes: [{ text: '출력 100개를 직접 읽어야 한다' }], tags: ['llm-평가'], claims, no_claims_reason: claims.length ? '' : '주장이 없다' });

const CUT = '정답률만 보다가 회귀를 석 달 동안 놓쳤다고 돌아본다.';
/** 형식을 지킨 해설 하나. 검수 대상 문장은 6개다(요약 2 · 흐름 2 · 개념 풀이 2) */
const explained = (over = {}) => ({
  summary: ['자동 채점기를 만들기 전에 출력을 직접 읽고 실패 유형을 분류해야 한다는 글이다.', '정답률만 보다가 회귀를 놓친 경험을 근거로 든다.'],
  flow: [
    { heading: '출력 100개 읽기', text: '자동 채점기를 만들기 전에 출력 100개를 직접 읽어야 한다고 말한다.' },
    { heading: '놓친 회귀', text: CUT },
  ],
  concepts: [{ term: '실패 유형', text: '출력이 틀리는 방식을 나눈 갈래다. 분류하지 않으면 개선할 방향을 알 수 없다고 한다.' }],
  evidence: [
    { quote: GOOD, gloss: '분류가 먼저인 이유를 밝힌 대목이다.' },
    { quote: '원문 어디에도 없는 지어낸 인용이다', gloss: '이 풀이는 노트에 남지 않는다.' },
  ],
  implications: ['채점기를 만들기 전에 실패 사례부터 모아 볼 만하다(추정)'],
  ...over,
});
const verdicts = (...rows) => ({ notes: [{ note: 1, sentences: rows.map((r, i) => ({ n: i + 1, ...r })) }] });
const ok = { supported: true, quote: GOOD, reason: '' };
const no = { supported: false, quote: '', reason: '원문에 없는 내용' };

let seq = 0;
/** 원문 하나를 커밋하고 대기열에 올린다 */
function enqueue(tier = 'deep', body = `${RAW}\n\n${'가나다라마바사 아자차카타파하. '.repeat(80)}`) {
  const id = `20261201-web-${String(++seq).padStart(8, '0')}`;
  put(`raw/2026/12/${id}.raw.md`, stringifyDoc({ id, title: `글 ${seq}`, source: `https://example.com/${id}`, platform: 'web', word_count: 300 }, body));
  commit(`raw ${id}`);
  Q.save({ id, url: `https://example.com/${id}`, platform: 'web', status: 'triaged', tier, origin: 'cli', attempts: 0, raw: `raw/2026/12/${id}.raw.md`, created_at: '2026-12-01T01:00:00.000Z', updated_at: '', force_deep: tier === 'deep' });
  return id;
}
/** 해설 없이 증류만 된 출처(해설 노트 기능이 생기기 전의 출처) */
async function oldSource(title) {
  const keep = config.limits.explainTiers;
  config.limits.explainTiers = [];
  try {
    const id = enqueue();
    replies = [reduced([claim(title)])];
    assert.equal(await runProcess(), 1);
    return id;
  } finally {
    config.limits.explainTiers = keep;
  }
}
const doc = (rel) => readDoc(path.join(K, rel));
const sourceOf = (id) => doc(`notes/sources/${id}.md`);
const explainerOf = (id) => doc(E.explainerRel(id));
const inOrder = (text, marks) => {
  const at = marks.map((m) => text.indexOf(m));
  return at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]));
};

test('model output is cleaned before it becomes a note: no list marks, no wikilinks, no guesses in the storyline', () => {
  const e = E.normalizeExplained({
    summary: ['- 요약 문장이다. (추정)', '', '## 머리글처럼 쓴 문장이다.'],
    flow: [{ heading: '**단계 이름**.', text: '1. [[다른 노트]]를 가리키는\n문장이다.' }, { heading: '내용 없음', text: '' }],
    concepts: [{ term: '`용어`', text: '일반 지식으로 푼 문장이다(추정)' }, { term: '', text: '이름 없는 개념' }],
    evidence: [{ quote: GOOD, gloss: '풀이다.' }, 'x'],
    implications: ['a', 'b', 'c', 'd'],
  });
  assert.deepEqual(e.summary, ['요약 문장이다.', '머리글처럼 쓴 문장이다.']);
  assert.deepEqual(e.flow, [{ heading: '단계 이름', text: '[다른 노트]를 가리키는 문장이다.' }]);
  assert.deepEqual(e.concepts, [{ term: '용어', text: '일반 지식으로 푼 문장이다(추정)' }], 'a marked guess is allowed in a concept');
  assert.equal(e.implications.length, 3);
  assert.deepEqual(E.lintExplained(e), []);
  assert.match(E.lintExplained(E.normalizeExplained(explained({ summary: ['이 글은 평가를 다룹니다.'] }))).join(), /평서체/);
  // 검수 대상: 요약·흐름·개념 풀이의 문장. (추정) 문장과 시사점·인용 풀이는 해설자의 해석이라 대상이 아니다
  const sentences = E.reviewSentences(E.normalizeExplained(explained({ concepts: [{ term: '실패 유형', text: '출력이 틀리는 방식을 나눈 갈래다. 흔히 오류 분류라고도 부른다(추정).' }] })));
  assert.equal(sentences.length, 5);
  const after = E.normalizeExplained(explained({ concepts: [{ term: '실패 유형', text: '출력이 틀리는 방식을 나눈 갈래다. 흔히 오류 분류라고도 부른다. (추정)' }] }));
  assert.equal(after.concepts[0].text, '출력이 틀리는 방식을 나눈 갈래다. 흔히 오류 분류라고도 부른다(추정).', 'a mark written after the period stays with its sentence');
  assert.equal(E.reviewSentences(after).length, 5);
  assert.ok(sentences.includes('실패 유형: 출력이 틀리는 방식을 나눈 갈래다.'), 'a concept sentence is shown with its term');
  assert.ok(!sentences.some((s) => /추정|모아 볼 만하다|분류가 먼저인/.test(s)));
  // 。로 끝난 표시 없는 문장이 뒤의 (추정) 문장에 묻어 검수를 건너뛰지 않는다
  const mixed = E.normalizeExplained(explained({ concepts: [{ term: '수율', text: '이 방법은 수율을 크게 늘린다。 그래서 결과가 설명될 수 있다(추정).' }] }));
  assert.ok(E.reviewSentences(mixed).includes('수율: 이 방법은 수율을 크게 늘린다。'));
  assert.deepEqual(E.cutSentences(mixed, new Set([4])).concepts, [], 'an explanation that lost its opening sentence no longer says what the term is, so it goes too');
});

let deepId, deepClaim;
test('distilling a deep source also writes an explainer, linked both ways with the source, its claims and the raw text', async () => {
  deepId = enqueue();
  deepClaim = '실패 유형 분류가 자동 채점보다 먼저다';
  prompts.length = 0;
  replies = [reduced([claim(deepClaim)]), explained()];
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 2, 'one call to distill, one to explain');
  assert.match(prompts[1], /해설자/);
  assert.ok(prompts[1].includes(`이미 뽑은 원자 노트:\n- ${deepClaim}`), 'the explainer is told which claims exist so it does not repeat them');

  const name = `${deepId}.explainer`;
  const ex = explainerOf(deepId);
  assert.equal(E.explainerRel(deepId), `notes/explainers/${name}.md`);
  assert.deepEqual(
    { type: ex.data.type, title: ex.data.title, sources: ex.data.sources, source: ex.data.source, raw: ex.data.raw, claims: ex.data.claims, topics: ex.data.topics, tags: ex.data.tags, processed_by: ex.data.processed_by, reflected: ex.data.reflected, explain: ex.data.explain },
    { type: 'explainer', title: '해설: 글 1', sources: [deepId], source: `https://example.com/${deepId}`, raw: `raw/2026/12/${deepId}.raw.md`, claims: [deepClaim], topics: undefined, tags: ['llm-평가'], processed_by: 'ollama', reflected: false, explain: 1 },
  );
  assert.ok(inOrder(ex.body, ['# 해설: 글 1', '## 한눈에 보기', '## 핵심 개념', '## 글의 흐름', '## 근거와 사례', '## 시사점', '## 출처', '## 원자 노트', '## 원문']), 'sections come in a fixed order');
  assert.ok(ex.body.includes('1. **출력 100개 읽기** — 자동 채점기를') && ex.body.includes('- **실패 유형** — 출력이 틀리는'));
  assert.ok(ex.body.includes(`> ${GOOD}\n\n— 분류가 먼저인 이유를`), 'a real passage is kept with its gloss');
  assert.ok(!ex.body.includes('지어낸 인용') && !ex.body.includes('노트에 남지 않는다'), 'a passage that is not in the raw text is dropped');
  assert.ok(ex.body.includes(`## 출처\n- [[${deepId}|글 1]]`) && ex.body.includes(`## 원자 노트\n- [[${deepClaim}]]`) && ex.body.includes(`## 원문\n- [[${deepId}.raw|원문 보기]] · https://example.com/${deepId}`));

  const src = sourceOf(deepId);
  assert.equal(src.data.explainer, name);
  assert.ok(inOrder(src.body, ['## 요약', `## 해설\n- [[${name}|해설 노트 보기]]`, '## 원자 노트', '## 원문']), 'the source note points at its explainer in a fixed place');
  assert.ok(read(`notes/${deepClaim}.md`).trimEnd().endsWith(`출처: [[${deepId}|글 1]] · 해설: [[${name}|해설 노트]]`), 'each claim points at the explainer on its source line');

  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
  assert.match(git('log', '-1', '--format=%s'), /^reduce\(ollama\): .* \+1 notes \+explainer\(ollama\)$/, 'one commit holds the claims, the source note and the explainer');
  assert.deepEqual(E.connectExplainer(deepId), [], 'connecting again changes nothing');
});

let lightId;
test('a light source gets an explainer too; EXPLAIN_TIERS narrows or turns it off', async () => {
  assert.deepEqual(config.limits.explainTiers, ['deep', 'light'], 'both tiers by default');
  lightId = enqueue('light');
  replies = [reduced([]), explained()];
  assert.equal(await runProcess(), 1);
  const ex = explainerOf(lightId);
  assert.equal(ex.data.claims, undefined);
  assert.ok(!ex.body.includes('## 원자 노트') && ex.body.includes(`## 출처\n- [[${lightId}|`));
  assert.ok(inOrder(sourceOf(lightId).body, ['## 요약', '## 해설', '## 원문']));

  config.limits.explainTiers = ['deep'];
  try {
    const skipped = enqueue('light');
    prompts.length = 0;
    replies = [reduced([])];
    assert.equal(await runProcess(), 1);
    assert.equal(prompts.length, 1, 'no explain call');
    assert.ok(!E.explainerExists(skipped) && sourceOf(skipped).data.explainer === undefined && !sourceOf(skipped).body.includes('## 해설'));
    assert.ok(!EX.explainTargets().pending.includes(skipped), 'a tier that is not explained is not a backfill target either');
  } finally {
    config.limits.explainTiers = ['deep', 'light'];
  }
  assert.deepEqual(verifyAll(), []);
});

test('a passage is checked in the form it is written in the note: one that would not read back is dropped, not written', async () => {
  // [[이름]](주소)는 노트에 쓰면 [이름](주소)가 되어 verify가 원문에서 찾지 못한다. 쓰기 전에 걸러야 증류가 실패하지 않는다
  const passage = 'Use [[Mercury]](https://example.com/m) for this result.';
  const id = enqueue('light', `${RAW}\n\n${passage}\n\n${'가나다라마바사 아자차카타파하. '.repeat(80)}`);
  replies = [reduced([]), explained({ evidence: [{ quote: passage, gloss: '링크가 든 대목이다.' }, { quote: GOOD, gloss: '분류가 먼저인 이유를 밝힌 대목이다.' }] })];
  assert.equal(await runProcess(), 1);
  assert.equal(Q.get(id).status, 'reduced');
  const ex = explainerOf(id);
  assert.ok(ex.body.includes(`> ${GOOD}`) && !ex.body.includes('Mercury'), 'the ordinary passage is kept, the other one is dropped');
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('an explainer that cannot be written or fails verify is undone alone; the distilled notes stay as they were', async () => {
  const title = '해설을 되돌려도 주장은 그대로 남는다';
  const id = await oldSource(title);
  const files = [`notes/${title}.md`, `notes/sources/${id}.md`];
  const value = E.normalizeExplained(explained({ evidence: [{ quote: GOOD }] }));
  assert.equal(addExplainer(id, files, { value, provider: 'ollama' }, () => ['가짜 검증 문제']), undefined);
  assert.ok(!E.explainerExists(id));
  assert.equal(git('status', '--porcelain'), '', 'the explainer and the links to it are gone, nothing else changed');
  const more = addExplainer(id, files, { value, provider: 'ollama' });
  assert.deepEqual([...more].sort(), [...files, E.explainerRel(id)].sort());
  assert.deepEqual(verifyAll(), []);
  commit('explainer added in test');
});

let missedId, missedClaim;
test('an explainer that cannot be verified never blocks distilling; the source is left for the backfill', async () => {
  missedId = enqueue();
  missedClaim = '해설을 받지 못해도 주장은 저장된다';
  prompts.length = 0;
  replies = [reduced([claim(missedClaim)]), explained({ evidence: [{ quote: '지어낸 인용뿐인 해설이다 정말로', gloss: '없다.' }] })];
  assert.equal(await runProcess(), 1, 'the source is still distilled');
  assert.equal(prompts.length, 3, 'the explainer was sent back once, then given up');
  assert.match(prompts[2], /원문에 없습니다/);
  assert.equal(Q.get(missedId).status, 'reduced');
  assert.ok(!E.explainerExists(missedId));
  assert.ok(sourceOf(missedId).data.explainer === undefined && !read(`notes/${missedClaim}.md`).includes('.explainer'), 'nothing points at an explainer that does not exist');
  assert.ok(EX.explainTargets().pending.includes(missedId));
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('polite style is sent back once; a number that is not in the raw text is flagged on the note', async () => {
  const id = enqueue('light');
  prompts.length = 0;
  replies = [
    reduced([]),
    explained({ summary: ['이 글은 평가 방법을 설명합니다.'] }),
    explained({ flow: [{ heading: '출력 읽기', text: '출력 250개를 직접 읽어야 한다고 말한다.' }] }),
  ];
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /형식 규칙 위반 — 평서체/);
  const ex = explainerOf(id);
  assert.equal(ex.data.verify, '수치 원문 대조 필요');
  assert.ok(ex.body.includes('> ⚠️ 해설의 수치 250이(가) 원문에서 확인되지 않았습니다'));
  assert.deepEqual(verifyAll(), []);
});

test('before an explainer is written another model checks its storyline sentence by sentence; unsupported ones are cut', async () => {
  config.limits.reviewOnDistill = true;
  try {
    // 1) 한 문장만 원문 밖: 그 문장을 지우고 쓴다
    const id = enqueue('light');
    prompts.length = 0;
    replies = [reduced([]), explained(), verdicts(ok, ok, ok, no, ok, ok)];
    assert.equal(await runProcess(), 1);
    assert.equal(prompts.length, 3, 'distill, explain, check');
    assert.match(prompts[2], /검수자/);
    assert.ok(prompts[2].includes('5. 실패 유형: 출력이 틀리는 방식을 나눈 갈래다.') && !prompts[2].includes('모아 볼 만하다'), 'the interpretation section is not sent for checking');
    const ex = explainerOf(id);
    assert.equal(ex.data.reviewed, 'ollama:reviewer');
    assert.ok(!ex.body.includes(CUT) && !ex.body.includes('놓친 회귀'), 'the unsupported sentence is gone, and so is the step it emptied');
    assert.ok(ex.body.includes('1. **출력 100개 읽기**') && ex.body.includes('모아 볼 만하다(추정)'));

    // 2) 지울 문장이 너무 많다(원문 밖 1 + 검수자가 든 구절이 원문에 없는 것 1): 해설을 쓰지 않는다
    const bad = enqueue('light');
    replies = [reduced([]), explained(), verdicts(ok, { supported: true, quote: '검수자가 지어낸 구절이다 정말로', reason: '' }, ok, no, ok, ok)];
    assert.equal(await runProcess(), 1);
    assert.ok(!E.explainerExists(bad) && exists(`notes/sources/${bad}.md`), 'the source note is written, the explainer is not');

    // 3) 해설을 쓴 모델밖에 없으면 검수하지 못한 것이다: 검수받지 않은 해설은 쓰지 않는다
    const keep = config.llm.review;
    config.llm.review = ['ollama'];
    try {
      const alone = enqueue('light');
      prompts.length = 0;
      replies = [reduced([]), explained()];
      assert.equal(await runProcess(), 1);
      assert.equal(prompts.length, 2, 'the writer is not asked to check itself');
      assert.ok(!E.explainerExists(alone));
    } finally {
      config.llm.review = keep;
    }
    assert.deepEqual(verifyAll(), []);
    assert.equal(git('status', '--porcelain'), '');
  } finally {
    config.limits.reviewOnDistill = false;
  }
});

const TOPIC = 'LLM 평가';
test('when reflect weaves the notes into a topic, the explainer links that topic too', async () => {
  const claims = fs.readdirSync(path.join(K, 'notes')).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''));
  const lights = fs.readdirSync(path.join(K, 'notes/sources')).map((f) => f.replace(/\.md$/, '')).filter((id) => sourceOf(id).data.tier === 'light');
  replies = [{ topics: [{ title: TOPIC, description: '평가 방법', overview: `실패를 먼저 읽는다 [[${deepClaim}]].`, notes: claims.map((note) => ({ note, line: '실패 유형을 먼저 분류한다는 주장' })), refs: lights.map((source) => ({ source, line: '평가를 다룬 참고 자료' })) }], related: [] }];
  assert.equal(await runReflect(), claims.length + lights.length);

  const ex = explainerOf(deepId);
  assert.deepEqual(ex.data.topics, [TOPIC]);
  assert.equal(ex.data.reflected, true);
  assert.ok(inOrder(ex.body, ['## 출처', '## 원자 노트', `## 주제\n- [[${TOPIC}]]`, '## 원문']));
  const light = explainerOf(lightId);
  assert.deepEqual([light.data.topics, light.data.reflected], [[TOPIC], true], 'a light source carries its own topic to the explainer');
  assert.ok(!read(`topics/${TOPIC}.md`).includes('.explainer'), 'the topic map itself is not changed: the explainer is reached through its notes');
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('backfill writes explainers for sources that have none, one commit per source, and links the existing notes', async () => {
  const before = EX.explainTargets().pending;
  assert.ok(before.includes(missedId));
  assert.deepEqual(before, [...before].sort().reverse(), 'newest first');
  prompts.length = 0;
  replies = [explained()];
  const head = git('rev-parse', 'HEAD');
  const r = await EX.runExplain({ ids: [missedId] });
  assert.equal(r.done, 1);
  assert.equal(prompts.length, 1);
  assert.equal(git('rev-list', '--count', `${head}..HEAD`), '1');
  assert.equal(git('log', '-1', '--format=%s'), `explain(ollama): ${missedId}`);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [`notes/${missedClaim}.md`, `notes/explainers/${missedId}.explainer.md`, `notes/sources/${missedId}.md`].sort(), 'the explainer, the source note and the claim it links');

  const ex = explainerOf(missedId);
  assert.deepEqual([ex.data.claims, ex.data.topics, ex.data.reflected], [[missedClaim], [TOPIC], true], 'claims and topics that already exist are linked at once');
  assert.equal(sourceOf(missedId).data.explainer, `${missedId}.explainer`);
  assert.ok(read(`notes/${missedClaim}.md`).includes(`· 해설: [[${missedId}.explainer|해설 노트]]`));
  assert.ok(!EX.explainTargets().pending.includes(missedId));

  const end = EX.closeExplainRun(r);
  assert.match(end.line, /해설 노트 1건/);
  assert.deepEqual(EX.explainStatus().runs.at(-1).verify, [0, 0], 'the run is recorded with the verify count before and after');

  assert.equal((await EX.runExplain({ ids: [missedId] })).done, 0, 'an existing explainer is not rewritten');
  replies = [explained({ summary: ['다시 쓴 해설의 요약 문장이다.'] })];
  assert.equal((await EX.runExplain({ ids: [missedId], force: true })).done, 1);
  assert.ok(explainerOf(missedId).body.includes('다시 쓴 해설의 요약 문장이다.') && explainerOf(missedId).body.includes(`[[${TOPIC}]]`), '--force rewrites it and keeps the links');
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('backfill stops itself after repeated failures and stays stopped until asked', async () => {
  const ids = [await oldSource('옛 출처의 첫 번째 주장은 그대로 남는다'), await oldSource('옛 출처의 두 번째 주장은 그대로 남는다'), await oldSource('옛 출처의 세 번째 주장은 그대로 남는다')];
  const head = git('rev-parse', 'HEAD');
  replies = [explained({ evidence: [{ quote: '원문에 없는 구절만 내는 모델이다', gloss: '없다.' }] })];
  const r = await EX.runExplain({ limit: 10 });
  assert.equal(r.done, 0);
  assert.equal(r.failedNow, 3);
  assert.match(r.halted, /3건이 이어서 실패/);
  assert.equal(git('rev-parse', 'HEAD'), head, 'a failed source changes nothing');
  assert.equal(git('status', '--porcelain'), '');
  const end = EX.closeExplainRun(r);
  assert.match(end.line, /⛔ 멈춤/);
  assert.deepEqual(EX.explainTargets().failed.sort(), [...ids].sort());

  prompts.length = 0;
  replies = [explained()];
  const again = await EX.runExplain({ limit: 10 });
  assert.equal(again.done, 0);
  assert.equal(prompts.length, 0, 'a stopped backfill makes no model calls');
  assert.match((await doctor()).find((c) => c.name === '해설 노트').detail, /스스로 멈춤/);
  await buildIndex({ embeddings: false });
  assert.match(await (await app.request('/ops')).text(), /해설 노트<\/h2>[\s\S]*스스로 멈춤/, 'the stop and its evidence are visible on the operations page');

  assert.equal(EX.resumeExplain(), true);
  assert.equal(EX.retryExplain(), 3);
  const done = await EX.runExplain({ limit: 10 });
  assert.ok(done.done >= 3, 'the three sources are explained after retry');
  assert.equal(done.failed, 0);
  assert.ok(ids.every((id) => E.explainerExists(id)));
  assert.deepEqual(verifyAll(), []);
});

test('redistilling a source keeps its explainer and re-links it to the new claims', async () => {
  const fresh = '다시 증류한 주장이 해설 노트에 이어진다';
  const body = explainerOf(deepId).body.split('\n## 출처\n')[0];
  replies = [reduced([claim(fresh)])];
  assert.equal((await RD.runRedistill({ ids: [deepId] })).done, 1);
  assert.ok(!exists(`notes/${deepClaim}.md`) && exists(`notes/${fresh}.md`));
  const ex = explainerOf(deepId);
  assert.equal(ex.body.split('\n## 출처\n')[0], body, 'the explanation itself is about the raw text and does not change');
  assert.deepEqual(ex.data.claims, [fresh]);
  assert.ok(ex.body.includes(`- [[${fresh}]]`) && !ex.body.includes(deepClaim));
  assert.deepEqual([ex.data.topics, ex.data.reflected], [undefined, false], 'the new claim is not woven into a topic yet');
  assert.ok(read(`notes/${fresh}.md`).includes(`· 해설: [[${deepId}.explainer|해설 노트]]`));
  assert.equal(sourceOf(deepId).data.explainer, `${deepId}.explainer`);
  assert.ok(sourceOf(deepId).body.includes('## 해설\n'));
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('raising a light source to deep keeps its explainer and links the new claims, without asking the model again', async () => {
  const id = enqueue('light');
  replies = [reduced([]), explained()];
  assert.equal(await runProcess(), 1);
  const before = explainerOf(id);
  assert.equal(Q.promote(id).ok, true);
  const title = '등급을 올려 뽑은 주장도 해설 노트에 이어진다';
  prompts.length = 0;
  replies = [reduced([claim(title)])];
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 1, 'only the distill call');
  const ex = explainerOf(id);
  assert.deepEqual([ex.data.claims, ex.data.created], [[title], before.data.created]);
  assert.ok(ex.body.includes(`## 원자 노트\n- [[${title}]]`) && read(`notes/${title}.md`).includes(`[[${id}.explainer|해설 노트]]`));
  assert.equal(sourceOf(id).data.explainer, `${id}.explainer`);
  assert.deepEqual(verifyAll(), []);
});

test('a long text is explained section by section; what is not covered is marked on the note', async () => {
  const keep = config.limits.rawCharsForLlm;
  config.limits.rawCharsForLlm = 1500;
  try {
    const pad = (n) => `${'가나다라마바사 아자차카타파하. '.repeat(Math.ceil(n / 17))}\n\n`;
    const tail = '회귀 시험은 배포 전에 돌려야 한다.';
    const body = `${RAW}\n\n${pad(1300)}${tail}\n\n${pad(1300)}${pad(1500).repeat(4)}`;
    const id = enqueue('deep', body);
    const later = { summary: ['뒤 구간은 회귀 시험을 언제 돌릴지 말한다.'], flow: [{ heading: '배포 전 회귀 시험', text: '회귀 시험은 배포 전에 돌려야 한다고 말한다.' }], concepts: [{ term: '실패 유형', text: '앞에서 이미 풀이한 개념이다.' }], evidence: [{ quote: tail, gloss: '시험 시점을 밝힌 대목이다.' }] };
    const n = config.limits.reduceChunks;
    prompts.length = 0;
    replies = [reduced([claim('긴 글의 앞 구간에서 나온 주장이다')]), ...Array(n - 1).fill({ summary: [], claims: [] }), explained(), later, ...Array(n - 2).fill({ summary: [], flow: [{ heading: '채움', text: '같은 낱말을 되풀이한다.' }], concepts: [], evidence: [] })];
    assert.equal(await runProcess(), 1);
    assert.equal(prompts.length, n * 2, 'one distill call and one explain call per section');
    assert.match(prompts[n + 1], /2번째 구간/);
    assert.ok(prompts[n + 1].includes('- 출력 100개 읽기') && prompts[n + 1].includes('앞에서 풀이한 개념: 실패 유형'), 'later sections are told what was already explained');
    const ex = explainerOf(id);
    assert.match(String(ex.data.partial), /^\d+\/\d+$/);
    assert.ok(ex.body.includes('까지만 해설했습니다'));
    assert.ok(inOrder(ex.body, ['1. **출력 100개 읽기**', '3. **배포 전 회귀 시험**']) && ex.body.includes(`> ${tail}`), 'the flow continues across sections');
    assert.equal(ex.body.match(/\*\*실패 유형\*\*/g).length, 1, 'a concept is explained once');
    assert.ok(ex.body.includes('- 뒤 구간은 회귀 시험을 언제 돌릴지 말한다.'));
    assert.deepEqual(verifyAll(), []);
  } finally {
    config.limits.rawCharsForLlm = keep;
  }
});

test('removing an empty topic map also removes it from the explainers that linked it', () => {
  const gone = '비게 될 주제';
  put(`topics/${gone}.md`, stringifyDoc({ type: 'topic', title: gone }, `# ${gone}\n\n## 개요\n아직 없음`));
  const note = doc(`notes/${missedClaim}.md`);
  put(`notes/${missedClaim}.md`, stringifyDoc({ ...note.data, topics: [TOPIC, gone] }, note.body));
  E.connectExplainer(missedId);
  assert.ok(explainerOf(missedId).body.includes(`- [[${gone}]]`));
  commit('topic that will be emptied');
  assert.deepEqual(RD.pruneEmptyTopics(), [gone]);
  const ex = explainerOf(missedId);
  assert.deepEqual(ex.data.topics, [TOPIC]);
  assert.ok(!ex.body.includes(gone));
  assert.equal(git('status', '--porcelain'), '', 'the explainer is committed together with the topic cleanup');
  assert.deepEqual(verifyAll(), []);
});

test('verify re-checks an explainer: passages against the raw text, and every linked note in the body', () => {
  const rel = E.explainerRel(lightId);
  const good = read(rel);
  const { data, body } = doc(rel);
  const check = (d, b) => {
    put(rel, stringifyDoc(d, b));
    return verifyAll({ only: [rel] }).join('\n');
  };
  try {
    assert.match(check(data, body.replace(`> ${GOOD}`, '> 나중에 누가 고쳐 넣은 원문에 없는 구절이다')), /근거가 원문에 없음/);
    assert.match(check({ ...data, claims: ['본문에 링크가 없는 주장'] }, body), /claims 링크 누락/);
    assert.match(check({ ...data, topics: [TOPIC, '본문에 없는 주제'] }, body), /topics 링크 누락/);
    assert.match(check({ ...data, sources: [] }, body), /출처 누락/);
    assert.match(check(data, body.replace(/## 한눈에 보기\n[\s\S]*?\n\n## /, '## ')), /한눈에 보기 누락/);
    assert.match(check(data, body.replace(/\n## 원문\n[\s\S]*$/, '')), /원문 링크 누락/);
    const src = `notes/sources/${lightId}.md`;
    const s = doc(src);
    put(src, stringifyDoc(s.data, s.body.replace(/## 해설\n.*\n/, '')));
    assert.match(verifyAll({ only: [src] }).join('\n'), /해설 링크 누락/);
    put(src, stringifyDoc(s.data, s.body));
  } finally {
    put(rel, good);
  }
  assert.deepEqual(verifyAll({ only: [rel] }), []);
});

const rpc = async (method, params) => {
  const r = await fetch(`http://127.0.0.1:${config.mcpPort}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${config.mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await r.json()).result;
};
const tool = async (name, args = {}) => {
  const text = (await rpc('tools/call', { name, arguments: args })).content[0].text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

test('explainers are indexed as their own type and served by search, get_note, get_backlinks, list_recent and status', async () => {
  await buildIndex({ embeddings: false });
  const name = `${deepId}.explainer`;
  const count = fs.readdirSync(path.join(K, 'notes/explainers')).length;
  assert.equal(S.stats().byType.explainer, count);
  const row = S.recent(['explainer'], 50).find((r) => r.name === name);
  assert.match(row.summary, /^- 자동 채점기를 만들기 전에/, 'the list shows the "at a glance" lines');
  assert.equal(S.getDoc(name).type, 'explainer');
  assert.equal(S.getDoc(deepId).type, 'source', 'the source id still resolves to the source note');
  const hits = await S.search('자동 채점기', { types: ['explainer'] });
  assert.ok(hits.length && hits.every((h) => h.type === 'explainer'));
  assert.ok(S.backlinks(S.getDoc(deepId).path).some((b) => b.name === name), 'the source note lists its explainer as a backlink');
  assert.deepEqual([...new Set(S.outlinks(S.getDoc(name).path).map((o) => o.type))].sort(), ['claim', 'raw', 'source']);
  assert.ok(S.outlinks(S.getDoc(`${lightId}.explainer`).path).some((o) => o.type === 'topic'));

  config.mcpToken = 'e'.repeat(48);
  try {
    assert.ok(DOC_TYPES.includes('explainer'));
    const tools = (await rpc('tools/list', {})).tools;
    const schema = (n) => tools.find((t) => t.name === n).inputSchema.properties;
    assert.deepEqual(schema('search').types.items.enum, [...DOC_TYPES]);
    assert.deepEqual(schema('list_recent').type.enum, [...DOC_TYPES]);
    const recent = await tool('list_recent', { type: 'explainer', limit: 50 });
    assert.ok(recent.length === count && recent.every((r) => r.type === 'explainer'));
    const found = await tool('search', { query: '자동 채점기', types: ['explainer'] });
    assert.ok(found.length && found.every((h) => h.type === 'explainer'));
    const note = await tool('get_note', { name });
    assert.equal(note.type, 'explainer');
    assert.deepEqual(note.frontmatter.sources, [deepId]);
    assert.ok(note.outlinks.includes(deepId) && note.outlinks.includes(`${deepId}.raw`) && note.backlinks.includes(deepId));
    const claimName = note.frontmatter.claims[0];
    assert.ok((await tool('get_backlinks', { name: claimName })).some((b) => b.name === name && b.type === 'explainer'), 'from a claim, the explainer is one backlink away');
    assert.equal((await tool('status')).index.byType.explainer, count);
  } finally {
    config.mcpToken = '';
  }
});

test('the web UI lists explainers and shows one with its links', async () => {
  const list = await app.request('/explainers');
  assert.equal(list.status, 200);
  const html = await list.text();
  assert.ok(html.includes('t-explainer') && html.includes('해설: 글 1'));
  const page = await (await app.request(`/n/${deepId}.explainer`)).text();
  assert.ok(page.includes('한눈에 보기') && page.includes(`href="/n/${deepId}"`) && page.includes(`href="/n/${deepId}.raw"`));
  assert.match(await (await app.request('/')).text(), /해설 노트/);
  // 이름에 %가 든 노트(예: "-46% 하락") 주소를 두 번 디코딩하면 URIError로 500이 났다
  assert.equal((await app.request(`/n/${encodeURIComponent('고점 대비 -46% 하락')}`)).status, 404);
  assert.match(await (await app.request(`/search?q=${encodeURIComponent('자동 채점기')}&type=explainer`)).text(), /t-explainer/);
});
