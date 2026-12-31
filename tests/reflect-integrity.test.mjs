import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// 주제 지도 갱신이 앞서 쌓은 내용을 잃지 않는지, 증류가 중간에 끊겨도 노트가 두 벌이 되지 않는지 본다
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reflect-test-'));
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
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`,
  LLM_REDUCE_ORDER: 'ollama',
  LLM_REFLECT_ORDER: 'ollama',
  REVIEW_ON_DISTILL: '0',
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'none',
  OVERVIEW_PER_RUN: '',
  GIT_PUSH: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
});
test.after(() => ollama.close());

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const { gitCommit, readDoc, stringifyDoc, writeFile } = await import('../src/util.ts');
const { verifyAll } = await import('../src/verify.ts');
const { flat, numbersNotInRaw } = await import('../src/distill.ts');
const { normalizeExplained, writeExplainer } = await import('../src/explain.ts');
const { lintProse } = await import('../src/writing.ts');
const Q = await import('../src/queue.ts');
const { runProcess, sourceTitle } = await import('../src/stages/process.ts');
const { refreshOverviews, runReflect } = await import('../src/stages/reflect.ts');

initKnowledge();
const K = config.knowledgeDir;
const git = (...a) => execFileSync('git', a, { cwd: K, encoding: 'utf8' }).trim();
const doc = (rel) => readDoc(path.join(K, rel));
const topic = (name) => doc(`topics/${name}.md`);
const listed = (name) => [...topic(name).body.split('## 노트')[1].matchAll(/^- \[\[([^\]|]+)/gm)].map((m) => m[1]);

const SRC = '20261201-web-aaaaaaaa';
writeFile(path.join(K, `raw/2026/12/${SRC}.raw.md`), stringifyDoc({ type: 'raw', title: '원문', source: 'https://example.com/a' }, '본문'));
writeFile(path.join(K, `notes/sources/${SRC}.md`), stringifyDoc({ type: 'source', id: SRC, title: '원문', tier: 'deep', raw: `raw/2026/12/${SRC}.raw.md`, reflected: true }, `# 원문\n\n[[${SRC}.raw]]`));
const claim = (name, reflected = false) => writeFile(path.join(K, `notes/${name}.md`), stringifyDoc({ type: 'claim', title: name, sources: [SRC], created: '2026-12-01', reflected }, `# ${name}\n\n${name}는 본문이다.\n\n---\n출처: [[${SRC}|원문]]`));
const load = (dir) => fs.readdirSync(path.join(K, dir), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => ({ file: path.join(K, dir, f), ...doc(path.join(dir, f)) }));
const entry = (title, notes, extra = {}) => ({ title, description: '설명이다', notes: notes.map((note) => ({ note, line: `${note}을 설명한다` })), refs: [], ...extra });
const overview = (title, text) => ({ topics: [{ title, overview: text }] });

test('an existing overview is shown to the model with the whole note list, and only fresh notes are marked new', async () => {
  claim('첫째 주장이다');
  claim('둘째 주장이다');
  gitCommit(K, 'seed');
  replies = [{ topics: [entry('LLM Agents', ['첫째 주장이다', '둘째 주장이다'])], related: [] }, overview('LLM Agents', '두 주장은 서로 돕는다 [[첫째 주장이다]].')];
  assert.equal(await runReflect(), 2);
  assert.equal(topic('LLM Agents').data.overview, 2);

  claim('셋째 주장이다');
  gitCommit(K, 'seed');
  prompts.length = 0;
  // 대소문자가 다른 제목으로 답해도 같은 주제다. 덮어쓰지 않고 목록에 보탠다
  replies = [{ topics: [entry('llm agents', ['셋째 주장이다'])], related: [] }, overview('llm agents', '세 주장은 서로 돕는다 [[첫째 주장이다]]. 셋째는 반대한다 [[셋째 주장이다]].')];
  await runReflect();
  assert.match(prompts[1], /두 주장은 서로 돕는다/);
  assert.match(prompts[1], /- \[새\] \[\[셋째 주장이다\]\]/);
  assert.match(prompts[1], /\n- \[\[첫째 주장이다\]\]/);
  assert.deepEqual(fs.readdirSync(path.join(K, 'topics')).filter((f) => f.endsWith('.md')), ['LLM Agents.md']);
  assert.deepEqual(listed('LLM Agents'), ['첫째 주장이다', '둘째 주장이다', '셋째 주장이다']);
  assert.equal(topic('LLM Agents').data.title, 'LLM Agents');
  assert.deepEqual(verifyAll(), []);
});

