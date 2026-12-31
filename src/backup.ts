/**
 * 옮기기: git에 없는 운영 상태와 knowledge 저장소를 파일 하나로 묶고 다른 기기에서 푼다.
 *
 * 묶는 것: 대기열, 대화 지식 후보, 관계 후보, 업로드 파일, 일정 기록, knowledge(git bundle), assets(--with-assets)
 * 묶지 않는 것: .env(비밀값), 브라우저 로그인 프로필(새 기기에서 npm run login), index.db(재색인으로 복원), 잠금
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { config } from './config.ts';
import { candidateDir } from './conversation-knowledge.ts';
import { relationDir } from './relations.ts';
import { ensureDir, gitFailureReason, readJson, repoInfo, writeJson, type RepoInfo } from './util.ts';

const FORMAT = 1;

type Manifest = {
  format: number;
  created_at: string;
  state: string[];
  repos: Record<string, RepoInfo & { bundled: boolean }>;
};

/** 백업 안 이름 → 이 기기의 경로 */
function stateEntries(): Record<string, string> {
  return {
    queue: config.queueDir,
    'conversation-candidates': candidateDir(),
    'relation-candidates': relationDir(),
    uploads: config.uploadsDir,
    'schedule.json': path.join(config.stateDir, 'schedule.json'),
    'telegram-offset.json': path.join(config.stateDir, 'telegram-offset.json'),
    'redistill.json': path.join(config.stateDir, 'redistill.json'),
    'explain.json': path.join(config.stateDir, 'explain.json'),
  };
}

const repoDirs = (): Record<string, string> => ({ knowledge: config.knowledgeDir, assets: config.assetsDir });

const run = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** gzip 전체를 풀어 검사값을 대조한다. macOS의 tar는 검사값이 틀려도 성공으로 끝난다 */
function checkGzip(file: string) {
  try {
    run('gzip', ['-t', file]);
  } catch (e: any) {
    throw new Error(`백업 파일이 손상되었습니다: ${path.basename(file)} (${gitFailureReason(e)})`);
  }
}

/** 원격에 접속해야 할 때 계정을 물으며 멈추지 않게 한다 */
const clone = (from: string, to: string, bare = false) =>
  execFileSync('git', ['clone', '-q', ...(bare ? ['--bare'] : []), from, to], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

const isEmptyDir = (p: string) => !fs.existsSync(p) || fs.readdirSync(p).filter((f) => f !== '.DS_Store').length === 0;

export function backup(opts: { out?: string; withAssets?: boolean } = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const out = path.resolve(opts.out || path.join(config.backupDir, `info-state-${stamp}.tar.gz`));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'info-backup-'));
  const warnings: string[] = [];
  try {
    const state: string[] = [];
    for (const [name, src] of Object.entries(stateEntries())) {
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(tmp, 'state', name), { recursive: true });
      state.push(name);
    }
    const repos: Manifest['repos'] = {};
    for (const [name, dir] of Object.entries(repoDirs())) {
      const info = repoInfo(dir);
      const want = name === 'knowledge' || opts.withAssets;
      const bundled = !!(want && info.git && info.head);
      if (bundled) {
        ensureDir(path.join(tmp, 'repos'));
        const bundle = path.join(tmp, 'repos', `${name}.bundle`);
        run('git', ['bundle', 'create', '-q', bundle, '--all'], dir);
        // 실제로 풀리는지 확인한다. assets는 커서 묶음의 머리말과 필요한 커밋만 본다
        const probe = path.join(tmp, 'probe.git');
        try {
          if (name === 'knowledge') clone(bundle, probe, true);
          else run('git', ['bundle', 'verify', '-q', bundle], dir);
        } catch (e: any) {
          throw new Error(`${name} 저장소를 묶은 파일이 풀리지 않아 백업을 만들지 않았습니다: ${gitFailureReason(e)}`);
        } finally {
          fs.rmSync(probe, { recursive: true, force: true });
        }
      }
      repos[name] = { ...info, bundled };
      if (info.dirty) warnings.push(`${name}: 커밋 안 된 파일 ${info.dirty}개는 백업에 들어가지 않습니다`);
      if (want && info.git && !info.head) warnings.push(`${name}: 아직 커밋이 없어 백업할 내용이 없습니다`);
      else if (!bundled && info.git && !info.remote) warnings.push(`${name}: 백업에도 없고 원격 저장소도 없습니다(--with-assets 또는 scripts/connect-github.sh)`);
      if (!bundled && info.ahead) warnings.push(`${name}: push 안 된 커밋 ${info.ahead}개가 원격에 없습니다`);
    }
    const manifest: Manifest = { format: FORMAT, created_at: new Date().toISOString(), state, repos };
    writeJson(path.join(tmp, 'manifest.json'), manifest);
    ensureDir(path.dirname(out));
    // 다 쓴 뒤에 이름을 바꾼다. 중간에 끊긴 파일이 온전한 백업으로 보이지 않게
    const partial = out + PARTIAL;
    try {
      run('tar', ['-czf', partial, '-C', tmp, '.']);
      checkGzip(partial);
      fs.chmodSync(partial, 0o600); // 메모·대화 후보가 들어 있다
      fs.renameSync(partial, out);
    } catch (e) {
      fs.rmSync(partial, { force: true });
      throw e;
    }
    return { out, manifest, warnings };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const AUTO = /^info-state-\d{8}-\d{6}\.tar\.gz$/;
