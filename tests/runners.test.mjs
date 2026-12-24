import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repo = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runners-test-'));
const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir, { recursive: true });

const origPath = process.env.PATH || '';
const claudeCalls = path.join(tmp, 'claude.calls');
const agyCalls = path.join(tmp, 'agy.calls');

const writeBin = (name, script) => {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
};

writeBin(
  'claude',
  `for a in "$@"; do
  printf '[%s] ' "$(printf '%s' "$a" | tr '\\n' ' ')" >> "$FAKE_CLAUDE_CALLS"
done
printf '\\n' >> "$FAKE_CLAUDE_CALLS"
cat >/dev/null
case "$FAKE_CLAUDE_MODE" in
  weekly)
    printf "You've hit your weekly limit · resets Dec 21 at 9am (Asia/Seoul)\\n"
    printf "Warning: this sign-in ends between 2026-12-22 and 2026-12-25.\\n" >&2
    exit 1
    ;;
  five-hour)
    printf "You've hit your 5-hour limit · resets 3:40am (Asia/Seoul)\\n"
    exit 1
    ;;
  error)
    printf "stdout error detail\\n"
    printf "stderr warning detail\\n" >&2
    exit 1
    ;;
  limit-zero)
    printf "You've hit your usage limit · resets 9am\\n"
    exit 0
    ;;
  prose-quota-then-json)
    if [ "$(wc -l < "$FAKE_CLAUDE_CALLS" | tr -d ' ')" = "1" ]; then
      printf "This article discusses quota allocation.\\n"
    else
      printf '{"ok":true}\\n'
    fi
    exit 0
    ;;
  json-mentions-limit)
    printf '{"ok":true,"note":"discusses rate limit handling"}\\n'
    exit 0
    ;;
  *)
    printf '{"ok":true}\\n'
    ;;
esac`,
);

writeBin(
  'agy',
  `printf '%s' "$*" | tr '\\n' ' ' >> "$FAKE_AGY_CALLS"
printf '\\n' >> "$FAKE_AGY_CALLS"
case "$FAKE_AGY_MODE" in
  limit)
    printf "RESOURCE_EXHAUSTED (code 429): Individual quota reached.\\n" >&2
    exit 1
    ;;
  *)
    printf '{"ok":true}\\n'
    ;;
esac`,
);

Object.assign(process.env, {
  PATH: `${binDir}:${origPath}`,
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  INDEX_DB: path.join(tmp, 'index.db'),
  BROWSER_PROFILE: path.join(tmp, 'profile'),
  OLLAMA_URL: 'http://127.0.0.1:9',
  FAKE_CLAUDE_CALLS: claudeCalls,
  FAKE_AGY_CALLS: agyCalls,
  FAKE_CLAUDE_MODE: 'ok',
  FAKE_AGY_MODE: 'ok',
});

const { config } = await import('../src/config.ts');
const { ask, parseProvider, providerId, LimitError } = await import('../src/llm/runners.ts');
const Q = await import('../src/queue.ts');
const { opsMetrics } = await import('../src/ops.ts');
const { rotateLog } = await import('../src/util.ts');

