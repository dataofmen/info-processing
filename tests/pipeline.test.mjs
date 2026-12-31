import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-'));

let ollamaReply = {};
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.url !== '/api/chat') return res.writeHead(404).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: { content: JSON.stringify(ollamaReply) } }));
  });
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
test.after(() => {
  ollama.close();
  fs.rmSync(root, { recursive: true, force: true });
});

Object.assign(process.env, {
  STATE_DIR: path.join(root, 'state'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  ASSETS_DIR: path.join(root, 'assets'),
  INDEX_DB: path.join(root, 'index.db'),
  OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`,
  LLM_TRIAGE_ORDER: 'ollama',
  LLM_REDUCE_ORDER: 'ollama',
  LLM_REFLECT_ORDER: 'ollama',
  REVIEW_ON_DISTILL: '0',
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'off',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const { gitFailureReason, readDoc, stringifyDoc, withLock } = await import('../src/util.ts');
const Q = await import('../src/queue.ts');
const { captureOne, runCapture } = await import('../src/stages/capture.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { runReflect } = await import('../src/stages/reflect.ts');
const { captureStage, commitAssetsBestEffort, createScheduler, initScheduleState } = await import('../src/pipeline.ts');
const { doctor } = await import('../src/doctor.ts');

const K = config.knowledgeDir;
const A = config.assetsDir;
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

initKnowledge();
put(A, 'seed.txt', 'seed\n');
git(A, 'add', 'seed.txt');
git(A, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init assets repo');

put(K, 'notes/conversations/approved.md', 'human approved note\n');
git(K, 'add', 'notes/conversations/approved.md');
git(K, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init approved conversation note');

test('commitAssetsBestEffort ignores empty asset list and commits only explicit paths', async () => {
  const relImg = '2026/12/20261224-web-11111111/img-01.webp';
  const relForeign = '2026/12/20261224-web-11111111/AGENTS.md';
  put(A, relImg, 'image-bytes');
  put(A, relForeign, '# foreign seeded file');

  const headBefore = git(A, 'rev-parse', 'HEAD');
  const emptyRes = await commitAssetsBestEffort([], 1);
  assert.deepEqual(emptyRes, { ok: true, committed: false });
  assert.equal(git(A, 'rev-parse', 'HEAD'), headBefore, 'empty asset list must not commit dirty files');

  const res = await commitAssetsBestEffort([relImg], 1);
  assert.deepEqual(res, { ok: true, committed: true });
  assert.deepEqual(git(A, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [relImg]);
  assert.match(git(A, 'status', '--porcelain'), /^\?\? 2026\/12\/20261224-web-11111111\/AGENTS\.md$/);
});

test('captureStage continues to buildIndex and runProcess when assets commit fails, unstaging assets', async () => {
  const relImg = '2026/12/20261224-web-22222222/img-01.webp';
  put(A, relImg, 'keep-on-disk');
  const hook = setRejectHook(A, 'Blocked by test pre-commit hook on assets');
  const calls = [];
  try {
    const r = await captureStage(false, {
      runCapture: async () => {
        calls.push('capture');
        return { captured: 1, assets: [relImg] };
      },
      buildIndex: async () => {
        calls.push('index');
        return { docs: 1, embedded: 0 };
      },
      runProcess: async () => {
        calls.push('process');
        return 1;
      },
    });
    assert.deepEqual(r, { ran: true, value: 1 });
    assert.deepEqual(calls, ['capture', 'index', 'process', 'index']);
    assert.equal(fs.existsSync(path.join(A, relImg)), true, 'asset file must stay on disk');
    assert.equal(git(A, 'diff', '--cached', '--name-only'), '', 'failed asset commit must be unstaged');
  } finally {
    fs.rmSync(hook, { force: true });
  }
});

test('captureOne, runProcess, and runReflect revert knowledgeDir cleanly when gitCommit fails', async () => {
  const hook = setRejectHook(K, 'Blocked by test hook on knowledge');
  try {
    // 1) captureOne failure reverts raw file and records stderr reason
    const capItem = Q.enqueue({ url: 'https://example.com/cap-fail', origin: 'cli' }).item;
    const capRes = await captureOne(capItem, {
      extract: async () => ({
        title: 'Commit Hook Test',
        markdown: 'Body words enough for complete capture testing rollback cleanly.',
        wordCount: 30,
        extractor: 'defuddle:test',
      }),
    });
    assert.deepEqual(capRes, { ok: false, assets: [] });
    assert.equal(git(K, 'status', '--porcelain', '--', 'raw', 'notes', 'topics'), '');
    assert.match(Q.get(capItem.id).error, /Blocked by test hook on knowledge/);

    // Temporarily remove hook to commit a real raw doc for process & reflect tests
    fs.rmSync(hook, { force: true });
    const rawRel = 'raw/2026/12/20261224-web-proc0001.raw.md';
    const rawBody = '원문 문장입니다. 출력을 직접 읽어야 실패 유형이 보인다.';
    put(
      K,
      rawRel,
      stringifyDoc(
        {
          type: 'raw',
          id: '20261224-web-proc0001',
          title: 'Process Rollback Doc',
          source: 'https://example.com/proc-doc',
          platform: 'web',
          captured: '2026-12-24T00:00:00.000Z',
          word_count: 40,
          extractor: 'defuddle:test',
          quality: 'complete',
        },
        `# Process Rollback Doc\n\n${rawBody}`,
      ),
    );
    git(K, 'add', rawRel);
    git(K, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add raw doc for rollback test');

    // Re-install hook and add an uncommitted conversation note that must survive revert
    setRejectHook(K, 'Blocked by test hook on knowledge');
    put(K, 'notes/conversations/during-stage.md', 'approved during stage\n');

    // 2) runProcess commit failure reverts notes/topics and records hook reason
    const procItem = {
      id: '20261224-web-proc0001',
      url: 'https://example.com/proc-doc',
      platform: 'web',
      status: 'triaged',
      tier: 'deep',
      raw: rawRel,
      title: 'Process Rollback Doc',
      origin: 'cli',
      attempts: 1,
      created_at: '2026-12-24T00:00:00.000Z',
      updated_at: '2026-12-24T00:00:00.000Z',
    };
    Q.save(procItem);
    ollamaReply = {
      summary: ['출력을 읽어야 실패 유형이 드러난다.'],
      why_saved: '테스트',
      quotes: [{ text: '출력을 직접 읽어야 실패 유형이 보인다.', gloss: '' }],
      tags: ['test'],
      claims: [
        {
          title: '출력을 직접 읽어야 실패 유형이 보인다',
          body: '출력을 직접 읽어야 실패 유형이 보인다.',
          context: '실험 환경에서 관찰한 내용이다.',
          evidence: '사례',
          quotes: [{ text: '출력을 직접 읽어야 실패 유형이 보인다.', gloss: '' }],
          limits: [],
          question: '',
          verify_numbers: false,
        },
      ],
    };
    const processed = await runProcess();
    assert.equal(processed, 0);
    assert.equal(Q.get(procItem.id).status, 'failed');
    assert.match(Q.get(procItem.id).error, /Blocked by test hook on knowledge/);
    assert.equal(git(K, 'status', '--porcelain', '--', 'notes', 'topics', ':(exclude)notes/conversations'), '');
    assert.equal(fs.existsSync(path.join(K, 'notes/conversations/during-stage.md')), true);

    // 3) runReflect commit failure reverts topic and note edits
    fs.rmSync(hook, { force: true });
    const srcRel = 'notes/sources/20261224-web-proc0001.md';
    put(
      K,
      srcRel,
      stringifyDoc(
        {
          type: 'source',
          id: '20261224-web-proc0001',
          title: 'Process Rollback Doc',
          source: 'https://example.com/proc-doc',
          tier: 'deep',
          raw: rawRel,
          claims: ['출력을 직접 읽어야 실패 유형이 보인다'],
          reflected: true,
        },
        '# Process Rollback Doc\n\n## 요약\n- 테스트 출처',
      ),
    );
    const claimRel = 'notes/출력을 직접 읽어야 실패 유형이 보인다.md';
    put(
      K,
      claimRel,
      stringifyDoc(
        { type: 'claim', title: '출력을 직접 읽어야 실패 유형이 보인다', sources: ['20261224-web-proc0001'], reflected: false },
        '출력을 직접 읽어야 실패 유형이 보인다.\n\n---\n출처: [[20261224-web-proc0001]]',
      ),
    );
    git(K, 'add', srcRel, claimRel);
    git(K, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add source and unreflected claim for reflect rollback');

    setRejectHook(K, 'Blocked by test hook on reflect');
    ollamaReply = {
      topics: [{ title: '롤백 테스트 주제', description: 'desc', overview: '개요 [[출력을 직접 읽어야 실패 유형이 보인다]].', notes: [{ note: '출력을 직접 읽어야 실패 유형이 보인다', line: '테스트 노트' }], refs: [] }],
      related: [],
    };
    await assert.rejects(() => runReflect(), /Blocked by test hook on reflect/);
    assert.equal(git(K, 'status', '--porcelain', '--', 'notes', 'topics', ':(exclude)notes/conversations'), '');
    assert.equal(readDoc(path.join(K, claimRel)).data.reflected, false);
  } finally {
    fs.rmSync(hook, { force: true });
  }
});

