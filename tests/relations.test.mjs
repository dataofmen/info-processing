import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// claim 사이의 유형 관계(D23): 제안은 후보로만, 구절은 원문과 대조, 승인된 것만 출발 노트에 쓴다
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relations-test-'));

// 가짜 Ollama: 관계 제안 응답을 바꿔 가며 받은 프롬프트를 모은다
let reply = { relations: [] };
const prompts = [];
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.url !== '/api/chat') return res.writeHead(404).end('{}');
    prompts.push(JSON.parse(body).messages[0].content);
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
  LLM_RELATE_ORDER: 'ollama',
  LLM_REDUCE_ORDER: 'ollama',
  REVIEW_ON_DISTILL: '0',
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'off', // 해설 노트는 tests/explain.test.mjs에서 본다
  MCP_TOKEN: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const { stringifyDoc, readDoc, recoverInterrupted, withLock } = await import('../src/util.ts');
const { verifyAll } = await import('../src/verify.ts');
const Q = await import('../src/queue.ts');
const R = await import('../src/relations.ts');
const { runRelate } = await import('../src/stages/relate.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { buildIndex } = await import('../src/indexer.ts');
const { app } = await import('../src/web/server.ts');
const { TOOL_NAMES } = await import('../src/mcp.ts');

const K = config.knowledgeDir;
const git = (...a) => execFileSync('git', a, { cwd: K, encoding: 'utf8' }).trim();
const put = (rel, s) => {
  fs.mkdirSync(path.dirname(path.join(K, rel)), { recursive: true });
  fs.writeFileSync(path.join(K, rel), s);
};
const read = (rel) => fs.readFileSync(path.join(K, rel), 'utf8');
const dirty = () => git('status', '--porcelain');

const SRC = '20261130-web-aaaa1111';
const OLD = '20261101-web-bbbb2222';
const A = '실패 유형 분류가 개선보다 먼저다';
const B = '정답률만 보면 회귀를 놓친다';
const E = '평가 지표는 제품 목표에서 나온다';
const X = '무관한 주제의 주장';
const TOPIC = 'LLM 평가';
const QUOTE = '실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다';

const claim = (title, source, topics, extra = '') =>
  stringifyDoc({ type: 'claim', title, sources: [source], tags: ['llm-평가'], created: '2026-11-30T00:00:00.000Z', processed_by: 'test', reflected: true, topics }, `# ${title}\n\n본문.${extra}\n\n---\n출처: [[${source}|출처]]`);

initKnowledge();
put(`raw/2026/11/${SRC}.raw.md`, stringifyDoc({ id: SRC, title: '평가 글', source: 'https://example.com/eval' }, `측정이 먼저다. 실패 유형을 분류하지 않으면\n개선할 방향을 알 수 없다.\n\n<!-- p.2 -->\n반면 정답률만 보는 팀은 **회귀**를 놓친다. 비용은 $& 만큼 든다. 원문은 [[지식 노트]]를 연결한다.`));
put(`raw/2026/11/${OLD}.raw.md`, stringifyDoc({ id: OLD, title: '예전 글', source: 'https://example.com/old' }, '지표는 제품 목표에서 나온다.'));
for (const id of [SRC, OLD]) put(`notes/sources/${id}.md`, stringifyDoc({ type: 'source', id, title: id, raw: `raw/2026/11/${id}.raw.md`, tier: 'deep', claims: id === SRC ? [A, B] : [E, X] }, `# ${id}\n\n## 원문\n- [[${id}.raw|원문 보기]]`));
put(`notes/${A}.md`, claim(A, SRC, [TOPIC]));
put(`notes/${B}.md`, claim(B, SRC, [TOPIC], `\n\n## 관련\n- [[${E}]]`));
put(`notes/${E}.md`, claim(E, OLD, [TOPIC]));
put(`notes/${X}.md`, claim(X, OLD, ['다른 주제']));
put(`topics/${TOPIC}.md`, stringifyDoc({ type: 'topic', title: TOPIC }, `# ${TOPIC}\n\n## 노트\n- [[${A}]] — a\n- [[${B}]] — b\n- [[${E}]] — e`));
git('add', '-A');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
assert.deepEqual(verifyAll(), []);

test('a quote counts only if the raw text contains it (wrapping, emphasis and page marks aside)', () => {
  const raw = R.rawBody(SRC);
  assert.ok(R.quoteInRaw(QUOTE, raw), 'line wrap must not matter');
  assert.ok(R.quoteInRaw('반면 정답률만 보는 팀은 회귀를 놓친다', raw), 'emphasis marks must not matter');
  assert.ok(R.quoteInRaw('알 수 없다. 반면 정답률만', raw), 'PDF page marks must not matter');
  assert.equal(R.quoteInRaw('실패 유형을 나누지 않으면 개선 방향을 모른다', raw), false, 'a paraphrase is not a quote');
  assert.equal(R.quoteInRaw('먼저다', raw), false, 'too short to be evidence');
  assert.equal(R.quoteInRaw(QUOTE, null), false);
  assert.equal(R.rawBody('../../self/glossary'), null);
});

test('proposals become candidates only; bad ones are dropped, unverifiable quotes are flagged', () => {
  const head = git('rev-parse', 'HEAD');
  const out = R.proposeRelations({
    source_id: SRC,
    provider: 'test',
    newClaims: [A, B],
    proposals: [
      { from: B, to: A, type: 'upstream', label: '분류가 먼저', quote: QUOTE },
      { from: A, to: B, type: 'symmetry_pair', label: '지어낸 구절', quote: '분류와 정답률은 동전의 양면이라고 저자는 말한다' },
      { from: B, to: A, type: 'upstream', label: '중복', quote: QUOTE },
      { from: A, to: '없는 주장', type: 'upstream', label: 'x', quote: QUOTE },
      { from: A, to: TOPIC, type: 'upstream', label: '주제는 claim이 아님', quote: QUOTE },
      { from: A, to: A, type: 'contradicts', label: 'x', quote: QUOTE },
      { from: A, to: E, type: 'down', label: '없는 타입', quote: QUOTE },
      { from: A, to: E, type: 'contradicts', label: '구절 없음', quote: '' },
      { from: E, to: X, type: 'upstream', label: '이 출처와 무관', quote: QUOTE },
      { from: '../sources/' + SRC, to: A, type: 'upstream', label: 'x', quote: QUOTE },
    ],
  });
  assert.equal(out.saved.length, 2);
  assert.equal(out.dropped.length, 8);
  const [ok, unsure] = out.saved;
  assert.deepEqual([ok.from, ok.to, ok.type, ok.label, ok.source_id, ok.quote_check, ok.status], [B, A, 'upstream', '분류가 먼저', SRC, 'found', 'pending']);
  assert.equal(unsure.quote_check, 'missing');
  // 대칭 쌍은 방향이 없다: 뒤집어 다시 제안해도 새 후보가 생기지 않는다
  assert.equal(R.proposeRelations({ source_id: SRC, provider: 'test', newClaims: [A, B], proposals: [{ from: B, to: A, type: 'symmetry_pair', label: 'x', quote: QUOTE }] }).saved.length, 0);
  assert.equal(R.listRelationCandidates('pending').length, 2);
  assert.equal(git('rev-parse', 'HEAD'), head, 'proposing must not commit');
  assert.equal(dirty(), '', 'proposing must not touch the knowledge repo');
  assert.throws(() => R.getRelationCandidate('../../.env'));
});

test('approval is refused while the quote is not in the raw text; a human-supplied quote is checked the same way', () => {
  const unsure = R.listRelationCandidates('pending').find((c) => c.quote_check === 'missing');
  assert.throws(() => R.reviewRelation(unsure.id, 'approve'), /원문에 없습니다/);
  assert.throws(() => R.reviewRelation(unsure.id, 'approve', { quote: '사람이 지어낸 구절도 통과하지 못한다' }), /원문에 없습니다/);
  assert.equal(R.getRelationCandidate(unsure.id).status, 'pending');
  assert.equal(R.reviewRelation(unsure.id, 'reject').status, 'rejected');
  assert.equal(R.reviewRelation(unsure.id, 'approve').status, 'rejected', 'a decided candidate stays decided');
  assert.equal(dirty(), '');
});

test('only an approved relation is written, on the source claim only, as a wikilink list plus one body line', async () => {
  const c = R.listRelationCandidates('pending')[0];
  assert.equal(R.applyApproved(), 0, 'a pending candidate is never applied');
  assert.equal(dirty(), '');
  const before = { a: read(`notes/${A}.md`), e: read(`notes/${E}.md`) };

  assert.equal(R.reviewRelation(c.id, 'approve').status, 'approved');
  assert.equal(dirty(), '', 'approving in the web UI does not write the note itself');
  assert.equal(await R.applyApprovedNow(), 1);

  const text = read(`notes/${B}.md`);
  assert.ok(text.includes(`upstream:\n  - "[[${A}]]"\n`), 'frontmatter must be a YAML list of quoted wikilinks');
  const { data, body } = readDoc(path.join(K, `notes/${B}.md`));
  assert.deepEqual(data.upstream, [`[[${A}]]`]);
  assert.deepEqual(data.topics, [TOPIC], 'topics stays a plain string list');
  for (const k of ['up', 'down', 'downstream']) assert.equal(data[k], undefined);
  assert.ok(Object.values(data).every((v) => typeof v !== 'object' || Array.isArray(v)), 'no nested objects in frontmatter');
  assert.ok(body.includes(`## 관계\n- upstream:: [[${A}]] — ${QUOTE} ([[${SRC}]])\n\n## 관련\n- [[${E}]]\n\n---\n출처:`), body);
  assert.equal(data.symmetry_pair, undefined);
  assert.equal(data.contradicts, undefined, 'the untyped link under 관련 is not promoted');

  assert.equal(read(`notes/${A}.md`), before.a, 'no inverse relation on the target');
  assert.equal(read(`notes/${E}.md`), before.e);
  assert.equal(dirty(), '', 'the change is committed');
  assert.match(git('log', '-1', '--format=%s'), /^relation: upstream /);
  assert.equal(git('log', '-1', '--format=%an'), 'info-pipeline');
  assert.deepEqual(git('-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').split('\n'), [`notes/${B}.md`], 'only the source claim changes');
  assert.ok(R.getRelationCandidate(c.id).applied_at);
  assert.deepEqual(verifyAll(), []);

  assert.equal(R.applyApproved(), 0, 'applied once');
  assert.deepEqual(recoverInterrupted(K), [], 'nothing is left for the next stage to revert');
});

test('more relations append to the same section; a quote cannot inject links or replacement patterns', () => {
  const doc = readDoc(path.join(K, `notes/${B}.md`));
  const again = R.addRelation(doc, { type: 'upstream', to: A, quote: QUOTE, source_id: SRC });
  assert.equal(again.body, doc.body, 'the same relation is not written twice');
  assert.deepEqual(again.data.upstream, [`[[${A}]]`]);
  const more = R.addRelation(doc, { type: 'contradicts', to: E, quote: '비용은 $& 만큼\n든다 [[없는 노트]]', source_id: SRC });
  assert.deepEqual(more.data.contradicts, [`[[${E}]]`]);
  assert.ok(more.body.includes(`([[${SRC}]])\n- contradicts:: [[${E}]] — 비용은 $& 만큼 든다 [없는 노트] ([[${SRC}]])\n\n## 관련\n`), more.body);
  // 원문에 [[...]]가 들어 있어도 구절은 글자 그대로 대조하고, 노트에 쓸 때만 링크가 되지 않게 푼다
  const [linked] = R.proposeRelations({ source_id: SRC, provider: 'test', newClaims: [A], proposals: [{ from: A, to: B, type: 'contradicts', label: 'x', quote: '원문은 [[지식 노트]]를 연결한다' }] }).saved;
  assert.deepEqual([linked.quote, linked.quote_check], ['원문은 [[지식 노트]]를 연결한다', 'found']);
  assert.ok(R.relationLine(linked).includes('— 원문은 [지식 노트]를 연결한다 ('));
  R.reviewRelation(linked.id, 'reject');
  // 관련·출처 줄이 없는 본문에도 붙는다
  const bare = R.addRelation({ data: { type: 'claim' }, body: '# 제목\n\n본문.' }, { type: 'symmetry_pair', to: A, quote: QUOTE, source_id: SRC });
  assert.ok(bare.body.endsWith(`본문.\n\n## 관계\n- symmetry_pair:: [[${A}]] — ${QUOTE} ([[${SRC}]])\n`));
});

test('verify rejects relation values that are not plain wikilinks to existing claims', () => {
  const rel = `notes/${A}.md`;
  const original = read(rel);
  const base = readDoc(path.join(K, rel));
  const problems = (extra) => {
    put(rel, stringifyDoc({ ...base.data, ...extra }, base.body));
    return verifyAll({ only: [rel] }).join('\n');
  };
  assert.equal(problems({ upstream: [`[[${E}]]`], symmetry_pair: [`[[${B}]]`], contradicts: [] }), '');
  assert.match(problems({ upstream: `[[${E}]]` }), /관계 형식 오류/);
  assert.match(problems({ upstream: [E] }), /관계 형식 오류/);
  assert.match(problems({ upstream: [`[[${E}|별칭]]`] }), /관계 형식 오류/);
  assert.match(problems({ contradicts: [{ note: `[[${E}]]`, quote: 'x' }] }), /관계 형식 오류/);
  assert.match(problems({ symmetry_pair: ['[[없는 주장]]'] }), /깨진 관계/);
  assert.match(problems({ upstream: [`[[${TOPIC}]]`] }), /claim 아님/);
  assert.match(problems({ upstream: [`[[${A}]]`] }), /자기 자신/);
  put(rel, original);
  assert.equal(dirty(), '');
});

test('relate proposes only for newly distilled sources, against claims of the same topic', async () => {
  const item = (id, extra) => Q.save({ id, url: `https://example.com/${id}`, platform: 'web', status: 'done', tier: 'deep', origin: 'cli', attempts: 0, raw: `raw/2026/11/${id}.raw.md`, created_at: '2026-11-30T00:00:00.000Z', updated_at: '', ...extra });
  item(OLD, {}); // D23 전에 증류된 항목: relations 필드가 없다
  item(SRC, { relations: 'pending', status: 'reduced' }); // 아직 주제에 엮이지 않음
  assert.equal(await runRelate(), 0);
  assert.equal(prompts.length, 0, 'no LLM call before reflect, and never for old items');

  item(SRC, { relations: 'pending' });
  reply = {
    relations: [
      { from: A, to: E, type: 'contradicts', label: '목표보다 실패 분류', quote: '측정이 먼저다' + '.' + ' 실패 유형을 분류하지 않으면' },
      { from: E, to: A, type: 'upstream', label: '기존 주장이 출발', quote: '반면 정답률만 보는 팀은 회귀를 놓친다' },
      { from: B, to: E, type: 'upstream', label: '요약한 구절', quote: '정답률만 보면 회귀를 못 본다는 것이 요지다' },
      { from: B, to: X, type: 'contradicts', label: '보여 주지 않은 다른 주제의 주장', quote: QUOTE },
      { from: B, to: E, type: 'related', label: '없는 타입', quote: QUOTE },
    ],
  };
  const head = git('rev-parse', 'HEAD');
  assert.equal(await runRelate(), 3);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(`- ${A}`) && prompts[0].includes(`- ${E}`), 'new claims and same-topic claims are offered');
  assert.ok(!prompts[0].includes(X), 'claims of other topics are not offered');
  assert.ok(prompts[0].includes('실패 유형을 분류하지 않으면'), 'the raw text is in the prompt');

  const made = R.listRelationCandidates('pending');
  assert.deepEqual(made.map((c) => `${c.from}>${c.to}:${c.type}:${c.quote_check}`).sort(), [`${A}>${E}:contradicts:found`, `${B}>${E}:upstream:missing`, `${E}>${A}:upstream:found`].sort());
  assert.ok(made.every((c) => c.source_id === SRC && c.proposed_by === 'ollama'));
  assert.equal(Q.get(SRC).relations, 'done');
  assert.equal(Q.get(OLD).relations, undefined);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(dirty(), '', 'relate writes candidates only');
  assert.equal(await runRelate(), 0);
  assert.equal(prompts.length, 1, 'each source is asked once');
});

