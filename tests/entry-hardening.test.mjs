import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// 진입점이 흔한 장애(연결 끊김·DNS·429·update 번호 재설정)와 흔한 입력 형태를 견디는지
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-hardening-'));
const CHAT = '4242';
const TOKEN = '99:hardening_secret';

/** 가짜 텔레그램. script[method]에 넣은 응답을 차례로 쓰고, 비면 정상 응답한다 */
const tg = { calls: [], sent: [], script: {}, updates: () => [] };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const method = req.url.startsWith('/file/') ? 'file' : req.url.split('/').at(-1);
    const payload = body ? JSON.parse(body) : {};
    tg.calls.push({ method, payload, at: Date.now() });
    const step = tg.script[method]?.shift();
    if (step === 'reset') return req.socket.destroy();
    const json = (status, v) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (step) return json(step.status, { ok: false, description: 'x', parameters: step.retryAfter !== undefined ? { retry_after: step.retryAfter } : undefined });
    if (method === 'file') return res.writeHead(200).end(`%PDF ${req.url.split('/').at(-1)}`);
    if (method === 'getFile') return json(200, { ok: true, result: { file_path: `d/${payload.file_id}` } });
    if (method === 'getUpdates') return json(200, { ok: true, result: tg.updates(payload.offset) });
    if (method === 'sendMessage') tg.sent.push(payload.text);
    return json(200, { ok: true, result: {} });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;

const env = {
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  BROWSER_PROFILE: path.join(tmp, 'profile'),
  OLLAMA_URL: 'http://127.0.0.1:9',
  TELEGRAM_API_URL: API,
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_CHAT_ID: CHAT,
  TELEGRAM_INBOUND: '1',
  GIT_PUSH: '0',
};
Object.assign(process.env, env);

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const Q = await import('../src/queue.ts');
const { parseCaptureText } = await import('../src/capture-input.ts');
const Notify = await import('../src/notify.ts');
const { handleTelegramUpdate, startTelegramInbound } = await import('../src/telegram-inbound.ts');
const { captureOne, runCapture } = await import('../src/stages/capture.ts');
const { ipBlocked } = await import('../src/url-guard.ts');
const { normalizeUrl, readDoc } = await import('../src/util.ts');
const { app } = await import('../src/web/server.ts');
initKnowledge();
if (Notify.telegramRetry) Object.assign(Notify.telegramRetry, { sendDelaysMs: [5, 5], fileDelaysMs: [5, 5, 5] });

test.after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
test.beforeEach(() => {
  Object.assign(tg, { calls: [], sent: [], script: {}, updates: () => [] });
  fs.rmSync(config.stateDir, { recursive: true, force: true });
  mock.restoreAll();
});

