// 수집 단계의 결함을 다시 만들지 않게 막는다: X 아티클 대체 경로, 멈춘 페이지, 차단 화면, 파일 인코딩, 처리 중에 온 요청
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-hardening-'));
let onPrompt = () => {};
let reply = () => ({});
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', async () => {
    const prompt = JSON.parse(body || '{}').messages?.map((m) => m.content).join('\n') || JSON.parse(body || '{}').prompt || '';
    await onPrompt(prompt);
    const out = JSON.stringify(reply(prompt));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message: { content: out }, response: out, done: true }));
  });
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
Object.assign(process.env, {
  STATE_DIR: path.join(tmp, 'state'), KNOWLEDGE_DIR: path.join(tmp, 'k'), ASSETS_DIR: path.join(tmp, 'a'), INDEX_DB: path.join(tmp, 'i.db'), BROWSER_PROFILE: path.join(tmp, 'p'),
  GIT_PUSH: '0', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', CAPTURE_TIMEOUT_MS: '300',
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, OLLAMA_MODEL: 'stub', REVIEW_ON_DISTILL: '0', POLISH_ON_DISTILL: '0', EXPLAIN_TIERS: 'none',
  LLM_TRIAGE_ORDER: 'ollama', LLM_REDUCE_ORDER: 'ollama', LLM_EXPLAIN_ORDER: 'ollama',
});
const { config, kpath } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const Q = await import('../src/queue.ts');
const X = await import('../src/capture/extract.ts');
const { imageUrls, storeImages } = await import('../src/capture/assets.ts');
const { assertArticle, captureOne, runCapture } = await import('../src/stages/capture.ts');
const { sourceLabel } = await import('../src/notify-text.ts');
const { context, download, gotoFailure, LoginRequired, ProfileBusy } = await import('../src/capture/browser.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { commitAssetsBestEffort } = await import('../src/pipeline.ts');
const { readDoc } = await import('../src/util.ts');
initKnowledge();
test.after(() => {
  ollama.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const noImages = async (_id, markdown) => ({ markdown, images: [] });
const page = (over = {}) => ({ title: '제목', markdown: '본문 '.repeat(200), wordCount: 200, extractor: 'test', ...over });
let n = 0;
const add = (over = {}) => Q.enqueue({ url: `https://example.com/h/${++n}`, origin: 'cli', ...over }).item;

// ---------------- X 롱폼 아티클 ----------------
const block = (type, text, over = {}) => ({ type, text, key: 'k', data: {}, entityRanges: [], inlineStyleRanges: [], ...over });
const article = {
  title: '콘텐츠 자동화',
  cover_media: { media_id: '1', media_info: { original_img_url: 'https://pbs.twimg.com/media/cover.jpg' } },
  media_entities: [
    { media_id: '2', media_info: { original_img_url: 'https://pbs.twimg.com/media/body.jpg' } },
    { media_id: '3', media_info: { __typename: 'ApiVideo', preview_image: { original_img_url: 'https://pbs.twimg.com/thumb.jpg' } } },
  ],
  content: {
    blocks: [
      block('unstyled', '첫 문단의 굵은 말 과 링크', { inlineStyleRanges: [{ style: 'Bold', offset: 6, length: 4 }], entityRanges: [{ key: 0, offset: 13, length: 2 }] }),
      block('header-two', '왜 필요한가', { inlineStyleRanges: [{ style: 'Bold', offset: 0, length: 6 }] }),
      block('unordered-list-item', '하나'), block('unordered-list-item', '둘'),
      block('ordered-list-item', '첫째'), block('ordered-list-item', '둘째'),
      block('atomic', ' ', { entityRanges: [{ key: 1, offset: 0, length: 1 }] }),
      block('atomic', ' ', { entityRanges: [{ key: 2, offset: 0, length: 1 }] }),
      block('atomic', ' ', { entityRanges: [{ key: 3, offset: 0, length: 1 }] }),
      block('atomic', ' ', { entityRanges: [{ key: 4, offset: 0, length: 1 }] }),
      block('blockquote', '인용문'), block('unstyled', ''),
    ],
    entityMap: [
      { key: '0', value: { type: 'LINK', data: { url: 'https://example.com/a' } } },
      { key: '1', value: { type: 'MEDIA', data: { mediaItems: [{ mediaId: '2' }] } } },
      { key: '2', value: { type: 'MARKDOWN', data: { markdown: '```sh\nnpm ci\n```' } } },
      { key: '3', value: { type: 'TWEET', data: { tweetId: '99' } } },
      { key: '4', value: { type: 'MEDIA', data: { mediaItems: [{ mediaId: '3' }] } } },
    ],
  },
};
const fx = (tweet) => async () => new Response(JSON.stringify({ tweet: { author: { name: '홍', screen_name: 'hong' }, text: '', ...tweet } }));

test('an X article read without login keeps its text, headings, lists, code, images and quoted posts', async () => {
  const x = await X.fromFxTwitter('https://x.com/hong/status/1', fx({ text: 'https://x.com/i/article/5', article }));
  assert.equal(x.title, '콘텐츠 자동화');
  assert.equal(x.extractor, 'fxtwitter:article');
  assert.equal(x.markdown, [
    '![](https://pbs.twimg.com/media/cover.jpg)', '첫 문단의 **굵은 말** 과 [링크](https://example.com/a)', '### 왜 필요한가', '- 하나\n- 둘', '1. 첫째\n2. 둘째',
    '![](https://pbs.twimg.com/media/body.jpg)', '```sh\nnpm ci\n```', '> [인용한 X 게시물](https://x.com/i/status/99)', '![영상 썸네일](https://pbs.twimg.com/thumb.jpg)', '> 인용문',
  ].join('\n\n'));
});

test('an article in an unknown shape is a failure, not "[object Object]", and /i/article/ links say what to do', async () => {
  await assert.rejects(X.fromFxTwitter('https://x.com/hong/status/1', fx({ article: { title: 't', content: { what: 1 } } })), /아티클 본문을 읽지 못했습니다/);
  await assert.rejects(X.fromFxTwitter('https://x.com/i/article/5', fx({})), /\/status\//);
  const plain = await X.fromFxTwitter('https://x.com/hong/status/1', fx({ text: '짧은 글' }));
  assert.equal(plain.title, '홍 on X: 짧은 글');
});

test('X posts get a title from their first line of text', () => {
  assert.equal(X.postTitle('Post by @hong on X', '![그림](https://a/b.png)\n\n> 인용\n\n**첫 줄** [링크](https://a) https://t.co/x\n둘째 줄'), '@hong on X: 첫 줄 링크');
  assert.equal(X.postTitle('Post by @hong on X', '![그림](https://a/b.png)'), 'Post by @hong on X');
  assert.equal(X.postTitle('평범한 제목', '본문'), '평범한 제목');
});

test('alerts name an X article by its own title', () => {
  const of = (title) => sourceLabel({ title, platform: 'x', author: 'Dan (@dan)' });
  assert.equal(of('How to fix your life'), '@dan의 X 아티클 — How to fix your life');
  assert.equal(of('Post by @dan on X'), '@dan의 X 게시물');
  assert.equal(of('Dan on X: hi'), '@dan의 X 게시물 — hi');
});

// ---------------- 멈춤·차단 화면 ----------------
test('page errors are told in plain words without the browser call log', () => {
  const e = (m) => gotoFailure(`page.goto: ${m} at http://a.b/\nCall log:\n  - navigating`);
  assert.equal(e('net::ERR_TOO_MANY_REDIRECTS'), '주소가 끝없이 다른 주소로 넘어갑니다 (ERR_TOO_MANY_REDIRECTS)');
  assert.equal(e('net::ERR_CONNECTION_RESET'), '사이트에 연결하지 못했습니다 (ERR_CONNECTION_RESET)');
  assert.equal(e('Download is starting'), '웹 글이 아니라 내려받는 파일입니다');
  assert.equal(e('Timeout 45000ms exceeded.'), '45초 안에 응답이 없습니다');
  assert.doesNotMatch(e('something else'), /Call log/);
});

test('a page that never finishes fails in time and the next item is still captured', async () => {
  const stuck = add(), fine = add();
  const capture = (it) => captureOne(it, { storeImages: noImages, extract: (i) => (i.id === stuck.id ? new Promise(() => {}) : Promise.resolve(page())) });
  const t0 = Date.now();
  assert.equal((await runCapture({ delayMs: 0, capture })).captured, 1);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(Q.get(fine.id).status, 'captured');
  await runCapture({ delayMs: 0, capture });
  assert.equal(Q.get(stuck.id).status, 'failed');
  assert.match(Q.get(stuck.id).error, /끝나지 않아/);
});

test('an attempt is recorded before the work starts, so an item that kills the server is given up', async () => {
  const it = add();
  let seen;
  await captureOne(Q.get(it.id), { storeImages: noImages, extract: async () => ((seen = Q.get(it.id).attempts), page()) });
  assert.equal(seen, 1);
  const killer = add();
  Q.update(killer.id, { attempts: 3 });
  let ran = false;
  await captureOne(Q.get(killer.id), { extract: async () => ((ran = true), page()) });
  assert.equal(ran, false);
  assert.equal(Q.get(killer.id).status, 'failed');
});

test('waiting for a login never uses up the attempts of an item', async () => {
  const it = add();
  const login = () => captureOne(Q.get(it.id), { extract: async () => { throw new LoginRequired('web'); } });
  for (let i = 0; i < 6; i++) await login();
  assert.deepEqual([Q.get(it.id).status, Q.get(it.id).attempts], ['waiting', 0]);
  Q.update(it.id, { attempts: 5 }); // 예전 판이 쌓아 둔 횟수
  // 다시 시도하는 도중에 서버가 꺼졌을 때 남는 모습: 다음에 0부터 다시 세지 않는다
  let during;
  assert.equal((await captureOne(Q.get(it.id), { storeImages: noImages, extract: async () => ((during = Q.get(it.id)), page()) })).ok, true);
  assert.deepEqual([during.status, during.attempts, during.error], ['waiting', 1, undefined]);
});

test('a dead image server costs only its images, not the article', async () => {
  const it = add();
  const png = await (await import('sharp')).default({ create: { width: 64, height: 64, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).png().toBuffer();
  const markdown = `${'본문 '.repeat(200)}\n\n![](https://ok.example/a.png)\n\n![](https://dead.example/b.png)\n\n![](https://ok.example/c.png)`;
  const asked = [];
  const dl = (u) => (asked.push(u), u.includes('dead') ? new Promise(() => {}) : Promise.resolve({ buf: png, type: 'image/png' }));
  const r = await captureOne(Q.get(it.id), { extract: async () => page({ markdown }), storeImages: (id, md, t, o) => storeImages(id, md, t, { ...o, download: dl }) });
  assert.equal(r.ok, true);
  assert.equal(r.assets.length, 1);
  assert.deepEqual(asked, ['https://ok.example/a.png', 'https://dead.example/b.png'], 'nothing is started after the limit');
  const { data, body } = readDoc(kpath(Q.get(it.id).raw));
  assert.equal(data.images.length, 1);
  assert.match(body, /\/assets\/.*img-01\.webp/);
  assert.match(body, /https:\/\/dead\.example\/b\.png/);
  assert.match(body, /https:\/\/ok\.example\/c\.png/);
  assert.ok(JSON.parse(fs.readFileSync(kpath('ops', 'image-map.json'), 'utf8'))[data.images[0]], 'the stored image is on the map');
});

test('work given up for taking too long cannot open a new browser', async () => {
  let signal;
  const it = add();
  await captureOne(Q.get(it.id), { extract: (_i, s) => ((signal = s), new Promise(() => {})) });
  assert.equal(signal.aborted, true);
  await assert.rejects(context(true, signal), { name: 'AbortError' });
  await assert.rejects(download('https://example.com/x.png', signal), { name: 'AbortError' });
  assert.equal(fs.existsSync(path.join(tmp, 'p', 'SingletonLock')), false);
});

test('a browser profile held by the login window postpones the run without using up attempts', async () => {
  const a = add(), b = add();
  let calls = 0;
  await runCapture({ delayMs: 0, capture: (it) => captureOne(it, { extract: async () => { calls++; throw new ProfileBusy(); } }) });
  assert.equal(calls, 1, 'the rest of the run waits too');
  for (const i of [a, b]) assert.deepEqual([Q.get(i.id).status, Q.get(i.id).attempts], ['queued', 0]);
  for (const i of [a, b]) Q.update(i.id, { status: 'done' });
});

test('bot checks, browser errors and empty pages are refused; long articles that mention them are not', () => {
  for (const s of ['Just a moment...', "You've been blocked by network security.", '브라우저 확인 중', 'This page isn’t working\nHTTP ERROR 502', 'ERR_INVALID_RESPONSE']) assert.throws(() => assertArticle(page({ markdown: s, wordCount: 20 }), 'web'), /막았거나 오류 화면/, s);
  assert.throws(() => assertArticle(page({ markdown: '', wordCount: 0 }), 'web'), /본문을 찾지 못했습니다/);
  assert.doesNotThrow(() => assertArticle(page({ markdown: 'Just a moment, 캡차 이야기', wordCount: 1886 }), 'web'));
  assert.doesNotThrow(() => assertArticle(page({ markdown: '![그림](https://a/b.png)', wordCount: 0 }), 'web'));
  assert.doesNotThrow(() => assertArticle(page({ markdown: 'Access denied 라는 농담', wordCount: 4 }), 'x'));
});

test('a web page saved with almost no text can be captured again under a new id', async () => {
  const url = 'https://example.com/poor';
  const first = Q.enqueue({ url, origin: 'cli' }).item;
  await captureOne(Q.get(first.id), { storeImages: noImages, extract: async () => page({ markdown: '머리글', wordCount: 1 }) });
  const before = fs.readFileSync(kpath(Q.get(first.id).raw), 'utf8');
  Q.update(first.id, { status: 'done' });
  const again = Q.enqueue({ url, origin: 'cli' });
  assert.deepEqual([again.duplicate, again.requeued, again.item.id], [false, true, `${first.id}-2`]);
  await captureOne(Q.get(again.item.id), { storeImages: noImages, extract: async () => page() });
  assert.equal(fs.readFileSync(kpath(Q.get(first.id).raw), 'utf8'), before, 'the old original is not touched');
  Q.update(again.item.id, { status: 'done' });
  const third = Q.enqueue({ url, origin: 'cli' });
  assert.deepEqual([third.duplicate, third.item.id], [true, again.item.id], 'a good capture is a duplicate again');
});

test('far servers with both IPv4 and IPv6 addresses get more than one round trip to answer', () => {
  assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= 2000);
});

// ---------------- 파일 ----------------
test('uploaded files are decoded by their real encoding and line endings', () => {
  const euc = Buffer.concat([Buffer.from('<meta charset="euc-kr">'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])]);
  assert.match(X.decodeText(euc), /한글/);
  assert.equal(X.decodeText(Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])), '한글');
  assert.equal(X.decodeText(Buffer.from('한글')), '한글');
  // 글자 하나가 깨진 UTF-8은 UTF-8이다. UTF-8이라고 적힌 EUC-KR 파일은 EUC-KR이다
  const broken = Buffer.concat([Buffer.from('한글 문서이다. '.repeat(20)), Buffer.from([0xff]), Buffer.from(' 끝이다.')]);
  assert.match(X.decodeText(broken), /^한글 문서이다\. .*끝이다\.$/);
  assert.match(X.decodeText(Buffer.concat([Buffer.from('<meta charset="utf-8">'), broken])), /한글 문서이다\./);
  assert.match(X.decodeText(Buffer.concat([Buffer.from('<meta charset="utf-8">'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])])), /한글/);
  const clip = '---\ntitle: 클립\nsource: https://example.com/c\nauthor: 홍\n---\n본문이다.\n';
  for (const t of [clip, `\uFEFF${clip}`, clip.replace(/\n/g, '\r\n')]) {
    const x = X.fromClipperMd(t);
    assert.deepEqual([x.title, x.source, x.author, x.markdown], ['클립', 'https://example.com/c', '홍', '본문이다.']);
  }
});

test('broken PDFs say why, and page marks are not counted as text', () => {
  assert.throws(() => X.fromPdf(Buffer.alloc(0), 'x'), /빈 PDF/);
  assert.throws(() => X.fromPdf(Buffer.from('<html>로그인</html>'), 'x'), /PDF 파일이 아닙니다/);
  assert.throws(() => X.fromPdf(Buffer.from('%PDF-1.7\n깨진 내용'), 'x'), /손상된 PDF|pdftotext/);
});

test('arXiv PDFs take their title from the abstract page', async () => {
  const asked = [];
  const f = async (u) => (asked.push(u), { status: 200, url: u, headers: {}, body: Buffer.from('<meta name="citation_title" content="Attention Is All You Need &amp; More" />') });
  assert.equal(await X.arxivTitle('https://arxiv.org/pdf/1706.03762v7', f), 'Attention Is All You Need & More');
  assert.deepEqual(asked, ['https://arxiv.org/abs/1706.03762v7']);
  assert.equal(await X.arxivTitle('https://example.com/a.pdf', f), undefined);
  assert.equal(await X.arxivTitle('https://arxiv.org/pdf/1706.03762', async () => { throw new Error('x'); }), undefined);
});

test('images whose description holds brackets are stored too, and ad frames are dropped', async () => {
  assert.deepEqual(imageUrls('![그림 \\[1\\] (설명)](https://a.b/c_(1).png) ![](https://a.b/d.png)'), ['https://a.b/c_(1).png', 'https://a.b/d.png']);
  const html = `<html><head><title>글</title></head><body><article><h1>글</h1><p>${'본문 문장이다. '.repeat(60)}</p><iframe src="https://ads.example.com/x"></iframe><p>${'이어지는 문장이다. '.repeat(40)}</p></article></body></html>`;
  const x = await X.fromHtml(html, 'https://example.com/a');
  assert.doesNotMatch(x.markdown, /ads\.example/);
  const lesson = await X.fromHtml(html.replace('</article>', '<pre><code>&lt;iframe src="https://site.example/embed"&gt;&lt;/iframe&gt;</code></pre></article>'), 'https://example.com/a');
  assert.match(lesson.markdown, /<iframe src="https:\/\/site\.example\/embed"><\/iframe>/, 'a code sample is text, not a frame');
  assert.doesNotMatch(lesson.markdown, /ads\.example/);
  const script = await X.fromHtml(html.replace('<title>', '<script>if(document.body.innerHTML.indexOf("<iframe")>-1){}</script><title>').replace('이어지는', '"<em>이어지는</em>"'), 'https://example.com/a');
  assert.equal(script.wordCount > 100, true, 'a script that mentions iframes does not eat the article');
  await assert.rejects(X.fromHtml(`<p>${'a'.repeat(12_100_000)}</p>`, 'https://example.com/a'), /너무 큽니다/);
});

test('one rejected asset does not keep the other files out of the repository', async () => {
  const committed = [];
  const notes = [];
  const r = await commitAssetsBestEffort(['a/big.pdf', 'b/img-01.webp', 'c/img-01.webp'], 3, {
    commit: (_d, _m, files) => {
      if (files.includes('a/big.pdf')) throw Object.assign(new Error('x'), { stderr: 'staged file exceeds 20MB' });
      committed.push(...files);
      return true;
    },
    unstage: () => {},
    notify: async (m) => void notes.push(m),
  });
  assert.equal(r.ok, false);
  assert.deepEqual(committed, ['b/img-01.webp', 'c/img-01.webp']);
  assert.match(notes[0], /1개 파일.*20MB/);
});

// ---------------- 처리 중에 온 요청 ----------------
const light = { title: '글', summary: ['요약 문장이다.'], why_saved: '이유다.', tags: ['a'], claims: [], quotes: [], no_claims_reason: '주장이 없다' };
const captured = async () => {
  const it = add();
  await captureOne(Q.get(it.id), { storeImages: noImages, extract: async () => page() });
  return it;
};

test("a '!' and a memo sent while the model is sorting an item are kept", async () => {
  const it = await captured();
  let once = false;
  onPrompt = () => {
    if (once) return;
    once = true;
    Q.enqueue({ url: Q.get(it.id).url, memo: '꼭 깊게', forceDeep: true, origin: 'telegram' });
  };
  reply = (p) => (/"tier"/.test(p) ? { tier: 'archive', reason: '보관' } : light);
  await runProcess();
  const cur = Q.get(it.id);
  assert.equal(cur.memo, '꼭 깊게');
  assert.equal(cur.force_deep, true);
  assert.equal(cur.status, 'reduced', 'not archived');
  assert.match(fs.readFileSync(kpath('notes', 'sources', `${it.id}.md`), 'utf8'), /꼭 깊게/);
  onPrompt = () => {};
});

test("a '!' sent while an item is being summarized lightly restarts it as deep", async () => {
  const it = await captured();
  Q.update(it.id, { status: 'triaged', tier: 'light' });
  const prompts = [];
  onPrompt = (p) => {
    prompts.push(p);
    if (prompts.length === 1) Q.enqueue({ url: Q.get(it.id).url, forceDeep: true, origin: 'telegram' });
  };
  reply = () => light;
  await runProcess();
  onPrompt = () => {};
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1], 'the second pass uses the deep instructions');
  assert.equal(Q.get(it.id).status, 'reduced');
  assert.equal(execFileSync('git', ['log', '--oneline', '--', `notes/sources/${it.id}.md`], { cwd: config.knowledgeDir, encoding: 'utf8' }).trim().split('\n').length, 1, 'written once');
});

