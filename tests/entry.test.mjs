import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// 진입점(MCP·웹)이 공개 인터넷에 열려도 안전한지: URL 허용 목록, 토큰, 마크다운 정화, 알림
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-test-'));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

const tgHits = [];
let tgStatus = 200; // 가짜 Telegram Bot API가 돌려줄 상태(토큰·채팅 거절을 흉내 낸다)
const tg = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : null;
    if (req.url?.endsWith('/sendMessage')) tgHits.push({ url: req.url, body: parsed });
    res.writeHead(tgStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: tgStatus >= 200 && tgStatus < 300 }));
  });
});
await new Promise((r) => tg.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  MCP_CAPTURE: '',
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  HOST: '127.0.0.1',
  MCP_PORT: String(await freePort()),
  MCP_TOKEN: '',
  TELEGRAM_API_URL: `http://127.0.0.1:${tg.address().port}`,
  TELEGRAM_BOT_TOKEN: '123456:tg_test_token',
  TELEGRAM_CHAT_ID: '987654321',
  OLLAMA_URL: 'http://127.0.0.1:9',
});

const { assertPublicUrl, assertPublicHost, BlockedUrlError, DnsError, ipBlocked, guardedFetch, safeLookup } = await import('../src/url-guard.ts');
const { guardProxy } = await import('../src/capture/guard-proxy.ts');
const Q = await import('../src/queue.ts');
const { config } = await import('../src/config.ts');
const { mcpHttp, describeRpc, TOOL_NAMES } = await import('../src/mcp.ts');
const C = await import('../src/conversation-knowledge.ts');
const { toHtml, safeHref, app } = await import('../src/web/server.ts');
const { buildIndex } = await import('../src/indexer.ts');
const { notify } = await import('../src/notify.ts');
const mcp = mcpHttp();
test.after(() => {
  mcp.close();
  tg.close();
});

test('only public http(s) URLs can be captured', async () => {
  for (const bad of [
    'file:///Users/me/.env',
    'javascript:alert(1)',
    'ftp://example.com/x',
    'http://localhost:4321/',
    'http://127.0.0.1:11434/api/tags',
    'http://10.0.0.5/',
    'http://192.168.0.1/admin',
    'http://172.20.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.101.102.103:4321/', // Tailscale
    'https://macmini.tail1234.ts.net/',
    'http://[::1]:4321/',
    'http://[::ffff:127.0.0.1]:4321/', // URL이 [::ffff:7f00:1]로 바꾼다
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a00:5]/', // 10.0.0.5
    'http://[::ffff:6465:6667]/', // 100.101.102.103 (Tailscale)
    'http://[64:ff9b::7f00:1]/', // NAT64 loopback
    'http://[::7f00:1]/',
    'http://[fe80::1]/',
    'http://[fd7a:115c:a1e0::1]/',
    'http://printer.local/',
    'http://intranet/',
    'https://user:pw@example.com/',
  ]) assert.throws(() => assertPublicUrl(bad), BlockedUrlError, bad);
  assert.equal(assertPublicUrl('https://example.com/a?b=1').hostname, 'example.com');
  assert.doesNotThrow(() => assertPublicUrl('http://93.184.216.34/'));
  assert.doesNotThrow(() => assertPublicUrl('http://[::ffff:5db8:d822]/'), 'mapped public IPv4 stays allowed');
  assert.doesNotThrow(() => assertPublicUrl('http://[2606:4700::1111]/'));
  assert.equal(ipBlocked('::ffff:7f00:1'), true);
  assert.equal(ipBlocked('2606:4700::1111'), false);
  await assert.rejects(assertPublicHost('http://localhost.localdomain.example.invalid.localhost/'), BlockedUrlError);
});

