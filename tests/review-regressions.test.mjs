// PR #32 리뷰에서 나온 결함의 회귀 테스트: 입력 주소, X 글 표시, 숫자 대조, 큐, 알림, 색인, 검색
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-regressions-'));
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);

// 가짜 텔레그램: ok가 아니면 보내지 못한 것이 확실한 400으로 답한다
let telegramOk = true;
const sent = [];
const telegram = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    sent.push(JSON.parse(body).text);
    res.writeHead(telegramOk ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: telegramOk, result: {}, description: 'x' }));
  });
});
await new Promise((r) => telegram.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  TZ: 'Asia/Seoul',
  PATH: `${bin}:${process.env.PATH}`,
  STATE_DIR: path.join(root, 'state'),
  QUEUE_DIR: path.join(root, 'state', 'queue'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  ASSETS_DIR: path.join(root, 'assets'),
  INDEX_DB: path.join(root, 'index', 'index.db'),
  OLLAMA_URL: 'http://127.0.0.1:9',
  VAULT_DIR: '',
  WEB_URL: '',
  LLM_TRIAGE_ORDER: 'claude',
  TELEGRAM_BOT_TOKEN: 'test',
  TELEGRAM_CHAT_ID: '1',
  TELEGRAM_API_URL: `http://127.0.0.1:${telegram.address().port}`,
  IMGUR_CLIENT_ID: 'cid',
  IMGUR_CLIENT_SECRET: 'csec',
  IMGUR_REFRESH_TOKEN: 'rtok',
  GIT_PUSH: '',
});

const { config } = await import('../src/config.ts');
const { parseCaptureText } = await import('../src/capture-input.ts');
const { articleMarkdown, arxivTitle } = await import('../src/capture/extract.ts');
const { storeImages, resetImgurState } = await import('../src/capture/assets.ts');
const { numbersNotInRaw } = await import('../src/distill.ts');
const { cutSentences } = await import('../src/explain.ts');
const { initKnowledge } = await import('../src/init.ts');
const { gitCommit, stringifyDoc, writeFile } = await import('../src/util.ts');
const { ask, OutageError } = await import('../src/llm/runners.ts');
const { alertOnce } = await import('../src/pipeline.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { buildIndex, buildIndexIsolated } = await import('../src/indexer.ts');
const { bodyPart, outlinks, search } = await import('../src/query.ts');
const { app } = await import('../src/web/server.ts');
const { hash } = await import('../src/util.ts');
const Q = await import('../src/queue.ts');

initKnowledge();
test.after(() => {
  telegram.close();
  telegram.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
});
const K = config.knowledgeDir;
const put = (rel, data, body) => writeFile(path.join(K, rel), stringifyDoc(data, body));
const claude = (code) => fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('error',()=>{});process.stdin.on('end',()=>{${code}});\n`, { mode: 0o755 });

test('search words keep paired quotes and a last letter that looks like a particle', () => {
  const urls = (s) => parseCaptureText(s).urls;
  assert.deepEqual(urls('https://e.com/s?q=「야생학습」'), ['https://e.com/s?q=「야생학습」']);
  assert.deepEqual(urls('https://e.com/s?q=a+“b”'), ['https://e.com/s?q=a+“b”']);
  assert.deepEqual(urls('「https://e.com/a」를 저장'), ['https://e.com/a']);
  assert.deepEqual(urls('https://e.com/s?q=AI로'), ['https://e.com/s?q=AI로']);
  assert.deepEqual(urls('https://e.com/나'), ['https://e.com/나']);
  assert.deepEqual(urls('https://e.com/post를 저장'), ['https://e.com/post']);
  assert.deepEqual(urls('https://e.com/를 저장'), ['https://e.com/']);
  assert.deepEqual(urls('https://youtu.be/w?v=abc를 저장'), ['https://youtu.be/w?v=abc']);
});

test('a particle after a closing bracket, or before more words, is not part of the address', () => {
  const urls = (s) => parseCaptureText(s).urls;
  assert.deepEqual(urls('(https://e.com/s?q=abc)를 저장'), ['https://e.com/s?q=abc']);
  assert.deepEqual(urls('[글](https://a.com/?title=foo)은 좋다'), ['https://a.com/?title=foo']);
  assert.deepEqual(urls('https://e.com/s?q=“책”을 저장'), ['https://e.com/s?q=“책”']);
  for (const tail of ['의 글', '가 발표', '로 이동']) assert.deepEqual(urls(`https://openai.com/${tail}`), ['https://openai.com/'], tail);
  assert.deepEqual(urls('https://e.com/나\n메모'), ['https://e.com/나']);
  assert.deepEqual(urls('https://e.com/나 https://e.com/b'), ['https://e.com/나', 'https://e.com/b']);
  for (const t of ['<https://e.com/나>', '"https://e.com/나"', '“https://e.com/나”를 저장', '<https://e.com/나|제목>', '[https://e.com/나](https://e.com/나)', 'https://e.com/나 !', '(https://e.com/나) 읽어보기', '[제목](https://e.com/나) 읽기', '`https://e.com/나` 메모', '**https://e.com/나** 메모', 'https://e.com/나, 나중에 읽기', '[https://e.com/나](https://e.com/나) 메모']) assert.deepEqual(urls(t), ['https://e.com/나'], t);
  for (const u of ['https://e.com/wiki/너와_나', 'https://e.com/entry/너와-나', 'https://e.com/w?title=너와_나']) assert.deepEqual([urls(u), urls(`(${u})`)], [[u], [u]]);
  for (const t of ['https://e.com/나 - https://e.com/b', 'https://e.com/나 (https://e.com/b)']) assert.deepEqual(urls(t), ['https://e.com/나', 'https://e.com/b'], t);
});

