import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-hardening-'));
const bin = path.join(root, 'bin');
fs.mkdirSync(bin, { recursive: true });
const callsFile = path.join(root, 'calls');

// 가짜 claude·agy: FAKE_LLM이 가리키는 스크립트를 그대로 실행한다
for (const name of ['claude', 'agy']) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> "${callsFile}"\nexec "${process.execPath}" "$FAKE_LLM"\n`, { mode: 0o755 });
}
let n = 0;
const fake = (code) => {
  const f = path.join(root, `fake-${n++}.cjs`);
  fs.writeFileSync(f, code);
  process.env.FAKE_LLM = f;
};
const calls = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

Object.assign(process.env, {
  PATH: `${bin}:${process.env.PATH}`,
  STATE_DIR: path.join(root, 'state'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  ASSETS_DIR: path.join(root, 'assets'),
  INDEX_DB: path.join(root, 'index.db'),
  BROWSER_PROFILE: path.join(root, 'profile'),
  BACKUP_DIR: path.join(root, 'backups'),
  VAULT_DIR: '',
  OLLAMA_URL: 'http://127.0.0.1:9',
  LLM_TRIAGE_ORDER: 'agy,claude',
  LLM_REDUCE_ORDER: 'agy,claude',
  AGY_TIMEOUT_MS: '20000',
  CLAUDE_TIMEOUT_MS: '20000',
  REVIEW_ON_DISTILL: '0',
  POLISH_ON_DISTILL: '0',
  EXPLAIN_TIERS: 'off',
  GIT_PUSH: '0',
  PIPELINE_ROLE: '',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
});

const { config } = await import('../src/config.ts');
const { initKnowledge } = await import('../src/init.ts');
const U = await import('../src/util.ts');
const Q = await import('../src/queue.ts');
const { ask, LimitError, OutageError } = await import('../src/llm/runners.ts');
const { captureOne } = await import('../src/stages/capture.ts');
const { runProcess } = await import('../src/stages/process.ts');
const { doctor } = await import('../src/doctor.ts');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const K = config.knowledgeDir;
const git = (...a) => execFileSync('git', ['-C', K, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
const same = (v) => v;
const put = (rel, text) => U.writeFile(path.join(K, rel), text);
const lock = path.join(K, '.git', 'index.lock');
const makeLock = (ageMs) => {
  fs.writeFileSync(lock, '');
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(lock, at, at);
};
const old = U.GIT_LOCK_STALE_MS + 60_000;

initKnowledge();

// ---------- llm-6, llm-18, llm-21 ----------
test('a CLI that exits before reading a long prompt fails that call only', async () => {
  const long = '가'.repeat(400_000);
  fake('process.exit(1)');
  await assert.rejects(ask(['claude'], long, same), /종료 코드 1/);
  fake(`require('fs').writeSync(1, '{"ok":true}'); process.exit(0)`);
  await assert.rejects(ask(['claude'], long, same), /입력을 다 읽지 않고/);
});

test('large Korean output keeps every character across chunk boundaries', async () => {
  fake(`process.stdin.resume(); process.stdin.on('end', () => {
    const b = Buffer.from(JSON.stringify({ t: '가나다'.repeat(60000) }));
    let i = 0; const next = () => { if (i < b.length) process.stdout.write(b.subarray(i, i += 10001), () => setTimeout(next, 1)); }; next(); });`);
  const r = await ask(['claude'], 'p', same);
  assert.equal(r.value.t, '가나다'.repeat(60000));
});

test('an exit-0 JSON error object is an error, and a usage limit inside it means waiting', async () => {
  const reply = (v) => fake(`process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(JSON.stringify(v))}))`);
  reply({ type: 'error', error: { message: 'usage limit reached' } });
  await assert.rejects(ask(['claude'], 'p', same), (e) => e instanceof LimitError && e.reason === 'limit');
  reply({ type: 'error', error: { message: 'bad request' } });
  await assert.rejects(ask(['claude'], 'p', same), (e) => !(e instanceof LimitError) && /오류 응답/.test(e.message));
  reply({ ok: true, note: 'usage limit reached 이야기' });
  assert.equal((await ask(['claude'], 'p', same)).value.ok, true);
});

// ---------- llm-8 ----------
let ids_n = 0;
const EXPIRED = `process.stderr.write('OAuth token has expired'); process.exit(1)`;
const TIMED_OUT = `process.stderr.write('request timed out'); process.exit(1)`;

test('every provider unavailable is an outage, not a usage limit and not a failure', async () => {
  fake(EXPIRED);
  await assert.rejects(ask(['agy', 'claude'], 'outage-1', same), (e) => e instanceof OutageError && e instanceof LimitError && e.reason === 'outage' && /사용량 제한 아님/.test(e.message));
  // 모델 이름이 틀린 것은 기다려도 낫지 않으므로 실패로 알린다
  fake(`process.stderr.write('invalid model selection'); process.exit(1)`);
  await assert.rejects(ask(['agy'], 'outage-2', same), (e) => !(e instanceof LimitError));
  // 한 곳이라도 답했는데 형식이 틀렸으면 예전처럼 실패다. 검증 메시지의 낱말은 연결 문제로 보지 않는다
  fake(`process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{}'))`);
  await assert.rejects(ask(['claude'], 'p', () => { throw new Error('형식 규칙 위반 — "timeout 설정"'); }), (e) => !(e instanceof LimitError));
});

