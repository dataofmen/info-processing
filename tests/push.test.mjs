import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'push-test-'));
process.env.KNOWLEDGE_DIR = path.join(root, 'knowledge');
process.env.ASSETS_DIR = path.join(root, 'assets');
process.env.STATE_DIR = path.join(root, 'state');
process.env.GIT_PUSH = '1';
delete process.env.T3_ALLOW_PUSH;
const { gitCommit, pushEnv, pushFailureReason, pushSettled } = await import('../src/util.ts');

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// 전역 gated-ship 훅과 같은 규칙: T3_ALLOW_PUSH=1 없이는 push를 막는다
function gatedClone(name) {
  const remote = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  const hooks = path.join(root, `${name}-hooks`);
  fs.mkdirSync(hooks);
  fs.writeFileSync(
    path.join(hooks, 'pre-push'),
    '#!/bin/sh\nif [ "$T3_ALLOW_PUSH" != "1" ]; then echo "[gated-ship] BLOCKED: test" >&2; exit 1; fi\n',
    { mode: 0o755 },
  );
  sh(work, 'config', 'core.hooksPath', hooks);
  sh(work, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'a.md'), 'base\n');
  sh(work, 'add', '-A');
  sh(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], {
    cwd: work, stdio: 'ignore', env: { ...process.env, T3_ALLOW_PUSH: '1' },
  });
  return { remote, work };
}

test('gitCommit pushes through a gated pre-push hook when GIT_PUSH=1', async () => {
  const { remote, work } = gatedClone('k');
  // 훅이 실제로 막는지 먼저 확인한다
  fs.writeFileSync(path.join(work, 'b.md'), 'direct\n');
  sh(work, 'add', '-A');
  sh(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'direct');
  assert.throws(() => sh(work, 'push', '-q'), /gated-ship/);

  fs.writeFileSync(path.join(work, 'c.md'), 'pipeline\n');
  assert.equal(gitCommit(work, 'pipeline commit'), true);
  await pushSettled(work); // push는 커밋한 쪽을 멈추지 않도록 뒤에서 돈다
  assert.equal(sh(remote, 'log', '-1', '--format=%s', 'main'), 'pipeline commit');
  assert.equal(process.env.T3_ALLOW_PUSH, undefined, 'process env must not be changed');
});

test('pushEnv only adds T3_ALLOW_PUSH', () => {
  assert.deepEqual(pushEnv({ A: '1' }), { A: '1', T3_ALLOW_PUSH: '1' });
});

test('pushFailureReason prefers the first stderr line over the generic message', () => {
  assert.equal(
    pushFailureReason({ message: 'Command failed: git push -q\n...', stderr: '\n[gated-ship] BLOCKED: x\n  repo: y\n' }),
    '[gated-ship] BLOCKED: x',
  );
  assert.equal(pushFailureReason({ message: 'Command failed: git push -q\nmore' }), 'Command failed: git push -q');
  assert.equal(pushFailureReason({}), '알 수 없는 오류');
});
