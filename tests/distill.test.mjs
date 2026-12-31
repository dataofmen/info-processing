import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// 원자 노트 2판(D24): 맥락·근거·한계를 갖춘 노트, 근거 구절은 코드가 원문과 대조, 옛 노트는 원문에서 다시 증류
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-test-'));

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
test.after(() => ollama.close());

Object.assign(process.env, {
  STATE_DIR: path.join(root, 'state'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  ASSETS_DIR: path.join(root, 'assets'),
  INDEX_DB: path.join(root, 'index.db'),
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`,
  LLM_REDUCE_ORDER: 'ollama',
  LLM_REDISTILL_ORDER: 'ollama',
  // 검수는 증류와 다른 모델이어야 한다. 가짜 서버 하나가 모델 이름만 다른 요청을 모두 받는다
  LLM_AUDIT_ORDER: 'ollama:auditor',
  LLM_REVIEW_ORDER: 'ollama:reviewer',
  REVIEW_ON_DISTILL: '0', // 전수 검수는 아래 전용 테스트에서만 켠다
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'off', // 해설 노트는 tests/explain.test.mjs에서 본다(여기서는 모델 호출 수를 센다)
  MCP_TOKEN: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
  WEB_URL: 'https://box.example.ts.net:4321/',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const { stringifyDoc, readDoc } = await import('../src/util.ts');
const { verifyAll } = await import('../src/verify.ts');
const Q = await import('../src/queue.ts');
const D = await import('../src/distill.ts');
const R = await import('../src/relations.ts');
const { runProcess } = await import('../src/stages/process.ts');
const RD = await import('../src/stages/redistill.ts');
const readRaw = (id) => fs.readFileSync(path.join(process.env.KNOWLEDGE_DIR, `raw/2026/11/${id}.raw.md`), 'utf8');
const A = await import('../src/audit.ts');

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

/** 형식을 지킨 주장 하나 */
const claim = (over = {}) => ({
  title: '실패 유형 분류가 자동 채점보다 먼저다',
  body: '출력을 직접 읽고 실패를 분류해야 무엇을 고칠지 정할 수 있다. 분류 없이 만든 채점기는 엉뚱한 것을 잰다.',
  context: 'LLM 제품 팀의 평가 담당자가 자기 팀의 회귀 사고를 돌아보며 쓴 글이다.',
  evidence: '경험',
  quotes: [{ text: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다' }],
  limits: ['출력 100개를 읽을 수 있는 규모일 때의 이야기다(추정)'],
  question: '실패 유형이 계속 바뀌는 제품에서는 분류를 얼마나 자주 다시 해야 하는가?',
  ...over,
});
const reduced = (claims, over = {}) => ({ summary: ['요약 한 줄'], why_saved: '평가 방법', quotes: [{ text: '출력 100개를 직접 읽어야 한다' }, { text: '원문에 없는 대표 인용' }], tags: ['LLM 평가'], claims, ...over });

let seq = 0;
/** 원문 하나를 커밋하고 대기열에 올린다 */
function enqueue(body = RAW, over = {}) {
  const id = `20261201-web-${String(++seq).padStart(8, '0')}`;
  put(`raw/2026/12/${id}.raw.md`, stringifyDoc({ id, title: `글 ${seq}`, source: `https://example.com/${id}`, platform: 'web', word_count: 300 }, body));
  commit(`raw ${id}`);
  Q.save({ id, url: `https://example.com/${id}`, platform: 'web', status: 'triaged', tier: 'deep', origin: 'cli', attempts: 0, raw: `raw/2026/12/${id}.raw.md`, created_at: '2026-12-01T01:00:00.000Z', updated_at: '', ...over });
  return id;
}
const sourceOf = (id) => readDoc(path.join(K, `notes/sources/${id}.md`));
const pad = (n) => `${'가나다라마바사 아자차카타파하. '.repeat(Math.ceil(n / 17))}\n\n`;

test('a quote counts only when its words are in the raw text', () => {
  assert.ok(D.evidenceInRaw('실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다', RAW), 'across a line wrap');
  assert.ok(D.evidenceInRaw('우리 팀은 정답률만 보다가 회귀를 석 달 동안 놓쳤다', RAW), 'markdown link and emphasis are ignored');
  assert.ok(D.evidenceInRaw('목록의 1. 첫 항목은 형식 오류였다', RAW), 'markdown escapes are ignored');
  assert.ok(D.evidenceInRaw('원문에는 [[지식 노트]]라는 표기도 있다', RAW), 'wikilink brackets are compared as text');
  assert.ok(D.evidenceInRaw('출력 100개를 직접 읽어야 한다 … 회귀를 석 달 동안 놓쳤다', RAW), 'an ellipsis joins two real passages');
  assert.ok(!D.evidenceInRaw('출력 100개를 직접 읽어야 한다 … 채점기는 나중에 만든다', RAW), 'every piece must be real');
  assert.ok(!D.evidenceInRaw('실패 유형을 나누지 않으면 개선 방향을 모른다', RAW), 'a paraphrase is not a quote');
  assert.ok(!D.evidenceInRaw('회귀', RAW), 'too short to be evidence');
  assert.ok(!D.evidenceInRaw('실패 유형을 분류하지 않으면', null));
});

test('note count follows the amount of text, and comments do not count', () => {
  assert.deepEqual([600, 2000, 5000, 9000, 30000].map(D.maxClaims), [1, 2, 3, 4, 5]);
  const post = `${'본문 '.repeat(100)}\n---\n## Comments\n${'댓글 '.repeat(2000)}`;
  assert.ok(D.mainLength(post) < 400);
  assert.equal(D.maxClaims(D.mainLength(post)), 1);
});

test('text for the model drops non-prose blobs and long text is cut at paragraph breaks', () => {
  const cleaned = D.forLlm('앞 문단.\n<svg viewBox="0 0 1 1"><text>그림 글자</text></svg>\n뒤 문단.');
  assert.ok(!cleaned.includes('svg') && cleaned.includes('앞 문단.') && cleaned.includes('뒤 문단.'));
  const text = [pad(500), pad(500), pad(500), pad(500)].join('');
  const { parts, covered } = D.splitForLlm(text, 900, 2);
  assert.equal(parts.length, 2);
  assert.equal(parts.join(''), text.slice(0, covered), 'parts are contiguous');
  assert.ok(covered < text.length, 'the rest is reported as not covered');
  assert.ok(parts[0].length <= 900 && !parts[0].endsWith('가'), 'cut on a boundary, not mid-sentence');
  assert.deepEqual(D.splitForLlm('짧은 글', 900, 4), { parts: ['짧은 글'], covered: 4 });
});

test('style rules: the claim body stands alone and is written in plain form', () => {
  assert.deepEqual(D.lintClaim(D.normalizeClaim(claim())), []);
  assert.match(D.lintClaim(D.normalizeClaim(claim({ body: '작성자는 출력을 직접 읽으라고 한다. 원문은 그 이유를 든다.' }))).join(), /글·작성자/);
  assert.match(D.lintClaim(D.normalizeClaim(claim({ body: '출력을 직접 읽어야 합니다. 그래야 고칠 곳이 보입니다.' }))).join(), /평서체/);
  assert.deepEqual(D.lintClaim(D.normalizeClaim(claim({ body: '기존 인건비는 줄일 수 있는 예산이 아니다. 변동 인건비가 대상이다.' }))), [], '"아니다" is plain form');
  assert.match(D.lintClaim(D.normalizeClaim(claim({ limits: ['작은 팀에서만 통해요'] }))).join(), /평서체/);
  assert.match(D.lintClaim(D.normalizeClaim(claim({ context: '' }))).join(), /context/);
  assert.match(D.lintClaim(D.normalizeClaim(claim({ title: '평가' }))).join(), /title/);
  assert.match(D.lintClaim(claim({ title: 'AI 신뢰도와 비판적 사고 노력 감소의 상관관계' })).join(), /평서체/);
  assert.equal(D.normalizeClaim({ title: '제목만 있다' }), null);
});

test('distilling writes a note with context, verified evidence, limits and a question', async () => {
  const id = enqueue(RAW + pad(1200));
  prompts.length = 0;
  replies = [reduced([claim(), claim({ title: '원문에 없는 구절만 가진 주장은 노트가 되지 않는다', quotes: [{ text: '이 문장은 원문 어디에도 없다' }] })])];
  // 텔레그램이 꺼져 있으면 알림은 '[알림]' 로그로 남는다
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.join(' ')); };
  try {
    assert.equal(await runProcess(), 1);
  } finally {
    console.error = orig;
  }
  assert.ok(logged.some((l) => /\[알림\] 📝 노트 작성 완료: .+ \| 원자 노트 1개/.test(l)), `reduce sends a completion notice: ${logged.join(' / ')}`);
  const notice = logged.find((l) => l.includes('📝 노트 작성 완료')) || '';
  const claimUrl = `https://box.example.ts.net:4321/n/${encodeURIComponent('실패 유형 분류가 자동 채점보다 먼저다')}`;
  assert.ok(notice.includes(`🔗 출처 노트(https://box.example.ts.net:4321/n/${id})`), `links the source note: ${notice}`);
  assert.ok(notice.includes(claimUrl), `links the written claim by its file name: ${notice}`);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /최대 2개/, 'the cap is told to the model');

  const src = sourceOf(id);
  assert.deepEqual(src.data.claims, ['실패 유형 분류가 자동 채점보다 먼저다'], 'the claim without real evidence was dropped');
  assert.equal(src.data.distill, 2);
  assert.ok(src.body.includes('> 출력 100개를 직접 읽어야 한다') && !src.body.includes('원문에 없는 대표 인용'), 'source quotes are checked too');

  const note = readDoc(path.join(K, 'notes/실패 유형 분류가 자동 채점보다 먼저다.md'));
  assert.equal(note.data.distill, 2);
  assert.equal(note.data.evidence, '경험');
  assert.equal(note.data.reflected, false);
  const text = note.body;
  const order = ['# 실패 유형 분류가', '## 맥락', '## 근거', '## 조건과 한계', '## 열린 질문', '---\n출처: [['].map((h) => text.indexOf(h));
  assert.ok(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])), 'sections come in a fixed order');
  assert.ok(text.includes('> 실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다'));
  assert.ok(text.includes('- 실패 유형이 계속 바뀌는 제품에서는'));
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('a style violation is sent back once; unverifiable evidence is never accepted', async () => {
  const id = enqueue(RAW + pad(1200));
  prompts.length = 0;
  const polite = claim({ title: '출력을 직접 읽어야 고칠 곳이 보인다', body: '작성자는 출력을 직접 읽으라고 합니다. 그래야 고칠 곳이 보입니다.' });
  replies = [reduced([polite]), reduced([claim({ title: '출력을 직접 읽어야 고칠 곳이 보인다' })])];
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 2, 'retried once');
  assert.match(prompts[1], /형식 규칙 위반/);
  assert.ok(!read('notes/출력을 직접 읽어야 고칠 곳이 보인다.md').includes('작성자는'));
  assert.deepEqual(sourceOf(id).data.claims, ['출력을 직접 읽어야 고칠 곳이 보인다']);

  const bad = enqueue(RAW + pad(1200));
  replies = [reduced([claim({ title: '근거를 지어낸 주장은 끝까지 받지 않는다', quotes: [{ text: '지어낸 인용문이다 정말로' }] })])];
  assert.equal(await runProcess(), 0);
  assert.equal(Q.get(bad).status, 'failed');
  assert.match(Q.get(bad).error, /원문에 없습니다/);
  assert.ok(!exists(`notes/sources/${bad}.md`) && !exists('notes/근거를 지어낸 주장은 끝까지 받지 않는다.md'));
  assert.equal(git('status', '--porcelain'), '');
});

