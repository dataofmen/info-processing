import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// 읽는 경로(검색·노트 열람·MCP 조회)가 문장 질문, 멈춘 Ollama, 긴 원문, 한국 시간에서도 맞게 답하는지
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'read-paths-'));

// 가짜 Ollama. mode: ok | hang(연결만 받고 답하지 않음). 유사도는 글에 든 표식으로 정한다
let mode = 'ok';
let calls = 0;
const vecOf = (t) => (t.includes('먼글') ? [0.3, Math.sqrt(1 - 0.09)] : t.includes('중간글') ? [0.5, Math.sqrt(0.75)] : [1, 0]);
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    calls++;
    if (mode === 'hang') return;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embeddings: JSON.parse(body).input.map(vecOf) }));
  });
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  TZ: 'Asia/Seoul',
  MCP_CAPTURE: '',
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  MCP_TOKEN: '',
  VAULT_DIR: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`,
});

const { config } = await import('../src/config.ts');
const S = await import('../src/query.ts');
const { buildIndex } = await import('../src/indexer.ts');
const { buildServer } = await import('../src/mcp.ts');
const { app, toHtml } = await import('../src/web/server.ts');
const { CSS } = await import('../src/web/assets.ts');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

const put = (rel, fm, body) => {
  const f = path.join(config.knowledgeDir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `---\n${fm}\n---\n\n${body}\n`);
};
const claim = (name, body, extra = '') => put(`notes/${name}.md`, `type: claim\ntitle: ${name}\ncreated: 2026-12-27T18:30:55.000Z\n${extra}`, body);

claim('외부 문서의 명령 차단', '프롬프트 인젝션은 도구 권한을 줄여 피해를 막는다.');
for (let i = 0; i < 6; i++) claim(`프롬프트 작성 요령 ${i}`, '프롬프트는 짧고 분명하게 쓴다. 프롬프트 예시를 넣는다.');
claim('가격 조사도 증거가 필요하다', '조사도 틀릴 수 있다.');
claim('비트코인 변동성', '비트코인은 하루에 크게 움직인다.');
claim('엔비디아 매출', '엔비디아 실적은 GPU 수요가 이끈다.');
claim('김장 배추 먼글', '배추를 절인다.');
for (let i = 0; i < 60; i++) claim(`태그 노트 ${i} 먼글`, '본문에는 그 말이 없다.', 'tags: [코딩-에이전트]');
claim('비슷한 태그 먼글', '코딩-에이전트라는 말이 본문에만 있다.', 'tags: [코딩-에이전트-평가]');
put('notes/conversations/공급망 병목 판단.md', 'type: conversation\ntitle: 공급망 병목 판단\ncreated: 2026-12-20T03:00:00.000Z', '공급망 병목은 부품에서 시작한다.');
const LONG = 'a'.repeat(29_999) + '😀' + 'b'.repeat(20_000) + '끝부분 근거';
put('raw/2026/12/20261201-web-aaaa1111.md'.replace('.md', '.raw.md'), 'id: 20261201-web-aaaa1111\ntitle: 긴 원문\ncaptured: 2026-12-01T01:00:00.000Z\npublished: 2026-11-30', LONG);
await buildIndex();

const [ct, st] = InMemoryTransport.createLinkedPair();
await buildServer().connect(st);
const client = new Client({ name: 't', version: '1' });
await client.connect(ct);
const callRaw = (name, args = {}) => client.callTool({ name, arguments: args });
const call = async (name, args) => JSON.parse((await callRaw(name, args)).content[0].text);
const page = async (url) => (await app.request(url)).text();

test.after(async () => {
  await client.close();
  ollama.closeAllConnections();
  ollama.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** 의미 검색을 끄고 전문 검색만 본다 */
const keywordOnly = async (q, opts) => {
  const url = config.ollama.url;
  config.ollama.url = 'http://127.0.0.1:9';
  try {
    return (await S.search(q, opts)).map((h) => h.title);
  } finally {
    config.ollama.url = url;
  }
};

test('read-1: a sentence finds notes by its content words, full matches first', async () => {
  assert.equal((await keywordOnly('프롬프트 인젝션은 어떻게 막나?'))[0], '외부 문서의 명령 차단');
  assert.deepEqual(await keywordOnly('비트코인을 지금 사도 되나'), ['비트코인 변동성'], '"사도" must not match inside "조사도"');
  assert.deepEqual(await keywordOnly('엔비디아, GPU'), ['엔비디아 매출']);
  assert.deepEqual(await keywordOnly('"프롬프트 인젝션"'), ['외부 문서의 명령 차단'], 'a note with only the common word is not a match');
  assert.deepEqual(await keywordOnly('asdfqwer 뷁뷁'), []);
  assert.deepEqual(await keywordOnly('비트코인을 지금 사도 되나', { types: ['topic'] }), []);
  for (const q of ['어떻게', '?', '??? !!!', '(a|b)* 어떻게 [', '%', '\\ 는']) assert.ok(Array.isArray(await keywordOnly(q)), q);
});

test('read-1: when semantic search is unavailable the web page and MCP say so', async () => {
  const url = config.ollama.url;
  config.ollama.url = 'http://127.0.0.1:9';
  try {
    assert.match(await page(`/search?q=${encodeURIComponent('비트코인')}`), /의미 검색 서버\(Ollama\)가 꺼져 있거나/);
    const r = await callRaw('search', { query: '비트코인' });
    assert.equal(JSON.parse(r.content[0].text)[0].title, '비트코인 변동성', 'the first block stays a JSON array');
    assert.match(r.content[1].text, /낱말이 들어 있는 글만 찾았습니다/);
  } finally {
    config.ollama.url = url;
  }
  assert.equal((await callRaw('search', { query: '비트코인' })).content.length, 1);
  assert.doesNotMatch(await page(`/search?q=${encodeURIComponent('비트코인')}`), /Ollama/);
});

test('read-3: a hung Ollama delays search by a few seconds only', async () => {
  mode = 'hang';
  const t = Date.now();
  try {
    const { hits, notice } = await S.searchWithNotice('비트코인');
    assert.equal(hits[0].title, '비트코인 변동성');
    assert.match(notice, /5초 안에/);
    assert.ok(Date.now() - t < 8000, `took ${Date.now() - t}ms`);
  } finally {
    mode = 'ok';
  }
});

test('read-9: every hit carries relevance and similarity; an all-weak result is announced', async () => {
  const hits = await S.search('비트코인', { limit: 100 });
  const by = Object.fromEntries(hits.map((h) => [h.title, h]));
  assert.equal(by['비트코인 변동성'].relevance, '높음');
  assert.equal(by['비트코인 변동성'].sim, 1, 'a keyword hit keeps its similarity');
  assert.equal(by['김장 배추 먼글'].relevance, '낮음');
  assert.ok(Math.abs(by['김장 배추 먼글'].sim - 0.3) < 1e-6);
  assert.match(await page(`/search?q=${encodeURIComponent('비트코인')}`), /관련도 높음/);
  // 질문에 표식을 넣어 대화 노트와의 유사도를 0.5와 0.3으로 만든다
  const weak = await S.search('뷁뷁 중간글', { types: ['conversation'] });
  assert.equal(weak[0].relevance, '보통');
  const html = await page(`/search?q=${encodeURIComponent('뷁뷁 먼글')}&type=conversation`);
  assert.match(html, /맞는 글이 저장소에 없는 것 같습니다/);
});

test('read-2: get_source reports truncation and can be read to the end', async () => {
  const id = '20261201-web-aaaa1111';
  const first = await call('get_source', { id });
  assert.equal(first.truncated, true);
  const total = first.total_chars;
  let body = first.body, next = first.next_offset, n = 0;
  assert.ok(!/[\ud800-\udbff]$/.test(first.body), 'an emoji is not split');
  while (next !== undefined && n++ < 10) {
    const p = await call('get_source', { id, offset: next });
    assert.equal(p.offset, next);
    (body += p.body), (next = p.next_offset);
  }
  assert.equal(body, S.getDoc(`${id}.raw`).body);
  assert.equal(body.length, total);
  assert.equal((await call('get_source', { id, max_chars: 10 })).body.length, 10);
  const past = await call('get_source', { id, offset: 9_999_999 });
  assert.deepEqual([past.body, past.truncated], ['', false]);
});

test('read-10: get_note caps a raw document the same way and leaves normal notes whole', async () => {
  const raw = await call('get_note', { name: '20261201-web-aaaa1111.raw' });
  assert.ok(raw.body.length <= 30_000 && raw.truncated && raw.next_offset > 0);
  assert.ok((await call('get_note', { name: '20261201-web-aaaa1111.raw', offset: raw.next_offset })).body.includes('끝부분 근거'));
  const note = await call('get_note', { name: '비트코인 변동성' });
  assert.equal(note.truncated, false);
  assert.equal(note.next_offset, undefined);
  assert.ok(Array.isArray(note.backlinks) && note.body.includes('크게 움직인다'));
});

test('read-5: a tag link lists every document with exactly that tag', async () => {
  const html = await page(`/n/${encodeURIComponent('태그 노트 0 먼글')}`);
  const href = html.match(/<a class="tag" href="([^"]+)"/)[1];
  const p0 = await page(href), p1 = await page(`${href}&p=1`);
  const names = new Set([...(p0 + p1).matchAll(/<span class="ttl">([^<]+)/g)].map((m) => m[1]));
  assert.equal(names.size, 60);
  assert.ok(!names.has('비슷한 태그 먼글'));
  assert.match(p0, /60건/);
  assert.match(p0, /p=1">다음/);
  assert.doesNotMatch(p1, /다음 →/);
  assert.match(await page(`/search?tag=${encodeURIComponent('<b>')}`), /#&lt;b&gt;/);
});

test('read-4: on a phone the document column cannot grow wider than the screen', () => {
  assert.match(CSS, /@media \(max-width:900px\)\{\.doc\{grid-template-columns:minmax\(0,1fr\)\}\}/);
});

test('read-7: errors show the Korean page, and JSON under /api/', async () => {
  const good = config.indexDb;
  try {
    config.indexDb = path.join(tmp, 'none.db');
    const r = await app.request('/');
    assert.equal(r.status, 500);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    const html = await r.text();
    assert.match(html, /문제가 생겼습니다/);
    assert.match(html, /npm run cli -- index/);
    const api = await app.request('/api/graph/x');
    assert.equal(api.status, 500);
    assert.deepEqual(Object.keys(await api.json()), ['ok', 'error']);
    config.indexDb = path.join(tmp, 'broken.db');
    fs.writeFileSync(config.indexDb, 'x'.repeat(5000));
    assert.match(await page('/search?q=a'), /색인 파일을 읽지 못했습니다/);
  } finally {
    config.indexDb = good;
  }
  assert.equal((await app.request('/')).status, 200);
});

test('read-8: timestamps are shown in the local time zone, plain dates are kept', async () => {
  assert.match(await page(`/n/${encodeURIComponent('비트코인 변동성')}`), /수집 2026-12-28/);
  assert.match(await page('/notes'), /2026-12-28/);
  assert.match(await page('/n/20261201-web-aaaa1111.raw'), /게시 2026-11-30/);
  const built = new Date(S.stats().built).toLocaleString('sv').slice(0, 16);
  assert.ok((await page('/')).includes(`색인 ${built}`));
});

test('read-11: decomposed Hangul (NFD) names and queries find the same note', async () => {
  const nfd = '비트코인 변동성'.normalize('NFD');
  assert.equal((await call('get_note', { name: nfd })).title, '비트코인 변동성');
  assert.equal((await app.request(`/n/${encodeURIComponent(nfd)}`)).status, 200);
  assert.deepEqual(await keywordOnly('비트코인'.normalize('NFD')), ['비트코인 변동성']);
});

test('read-12: approved conversation notes can be filtered and have a Korean label', async () => {
  assert.equal((await call('search', { query: '공급망', types: ['conversation'] }))[0].type, 'conversation');
  assert.equal((await call('list_recent', { type: 'conversation' })).length, 1);
  const html = await page(`/search?q=${encodeURIComponent('공급망 병목')}`);
  assert.match(html, /<span class="badge t-conversation">대화<\/span>/);
  assert.match(html, /type=conversation">대화<\/a>/);
});

test('read-13: bold text ending in punctuation closes before a Korean particle', () => {
  assert.match(toHtml('시청층은 **"강아지를 좋아하는 시청자"**가 된다.'), /<strong>&quot;강아지를 좋아하는 시청자&quot;<\/strong>가/);
  assert.match(toHtml('**(중요)**는 **보통**이고 **[링크](https://a.example/)**를 본다'), /<strong>\(중요\)<\/strong>는 <strong>보통<\/strong>이고 <strong><a href="https:\/\/a.example\/">링크<\/a><\/strong>를/);
  assert.match(toHtml('`**"코드"**가`'), /<code>\*\*&quot;코드&quot;\*\*가<\/code>/);
  assert.match(toHtml('**"<img src=x onerror=alert(1)>"**가'), /<strong>&quot;&lt;img/);
  assert.match(toHtml('2 ** 3 ** 가'), /2 \*\* 3 \*\* 가/);
});
