import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { HERMETIC_GIT_ENV, isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// 기기 두 대를 흉내 낸다. config는 프로세스마다 정해지므로 CLI를 따로 띄운다.
const repo = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
const machine = (name) => {
  const r = path.join(tmp, name);
  return {
    root: r,
    env: { ...HERMETIC_GIT_ENV, PATH: process.env.PATH, HOME: process.env.HOME, KNOWLEDGE_DIR: path.join(r, 'knowledge'), ASSETS_DIR: path.join(r, 'assets'), STATE_DIR: path.join(r, 'state'), INDEX_DB: path.join(r, 'index.db'), BROWSER_PROFILE: path.join(r, 'profile'), OLLAMA_URL: 'http://127.0.0.1:9' },
  };
};
const cli = (m, ...args) => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: repo, env: m.env, encoding: 'utf8' });
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
const write = (p, s) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};

const A = machine('a');
const B = machine('b');
const archive = path.join(tmp, 'state.tar.gz');
const REMOTE = 'https://example.invalid/knowledge.git';

test('backup on one machine and restore on another', () => {
  assert.equal(cli(A, 'init').status, 0);
  const K = A.env.KNOWLEDGE_DIR;
  git(K, 'remote', 'add', 'origin', REMOTE);
  const upload = path.join(A.env.STATE_DIR, 'uploads', '1-paper.pdf');
  write(upload, '%PDF fake');
  const item = { id: '20261127-pdf-aaaa', url: 'file://paper.pdf', platform: 'pdf', status: 'queued', origin: 'telegram', file: upload, attempts: 0, created_at: '2026-11-27T00:00:00.000Z', updated_at: '2026-11-27T00:00:00.000Z' };
  write(path.join(A.env.STATE_DIR, 'queue', `${item.id}.json`), JSON.stringify(item));
  write(path.join(A.env.STATE_DIR, 'conversation-candidates', 'conv-00000000-0000-0000-0000-000000000000.json'), '{"status":"pending"}');
  write(path.join(A.env.STATE_DIR, 'relation-candidates', 'rel-00000000-0000-0000-0000-000000000000.json'), '{"status":"pending"}');
  write(path.join(A.env.STATE_DIR, 'schedule.json'), '{"reflect":"2026-11-27"}');
  write(path.join(A.env.STATE_DIR, 'explain.json'), '{"failed":{}}');
  write(path.join(K, 'notes', 'dirty.md'), 'uncommitted');

  const b = cli(A, 'backup', '--out', archive);
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stderr, /커밋 안 된 파일 1개/);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o600);

  const r = cli(B, 'restore', archive);
  assert.equal(r.status, 0, r.stderr);
  const KB = B.env.KNOWLEDGE_DIR;
  assert.equal(git(KB, 'rev-parse', 'HEAD'), git(K, 'rev-parse', 'HEAD'));
  assert.equal(git(KB, 'remote', 'get-url', 'origin'), REMOTE);
  assert.equal(fs.existsSync(path.join(KB, 'notes', 'dirty.md')), false);
  const restored = JSON.parse(fs.readFileSync(path.join(B.env.STATE_DIR, 'queue', `${item.id}.json`), 'utf8'));
  assert.equal(restored.file, path.join(B.env.STATE_DIR, 'uploads', '1-paper.pdf'));
  assert.equal(fs.readFileSync(restored.file, 'utf8'), '%PDF fake');
  assert.ok(fs.existsSync(path.join(B.env.STATE_DIR, 'conversation-candidates', 'conv-00000000-0000-0000-0000-000000000000.json')));
  assert.ok(fs.existsSync(path.join(B.env.STATE_DIR, 'relation-candidates', 'rel-00000000-0000-0000-0000-000000000000.json')));
  assert.equal(fs.readFileSync(path.join(B.env.STATE_DIR, 'schedule.json'), 'utf8'), '{"reflect":"2026-11-27"}');
  assert.equal(fs.readFileSync(path.join(B.env.STATE_DIR, 'explain.json'), 'utf8'), '{"failed":{}}', 'explainer backfill state travels with the backup');
  assert.match(r.stderr, /assets: 백업에도 원격에도 없음/);
});

test('restore refuses to overwrite existing state without --force', () => {
  const again = cli(B, 'restore', archive);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /이미 상태가 있습니다: queue/);
  const forced = cli(B, 'restore', archive, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stderr, /knowledge: 이미 있어서 건드리지 않음/);
});