test('numbers that are not in the raw text are flagged on the note, not silently kept', async () => {
  assert.deepEqual(D.numbersNotInRaw('출력 100개를 읽었고 정확도는 87.5%, 표본은 1,200건이다. 3가지 유형.', '출력 100개를 직접 읽어야 한다. 표본 1200건.'), ['87.5']);
  assert.deepEqual(D.numbersNotInRaw('표본은 12건이다', '표본 312건, 2012년'), ['12'], 'a number is compared as a whole token, not as a substring');
  assert.deepEqual(D.numbersNotInRaw('모델 크기는 80억 개, 매출은 636억 달러, 1조 1910억 원이다', 'an 8B model, $63.6 billion, 1.191 trillion won'), [], 'converted units pass');
  assert.deepEqual(D.numbersNotInRaw('300~500억 달러를 쓰고 150여만 명이 쓴다', 'from $30B to $50B, 1.5 million users'), [], 'a range shares its unit');
  assert.deepEqual(D.numbersNotInRaw('정확도는 80%이고 636명이 썼다', 'an 8B model, $63.6 billion'), ['80', '636'], 'a converted number passes only with its unit');
  const id = enqueue(RAW + pad(1200));
  prompts.length = 0;
  const made = claim({ title: '출력을 250개 읽으면 실패 유형이 드러난다', body: '출력 250개를 직접 읽으면 실패 유형이 드러난다. 그 뒤에 채점기를 만든다.' });
  replies = [reduced([made])];
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 2, 'sent back once with the numbers named');
  assert.match(prompts[1], /숫자 250/);
  const note = readDoc(path.join(K, 'notes/출력을 250개 읽으면 실패 유형이 드러난다.md'));
  assert.equal(note.data.verify, '수치 원문 대조 필요');
  assert.ok(note.body.includes('> ⚠️ 본문의 수치 250'));
  assert.deepEqual(sourceOf(id).data.claims, ['출력을 250개 읽으면 실패 유형이 드러난다']);
  assert.deepEqual(verifyAll(), []);
});

