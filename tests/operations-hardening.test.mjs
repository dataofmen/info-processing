import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { HERMETIC_GIT_ENV, isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

const repo = path.resolve(import.meta.dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-hard-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const envFor = (dir, extra = {}) => ({
  KNOWLEDGE_DIR: path.join(dir, 'knowledge'),
  ASSETS_DIR: path.join(dir, 'assets'),
  STATE_DIR: path.join(dir, 'state'),
  BACKUP_DIR: path.join(dir, 'backups'),
  INDEX_DB: path.join(dir, 'index.db'),
  BROWSER_PROFILE: path.join(dir, 'profile'),
  OLLAMA_URL: 'http://127.0.0.1:9',
  ...extra,
});
Object.assign(process.env, envFor(root));
for (const k of ['PIPELINE_ROLE', 'GIT_PUSH', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'QUEUE_DIR', 'VAULT_DIR']) delete process.env[k];

const { config } = await import('../src/config.ts');
const U = await import('../src/util.ts');
const Q = await import('../src/queue.ts');
const P = await import('../src/pipeline.ts');
const O = await import('../src/ops.ts');
const { doctor } = await import('../src/doctor.ts');
const { initKnowledge } = await import('../src/init.ts');
const { latestBackupSafe } = await import('../src/backup.ts');
const { buildIndexIsolated } = await import('../src/indexer.ts');
const { redistillStatus, resumeRedistill, redistillStatePath } = await import('../src/stages/redistill.ts');
const { explainStatus, explainStatePath, runExplain } = await import('../src/stages/explain.ts');
const { processedMessage } = await import('../src/notify-text.ts');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ago = 0) => new Date(Date.now() - ago).toISOString();
const write = (p, s) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const put = (id, over = {}) => {
  const it = { id, url: `https://e.com/${id}`, platform: 'web', status: 'done', origin: 'cli', attempts: 1, created_at: iso(), updated_at: iso(), ...over };
  write(path.join(config.queueDir, `${id}.json`), JSON.stringify(it));
  return it;
};
const reset = () => {
  for (const d of [config.stateDir, config.backupDir]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(config.queueDir, { recursive: true });
};
const backupAt = (ago) => write(path.join(config.backupDir, `info-state-${iso(ago).slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.tar.gz`), 'x');
/** fn이 도는 동안의 로그(텔레그램 설정이 없으면 알림은 "[알림]" 로그로 남는다) */
async function logs(fn) {
  const orig = console.error;
  const out = [];
  console.error = (...a) => out.push(a.join(' '));
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return out;
}
const alertsIn = (lines) => lines.filter((l) => l.includes('[알림]'));
const cli = (dir, args, extra = {}) => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: repo, encoding: 'utf8', env: { ...HERMETIC_GIT_ENV, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, ...envFor(dir), ...extra } });
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

initKnowledge();

// ---------- serve-1, 12 ----------
test('the daily message says what is stuck and what to do, whatever the age of the item', async () => {
  reset();
  backupAt(10 * DAY);
  for (let i = 0; i < 4; i++) put(`old-${i}`, { status: 'captured', created_at: iso(10 * DAY), updated_at: iso(10 * DAY) });
  put('bad');
  fs.writeFileSync(path.join(config.queueDir, 'bad.json'), '{"id": "ba');
  write(path.join(config.stateDir, 'schedule.json'), JSON.stringify({ 'process-noon': '2026-01-01' }));
  // 살아 있는 프로세스가 5시간째 쥔 잠금(부모 프로세스는 이 테스트보다 먼저 시작했다)
  const holder = spawn('/bin/sleep', ['60']);
  const lock = path.join(config.stateDir, 'pipeline.lock');
  fs.writeFileSync(lock, String(holder.pid));
  const origNow = Date.now;
  Date.now = () => origNow() + 5 * HOUR;
  let line, checks;
  try {
    [line] = alertsIn(await logs(() => P.healthCheck()));
    checks = await doctor();
  } finally {
    Date.now = origNow;
    holder.kill();
    fs.rmSync(lock, { force: true });
  }
  assert.match(line, /확인할 일 5가지/);
  assert.match(line, /4건이 하루 넘게 다음 단계로 넘어가지 못했습니다\(가장 오래된 것 10일째\)/);
  assert.match(line, /마지막 백업이 10일 전/);
  assert.match(line, /한 작업이 5시간째 끝나지 않아/);
  assert.match(line, /깨져 읽을 수 없습니다: bad\.json/);
  assert.match(line, /노트 작성 일정이 2026-01-01 뒤로/);
  assert.doesNotMatch(line, /이상 징후가 없습니다/);
  assert.match(line, new RegExp(`일일 상태 ${new Date().toLocaleDateString('sv')}`), 'the date is the local one');
  assert.equal(checks.find((c) => c.name === '잠금').level, 'warn');
  assert.equal(checks.find((c) => c.name === '깨진 대기열 파일').level, 'fail');
  assert.ok(fs.existsSync(path.join(config.queueDir, 'bad.json')), 'the unreadable file is left as it is');
});