test('headings, stray links and missing lines in the answer cannot damage the note list', async () => {
  claim('넷째 주장이다');
  gitCommit(K, 'seed');
  replies = [
    { topics: [entry('LLM Agents', ['넷째 주장이다']), { title: 'LLM Agents', notes: [{ note: '넷째 주장이다' }, null, { note: 3 }], refs: 'x' }, null, { title: {} }], related: [{ note: '넷째 주장이다', related: null }, null] },
    overview('LLM Agents', '## 노트\n- 네 주장을 묶는다 [[넷째 주장이다]].\n# 제목\n없는 것을 가리킨다 [[없는 노트]].'),
  ];
  await runReflect();
  assert.equal(listed('LLM Agents').length, 4);
  const { body } = topic('LLM Agents');
  assert.equal(body.match(/^## 노트$/gm).length, 1);
  assert.ok(!/undefined|\[object|\[\[없는 노트/.test(body));
  assert.deepEqual(verifyAll(), []);

  claim('다섯째 $& 주장이다');
  gitCommit(K, 'seed');
  replies = [{ topics: [{ title: 'LLM Agents', notes: [{ note: '다섯째 $& 주장이다' }], refs: [] }], related: [{ note: '다섯째 $& 주장이다', related: ['첫째 주장이다'] }] }, overview('LLM Agents', '다섯 주장을 묶는다 [[첫째 주장이다]].')];
  await runReflect();
  assert.equal(listed('LLM Agents').length, 5);
  assert.ok(topic('LLM Agents').body.includes('- [[다섯째 $& 주장이다]]\n') || topic('LLM Agents').body.trimEnd().endsWith('- [[다섯째 $& 주장이다]]'), 'a note without a line is listed without "— undefined"');
  assert.ok(doc('notes/첫째 주장이다.md').body.includes('- [[다섯째 $& 주장이다]]'));
});

test('a note the model left out is asked for once, then retried on later runs, but not forever', async () => {
  claim('외톨이 주장이다');
  gitCommit(K, 'seed');
  prompts.length = 0;
  replies = [{ topics: [], related: [] }];
  for (const [i, want] of [false, false, true].entries()) {
    await runReflect();
    assert.equal(doc('notes/외톨이 주장이다.md').data.reflected, want, `run ${i + 1}`);
  }
  assert.match(prompts[1], /주제에 넣지 않은 새 노트 1개: 외톨이 주장이다/);
  assert.equal(await runReflect(), 0);
});

test('a topic never takes the name of a note, and a failed overview keeps the old one until the next run', async () => {
  claim('이름 겹침');
  claim('다른 주장이다');
  gitCommit(K, 'seed');
  replies = [{ topics: [entry('이름 겹침', ['이름 겹침', '다른 주장이다'])], related: [] }, { topics: [] }];
  await runReflect();
  assert.equal(topic('이름 겹침 (주제)').data.overview, 'pending');
  assert.deepEqual(verifyAll(), []);
  replies = [overview('이름 겹침', '두 주장을 묶는다 [[다른 주장이다]].')];
  assert.equal(await runReflect(), 0, 'no new notes');
  assert.equal(topic('이름 겹침 (주제)').data.overview, 2);
  assert.match(topic('이름 겹침 (주제)').body, /두 주장을 묶는다/);
  assert.equal(listed('이름 겹침 (주제)').length, 2);
  assert.equal(git('status', '--porcelain'), '');
});

test('old overviews are rewritten only as many as asked, and the lists stay as they were', async () => {
  writeFile(path.join(K, 'topics/옛 주제.md'), stringifyDoc({ type: 'topic', title: '옛 주제', notes_count: 2 }, '# 옛 주제\n\n## 개요\n낡은 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나\n- [[둘째 주장이다]] — 둘\n\n## 참고 자료\n- [[' + SRC + '|원문]] — 자료'));
  gitCommit(K, 'seed');
  assert.equal(await refreshOverviews(0), 0);
  replies = [overview('옛 주제', '새 개요다 [[둘째 주장이다]].')];
  assert.equal(await refreshOverviews(1), 1);
  assert.equal(topic('옛 주제').body.trim(), '# 옛 주제\n\n## 개요\n새 개요다 [[둘째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나\n- [[둘째 주장이다]] — 둘\n\n## 참고 자료\n- [[' + SRC + '|원문]] — 자료');
});

const RAW = '실패를 먼저 읽는 편이 낫다고 팀은 판단했다. 평가 점수는 .69였다.';
let seq = 0;
function captured(tier, title = '글') {
  const id = `20261202-web-0000000${++seq}`;
  const rel = `raw/2026/12/${id}.raw.md`;
  writeFile(path.join(K, rel), stringifyDoc({ type: 'raw', title, source: `https://example.com/${id}`, platform: 'web' }, RAW));
  gitCommit(K, 'raw');
  Q.save({ id, url: `https://example.com/${id}`, platform: 'web', status: 'triaged', tier, raw: rel, origin: 'cli', attempts: 0, created_at: `2026-12-02T00:00:0${seq}`, updated_at: '' });
  return id;
}
const reduced = (title) => ({
  summary: ['팀은 실패를 먼저 읽는다. [[위키링크]]'],
  why_saved: '평가 방법을 참고하려고 저장했다.',
  tags: ['평가'],
  quotes: [],
  claims: title ? [{ title, body: '팀은 실패를 먼저 읽는 편이 낫다고 판단했다. 평가 점수는 0.69였다.', context: '평가를 맡은 팀이 자기 경험을 말했다.', evidence: '경험', quotes: [{ text: '실패를 먼저 읽는 편이 낫다고 팀은 판단했다.' }], limits: [], question: '' }] : [],
});

test('a run killed right after the commit does not write the same notes twice', async () => {
  const id = captured('deep', '제목에 [[링크]]가 있다');
  replies = [reduced('실패를 먼저 읽는 편이 더 낫다고 본다')];
  assert.equal(await runProcess(), 1);
  assert.deepEqual(verifyAll(), [], 'wikilinks in the title and the summary do not become broken links');
  const base = git('rev-parse', 'HEAD~1');
  Q.save({ ...Q.get(id), status: 'triaged', reduce_base: base, relations: undefined }); // 커밋 뒤, 상태를 적기 전에 꺼진 모양
  prompts.length = 0;
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 0, 'no model call');
  assert.deepEqual([Q.get(id).status, Q.get(id).relations, Q.get(id).reduce_base], ['reduced', 'pending', undefined]);
  assert.deepEqual(fs.readdirSync(path.join(K, 'notes')).filter((f) => f.startsWith('실패를 먼저')), ['실패를 먼저 읽는 편이 더 낫다고 본다.md']);

  // reflect 커밋 뒤에 꺼졌으면 다음 reflect가 상태를 끝낸다
  const file = path.join(K, 'notes/실패를 먼저 읽는 편이 더 낫다고 본다.md');
  const d = readDoc(file);
  writeFile(file, stringifyDoc({ ...d.data, reflected: true }, d.body));
  gitCommit(K, 'reflected');
  await runReflect();
  assert.equal(Q.get(id).status, 'done');
});

test('promoting a light source to deep keeps the topics it was woven into', async () => {
  const id = captured('light');
  replies = [reduced()];
  await runProcess();
  const f = path.join(K, `notes/sources/${id}.md`);
  const d = readDoc(f);
  writeFile(f, stringifyDoc({ ...d.data, topics: ['LLM Agents'], reflected: true }, d.body));
  gitCommit(K, 'woven');
  Q.save({ ...Q.get(id), status: 'triaged', tier: 'deep' });
  replies = [reduced('올린 글에서도 실패를 먼저 읽는 편이 낫다')];
  await runProcess();
  assert.deepEqual([doc(`notes/sources/${id}.md`).data.tier, doc(`notes/sources/${id}.md`).data.topics], ['deep', ['LLM Agents']]);
});

test('text rules: objects, decimals, units, sentence length and made-up titles', () => {
  assert.equal(flat({ text: '안의 글' }), '안의 글');
  assert.equal(flat({ other: 1 }), '');
  assert.deepEqual(normalizeExplained({ implications: [{ text: '해 볼 일이다' }, {}] }).implications, ['해 볼 일이다']);
  assert.deepEqual(numbersNotInRaw('0.69와 636억 달러', 'r = .69, $63.6 billion'), []);
  assert.deepEqual(numbersNotInRaw('637억 달러', '$63.6 billion'), ['637']);
  assert.equal(lintProse(['짧은 문장이다.']).length, 0);
  assert.equal(lintProse([`${'긴 문장을 '.repeat(25)}쓴다.`, '中文表現이다.']).length, 2);
  assert.equal(sourceTitle({ title: 'Post by @kim on X', platform: 'x' }, '실패를 먼저 읽는 평가법'), '실패를 먼저 읽는 평가법 (@kim)');
  assert.equal(sourceTitle({ title: '원래 제목', platform: 'web' }, '지은 제목'), '원래 제목');
});

test('a commit by another stage that touched the source note is not taken for a finished reduce', async () => {
  const id = captured('light');
  const base = git('rev-parse', 'HEAD');
  const note = path.join(K, `notes/sources/${id}.md`);
  writeFile(note, stringifyDoc({ type: 'source', title: '글', claims: [] }, '# 글'));
  gitCommit(K, `explain(agy): ${id}`);
  Q.save({ ...Q.get(id), reduce_base: base });
  replies = [reduced('')];
  replies[0].no_claims_reason = '주장이 없다';
  prompts.length = 0;
  assert.equal(await runProcess(), 1);
  assert.equal(prompts.length, 1, 'the model is asked');
  assert.equal(Q.get(id).status, 'reduced');
  Q.save({ ...Q.get(id), status: 'done' });
});

test('a text captured again replaces its old claims in one commit', async () => {
  const id = captured('deep', '다시 받은 글');
  replies = [reduced('처음 받은 글의 주장은 이렇다')];
  await runProcess();
  const topicFile = path.join(K, 'topics/다시 받은 주제.md');
  writeFile(topicFile, stringifyDoc({ type: 'topic', title: '다시 받은 주제', overview: 2, notes_count: 2 }, '# 다시 받은 주제\n\n## 개요\n개요다 [[처음 받은 글의 주장은 이렇다]].\n\n## 노트\n- [[처음 받은 글의 주장은 이렇다]] — 하나\n- [[첫째 주장이다]] — 둘'));
  gitCommit(K, 'topic');
  const base = git('rev-parse', 'HEAD');
  Q.save({ ...Q.get(id), status: 'triaged', tier: 'deep', relations: undefined });
  replies = [reduced('다시 받은 글의 주장은 저렇다')];
  assert.equal(await runProcess(), 1);
  assert.ok(!fs.existsSync(path.join(K, 'notes/처음 받은 글의 주장은 이렇다.md')));
  assert.deepEqual(doc(`notes/sources/${id}.md`).data.claims, ['다시 받은 글의 주장은 저렇다']);
  assert.deepEqual(listed('다시 받은 주제'), ['첫째 주장이다']);
  assert.equal(git('rev-list', '--count', `${base}..HEAD`), '1');
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test("a '!' that arrived after a light commit is not closed with the light result", async () => {
  const id = captured('light', '가볍게 끝난 글');
  replies = [reduced()];
  await runProcess();
  Q.save({ ...Q.get(id), status: 'triaged', tier: 'deep', reduce_base: git('rev-parse', 'HEAD~1') });
  replies = [reduced('나중에 올린 글도 깊게 다시 쓴다')];
  assert.equal(await runProcess(), 1);
  assert.equal(doc(`notes/sources/${id}.md`).data.tier, 'deep');
  assert.ok(fs.existsSync(path.join(K, 'notes/나중에 올린 글도 깊게 다시 쓴다.md')));
});

test('an overview must cite a note on its own list, whatever form the link takes', async () => {
  writeFile(path.join(K, 'topics/인용 주제.md'), stringifyDoc({ type: 'topic', title: '인용 주제', overview: 'pending' }, '# 인용 주제\n\n## 개요\n옛 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나'));
  gitCommit(K, 'seed');
  replies = [overview('인용 주제', '딴 노트를 인용한다 [[없는 노트#절]].')];
  assert.equal(await refreshOverviews(0), 0);
  assert.match(topic('인용 주제').body, /옛 개요/);
  replies = [overview('인용 주제', '새 개요다 [[첫째 주장이다]]. 덧붙인다 [[없는 노트#절]].')];
  assert.equal(await refreshOverviews(0), 1);
  assert.ok(!topic('인용 주제').body.includes('[[없는 노트'));
  assert.deepEqual(verifyAll(), []);
});

test('a topic with only reference sources gets its overview, and the caller learns that overviews changed', async () => {
  writeFile(path.join(K, 'topics/자료 주제.md'), stringifyDoc({ type: 'topic', title: '자료 주제', overview: 'pending' }, `# 자료 주제\n\n## 개요\n옛 개요 [[${SRC}|원문]].\n\n## 참고 자료\n- [[${SRC}|원문]] — 자료`));
  for (const s of load('notes')) if (s.data.reflected === false) writeFile(s.file, stringifyDoc({ ...s.data, reflected: true }, s.body));
  gitCommit(K, 'seed');
  replies = [overview('자료 주제', `자료를 묶은 개요다 [[${SRC}|원문]].`)];
  const more = {};
  assert.equal(await runReflect(more), 0);
  assert.equal(more.overviews, 1);
  assert.equal(topic('자료 주제').data.overview, 2);
});

test('new topics never overwrite each other, and one topic named twice keeps both sets of notes', async () => {
  for (const c of ['가 주장이다', '나 주장이다', '다 주장이다', '라 주장이다']) claim(c);
  claim('겹치는 이름', true);
  writeFile(path.join(K, 'topics/겹치는 이름 (주제).md'), stringifyDoc({ type: 'topic', title: '다른 제목의 주제', overview: 2 }, '# 다른 제목의 주제\n\n## 개요\n있던 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나'));
  gitCommit(K, 'seed');
  // 파일 이름과 제목으로 같은 주제를 두 번 가리킨다
  replies = [
    { topics: [entry('겹치는 이름', ['가 주장이다', '나 주장이다']), entry('다른 제목의 주제', ['다 주장이다']), entry('겹치는 이름 (주제)', ['라 주장이다'])], related: [] },
    { topics: [{ title: '겹치는 이름', overview: '묶는다 [[가 주장이다]].' }, { title: '다른 제목의 주제', overview: '묶는다 [[다 주장이다]].' }] },
  ];
  await runReflect();
  assert.deepEqual(listed('겹치는 이름 (주제 2)').sort(), ['가 주장이다', '나 주장이다']);
  assert.deepEqual(listed('겹치는 이름 (주제)').sort(), ['다 주장이다', '라 주장이다', '첫째 주장이다']);
  assert.deepEqual(verifyAll(), []);
});

// ---- 다시 수집한 글이 옛 노트를 잃게 하지 않는지 ----
const again = (id, patch = {}) => Q.save({ ...Q.get(id), status: 'triaged', tier: 'deep', relations: undefined, attempts: 0, error: undefined, ...patch });
const runAll = async (id) => { for (let i = 0; i < 4 && Q.get(id).status === 'triaged'; i++) await runProcess(); };

test('a recaptured text triaged as light, or without any claim, never deletes the old claims', async () => {
  const id = captured('deep', '등급이 바뀐 글');
  replies = [reduced('등급이 바뀌기 전의 주장은 이렇다')];
  await runProcess();
  const old = 'notes/등급이 바뀌기 전의 주장은 이렇다.md';
  const head = git('rev-parse', 'HEAD');
  again(id);
  replies = [{ ...reduced(''), no_claims_reason: '주장이 없다' }];
  await runAll(id);
  assert.ok(fs.existsSync(path.join(K, old)));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.notEqual(Q.get(id).status, 'reduced');
  assert.match(Q.get(id).error, /보존함/);

  again(id, { tier: 'light' });
  replies = [reduced('등급이 바뀐 뒤에도 주장은 이렇다')];
  await runProcess();
  assert.equal(Q.get(id).tier, 'deep');
  assert.deepEqual(doc(`notes/sources/${id}.md`).data.claims, ['등급이 바뀐 뒤에도 주장은 이렇다']);
  assert.ok(!fs.existsSync(path.join(K, old)));
});

test('old claims are not replaced by claims nobody could review', async (t) => {
  const id = captured('deep', '검수 못 받은 글');
  replies = [reduced('검수받지 못한 글의 처음 주장은 이렇다')];
  await runProcess();
  const was = [config.limits.reviewOnDistill, config.llm.review];
  t.after(() => ([config.limits.reviewOnDistill, config.llm.review] = was));
  config.limits.reviewOnDistill = true;
  config.llm.review = ['ollama']; // 쓴 모델뿐이라 검수할 수 없다
  again(id);
  replies = [reduced('검수받지 못한 글의 나중 주장은 저렇다')];
  await runAll(id);
  assert.deepEqual(doc(`notes/sources/${id}.md`).data.claims, ['검수받지 못한 글의 처음 주장은 이렇다']);
  assert.ok(!fs.existsSync(path.join(K, 'notes/검수받지 못한 글의 나중 주장은 저렇다.md')));
});

test('an explainer that quotes text no longer in the raw does not block the replacement', async () => {
  const id = captured('deep', '글이 바뀐 글');
  replies = [reduced('글이 바뀌기 전의 주장은 이렇다')];
  await runProcess();
  writeExplainer(id, { summary: ['팀이 쓴 글이다.'], flow: [{ heading: '판단', text: '팀은 실패를 먼저 읽는다.' }], concepts: [], evidence: [{ text: '실패를 먼저 읽는 편이 낫다고 팀은 판단했다.', gloss: '실패부터 본다.' }], implications: [], dropped: 0, lint: [], covered: 1, total: 1 }, 'ollama');
  gitCommit(K, 'explain');
  assert.deepEqual(verifyAll(), []);
  const rel = Q.get(id).raw;
  git('rm', '-q', rel); // 사람이 원문을 지웠고, 다시 수집한 글은 내용이 바뀌었다
  git('commit', '-qm', 'drop raw');
  writeFile(path.join(K, rel), stringifyDoc({ type: 'raw', title: '글이 바뀐 글', source: `https://example.com/${id}`, platform: 'web' }, '팀은 성공한 사례부터 읽기로 했다. 평가 점수는 .69였다.'));
  gitCommit(K, 'raw again');
  again(id);
  const next = reduced('글이 바뀐 뒤의 주장은 저렇다');
  next.claims[0].body = '팀은 성공한 사례부터 읽는다. 평가 점수는 0.69였다.';
  next.claims[0].quotes = [{ text: '팀은 성공한 사례부터 읽기로 했다.' }];
  replies = [next];
  await runAll(id);
  assert.equal(Q.get(id).status, 'reduced', Q.get(id).error);
  assert.ok(!fs.existsSync(path.join(K, `notes/explainers/${id}.explainer.md`)));
  assert.deepEqual(verifyAll(), []);
  assert.equal(git('status', '--porcelain'), '');
});

test('a replacement that fails gives approved conversation notes their links back', async () => {
  const id = captured('deep', '대화가 가리키는 글');
  replies = [reduced('대화가 가리키는 주장은 이렇다')];
  await runProcess();
  const talk = path.join(K, 'notes/conversations/대화에서 나온 노트.md');
  writeFile(talk, stringifyDoc({ type: 'note', title: '대화에서 나온 노트' }, '# 대화에서 나온 노트\n\n- [[대화가 가리키는 주장은 이렇다]] 를 떠올렸다'));
  gitCommit(K, 'talk');
  const before = fs.readFileSync(talk, 'utf8');
  const hook = path.join(K, '.git/hooks/pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  try {
    again(id);
    replies = [reduced('대화가 가리키던 글의 새 주장은 저렇다')];
    await runProcess();
  } finally {
    fs.rmSync(hook);
  }
  assert.equal(fs.readFileSync(talk, 'utf8'), before);
  assert.equal(git('status', '--porcelain'), '');
});
