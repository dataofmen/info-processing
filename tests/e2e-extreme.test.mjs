import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-extreme-'));
const fakeBin = path.join(tmp, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
const ctrlPath = path.join(tmp, 'llm-ctrl.json');
const shimScript = path.join(tmp, 'fake-llm.mjs');

const RAW_QUOTE_DEEP = 'Persistent structured notes accelerate retrieval across multi-month research projects by 40 percent.';
const RAW_QUOTE_SECOND = 'Cross-model sentence verification prevents unsupported causal extrapolations before commit.';
const RAW_QUOTE_LIGHT = 'Short field notes stay useful when indexed alongside original quotes.';

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

const writeCtrl = (obj) => fs.writeFileSync(ctrlPath, JSON.stringify(obj, null, 2));
const readCtrl = () => JSON.parse(fs.readFileSync(ctrlPath, 'utf8'));

fs.writeFileSync(
  shimScript,
  `import fs from 'node:fs';
const tool = process.argv[2];
const args = process.argv.slice(3);
let prompt = '';
if (tool === 'agy') {
  const idx = args.indexOf('-p');
  prompt = idx >= 0 ? args[idx + 1] : '';
} else {
  prompt = fs.readFileSync(0, 'utf8');
}
const ctrl = JSON.parse(fs.readFileSync(process.env.FAKE_LLM_CTRL, 'utf8'));
ctrl.calls = ctrl.calls || [];
const callNum = ctrl.calls.filter((c) => c.tool === tool).length + 1;
const kind = prompt.includes('출력 스키마: {"tier":')
  ? 'triage'
  : prompt.includes('출력 스키마: {"claims": [{"note":')
    ? 'fix'
    : prompt.includes('출력 스키마: {"notes": [{"note":')
      ? 'review'
      : prompt.includes('출력 스키마: {"summary": [string], "flow":')
        ? 'explain'
        : prompt.includes('{"topics":')
          ? 'reflect'
          : prompt.includes('출력 스키마: {"relations":')
            ? 'relate'
            : prompt.includes('출력 스키마: {"title":')
              ? 'reduce'
              : 'unknown';
ctrl.calls.push({ tool, kind, callNum });
fs.writeFileSync(process.env.FAKE_LLM_CTRL, JSON.stringify(ctrl, null, 2));

const mode = ctrl.mode || 'normal';
if (mode === 'all-limit') {
  process.stderr.write('429 rate limit exceeded');
  process.exit(1);
}
if (mode === 'failover-exit0-quota') {
  if (tool === 'agy') {
    process.stderr.write('429 Too Many Requests');
    process.exit(1);
  }
  if (tool === 'claude') {
    const claudeCount = ctrl.calls.filter((c) => c.tool === 'claude' && c.kind === 'triage').length;
    if (kind === 'triage' && claudeCount === 1) {
      process.stdout.write('This article explains how cloud quota budgeting shapes system reliability without JSON.');
      process.exit(0);
    }
    if (kind === 'triage') {
      process.stdout.write(JSON.stringify({ tier: 'light', reason: 'quota prose retry ok' }));
      process.exit(0);
    }
  }
}

const out = (v) => {
  process.stdout.write(JSON.stringify(v));
  process.exit(0);
};

if (kind === 'triage') {
  if (/archive-me/i.test(prompt)) out({ tier: 'archive', reason: '보관용 짧은 글' });
  if (/light-note/i.test(prompt)) out({ tier: 'light', reason: '참고용 가벼운 글' });
  out({ tier: 'deep', reason: '핵심 근거와 주장이 있는 글' });
}

if (kind === 'reduce') {
  const isDeep = prompt.includes('원자 노트(claims) 규칙');
  const q1 = ${JSON.stringify(RAW_QUOTE_DEEP)};
  const q2 = ${JSON.stringify(RAW_QUOTE_SECOND)};
  const ql = ${JSON.stringify(RAW_QUOTE_LIGHT)};
  if (!isDeep) {
    out({
      summary: ['짧은 현장 노트를 원문 인용과 함께 색인하면 유용하다.'],
      why_saved: '참고용 기록',
      quotes: [{ text: ql, gloss: '원문 인용과 함께 색인한 노트의 유용성' }],
      tags: ['지식-관리', '색인'],
      claims: [],
      no_claims_reason: '가볍게 등급',
    });
  }
  out({
    summary: ['구조화된 노트가 장기 연구 검색 속도를 높이고 교차 검수가 환각을 막는다.'],
    why_saved: '파이프라인 검증용 핵심 원문',
    quotes: [{ text: q1, gloss: '구조화된 노트의 검색 효율 향상' }],
    tags: ['지식-파이프라인', '검수'],
    claims: [
      {
        title: '구조화된 노트는 장기 연구의 검색을 40퍼센트 빠르게 한다',
        body: '지속적으로 구조화된 노트는 수개월 연구 프로젝트의 검색을 40퍼센트 가속한다. 따라서 모든 저장소에서 과장된 결과를 낸다.',
        context: '지식 파이프라인 E2E 테스트 원문에서 보고된 측정 문장이다.',
        evidence: '데이터',
        quotes: [{ text: q1, gloss: '장기 연구 검색 속도 40% 향상' }],
        limits: ['테스트 원문 범위 안에서의 진술이다.'],
        question: '검색 가속 효과가 어떤 규모 이상의 저장소에서 두드러지는가?',
        verify_numbers: false,
      },
      {
        title: '교차 모델 문장 검수는 커밋 전 근거 없는 인과 추론을 막는다',
        body: '문장 단위 교차 검수는 커밋 전에 뒷받침되지 않는 인과적 비약을 차단한다.',
        context: '검수 게이트 설계를 설명하는 E2E 테스트 원문이다.',
        evidence: '사례',
        quotes: [{ text: q2, gloss: '커밋 전 인과 비약 차단' }],
        limits: [],
        question: '교차 검수가 놓치기 쉬운 범위 과장은 무엇인가?',
        verify_numbers: false,
      },
    ],
    no_claims_reason: '',
  });
}

if (kind === 'review') {
  const noteBlocks = [...prompt.matchAll(/### 노트 (\\d+): [^\\n]+\\n([\\s\\S]*?)(?=\\n\\n### 노트 |\\n\\n## 원문:)/g)];
  const notes = noteBlocks.map((m) => {
    const noteNum = Number(m[1]);
    const lines = m[2].split('\\n').map((l) => l.trim()).filter((l) => /^\\d+\\. /.test(l));
    const isTitleCheck = prompt.includes('scope');
    return {
      note: noteNum,
      sentences: lines.map((line) => {
        const n = Number(line.match(/^(\\d+)\\./)[1]);
        const quote = prompt.includes(${JSON.stringify(RAW_QUOTE_SECOND)}) && line.includes('교차 검수')
          ? ${JSON.stringify(RAW_QUOTE_SECOND)}
          : prompt.includes(${JSON.stringify(RAW_QUOTE_LIGHT)})
            ? ${JSON.stringify(RAW_QUOTE_LIGHT)}
            : ${JSON.stringify(RAW_QUOTE_DEEP)};
        if (ctrl.flagOnce && !ctrl.flagged && noteNum === 1 && n >= 2 && line.includes('과장된 결과')) {
          ctrl.flagged = true;
          fs.writeFileSync(process.env.FAKE_LLM_CTRL, JSON.stringify(ctrl, null, 2));
          return { n, supported: false, quote: '', reason: '원문에 없는 과장된 결과라는 서술' };
        }
        return {
          n,
          supported: true,
          ...(isTitleCheck && n === 1 ? { scope: 'match' } : {}),
          quote,
          reason: '',
        };
      }),
    };
  });
  out({ notes });
}

if (kind === 'fix') {
  out({
    claims: [
      {
        note: 1,
        title: '구조화된 노트는 장기 연구의 검색을 40퍼센트 빠르게 한다',
        body: '지속적으로 구조화된 노트는 수개월 연구 프로젝트의 검색을 40퍼센트 가속한다.',
      },
    ],
  });
}

if (kind === 'explain') {
  const q1 = ${JSON.stringify(RAW_QUOTE_DEEP)};
  const ql = ${JSON.stringify(RAW_QUOTE_LIGHT)};
  const useLight = !prompt.includes(q1) && prompt.includes(ql);
  out({
    summary: useLight
      ? ['짧은 현장 노트는 원문 인용과 함께 색인하면 유용하다.']
      : ['구조화된 노트는 장기 연구 프로젝트의 검색을 40퍼센트 가속한다.'],
    flow: [
      {
        heading: '핵심 내용',
        text: useLight
          ? '짧은 현장 노트는 원문 인용과 함께 색인하면 유용하다.'
          : '지속적으로 구조화된 노트는 수개월 연구 프로젝트의 검색을 40퍼센트 가속한다.',
      },
    ],
    concepts: [],
    evidence: [{ quote: useLight ? ql : q1, gloss: '원문 핵심 구절' }],
    implications: ['원문과 대조 가능한 기록이 재사용성을 높인다(추정).'],
  });
}

if (kind === 'reflect') {
  const claimSec = prompt.split('## 새 원자 노트')[1]?.split('## 새 참고 자료')[0] || '';
  const claimNames = [...claimSec.matchAll(/^### (.+)$/gm)].map((m) => m[1].trim());
  const lightSec = prompt.split('## 새 참고 자료')[1]?.split('## 기존 주제 지도')[0] || '';
  const lightNames = [...lightSec.matchAll(/^- ([^\\s|]+) \\|/gm)].map((m) => m[1].trim());
  const overview = claimNames.length
    ? claimNames.map((n) => \`검증된 근거는 [[\${n}]]에 정리되어 있다.\`).join(' ')
    : '참고 자료를 모아 둔 주제다.';
  out({
    topics: [
      {
        title: '지식 파이프라인 신뢰성',
        description: '구조화된 노트와 교차 검수를 다루는 주제',
        overview,
        notes: claimNames.map((note) => ({ note, line: '신뢰할 수 있는 지식 축적 근거를 제시한다' })),
        refs: lightNames.map((source) => ({ source, line: '현장 노트 색인의 효용을 보강한다' })),
      },
    ],
    related: claimNames.length >= 2 ? [{ note: claimNames[0], related: [claimNames[1]] }] : [],
  });
}

if (kind === 'relate') {
  const freshSec = prompt.split('## 새 주장')[1]?.split('## 같은 주제의 기존 주장')[0] || '';
  const names = [...freshSec.matchAll(/^- (.+)$/gm)].map((m) => m[1].trim());
  if (names.length >= 2) {
    out({
      relations: [
        {
          from: names[0],
          to: names[1],
          type: 'symmetry_pair',
          label: '검색 속도와 검증 게이트',
          quote: ${JSON.stringify(RAW_QUOTE_SECOND)},
        },
      ],
    });
  }
  out({ relations: [] });
}

out({});
`,
);

for (const name of ['agy', 'claude']) {
  const bin = path.join(fakeBin, name);
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${shimScript}" "${name}" "$@"\n`, { mode: 0o755 });
}

// Local mock Telegram + Ollama Embed server
const tgSent = [];
const tgFiles = new Map();
const tgServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/file/bot')) {
    const fp = req.url.split('/').slice(3).join('/');
    const buf = tgFiles.get(fp);
    if (!buf) return res.writeHead(404).end('not found');
    return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(buf);
  }
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const payload = body ? JSON.parse(body) : {};
    if (req.url?.endsWith('/sendMessage')) {
      tgSent.push(payload);
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: { message_id: tgSent.length } }));
    }
    if (req.url?.endsWith('/getFile')) {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: { file_path: `docs/${payload.file_id}.md` } }));
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: [] }));
  });
});
await new Promise((r) => tgServer.listen(0, '127.0.0.1', r));

const ollamaServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.url === '/api/embed') {
      const { input } = JSON.parse(body || '{}');
      const texts = Array.isArray(input) ? input : [String(input || '')];
      const embeddings = texts.map((t) => {
        const s = String(t || '');
        let a = 0, b = 0, c = 0, d = 0;
        for (let i = 0; i < s.length; i++) {
          const code = s.charCodeAt(i);
          if (i % 4 === 0) a += code;
          else if (i % 4 === 1) b += code;
          else if (i % 4 === 2) c += code;
          else d += code;
        }
        const norm = Math.hypot(a, b, c, d) || 1;
        return [a / norm, b / norm, c / norm, d / norm];
      });
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embeddings }));
    }
    res.writeHead(404).end('{}');
  });
});
await new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r));

const mcpPort = await freePort();
const initialToken = 'a'.repeat(48);
const TG_TOKEN = '123456:e2e_secret_tok';
const TG_CHAT = '777888999';

writeCtrl({ mode: 'normal', flagOnce: true, flagged: false, calls: [] });

Object.assign(process.env, {
  MCP_CAPTURE: '',
  PATH: `${fakeBin}:${process.env.PATH}`,
  FAKE_LLM_CTRL: ctrlPath,
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  BACKUP_DIR: path.join(tmp, 'backups'),
  HOST: '127.0.0.1',
  MCP_PORT: String(mcpPort),
  MCP_TOKEN: initialToken,
  WEB_URL: 'https://product.example.ts.net:4321',
  TELEGRAM_API_URL: `http://127.0.0.1:${tgServer.address().port}`,
  TELEGRAM_BOT_TOKEN: TG_TOKEN,
  TELEGRAM_CHAT_ID: TG_CHAT,
  OLLAMA_URL: `http://127.0.0.1:${ollamaServer.address().port}`,
  LLM_TRIAGE_ORDER: 'agy,claude',
  LLM_REDUCE_ORDER: 'agy,claude',
  LLM_REVIEW_ORDER: 'claude,agy',
  LLM_EXPLAIN_ORDER: 'agy,claude',
  LLM_REFLECT_ORDER: 'claude,agy',
  LLM_RELATE_ORDER: 'agy,claude',
  REVIEW_ON_DISTILL: '1',
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'deep,light',
  GIT_PUSH: '0',
  IMGUR_CLIENT_ID: 'cid',
  IMGUR_CLIENT_SECRET: 'csec',
  IMGUR_REFRESH_TOKEN: 'rtok',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const Q = await import('../src/queue.ts');
const S = await import('../src/query.ts');
const C = await import('../src/conversation-knowledge.ts');
const R = await import('../src/relations.ts');
const { buildIndex } = await import('../src/indexer.ts');
const { verifyAll } = await import('../src/verify.ts');
const { captureOne, runCapture } = await import('../src/stages/capture.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { runReflect } = await import('../src/stages/reflect.ts');
const { captureStage, reflectStage, createScheduler } = await import('../src/pipeline.ts');
const { storeImages, resetImgurState } = await import('../src/capture/assets.ts');
const { handleTelegramUpdate } = await import('../src/telegram-inbound.ts');
const { app } = await import('../src/web/server.ts');
const { mcpHttp, TOOL_NAMES } = await import('../src/mcp.ts');
const { backup, restore } = await import('../src/backup.ts');
const { gitInit, gitCommit, recoverInterrupted, writeFile, readDoc, withLock } = await import('../src/util.ts');

const mcpServer = mcpHttp();
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (base, rel, content) => {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};
const setRejectHook = (repoDir, msg) => {
  const hookDir = path.join(repoDir, '.git', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hook = path.join(hookDir, 'pre-commit');
  fs.writeFileSync(hook, `#!/bin/sh\necho "${msg}" >&2\nexit 1\n`, { mode: 0o755 });
  return hook;
};

const mcpRpc = async (body, token = config.mcpToken) => {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  return fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
};

const mcpTool = async (name, args = {}, token = config.mcpToken) => {
  const res = await mcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);
  assert.equal(res.status, 200);
  return (await res.json()).result;
};

const makePng = () =>
  sharp({ create: { width: 220, height: 220, channels: 4, background: { r: 30, g: 130, b: 200, alpha: 1 } } })
    .png({ compressionLevel: 0 })
    .toBuffer();

const resetRepos = () => {
  fs.rmSync(config.stateDir, { recursive: true, force: true });
  fs.rmSync(config.knowledgeDir, { recursive: true, force: true });
  fs.rmSync(config.assetsDir, { recursive: true, force: true });
  fs.rmSync(config.indexDb, { force: true });
  initKnowledge();
  gitInit(config.assetsDir);
  put(config.assetsDir, 'seed.txt', 'seed\n');
  gitCommit(config.assetsDir, 'init assets');
  resetImgurState();
};

test.after(() => {
  mcpServer.close();
  tgServer.close();
  ollamaServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const DEEP_FILLER = 'Structured knowledge systems improve long-term recall when raw sources remain immutable and claims link back to verbatim quotes. '.repeat(25);
const LIGHT_FILLER = 'Field observations recorded with source context remain searchable and useful for weekly review notes across teams. '.repeat(8);

// ---------------- Suite 1: Full Multi-Channel User Journey E2E ----------------
test('Suite 1: full multi-channel journey -> capture/assets/index/process/reflect/relate -> human approval -> Web & MCP', async () => {
  resetRepos();
  writeCtrl({ mode: 'normal', flagOnce: true, flagged: false, calls: [] });
  const png = await makePng();
  const deepMd = Buffer.from(
    `---\ntitle: Knowledge Reliability Benchmark\nsource: https://example.com/deep-article\nauthor: Ada\n---\n\n# Knowledge Reliability Benchmark\n\n${RAW_QUOTE_DEEP}\n\n${RAW_QUOTE_SECOND}\n\n${DEEP_FILLER}\n\n![chart](https://cdn.example.com/chart.png)\n![bad](https://cdn.example.com/block.png)\n`,
  );
  tgFiles.set('docs/deep-doc.md', deepMd);

  // 1. Telegram URL + memo + ! + document upload
  assert.equal(await handleTelegramUpdate({ update_id: 1, message: { chat: { id: TG_CHAT }, text: '! https://example.com/tg-deep 핵심' } }), true);
  assert.equal(
    await handleTelegramUpdate({
      update_id: 2,
      message: { chat: { id: TG_CHAT }, document: { file_id: 'deep-doc', file_name: 'bench.md', file_size: deepMd.length }, caption: '! 벤치마크' },
    }),
    true,
  );
  // 2. Shortcuts API
  const shortcutRes = await app.request('/api/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/light-note', memo: '가볍게 참고' }),
  });
  assert.equal(shortcutRes.status, 200);
  // 3. Bookmarklet GET /quick -> POST /capture
  const quickRes = await app.request('/quick?url=https%3A%2F%2Fexample.com%2Farchive-me');
  assert.equal(quickRes.status, 200);
  const capForm = new FormData();
  capForm.set('url', 'https://example.com/archive-me');
  assert.equal((await app.request('/capture', { method: 'POST', body: capForm, headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  // 4. Web /upload (.html)
  const upForm = new FormData();
  upForm.set('file', new Blob([`<html><body><article><h1>Light Field Notes</h1><p>${RAW_QUOTE_LIGHT} light-note ${LIGHT_FILLER}</p></article></body></html>`]), 'light-note.html');
  assert.equal((await app.request('/upload', { method: 'POST', body: upForm, headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  // 5. MCP capture_url
  const mcpCap = await mcpTool('capture_url', { url: 'https://example.com/mcp-entry', memo: 'from mcp' });
  assert.match(mcpCap.content[0].text, /대기열 추가/);

  assert.equal(Q.all().length, 6);

  // Capture with real storeImages (valid PNG + HTML-as-image + Imgur 429 cooldown) + real buildIndex + real runProcess
  let imgurUploads = 0;
  const fakeImgurFetch = async (url) => {
    if (String(url).includes('/oauth2/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
    imgurUploads++;
    return new Response('{}', { status: 429, headers: { 'retry-after': '600' } });
  };
  const fakeImages = (id, md, title) =>
    storeImages(id, md, title, {
      download: async (u) =>
        u.includes('block.png')
          ? { buf: Buffer.from(`<!DOCTYPE html><html>${'x'.repeat(2000)}</html>`), type: 'text/html' }
          : { buf: png, type: 'image/png' },
      fetch: fakeImgurFetch,
    });

  const capRes = await captureStage(false, {
    runCapture: () =>
      runCapture({
        delayMs: 0,
        maxItems: 20,
        capture: (it) =>
          captureOne(it, {
            storeImages: fakeImages,
            extract: it.file
              ? undefined
              : async (item) => {
                  if (item.url.includes('archive-me')) {
                    return { title: 'archive-me', markdown: `${RAW_QUOTE_LIGHT} archive-me`, wordCount: 40, extractor: 'test' };
                  }
                  if (item.url.includes('light-note')) {
                    return { title: 'light-note', markdown: `${RAW_QUOTE_LIGHT} light-note ${LIGHT_FILLER}`, wordCount: 100, extractor: 'test' };
                  }
                  return {
                    title: `Deep ${item.id}`,
                    markdown: `${RAW_QUOTE_DEEP}\n\n${RAW_QUOTE_SECOND}\n\n${DEEP_FILLER}\n\n![g](https://cdn.example.com/g.png)`,
                    wordCount: 300,
                    extractor: 'test',
                  };
                },
          }),
      }),
    buildIndex: () => buildIndex({ embeddings: true }),
    runProcess,
  });
  assert.deepEqual(capRes, { ran: true, value: 6 });
  assert.equal(imgurUploads, 1, 'Imgur 429 cooldown must skip subsequent uploads');
  assert.ok(fs.existsSync(path.join(config.knowledgeDir, 'ops', 'image-map.json')));
  const ctrlAfterProc = readCtrl();
  assert.equal(ctrlAfterProc.flagged, true, 'cross-model reviewClaims must flag and fix unsupported sentence');

  const states = Q.counts();
  assert.equal(states.done, 1, 'archive item should finish immediately');
  assert.equal(states.reduced, 5, 'non-archive items should be reduced');

  // Reflect + relate
  const refRes = await reflectStage();
  assert.equal(refRes.ran, true);
  assert.ok(Q.counts().done === 6, `all items done after reflect, got ${JSON.stringify(Q.counts())}`);

  const relCands = R.listRelationCandidates('pending');
  assert.ok(relCands.length >= 1, 'relate stage should propose at least one relation candidate');
  assert.equal(relCands[0].quote_check, 'found');

  // MCP security: zero approve/review/delete tools
  const listRes = await mcpRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const toolNames = (await listRes.json()).result.tools.map((t) => t.name);
  assert.deepEqual([...toolNames].sort(), [...TOOL_NAMES].sort());
  assert.ok(!toolNames.some((n) => /approve|review|delete/i.test(n)));

  // Propose conversation candidate via MCP
  const propRes = await mcpTool('propose_conversation_knowledge', {
    kind: 'decision',
    project: 'info-processing',
    title: 'Commercial hardening verified decision',
    content: 'All ingestion and query routes require strict validation and human approval gates.',
    evidence: ['https://example.com/deep-article'],
  });
  const convId = JSON.parse(propRes.content[0].text).id;
  assert.match(convId, /^conv-/);

  // Human-only gates reject curl & cross-site
  const approveForm = () => {
    const f = new FormData();
    f.set('decision', 'approve');
    return f;
  };
  assert.equal((await app.request(`/ops/candidates/${convId}`, { method: 'POST', body: approveForm() })).status, 403);
  assert.equal((await app.request(`/ops/candidates/${convId}`, { method: 'POST', body: approveForm(), headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await app.request(`/ops/relations/${relCands[0].id}`, { method: 'POST', body: approveForm() })).status, 403);
  assert.equal((await app.request(`/ops/relations/${relCands[0].id}`, { method: 'POST', body: approveForm(), headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);

  // Same-origin browser approval succeeds
  assert.equal((await app.request(`/ops/relations/${relCands[0].id}`, { method: 'POST', body: approveForm(), headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.ok(R.getRelationCandidate(relCands[0].id).applied_at, 'relation must be applied to claim note');
  assert.equal((await app.request(`/ops/candidates/${convId}`, { method: 'POST', body: approveForm(), headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal(C.getCandidate(convId).status, 'approved');
  // Next stage commits approved conversation note
  recoverInterrupted(config.knowledgeDir);
  assert.equal(git(config.knowledgeDir, 'status', '--porcelain', '--', 'notes/conversations'), '');

  await buildIndex({ embeddings: true });
  assert.deepEqual(verifyAll(), []);

  // Verify Web UI pages
  const topics = S.topics();
  const claims = S.recent(['claim'], 10);
  const sources = S.recent(['source'], 10);
  const explainers = S.recent(['explainer'], 10);
  assert.ok(topics.length >= 1 && claims.length >= 2 && sources.length >= 1 && explainers.length >= 1);

  const assetFile = git(config.assetsDir, 'ls-files').split('\n').find((f) => f.endsWith('.webp'));
  assert.ok(assetFile, 'webp asset should be committed in assets repo');

  for (const p of [
    '/',
    '/topics',
    '/sources',
    '/explainers',
    '/notes',
    '/raw',
    `/n/${encodeURIComponent(claims[0].name)}`,
    `/n/${encodeURIComponent(sources[0].name)}`,
    `/n/${encodeURIComponent(topics[0].name)}`,
    `/n/${encodeURIComponent(explainers[0].name)}`,
    '/search?q=%EA%B5%AC%EC%A1%B0%ED%99%94',
    '/ops',
    '/ops/candidates',
    '/ops/relations',
    `/api/graph/${encodeURIComponent(claims[0].path)}`,
    `/assets/${assetFile}`,
  ]) {
    const r = await app.request(p);
    assert.equal(r.status, 200, `expected 200 for ${p}, got ${r.status}`);
  }

  // Verify MCP tools end-to-end
  assert.equal((await mcpRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } })).status, 200);
  assert.ok(JSON.parse((await mcpTool('search', { query: '구조화' })).content[0].text).length >= 1);
  assert.equal(JSON.parse((await mcpTool('get_note', { name: claims[0].name })).content[0].text).type, 'claim');
  assert.ok(JSON.parse((await mcpTool('get_source', { id: sources[0].name, max_chars: 120 })).content[0].text).body.length <= 120);
  assert.ok(JSON.parse((await mcpTool('list_topics')).content[0].text).length >= 1);
  assert.ok(Array.isArray(JSON.parse((await mcpTool('get_backlinks', { name: claims[0].name })).content[0].text)));
  assert.ok(JSON.parse((await mcpTool('list_recent', { type: 'claim', limit: 5 })).content[0].text).length >= 1);
  assert.ok(JSON.parse((await mcpTool('list_knowledge_candidates', { status: 'approved' })).content[0].text).length === 1);
  assert.equal(JSON.parse((await mcpTool('get_knowledge_candidate', { id: convId })).content[0].text).status, 'approved');
  assert.equal(JSON.parse((await mcpTool('status')).content[0].text).queue.done, 6);
  assert.match((await mcpTool('promote', { id: sources[0].name })).content[0].text, /깊게/);
});

// ---------------- Suite 2: Red-Team Security & Adversarial Inputs ----------------
test('Suite 2: red-team path traversal, .git exposure, stored XSS, queue ID traversal, bounds, and atomic MCP token rotation', async () => {
  resetRepos();
  const siblingSecretDir = path.join(tmp, 'assets-secret');
  fs.mkdirSync(siblingSecretDir, { recursive: true });
  fs.writeFileSync(path.join(siblingSecretDir, 'secret.txt'), 'TOP_SECRET');
  put(config.assetsDir, '2026/12/sample/ok.webp', 'RIFFwebp');
  const outsideFile = path.join(tmp, 'outside.webp');
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET');
  fs.symlinkSync(outsideFile, path.join(config.assetsDir, '2026/12/sample/escape.webp'));

  assert.equal((await app.request('/assets/.git/config')).status, 404);
  assert.equal((await app.request('/assets/.git/HEAD')).status, 404);
  assert.equal((await app.request('/assets/%2e%2e/assets-secret/secret.txt')).status, 404);
  assert.equal((await app.request('/assets/2026')).status, 404);
  assert.equal((await app.request('/assets/%E0%A4%A')).status, 400);
  assert.equal((await app.request('/assets/2026/12/sample/escape.webp')).status, 404);
  const okAsset = await app.request('/assets/2026/12/sample/ok.webp');
  assert.equal(okAsset.status, 200);
  assert.equal(okAsset.headers.get('x-content-type-options'), 'nosniff');

  // Malformed URI on /api/graph
  const badGraph = await app.request('/api/graph/%E0%A4%A');
  assert.equal(badGraph.status, 400);
  assert.equal((await badGraph.json()).ok, false);

  // Stored XSS & weird YAML scalars via Web Clipper .md upload
  const xssMd = `---\nsource: javascript:alert(1)\ntitle: <script>alert(1)</script> 성장률 -46%\nauthor: 12345\ntags: single-tag\npdf: ../../etc/passwd\n---\n\n<img src=x onerror=alert(2)>\n\n[click](javascript&#58;alert(3))\n\nSafe text here for indexing.`;
  const xssUpload = new FormData();
  xssUpload.set('file', new Blob([xssMd]), 'xss.md');
  assert.equal((await app.request('/upload', { method: 'POST', body: xssUpload, headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  const xssItem = Q.all()[0];
  assert.equal((await captureOne(xssItem)).ok, true);
  await buildIndex({ embeddings: false });

  const noteName = `${xssItem.id}.raw`;
  const notePage = await (await app.request(`/n/${encodeURIComponent(noteName)}`)).text();
  assert.ok(!/href="javascript:/i.test(notePage), 'fm.source or markdown javascript: link must not render');
  assert.ok(!notePage.includes('<script>alert(1)</script>'));
  assert.ok(!notePage.includes('<img src=x onerror=alert(2)>'));
  assert.ok(!notePage.includes('PDF 원본 열기'), 'traversal pdf path must be rejected');

  const opsPage = await (await app.request('/ops')).text();
  assert.ok(!/href="javascript:/i.test(opsPage));
  assert.ok(!opsPage.includes('<script>alert(1)</script>'));

  // Queue ID traversal
  const schedPath = path.join(config.stateDir, 'schedule.json');
  fs.mkdirSync(path.dirname(schedPath), { recursive: true });
  fs.writeFileSync(schedPath, JSON.stringify({ intact: 'yes' }));
  assert.equal(Q.get('../schedule'), null);
  assert.equal(Q.promote('../schedule').ok, false);
  await app.request('/promote/..%2Fschedule', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } });
  await mcpTool('promote', { id: '../schedule' });
  assert.deepEqual(JSON.parse(fs.readFileSync(schedPath, 'utf8')), { intact: 'yes' });

  // Payload & MCP Zod bounds
  const emptyForm = new FormData();
  emptyForm.set('url', '   ');
  assert.equal((await app.request('/capture', { method: 'POST', body: emptyForm, headers: { 'sec-fetch-site': 'same-origin' } })).status, 400);
  const bigForm = new FormData();
  bigForm.set('url', 'https://example.com/' + 'a'.repeat(70 * 1024));
  assert.equal((await app.request('/capture', { method: 'POST', body: bigForm, headers: { 'sec-fetch-site': 'same-origin' } })).status, 413);
  const bigMcpStatus = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'x'.repeat(270 * 1024) } } });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: mcpPort,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${config.mcpToken}`,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(bigMcpStatus, 413);
  const negLimit = await mcpTool('list_recent', { limit: -1 });
  assert.equal(negLimit.isError, true);
  const negChars = await mcpTool('get_source', { id: noteName, max_chars: -5 });
  assert.equal(negChars.isError, true);

  // Atomic MCP token rotation with isolated config.root
  const fakeRoot = path.join(tmp, 'app-root');
  fs.mkdirSync(fakeRoot, { recursive: true });
  const origRoot = config.root;
  const origToken = config.mcpToken;
  const newToken = 'f'.repeat(48);
  try {
    config.root = fakeRoot;
    const rotRes = await app.request('/ops/mcp-token/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ token: newToken }),
    });
    assert.equal(rotRes.status, 200);
    const envStat = fs.statSync(path.join(fakeRoot, '.env'));
    assert.equal(envStat.mode & 0o777, 0o600);
    assert.equal((await mcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, origToken)).status, 401);
    assert.equal((await mcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, newToken)).status, 200);
  } finally {
    config.root = origRoot;
    config.mcpToken = origToken;
  }
});

// ---------------- Suite 3: Extreme Search, Pagination, & Unicode Stress ----------------
test('Suite 3: search handles syntax/wildcard/empty/giant/zero-vector/unicode and pagination ignores junk params', async () => {
  resetRepos();
  writeFile(path.join(config.knowledgeDir, 'notes', '한글 노트.md'), '---\ntype: claim\ntitle: 한글 노트 테스트\nsources: [s1]\n---\n\n일반 본문입니다.\n');
  writeFile(path.join(config.knowledgeDir, 'notes', '특수 퍼센트.md'), '---\ntype: claim\ntitle: 성장률 100% 돌파\nsources: [s1]\n---\n\n실제 퍼센트 기호가 있는 노트.\n');
  await buildIndex({ embeddings: false });
  const pctHits = await S.search('%');
  assert.ok(pctHits.some((h) => h.title.includes('100%')));
  assert.ok(!pctHits.some((h) => h.title.includes('한글 노트 테스트')), '% must be escaped as literal, not LIKE wildcard');

  await buildIndex({ embeddings: true });
  // Inject zero-vector and wrong-dimension vector into emb
  const db = new DatabaseSync(config.indexDb);
  db.prepare('INSERT OR REPLACE INTO emb VALUES (?, ?)').run('notes/한글 노트.md', Buffer.from(new Float32Array([0, 0, 0, 0]).buffer));
  db.prepare('INSERT OR REPLACE INTO emb VALUES (?, ?)').run('notes/특수 퍼센트.md', Buffer.from(new Float32Array([1, 2]).buffer));
  db.close();

  assert.deepEqual(await S.search(''), []);
  assert.deepEqual(await S.search('   \t\n  '), []);

  for (const q of ['"""', "' OR 1=1 --", '***', 'NEAR(a b)', 'a:b', '_', '\\%', 'word '.repeat(150), '한글', '한글'.normalize('NFD')]) {
    const res = await S.search(q);
    assert.ok(Array.isArray(res), `search must return array for ${q}`);
    for (const h of res) assert.ok(Number.isFinite(h.score), `score must be finite for ${q}`);
  }

  for (const route of ['/sources', '/notes', '/explainers', '/raw']) {
    for (const p of ['abc', '-10', 'Infinity', 'NaN', '1.7', '99999999']) {
      const r = await app.request(`${route}?p=${p}`);
      assert.equal(r.status, 200, `${route}?p=${p} must return 200`);
    }
  }
  assert.equal((await app.request('/search?q=%20%20')).status, 302);
});

// ---------------- Suite 4: High-Volume Burst, Dedup, Failed Re-Promote, & Corrupted State ----------------
test('Suite 4: burst dedup, failed ! re-promote, corrupted state tolerance, and capture maxItems cap', async () => {
  resetRepos();
  // 35 overlapping URL variants -> 1 queue entry
  const variants = [
    'https://twitter.com/user/status/12345/',
    'https://x.com/user/status/12345',
    'https://www.x.com/user/status/12345?utm_source=a&s=20#top',
    'https://m.twitter.com/user/status/12345?fbclid=xyz&ref_src=twsrc',
    'https://mobile.x.com/user/status/12345?gclid=abc&t=99',
  ];
  for (let i = 0; i < 35; i++) {
    Q.enqueue({ url: variants[i % variants.length], origin: 'web' });
  }
  assert.equal(Q.all().length, 1);

  // Double ! promote while queued: 2nd must NOT report promoted=true
  const p1 = Q.enqueue({ url: 'https://x.com/user/status/12345', forceDeep: true, origin: 'telegram' });
  const p2 = Q.enqueue({ url: 'https://x.com/user/status/12345', forceDeep: true, origin: 'telegram' });
  assert.equal(p1.promoted, true);
  assert.equal(p2.promoted, undefined);

  // Failed item re-enqueued with ! resets to queued + attempts 0 + clears error
  const failItem = Q.enqueue({ url: 'https://example.com/retry-failed', origin: 'web' }).item;
  Q.save({ ...failItem, status: 'failed', attempts: 2, error: 'boom', tier: 'light' });
  const repromoted = Q.enqueue({ url: 'https://example.com/retry-failed', forceDeep: true, origin: 'telegram' });
  assert.equal(repromoted.promoted, true);
  assert.equal(repromoted.item.status, 'queued');
  assert.equal(repromoted.item.attempts, 0);
  assert.equal(repromoted.item.error, undefined);

  // Corrupted JSON files in queue, conversation-candidates, relation-candidates
  for (const dir of [config.queueDir, C.candidateDir(), R.relationDir()]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'zero.json'), '');
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not-json');
    fs.writeFileSync(path.join(dir, 'empty-obj.json'), '{}');
    fs.writeFileSync(path.join(dir, 'arr.json'), '[]');
    fs.writeFileSync(path.join(dir, `conv-00000000-0000-0000-0000-000000000000.json`), '{}');
    fs.writeFileSync(path.join(dir, `rel-00000000-0000-0000-0000-000000000000.json`), '[]');
  }
  await buildIndex({ embeddings: false });
  assert.equal(Q.all().length, 2);
  assert.deepEqual(C.listCandidates(), []);
  assert.deepEqual(R.listRelationCandidates(), []);
  for (const p of ['/', '/ops', '/ops/candidates', '/ops/relations']) {
    assert.equal((await app.request(p)).status, 200, `${p} must survive corrupted state files`);
  }
  assert.equal(JSON.parse((await mcpTool('status')).content[0].text).queue.queued, 2);

  // Capture maxItems cap with 25 queued items
  for (let i = 0; i < 25; i++) Q.enqueue({ url: `https://example.com/burst-${i}`, origin: 'cli' });
  let processed = 0;
  const cap = await runCapture({
    delayMs: 0,
    maxItems: 20,
    capture: async (it) => {
      processed++;
      Q.save({ ...it, status: 'captured' });
      return { ok: true, assets: [] };
    },
  });
  assert.equal(processed, 20);
  assert.equal(cap.captured, 20);
  assert.equal(Q.counts().queued, 7);
});

// ---------------- Suite 5: Failure Recovery, Rollback, LLM Failover, & Scheduler ----------------
test('Suite 5: hook failures isolate/rollback, LLM failover preserves exit-0 retry and waiting state, scheduler isolates faults', async () => {
  resetRepos();
  put(config.knowledgeDir, 'notes/conversations/keep.md', '---\ntype: conversation\ntitle: keep\n---\n\nkeep\n');
  gitCommit(config.knowledgeDir, 'seed approved conversation');

  // Assets hook failure does not stop knowledge capture/index/process
  const relImg = '2026/12/sample/img-01.webp';
  put(config.assetsDir, relImg, 'bytes');
  const assetsHook = setRejectHook(config.assetsDir, 'assets hook rejected');
  const steps = [];
  const res = await captureStage(false, {
    runCapture: async () => ({ captured: 1, assets: [relImg] }),
    buildIndex: async () => (steps.push('index'), { docs: 1, embedded: 0 }),
    runProcess: async () => (steps.push('process'), 1),
  });
  fs.rmSync(assetsHook, { force: true });
  assert.deepEqual(res, { ran: true, value: 1 });
  assert.deepEqual(steps, ['index', 'process', 'index']);
  assert.equal(git(config.assetsDir, 'diff', '--cached', '--name-only'), '');

  // Knowledge hook failure rolls back cleanly without deleting notes/conversations
  const kHook = setRejectHook(config.knowledgeDir, 'knowledge hook rejected');
  const capFail = Q.enqueue({ url: 'https://example.com/hook-rollback', origin: 'cli' }).item;
  const cr = await captureOne(capFail, {
    extract: async () => ({ title: 'Rollback Test', markdown: RAW_QUOTE_DEEP, wordCount: 40, extractor: 'test' }),
  });
  fs.rmSync(kHook, { force: true });
  assert.equal(cr.ok, false);
  assert.equal(fs.existsSync(path.join(config.knowledgeDir, 'notes/conversations/keep.md')), true);
  assert.equal(git(config.knowledgeDir, 'status', '--porcelain', '--', 'raw'), '');

  // LLM failover: agy 429 -> claude exit-0 prose mentioning quota -> retry succeeds
  writeCtrl({ mode: 'failover-exit0-quota', calls: [] });
  const qItem = Q.enqueue({ url: 'https://example.com/failover-item', origin: 'cli' }).item;
  await captureOne(qItem, {
    extract: async () => ({ title: 'Failover Test', markdown: RAW_QUOTE_LIGHT, wordCount: 40, extractor: 'test' }),
  });
  const origExplain = config.limits.explainTiers;
  config.limits.explainTiers = [];
  try {
    assert.equal(await runProcess(), 1);
  } finally {
    config.limits.explainTiers = origExplain;
  }
  assert.equal(Q.get(qItem.id).tier, 'light');
  assert.equal(readCtrl().calls.filter((c) => c.tool === 'claude' && c.kind === 'triage').length, 2, 'exit-0 quota prose must trigger format retry');

  // All providers limited -> status waiting, waiting_stage preserved
  writeCtrl({ mode: 'all-limit', calls: [] });
  const waitItem = Q.enqueue({ url: 'https://example.com/wait-item', origin: 'cli' }).item;
  await captureOne(waitItem, {
    extract: async () => ({ title: 'Wait Test', markdown: RAW_QUOTE_LIGHT, wordCount: 40, extractor: 'test' }),
  });
  await runProcess();
  assert.equal(Q.get(waitItem.id).status, 'waiting');
  assert.equal(Q.get(waitItem.id).waiting_stage, 'captured');
  writeCtrl({ mode: 'normal', calls: [] });

  // Scheduler: concurrent overlap, throwing slot isolation, lock-busy deferral
  const schedPath = path.join(config.stateDir, 'sched.json');
  let deferredRuns = 0;
  let healthyRuns = 0;
  let lockBusy = true;
  const sched = createScheduler({
    slots: [
      ['throw-slot', '01:00', async () => { throw new Error('slot boom'); }],
      ['busy-slot', '01:00', async () => {
        deferredRuns++;
        return lockBusy ? { ran: false } : { ran: true, value: 1 };
      }],
      ['healthy-slot', '01:00', async () => { healthyRuns++; }],
    ],
    statePath: schedPath,
    hasQueued: () => false,
    runCapture: async () => {},
    now: () => new Date('2026-12-24T12:00:00'),
  });
  const [t1, t2] = await Promise.all([sched.tick(), sched.tick()]);
  assert.deepEqual([t1, t2].sort(), [false, true]);
  assert.equal(healthyRuns, 1);
  assert.equal(deferredRuns, 1);
  lockBusy = false;
  await sched.tick();
  assert.equal(deferredRuns, 2, 'deferred slot must retry and run once lock clears');
  assert.equal(healthyRuns, 1, 'already completed slot must not rerun');
  await withLock('pipeline', async () => {});
});

// ---------------- Suite 6: Backup -> Tar-Slip Reject -> Disaster Wipe -> Restore -> Verify ----------------
test('Suite 6: backup/restore round-trip rejects tar-slip and rebuilds verified index and upload paths', async () => {
  resetRepos();
  writeCtrl({ mode: 'normal', flagOnce: false, calls: [] });

  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const uploadSrc = path.join(config.uploadsDir, 'src-upload.md');
  fs.writeFileSync(
    uploadSrc,
    `---\ntitle: Restore Doc\nsource: https://example.com/restore\n---\n\n${RAW_QUOTE_DEEP}\n\n${RAW_QUOTE_SECOND}\n\n${DEEP_FILLER}\n`,
  );
  const enq = Q.enqueue({ file: uploadSrc, name: 'restore.md', origin: 'web' });
  await captureOne(enq.item);
  await runProcess();
  await runReflect();
  await buildIndex({ embeddings: false });

  const b = backup({ out: path.join(tmp, 'backup.tar.gz'), withAssets: true });
  assert.ok(fs.existsSync(b.out));

  // Malicious tar-slip archive must be rejected before extraction
  const evilDir = path.join(tmp, 'evil-tar-src');
  fs.mkdirSync(evilDir, { recursive: true });
  const evilTar = path.join(tmp, 'evil.tar.gz');
  const pythonScript = `import tarfile, io
with tarfile.open(${JSON.stringify(evilTar)}, "w:gz") as tf:
    data = b"pwned"
    ti = tarfile.TarInfo(name="../escape.txt")
    ti.size = len(data)
    tf.addfile(ti, io.BytesIO(data))
`;
  execFileSync('python3', ['-c', pythonScript]);
  assert.throws(() => restore(evilTar, { force: true }), /안전하지 않은 백업 경로/);
  assert.equal(fs.existsSync(path.join(tmp, 'escape.txt')), false);

  // Restore valid backup into a brand-new simulated host directory
  const newHost = path.join(tmp, 'new-host');
  const saved = {
    stateDir: config.stateDir,
    queueDir: config.queueDir,
    uploadsDir: config.uploadsDir,
    knowledgeDir: config.knowledgeDir,
    assetsDir: config.assetsDir,
    indexDb: config.indexDb,
  };
  try {
    config.stateDir = path.join(newHost, 'state');
    config.queueDir = path.join(config.stateDir, 'queue');
    config.uploadsDir = path.join(config.stateDir, 'uploads');
    config.knowledgeDir = path.join(newHost, 'knowledge');
    config.assetsDir = path.join(newHost, 'assets');
    config.indexDb = path.join(newHost, 'index.db');

    const r = restore(b.out);
    assert.ok(r.done.some((d) => d.startsWith('knowledge')));
    const restoredItem = Q.get(enq.item.id);
    assert.ok(restoredItem);
    assert.equal(restoredItem.file, path.join(config.uploadsDir, path.basename(uploadSrc)));

    await buildIndex({ embeddings: false });
    assert.deepEqual(verifyAll(), []);
    assert.ok(S.topics().length >= 1);
    assert.equal((await app.request('/')).status, 200);
  } finally {
    Object.assign(config, saved);
  }
});
