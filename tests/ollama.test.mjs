import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// 가짜 Ollama: 경로별 응답 코드를 바꿔 가며 요청 수를 센다
let status = 404;
const hits = { chat: 0, embed: 0 };
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.url === '/api/chat') hits.chat++;
    if (req.url === '/api/embed') hits.embed++;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 404 ? '{"error":"model not found"}' : '{"error":"boom"}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.OLLAMA_URL = `http://127.0.0.1:${server.address().port}`;
process.env.OLLAMA_CHAT_MODEL = 'qwen3:14b';
process.env.OLLAMA_EMBED_MODEL = 'bge-m3';
const { ask, embed, LimitError } = await import('../src/llm/runners.ts');
test.after(() => server.close());

const ok = (v) => v;

test('missing Ollama model is unavailable: one request, then the next provider', async () => {
  status = 404;
  hits.chat = 0;
  // 다음 프로바이더가 없으니 마지막 오류가 그대로 올라온다. 사용량 제한(LimitError)으로 보지 않는다.
  await assert.rejects(ask(['ollama'], 'p', ok), (e) => {
    assert.ok(!(e instanceof LimitError));
    assert.match(e.message, /qwen3:14b 없음 \(ollama pull qwen3:14b\)/);
    return true;
  });
  assert.equal(hits.chat, 1, 'a missing model must not be retried');
});

test('other Ollama errors keep the one retry', async () => {
  status = 500;
  hits.chat = 0;
  await assert.rejects(ask(['ollama'], 'p', ok), /ollama 500/);
  assert.equal(hits.chat, 2);
});

test('missing embedding model returns null (full-text search only)', async () => {
  status = 404;
  assert.equal(await embed(['x']), null);
  assert.equal(hits.embed, 1);
});