test('the daily message stays quiet when nothing is wrong', async () => {
  reset();
  backupAt(HOUR);
  const [line] = alertsIn(await logs(() => P.healthCheck()));
  assert.match(line, /이상 징후가 없습니다/);
  assert.doesNotMatch(line, /확인할 일|확인하지 못한/);
});

test('unpushed commits are reported when automatic push is on', async () => {
  reset();
  const remote = path.join(root, 'k-remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(config.knowledgeDir, 'remote', 'add', 'origin', remote);
  git(config.knowledgeDir, 'push', '-q', '-u', 'origin', 'main');
  git(config.knowledgeDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'local only');
  config.gitPush = true;
  try {
    assert.ok((await O.serviceAlerts()).some((s) => /지식 저장소의 커밋 1개가 원격에 올라가지 않았습니다/.test(s)));
  } finally {
    config.gitPush = false;
    git(config.knowledgeDir, 'remote', 'remove', 'origin');
  }
});

// ---------- serve-2 ----------
test('low disk space is an alert, and a failed snapshot write does not stop the daily message', async () => {
  reset();
  backupAt(HOUR);
  const alerts = O.localAlerts([], () => ({ bavail: 100, bsize: 4096 }));
  assert.match(alerts.join('\n'), /디스크 여유 공간이 0\.0GB뿐/);
  fs.mkdirSync(path.join(config.stateDir, 'ops-latest.json', 'x'), { recursive: true }); // 저장이 실패한다
  assert.equal(alertsIn(await logs(() => P.healthCheck())).length, 1);
});

test('a failing slot, an unwritable schedule and a failing capture do not block later slots or repeat alerts', async () => {
  reset();
  const statePath = path.join(config.stateDir, 'sched-dir');
  fs.mkdirSync(path.join(statePath, 'x'), { recursive: true }); // 일정 기록을 쓸 수 없다
  const ran = [];
  let n = 0;
  const sched = P.createScheduler({
    slots: [
      ['boom', '08:00', async () => { ran.push('boom'); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }],
      ['after', '08:01', async () => void ran.push('after')],
    ],
    statePath,
    hasQueued: () => true,
    runCapture: async () => { throw new Error(`ENOSPC: no space left, open 'x.tmp-${1000 + n++}-abcdef12'`); },
    now: () => new Date(2026, 11, 24, 12, 0),
  });
  const out = await logs(async () => {
    for (let i = 0; i < 5; i++) assert.equal(await sched.tick(), true);
  });
  assert.deepEqual(ran, ['boom', 'after']);
  const sent = alertsIn(out);
  assert.equal(sent.length, 2, sent.join('\n'));
  assert.match(sent[0], /08:00 일정\(boom\)이 실패했습니다: 디스크가 가득 차/);
  assert.match(sent[1], /수집하지 못하고 있습니다/);
});

test('a stage that keeps failing for the same reason sends one alert', async () => {
  reset();
  const out = await logs(async () => {
    for (let i = 0; i < 3; i++) await P.runStage('capture', async () => { throw new Error(`cannot write tmp-${i}${i}${i}`); });
  });
  assert.equal(alertsIn(out).length, 1);
});

// ---------- serve-4 ----------
test('a remote that never answers does not block the caller, and the push is cut off and reported', async () => {
  const remote = path.join(root, 'hang.git');
  const work = path.join(root, 'hang');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  git(work, 'checkout', '-q', '-b', 'main');
  const hooks = path.join(root, 'hang-hooks');
  const seen = path.join(root, 'hang-seen');
  write(path.join(hooks, 'pre-push'), `#!/bin/sh\necho "$T3_ALLOW_PUSH $GIT_TERMINAL_PROMPT $$" > "${seen}"\nsleep 30\n`);
  fs.chmodSync(path.join(hooks, 'pre-push'), 0o755);
  git(work, 'config', 'core.hooksPath', hooks);
  git(work, 'config', 'push.autoSetupRemote', 'true');
  config.gitPush = true;
  try {
    write(path.join(work, 'a.md'), 'a');
    const out = await logs(async () => {
      const first = U.gitPush(work, 1500); // 커밋 전이라 보낼 것은 없지만 원격 확인까지는 간다
      const t = Date.now();
      assert.equal(U.gitCommit(work, 'one'), true);
      assert.ok(Date.now() - t < 1200, 'commit returned without waiting for the push');
      assert.equal(U.isPushing(work), true);
      await first;
    });
    assert.match(out.join('\n'), /push 실패\(다음 실행에서 재시도\): 원격 저장소가 2초 안에 응답하지 않아 중단/);
    assert.match(U.lastPushFailure(work), /응답하지 않아/);
    const [allow, prompt, pid] = fs.readFileSync(seen, 'utf8').trim().split(' ');
    assert.deepEqual([allow, prompt], ['1', '0']);
    await sleep(200);
    assert.throws(() => process.kill(Number(pid), 0), /ESRCH/, 'the stuck hook was killed too');
    fs.rmSync(path.join(hooks, 'pre-push'));
    await U.gitPush(work);
    assert.equal(U.lastPushFailure(work), undefined);
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'main'), 'one', 'the waiting commit went out with the next push');
  } finally {
    config.gitPush = false;
  }
});