const count = (method) => tg.calls.filter((c) => c.method === method).length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !fn()) await wait(10);
  assert.ok(fn(), `기다린 조건이 되지 않음: ${fn}`);
};
const msg = (update_id, text, extra = {}) => ({ update_id, message: { chat: { id: CHAT }, text, ...extra } });
const pdf = (update_id, extra = {}) => ({ update_id, message: { chat: { id: CHAT }, document: { file_id: `f${update_id}`, file_name: 'a.pdf' }, ...extra } });
const offsetFile = () => path.join(config.stateDir, 'telegram-offset.json');
const putOffset = (v) => (fs.mkdirSync(config.stateDir, { recursive: true }), fs.writeFileSync(offsetFile(), typeof v === 'string' ? v : JSON.stringify(v)));
const readOffset = () => JSON.parse(fs.readFileSync(offsetFile(), 'utf8')).offset;
const poll = async (fn, opts = {}) => {
  const bot = startTelegramInbound({ pollTimeoutSec: 0, errorDelayMs: 40, minIdleMs: 20, ...opts });
  try {
    await fn();
  } finally {
    bot.stop();
    await wait(30);
  }
};
const api = async (body) => {
  const res = await app.request('/api/capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};
const article = { title: '글', markdown: '충분히 긴 본문입니다.', wordCount: 100, extractor: 'test' };
const noImages = async (_id, markdown) => ({ markdown, images: [] });

// ---------- entry-1, entry-13 ----------
/** telegram-bot-api TQueue처럼: offset이 마지막 번호보다 훨씬 크면 확정하지 않고 처음부터 돌려준다 */
const realQueue = (list) => (offset) => {
  const tail = list.length ? list.at(-1).update_id + 1 : 0;
  if (offset <= tail + 10) while (list.length && list[0].update_id < offset) list.shift();
  return [...list];
};

test('entry-1: 번호가 작아진 update도 한 번만 처리하고 확정한다', async () => {
  putOffset({ offset: 812345679, at: new Date().toISOString() });
  const list = [msg(203344556, 'https://after.example/a')];
  tg.updates = realQueue(list);
  await poll(async () => {
    await until(() => list.length === 0);
    await wait(150);
  });
  assert.equal(tg.sent.length, 1);
  assert.equal(readOffset(), 203344557);
});

test('entry-1: 6일 넘게 새 메시지가 없으면 저장한 번호를 버리고 0부터 묻는다', async () => {
  const at = (days) => new Date(Date.now() - days * 86400_000).toISOString();
  putOffset({ offset: 900, at: at(7) });
  await poll(() => until(() => count('getUpdates')));
  assert.equal(tg.calls[0].payload.offset, 0);
  tg.calls = [];
  putOffset({ offset: 900, at: at(1) });
  await poll(() => until(() => count('getUpdates')));
  assert.equal(tg.calls[0].payload.offset, 900);
});

test('entry-1: 어떤 응답이 와도 쉬지 않고 돌지 않으며 같은 메시지에 다시 답하지 않는다', async () => {
  const same = msg(7, 'https://loop.example/a');
  const cases = {
    '확정해도 같은 메시지': () => [same],
    '번호 없음': () => [{ message: same.message }],
    '번호가 문자열·음수': () => [{ ...same, update_id: 'x' }, { ...same, update_id: -5 }],
    'null 원소': () => [null],
    '배열이 아님': () => ({ a: 1 }),
    '문자열': () => 'abc',
    '번갈아 오는 두 번호': (o) => [o === 8 ? msg(3, 'https://loop.example/b') : same],
  };
  for (const [name, updates] of Object.entries(cases)) {
    Object.assign(tg, { calls: [], sent: [], updates });
    fs.rmSync(config.stateDir, { recursive: true, force: true });
    await poll(() => wait(300));
    assert.ok(count('getUpdates') <= 20, `${name}: ${count('getUpdates')}회 요청`);
    assert.ok(tg.sent.length <= 2, `${name}: 답장 ${tg.sent.length}개`);
  }
});

test('entry-1: 음수나 지나치게 큰 retry_after에도 바로 다시 묻지 않는다', async () => {
  for (const retryAfter of [-1, 1e12]) {
    tg.calls = [];
    tg.script.getUpdates = Array.from({ length: 5000 }, () => ({ status: 429, retryAfter }));
    await poll(() => wait(250));
    assert.ok(count('getUpdates') <= 8, `${retryAfter}: ${count('getUpdates')}회`);
  }
});

test('entry-13: offset 파일 값이 이상하면 0부터 시작한다', async () => {
  for (const bad of ['null', '{"offset":"12x"}', '{"offset":-3}', '{"offset":1.5}', '[]', '']) {
    tg.calls = [];
    putOffset(bad);
    await poll(() => until(() => count('getUpdates')));
    assert.equal(tg.calls[0].payload.offset, 0, bad);
  }
});

// ---------- entry-2 ----------
test('entry-2: 192.0.0.0/24와 192.0.2.0/24만 막고 WordPress.com 대역은 받는다', () => {
  for (const ip of ['192.0.78.12', '192.0.66.2', '192.0.43.8', '192.0.1.1', '::ffff:192.0.78.12']) assert.equal(ipBlocked(ip), false, ip);
  for (const ip of ['192.0.0.1', '192.0.0.170', '192.0.2.5', '192.168.0.1', '10.0.0.1', '127.0.0.1', '100.64.0.1', '::ffff:192.0.2.5']) assert.equal(ipBlocked(ip), true, ip);
});

// ---------- entry-3, entry-7 ----------
test('entry-3: 접속은 사용자가 준 주소로, 중복 판정은 정규화한 주소로 한다', async () => {
  const given = 'https://www.kdi.re.kr/research/reportView?pub_no=18601&utm_source=x';
  const { item } = Q.enqueue({ url: given, origin: 'web' });
  assert.equal(Q.fetchUrl(Q.get(item.id)), given);
  assert.equal(item.url, 'https://kdi.re.kr/research/reportView?pub_no=18601');
  assert.equal(Q.enqueue({ url: item.url, origin: 'web' }).duplicate, true);
  await captureOne(Q.get(item.id), { extract: async () => article, storeImages: noImages });
  const source = readDoc(path.join(config.knowledgeDir, Q.get(item.id).raw)).data.source;
  assert.equal(source, 'https://www.kdi.re.kr/research/reportView?pub_no=18601', '원문 링크는 열리는 주소여야 한다');
  // 대기열이 없어져도 원문만으로 중복을 알아본다
  fs.rmSync(config.queueDir, { recursive: true, force: true });
  assert.equal(Q.enqueue({ url: 'https://m.kdi.re.kr/research/reportView?pub_no=18601', origin: 'web' }).duplicate, true);
});

test('entry-3: 네이버 블로그는 모바일 주소로 연다', () => {
  for (const url of ['https://m.blog.naver.com/a/1', 'https://blog.naver.com/a/1', 'http://www.blog.naver.com/a/1'])
    assert.equal(new URL(Q.fetchUrl({ url: normalizeUrl(url), fetch_url: url })).hostname, 'm.blog.naver.com');
  assert.equal(Q.fetchUrl({ url: 'https://blog.naver.com/a/1' }), 'https://m.blog.naver.com/a/1', '예전 항목(fetch_url 없음)');
  assert.equal(Q.fetchUrl({ url: 'https://evil-blog.naver.com.example.com/a' }), 'https://evil-blog.naver.com.example.com/a');
});

test('entry-7: s·t·si는 뜻이 분명한 사이트에서만 지운다', () => {
  assert.notEqual(normalizeUrl('https://www.phpbb.com/community/viewtopic.php?t=2658711'), normalizeUrl('https://www.phpbb.com/community/viewtopic.php?t=2649466'));
  assert.equal(normalizeUrl('https://board.example.com/?s=1&si=2&utm_source=a'), 'https://board.example.com/?s=1&si=2');
  assert.equal(normalizeUrl('https://twitter.com/a/status/1?s=20&t=zz'), 'https://x.com/a/status/1');
  assert.equal(normalizeUrl('https://www.youtube.com/watch?v=abc&t=10s&si=q'), 'https://youtube.com/watch?v=abc');
  assert.equal(normalizeUrl('https://youtu.be/abc?si=q'), 'https://youtu.be/abc');
  assert.equal(normalizeUrl('https://notx.com/a?t=1'), 'https://notx.com/a?t=1');
});

// ---------- entry-4 ----------
test('entry-4: 수집하는 동안 붙인 !와 메모가 남는다', async () => {
  const url = 'https://example.com/race';
  Q.enqueue({ url, origin: 'telegram' });
  await runCapture({
    delayMs: 0,
    capture: (it) => captureOne(it, {
      extract: async () => (assert.equal(Q.enqueue({ url, memo: '꼭 깊게', forceDeep: true, origin: 'telegram' }).promoted, true), article),
      storeImages: noImages,
    }),
  });
  const it = Q.findByUrl(url);
  assert.deepEqual([it.status, it.force_deep, it.tier, it.memo], ['captured', true, 'deep', '꼭 깊게']);
  assert.equal(readDoc(path.join(config.knowledgeDir, it.raw)).data.memo, '꼭 깊게');
});

test('entry-4: 앞 글을 수집하는 동안 뒤 글에 붙인 !와 메모가 남고, 실패해도 지워지지 않는다', async () => {
  Q.enqueue({ url: 'https://example.com/r1', origin: 'telegram' });
  await wait(5);
  const second = Q.enqueue({ url: 'https://example.com/r2', origin: 'telegram' }).item;
  await runCapture({
    delayMs: 0,
    capture: (it) => captureOne(it, {
      extract: async () => {
        if (it.id === second.id) throw new Error('추출 실패');
        Q.enqueue({ url: 'https://example.com/r2', memo: '나중 메모', forceDeep: true, origin: 'telegram' });
        return article;
      },
      storeImages: noImages,
    }),
  });
  const it = Q.get(second.id);
  assert.deepEqual([it.status, it.attempts, it.force_deep, it.memo], ['queued', 1, true, '나중 메모']);
});

// ---------- entry-5 ----------
const failDns = (code) => mock.method(dns, 'lookup', (_h, _o, cb) => cb(Object.assign(new Error(code), { code })));

test('entry-5: DNS가 끊긴 동안은 대기로 남고, 계속 안 되면 상한에서 실패로 끝난다', async () => {
  for (const code of ['EAI_AGAIN', 'ENOTFOUND']) {
    failDns(code);
    const { item } = Q.enqueue({ url: `https://dns-${code.toLowerCase().replace('_', '-')}.example/a`, origin: 'telegram' });
    for (let i = 0; i < 3; i++) await runCapture({ delayMs: 0 });
    let it = Q.get(item.id);
    assert.deepEqual([it.status, it.attempts], ['queued', 0], code);
    for (let i = 0; i < 20; i++) await runCapture({ delayMs: 0 });
    it = Q.get(item.id);
    assert.equal(it.status, 'failed');
    assert.match(it.error, /이름을 찾을 수 없습니다/);
    mock.restoreAll();
    assert.equal(tg.sent.filter((t) => t.includes('추출 실패')).length, 1);
    tg.sent = [];
  }
});

test('entry-5: 내부 주소로 풀리는 이름은 재시도 없이 바로 거부한다', async () => {
  mock.method(dns, 'lookup', (_h, _o, cb) => cb(null, [{ address: '10.0.0.5', family: 4 }]));
  const { item } = Q.enqueue({ url: 'https://rebind.example/a', origin: 'telegram' });
  await runCapture({ delayMs: 0 });
  assert.equal(Q.get(item.id).status, 'failed');
});

test('entry-5: 원문 없이 실패한 글은 ! 없이 다시 보내도 다시 수집한다', async () => {
  const { item } = Q.enqueue({ url: 'https://kdi.example/a', origin: 'telegram' });
  Q.save(Object.assign(Q.get(item.id), { status: 'failed', attempts: 2, error: '이름을 찾을 수 없습니다' }));
  await handleTelegramUpdate(msg(1, 'https://www.kdi.example/a 메모'));
  const it = Q.get(item.id);
  assert.deepEqual([it.status, it.attempts, it.error, it.memo, it.fetch_url, !!it.force_deep], ['queued', 0, undefined, '메모', 'https://www.kdi.example/a', false]);
  assert.match(tg.sent[0], /다시 수집/);
  // 원문이 있는 실패(증류 실패)는 다시 수집하지 않는다
  const raw = path.join('raw', 'x.raw.md');
  fs.mkdirSync(path.join(config.knowledgeDir, 'raw'), { recursive: true });
  fs.writeFileSync(path.join(config.knowledgeDir, raw), 'x');
  Q.save(Object.assign(it, { status: 'failed', raw }));
  assert.equal(Q.enqueue({ url: 'https://kdi.example/a', origin: 'web' }).duplicate, true);
  assert.equal(Q.get(item.id).status, 'failed');
  fs.rmSync(path.join(config.knowledgeDir, raw));
});

// ---------- entry-6 ----------
test('entry-6: getFile·다운로드의 일시적 실패는 재시도해 저장한다', async () => {
  tg.script = { getFile: ['reset', { status: 502 }], file: [{ status: 503 }] };
  await handleTelegramUpdate(pdf(1));
  assert.equal(Q.all().length, 1);
  assert.equal(tg.sent.length, 1);
  assert.match(tg.sent[0], /수집 중: a\.pdf/);
});

test('entry-6: 끝내 못 받으면 확정하지 않고 다시 받아 저장한다', async () => {
  const list = [pdf(50)];
  tg.updates = realQueue(list);
  tg.script.getFile = Array(6).fill('reset'); // 첫 시도(4회)를 모두 실패시킨다
  await poll(() => until(() => list.length === 0));
  assert.equal(Q.all().length, 1);
  assert.deepEqual(tg.sent.map((t) => /수집 중/.test(t)), [true]);
});

test('entry-6: 계속 안 되면 상한에서 실패를 알리고 다음 메시지로 넘어간다', async () => {
  const list = [pdf(60), msg(61, 'https://next.example/a')];
  tg.updates = realQueue(list);
  tg.script.getFile = Array(1000).fill('reset');
  await poll(() => until(() => list.length === 0), { errorDelayMs: 5 });
  assert.equal(count('getFile'), 20, '5번 × 4회');
  assert.match(tg.sent[0], /파일 수집 실패: a\.pdf[\s\S]*다시 보내/);
  assert.match(tg.sent[1], /next\.example/);
  assert.ok(!tg.sent.join().includes(TOKEN));
});

test('entry-6: 다시 해도 안 되는 실패(400)는 바로 답한다', async () => {
  tg.script.getFile = [{ status: 400 }];
  await handleTelegramUpdate(pdf(1), { final: false });
  assert.equal(count('getFile'), 1);
  assert.match(tg.sent[0], /파일 수집 실패/);
});

// ---------- entry-8 ----------
test('entry-8: 429는 retry_after만큼 기다렸다 보내고, 5xx는 다시 보낸다', async () => {
  tg.script.sendMessage = [{ status: 429, retryAfter: 1 }, { status: 502 }];
  await Notify.notify('노트 작성');
  const calls = tg.calls.filter((c) => c.method === 'sendMessage');
  assert.equal(calls.length, 3);
  assert.ok(calls[1].at - calls[0].at >= 990, `${calls[1].at - calls[0].at}ms`);
  assert.deepEqual(tg.sent, ['노트 작성']);
  assert.equal(Notify.lastNotify.ok, true);
});

test('entry-8: 계속 실패하면 상한에서 멈춘다', async () => {
  tg.script.sendMessage = Array(100).fill({ status: 502 });
  await Notify.notify('x');
  assert.equal(count('sendMessage'), 3);
  assert.equal(Notify.lastNotify.ok, false);
});

test('entry-8: 보낸 뒤 응답을 못 받으면 도착했을 수 있으므로 다시 보내지 않는다', async () => {
  tg.script.sendMessage = ['reset'];
  await Notify.notify('x');
  assert.equal(count('sendMessage'), 1);
  assert.match(Notify.lastNotify.detail, /도착했는지 확인하지 못함/);
});

test('entry-8: 연결하지 못했으면 보내지 않은 것이므로 다시 보낸다', async () => {
  const good = config.telegram.apiUrl;
  config.telegram.apiUrl = 'http://127.0.0.1:1';
  Object.assign(Notify.telegramRetry, { sendDelaysMs: [80, 80] });
  try {
    const p = Notify.notify('살아남음');
    await wait(40);
    config.telegram.apiUrl = good;
    await p;
  } finally {
    config.telegram.apiUrl = good;
    Object.assign(Notify.telegramRetry, { sendDelaysMs: [5, 5] });
  }
  assert.deepEqual(tg.sent, ['살아남음']);
});

// ---------- entry-9 ----------
test('entry-9: 문장부호·조사가 붙거나 이어 붙은 URL을 바르게 나눈다', () => {
  const urls = (t) => parseCaptureText(t).urls;
  const o = 'https://one.example';
  const cases = [
    [`“${o}/q1”를 읽어봐`, [`${o}/q1`]],
    [`‘${o}/q1’`, [`${o}/q1`]],
    [`「${o}/q1」 『${o}/q2』`, [`${o}/q1`, `${o}/q2`]],
    [`（${o}/q1）。`, [`${o}/q1`]],
    [`${o}/z。${o}/y、`, [`${o}/z`, `${o}/y`]],
    [`${o}/t1을 읽어봐`, [`${o}/t1`]],
    [`(${o}/w_(b))를 보자`, [`${o}/w_(b)`]],
    [`${o}에서 봤어`, [o]],
    [`${o}/u1,${o}/u2`, [`${o}/u1`, `${o}/u2`]],
    [`${o}/u1${o}/u2`, [`${o}/u1`, `${o}/u2`]],
    [`[${o}/m1](${o}/m1)`, [`${o}/m1`]],
    [`<${o}/v1|제목>`, [`${o}/v1`]],
    // 그대로 두어야 하는 것
    ['https://web.archive.org/web/2020/https://a.example/x', ['https://web.archive.org/web/2020/https://a.example/x']],
    [`${o}/?u=https://b.example/x`, [`${o}/?u=https://b.example/x`]],
    [`${o}/wiki/인공지능의`, [`${o}/wiki/인공지능의`]],
    ['https://한글.한국/a', ['https://한글.한국/a']],
    [`${o}/css?family=A|B`, [`${o}/css?family=A|B`]],
  ];
  for (const [t, want] of cases) assert.deepEqual(urls(t), want, t);
  assert.equal(parseCaptureText(`<${o}/v1|제목> 메모`).memo, '제목 메모');
  assert.equal(parseCaptureText(`[${o}/m1](${o}/m1)`).memo, undefined);
});

// ---------- entry-10 ----------
test('entry-10: 처리 전 글에 붙인 메모는 저장하고, 처리한 글이면 반영되지 않았다고 답한다', async () => {
  await api({ url: 'https://ap.example/5', memo: '처음' });
  const r = await api({ url: 'https://ap.example/5', memo: '추가 메모' });
  const it = Q.findByUrl('https://ap.example/5');
  assert.equal(it.memo, '처음 / 추가 메모');
  assert.match(r.json.message, /메모를 추가했습니다/);
  await handleTelegramUpdate(msg(1, 'https://ap.example/5 추가 메모'));
  assert.equal(Q.get(it.id).memo, '처음 / 추가 메모', '같은 메모를 두 번 적지 않는다');
  Q.save(Object.assign(Q.get(it.id), { status: 'done', tier: 'light' }));
  await handleTelegramUpdate(msg(2, 'https://ap.example/5 늦은 메모'));
  assert.equal(Q.get(it.id).memo, '처음 / 추가 메모');
  assert.match(tg.sent.at(-1), /메모는 반영하지 않았습니다/);
});

// ---------- entry-11 ----------
test('entry-11: 단축어 text의 URL을 모두 넣고, 못 넣은 것은 응답에 적는다', async () => {
  const r = await api({ text: 'https://ap.example/1 그리고 https://ap.example/2 http://127.0.0.1/x' });
  assert.equal(r.status, 200);
  assert.equal(r.json.url, 'https://ap.example/1');
  assert.deepEqual(r.json.items.map((i) => i.ok), [true, true, false]);
  assert.match(r.json.message, /127\.0\.0\.1.*내부 주소/);
  assert.equal(Q.all().length, 2);
  assert.equal((await api({ text: 'http://127.0.0.1/x' })).status, 400);
});

test('entry-11: 받지 않는 첨부라도 캡션의 URL은 저장한다', async () => {
  const doc = (document) => ({ update_id: 1, message: { chat: { id: CHAT }, document, caption: 'https://one.example/i 참고' } });
  await handleTelegramUpdate(doc({ file_id: 'x', file_name: 'a.docx' }));
  assert.equal(Q.all().length, 1);
  assert.match(tg.sent[0], /파일만 받습니다[\s\S]*수집 중: https:\/\/one\.example\/i/);
  await handleTelegramUpdate(doc({ file_id: 'y', file_name: 'b.pdf', file_size: 30 * 1024 * 1024 }));
  assert.match(tg.sent[1], /20MB[\s\S]*이미 저장됨/);
  await handleTelegramUpdate({ update_id: 3, message: { chat: { id: CHAT }, document: { file_id: 'x', file_name: 'a.docx' } } });
  assert.equal(tg.sent[2], 'PDF, .md(Web Clipper), .html 파일만 받습니다.');
});

// ---------- entry-12 ----------
test('entry-12: CLI add는 받지 못한 입력을 알리고, --memo 값은 수집하지 않는다', () => {
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../src/cli.ts'), 'add', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  for (const args of [['example.com/a'], ['ftp://x.example/a'], [], ['--deep'], ['https://ok.example/z', '--memo'], ['https://ok.example/z', '--depp']]) {
    const r = cli(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.out, /추가하지 못함|사용법/);
  }
  assert.equal(Q.all().length, 0);
  assert.equal(cli('HTTPS://up.example/a').code, 0);
  assert.equal(cli('--memo', 'https://memo.example/ref', 'https://ok.example/a', '--deep').code, 0);
  assert.deepEqual(Q.all().map((i) => i.url), ['https://up.example/a', 'https://ok.example/a']);
  assert.deepEqual([Q.all()[1].memo, Q.all()[1].force_deep], ['https://memo.example/ref', true]);
});