test('short text yields one note even when the model offers more; nothing to claim becomes a light source', async () => {
  const short = enqueue(RAW);
  replies = [reduced([claim({ title: '짧은 글에서는 주장 하나만 남긴다' }), claim({ title: '두 번째 주장은 상한에 걸려 버려진다' })])];
  assert.equal(await runProcess(), 1);
  assert.deepEqual(sourceOf(short).data.claims, ['짧은 글에서는 주장 하나만 남긴다']);

  const ad = enqueue('전자책 판매 페이지다. 목차와 가격만 있다. 지금 구매하면 할인한다.');
  replies = [reduced([], { quotes: [], no_claims_reason: '판매 안내뿐이고 근거를 댄 주장이 없다' })];
  assert.equal(await runProcess(), 1);
  const src = sourceOf(ad);
  assert.equal(src.data.tier, 'light');
  assert.equal(src.data.claims, undefined);
  assert.ok(src.body.includes('없음 — 판매 안내뿐이고'));
  assert.equal(Q.get(ad).tier, 'light');
  assert.equal(Q.get(ad).relations, undefined);

  const silent = enqueue(RAW);
  replies = [reduced([])];
  assert.equal(await runProcess(), 0, 'no claims and no reason is a format error');
  assert.equal(Q.get(silent).status, 'failed');
});

test('long text is distilled section by section and the uncovered tail is marked', async () => {
  const keep = config.limits.rawCharsForLlm;
  config.limits.rawCharsForLlm = 1500;
  try {
    const tail = '뒤 구간에만 있는 문장이다. 회귀 시험은 배포 전에 돌려야 한다.';
    const body = `${RAW}\n\n${pad(1300)}${tail}\n\n${pad(1300)}${pad(1500).repeat(4)}`;
    const id = enqueue(body);
    prompts.length = 0;
    replies = [
      reduced([claim({ title: '앞 구간에서 나온 주장은 그대로 남는다' })]),
      { summary: ['뒤 구간 요약'], claims: [claim({ title: '회귀 시험은 배포 전에 돌려야 한다고 본다', quotes: [{ text: '회귀 시험은 배포 전에 돌려야 한다' }] }), claim({ title: '앞 구간에서 나온 주장은 그대로 남는다' })] },
      { summary: [], claims: [] },
    ];
    assert.equal(await runProcess(), 1);
    assert.equal(prompts.length, config.limits.reduceChunks, 'one call per section, up to the limit');
    assert.match(prompts[1], /2번째 구간/);
    assert.ok(prompts[1].includes('- 앞 구간에서 나온 주장은 그대로 남는다'), 'later sections are told what was already taken');
    const src = sourceOf(id);
    assert.deepEqual(src.data.claims, ['앞 구간에서 나온 주장은 그대로 남는다', '회귀 시험은 배포 전에 돌려야 한다고 본다'], 'a repeated title is not written twice');
    assert.match(String(src.data.partial), /^\d+\/\d+$/);
    assert.ok(src.body.includes('까지만 증류했습니다'));
    assert.deepEqual(verifyAll(), []);
  } finally {
    config.limits.rawCharsForLlm = keep;
  }
});

test('verify re-checks evidence of new-format notes against the raw text', () => {
  const src = Object.keys(Object.fromEntries(fs.readdirSync(path.join(K, 'notes/sources')).map((f) => [f.replace(/\.md$/, ''), 1])))[0];
  const mk = (name, body, data = {}) => put(`notes/${name}.md`, stringifyDoc({ type: 'claim', title: name, sources: [src], distill: 2, ...data }, `# ${name}\n\n${body}\n\n---\n출처: [[${src}|출처]]`));
  mk('근거가 바뀐 노트는 검증에 걸린다', '본문이다.\n\n## 맥락\n누가 어떤 상황에서 한 말인지 적었다.\n\n## 근거\n> 누군가 손으로 고쳐 넣은 가짜 인용이다');
  mk('맥락이 없는 노트는 검증에 걸린다', '본문이다.\n\n## 근거\n> 실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다');
  mk('옛 형식 노트는 근거를 요구하지 않는다', '본문이다.', { distill: undefined });
  const p = verifyAll();
  assert.ok(p.some((x) => x.startsWith('근거가 원문에 없음') && x.includes('근거가 바뀐 노트')));
  assert.ok(p.some((x) => x.startsWith('맥락 누락') && x.includes('맥락이 없는 노트')));
  assert.ok(!p.some((x) => x.includes('옛 형식 노트')));
  for (const n of ['근거가 바뀐 노트는 검증에 걸린다', '맥락이 없는 노트는 검증에 걸린다', '옛 형식 노트는 근거를 요구하지 않는다']) fs.rmSync(path.join(K, `notes/${n}.md`));
  assert.deepEqual(verifyAll(), []);
});

// ---------------- 재증류 ----------------
const OLD_SRC = '20261101-web-old00001';
const KEEP_SRC = '20261101-web-old00002';
const O1 = '옛 형식의 첫 주장';
const O2 = '옛 형식의 둘째 주장';
const SAME = '제목이 그대로 다시 나오는 주장은 이어진다';
const OTHER = '다른 출처의 주장은 그대로 남는다';
const TOPIC = '평가 방법';