test('connections are checked where they are made: guarded fetch, lookup, and the Chrome proxy', async () => {
  const internal = http.createServer((req, res) => res.end('internal secret'));
  await new Promise((r) => internal.listen(0, '127.0.0.1', r));
  const port = internal.address().port;
  try {
    await assert.rejects(guardedFetch(`http://127.0.0.1:${port}/`), BlockedUrlError);
    await assert.rejects(guardedFetch(`http://localhost:${port}/`), BlockedUrlError);
    await assert.rejects(new Promise((res, rej) => safeLookup('localhost', {}, (e) => (e ? rej(e) : res()))), BlockedUrlError);
    // 이름 확인 실패도 연결하지 않지만, 네트워크가 끊겨도 나므로 '내부 주소' 거부와 구분해 재시도한다
    await assert.rejects(assertPublicHost('https://no-such-host.invalid/'), DnsError, 'DNS failure is a retryable rejection');

    const proxy = new URL(await guardProxy());
    // CONNECT(HTTPS·WebSocket 터널)로 내부 주소에 붙지 못한다
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: `127.0.0.1:${port}` });
      req.on('connect', (res, socket) => (socket.destroy(), resolve(res.statusCode)));
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
    // 평문 HTTP 프록시 요청도 막힌다
    const plain = await new Promise((resolve, reject) => {
      http.get({ host: proxy.hostname, port: proxy.port, path: `http://localhost:${port}/` }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject);
    });
    assert.equal(plain, 403);
  } finally {
    internal.close();
  }
});

test('enqueue refuses internal URLs and keeps them out of the queue', () => {
  assert.throws(() => Q.enqueue({ url: 'file:///etc/passwd', origin: 'mcp' }), BlockedUrlError);
  assert.throws(() => Q.enqueue({ url: 'http://127.0.0.1:4321/', origin: 'web' }), BlockedUrlError);
  assert.equal(Q.all().length, 0);
});

test('uploaded files are deduplicated by content, not by name', () => {
  const up = (name, content) => {
    const p = path.join(tmp, `${Math.random()}-${name}`);
    fs.writeFileSync(p, content);
    return Q.enqueue({ file: p, name, origin: 'web' });
  };
  const a = up('paper.pdf', '%PDF one');
  const b = up('paper.pdf', '%PDF two');
  const c = up('copy.pdf', '%PDF one');
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, false, 'different PDFs with the same name are both kept');
  assert.notEqual(a.item.id, b.item.id);
  assert.equal(c.duplicate, true, 'same bytes under another name is a duplicate');
  assert.equal(a.item.platform, 'pdf');
});

test('promote needs a captured, non-deep item', () => {
  const q = Q.enqueue({ url: 'https://example.com/promote-me', origin: 'mcp' }).item;
  assert.equal(Q.promote(q.id).ok, false, 'not captured yet');
  assert.equal(Q.get(q.id).status, 'queued');
  Q.save(Object.assign(Q.get(q.id), { status: 'done', tier: 'light', raw: 'raw/2026/11/x.raw.md' }));
  const r = Q.promote(q.id);
  assert.equal(r.ok, true);
  assert.equal(Q.get(q.id).status, 'triaged');
  assert.equal(Q.get(q.id).tier, 'deep');
  assert.equal(Q.promote(q.id).ok, false, 'already deep');
  assert.equal(Q.promote('nope').ok, false);
});