test('createScheduler defers lock-busy slots, marks completed/failed slots, and prevents overlap', async () => {
  const schedPath = path.join(root, 'state', 'schedule-test.json');
  const nowDate = new Date(2026, 11, 24, 12, 5, 0);
  let busy = true;
  let busyAttempts = 0;
  let failedRan = 0;
  let resolveSlow;
  let slowCalls = 0;

  const slots = [
    [
      'busy-slot',
      '12:00',
      async () => {
        busyAttempts++;
        return busy ? { ran: false } : { ran: true, value: 1 };
      },
    ],
    [
      'ran-but-failed',
      '12:00',
      async () => {
        failedRan++;
        return { ran: true, value: undefined };
      },
    ],
  ];

  const sched = createScheduler({ slots, statePath: schedPath, hasQueued: () => false, runCapture: async () => 0, now: () => nowDate });
  assert.equal(await sched.tick(), true);
  assert.equal(busyAttempts, 1);
  assert.equal(failedRan, 1);
  let st = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
  assert.equal(st['busy-slot'], undefined, 'lock-busy slot must not be marked done');
  assert.equal(st['ran-but-failed'], '2026-12-24', 'slot that acquired lock and handled error must be marked done');

  busy = false;
  assert.equal(await sched.tick(), true);
  assert.equal(busyAttempts, 2);
  assert.equal(failedRan, 1);
  st = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
  assert.equal(st['busy-slot'], '2026-12-24');

  // Overlap guard
  const slowSched = createScheduler({
    slots: [
      [
        'slow',
        '12:00',
        () =>
          new Promise((res) => {
            slowCalls++;
            resolveSlow = () => res({ ran: true, value: 1 });
          }),
      ],
    ],
    statePath: path.join(root, 'state', 'schedule-slow.json'),
    hasQueued: () => false,
    runCapture: async () => 0,
    now: () => nowDate,
  });
  const p1 = slowSched.tick();
  const p2 = slowSched.tick();
  assert.equal(await p2, false, 'overlapping tick must return immediately');
  assert.equal(slowCalls, 1);
  resolveSlow();
  assert.equal(await p1, true);

  // initScheduleState marks past slots only when unset
  const initPath = path.join(root, 'state', 'schedule-init.json');
  const initSt = initScheduleState([['past', '08:00', async () => {}], ['future', '23:00', async () => {}]], initPath, nowDate);
  assert.equal(initSt.past, '2026-12-24');
  assert.equal(initSt.future, undefined);
});

