import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-entry-test-'));
const TG_TOKEN = '123456:tg_capture_secret_token';
const TG_CHAT = '555666777';

const sent = [];
const getUpdatesCalls = [];
let queuedUpdates = [];
let getUpdatesError = null;
let fileMap = new Map();
let oversizedDownload = false;

const tg = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith(`/file/bot${encodeURIComponent(TG_TOKEN)}/`)) {
    const filePath = req.url.slice(`/file/bot${encodeURIComponent(TG_TOKEN)}/`.length);
    if (oversizedDownload) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(1024 * 1024, 0x41);
      for (let i = 0; i < 22; i++) res.write(chunk);
      return res.end();
    }
    const buf = fileMap.get(filePath);
    if (!buf) return res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(buf);
  }
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const payload = body ? JSON.parse(body) : {};
    if (req.url?.endsWith('/sendMessage')) {
      sent.push(payload);
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
    }
    if (req.url?.endsWith('/getFile')) {
      const fp = `docs/${payload.file_id}.bin`;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: { file_path: fp } }));
    }
    if (req.url?.endsWith('/getUpdates')) {
      getUpdatesCalls.push(payload);
      if (getUpdatesError) {
        const err = getUpdatesError;
        return res.writeHead(err.status, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, description: err.description }));
      }
      const batch = queuedUpdates.splice(0);
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: batch }));
    }
    return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }));
  });
});
await new Promise((r) => tg.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  OLLAMA_URL: 'http://127.0.0.1:9',
  TELEGRAM_API_URL: `http://127.0.0.1:${tg.address().port}`,
  TELEGRAM_BOT_TOKEN: TG_TOKEN,
  TELEGRAM_CHAT_ID: TG_CHAT,
  WEB_URL: 'https://box.example.ts.net:4321',
});

const { config } = await import('../src/config.ts');
const { parseCaptureText, parseCaption } = await import('../src/capture-input.ts');
const { handleTelegramUpdate, startTelegramInbound } = await import('../src/telegram-inbound.ts');
const tgInboundMod = await import('../src/telegram-inbound.ts');
const { telegramDownload } = await import('../src/notify.ts');
const Q = await import('../src/queue.ts');
const { buildIndex } = await import('../src/indexer.ts');
const { app } = await import('../src/web/server.ts');