const PARTIAL = '.partial';

/** 자동 백업 파일(info-state-YYYYMMDD-HHMMSS.tar.gz)을 최근 것부터 keep개만 남긴다. 다른 파일은 건드리지 않는다 */
export function pruneBackups(dir: string, keep: number): string[] {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir);
  const old = files.filter((f) => AUTO.test(f)).sort().reverse().slice(keep);
  // 끊긴 자동 백업이 남긴 쓰다 만 파일도 치운다(백업은 잠금 안에서 하나씩만 돈다)
  const stale = files.filter((f) => f.endsWith(PARTIAL) && AUTO.test(f.slice(0, -PARTIAL.length)));
  for (const f of [...old, ...stale]) fs.rmSync(path.join(dir, f), { force: true });
  return old;
}

/** 가장 최근 자동 백업(없으면 null) */
export function latestBackup(dir = config.backupDir): { file: string; at: Date } | null {
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).filter((x) => AUTO.test(x)).sort().pop();
  return f ? { file: path.join(dir, f), at: fs.statSync(path.join(dir, f)).mtime } : null;
}

/** 백업 파일 이름의 시각(UTC) */
const stampOf = (f: string) => new Date(f.replace(/^info-state-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\..+$/, '$1-$2-$3T$4:$5:$6Z'));

/**
 * 상주 프로세스(serve)용 latestBackup. 폴더 목록을 다른 프로세스에서 읽고 제한 시간을 둔다.
 * macOS 접근 허용 창이 떠 있으면 폴더를 읽는 것만으로도 부른 프로세스가 멈춘다. 폴더를 열지 못하면 'blocked'
 */
export function latestBackupSafe(dir = config.backupDir, opts: { timeoutMs?: number; ls?: string } = {}): Promise<{ file: string; at: Date } | null | 'blocked'> {
  return new Promise((resolve) => {
    const child = execFile(opts.ls || '/bin/ls', ['-1', dir], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      clearTimeout(timer);
      if (err) return resolve(/No such file/i.test(stderr) ? null : 'blocked');
      const f = stdout.split('\n').filter((x) => AUTO.test(x)).sort().pop();
      resolve(f ? { file: path.join(dir, f), at: stampOf(f) } : null);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve('blocked');
    }, opts.timeoutMs ?? 10_000);
  });
}

/** 일정용: 새로 하나 만들고 오래된 것을 지운다 */
export function dailyBackup() {
  const r = backup();
  return { ...r, removed: pruneBackups(config.backupDir, config.backupKeep) };
}

export type DailyBackupResult = { out: string; removed: string[]; warnings: string[] };

/**
 * 상주 프로세스(serve)용: dailyBackup을 따로 띄운 프로세스에서 돌리고 제한 시간을 둔다.
 * 백업은 동기 호출이라, 백업 폴더가 막히면 부른 프로세스가 통째로 멈춘다.
 * (2026-11-29: iCloud Drive 폴더에 처음 쓸 때 macOS 접근 허용 창이 떠서, 누를 때까지 웹·MCP·일정이 12시간 넘게 멈췄다)
 */
export function dailyBackupIsolated(opts: { timeoutMs?: number; worker?: string; env?: NodeJS.ProcessEnv } = {}): Promise<DailyBackupResult> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const worker = opts.worker || path.join(import.meta.dirname, 'backup-worker.ts');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker], { env: opts.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    // 멈춘 프로세스가 죽는 것을 기다리지 않고 바로 돌려준다
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      const min = Math.round(timeoutMs / 6000) / 10;
      reject(new Error(`자동 백업이 ${min}분 안에 끝나지 않아 중단했습니다. 백업 폴더 접근이 막혔을 수 있습니다(${config.backupDir}). 이 기기 화면에 node의 폴더 접근 허용 창이 떠 있으면 허용하세요`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`자동 백업 실패: ${err.trim().split('\n').filter(Boolean).join(' · ').slice(0, 300) || `종료 코드 ${code}`}`));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error('자동 백업 결과를 읽지 못했습니다'));
      }
    });
  });
}