test('push failure reasons never carry credentials from the remote URL', () => {
  assert.equal(U.gitFailureReason({ stderr: "fatal: unable to access 'https://me:s3cret@github.com/x.git/': timeout" }), "fatal: unable to access 'https://***@github.com/x.git/': timeout");
});

// ---------- serve-5 ----------
test('a damaged backup is refused before anything is changed', () => {
  const A = path.join(root, 'a');
  assert.equal(cli(A, ['init']).status, 0);
  write(path.join(A, 'state', 'schedule.json'), '{"reflect":"2026-12-01"}');
  const file = path.join(root, 'good.tar.gz');
  assert.equal(cli(A, ['backup', '--out', file]).status, 0);

  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 6] ^= 0xff; // gzip 검사값
  const crc = path.join(root, 'crc.tar.gz');
  fs.writeFileSync(crc, bytes);
  const B = path.join(root, 'b');
  const r = cli(B, ['restore', crc]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /백업 파일이 손상되었습니다/);
  assert.equal(fs.existsSync(path.join(B, 'state', 'schedule.json')), false);

  // 압축은 멀쩡하지만 안의 저장소 묶음이 깨진 백업
  const open = path.join(root, 'open');
  fs.mkdirSync(open);
  execFileSync('tar', ['-xzf', file, '-C', open]);
  const bundle = path.join(open, 'repos', 'knowledge.bundle');
  const b = fs.readFileSync(bundle);
  b.fill(0, b.length - 200, b.length - 100);
  fs.writeFileSync(bundle, b);
  const broken = path.join(root, 'broken.tar.gz');
  execFileSync('tar', ['-czf', broken, '-C', open, '.']);
  const r2 = cli(B, ['restore', broken]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /지식 저장소를 복원할 수 없어 아무것도 바꾸지 않았습니다/);
  assert.equal(fs.existsSync(path.join(B, 'state', 'schedule.json')), false);
  assert.deepEqual(fs.existsSync(B) ? fs.readdirSync(B).filter((f) => f.includes('restoring')) : [], []);

  // 저장소가 아예 없는 백업
  fs.rmSync(bundle);
  const m = JSON.parse(fs.readFileSync(path.join(open, 'manifest.json'), 'utf8'));
  m.repos.knowledge.bundled = false;
  fs.writeFileSync(path.join(open, 'manifest.json'), JSON.stringify(m));
  const none = path.join(root, 'none.tar.gz');
  execFileSync('tar', ['-czf', none, '-C', open, '.']);
  const r3 = cli(B, ['restore', none]);
  assert.equal(r3.status, 1);
  assert.match(r3.stderr, /지식 저장소가 복원되지 않았습니다/);
  assert.doesNotMatch(r3.stderr, /다음: npm run cli -- init/);

  const ok = cli(path.join(root, 'c'), ['restore', file]);
  assert.equal(ok.status, 0, ok.stderr);
});

