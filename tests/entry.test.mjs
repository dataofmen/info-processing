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

const ntfyHits = [];
const ntfy = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    ntfyHits.push({ url: req.url, auth: req.headers.authorization, body });
    res.end('{}');
  });
});
await new Promise((r) => ntfy.listen(0, '127.0.0.1', r));

Object.assign(process.env, {
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  HOST: '127.0.0.1',
  MCP_PORT: String(await freePort()),
  MCP_TOKEN: '',
  NTFY_URL: `http://127.0.0.1:${ntfy.address().port}`,
  NTFY_TOPIC: 'pipe-test',
  NTFY_TOKEN: 'tk_test',
  OLLAMA_URL: 'http://127.0.0.1:9',
});

const { assertPublicUrl, assertPublicHost, BlockedUrlError } = await import('../src/url-guard.ts');
const Q = await import('../src/queue.ts');
const { config } = await import('../src/config.ts');
const { mcpHttp } = await import('../src/mcp.ts');
const { toHtml } = await import('../src/web/server.ts');
const { notify } = await import('../src/notify.ts');
const mcp = mcpHttp();
test.after(() => {
  mcp.close();
  ntfy.close();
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
    'http://[fd7a:115c:a1e0::1]/',
    'http://printer.local/',
    'http://intranet/',
    'https://user:pw@example.com/',
  ]) assert.throws(() => assertPublicUrl(bad), BlockedUrlError, bad);
  assert.equal(assertPublicUrl('https://example.com/a?b=1').hostname, 'example.com');
  assert.doesNotThrow(() => assertPublicUrl('http://93.184.216.34/'));
  await assert.rejects(assertPublicHost('http://localhost.localdomain.example.invalid.localhost/'), BlockedUrlError);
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

test('MCP over HTTP accepts the token as a Bearer header or as the last path segment', async () => {
  config.mcpToken = 'a'.repeat(48);
  assert.equal((await call('/mcp', { authorization: `Bearer ${'a'.repeat(48)}` })).status, 200);
  assert.equal((await call(`/mcp/${'a'.repeat(48)}`)).status, 200);
  assert.equal((await call('/mcp', { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await call(`/mcp/${'b'.repeat(48)}`)).status, 401);
  assert.equal((await call(`/other/${'a'.repeat(48)}`)).status, 404);
  config.mcpToken = '';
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

test('notify posts to the ntfy topic with the access token', async () => {
  ntfyHits.length = 0;
  await notify('저장됨: 테스트 글');
  assert.equal(ntfyHits.length, 1);
  assert.equal(ntfyHits[0].url, '/pipe-test');
  assert.equal(ntfyHits[0].auth, 'Bearer tk_test');
  assert.equal(ntfyHits[0].body, '저장됨: 테스트 글');
});