test.after(() => {
  tg.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const resetState = () => {
  sent.length = 0;
  getUpdatesCalls.length = 0;
  queuedUpdates = [];
  getUpdatesError = null;
  fileMap = new Map();
  oversizedDownload = false;
  fs.rmSync(config.stateDir, { recursive: true, force: true });
};

test('parseCaptureText handles balanced parens, trailing punctuation, entities, and standalone !', () => {
  assert.deepEqual(
    parseCaptureText('참고 (https://en.wikipedia.org/wiki/Foo_(bar)). 재밌다!'),
    { urls: ['https://en.wikipedia.org/wiki/Foo_(bar)'], deep: false, memo: '참고 재밌다!' },
  );
  assert.deepEqual(
    parseCaptureText('see (https://x.com/a) later'),
    { urls: ['https://x.com/a'], deep: false, memo: 'see later' },
  );
  assert.deepEqual(
    parseCaptureText('see <https://x.com/a> later'),
    { urls: ['https://x.com/a'], deep: false, memo: 'see later' },
  );
  assert.deepEqual(
    parseCaptureText('HTTPS://Example.com/a 메모'),
    { urls: ['HTTPS://Example.com/a'], deep: false, memo: '메모' },
  );
  assert.deepEqual(
    parseCaptureText('! https://example.com/a, https://example.com/b?x=1!2 나중에 읽기'),
    { urls: ['https://example.com/a', 'https://example.com/b?x=1!2'], deep: true, memo: '나중에 읽기' },
  );
  assert.deepEqual(
    parseCaptureText('핵심 글 https://example.com/c !'),
    { urls: ['https://example.com/c'], deep: true, memo: '핵심 글' },
  );
  assert.deepEqual(
    parseCaptureText('여기 링크', [{ type: 'text_link', url: 'https://example.com/entity.' }]),
    { urls: ['https://example.com/entity'], deep: false, memo: '여기 링크' },
  );
  assert.deepEqual(parseCaption('! 중요한 논문'), { deep: true, memo: '중요한 논문' });
  assert.deepEqual(parseCaption('읽어볼 것!'), { deep: false, memo: '읽어볼 것!' });
});

test('handleTelegramUpdate enforces single-chat allowlist and handles URL, promote, block, and /status', async () => {
  resetState();

  assert.equal(await handleTelegramUpdate({ update_id: 1, message: { chat: { id: 999 }, text: 'https://example.com/evil' } }), false);
  assert.equal(Q.all().length, 0);
  assert.equal(sent.length, 0);

  assert.equal(await handleTelegramUpdate({ update_id: 2, message: { chat: { id: TG_CHAT }, text: 'https://example.com/post 메모' } }), true);
  let items = Q.all();
  assert.equal(items.length, 1);
  assert.equal(items[0].origin, 'telegram');
  assert.equal(items[0].force_deep, false);
  assert.equal(items[0].memo, '메모');
  assert.match(sent.at(-1).text, /⏳ 수집 중/);

  assert.equal(await handleTelegramUpdate({ update_id: 3, message: { chat: { id: TG_CHAT }, text: '! https://example.com/post' } }), true);
  items = Q.all();
  assert.equal(items.length, 1);
  assert.equal(items[0].force_deep, true);
  assert.match(sent.at(-1).text, /↑ 깊게로 올림/);

  assert.equal(await handleTelegramUpdate({ update_id: 4, message: { chat: { id: TG_CHAT }, text: 'http://127.0.0.1:4321/ops' } }), true);
  assert.equal(Q.all().length, 1);
  assert.match(sent.at(-1).text, /수집할 수 없는 주소/);

  assert.equal(await handleTelegramUpdate({ update_id: 5, message: { chat: { id: TG_CHAT }, text: '/status' } }), true);
  assert.match(sent.at(-1).text, /대기열: 대기 1/);

  assert.equal(await handleTelegramUpdate({ update_id: 6, message: { chat: { id: TG_CHAT }, text: '안녕하세요' } }), true);
  assert.match(sent.at(-1).text, /URL이나 파일/);
});

test('handleTelegramUpdate handles documents, cleans duplicate uploads, and rejects bad extension or oversized files', async () => {
  resetState();
  const pdf = Buffer.from('%PDF-1.4 test doc');
  fileMap.set('docs/f1.bin', pdf);
  fileMap.set('docs/f2.bin', pdf);

  await handleTelegramUpdate({
    update_id: 10,
    message: { chat: { id: TG_CHAT }, document: { file_id: 'f1', file_name: 'paper.pdf', file_size: pdf.length }, caption: '! 요약' },
  });
  assert.equal(Q.all().length, 1);
  assert.equal(Q.all()[0].force_deep, true);
  assert.equal(Q.all()[0].memo, '요약');
  assert.equal(fs.readdirSync(config.uploadsDir).length, 1);
  assert.match(sent.at(-1).text, /⏳ 수집 중: paper\.pdf/);

  await handleTelegramUpdate({
    update_id: 11,
    message: { chat: { id: TG_CHAT }, document: { file_id: 'f2', file_name: 'copy.pdf', file_size: pdf.length } },
  });
  assert.equal(Q.all().length, 1);
  assert.equal(fs.readdirSync(config.uploadsDir).length, 1, 'duplicate upload file must be removed');
  assert.match(sent.at(-1).text, /이미 저장됨/);

  await handleTelegramUpdate({
    update_id: 12,
    message: { chat: { id: TG_CHAT }, document: { file_id: 'bad', file_name: 'notes.exe', file_size: 10 } },
  });
  assert.match(sent.at(-1).text, /PDF, \.md\(Web Clipper\), \.html 파일만 받습니다/);

  await handleTelegramUpdate({
    update_id: 13,
    message: { chat: { id: TG_CHAT }, document: { file_id: 'big', file_name: 'huge.pdf', file_size: 21 * 1024 * 1024 } },
  });
  assert.match(sent.at(-1).text, /20MB/);

  oversizedDownload = true;
  await assert.rejects(telegramDownload('docs/stream.bin', 20 * 1024 * 1024), /파일 크기 제한 초과/);
  await assert.rejects(telegramDownload('../secret', 1024), /잘못된 텔레그램 파일 경로/);
});

test('startTelegramInbound persists offset across polls and stops cleanly', async () => {
  resetState();
  queuedUpdates = [
    { update_id: 41, message: { chat: { id: TG_CHAT }, text: 'https://example.com/polled' } },
  ];
  const bot = startTelegramInbound({ pollTimeoutSec: 0, errorDelayMs: 50 });
  assert.ok(bot);
  const offsetFile = path.join(config.stateDir, 'telegram-offset.json');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !fs.existsSync(offsetFile)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  bot.stop();
  assert.equal(Q.all().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(offsetFile, 'utf8')).offset, 42);
  assert.ok(getUpdatesCalls.length >= 1);
});

test('POST /api/capture validates JSON, CSRF, URL safety, and supports Share Sheet text', async () => {
  resetState();

  const okRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/shortcut', memo: '단축어', deep: true }),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.duplicate, false);
  assert.equal(okJson.status, 'queued');

  const dupRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/shortcut' }),
  });
  assert.equal((await dupRes.json()).duplicate, true);

  const textRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '! 좋은 글 https://example.com/share 참고' }),
  });
  assert.equal(textRes.status, 200);
  const shareItem = Q.all().find((i) => i.url === 'https://example.com/share');
  assert.ok(shareItem);
  assert.equal(shareItem.force_deep, true);
  assert.equal(shareItem.memo, '좋은 글 참고');

  const blockedRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:4321/' }),
  });
  assert.equal(blockedRes.status, 400);
  assert.equal((await blockedRes.json()).ok, false);

  const badUrlRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'not-a-url' }),
  });
  assert.equal(badUrlRes.status, 400);

  const nonJsonRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'https://example.com/plain',
  });
  assert.equal(nonJsonRes.status, 415);

  const crossSite = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ url: 'https://example.com/csrf' }),
  });
  assert.equal(crossSite.status, 403);

  const crossOrigin = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'box.example.ts.net:4321', origin: 'https://evil.example' },
    body: JSON.stringify({ url: 'https://example.com/csrf2' }),
  });
  assert.equal(crossOrigin.status, 403);

  const strFalseRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/str-false', deep: 'false' }),
  });
  assert.equal(strFalseRes.status, 200);
  assert.equal(Q.all().find((i) => i.url === 'https://example.com/str-false')?.force_deep, false);

  const strTrueRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/str-true', deep: 'true' }),
  });
  assert.equal(strTrueRes.status, 200);
  assert.equal(Q.all().find((i) => i.url === 'https://example.com/str-true')?.force_deep, true);

  const bigBodyRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/big', memo: 'a'.repeat(65 * 1024) }),
  });
  assert.equal(bigBodyRes.status, 413);
  assert.equal((await bigBodyRes.json()).ok, false);
});