test('a backup of a repository that cannot be read back is not kept', () => {
  const D = path.join(root, 'd');
  assert.equal(cli(D, ['init']).status, 0);
  // git이 만든 묶음을 뒤에서 망가뜨린다
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'git'), '#!/bin/sh\n/usr/bin/git "$@"; code=$?\nif [ "$1" = bundle ] && [ "$2" = create ]; then /usr/bin/truncate -s 300 "$4" 2>/dev/null || /bin/dd if=/dev/zero of="$4" bs=300 count=1 2>/dev/null; fi\nexit $code\n');
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const out = path.join(root, 'never.tar.gz');
  const r = cli(D, ['backup', '--out', out], { PATH: `${bin}:/usr/bin:/bin` });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /풀리지 않아 백업을 만들지 않았습니다/);
  assert.equal(fs.existsSync(out), false);
});

test('doctor fails when the queue points at originals the knowledge repo does not have', async () => {
  reset();
  put('gone', { raw: 'raw/2026/12/gone.raw.md' });
  assert.equal((await doctor()).find((c) => c.name === '원문 파일').level, 'fail');
});

test('originals the owner deleted in a commit are not reported as lost', async () => {
  reset();
  const id = { chosen: 'raw/2026/12/chosen.raw.md', lost: 'raw/2026/12/lost.raw.md' };
  for (const p of Object.values(id)) write(path.join(config.knowledgeDir, p), '---\ntype: raw\n---\n');
  const commit = (m) => git(config.knowledgeDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', m);
  git(config.knowledgeDir, 'add', 'raw');
  commit('capture');
  git(config.knowledgeDir, 'rm', '-q', id.chosen);
  commit('cleanup');
  put('chosen', { raw: id.chosen });
  assert.deepEqual(O.missingRaw(), []);
  assert.equal((await doctor()).find((c) => c.name === '원문 파일'), undefined);
  fs.rmSync(path.join(config.knowledgeDir, id.lost)); // 커밋 없이 사라진 파일
  put('lost', { raw: id.lost });
  assert.deepEqual(O.missingRaw().map((i) => i.id), ['lost']);
  assert.match(O.localAlerts().join('\n'), /원문 1건이 지식 저장소에 없습니다\(lost\)/);
});

// ---------- serve-7, 8 ----------
test('a corrupt halt file keeps the stage halted and the original is kept when retry clears it', async () => {
  reset();
  write(redistillStatePath(), '{"halted": {"reason": "x"');
  write(explainStatePath(), '');
  assert.match(redistillStatus().halted.reason, /깨져 멈춤 여부를 알 수 없음/);
  assert.match(explainStatus().halted.reason, /깨져/);
  const r = await runExplain({ limit: 1 });
  assert.equal(r.done + r.failedNow, 0);
  assert.equal(fs.readFileSync(redistillStatePath(), 'utf8'), '{"halted": {"reason": "x"', 'reading does not change the file');
  backupAt(HOUR);
  assert.match(alertsIn(await logs(() => P.healthCheck()))[0], /멈춰 있음\(상태 파일/);
  await logs(async () => assert.equal(resumeRedistill(), true));
  assert.equal(redistillStatus().halted, undefined);
  const kept = fs.readdirSync(config.stateDir).find((f) => f.startsWith('redistill.json.corrupt-'));
  assert.equal(fs.readFileSync(path.join(config.stateDir, kept), 'utf8'), '{"halted": {"reason": "x"');
});

test('a schedule file that breaks while running does not replay the day', async () => {
  reset();
  const statePath = path.join(config.stateDir, 'schedule.json');
  let n = 0;
  const now = () => new Date(2026, 11, 24, 12, 0);
  const sched = P.createScheduler({ slots: [['a', '08:00', async () => void n++]], statePath, hasQueued: () => false, runCapture: async () => {}, now });
  await sched.tick();
  fs.writeFileSync(statePath, '{"a": "2026-');
  await logs(() => sched.tick());
  assert.equal(n, 1);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).a, '2026-12-24');
});