const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const call = (pathname, headers = {}) =>
  fetch(`http://127.0.0.1:${config.mcpPort}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(init),
  });

test('MCP over HTTP rejects everything while MCP_TOKEN is empty', async () => {
  config.mcpToken = '';
  assert.equal((await call('/mcp')).status, 401);
  assert.equal((await call('/mcp', { authorization: 'Bearer ' })).status, 401);
  assert.equal((await call('/mcp/')).status, 404);
});

test('MCP requests are logged by method and tool name only, never args or token', async () => {
  const rpc = (body) => new Request('http://x/mcp', { method: 'POST', body: JSON.stringify(body) });
  assert.equal(await describeRpc(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capture_url', arguments: { url: 'https://secret.example/a', memo: 'private memo' } } })), 'tools/call capture_url');
  assert.equal(await describeRpc(rpc([{ method: 'initialize' }, { method: 'notifications/initialized' }, { method: 'tools/list' }])), 'initialize, tools/list');
  assert.equal(await describeRpc(rpc({ method: 'tools/call', params: { name: 'x\ninjected' } })), 'tools/call x?injected');
  assert.equal(await describeRpc(new Request('http://x/mcp', { method: 'POST', body: 'not json' })), 'POST');

  const token = 'c'.repeat(48);
  config.mcpToken = token;
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    const r = await fetch(`http://127.0.0.1:${config.mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'MuseBot/1.0', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: '아무도 몰라야 할 검색어' } } }),
    });
    await r.text();
  } finally {
    console.error = orig;
    config.mcpToken = '';
  }
  const out = lines.join('\n');
  assert.match(out, /MCP tools\/call search \(헤더, MuseBot\/1\.0\)/);
  assert.ok(!out.includes(token), 'token must not be logged');
  assert.ok(!out.includes('아무도 몰라야 할 검색어'), 'arguments must not be logged');
});

test('MCP over HTTP accepts the Bearer header; the path token only when MCP_PATH_TOKEN=1', async () => {
  config.mcpToken = 'a'.repeat(48);
  try {
    assert.equal((await call('/mcp', { authorization: `Bearer ${'a'.repeat(48)}` })).status, 200);
    assert.equal((await call('/mcp', { authorization: 'Bearer wrong' })).status, 401);
    assert.equal(config.mcpPathToken, false, 'path token is off by default');
    assert.equal((await call(`/mcp/${'a'.repeat(48)}`)).status, 404, 'a correct token in the path is ignored while disabled');
    config.mcpPathToken = true;
    assert.equal((await call(`/mcp/${'a'.repeat(48)}`)).status, 200);
    assert.equal((await call(`/mcp/${'b'.repeat(48)}`)).status, 401);
    assert.equal((await call(`/other/${'a'.repeat(48)}`)).status, 404);
  } finally {
    config.mcpPathToken = false;
    config.mcpToken = '';
  }
});