test('an outage already announced is forgotten once the item moves on', () => {
  const base = { platform: 'web', origin: 'cli', attempts: 0, created_at: '2026-12-02T00:00:00', updated_at: '', outage_alerted: true };
  Q.save({ ...base, id: '20261202-web-0a0a0a0a', url: 'https://example.com/outage-1', status: 'done', tier: 'light', raw: 'raw/2026/12/outage.raw.md' });
  writeFile(path.join(config.knowledgeDir, 'raw/2026/12/outage.raw.md'), 'x');
  Q.promote('20261202-web-0a0a0a0a');
  const after = Q.get('20261202-web-0a0a0a0a');
  Q.save({ ...after, status: 'done' }); // 뒤의 테스트가 처리하지 않게 한다
  assert.deepEqual([after.status, after.outage_alerted], ['triaged', undefined]);
});

test('a link and bold over the same words are closed in the order opposite to opening', () => {
  const md = articleMarkdown({ content: { entityMap: [{ key: 0, value: { type: 'LINK', data: { url: 'https://e.com/' } } }], blocks: [{ type: 'unstyled', text: '굵은 링크', entityRanges: [{ key: 0, offset: 0, length: 5 }], inlineStyleRanges: [{ style: 'Bold', offset: 0, length: 5 }] }] } });
  assert.equal(md, '[**굵은 링크**](https://e.com/)');
});

test('a capture that was given up neither uploads pictures nor keeps asking arXiv', async () => {
  resetImgurState();
  const stop = new AbortController();
  const png = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'red' } }).png({ compressionLevel: 0 }).toBuffer();
  const asked = [];
  await storeImages('20261231-web-00000001', '![](https://e.com/a.png)', 't', {
    signal: stop.signal,
    download: async () => ({ buf: png, type: 'image/png' }),
    fetch: async (url, init) => {
      asked.push(String(url));
      assert.equal(init.signal, stop.signal);
      stop.abort();
      return new Response(JSON.stringify({ access_token: 'a', expires_in: 3600 }), { status: 200 });
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ['https://api.imgur.com/oauth2/token']);
  resetImgurState();
  let got;
  await arxivTitle('https://arxiv.org/pdf/2401.00001', async (_u, o) => ((got = o.signal), { status: 404 }), stop.signal);
  assert.equal(got, stop.signal);
});