test('relations are reviewed in the web UI only: same-origin browser requests, plain-text content, applied under the pipeline lock', async () => {
  const [made] = R.proposeRelations({ source_id: SRC, provider: 'test', newClaims: [A], proposals: [{ from: A, to: X, type: 'symmetry_pair', label: '<script>alert(1)</script>', quote: QUOTE }] }).saved;
  const page = await (await app.request('/ops/relations')).text();
  assert.ok(page.includes('&lt;script&gt;alert(1)') && !page.includes('<script>alert(1)'), 'labels must not render as HTML');
  assert.ok(page.includes('확인 필요'), 'unverified quotes are marked');
  await buildIndex({ embeddings: false }); // 운영 화면은 색인을 읽는다
  assert.match(await (await app.request('/ops')).text(), /href="\/ops\/relations"/);

  // 재증류의 진행·증거·멈춤은 알림이 가지 않아도 운영 화면에서 보인다
  assert.match(await (await app.request('/ops')).text(), /원자 노트 재증류[\s\S]*남은 출처<\/b><span>\d+건/, 'old-format sources are counted');
  const state = path.join(config.stateDir, 'redistill.json');
  fs.writeFileSync(state, JSON.stringify({ failed: {}, started: true, halted: { reason: '검수한 문장 21개 중 7개를 <b>원문</b>이 뒷받침하지 않음', at: '2026-12-01T14:07:59.815Z' }, runs: [{ at: '2026-12-01T14:07:59.815Z', done: 4, failed: 0, removed: 18, added: 13, dropped: 0, lint: 0, loose: 0, verify: [0, 0], review: { sentences: 65, flagged: 2, fixed: 1, cut_sentences: 0, cut_claims: 1 }, audit: { selected: 3, sources: 3, sentences: 21, unsupported: 7, unverified: 0, providers: ['agy:gemini-4-neon-medium'], examples: [] }, halted: '검수한 문장 21개 중 7개를 <b>원문</b>이 뒷받침하지 않음' }] }));
  const ops = await (await app.request('/ops')).text();
  assert.ok(ops.includes('원자 노트 재증류') && ops.includes('⛔ 스스로 멈춤'));
  assert.ok(ops.includes('&lt;b&gt;원문&lt;/b&gt;') && !ops.includes('<b>원문</b>'), 'the stop reason is shown as text');
  assert.ok(ops.includes('<td>18 → 13</td>') && ops.includes('<td>2/65</td>') && ops.includes('<td>7/21</td>'), 'the evidence of the last run is listed');
  fs.rmSync(state);

  const form = (o = {}) => new URLSearchParams({ decision: 'approve', ...o });
  const post = (id, body, site) => app.request(`/ops/relations/${id}`, { method: 'POST', body, headers: site ? { 'sec-fetch-site': site } : {} });
  assert.equal((await post(made.id, form())).status, 403, 'a plain curl from an agent is refused');
  assert.equal((await post(made.id, form(), 'cross-site')).status, 403);
  assert.equal((await post(made.id, new URLSearchParams({ decision: 'publish' }), 'same-origin')).status, 400);
  assert.equal((await post('..%2F..%2F.env', form(), 'same-origin')).status, 400);
  assert.equal(R.getRelationCandidate(made.id).status, 'pending');

  // 구절이 원문에 없던 후보: 지어낸 구절로는 승인되지 않고, 원문 구절을 넣으면 승인된다
  const unsure = R.listRelationCandidates('pending').find((c) => c.quote_check === 'missing');
  assert.equal((await post(unsure.id, form(), 'same-origin')).status, 400);
  assert.equal((await post(unsure.id, form({ quote: '지어낸 구절은 원문에 없다고 나온다' }), 'same-origin')).status, 400);
  assert.equal(R.getRelationCandidate(unsure.id).status, 'pending');

  // 다른 단계가 잠금을 쥐고 있으면 승인만 기록하고, 잠금이 풀린 뒤(다음 단계 시작) 반영된다
  await withLock('pipeline', async () => {
    const res = await post(made.id, form(), 'same-origin');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /다음 단계가 시작할 때/);
    assert.equal(R.getRelationCandidate(made.id).status, 'approved');
    assert.equal(dirty(), '');
  });
  const ok = await post(unsure.id, form({ quote: '반면 정답률만 보는 팀은 회귀를 놓친다' }), 'same-origin');
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /반영하고 커밋했습니다/);
  assert.ok(R.getRelationCandidate(made.id).applied_at, 'the earlier approval is applied too');
  assert.deepEqual(readDoc(path.join(K, `notes/${A}.md`)).data.symmetry_pair, [`[[${X}]]`]);
  const b = readDoc(path.join(K, `notes/${B}.md`));
  assert.deepEqual(b.data.upstream, [`[[${A}]]`, `[[${E}]]`]);
  assert.ok(b.body.includes(`- upstream:: [[${E}]] — 반면 정답률만 보는 팀은 회귀를 놓친다 ([[${SRC}]])`));
  assert.equal(readDoc(path.join(K, `notes/${X}.md`)).data.symmetry_pair, undefined, 'no inverse on the target');
  assert.equal(dirty(), '');
  assert.deepEqual(verifyAll(), []);
});