// ---------- serve-13 ----------
test('slots already past today are not replayed after a restart, except an overdue backup', () => {
  reset();
  const statePath = path.join(config.stateDir, 'schedule.json');
  const slots = [['process-noon', '12:00'], ['backup', '05:00'], ['late', '23:00']].map(([k, at]) => [k, at, async () => {}]);
  const yesterday = { 'process-noon': '2026-12-23', backup: '2026-12-20', late: '2026-12-23' };
  write(statePath, JSON.stringify(yesterday));
  const now = new Date(2026, 11, 24, 21, 0);
  assert.deepEqual(P.initScheduleState(slots, statePath, now), { 'process-noon': '2026-12-24', backup: '2026-12-24', late: '2026-12-23' });
  assert.deepEqual(P.initScheduleState(slots, statePath, now, ['backup']), { 'process-noon': '2026-12-24', late: '2026-12-23' });
});

test('a slot put off by a busy lock or cut short by a restart runs after the restart, but only once', async () => {
  reset();
  const statePath = path.join(config.stateDir, 'schedule.json');
  const now = () => new Date(2026, 11, 24, 12, 5);
  const boot = async (fn) => {
    const slots = [['old', '05:00', async () => assert.fail('a slot missed while off is not replayed')], ['noon', '12:00', fn]];
    const sched = P.createScheduler({ slots, statePath, initial: P.initScheduleState(slots, statePath, now()), hasQueued: () => false, runCapture: async () => {}, now });
    await Promise.race([sched.tick(), new Promise((r) => setTimeout(r, 50))]);
  };
  const before = () => write(statePath, JSON.stringify({ old: '2026-12-23', noon: '2026-12-23' }));
  let runs = 0;
  const killed = async () => (runs++, new Promise(() => {}));
  const start = async (fn) => { // 12시 전에 켜져 있던 서버
    before();
    const sched = P.createScheduler({ slots: [['noon', '12:00', fn]], statePath, hasQueued: () => false, runCapture: async () => {}, now });
    await Promise.race([sched.tick(), new Promise((r) => setTimeout(r, 50))]);
  };
  await logs(async () => {
    await start(async () => ({ ran: false }));
    await boot(async () => void runs++);
    assert.equal(runs, 1, 'put off, then run');
    await boot(async () => void runs++);
    assert.equal(runs, 1, 'finished');
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), { old: '2026-12-24', noon: '2026-12-24' });

    runs = 0;
    await start(killed);
    await boot(killed);
    await boot(killed);
    assert.equal(runs, 2, 'a slot that keeps killing the server is left for tomorrow');
  });
});

test('looking for the last backup cannot freeze the caller', async () => {
  reset();
  assert.equal(await latestBackupSafe(), null);
  backupAt(3 * DAY);
  assert.equal(Math.round((Date.now() - (await latestBackupSafe()).at) / DAY), 3);
  const stuck = path.join(root, 'stuck-ls');
  write(stuck, '#!/bin/sh\nsleep 20\n');
  fs.chmodSync(stuck, 0o755);
  const t = Date.now();
  assert.equal(await latestBackupSafe(config.backupDir, { ls: stuck, timeoutMs: 200 }), 'blocked');
  assert.ok(Date.now() - t < 2000);
});

// ---------- serve-10 ----------
test('only one process is inside the lock at a time, with contention and with a stale lock', async () => {
  const dir = path.join(root, 'race');
  const inside = path.join(dir, 'inside');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const worker = path.join(root, 'race.mjs');
  write(worker, `
    import fs from 'node:fs';
    const { withLockStatus } = await import(${JSON.stringify(path.join(repo, 'src/util.ts'))});
    console.error = () => {};
    let got = 0, both = 0, threw = 0;
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      try {
        const r = await withLockStatus('race', async () => {
          try { fs.writeFileSync(${JSON.stringify(inside)}, '', { flag: 'wx' }); } catch { both++; return; }
          got++;
          if (got % 7 === 0) await new Promise((r) => setTimeout(r, 1));
          fs.rmSync(${JSON.stringify(inside)}, { force: true });
        });
      } catch { threw++; }
      // 가끔 죽은 프로세스의 잠금을 남긴다
      if (Math.random() < 0.02) { try { fs.writeFileSync(${JSON.stringify(path.join(dir, 'state', 'race.lock'))}, '999999', { flag: 'wx' }); } catch {} }
    }
    console.log(JSON.stringify({ got, both, threw }));
  `);
  const runs = await Promise.all(
    [0, 1, 2, 3].map(() => new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [worker], { env: { ...process.env, ...envFor(dir) } });
      let out = '', err = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (err += d));
      c.on('close', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(err || out)); } });
    })),
  );
  const sum = (k) => runs.reduce((a, r) => a + r[k], 0);
  assert.ok(sum('got') > 50, JSON.stringify(runs));
  assert.equal(sum('both'), 0, JSON.stringify(runs));
  assert.equal(sum('threw'), 0, JSON.stringify(runs));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'state')).filter((f) => /\.stale-|\.lock\.\d/.test(f)), [], 'no helper files are left behind');
});