function oldFixture() {
  const v1 = (name, source, extra = '', data = {}) =>
    put(`notes/${name}.md`, stringifyDoc({ type: 'claim', title: name, sources: [source], tags: ['llm-평가'], created: '2026-11-01T00:00:00.000Z', processed_by: 'test', reflected: true, topics: [TOPIC], ...data }, `# ${name}\n\n작성자는 이렇게 말합니다.${extra}\n\n---\n출처: [[${source}|출처]]`));
  for (const id of [OLD_SRC, KEEP_SRC]) put(`raw/2026/11/${id}.raw.md`, stringifyDoc({ id, title: `옛 글 ${id}`, source: `https://example.com/${id}`, platform: 'web' }, RAW + pad(1200)));
  v1(O1, OLD_SRC, `\n\n## 관련\n- [[${OTHER}]]`);
  v1(O2, OLD_SRC);
  v1(SAME, OLD_SRC);
  v1(OTHER, KEEP_SRC, `\n\n## 관계\n- upstream:: [[${O1}]] — 실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다 ([[${OLD_SRC}]])\n\n## 관련\n- [[${O1}]]`, { upstream: [`[[${O1}]]`] });
  put(`notes/sources/${OLD_SRC}.md`, stringifyDoc({ type: 'source', id: OLD_SRC, title: '옛 글', raw: `raw/2026/11/${OLD_SRC}.raw.md`, tier: 'deep', claims: [O1, O2, SAME] }, `# 옛 글\n\n## 왜 저장했나\n평가 참고용 (사용자 메모)\n\n## 원자 노트\n- [[${O1}]]\n- [[${O2}]]\n- [[${SAME}]]\n\n## 원문\n- [[${OLD_SRC}.raw|원문 보기]]`));
  put(`notes/sources/${KEEP_SRC}.md`, stringifyDoc({ type: 'source', id: KEEP_SRC, title: '남는 글', raw: `raw/2026/11/${KEEP_SRC}.raw.md`, tier: 'deep', claims: [OTHER], distill: 2 }, `# 남는 글\n\n## 원자 노트\n- [[${OTHER}]]\n\n## 원문\n- [[${KEEP_SRC}.raw|원문 보기]]`));
  put(`topics/${TOPIC}.md`, stringifyDoc({ type: 'topic', title: TOPIC, notes_count: 4 }, `# ${TOPIC}\n\n## 개요\n평가는 실패 읽기에서 시작한다 [[${O1}]]. 지표는 나중이다 [[${OTHER}]].\n\n## 노트\n- [[${O1}]] — 첫 주장\n- [[${O2}]] — 둘째 주장\n- [[${SAME}]] — 이어지는 주장\n- [[${OTHER}]] — 다른 출처`));
  put('topics/비게 될 주제.md', stringifyDoc({ type: 'topic', title: '비게 될 주제', notes_count: 1 }, `# 비게 될 주제\n\n## 개요\n한 노트뿐이다 [[${O2}]].\n\n## 노트\n- [[${O2}]] — 유일한 노트`));
  commit('old fixture');
}