test('an outage leaves items waiting, stops the run, and the next run resumes by itself', async () => {
  const ids = ['a', 'b', 'c'].map((x) => {
    const id = `20261201-web-0000000${x}`;
    const raw = `raw/2026/12/${id}.raw.md`;
    put(raw, U.stringifyDoc({ type: 'raw', id, title: x, source: `https://example.com/${x}`, platform: 'web', word_count: 100 }, `본문 ${x}`));
    Q.save({ id, url: `https://example.com/${x}`, platform: 'web', status: 'captured', origin: 'cli', raw, attempts: 1, created_at: `2026-12-01T00:00:0${ids_n++}Z`, updated_at: '' });
    return id;
  });
  git('add', '-A');
  git('commit', '-qm', 'raws');
  fake(EXPIRED);
  const before = calls();
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    await runProcess();
    assert.deepEqual(ids.map((id) => Q.get(id).status), ['waiting', 'captured', 'captured']);
    assert.equal(calls() - before, 2, 'one item, one call per provider');
    await runProcess(); // 아직 로그인되지 않았다. 같은 이유로 다시 알리지 않는다
  } finally {
    console.error = orig;
  }
  assert.equal(lines.filter((l) => /\[알림\].*연결하지 못해/.test(l)).length, 1, lines.join('\n'));
  assert.ok(!lines.some((l) => /모든 프로바이더 한도|사용량 제한 — /.test(l)));
  assert.match(Q.get(ids[0]).error, /^모델 연결 문제/);
  const check = (await doctor()).find((c) => c.name === '보류 항목');
  assert.match(check.detail, /모델 연결 문제.*1건/);
  assert.doesNotMatch(check.detail, /사용량/);

  fake(`process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('{"tier":"archive","reason":"x"}'))`);
  await runProcess();
  assert.deepEqual(ids.map((id) => Q.get(id).status), ['done', 'done', 'done']);
});

test('one text that keeps timing out eventually fails; expired logins keep waiting', async (t) => {
  const kind = async (p) => ask(['agy', 'claude'], p, same).then(() => 'ok', (e) => (e instanceof OutageError ? 'wait' : 'fail'));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  fake(TIMED_OUT);
  const got = [];
  for (let i = 0; i < 3; i++) {
    got.push(await kind('poison'));
    got.push(await kind('poison')); // 1시간 안의 재시도는 세지 않는다
    t.mock.timers.tick(61 * 60_000);
  }
  assert.deepEqual(got, ['wait', 'wait', 'wait', 'wait', 'fail', 'wait']);

  fake(EXPIRED);
  for (let i = 0; i < 8; i++) {
    assert.equal(await kind('expired'), 'wait');
    t.mock.timers.tick(61 * 60_000);
  }
});

// ---------- llm-14, llm-20 ----------
test('only an old index.lock whose git is gone is removed', () => {
  const none = () => [];
  makeLock(1000);
  assert.equal(U.clearStaleGitLock(K, none), false, 'recent');
  makeLock(old);
  assert.equal(U.clearStaleGitLock(K, () => null), false, 'processes unknown');
  assert.equal(U.clearStaleGitLock(K, () => [{ started: Date.now() - old - 60_000, command: '/usr/bin/git commit -q' }]), false, 'its git may be alive');
  assert.ok(fs.existsSync(lock));
  assert.equal(U.clearStaleGitLock(K, () => [{ started: Date.now() - 1000, command: 'git status' }, { started: 0, command: '/usr/bin/vim digit' }]), true);
  assert.equal(fs.existsSync(lock), false);
});

test('doctor reports a leftover lock, and a stage refuses to start while the repo is locked', async () => {
  makeLock(old);
  const c = (await doctor()).find((x) => x.name === 'knowledge git 잠금');
  assert.equal(c.level, 'fail');
  assert.ok(fs.existsSync(lock), 'doctor is read-only');
  makeLock(0);
  assert.throws(() => U.recoverInterrupted(K), /다른 git 작업/);
  assert.ok(fs.existsSync(lock));
  fs.rmSync(lock);
  assert.deepEqual(U.recoverInterrupted(K), []);
});