test('an empty lock file blocks only while it is fresh, and a lock taken over by someone else is not removed', async () => {
  reset();
  const lock = path.join(config.stateDir, 'x.lock');
  fs.writeFileSync(lock, '');
  await logs(async () => {
    assert.deepEqual(await U.withLockStatus('x', async () => 1), { ran: false });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    assert.deepEqual(await U.withLockStatus('x', async () => 1), { ran: true, value: 1 });
    await U.withLockStatus('x', async () => {
      fs.rmSync(lock);
      fs.writeFileSync(lock, '12345');
    });
  });
  assert.equal(fs.readFileSync(lock, 'utf8'), '12345');
});

// ---------- serve-11 ----------
test('the isolated index build keeps the caller responsive and writes the same index', async () => {
  let ticks = 0;
  const t = setInterval(() => ticks++, 10);
  const r = await buildIndexIsolated();
  clearInterval(t);
  assert.ok(r.docs >= 1);
  assert.ok(ticks >= 5, `${ticks} ticks`);
  assert.ok(fs.existsSync(config.indexDb));
  const bad = path.join(root, 'bad-worker.mjs');
  write(bad, 'process.exit(3)');
  await assert.rejects(buildIndexIsolated({ worker: bad }), /종료 코드 3/);
});

// ---------- serve-6, 9, 13: 실제 serve ----------
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
function startServe(dir, extra) {
  const child = spawn(process.execPath, ['src/cli.ts', 'serve'], { cwd: repo, env: { ...HERMETIC_GIT_ENV, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, ...envFor(dir), PIPELINE_ROLE: 'production', MCP_TOKEN: 't'.repeat(24), ...extra } });
  const s = { child, out: '' };
  child.stderr.on('data', (d) => (s.out += d));
  s.exited = new Promise((r) => child.on('exit', r));
  s.until = async (re, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!re.test(s.out)) {
      if (Date.now() > end) throw new Error(`${re} 없음:\n${s.out}`);
      await sleep(30);
    }
  };
  return s;
}

test('serve opens the web UI before indexing, skips past slots and catches up an overdue backup', async () => {
  const dir = path.join(root, 'srv');
  const stuck = http.createServer(() => {}); // 연결만 받고 답하지 않는 Ollama
  await new Promise((r) => stuck.listen(0, '127.0.0.1', r));
  const [web, mcp] = [await freePort(), await freePort()];
  const today = new Date().toLocaleDateString('sv');
  write(path.join(dir, 'state', 'schedule.json'), JSON.stringify({ health: '2026-01-01', reflect: '2026-01-01', 'process-night': '2026-01-01' }));
  const s = startServe(dir, { WEB_PORT: String(web), MCP_PORT: String(mcp), OLLAMA_URL: `http://127.0.0.1:${stuck.address().port}` });
  try {
    await s.until(/웹 UI http/);
    await s.until(/MCP\(HTTP\) http/);
    assert.equal((await fetch(`http://127.0.0.1:${web}/topics`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status)) > 0, true);
    assert.doesNotMatch(s.out, /색인 완료/);
    await sleep(500);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state', 'schedule.json'), 'utf8')).health, new Date().getHours() >= 8 ? today : '2026-01-01');
    // 임베딩을 끊으면 색인이 끝나고 첫 tick이 돈다
    stuck.closeAllConnections();
    stuck.close();
    await s.until(/색인 완료/);
    if (new Date().getHours() >= 5) await s.until(/자동 백업: /);
    await sleep(300);
    assert.doesNotMatch(s.out, /일정 실행: (?!backup)/);
  } finally {
    s.child.kill('SIGKILL');
    stuck.closeAllConnections();
    stuck.close();
  }
});