test('amounts are compared as a whole, and .69 billion is 0.69 billion', () => {
  const raw = 'Revenue was $1.191 trillion.';
  assert.deepEqual(numbersNotInRaw('매출은 1조 1910억 달러다', raw), []);
  assert.deepEqual(numbersNotInRaw('매출은 1조1910억 달러다', raw), []);
  assert.deepEqual(numbersNotInRaw('매출은 1910억 달러다', raw), ['1910']);
  assert.deepEqual(numbersNotInRaw('6억 9000만 달러', '$.69 billion'), []);
});

test('a concept is dropped by the verdict on its first sentence, not by how the rest happens to start', () => {
  const e = { summary: [], flow: [], concepts: [{ term: '웨이퍼', text: '웨이퍼는 회로를 새기는 원판이다. 웨이퍼는 회로를 새기는 원판이라 둥글다.' }], evidence: [], implications: [] };
  assert.equal(cutSentences(e, new Set([0])).concepts.length, 0);
  assert.equal(cutSentences(e, new Set([1])).concepts[0].text, '웨이퍼는 회로를 새기는 원판이다.');
});

test('the newest recapture is found by number, and its original address is kept', () => {
  const url = 'https://e.com/again';
  const base = `20261201-web-${hash(url)}`;
  for (const n of ['', '-9', '-10']) put(`raw/2026/12/${base}${n}.raw.md`, { type: 'raw', id: base + n, title: 't', source: url, platform: 'web' }, '본문');
  assert.equal(Q.findByUrl(url).id, `${base}-10`);
  // 주소를 정규화하는 규칙이 바뀌어 source가 달라 보여도 id의 해시로 찾는다
  const other = 'https://e.com/no-source';
  put(`raw/2026/12/20261201-web-${hash(other)}-2.raw.md`, { type: 'raw', id: `20261201-web-${hash(other)}-2`, title: 't', source: 'https://e.com/old-form', platform: 'web' }, '본문');
  assert.equal(Q.findByUrl(other)?.id, `20261201-web-${hash(other)}-2`);
  const sentAs = 'https://www.e.com/Kept/?utm_source=x&b=2&a=1';
  put('raw/2026/12/20261201-web-0000beef.raw.md', { type: 'raw', id: '20261201-web-0000beef', title: 't', source: sentAs, platform: 'web' }, '본문');
  assert.equal(Q.get('20261201-web-0000beef').fetch_url, sentAs);
});

test('an alert that could not be delivered is sent again next time', async () => {
  sent.length = 0;
  telegramOk = false;
  assert.equal(await alertOnce('x', '고장'), false);
  telegramOk = true;
  assert.equal(await alertOnce('x', '고장'), true);
  assert.equal(await alertOnce('x', '고장'), false);
  assert.deepEqual(sent, ['고장', '고장']);
});

test('the outage notice of a waiting item is repeated until it is delivered, then not again', async () => {
  const id = '20261231-web-0000aaaa';
  const raw = `raw/2026/12/${id}.raw.md`;
  put(raw, { type: 'raw', id, title: '글', source: 'https://e.com/o', platform: 'web', word_count: 100 }, '본문 '.repeat(300));
  gitCommit(K, 'raw');
  Q.save({ id, url: 'https://e.com/o', platform: 'web', status: 'captured', origin: 'cli', raw, attempts: 1, created_at: '2026-12-31T00:00:00Z', updated_at: '' });
  claude("process.stderr.write('OAuth token has expired');process.exit(1)");
  sent.length = 0;
  telegramOk = false;
  await runProcess();
  assert.equal(Q.get(id).outage_alerted, undefined);
  telegramOk = true;
  await runProcess();
  assert.equal(Q.get(id).outage_alerted, true);
  await runProcess();
  assert.equal(sent.length, 2, sent.join('\n'));
  fs.rmSync(path.join(config.queueDir, `${id}.json`));
});