test('gitRevert reports instead of throwing, but a stage does not start on a tree it could not clean', { skip: process.getuid?.() === 0 }, () => {
  const dir = path.join(K, 'notes', 'stuck');
  put('notes/stuck/x.md', 'x');
  fs.chmodSync(dir, 0o555);
  try {
    assert.ok(U.gitRevert(K) instanceof Error);
    assert.throws(() => U.recoverInterrupted(K));
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.equal(U.gitRevert(K), undefined);
  assert.equal(fs.existsSync(dir), false);
});

// ---------- data-9, llm-13, llm-19 ----------
test('names and aliases never split a character, start with a dot or contain control characters', () => {
  const s = `${'a'.repeat(59)}🎉끝`;
  assert.equal(U.slugify(s), 'a'.repeat(59));
  assert.equal(U.wikiAlias(s), 'a'.repeat(59));
  assert.equal(U.wikiAlias(`${'a'.repeat(55)}👨‍👩‍👧‍👦`), 'a'.repeat(55), 'a joined emoji is dropped whole');
  assert.equal(U.slugify('.env 파일을 나눈다'), 'env 파일을 나눈다');
  assert.equal(U.slugify('... .NET 개발'), 'NET 개발');
  assert.equal(U.slugify('a\0b\x07c'), 'a b c');
  assert.equal(U.slugify('가'.repeat(80)), '가'.repeat(60));
  assert.equal(U.slugify('제목: 하나/둘. '), '제목 하나 둘');
});

// ---------- data-3, data-4 ----------
const orphan = (url, tier) => {
  const key = U.normalizeUrl(url);
  const id = U.makeId(key, 'web', new Date('2026-10-01T00:00:00Z'));
  put(`raw/2026/10/${id}.raw.md`, U.stringifyDoc({ type: 'raw', id, title: `글 ${id}`, source: url, platform: 'web', captured: '2026-10-01T00:00:00.000Z' }, '본문'));
  if (tier) put(`notes/sources/${id}.md`, U.stringifyDoc({ type: 'source', id, title: 't', tier }, '- x'));
  return id;
};

test('a text that exists only in raw/ is a duplicate and can be promoted', () => {
  const light = orphan('https://www.example.org/old?utm_source=x', 'light');
  const again = Q.enqueue({ url: 'https://example.org/old/', origin: 'web' });
  assert.deepEqual([again.duplicate, again.item.id, again.item.status, again.item.tier, again.item.relations], [true, light, 'done', 'light', undefined]);
  assert.ok(fs.existsSync(path.join(config.queueDir, `${light}.json`)));

  const deeper = orphan('https://example.org/deeper', 'light');
  const up = Q.enqueue({ url: 'https://example.org/deeper', forceDeep: true, origin: 'telegram' });
  assert.deepEqual([up.promoted, up.item.id, up.item.status, up.item.tier], [true, deeper, 'triaged', 'deep']);

  const archived = orphan('https://example.org/archived');
  assert.equal(Q.get(archived).tier, 'archive');
  assert.equal(fs.existsSync(path.join(config.queueDir, `${archived}.json`)), false, 'reading does not write');
  assert.equal(Q.promote(archived).ok, true);
  assert.equal(Q.get(archived).status, 'triaged');

  const deep = orphan('https://example.org/deep', 'deep');
  assert.equal(Q.promote(deep).ok, false);
  assert.equal(Q.enqueue({ url: 'https://example.org/brand-new', origin: 'web' }).duplicate, false);
});

test('raw files are read once per process', () => {
  orphan('https://example.org/cached', 'light');
  Q.enqueue({ url: 'https://example.org/warm', origin: 'web' });
  const real = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (f, ...a) => (String(f).endsWith('.raw.md') && reads++, real(f, ...a));
  try {
    Q.enqueue({ url: 'https://example.org/another-new', origin: 'web' });
  } finally {
    fs.readFileSync = real;
  }
  assert.equal(reads, 0);
});

test('re-sending a text whose raw file was deleted captures it again', async () => {
  const gone = (url, tier) => {
    const { item } = Q.enqueue({ url, origin: 'web' });
    return Q.save(Object.assign(item, { status: 'done', tier, attempts: 2, raw: `raw/2026/12/${item.id}.raw.md` })).id;
  };
  const a = gone('https://example.org/gone-a', 'light');
  let woke = 0;
  Q.onEnqueue(() => woke++);
  const r = Q.enqueue({ url: 'https://example.org/gone-a', origin: 'telegram' });
  assert.deepEqual([r.duplicate, r.item.id, r.item.status, r.item.raw, r.item.tier, r.item.attempts, woke], [false, a, 'queued', undefined, undefined, 0, 1]);
  await captureOne(Q.get(a), { extract: async () => ({ title: 'T', markdown: '다시 받은 본문', wordCount: 100 }), storeImages: async (_i, markdown) => ({ markdown, images: [] }) });
  assert.equal(Q.get(a).status, 'captured');
  const file = path.join(K, Q.get(a).raw);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(Q.enqueue({ url: 'https://example.org/gone-a', origin: 'web' }).duplicate, true);
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'an existing raw file is left alone');

  gone('https://example.org/gone-b', 'deep');
  const deep = Q.enqueue({ url: 'https://example.org/gone-b', forceDeep: true, origin: 'web' }).item;
  assert.deepEqual([deep.status, deep.force_deep], ['queued', true]);
  const c = gone('https://example.org/gone-c', 'light');
  assert.match(Q.promote(c).message, /다시 수집/);
  assert.deepEqual([Q.get(c).status, Q.get(c).force_deep], ['queued', true]);
});