export function restore(file: string, opts: { force?: boolean } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'info-restore-'));
  const done: string[] = [];
  const skipped: string[] = [];
  const cloned: { dir: string; ready: string; note: string }[] = [];
  try {
    const resolved = path.resolve(file);
    checkGzip(resolved);
    const listing = run('tar', ['-tzf', resolved]);
    for (const rawEntry of listing.split('\n')) {
      const entry = rawEntry.replace(/\r$/, '');
      if (!entry) continue;
      if (entry.startsWith('/') || entry.startsWith('\\') || entry.split(/[\\/]/).includes('..')) {
        throw new Error('안전하지 않은 백업 경로가 포함되어 있습니다');
      }
    }
    run('tar', ['-xzf', resolved, '-C', tmp]);
    const manifest = readJson<Manifest | null>(path.join(tmp, 'manifest.json'), null);
    if (!manifest || manifest.format !== FORMAT || !Array.isArray(manifest.state)) throw new Error('info-processing 백업 파일이 아닙니다(manifest 없음 또는 형식 다름)');

    // 덮어쓰기 전에 전부 확인한다. 일부만 풀린 상태를 남기지 않는다.
    const entries = stateEntries();
    const conflicts = manifest.state.filter((n) => Object.hasOwn(entries, n) && n !== 'uploads' && fs.existsSync(entries[n]) && (n.endsWith('.json') || !isEmptyDir(entries[n])));
    if (conflicts.length && !opts.force) throw new Error(`이미 상태가 있습니다: ${conflicts.join(', ')}. 이 기기의 상태를 버리려면 --force`);

    // 저장소를 먼저 옆 폴더에 풀어 본다. 지식 저장소를 받지 못하면 상태를 바꾸기 전에 멈춘다
    for (const [name, dir] of Object.entries(repoDirs())) {
      const info = manifest.repos[name];
      const bundle = path.join(tmp, 'repos', `${name}.bundle`);
      if (fs.existsSync(path.join(dir, '.git'))) {
        skipped.push(`${name}: 이미 있어서 건드리지 않음 (${dir})`);
        continue;
      }
      if (!isEmptyDir(dir)) {
        skipped.push(`${name}: 폴더가 비어 있지 않아 건드리지 않음 (${dir})`);
        continue;
      }
      const ready = `${dir}.restoring-${process.pid}`;
      const failures: string[] = [];
      const attempt = (from: string) => {
        fs.rmSync(ready, { recursive: true, force: true });
        ensureDir(path.dirname(ready));
        try {
          clone(from, ready);
          return true;
        } catch (e: any) {
          fs.rmSync(ready, { recursive: true, force: true });
          failures.push(gitFailureReason(e));
          return false;
        }
      };
      if ((info?.bundled || fs.existsSync(bundle)) && attempt(bundle)) {
        if (info?.remote) run('git', ['remote', 'set-url', 'origin', info.remote], ready);
        else run('git', ['remote', 'remove', 'origin'], ready);
        cloned.push({ dir, ready, note: `${name} (백업에서${info?.remote ? `, 원격 ${info.remote}` : ''})` });
      } else if (info?.remote && attempt(info.remote)) {
        cloned.push({ dir, ready, note: `${name} (원격 ${info.remote}에서${failures.length ? `. 백업에 든 사본은 읽지 못함: ${failures[0]}` : ''})` });
      } else if (!failures.length) skipped.push(`${name}: 백업에도 원격에도 없음`);
      else if (name === 'knowledge') throw new Error(`지식 저장소를 복원할 수 없어 아무것도 바꾸지 않았습니다: ${failures.join(' / ')}. 다른 날짜의 백업으로 다시 시도하세요`);
      else skipped.push(`${name}: 받기 실패 — ${failures.join(' / ')}`);
    }

    for (const name of manifest.state) {
      if (!Object.hasOwn(entries, name)) continue;
      const src = path.join(tmp, 'state', name);
      const dest = entries[name];
      if (!dest || !fs.existsSync(src)) continue;
      if (name !== 'uploads' && fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      ensureDir(path.dirname(dest));
      fs.cpSync(src, dest, { recursive: true });
      done.push(name);
    }

    // 업로드 파일은 대기열에 절대 경로로 적혀 있다. 이 기기의 경로로 바꾼다.
    if (fs.existsSync(config.queueDir)) {
      for (const f of fs.readdirSync(config.queueDir).filter((x) => x.endsWith('.json'))) {
        const p = path.join(config.queueDir, f);
        const item = readJson<any>(p, null);
        if (!item?.file) continue;
        const local = path.join(config.uploadsDir, path.basename(item.file));
        if (local !== item.file && fs.existsSync(local)) writeJson(p, { ...item, file: local });
      }
    }

    for (const c of cloned) {
      fs.rmSync(c.dir, { recursive: true, force: true }); // 비어 있는 폴더(.DS_Store만 있을 수 있다)
      fs.renameSync(c.ready, c.dir);
      done.push(c.note);
    }
    return { manifest, done, skipped, knowledge: fs.existsSync(path.join(config.knowledgeDir, '.git')) };
  } finally {
    for (const c of cloned) fs.rmSync(c.ready, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