test('an approved relation whose target vanished is reported, not written', () => {
  const [gone] = R.proposeRelations({ source_id: SRC, provider: 'test', newClaims: [A], proposals: [{ from: A, to: E, type: 'upstream', label: 'x', quote: QUOTE }] }).saved;
  R.reviewRelation(gone.id, 'approve');
  fs.renameSync(path.join(K, `notes/${E}.md`), path.join(root, 'moved.md'));
  assert.equal(R.applyApproved(), 0);
  assert.match(R.getRelationCandidate(gone.id).apply_error, /claim이 없습니다/);
  fs.renameSync(path.join(root, 'moved.md'), path.join(K, `notes/${E}.md`));
  assert.equal(dirty(), '');
});

test('a failed apply can be retried after the cause is fixed', () => {
  const failed = R.listRelationCandidates('approved').find((c) => c.apply_error);
  assert.equal(R.applyApproved(), 0, 'a failed apply is not retried on its own');
  assert.equal(R.retryFailedApplies(), 1);
  assert.equal(R.applyApproved(), 1);
  assert.ok(R.getRelationCandidate(failed.id).applied_at);
  assert.deepEqual(readDoc(path.join(K, `notes/${A}.md`)).data.upstream, [`[[${E}]]`]);
  assert.equal(dirty(), '');
});