test.after(() => {
  process.env.PATH = origPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const resetCalls = () => {
  for (const f of [claudeCalls, agyCalls]) fs.rmSync(f, { force: true });
};
const readCalls = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);
const ok = (v) => v;

test('claude weekly limit on stdout with stderr warning throws LimitError without retry', async () => {
  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'weekly';
  try {
    await assert.rejects(ask(['claude'], 'p', ok), LimitError);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }
});

test('claude 5-hour limit on stdout throws LimitError without retry', async () => {
  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'five-hour';
  try {
    await assert.rejects(ask(['claude'], 'p', ok), LimitError);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }
});

test('exit-0 plain-text limit throws LimitError without retry; JSON mentioning rate limit succeeds', async () => {
  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'limit-zero';
  try {
    await assert.rejects(ask(['claude'], 'p', ok), LimitError);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }

  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'prose-quota-then-json';
  try {
    const r = await ask(['claude'], 'p', ok);
    assert.equal(r.provider, 'claude');
    assert.deepEqual(r.value, { ok: true });
    assert.equal(readCalls(claudeCalls).length, 2, 'ordinary prose mentioning quota must keep format-error retry');
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }

  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'json-mentions-limit';
  try {
    const r = await ask(['claude'], 'p', ok);
    assert.equal(r.provider, 'claude');
    assert.equal(r.value.ok, true);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }
});

test('agy 429 and claude weekly limit propagate LimitError', async () => {
  resetCalls();
  process.env.FAKE_AGY_MODE = 'limit';
  process.env.FAKE_CLAUDE_MODE = 'weekly';
  try {
    await assert.rejects(ask(['agy', 'claude'], 'p', ok), LimitError);
    assert.equal(readCalls(agyCalls).length, 1);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_AGY_MODE = 'ok';
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }
});

test('agy 429 falls back to claude and returns valid JSON', async () => {
  resetCalls();
  process.env.FAKE_AGY_MODE = 'limit';
  process.env.FAKE_CLAUDE_MODE = 'ok';
  try {
    const r = await ask(['agy', 'claude'], 'p', ok);
    assert.equal(r.provider, 'claude');
    assert.deepEqual(r.value, { ok: true });
    assert.equal(readCalls(agyCalls).length, 1);
    assert.equal(readCalls(claudeCalls).length, 1);
  } finally {
    process.env.FAKE_AGY_MODE = 'ok';
  }
});

test('non-limit claude failure includes both stdout and stderr and retries once', async () => {
  resetCalls();
  process.env.FAKE_CLAUDE_MODE = 'error';
  try {
    await assert.rejects(ask(['claude'], 'p', ok), (e) => {
      assert.ok(!(e instanceof LimitError));
      assert.match(e.message, /stdout error detail/);
      assert.match(e.message, /stderr warning detail/);
      return true;
    });
    assert.equal(readCalls(claudeCalls).length, 2);
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'ok';
  }
});

test('claude passes isolation flags and --model; parseProvider/providerId resolve defaults consistently', async () => {
  resetCalls();
  await ask(['claude'], 'p', ok);
  await ask(['claude:opus'], 'p', ok);
  const calls = readCalls(claudeCalls);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('[--safe-mode]'));
  assert.ok(calls[0].includes('[--strict-mcp-config]'));
  assert.ok(calls[0].includes('[--no-session-persistence]'));
  assert.ok(calls[0].includes('[--tools] []'));
  assert.ok(calls[0].includes('[--model] [sonnet]'));
  assert.ok(calls[1].includes('[--model] [opus]'));

  assert.equal(providerId('claude'), providerId(`claude:${config.claude.model}`));
  assert.notEqual(providerId('claude'), providerId('claude:opus'));
  assert.equal(providerId('agy'), providerId(`agy:${config.agy.model}`));
  assert.notEqual(providerId('agy'), providerId('agy:gemini-4-neon-medium'));
  assert.equal(parseProvider('codex'), null);
  assert.equal(parseProvider('claude:'), null);
});

test('unknown removed provider codex is skipped cleanly in ask', async () => {
  resetCalls();
  const r = await ask(['codex', 'claude'], 'p', ok);
  assert.equal(r.provider, 'claude');
  assert.deepEqual(r.value, { ok: true });
});

test('default config.llm excludes codex and ollama and preserves independent review/audit models', () => {
  for (const [stage, order] of Object.entries(config.llm)) {
    for (const entry of order) {
      const p = parseProvider(entry);
      assert.ok(p, `stage ${stage} has valid provider ${entry}`);
      assert.notEqual(p.tool, 'ollama', `stage ${stage} must not default to ollama`);
    }
    assert.ok(!order.includes('codex'), `stage ${stage} must not default to codex`);
  }
  for (const distiller of ['agy', 'claude']) {
    const made = providerId(distiller);
    const reviewers = config.llm.review.map(providerId).filter((id) => id !== made);
    assert.ok(reviewers.length > 0, `review has independent model for ${distiller}`);
    const auditors = config.llm.audit.map(providerId).filter((id) => id !== made && id !== reviewers[0]);
    assert.ok(auditors.length > 0, `audit has third model for ${distiller} + ${reviewers[0]}`);
  }
});

