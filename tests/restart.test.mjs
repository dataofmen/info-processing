import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-test-'));
process.env.KNOWLEDGE_DIR = path.join(root, 'knowledge');
process.env.ASSETS_DIR = path.join(root, 'assets');
process.env.STATE_DIR = path.join(root, 'state');
const { config } = await import('../src/config.ts');
const { gitRevert, recoverInterrupted, withLock } = await import('../src/util.ts');
const { initKnowledge } = await import('../src/init.ts');

const K = config.knowledgeDir;
const git = (...a) => execFileSync('git', a, { cwd: K, encoding: 'utf8' });
const put = (rel, s) => {
  fs.mkdirSync(path.dirname(path.join(K, rel)), { recursive: true });
  fs.writeFileSync(path.join(K, rel), s);
};
const exists = (rel) => fs.existsSync(path.join(K, rel));
const read = (rel) => fs.readFileSync(path.join(K, rel), 'utf8');

initKnowledge();
put('notes/kept.md', 'committed\n');
put('topics/t.md', 'committed\n');
git('add', '-A');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');

test('recoverInterrupted reverts half-written stage output and keeps approved conversation notes', () => {
  put('notes/kept.md', 'half-written\n'); // reduce/reflect 도중 수정
  put('notes/끊긴 노트.md', 'uncommitted\n'); // 커밋 전에 끊긴 새 노트
  put('raw/2026/11/x.raw.md', 'uncommitted capture\n'); // 커밋 전에 끊긴 수집
  put('notes/conversations/approved.md', 'approved by human\n');
  put('self/interests.md', 'human edit\n');

  initKnowledge(); // serve 시작 때 먼저 불린다. 끊긴 파일을 커밋하면 안 된다
  assert.equal(git('log', '-1', '--format=%s').trim(), 'base');
  const undone = recoverInterrupted(K);

  assert.deepEqual(undone.sort(), ['notes/kept.md', 'notes/끊긴 노트.md', 'raw/2026/11/x.raw.md'].sort());
  assert.equal(read('notes/kept.md'), 'committed\n');
  assert.equal(exists('notes/끊긴 노트.md'), false);
  assert.equal(exists('raw/2026/11/x.raw.md'), false);
  assert.equal(read('notes/conversations/approved.md'), 'approved by human\n');
  assert.match(git('log', '-1', '--format=%s'), /^conversation:/);
  assert.equal(git('status', '--porcelain', '--', 'notes/conversations'), '');
  assert.equal(read('self/interests.md'), 'human edit\n');
  assert.deepEqual(recoverInterrupted(K), []);
});

test('gitRevert after a failed verify does not delete uncommitted conversation notes', () => {
  put('notes/conversations/later.md', 'approved during a stage\n');
  put('notes/bad.md', 'failed verify\n');
  gitRevert(K);
  assert.equal(exists('notes/bad.md'), false);
  assert.equal(read('notes/conversations/later.md'), 'approved during a stage\n');
});

const lockName = `test-${process.pid}`;
const lockFile = path.join(config.stateDir, `${lockName}.lock`);
const run = () => withLock(lockName, async () => 'ran');

test('lock held by a live process that started before the lock was written is respected', async () => {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid));
  try {
    assert.equal(await run(), undefined);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
});

test('lock left by a dead process is taken over', async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => child.on('exit', r));
  fs.writeFileSync(lockFile, String(child.pid));
  assert.equal(await run(), 'ran');
  assert.equal(fs.existsSync(lockFile), false);
});

test('lock whose PID was reused by a newer process after reboot is taken over', async () => {
  // 이 테스트 프로세스가 잠금 파일보다 나중에 시작한 것처럼 만든다
  fs.writeFileSync(lockFile, String(process.pid));
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(lockFile, old, old);
  assert.equal(await run(), 'ran');
  assert.equal(fs.existsSync(lockFile), false);
});