test('a note written but not committed is restored when the apply breaks midway', () => {
  const [c] = R.proposeRelations({ source_id: SRC, provider: 'test', newClaims: [B], proposals: [{ from: B, to: X, type: 'contradicts', label: 'x', quote: QUOTE }] }).saved;
  R.reviewRelation(c.id, 'approve');
  const before = read(`notes/${B}.md`);
  // 커밋이 실패하게 만든다(훅이 거절)
  const hook = path.join(K, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(R.applyApproved(), 0);
  fs.rmSync(hook);
  assert.equal(read(`notes/${B}.md`), before, 'the half-applied note must not stay for the next stage to commit');
  assert.equal(dirty(), '');
  assert.ok(R.getRelationCandidate(c.id).apply_error);
  R.retryFailedApplies();
  assert.equal(R.applyApproved(), 1);
  assert.deepEqual(readDoc(path.join(K, `notes/${B}.md`)).data.contradicts, [`[[${X}]]`]);
  assert.equal(dirty(), '');
});

test('distilling a source marks it for relation proposals only when it produced claims', async () => {
  const mk = (id, tier) => {
    put(`raw/2026/11/${id}.raw.md`, stringifyDoc({ id, title: `글 ${id}`, source: `https://example.com/${id}`, platform: 'web', word_count: 100 }, '새 글의 본문이다. 관계는 여기서 정하지 않는다.'));
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', `raw ${id}`);
    return Q.save({ id, url: `https://example.com/${id}`, platform: 'web', status: 'triaged', tier, origin: 'cli', attempts: 0, raw: `raw/2026/11/${id}.raw.md`, created_at: '2026-11-30T01:00:00.000Z', updated_at: '' });
  };
  mk('20261130-web-cccc3333', 'deep');
  mk('20261130-web-dddd4444', 'light');
  reply = { summary: ['요약'], why_saved: '이유', quotes: [], tags: ['t'], claims: [{ title: '새로 증류된 주장은 관계 없이 태어난다', body: '새 글의 주장은 관계 없이 태어난다. 관계는 따로 정한다.', context: '시험용 글에서 관계를 다루는 방식을 설명한 대목이다.', quotes: [{ text: '관계는 여기서 정하지 않는다.' }] }] };
  const before = R.listRelationCandidates().length;
  assert.equal(await runProcess(), 2);
  assert.equal(Q.get('20261130-web-cccc3333').relations, 'pending');
  assert.equal(Q.get('20261130-web-dddd4444').relations, undefined, 'a light source has no claims to relate');
  const made = readDoc(path.join(K, 'notes/새로 증류된 주장은 관계 없이 태어난다.md')).data;
  for (const k of ['upstream', 'symmetry_pair', 'contradicts']) assert.equal(made[k], undefined, 'reduce itself never writes relations');
  assert.equal(R.listRelationCandidates().length, before);
});

test('no MCP tool reviews relations', () => {
  assert.ok(!TOOL_NAMES.some((n) => /relation|approve|review/.test(n)));
});