test('MCP_CAPTURE=0 refuses capture_url without enqueueing; the human web entry still works', async () => {
  config.mcpToken = 'e'.repeat(48);
  const capture = async (url) => {
    const r = await fetch(`http://127.0.0.1:${config.mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${'e'.repeat(48)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capture_url', arguments: { url } } }),
    });
    return (await r.json()).result;
  };
  const queued = () => (fs.existsSync(config.queueDir) ? fs.readdirSync(config.queueDir).length : 0);
  try {
    assert.equal(config.mcpCapture, true, 'on by default');
    config.mcpCapture = false;
    const before = queued();
    const off = await capture('https://example.com/mcp-capture-off');
    assert.equal(off.isError, true);
    assert.match(off.content[0].text, /MCP_CAPTURE=0/);
    assert.equal(queued(), before, 'nothing is enqueued');
    const web = await app.request('/api/capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/human-capture' }) });
    assert.equal((await web.json()).ok, true);
    assert.equal(queued(), before + 1);
    config.mcpCapture = true;
    assert.ok(!(await capture('https://example.com/mcp-capture-on')).isError);
    assert.equal(queued(), before + 2);
  } finally {
    config.mcpCapture = true;
    config.mcpToken = '';
  }
});

test('MCP exposes no approval tool: AI callers can propose but never approve', async () => {
  config.mcpToken = 'd'.repeat(48);
  try {
    const r = await fetch(`http://127.0.0.1:${config.mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${'d'.repeat(48)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const names = (await r.json()).result.tools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort());
    assert.ok(!names.some((n) => /review|approve/.test(n)), names.join(','));
    assert.ok(names.includes('propose_conversation_knowledge'));
  } finally {
    config.mcpToken = '';
  }
});

test('conversation candidates are approved only in the web UI, shown as plain text, same-origin only', async () => {
  const p = await C.propose({ kind: 'insight', project: 'test', title: '웹 승인 테스트 후보', content: '<script>alert(1)</script> 본문은 글자 그대로 보여야 한다.', evidence: ['https://ok.example/a', 'javascript:alert(2)'] });
  const page = await (await app.request('/ops/candidates')).text();
  assert.match(page, /웹 승인 테스트 후보/);
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!page.includes('<script>alert(1)'), 'candidate content must not render as HTML');
  assert.ok(!/href="javascript/i.test(page), 'non-http evidence must not become a link');
  assert.match(page, /href="https:\/\/ok\.example\/a"/);

  const form = () => { const f = new FormData(); f.set('decision', 'approve'); return f; };
  const cross = await app.request(`/ops/candidates/${p.id}`, { method: 'POST', body: form(), headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(cross.status, 403);
  assert.equal(C.getCandidate(p.id).status, 'pending');

  const curl = await app.request(`/ops/candidates/${p.id}`, { method: 'POST', body: form() });
  assert.equal(curl.status, 403, 'a non-browser request (no Sec-Fetch-Site) cannot approve');
  assert.equal(C.getCandidate(p.id).status, 'pending');
  const tokenSet = await app.request('/ops/mcp-token/set', { method: 'POST', body: JSON.stringify({ token: 'e'.repeat(48) }), headers: { 'content-type': 'application/json' } });
  assert.equal(tokenSet.status, 403, 'a non-browser request cannot replace the MCP token');

  const bad = new FormData();
  bad.set('decision', 'maybe');
  assert.equal((await app.request(`/ops/candidates/${p.id}`, { method: 'POST', body: bad, headers: { 'sec-fetch-site': 'same-origin' } })).status, 400);
  assert.equal((await app.request('/ops/candidates/..%2F..%2F.env', { method: 'POST', body: form(), headers: { 'sec-fetch-site': 'same-origin' } })).status, 400);

  const ok = await app.request(`/ops/candidates/${p.id}`, { method: 'POST', body: form(), headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200);
  const c = C.getCandidate(p.id);
  assert.equal(c.status, 'approved');
  assert.ok(fs.existsSync(path.join(config.knowledgeDir, c.note_path)));
});

test('web markdown shows embedded HTML as text and drops dangerous link schemes', () => {
  const html = toHtml('tweet <img src=x onerror=alert(1)> end\n\n<script>alert(1)</script>\n\n[a](javascript:alert(2)) [b](https://ok.example/) ![i](data:image/svg+xml,x) [[노트 이름|별칭]]', (n, a) => `<a class="wl" href="/n/${encodeURIComponent(n)}">${a}</a>`);
  assert.ok(!/<img src=x/.test(html), html);
  assert.ok(!/<script>/.test(html), html);
  assert.ok(!/javascript:/i.test(html), html);
  assert.ok(!/data:image/.test(html), html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<a href="https:\/\/ok\.example\/">b<\/a>/);
  assert.match(html, /<a class="wl" href="\/n\/%EB%85%B8%ED%8A%B8%20%EC%9D%B4%EB%A6%84">별칭<\/a>/);
});

test('encoded link schemes are decoded before the scheme check', () => {
  for (const bad of ['javascript:alert(1)', 'javascript&#58;alert(1)', 'javascript&#x3a;alert(1)', 'javascript&colon;alert(1)', 'java\tscript:alert(1)', ' JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x', 'javascript&unknownref;alert(1)'])
    assert.equal(safeHref(bad), false, bad);
  for (const ok of ['https://ok.example/a:b', 'http://x.y', 'mailto:a@b.c', '/n/abc', '#top', '?q=1', 'notes/a.md', '/n/a:b'])
    assert.equal(safeHref(ok), true, ok);
  const html = toHtml('[x](javascript&#58;alert(1)) [y](javascript&colon;alert(1))');
  assert.ok(!/href="javascript/i.test(html), html);
});

test('upload body is cut off by bytes read, not by Content-Length', async () => {
  const big = new Uint8Array(52 * 1024 * 1024);
  const form = new FormData();
  form.append('file', new Blob([big]), 'big.pdf');
  const res = await app.request('/upload', { method: 'POST', body: form, headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(res.status, 413);
  const small = new FormData();
  small.append('file', new Blob(['%PDF small']), 'small.pdf');
  const ok = await app.request('/upload', { method: 'POST', body: small, headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200);
  const files = fs.readdirSync(path.join(process.env.STATE_DIR, 'uploads'));
  assert.ok(files.some((f) => /^[0-9a-f-]{36}-small\.pdf$/.test(f)), files.join(','));
});

test('a rejected Telegram token or chat is visible instead of silently dropping alerts', async () => {
  const N = await import('../src/notify.ts');
  assert.deepEqual(await N.checkTelegram(), { ok: true, detail: '봇·채팅 인증됨' });
  try {
    tgStatus = 401;
    assert.deepEqual(await N.checkTelegram(), { ok: false, detail: '토큰이 거절됨(401)' });
    tgHits.length = 0;
    await N.notify('멈춤 알림');
    assert.equal(tgHits.length, 1);
    assert.deepEqual({ ok: N.lastNotify.ok, detail: N.lastNotify.detail }, { ok: false, detail: '전송 실패(401)' });

    tgStatus = 400;
    assert.deepEqual(await N.checkTelegram(), { ok: false, detail: '채팅 확인 실패(400)' });
  } finally {
    tgStatus = 200;
  }
  await N.notify('다시 됨');
  assert.equal(N.lastNotify.ok, true);
});

test('notify posts to Telegram sendMessage with chat_id, clipped text, and no link preview', async () => {
  tgHits.length = 0;
  await notify('저장됨: 테스트 글');
  assert.equal(tgHits.length, 1);
  assert.equal(tgHits[0].url, `/bot${encodeURIComponent('123456:tg_test_token')}/sendMessage`);
  assert.deepEqual(tgHits[0].body, {
    chat_id: '987654321',
    text: '저장됨: 테스트 글',
    link_preview_options: { is_disabled: true },
  });

  tgHits.length = 0;
  await notify('가'.repeat(5000));
  assert.equal(tgHits.length, 1);
  assert.equal(tgHits[0].body.text.length, 4000);
  assert.ok(tgHits[0].body.text.endsWith('...'));

  tgHits.length = 0;
  const linkEntities = [{ type: 'text_link', offset: 0, length: 2, url: 'https://box.ts.net:4321/n/a' }];
  await notify({ text: '출처 노트', entities: linkEntities });
  assert.equal(tgHits.length, 1);
  assert.deepEqual(tgHits[0].body, {
    chat_id: '987654321',
    text: '출처 노트',
    entities: linkEntities,
    link_preview_options: { is_disabled: true },
  });

  tgHits.length = 0;
  const longText = `링크 ${'가'.repeat(4500)} 끝`;
  const mixedEntities = [
    { type: 'text_link', offset: 0, length: 2, url: 'https://box.ts.net:4321/n/keep' },
    { type: 'text_link', offset: 3995, length: 4, url: 'https://box.ts.net:4321/n/cross' },
    { type: 'text_link', offset: 4100, length: 2, url: 'https://box.ts.net:4321/n/drop' },
  ];
  await notify({ text: longText, entities: mixedEntities });
  assert.equal(tgHits.length, 1);
  assert.equal(tgHits[0].body.text.length, 4000);
  assert.deepEqual(tgHits[0].body.entities, [mixedEntities[0]]);
});

test('/ops renders Muse Bot tailnet MCP panel without Grok registration instructions', async () => {
  await buildIndex({ embeddings: false });
  const res = await app.request('/ops');
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /<h3>뮤즈 봇 등록<\/h3>/);
  assert.match(page, /<b>Tailnet 주소<\/b>/);
  assert.ok(!page.includes('Grok 등록'));
});