test('restore rejects a file that is not a pipeline backup', () => {
  const bogus = path.join(tmp, 'bogus.tar.gz');
  const dir = fs.mkdtempSync(path.join(tmp, 'bogus-'));
  write(path.join(dir, 'x.txt'), 'x');
  execFileSync('tar', ['-czf', bogus, '-C', dir, '.']);
  const r = cli(machine('c'), 'restore', bogus);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /백업 파일이 아닙니다/);
});

test('doctor reports secrets as set without printing their values', () => {
  const secret = { MCP_TOKEN: 'mcp-secret-value-123', TELEGRAM_BOT_TOKEN: '123456:tg-secret-value-456', TELEGRAM_CHAT_ID: 'chat-secret-value-789' };
  // TELEGRAM_API_URL: 닿지 않는 주소. 점검이 토큰을 바깥으로 보내지 않게 하고, 확인 실패도 값 없이 보고되는지 본다
  const d = spawnSync(process.execPath, ['src/cli.ts', 'doctor'], { cwd: repo, env: { ...A.env, ...secret, TELEGRAM_API_URL: 'http://127.0.0.1:9' }, encoding: 'utf8' });
  const out = d.stdout + d.stderr;
  assert.match(out, /MCP_TOKEN: 설정됨/);
  assert.match(out, /TELEGRAM_BOT_TOKEN: 설정됨/);
  assert.match(out, /TELEGRAM_CHAT_ID: 설정됨/);
  assert.match(out, /텔레그램 알림: 확인 실패/, 'an alert channel that cannot be reached is reported');
  for (const v of Object.values(secret)) assert.ok(!out.includes(v), `doctor printed a secret value`);
  assert.match(out, /knowledge 저장소: main@/);
});

test('daily backups keep only the newest N auto files and leave other files alone', async () => {
  const { pruneBackups, latestBackup } = await import('../src/backup.ts');
  const dir = path.join(tmp, 'auto-backups');
  fs.mkdirSync(dir, { recursive: true });
  const names = ['20261120-050000', '20261121-050000', '20261122-050000', '20261123-050000'].map((s) => `info-state-${s}.tar.gz`);
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'x');
  fs.writeFileSync(path.join(dir, 'manual.tar.gz'), 'keep me');
  assert.deepEqual(pruneBackups(dir, 2).sort(), names.slice(0, 2));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['info-state-20261122-050000.tar.gz', 'info-state-20261123-050000.tar.gz', 'manual.tar.gz']);
  assert.equal(path.basename(latestBackup(dir).file), 'info-state-20261123-050000.tar.gz');
  assert.equal(latestBackup(path.join(tmp, 'nope')), null);
  assert.deepEqual(pruneBackups(path.join(tmp, 'nope'), 2), []);
});

test('the scheduled backup runs in a child process, so a blocked backup folder cannot freeze the server', async () => {
  const { dailyBackupIsolated } = await import('../src/backup.ts');
  const dir = path.join(tmp, 'isolated-backups');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info-state-20261101-050000.tar.gz.partial'), 'cut off');

  const ok = await dailyBackupIsolated({ env: { ...A.env, BACKUP_DIR: dir } });
  assert.equal(path.dirname(ok.out), dir);
  assert.match(path.basename(ok.out), /^info-state-\d{8}-\d{6}\.tar\.gz$/);
  assert.equal(fs.statSync(ok.out).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(ok.out)], 'no half-written file is left behind');

  // 백업 폴더가 막혀 끝나지 않는 경우(macOS 접근 허용 창): 부른 쪽은 계속 돌고, 제한 시간 뒤에 오류로 돌아온다
  const hang = path.join(tmp, 'hang.mjs');
  const pidFile = path.join(tmp, 'hang.pid');
  fs.writeFileSync(hang, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  await assert.rejects(dailyBackupIsolated({ worker: hang, timeoutMs: 600 }), /끝나지 않아 중단/);
  clearInterval(timer);
  assert.ok(ticks >= 10, `the caller's event loop kept running (${ticks} ticks)`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the stuck child was killed');

  const boom = path.join(tmp, 'boom.mjs');
  fs.writeFileSync(boom, `console.error('디스크가 가득 찼습니다'); process.exit(1);`);
  await assert.rejects(dailyBackupIsolated({ worker: boom }), /자동 백업 실패: 디스크가 가득 찼습니다/);
});