test('GET /quick pre-fills form without enqueueing and /ops shows quick-capture panel safely', async () => {
  resetState();
  const quickRes = await app.request('/quick?url=https%3A%2F%2Fexample.com%2Fbm&memo=%EB%A9%94%EB%AA%A8&deep=1');
  assert.equal(quickRes.status, 200);
  assert.equal(quickRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(quickRes.headers.get('content-security-policy'), "frame-ancestors 'none'");
  const quickHtml = await quickRes.text();
  assert.match(quickHtml, /value="https:\/\/example\.com\/bm"/);
  assert.match(quickHtml, /value="메모"/);
  assert.match(quickHtml, /name="deep" checked/);
  assert.equal(Q.all().length, 0, 'GET /quick must not enqueue');

  await buildIndex({ embeddings: false });
  const opsRes = await app.request('/ops');
  assert.equal(opsRes.status, 200);
  const opsHtml = await opsRes.text();
  assert.match(opsHtml, /빠른 수집 \(텔레그램 · 단축어 · 북마클릿\)/);
  assert.match(opsHtml, /POST https:\/\/box\.example\.ts\.net:4321\/api\/capture/);
  assert.ok(!opsHtml.includes(TG_TOKEN), 'must not leak telegram token');
  assert.ok(!opsHtml.includes(TG_CHAT), 'must not leak telegram chat id');
  assert.ok(!/href="javascript:/i.test(opsHtml), 'bookmarklet must stay as escaped code text');

  getUpdatesError = { status: 409, description: 'Conflict: terminated by other getUpdates request' };
  const bot = startTelegramInbound({ pollTimeoutSec: 0, errorDelayMs: 50, minIdleMs: 10 });
  assert.ok(bot);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && tgInboundMod.lastInbound?.ok !== false) {
    await new Promise((r) => setTimeout(r, 20));
  }
  bot.stop();
  assert.equal(tgInboundMod.lastInbound?.ok, false);
  assert.match(tgInboundMod.lastInbound?.detail || '', /409 충돌/);

  const opsErrRes = await app.request('/ops');
  assert.equal(opsErrRes.status, 200);
  const opsErrHtml = await opsErrRes.text();
  assert.match(opsErrHtml, /409 충돌/);
  assert.ok(!opsErrHtml.includes(TG_TOKEN), 'must not leak telegram token');
  assert.ok(!opsErrHtml.includes(TG_CHAT), 'must not leak telegram chat id');
});
