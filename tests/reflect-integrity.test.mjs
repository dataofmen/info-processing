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
    if (reply === 'drop') return req.socket.destroy();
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
const { overviewSentences, refreshOverviews, runReflect } = await import('../src/stages/reflect.ts');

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
  assert.equal(topic('LLM Agents').data.overview, 3);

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
  assert.equal(topic('이름 겹침 (주제)').data.overview, 3);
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

test('an overview that says only "the author" is sent back once, and overviews under older rules are rewritten', async () => {
  writeFile(path.join(K, 'topics/말한이 주제.md'), stringifyDoc({ type: 'topic', title: '말한이 주제', overview: 2, notes_count: 99 }, '# 말한이 주제\n\n## 개요\n저자는 그렇게 본다 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나\n- [[둘째 주장이다]] — 둘'));
  gitCommit(K, 'seed author topic');
  prompts.length = 0;
  replies = [overview('말한이 주제', '저자들의 실험에서 그랬다 [[첫째 주장이다]].'), overview('말한이 주제', '한 연구에서 작성자 표시를 지웠다 [[첫째 주장이다]].')];
  assert.equal(await refreshOverviews(1), 1, '낮은 번호의 개요도 다시 쓴다');
  assert.equal(prompts.length, 2);
  assert.match(topic('말한이 주제').body, /## 개요\n한 연구에서/);
  assert.equal(topic('말한이 주제').data.overview, 3);
});

test('a missing topic and a style problem are reported together, because there is only one retry', async () => {
  for (const t of ['가 묶음', '나 묶음']) writeFile(path.join(K, `topics/${t}.md`), stringifyDoc({ type: 'topic', title: t, overview: 'pending' }, `# ${t}\n\n## 개요\n옛 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나`));
  gitCommit(K, 'seed two topics');
  prompts.length = 0;
  replies = [overview('가 묶음', '저자는 그렇게 본다 [[첫째 주장이다]].'), { topics: ['가 묶음', '나 묶음'].map((title) => ({ title, overview: '새 개요다 [[첫째 주장이다]].' })) }];
  assert.equal(await refreshOverviews(0), 2);
  assert.match(prompts[1], /나 묶음[\s\S]*저자는/);
});

test('an overview is checked against the cited notes by another model: fixed once, then unsupported sentences are cut', async () => {
  const saved = { review: config.llm.review, on: config.limits.reviewOnDistill };
  const verdicts = (...ok) => ({ notes: [{ note: 1, sentences: ok.map((supported, i) => ({ n: i + 1, supported, quote: supported ? `${i === 2 ? '둘째' : '첫째'} 주장이다는 본문이다.` : '', reason: supported ? '' : '사용자 비율이 아니다' })) }] });
  const seed = () => {
    writeFile(path.join(K, 'topics/검수 주제.md'), stringifyDoc({ type: 'topic', title: '검수 주제', overview: 'pending' }, '# 검수 주제\n\n## 개요\n옛 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나\n- [[둘째 주장이다]] — 둘'));
    gitCommit(K, 'seed review topic');
    prompts.length = 0;
  };
  const three = (x) => overview('검수 주제', `${x} [[첫째 주장이다]]. 다만 맞는 말이다 [[첫째 주장이다]]. 또 맞다 [[둘째 주장이다]].`);
  Object.assign(config.limits, { reviewOnDistill: true });
  config.llm.review = ['ollama:judge'];
  try {
    seed();
    replies = [three('사용자의 11%가 실패했다'), verdicts(false, true, true), three('시도의 11%가 실패했다'), verdicts(true, true, true)];
    assert.equal(await refreshOverviews(0), 1);
    assert.match(prompts[0], /본문: 첫째 주장이다는 본문이다/, '한 줄 설명만이 아니라 노트 본문을 보고 쓴다');
    assert.match(prompts[2], /"사용자의 11%가 실패했다\." — 사용자 비율이 아니다/);
    assert.match(topic('검수 주제').body, /## 개요\n시도의 11%가/);

    seed();
    replies = [three('틀렸다'), verdicts(false, true, true), three('여전히 틀렸다'), verdicts(false, true, true)];
    assert.equal(await refreshOverviews(0), 1);
    assert.match(topic('검수 주제').body, /## 개요\n맞는 말이다 \[\[첫째 주장이다\]\]\. 또 맞다/, '지운 문장을 잇던 말도 뗀다');

    seed();
    replies = [three('틀렸다'), verdicts(false, false, true), three('여전히 틀렸다'), verdicts(false, false, true)];
    assert.equal(await refreshOverviews(0), 0, '한 문장만 남으면 옛 개요를 둔다');
    assert.match(topic('검수 주제').body, /옛 개요/);

    // 근거 구절이 그 문장이 인용한 노트에 없으면(다른 노트에만 있으면) 뒷받침으로 치지 않는다
    seed();
    const swapped = verdicts(true, true, true);
    swapped.notes[0].sentences[2].quote = '첫째 주장이다는 본문이다.';
    replies = [three('맞다'), swapped, three('맞다'), swapped];
    assert.equal(await refreshOverviews(0), 1);
    assert.match(prompts[1], /3\. 또 맞다\. \(인용: 둘째 주장이다\)/);
    assert.doesNotMatch(topic('검수 주제').body, /또 맞다/);

    seed();
    replies = [three('검수가 안 된다'), { notes: [] }];
    assert.equal(await refreshOverviews(0), 0, '검수받지 못한 개요는 쓰지 않는다');
    assert.equal(topic('검수 주제').data.overview, 'pending');
  } finally {
    config.llm.review = saved.review;
    config.limits.reviewOnDistill = saved.on;
    fs.rmSync(path.join(K, 'topics/검수 주제.md'));
    gitCommit(K, 'drop review topic');
  }
});

test('one connection failure costs only its own batch of overviews; two in a row stop the run', async () => {
  const names = Array.from({ length: 9 }, (_, i) => `연결 주제 ${i + 1}`);
  const file = (t) => path.join(K, `topics/${t}.md`);
  const seed = (mark) => {
    for (const t of names) writeFile(file(t), stringifyDoc({ type: 'topic', title: t, overview: 'pending' }, `# ${t}\n\n## 개요\n옛 개요 ${mark} [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나`));
    gitCommit(K, `seed ${mark}`);
    prompts.length = 0;
  };
  const all = { topics: names.map((title) => ({ title, overview: '새 개요다 [[첫째 주장이다]].' })) };
  try {
    seed('하나');
    replies = ['drop', all];
    assert.equal(await refreshOverviews(0), 6);
    assert.equal(names.filter((t) => topic(t).data.overview === 'pending').length, 3, '실패한 묶음만 다음 실행으로 남는다');

    seed('둘');
    replies = ['drop', all, 'drop', all];
    assert.equal(await refreshOverviews(0), 3, '사이에 성공하면 연속으로 세지 않는다');
    assert.equal(prompts.length, 3);

    seed('셋');
    replies = ['drop', 'drop', all];
    assert.equal(await refreshOverviews(0), 0);
    assert.equal(prompts.length, 2, '두 번 이어지면 남은 묶음은 부르지 않는다');
  } finally {
    for (const t of names) fs.rmSync(file(t));
    gitCommit(K, 'drop outage topics');
  }
});

test('a topic that keeps failing goes to the back and is given up after three tries, so it cannot starve the rest', async () => {
  const add = (t, n, link = '첫째 주장이다') => writeFile(path.join(K, `topics/${t}.md`), stringifyDoc({ type: 'topic', title: t, notes_count: n }, `# ${t}\n\n## 개요\n옛 개요 [[첫째 주장이다]].\n\n## 노트\n- [[${link}]] — 하나`));
  const good = (t) => overview(t, '새 개요다 [[첫째 주장이다]].');
  const drop = (...ts) => (ts.forEach((t) => fs.rmSync(path.join(K, `topics/${t}.md`))), gitCommit(K, 'drop'));
  add('막히는 주제', 9);
  add('다음 주제', 1);
  gitCommit(K, 'seed tries');
  replies = [{ topics: [] }];
  assert.equal(await refreshOverviews(1), 0);
  assert.equal(topic('막히는 주제').data.overview_tries, 'v3-1');
  assert.equal(git('status', '--porcelain'), '');
  replies = [good('다음 주제')];
  assert.equal(await refreshOverviews(1), 1, '노트가 적어도 실패하지 않은 주제가 먼저다');
  assert.equal(topic('다음 주제').data.overview, 3);
  replies = [{ topics: [] }];
  await refreshOverviews(1);
  await refreshOverviews(1);
  assert.equal(topic('막히는 주제').data.overview_tries, 'v3-3');
  prompts.length = 0;
  assert.equal(await refreshOverviews(1), 0);
  assert.equal(prompts.length, 0, '세 번 실패한 주제로는 모델을 부르지 않는다');
  assert.match(topic('막히는 주제').body, /옛 개요/);
  drop('막히는 주제', '다음 주제');

  // 연결 문제는 몇 번이 되어도 포기하지 않는다
  add('끊기는 주제', 1);
  gitCommit(K, 'seed outage');
  replies = ['drop'];
  for (let i = 0; i < 4; i++) await refreshOverviews(1);
  assert.equal(topic('끊기는 주제').data.overview_tries, 'v3-2');
  replies = [good('끊기는 주제')];
  assert.equal(await refreshOverviews(1), 1);
  assert.equal(topic('끊기는 주제').data.overview_tries, undefined);
  drop('끊기는 주제');

  // 한 주제의 끊긴 링크가 나머지 주제의 개요를 버리게 하지 않는다
  add('깨진 주제', 2, '첫째 주장이다]] — 하나\n- [[사라진 노트');
  add('멀쩡한 주제', 1);
  gitCommit(K, 'seed broken');
  replies = [{ topics: ['깨진 주제', '멀쩡한 주제'].map((title) => ({ title, overview: '새 개요다 [[첫째 주장이다]].' })) }];
  assert.equal(await refreshOverviews(2), 1);
  assert.match(topic('깨진 주제').body, /옛 개요/);
  assert.equal(topic('멀쩡한 주제').data.overview, 3);
  drop('깨진 주제', '멀쩡한 주제');
});

test('overview sentences are not split inside a note name, and a link after the period stays with its sentence', () => {
  assert.deepEqual(overviewSentences('값은 3.5배다 [[GPT 3.5. 노트다]]. 끝났다. [[둘]] 다르다 [[a]], [[b]].\n\n마지막이다 [[c?  d]].'), ['값은 3.5배다 [[GPT 3.5. 노트다]].', '끝났다. [[둘]]', '다르다 [[a]], [[b]].', '마지막이다 [[c?  d]].']);
  assert.deepEqual(overviewSentences('Dr. Kim은 GPT-4 vs. Claude를 견줬다 [[a]]. 끝났다 [[b]].'), ['Dr. Kim은 GPT-4 vs. Claude를 견줬다 [[a]].', '끝났다 [[b]].']);
  for (const x of ['가다? [[a]]\n\n[[b]] 나다.', '가다 [[a]].\n\n[[b]] 나다.']) assert.deepEqual(overviewSentences(x), [x], '인용으로 시작하는 문단은 떼지 않는다');
});

test('an overview must cite a note on its own list, whatever form the link takes', async () => {
  writeFile(path.join(K, 'topics/인용 주제.md'), stringifyDoc({ type: 'topic', title: '인용 주제', overview: 'pending' }, '# 인용 주제\n\n## 개요\n옛 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나'));
  gitCommit(K, 'seed');
  replies = [overview('인용 주제', '딴 노트를 인용한다 [[없는 노트#절]].')];
  assert.equal(await refreshOverviews(0), 0);
  assert.match(topic('인용 주제').body, /옛 개요/);
  replies = [overview('인용 주제', '새 개요다 [[첫째 주장이다]], [[없는 노트]]. 덧붙인다 [[없는 노트#절]].')];
  assert.equal(await refreshOverviews(0), 1);
  assert.match(topic('인용 주제').body, /새 개요다 \[\[첫째 주장이다\]\]\. 덧붙인다\.\n/, '없는 노트의 이름이 문장 뒤에 글자로 남지 않는다');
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
  assert.equal(topic('자료 주제').data.overview, 3);
});

test('new topics never overwrite each other, and one topic named twice keeps both sets of notes', async () => {
  for (const c of ['가 주장이다', '나 주장이다', '다 주장이다', '라 주장이다']) claim(c);
  claim('겹치는 이름', true);
  writeFile(path.join(K, 'topics/겹치는 이름 (주제).md'), stringifyDoc({ type: 'topic', title: '다른 제목의 주제', overview: 3 }, '# 다른 제목의 주제\n\n## 개요\n있던 개요 [[첫째 주장이다]].\n\n## 노트\n- [[첫째 주장이다]] — 하나'));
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

// ---- 원문이 지워진 글을 다시 보내면 새 id로 받고, 남아 있는 옛 노트는 건드리지 않는다 ----
test('a text whose raw was deleted is captured under a new id while its notes remain', async () => {
  const id = captured('deep', '다시 받은 글');
  replies = [reduced('처음 받은 글의 주장은 이렇다')];
  await runProcess();
  writeExplainer(id, { summary: ['팀이 쓴 글이다.'], flow: [{ heading: '판단', text: '팀은 실패를 먼저 읽는다.' }], concepts: [], evidence: [{ text: '실패를 먼저 읽는 편이 낫다고 팀은 판단했다.', gloss: '실패부터 본다.' }], implications: [], dropped: 0, lint: [], covered: 1, total: 1 }, 'ollama');
  writeFile(path.join(K, 'notes/conversations/대화에서 나온 노트.md'), stringifyDoc({ type: 'note', title: '대화에서 나온 노트' }, `# 대화에서 나온 노트\n\n- [[처음 받은 글의 주장은 이렇다]] 를 떠올렸다\n- [[${id}.explainer]] 를 봤다`));
  gitCommit(K, 'seed');
  Q.save({ ...Q.get(id), status: 'done' });
  git('rm', '-q', Q.get(id).raw); // 사람이 원문만 지웠다
  gitCommit(K, 'drop raw');
  const tree = git('ls-tree', '-r', 'HEAD', 'notes', 'topics').split('\n');

  const r = Q.enqueue({ url: Q.get(id).url, memo: '다시', origin: 'cli' });
  assert.deepEqual([r.requeued, r.item.status, r.item.memo, r.item.raw], [true, 'queued', '다시', undefined]);
  assert.notEqual(r.item.id, id);
  assert.equal(Q.get(id).status, 'done');
  assert.equal(Q.findByUrl(Q.get(id).url).id, r.item.id, 'the new item answers for the address from now on');

  const rel = `raw/2026/12/${r.item.id}.raw.md`;
  writeFile(path.join(K, rel), stringifyDoc({ type: 'raw', title: '다시 받은 글', source: r.item.url, platform: 'web' }, '팀은 성공한 사례부터 읽기로 했다. 평가 점수는 .69였다.'));
  gitCommit(K, 'raw again');
  Q.save({ ...r.item, status: 'triaged', tier: 'deep', raw: rel });
  const next = reduced('다시 받은 글의 주장은 저렇다');
  next.claims[0].body = '팀은 성공한 사례부터 읽는다. 평가 점수는 0.69였다.';
  next.claims[0].quotes = [{ text: '팀은 성공한 사례부터 읽기로 했다.' }];
  replies = [next];
  assert.equal(await runProcess(), 1);
  assert.deepEqual(doc(`notes/sources/${r.item.id}.md`).data.claims, ['다시 받은 글의 주장은 저렇다']);
  const now = new Set(git('ls-tree', '-r', 'HEAD', 'notes', 'topics').split('\n'));
  assert.deepEqual(tree.filter((l) => !now.has(l)), [], 'every earlier note is unchanged');
  assert.equal(git('status', '--porcelain'), '');
});

test('promoting or retrying a text whose raw was deleted also leaves its notes alone, and without notes the id is reused', () => {
  const seed = (n, status, notes) => {
    const id = `20261203-web-0000000${n}`;
    if (notes) writeFile(path.join(K, `notes/sources/${id}.md`), stringifyDoc({ type: 'source', id, title: '글' }, '# 글'));
    return Q.save({ id, url: `https://example.com/gone-${n}`, platform: 'web', status, tier: 'light', raw: `raw/2026/12/${id}.raw.md`, origin: 'cli', attempts: 1, created_at: '2026-12-03T00:00:00', updated_at: '' });
  };
  const a = seed(1, 'done', true);
  const up = Q.promote(a.id);
  assert.ok(up.ok && up.item.id === `${a.id}-2` && up.item.force_deep && up.message.includes(up.item.id));
  assert.match(Q.promote(a.id).message, /아직 수집 전/, 'a second click does not queue another copy');
  assert.ok(!Q.get(`${a.id}-3`));
  const b = seed(2, 'failed', true);
  assert.equal(Q.save(Q.recapture(b)).id, `${b.id}-2`);
  assert.equal(Q.get(b.id).status, 'done', 'retry does not pick the old item again');
  const c = seed(3, 'done', false);
  assert.equal(Q.recapture(c).id, c.id);
  for (const i of Q.all()) if (i.status === 'queued') Q.save({ ...i, status: 'done' });
});

test('a raw deleted without a commit is not missing, and a file sent again replaces the dead upload', () => {
  const id = captured('light');
  Q.save({ ...Q.get(id), status: 'done' });
  fs.rmSync(path.join(K, Q.get(id).raw));
  const r = Q.enqueue({ url: Q.get(id).url, origin: 'cli' });
  assert.deepEqual([r.duplicate, r.item.id], [true, id], 'the next stage restores it from git');
  git('checkout', '--', 'raw');

  const up = (n) => (writeFile(path.join(root, `up-${n}.md`), '같은 내용'), path.join(root, `up-${n}.md`));
  const first = Q.enqueue({ file: up(1), name: 'a.md', origin: 'web' }).item;
  Q.save({ ...first, status: 'failed', error: 'ENOENT' });
  const again = Q.enqueue({ file: up(2), name: 'a.md', forceDeep: true, origin: 'web' });
  assert.deepEqual([again.duplicate, again.item.id, again.item.force_deep, again.item.file], [false, first.id, true, up(2)]);
  Q.save({ ...again.item, status: 'done' });
});