test('gitFailureReason extracts hook stderr and doctor warns on capture/reflect backlogs', async () => {
  assert.equal(
    gitFailureReason({ message: 'Command failed: git commit', stderr: '\nBlocked by loop hook-pre-commit: nope\nmore\n' }),
    'Blocked by loop hook-pre-commit: nope',
  );

  // Confirm withLock returns undefined when held while createScheduler handles { ran: false }
  const lockCheck = await withLock('pipeline', async () => {
    const r = await captureStage(false);
    assert.deepEqual(r, { ran: false });
    return 'ok';
  });
  assert.equal(lockCheck, 'ok');

  fs.rmSync(config.queueDir, { recursive: true, force: true });
  const nowIso = new Date().toISOString();
  for (let i = 0; i < 10; i++) {
    Q.save({ id: `c-${i}`, url: `https://e.com/c-${i}`, platform: 'web', status: 'captured', origin: 'cli', attempts: 1, created_at: nowIso, updated_at: nowIso });
    Q.save({ id: `r-${i}`, url: `https://e.com/r-${i}`, platform: 'web', status: 'reduced', origin: 'cli', attempts: 1, created_at: nowIso, updated_at: nowIso });
  }
  const checks = await doctor();
  assert.equal(checks.find((c) => c.name === '처리 대기')?.level, 'warn');
  assert.equal(checks.find((c) => c.name === '주제 반영 대기')?.level, 'warn');
});

test('createScheduler isolates thrown slot errors so later slots and queue capture still run', async () => {
  const schedPath = path.join(root, 'state', 'schedule-throw.json');
  const nowDate = new Date(2026, 11, 24, 12, 5, 0);
  const ran = [];
  const sched = createScheduler({
    slots: [
      ['throwing', '12:00', async () => { ran.push('throwing'); throw new Error('boom'); }],
      ['after', '12:00', async () => { ran.push('after'); return { ran: true, value: 1 }; }],
    ],
    statePath: schedPath,
    hasQueued: () => true,
    runCapture: async () => { ran.push('capture'); },
    now: () => nowDate,
  });
  assert.equal(await sched.tick(), true);
  assert.deepEqual(ran, ['throwing', 'after', 'capture']);
  const st = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
  assert.equal(st.throwing, '2026-12-24');
  assert.equal(st.after, '2026-12-24');

  // Next tick does not retry throwing slot
  assert.equal(await sched.tick(), true);
  assert.deepEqual(ran, ['throwing', 'after', 'capture', 'capture']);
});

test('runCapture bounds items processed in one run even when new items arrive mid-run', async () => {
  fs.rmSync(config.queueDir, { recursive: true, force: true });
  const ids = [];
  for (let i = 1; i <= 3; i++) {
    ids.push(Q.enqueue({ url: `https://example.com/cap-bound-${i}`, origin: 'cli' }).item.id);
  }
  const processed = [];
  const res = await runCapture({
    delayMs: 0,
    maxItems: 2,
    capture: async (it) => {
      processed.push(it.id);
      it.status = 'captured';
      Q.save(it);
      // Enqueue a new item mid-run to simulate sustained arrivals
      if (processed.length === 1) Q.enqueue({ url: 'https://example.com/cap-bound-4', origin: 'cli' });
      return { ok: true, assets: [`2026/12/${it.id}/img-01.webp`] };
    },
  });
  assert.equal(res.captured, 2);
  assert.equal(processed.length, 2);
  assert.equal(Q.all().filter((i) => i.status === 'queued').length, 2);
});