test('a taken port is explained: no MCP but the service goes on; no web UI and it stops with one alert', async () => {
  const dir = path.join(root, 'ports');
  const taken = net.createServer();
  await new Promise((r) => taken.listen(0, '127.0.0.1', r));
  const busy = String(taken.address().port);
  try {
    const a = startServe(dir, { WEB_PORT: String(await freePort()), MCP_PORT: busy });
    try {
      await a.until(/\[알림\].*AI 연결\(MCP\)을 열지 못했습니다/);
      await a.until(/색인 완료/);
      assert.equal(a.child.exitCode, null);
      assert.doesNotMatch(a.out, /MCP\(HTTP\) http/);
    } finally {
      a.child.kill('SIGKILL');
      await a.exited;
    }
    const env = { WEB_PORT: busy, MCP_PORT: String(await freePort()) };
    const b = startServe(dir, env);
    assert.equal(await b.exited, 1);
    assert.match(b.out, new RegExp(`\\[알림\\].*서비스를 시작하지 못했습니다.*포트 ${busy}번`));
    assert.doesNotMatch(b.out, /웹 UI http:/);
    const c = startServe(dir, env);
    assert.equal(await c.exited, 1);
    assert.doesNotMatch(c.out, /\[알림\]/, 'launchd restarts every 30 seconds; the alert is not repeated');
  } finally {
    taken.close();
  }
});

// ---------- 앞선 수정의 후속 ----------
test('retry recaptures items whose original file is gone', () => {
  const dir = path.join(root, 'retry');
  assert.equal(cli(dir, ['init']).status, 0);
  const item = (id, over) => write(path.join(dir, 'state', 'queue', `${id}.json`), JSON.stringify({ id, url: `https://e.com/${id}`, platform: 'web', status: 'failed', origin: 'cli', attempts: 2, tier: 'deep', error: 'x', created_at: iso(), updated_at: iso(), ...over }));
  item('gone', { raw: 'raw/2026/12/gone.raw.md' });
  item('kept', { raw: 'raw/2026/12/kept.raw.md', outage_alerted: true });
  write(path.join(dir, 'knowledge', 'raw/2026/12/kept.raw.md'), '---\ntype: raw\n---\n');
  assert.equal(cli(dir, ['retry']).status, 0);
  const read = (id) => JSON.parse(fs.readFileSync(path.join(dir, 'state', 'queue', `${id}.json`), 'utf8'));
  assert.deepEqual([read('gone').status, read('gone').raw, read('gone').attempts, read('gone').tier], ['queued', undefined, 0, undefined]);
  assert.deepEqual([read('kept').status, read('kept').raw, read('kept').outage_alerted], ['captured', 'raw/2026/12/kept.raw.md', undefined]);
});

test('held items are told apart: usage limit, model outage, site login', async () => {
  reset();
  put('l1', { status: 'waiting', waiting_stage: 'queued', platform: 'x', error: 'login' });
  put('l2', { status: 'waiting', waiting_stage: 'captured', platform: 'x', error: '모델 연결 문제(사용량 제한 아님): …' });
  put('l3', { status: 'waiting', waiting_stage: 'triaged', platform: 'x', error: 'usage limit' });
  const m = O.opsMetrics(3);
  assert.deepEqual(m.hold, { outage: 1, login: 1, limit: 1 });
  const text = m.suggestions.join('\n');
  assert.match(text, /x: 최근 3건 중 실패 0건 · 보류 3건\(모델 연결 문제.* 1건 · 사이트 로그인 필요 1건 · 모델 사용량 제한 1건\)/);
  assert.match(text, /npm run login/);
  assert.equal(m.alerts.length, 2, 'a usage limit resolves by itself and is not an alert');
});

test('the failure notice claims the original is saved only when told so', () => {
  const s = { title: 't' };
  const links = { web: 'https://w', id: 'i' };
  const text = (rawSaved) => processedMessage(s, { kind: 'failed', error: 'e', rawSaved }, links);
  assert.match(text(true).text, /원문은 저장돼 있습니다/);
  assert.doesNotMatch(text(undefined).text, /저장돼/);
  assert.match(text(false).text, /다시 수집해야 합니다/);
  assert.ok(!text(false).entities.some((e) => e.url.endsWith('.raw')));
});