test('texts that share a long footer are counted apart, and an answer clears the record', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const down = () => claude("process.stderr.write('request timed out');process.exit(1)");
  const footer = '꼬리말 '.repeat(1000);
  const kind = (title, head = '') => ask(['claude'], `${head}규칙\n제목: ${title}\n\n${footer}`, (v) => v).then(() => 'ok', (e) => (e instanceof OutageError ? 'wait' : 'fail'));
  down();
  for (const title of ['가', '나', '다', '라']) {
    assert.equal(await kind(title), 'wait', title);
    t.mock.timers.tick(61 * 60_000);
  }
  // 앞부분(노트 목록 등)이 달라져도 같은 글이다
  assert.equal(await kind('가', '목록 1 '), 'wait');
  t.mock.timers.tick(61 * 60_000);
  claude("process.stdout.write('{}')");
  assert.equal(await kind('가'), 'ok');
  down();
  for (let i = 0; i < 2; i++) {
    assert.equal(await kind('가'), 'wait', `after an answer ${i}`);
    t.mock.timers.tick(61 * 60_000);
  }
  assert.equal(await kind('가'), 'fail');
});

test('index leftovers of dead processes are removed, those of live ones are kept', async () => {
  const dir = path.dirname(config.indexDb);
  fs.mkdirSync(dir, { recursive: true });
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const left = [`index.db.building-${dead}-abcd1234`, `index.db.building-${dead}-abcd1234-journal`];
  const live = `index.db.building-${process.ppid}-abcd1234`;
  for (const f of [...left, live]) fs.writeFileSync(path.join(dir, f), 'x');
  await buildIndex({ embeddings: false });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('building')), [live]);
  fs.rmSync(path.join(dir, live));
  // 만들다 죽은 자식이 남긴 파일은 바로 치운다
  const worker = path.join(root, 'worker.mjs');
  fs.writeFileSync(worker, `import fs from 'node:fs';fs.writeFileSync(process.env.INDEX_DB+'.building-'+process.pid+'-abcd1234','x');process.kill(process.pid,'SIGKILL');`);
  await assert.rejects(buildIndexIsolated({ worker }));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('building')), []);
});

test('text stored as decomposed Hangul is searchable and linked, and type filters apply to partial matches', async () => {
  put('notes/자모 노트.md', { type: 'claim', title: '자모 노트'.normalize('NFD') }, `${'풀어쓴 문장이다'.normalize('NFD')} [[${'연결 대상'.normalize('NFD')}]]`);
  put('notes/연결 대상.md', { type: 'claim', title: '연결 대상' }, '대상이다');
  put('raw/2026/12/20261231-web-0000cccc.raw.md', { type: 'raw', title: '원문' }, '반도체 수율 이야기');
  put('notes/수율.md', { type: 'claim', title: '반도체 수율' }, '수율을 다룬다');
  await buildIndex({ embeddings: false });
  assert.ok((await search('풀어쓴')).some((h) => h.name === '자모 노트'));
  assert.ok(outlinks('notes/자모 노트.md').some((l) => l.path === 'notes/연결 대상.md' || l.dst_path === 'notes/연결 대상.md'), JSON.stringify(outlinks('notes/자모 노트.md')));
  const hits = await search('반도체 수율은 왜 오르는가', { types: ['claim'] });
  assert.deepEqual(hits.map((h) => h.type), hits.map(() => 'claim'));
  assert.ok(hits.some((h) => h.name === '수율'));
});

test('reading from the middle of an emoji starts at the emoji', () => {
  const p = bodyPart('a😀b', 2, 10);
  assert.equal(JSON.stringify(p).includes('\\ud'), false);
  assert.ok(Object.values(p).includes('😀b'), JSON.stringify(p));
});

test('a capture made at midnight UTC is shown in local time, a midnight publish date is not moved', async () => {
  put('raw/2026/12/20261231-web-0000dddd.raw.md', { type: 'raw', title: '자정', captured: '2026-12-30T15:00:00.000Z', published: '2026-12-29T00:00:00.000Z' }, '본문');
  await buildIndex({ embeddings: false });
  const html = await (await app.request('/n/20261231-web-0000dddd.raw')).text();
  assert.match(html, /게시 2026-12-29/);
  assert.match(html, /수집 2026-12-31/);
  Q.save({ id: '20261230-web-0000eeee', url: 'https://e.com/m', platform: 'web', status: 'failed', origin: 'cli', attempts: 1, created_at: '2026-12-30T00:00:00.000Z', updated_at: '' });
  assert.match(await (await app.request('/ops')).text(), /2026-12-30 09:00/);
});