test('doctor handles tool:model orders without false warnings and flags unsupported codex', () => {
  const baseEnv = {
    PATH: `${binDir}:${origPath}`,
    HOME: process.env.HOME,
    STATE_DIR: path.join(tmp, 'doc-state'),
    KNOWLEDGE_DIR: path.join(tmp, 'doc-knowledge'),
    ASSETS_DIR: path.join(tmp, 'doc-assets'),
    INDEX_DB: path.join(tmp, 'doc-index.db'),
    BROWSER_PROFILE: path.join(tmp, 'doc-profile'),
    OLLAMA_URL: 'http://127.0.0.1:9',
  };
  const okRun = spawnSync(process.execPath, ['src/cli.ts', 'doctor'], { cwd: repo, env: baseEnv, encoding: 'utf8' });
  const okOut = okRun.stdout + okRun.stderr;
  assert.doesNotMatch(okOut, /❌ LLM /);
  assert.doesNotMatch(okOut, /로컬 (분류|LLM) 모델/);
  assert.doesNotMatch(okOut, /LLM 설정:/);

  const badRun = spawnSync(process.execPath, ['src/cli.ts', 'doctor'], {
    cwd: repo,
    env: { ...baseEnv, LLM_REDUCE_ORDER: 'agy,codex,claude' },
    encoding: 'utf8',
  });
  assert.match(badRun.stdout + badRun.stderr, /⚠️\s+LLM 설정: 지원하지 않는 프로바이더 포함: codex/);
});

test('opsMetrics caps capture_rate at 100 and separates process vs reflect pending suggestions', () => {
  const nowIso = new Date().toISOString();
  const makeItem = (id, extra) => ({
    id,
    url: `https://example.com/${id}`,
    platform: 'web',
    status: 'done',
    origin: 'cli',
    attempts: 0,
    created_at: nowIso,
    updated_at: nowIso,
    ...extra,
  });

  fs.rmSync(config.queueDir, { recursive: true, force: true });
  Q.save(makeItem('retried-1', { raw: 'raw/2026/12/retried-1.raw.md', attempts: 0 }));
  for (let i = 0; i < 12; i++) {
    Q.save(makeItem(`red-${i}`, { status: 'reduced', raw: `raw/2026/12/red-${i}.raw.md`, attempts: 1 }));
  }
  const reflectOnly = opsMetrics(3);
  assert.equal(reflectOnly.capture_rate, 100);
  assert.equal(reflectOnly.pending, 12);
  assert.ok(reflectOnly.suggestions.some((s) => /주제 반영\(reflect\) 대기 12건/.test(s)));
  assert.ok(!reflectOnly.suggestions.some((s) => /처리 대기/.test(s)));

  fs.rmSync(config.queueDir, { recursive: true, force: true });
  for (let i = 0; i < 12; i++) {
    Q.save(makeItem(`cap-${i}`, { status: 'captured', raw: `raw/2026/12/cap-${i}.raw.md`, attempts: 1 }));
  }
  const processOnly = opsMetrics(3);
  assert.equal(processOnly.pending, 12);
  assert.ok(processOnly.suggestions.some((s) => /처리 대기 12건/.test(s)));
  assert.ok(!processOnly.suggestions.some((s) => /reflect/.test(s)));
});

test('rotateLog copytruncates oversized logs while preserving O_APPEND writes', () => {
  const logFile = path.join(tmp, 'serve.log');
  fs.writeFileSync(logFile, 'a'.repeat(50));
  assert.equal(rotateLog(logFile, { maxBytes: 100, keep: 2 }), false);
  assert.equal(fs.existsSync(`${logFile}.1`), false);

  const fd = fs.openSync(logFile, 'a');
  try {
    fs.writeSync(fd, 'b'.repeat(70));
    assert.equal(rotateLog(logFile, { maxBytes: 100, keep: 2 }), true);
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8'), 'a'.repeat(50) + 'b'.repeat(70));
    assert.equal(fs.statSync(logFile).size, 0);

    fs.writeSync(fd, 'after\n');
    assert.equal(fs.readFileSync(logFile, 'utf8'), 'after\n');

    fs.writeSync(fd, 'c'.repeat(120));
    assert.equal(rotateLog(logFile, { maxBytes: 100, keep: 2.9 }), true);
    assert.equal(fs.readFileSync(`${logFile}.2`, 'utf8'), 'a'.repeat(50) + 'b'.repeat(70));
    assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8'), 'after\n' + 'c'.repeat(120));
    assert.equal(fs.existsSync(`${logFile}.3`), false);
    assert.equal(fs.existsSync(`${logFile}.2.9`), false);
    assert.equal(fs.statSync(logFile).size, 0);

    fs.writeSync(fd, 'd'.repeat(10));
    assert.equal(rotateLog(logFile, { maxBytes: Number.NaN, keep: Number.NaN }), false);
  } finally {
    fs.closeSync(fd);
  }
});