test('redistill replaces the old notes of a source and cleans up what pointed at them', async () => {
  oldFixture();
  assert.deepEqual(verifyAll(), []);
  assert.ok(RD.redistillTargets().pending.includes(OLD_SRC));
  assert.ok(!RD.redistillTargets().pending.includes(KEEP_SRC), 'already in the new format');
  const cand = R.proposeRelations({ source_id: OLD_SRC, provider: 'test', newClaims: [O2], proposals: [{ from: O2, to: OTHER, type: 'contradicts', label: '라벨', quote: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다' }] }).saved[0];

  prompts.length = 0;
  replies = [reduced([claim({ title: SAME }), claim({ title: '새 형식으로 다시 쓴 주장이 옛 주장을 대신한다' })])];
  const head = git('rev-parse', 'HEAD');
  const r = await RD.runRedistill({ ids: [OLD_SRC] });
  assert.deepEqual({ done: r.done, removed: r.removed, added: r.added }, { done: 1, removed: 3, added: 2 });
  assert.match(prompts[0], /사용자 메모: 평가 참고용/, 'the memo kept in the old source note is passed on');

  assert.ok(!exists(`notes/${O1}.md`) && !exists(`notes/${O2}.md`), 'old notes are gone');
  const same = readDoc(path.join(K, `notes/${SAME}.md`));
  assert.equal(same.data.distill, 2, 'a note whose title came back is rewritten in place');
  assert.ok(same.body.includes('## 맥락') && !same.body.includes('작성자는 이렇게'));
  assert.deepEqual(sourceOf(OLD_SRC).data.claims, [SAME, '새 형식으로 다시 쓴 주장이 옛 주장을 대신한다']);
  assert.equal(sourceOf(OLD_SRC).data.distill, 2);
  assert.ok(sourceOf(OLD_SRC).body.includes('평가 참고용 (사용자 메모)'));

  const topic = readDoc(path.join(K, `topics/${TOPIC}.md`));
  assert.ok(!topic.body.includes(`[[${O1}]]`) && !topic.body.includes(`[[${O2}]]`));
  assert.ok(topic.body.includes(`평가는 실패 읽기에서 시작한다 ${O1}.`), 'a link inside a sentence becomes plain text');
  assert.ok(topic.body.includes(`- [[${SAME}]] — 이어지는 주장`) && topic.body.includes(`- [[${OTHER}]]`), 'lines of surviving notes stay');
  assert.equal(topic.data.notes_count, 2);

  const other = readDoc(path.join(K, `notes/${OTHER}.md`));
  assert.equal(other.data.upstream, undefined, 'a typed relation to a removed note is dropped');
  assert.ok(!other.body.includes('## 관계') && !other.body.includes('## 관련'), 'emptied headings are removed');
  assert.ok(other.body.includes(`출처: [[${KEEP_SRC}|출처]]`));
  assert.equal(R.getRelationCandidate(cand.id).status, 'rejected', 'a pending candidate about a removed note is closed');

  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', `${head}..HEAD`), '1', 'one commit per source');
  assert.match(git('log', '-1', '--format=%an %s'), /^info-pipeline redistill\(ollama\): 20261101-web-old00001 -3 \+2 notes$/);
  assert.ok(!RD.redistillTargets().pending.includes(OLD_SRC));
});

test('a redistill that fails gives approved conversation notes their links back', async () => {
  const id = '20261101-web-old00077';
  const name = '대화 노트가 가리키는 옛 주장이 하나 있다';
  put(`raw/2026/11/${id}.raw.md`, readRaw(OLD_SRC));
  put(`notes/sources/${id}.md`, stringifyDoc({ type: 'source', id, title: '출처', source: 'https://e.com/77', tier: 'deep', raw: `raw/2026/11/${id}.raw.md`, claims: [name] }, `# 출처\n\n[[${id}.raw]]`));
  put(`notes/${name}.md`, stringifyDoc({ type: 'claim', title: name, sources: [id], reflected: true }, `# ${name}\n\n본문이다.\n\n---\n출처: [[${id}|출처]]`));
  put('notes/conversations/대화 노트.md', stringifyDoc({ type: 'note', title: '대화 노트' }, `# 대화 노트\n\n- [[${name}]] 를 떠올렸다`));
  commit('talk');
  const talk = path.join(K, 'notes/conversations/대화 노트.md');
  const before = fs.readFileSync(talk, 'utf8');
  const hook = path.join(K, '.git/hooks/pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  replies = [reduced([claim({ title: '옛 주장을 대신할 새 주장이 하나 생겼다' })])];
  try {
    assert.equal((await RD.runRedistill({ ids: [id] })).done, 0);
  } finally {
    fs.rmSync(hook);
  }
  assert.equal(fs.readFileSync(talk, 'utf8'), before);
  assert.ok(exists(`notes/${name}.md`));
  assert.equal(git('status', '--porcelain'), '');
  RD.retryRedistill();
  for (const f of [`raw/2026/11/${id}.raw.md`, `notes/sources/${id}.md`, `notes/${name}.md`, 'notes/conversations/대화 노트.md']) fs.rmSync(path.join(K, f));
  commit('drop talk');
});

test('a failed redistill leaves the old notes untouched and is not retried until asked', async () => {
  const id = '20261102-web-old00003';
  put(`raw/2026/11/${id}.raw.md`, stringifyDoc({ id, title: '실패할 글', source: `https://example.com/${id}`, platform: 'web' }, RAW + pad(1200)));
  put('notes/실패해도 남아야 하는 옛 주장.md', stringifyDoc({ type: 'claim', title: '실패해도 남아야 하는 옛 주장', sources: [id], reflected: true }, `# 실패해도 남아야 하는 옛 주장\n\n본문.\n\n---\n출처: [[${id}|출처]]`));
  put(`notes/sources/${id}.md`, stringifyDoc({ type: 'source', id, title: '실패할 글', raw: `raw/2026/11/${id}.raw.md`, tier: 'deep', claims: ['실패해도 남아야 하는 옛 주장'] }, `# 실패할 글\n\n## 원문\n- [[${id}.raw|원문 보기]]`));
  commit('old fixture 2');
  const head = git('rev-parse', 'HEAD');

  replies = [reduced([claim({ quotes: [{ text: '지어낸 인용문이다 정말로' }] })])];
  const r = await RD.runRedistill({ limit: 5 });
  assert.equal(r.done, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.ok(exists('notes/실패해도 남아야 하는 옛 주장.md'));
  assert.deepEqual(RD.redistillTargets(), { pending: [], failed: [id] });

  assert.equal(RD.retryRedistill(), 1);
  assert.deepEqual(RD.redistillTargets(), { pending: [id], failed: [] });
  replies = [reduced([claim({ title: '다시 시도하면 새 형식으로 바뀐다' })])];
  assert.equal((await RD.runRedistill({ limit: 5 })).done, 1);
  assert.ok(!exists('notes/실패해도 남아야 하는 옛 주장.md') && exists('notes/다시 시도하면 새 형식으로 바뀐다.md'));
  assert.deepEqual(RD.redistillTargets(), { pending: [], failed: [] });
});

test('redistill does not replace old notes with half of a long text', async () => {
  const id = '20261103-web-old00004';
  const keep = config.limits.rawCharsForLlm;
  config.limits.rawCharsForLlm = 1500;
  try {
    put(`raw/2026/11/${id}.raw.md`, stringifyDoc({ id, title: '긴 옛 글', source: `https://example.com/${id}`, platform: 'web' }, `${RAW}\n\n${pad(1300)}${pad(1300)}`));
    put('notes/긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다.md', stringifyDoc({ type: 'claim', title: '긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다', sources: [id], reflected: true }, `# 긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다\n\n본문.\n\n---\n출처: [[${id}|출처]]`));
    put(`notes/sources/${id}.md`, stringifyDoc({ type: 'source', id, title: '긴 옛 글', raw: `raw/2026/11/${id}.raw.md`, tier: 'deep', claims: ['긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다'] }, `# 긴 옛 글\n\n## 원문\n- [[${id}.raw|원문 보기]]`));
    commit('old fixture 3');
    const head = git('rev-parse', 'HEAD');
    // 첫 구간은 성공, 둘째 구간은 형식 오류만 돌려준다
    replies = [reduced([claim({ title: '앞 구간만 성공한 새 주장' })]), { broken: true }];
    assert.equal((await RD.runRedistill({ ids: [id] })).done, 0);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.ok(exists('notes/긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다.md') && !exists('notes/앞 구간만 성공한 새 주장.md'));
    assert.equal(sourceOf(id).data.distill, undefined, 'still a target');
    assert.deepEqual(RD.redistillTargets().failed, [id]);
    // 다시 시도해 모든 구간이 되면 바뀐다
    RD.retryRedistill();
    replies = [reduced([claim({ title: '모든 구간이 끝나야 옛 주장을 바꾼다' })]), { summary: [], claims: [] }];
    assert.equal((await RD.runRedistill({ ids: [id] })).done, 1);
    assert.ok(!exists('notes/긴 글의 옛 주장은 반쪽 결과로 바뀌지 않는다.md') && exists('notes/모든 구간이 끝나야 옛 주장을 바꾼다.md'));
  } finally {
    config.limits.rawCharsForLlm = keep;
  }
});

test('when everything is redistilled and woven back, empty topic maps are removed once', () => {
  assert.equal(RD.finishRedistill(), null, 'new notes are not woven into topics yet');
  assert.ok(exists('topics/비게 될 주제.md'), 'emptied topics are kept until the end so their names can be reused');
  for (const f of fs.readdirSync(path.join(K, 'notes')).filter((f) => f.endsWith('.md'))) {
    const d = readDoc(path.join(K, 'notes', f));
    if (d.data.reflected !== false) continue;
    put(`notes/${f}`, stringifyDoc({ ...d.data, reflected: true, topics: ['비게 될 주제', TOPIC] }, d.body));
  }
  commit('reflected');
  const light = fs.readdirSync(path.join(K, 'notes/sources')).map((f) => ({ f, d: readDoc(path.join(K, 'notes/sources', f)) })).filter((x) => x.d.data.tier === 'light' && x.d.data.reflected === false);
  assert.ok(light.length, 'a source that was demoted to light is still waiting for reflect');
  assert.equal(RD.finishRedistill(), null, 'light sources must be woven in first too');
  for (const x of light) put(`notes/sources/${x.f}`, stringifyDoc({ ...x.d.data, reflected: true }, x.d.body));
  commit('reflected light');
  const end = RD.finishRedistill();
  assert.deepEqual(end.pruned, ['비게 될 주제']);
  assert.ok(!exists('topics/비게 될 주제.md') && exists(`topics/${TOPIC}.md`));
  assert.deepEqual(readDoc(path.join(K, `notes/${SAME}.md`)).data.topics, [TOPIC], 'removed topic names leave the notes');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(RD.finishRedistill(), null, 'only once');
  assert.deepEqual(verifyAll(), []);
});

// ---------------- 증거와 자동 멈춤(D25) ----------------
const GOOD = '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다';
const verdicts = (...rows) => ({ notes: [{ note: 1, sentences: rows.map((r, i) => ({ n: i + 1, ...(i === 0 && { scope: 'match' }), ...r })) }] });

test('an independent check judges every sentence and believes support only when its quote is in the raw text', async () => {
  const id = enqueue(RAW + pad(1200));
  replies = [reduced([claim({ title: '검수 대상이 되는 주장은 문장마다 판정받는다' })])];
  assert.equal(await runProcess(), 1);
  assert.deepEqual(A.claimSentences(readDoc(path.join(K, 'notes/검수 대상이 되는 주장은 문장마다 판정받는다.md')).body), ['출력을 직접 읽고 실패를 분류해야 무엇을 고칠지 정할 수 있다.', '분류 없이 만든 채점기는 엉뚱한 것을 잰다.'], 'only the claim paragraph, not context or quotes');

  prompts.length = 0;
  replies = [verdicts({ supported: true, quote: GOOD }, { supported: true, quote: GOOD }, { supported: false, reason: '채점기가 엉뚱한 것을 잰다는 말은 원문에 없다' })];
  const a = await A.auditSource(id);
  assert.ok(prompts[0].includes('1. 검수 대상이 되는 주장은') && prompts[0].includes('2. 출력을 직접 읽고') && prompts[0].includes('3. 분류 없이 만든'), 'the title is judged first, then each body sentence');
  assert.deepEqual({ sentences: a.sentences, unverified: a.unverified }, { sentences: 3, unverified: 0 });
  assert.deepEqual(a.unsupported, [{ note: '검수 대상이 되는 주장은 문장마다 판정받는다', sentence: '분류 없이 만든 채점기는 엉뚱한 것을 잰다.', reason: '채점기가 엉뚱한 것을 잰다는 말은 원문에 없다' }]);

  replies = [verdicts({ supported: true, quote: GOOD }, { supported: true, quote: '검수자가 지어낸 근거 구절이다' }, { supported: true, quote: '출력 100개를 직접 읽어야 한다' })];
  const b = await A.auditSource(id);
  assert.deepEqual({ unsupported: b.unsupported.length, unverified: b.unverified }, { unsupported: 0, unverified: 1 }, 'a "supported" verdict with a made-up quote is not counted as support');

  replies = [verdicts({ supported: true, quote: GOOD, scope: undefined }, { supported: true, quote: GOOD }, { supported: true, quote: GOOD })];
  assert.equal((await A.auditSource(id)).unverified, 1, 'a matching quote alone cannot certify the scope of a title');

  replies = [verdicts({ supported: true, quote: GOOD }, { supported: true, quote: GOOD })];
  await assert.rejects(A.auditSource(id), /판정 누락/, 'a reply that skips a sentence is rejected');
  assert.equal(git('status', '--porcelain'), '', 'auditing writes nothing to the knowledge repo');
});

test('redistill stops itself on bad evidence and stays stopped until asked', async () => {
  const ids = [5, 6, 7].map((n) => `20261104-web-old0000${n}`);
  for (const id of ids) {
    put(`raw/2026/11/${id}.raw.md`, stringifyDoc({ id, title: `옛 글 ${id}`, source: `https://example.com/${id}`, platform: 'web' }, RAW + pad(1200)));
    put(`notes/sources/${id}.md`, stringifyDoc({ type: 'source', id, title: `옛 글 ${id}`, raw: `raw/2026/11/${id}.raw.md`, tier: 'deep' }, `# 옛 글\n\n## 원문\n- [[${id}.raw|원문 보기]]`));
  }
  commit('old fixture 4');

  // 세 출처가 이어서 실패하면 남은 것을 더 건드리지 않는다
  replies = [reduced([claim({ quotes: [{ text: '지어낸 인용문이다 정말로' }] })])];
  const bad = await RD.runRedistill({ limit: 10 });
  assert.equal(bad.done, 0);
  assert.match(bad.halted, /3건이 이어서 실패/);
  assert.match(RD.closeRun(bad).line, /⛔ 멈춤/);
  assert.match(RD.redistillStatus().halted.reason, /이어서 실패/);
  prompts.length = 0;
  const idle = await RD.runRedistill({ limit: 10 });
  assert.equal(idle.done + idle.failedNow, 0);
  assert.equal(prompts.length, 0, 'a stopped run does not call any model');
  assert.equal(RD.retryRedistill(), 3);
  assert.equal(RD.resumeRedistill(), true);
  assert.equal(RD.redistillStatus().halted, undefined);

  // 형식은 통과했지만 검수에서 원문 밖 문장이 많으면 멈춘다
  replies = [reduced([claim()])];
  const ok = await RD.runRedistill({ limit: 10 });
  assert.deepEqual({ done: ok.done, halted: ok.halted, ids: ok.ids }, { done: 3, halted: undefined, ids });
  const keep = config.limits.auditMinSentences;
  config.limits.auditMinSentences = 4;
  try {
    replies = [verdicts({ supported: true, quote: GOOD }, { supported: false, reason: '원문에 없다' }, { supported: true, quote: GOOD })];
    const audit = await A.auditBatch(ok.ids);
    assert.deepEqual({ sources: audit.sources, sentences: audit.sentences, unsupported: audit.unsupported }, { sources: 3, sentences: 9, unsupported: 3 }, 'the title is judged as a sentence too');
    const end = RD.closeRun(ok, audit);
    assert.match(end.halted, /9개 중 3개를 원문이 뒷받침하지 않음/);
    assert.match(end.line, /표본 재검수 3건: 문장 9개 중 원문 밖 3개/);
    const last = RD.redistillStatus().runs.at(-1);
    assert.deepEqual({ done: last.done, verify: last.verify, halted: !!last.halted }, { done: 3, verify: [0, 0], halted: true });
  } finally {
    config.limits.auditMinSentences = keep;
  }
  RD.resumeRedistill();

  // 검수를 못 한 실행이 세 번 이어지면 증거 없이 계속하지 않는다
  const nothing = { ...idle, halted: undefined };
  assert.equal(RD.closeRun(nothing, { skipped: '검수 모델 사용량 제한' }).halted, undefined);
  assert.equal(RD.closeRun(nothing, { skipped: '검수 모델 사용량 제한' }).halted, undefined);
  assert.match(RD.closeRun(nothing, { skipped: '검수 모델 사용량 제한' }).halted, /재검수를 3번 이어서/);
  RD.resumeRedistill();
  // 고른 표본을 다 보지 못한 실행도 '못 함'으로 센다
  const partial = { selected: 3, sources: 1, sentences: 3, unsupported: 0, unverified: 0, providers: ['ollama:auditor'], examples: [] };
  RD.closeRun(nothing, partial);
  RD.closeRun(nothing, partial);
  assert.match(RD.closeRun(nothing, partial).halted, /표본 3건 중 1건만 검수/);
  RD.resumeRedistill();

  // 전체 검증 문제가 늘면 멈춘다
  put('notes/깨진 링크를 가진 노트.md', stringifyDoc({ type: 'claim', title: '깨진 링크를 가진 노트', sources: [ids[0]] }, `# 깨진 링크를 가진 노트\n\n[[없는 노트]]\n\n---\n출처: [[${ids[0]}|출처]]`));
  assert.match(RD.closeRun({ ...nothing, done: 1, verifyBefore: 0 }).halted, /검증 문제가 0건에서 1건으로/);
  fs.rmSync(path.join(K, 'notes/깨진 링크를 가진 노트.md'));
  RD.resumeRedistill();
  assert.deepEqual(verifyAll(), []);
});

test('a topic label is rewritten even when its evidence passes review', async () => {
  const noun = '실패 유형 분류와 평가 개선의 상관관계';
  const candidate = reduced([claim({ title: noun })]);
  const ok = { supported: true, quote: GOOD };
  const fixed = '실패를 먼저 분류하면 개선할 방향이 드러난다';
  const id = enqueue(RAW + pad(1200));
  const previous = config.limits.reviewOnDistill;
  config.limits.reviewOnDistill = true;
  try {
    replies = [candidate, candidate, verdicts(ok, ok, ok),
      { claims: [{ note: 1, title: fixed, body: claim().body }] }, verdicts(ok, ok, ok)];
    assert.equal(await runProcess(), 1);
    assert.deepEqual(sourceOf(id).data.claims, [fixed]);
    assert.equal(readDoc(path.join(K, `notes/${fixed}.md`)).data.reviewed, 'ollama:reviewer');
    assert.ok(!exists(`notes/${noun}.md`));
  } finally {
    config.limits.reviewOnDistill = previous;
  }
});

test('repair errors leave rejected claims unpublished and the source available for retry', async () => {
  const rejected = '한 사례로 모든 팀의 결과를 예측할 수 있다';
  const ok = { supported: true, quote: GOOD, scope: 'match' };
  const initial = verdicts({ supported: false, reason: '모든 팀으로 일반화했다' }, ok, ok);
  const candidate = reduced([claim({ title: rejected })]);
  const previous = config.limits.reviewOnDistill;
  config.limits.reviewOnDistill = true;
  try {
    for (const failure of [
      [{ claims: [{ note: 1, title: rejected }] }],
      [{ claims: [{ note: 1, title: '팀별 실패 분류와 평가 결과의 상관관계', body: claim().body }] }],
      [{ claims: [{ note: 1, title: claim().title, body: claim().body }] }, { broken: true }],
    ]) {
      const id = enqueue(RAW + pad(1200));
      replies = [candidate, initial, ...failure];
      assert.equal(await runProcess(), 0);
      assert.equal(Q.all().find((item) => item.id === id).status, 'failed');
      assert.ok(!exists(`notes/${rejected}.md`) && !exists(`notes/sources/${id}.md`));
    }
  } finally {
    config.limits.reviewOnDistill = previous;
  }
});

test('before a note is written another model checks every sentence; flagged ones are rewritten once, then cut', async () => {
  config.limits.reviewOnDistill = true;
  try {
    const id = enqueue(RAW + pad(1200));
    prompts.length = 0;
    const ok = { supported: true, quote: GOOD, scope: 'match' };
    replies = [
      // 증류: 주장 둘
      reduced([
        claim({ title: '실패 유형을 먼저 분류해야 개선 방향이 보인다', body: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다. 그래서 채점기 개발 비용이 절반으로 준다.' }),
        claim({ title: '모든 팀은 반드시 출력을 전부 읽어야만 한다', body: '출력 100개를 직접 읽어야 한다. 자동 채점기는 그 뒤에 만든다.' }),
      ]),
      // 검수: 첫 주장의 둘째 문장과 둘째 주장의 제목을 지적
      { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, supported: false, reason: '비용이 절반으로 준다는 말은 원문에 없다' }] }, { note: 2, sentences: [{ n: 1, supported: true, quote: GOOD, scope: 'broader', reason: '원문은 모든 팀에 강제하지 않는다' }, { n: 2, ...ok }, { n: 3, ...ok }] }] },
      // 고쳐 쓰기
      { claims: [{ note: 1, title: '실패 유형을 먼저 분류해야 개선 방향이 보인다', body: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다. 그래서 채점기 개발이 쉬워진다.' }, { note: 2, title: '출력은 반드시 전부 읽어야만 한다', body: '출력 100개를 직접 읽어야 한다. 자동 채점기는 그 뒤에 만든다.' }] },
      // 다시 검수: 첫 주장의 고친 문장도 원문 밖, 둘째 주장은 제목이 여전히 원문 밖
      { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, supported: false, reason: '쉬워진다는 말도 원문에 없다' }] }, { note: 2, sentences: [{ n: 1, supported: false, reason: '여전히 원문보다 강하다' }, { n: 2, ...ok }, { n: 3, ...ok }] }] },
    ];
    assert.equal(await runProcess(), 1);
    assert.equal(prompts.length, 4, 'distill, check, rewrite, check again');
    assert.match(prompts[2], /비용이 절반으로 준다는 말은 원문에 없다/, 'the rewrite is told what was wrong');
    assert.ok(prompts[2].includes(claim().quotes[0].text) && prompts[2].includes(claim().context) && prompts[2].includes(claim().limits[0]),
      'the writer sees the evidence and limitations that will accompany the repaired title');
    assert.deepEqual(sourceOf(id).data.claims, ['실패 유형을 먼저 분류해야 개선 방향이 보인다'], 'a claim whose title stays unsupported is not written');
    const note = readDoc(path.join(K, 'notes/실패 유형을 먼저 분류해야 개선 방향이 보인다.md'));
    assert.equal(note.data.reviewed, 'ollama:reviewer');
    assert.deepEqual(A.claimSentences(note.body), ['실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다.'], 'a sentence that stays unsupported after one rewrite is cut');
    assert.deepEqual(verifyAll(), []);

    // 검수 응답이 망가지면: 새 수집은 검수 표시 없이 쓰고, 재증류는 옛 노트를 그대로 둔다
    const plain = enqueue(RAW + pad(1200));
    replies = [reduced([claim({ title: '검수가 실패해도 새 글의 노트는 남는다' })]), { broken: true }];
    assert.equal(await runProcess(), 1);
    assert.equal(readDoc(path.join(K, 'notes/검수가 실패해도 새 글의 노트는 남는다.md')).data.reviewed, undefined);
    assert.deepEqual(sourceOf(plain).data.claims, ['검수가 실패해도 새 글의 노트는 남는다']);

    const old = '20261105-web-old00008';
    put(`raw/2026/11/${old}.raw.md`, stringifyDoc({ id: old, title: '검수 없이는 바꾸지 않는 글', source: `https://example.com/${old}`, platform: 'web' }, RAW + pad(1200)));
    put('notes/검수 없이는 바뀌지 않는 옛 주장.md', stringifyDoc({ type: 'claim', title: '검수 없이는 바뀌지 않는 옛 주장', sources: [old], reflected: true }, `# 검수 없이는 바뀌지 않는 옛 주장\n\n본문.\n\n---\n출처: [[${old}|출처]]`));
    put(`notes/sources/${old}.md`, stringifyDoc({ type: 'source', id: old, title: '검수 없이는 바꾸지 않는 글', raw: `raw/2026/11/${old}.raw.md`, tier: 'deep', claims: ['검수 없이는 바뀌지 않는 옛 주장'] }, `# 글\n\n## 원문\n- [[${old}.raw|원문 보기]]`));
    commit('old fixture 5');
    replies = [reduced([claim({ title: '검수를 못 받은 새 주장' })]), { broken: true }];
    const r = await RD.runRedistill({ ids: [old] });
    assert.equal(r.done, 0);
    assert.ok(exists('notes/검수 없이는 바뀌지 않는 옛 주장.md') && !exists('notes/검수를 못 받은 새 주장.md'));
    assert.equal(git('status', '--porcelain'), '');

    // 새 후보 전부가 탈락해도 기존 노트가 틀렸다는 증거는 없다.
    const headBefore = git('rev-parse', 'HEAD');
    const rejectTitle = verdicts({ supported: false, reason: '제목의 범위가 너무 넓다' }, ok, ok);
    replies = [reduced([claim()]), rejectTitle,
      { claims: [{ note: 1, title: claim().title, body: claim().body }] }, rejectTitle];
    const rejected = await RD.runRedistill({ ids: [old] });
    assert.equal(rejected.failedNow, 1);
    assert.equal(rejected.removed, 0);
    assert.equal(git('rev-parse', 'HEAD'), headBefore);
    assert.equal(git('status', '--porcelain'), '');
    assert.deepEqual(sourceOf(old).data.claims, ['검수 없이는 바뀌지 않는 옛 주장']);

    // 커밋이 실패해도 새 노트가 색인에 남지 않는다
    RD.retryRedistill();
    const hook = path.join(K, '.git/hooks/pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    replies = [reduced([claim({ title: '커밋이 막히면 새 주장은 흔적 없이 사라진다' })]), { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, ...ok }] }] }];
    assert.equal((await RD.runRedistill({ ids: [old] })).done, 0);
    fs.rmSync(hook);
    assert.equal(git('status', '--porcelain'), '', 'nothing staged or left behind');
    assert.ok(exists('notes/검수 없이는 바뀌지 않는 옛 주장.md') && !exists('notes/커밋이 막히면 새 주장은 흔적 없이 사라진다.md'));

    // 증류한 모델밖에 없으면 검수한 것으로 치지 않는다
    const keepOrder = config.llm.review;
    config.llm.review = ['ollama'];
    try {
      const alone = enqueue(RAW + pad(1200));
      prompts.length = 0;
      replies = [reduced([claim({ title: '검수할 다른 모델이 없으면 검수 표시도 없다' })])];
      assert.equal(await runProcess(), 1);
      assert.equal(prompts.length, 1, 'the writer is not asked to check its own note');
      assert.equal(readDoc(path.join(K, 'notes/검수할 다른 모델이 없으면 검수 표시도 없다.md')).data.reviewed, undefined);
      assert.deepEqual(sourceOf(alone).data.claims, ['검수할 다른 모델이 없으면 검수 표시도 없다']);
    } finally {
      config.llm.review = keepOrder;
    }

    // 검수자가 든 구절이 원문에 없으면 뒷받침으로 치지 않고 고칠 대상으로 본다
    const loose = enqueue(RAW + pad(1200));
    prompts.length = 0;
    const fake = { supported: true, quote: '검수자가 지어낸 근거 구절이다' };
    replies = [
      reduced([claim({ title: '확인되지 않은 뒷받침은 뒷받침이 아니다', body: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다. 늘었다.' })]),
      { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, ...fake }] }] },
      { claims: [{ note: 1, title: '확인되지 않은 뒷받침은 뒷받침이 아니다', body: '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다. 늘었다.' }] },
      { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, ...fake }] }] },
    ];
    assert.equal(await runProcess(), 1);
    assert.ok(prompts[1].includes('3. 늘었다.'), 'a short sentence is still judged');
    assert.match(prompts[2], /근거로 든 구절이 원문에 없다/);
    assert.deepEqual(A.claimSentences(readDoc(path.join(K, 'notes/확인되지 않은 뒷받침은 뒷받침이 아니다.md')).body), ['실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다.']);
    assert.deepEqual(sourceOf(loose).data.claims, ['확인되지 않은 뒷받침은 뒷받침이 아니다']);

    // 검수를 통과하면 바뀌고, 실행 기록에 검수 수치가 남는다
    RD.retryRedistill();
    replies = [reduced([claim({ title: '검수를 통과한 새 주장이 옛 주장을 대신한다' })]), { notes: [{ note: 1, sentences: [{ n: 1, ...ok }, { n: 2, ...ok }, { n: 3, ...ok }] }] }];
    const done = await RD.runRedistill({ ids: [old] });
    assert.deepEqual(done.review, { sentences: 3, flagged: 0, fixed: 0, cut_sentences: 0, cut_claims: 0 });
    assert.match(RD.closeRun(done).line, /전수 검수 문장 3개 중 지적 0개/);
    assert.equal(readDoc(path.join(K, 'notes/검수를 통과한 새 주장이 옛 주장을 대신한다.md')).data.reviewed, 'ollama:reviewer');
  } finally {
    config.limits.reviewOnDistill = false;
  }
});