test('a memo sent while a resumed item is being written is not promised', async () => {
  const it = await captured();
  Q.update(it.id, { status: 'waiting', waiting_stage: 'triaged', tier: 'light', error: '사용량 제한' });
  assert.equal(Q.enqueue({ url: Q.get(it.id).url, memo: '기다리는 동안', origin: 'telegram' }).memo, 'added');
  let during;
  onPrompt = () => void (during ??= Q.enqueue({ url: Q.get(it.id).url, memo: '쓰는 동안', origin: 'telegram' }).memo);
  reply = () => light;
  await runProcess();
  onPrompt = () => {};
  assert.equal(during, 'ignored');
  assert.equal(Q.get(it.id).status, 'reduced');
  assert.match(fs.readFileSync(kpath('notes', 'sources', `${it.id}.md`), 'utf8'), /기다리는 동안/);
});

test('an original without any text is kept but not turned into notes', async () => {
  const it = add({ forceDeep: true });
  await captureOne(Q.get(it.id), { storeImages: noImages, extract: async () => page({ markdown: '<!-- p.1 -->', wordCount: 0 }) });
  assert.equal(readDoc(kpath(Q.get(it.id).raw)).data.quality, 'partial');
  let asked = 0;
  onPrompt = () => void asked++;
  await runProcess();
  onPrompt = () => {};
  assert.equal(asked, 0);
  assert.deepEqual([Q.get(it.id).status, Q.get(it.id).tier], ['done', 'archive']);
});
