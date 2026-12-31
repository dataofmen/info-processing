import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import YAML from 'yaml';
import { config, kpath } from './config.ts';

export const now = () => new Date().toISOString();
export const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

const TRACKING = /^(utm_|fbclid|gclid|igshid|mc_|ref_src|ref_url|trk|rcm|lipi|mibextid)/i;
/** s·t·si는 게시판에서 글 번호로도 쓰므로 공유 표시나 재생 위치로 쓰는 것이 분명한 사이트에서만 지운다 */
const SITE_TRACKING: [host: RegExp, params: RegExp][] = [
  [/(^|\.)(x|twitter)\.com$/, /^(s|t)$/i],
  [/(^|\.)(youtube\.com|youtu\.be)$/, /^(t|si)$/i],
  [/(^|\.)(spotify|soundcloud)\.com$/, /^si$/i],
];

function withoutTracking(input: string): URL {
  const u = new URL(input.trim());
  u.hash = '';
  const site = SITE_TRACKING.find(([host]) => host.test(u.hostname))?.[1];
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k) || site?.test(k)) u.searchParams.delete(k);
  return u;
}

/** 추적 값만 뺀 주소. 호스트는 그대로 두므로 열린다(원문의 source로 적는다) */
export const cleanUrl = (input: string): string => withoutTracking(input).toString();

/** 중복 판정용 주소. www.·m.을 떼므로 열리지 않는 사이트가 있다. 접속에는 쓰지 않는다 */
export function normalizeUrl(input: string): string {
  const u = withoutTracking(input);
  u.hostname = u.hostname.replace(/^(www\.|mobile\.|m\.)/, '');
  if (u.hostname === 'twitter.com') u.hostname = 'x.com';
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.toString();
}

export function platformOf(url: string): string {
  const h = new URL(url).hostname;
  if (/(^|\.)x\.com$|twitter\.com$/.test(h)) return 'x';
  if (/linkedin\.com$/.test(h)) return 'linkedin';
  if (/threads\.(net|com)$/.test(h)) return 'threads';
  if (/\.pdf$/i.test(new URL(url).pathname)) return 'pdf';
  return 'web';
}

export const hash = (s: string, n = 8) => crypto.createHash('sha256').update(s).digest('hex').slice(0, n);

export function makeId(url: string, platform: string, date = new Date()): string {
  const d = date.toISOString().slice(0, 10).replace(/-/g, '');
  return `${d}-${platform}-${hash(url)}`;
}

const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });

/** 길이 상한은 .slice(0, max)와 같되, 이모지처럼 여러 단위로 된 글자는 쪼개지 않고 통째로 뺀다 */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  const at = graphemes.segment(s).containing(max)?.index;
  // 첫 글자 하나가 상한보다 길면 코드 포인트 단위로라도 자른다
  return at ? s.slice(0, at) : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

/** 제목으로 파일 이름을 만든다. 점으로 시작하는 이름은 숨김 파일이 되어 walk·색인이 보지 못하므로 앞의 점도 뺀다 */
export function slugify(s: string, max = 60): string {
  return cutText(
    s
      .normalize('NFC')
      .replace(/[\\/:*?"<>|#^[\]{}\p{Cc}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[ .]+/, '')
      .trim(),
    max,
  )
    .trim()
    .replace(/[ .]+$/, '');
}

/** 위키링크 표시 이름: ] 가 들어가면 링크가 일찍 끝나 깨지므로 [ ] | 와 줄바꿈을 뺀다 */
export const wikiAlias = (s: unknown, max = 60) =>
  cutText(String(s ?? '').replace(/[\[\]|]/g, '').replace(/\s+/g, ' ').trim(), max);

export function ensureDir(p: string) {
  fs.mkdirSync(p, { recursive: true });
}

export function writeFile(p: string, content: string) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, p);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** corrupt: 파일은 있는데 JSON 객체로 읽을 수 없음. 파일이 없으면 깨진 것이 아니다 */
export type StateFile<T> = { value: Partial<T>; corrupt: boolean };

/** 없는 파일과 깨진 파일을 구별해 읽는다. 깨진 파일을 기본값으로 읽으면 멈춤 표시 같은 안전장치가 말없이 풀린다 */
export function readStateFile<T extends object>(p: string): StateFile<T> {
  let text: string;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e: any) {
    return { value: {}, corrupt: e.code !== 'ENOENT' };
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { value: v, corrupt: false };
  } catch {}
  return { value: {}, corrupt: true };
}

/** 깨진 상태 파일을 새 내용으로 바꾸기 전에 원본을 옆에 남긴다. 남긴 파일 이름을 돌려준다(깨지지 않았으면 undefined) */
export function keepCorrupt(p: string): string | undefined {
  if (!readStateFile(p).corrupt || !fs.existsSync(p)) return undefined;
  const to = `${p}.corrupt-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
  fs.copyFileSync(p, to);
  log(`읽을 수 없는 상태 파일을 따로 남겼습니다: ${to}`);
  return to;
}

export const writeJson = (p: string, v: unknown) => writeFile(p, JSON.stringify(v, null, 2) + '\n');

/** 서버가 포트를 열지 못한 이유와 할 일 */
export function listenFailure(what: string, port: number, envName: string, e: NodeJS.ErrnoException): string {
  return e.code === 'EADDRINUSE'
    ? `${what} 포트 ${port}번을 다른 프로그램이 이미 쓰고 있습니다. → lsof -nP -iTCP:${port} -sTCP:LISTEN 으로 어떤 프로그램인지 확인해 끄거나, .env의 ${envName}를 다른 번호로 바꾼 뒤 서비스를 다시 시작하세요`
    : `${what} 포트 ${port}번을 열지 못했습니다: ${e.message}`;
}

/** launchd가 O_APPEND로 연 로그를 inode를 유지한 채 비운다(rename하면 계속 이전 파일에 쓴다). */
export function rotateLog(filePath: string, opts: { maxBytes?: number; keep?: number } = {}): boolean {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes! > 0 ? Math.floor(opts.maxBytes!) : config.log.maxBytes;
  const keep = Math.max(1, Math.floor(Number.isFinite(opts.keep) && opts.keep! >= 1 ? opts.keep! : config.log.keep));
  if (!fs.existsSync(filePath)) return false;
  if (fs.statSync(filePath).size < maxBytes) return false;
  fs.rmSync(`${filePath}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) {
    const src = `${filePath}.${i}`;
    if (fs.existsSync(src)) fs.renameSync(src, `${filePath}.${i + 1}`);
  }
  fs.copyFileSync(filePath, `${filePath}.1`);
  fs.truncateSync(filePath, 0);
  return true;
}

export type Doc = { data: Record<string, any>; body: string };

export function parseDoc(text: string): Doc {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: text };
  let data: Record<string, any> = {};
  try {
    data = YAML.parse(m[1]) || {};
  } catch {
    data = {};
  }
  return { data, body: m[2] };
}

export function stringifyDoc(data: Record<string, any>, body: string): string {
  const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  return `---\n${YAML.stringify(clean, { lineWidth: 0 }).trimEnd()}\n---\n\n${body.trim()}\n`;
}

export const readDoc = (p: string): Doc => parseDoc(fs.readFileSync(p, 'utf8'));

export function walk(dir: string, ext = '.md'): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, ext));
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

function processStart(pid: number): number | null {
  try {
    const s = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  } catch {
    return null;
  }
}

/** 잠금을 쓴 프로세스가 아직 살아 있는가. 재부팅 뒤 같은 PID를 받은 다른 프로세스는 잠금 파일보다 나중에 시작했다. */
export function lockHeld(lock: string, pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const started = processStart(pid);
  const st = fs.statSync(lock, { throwIfNoEntry: false });
  return !!st && !(started && started > st.mtimeMs + 1000);
}

/** 파이프라인 잠금이 이보다 오래 잡혀 있으면 멈춘 것으로 본다. 가장 긴 단계(재증류 90분과 뒤따르는 reflect)보다 길다 */
export const LOCK_LONG_MS = 3 * 60 * 60_000;

export type LockInfo = { pid: number; held: boolean; ageMs: number };

/** 지금 잡힌 잠금. 없으면 null */
export function lockInfo(name = 'pipeline'): LockInfo | null {
  const lock = path.join(config.stateDir, `${name}.lock`);
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    return { pid, held: lockHeld(lock, pid), ageMs: Date.now() - fs.statSync(lock).mtimeMs };
  } catch {
    return null;
  }
}

/** PID를 읽을 수 없는 잠금은 정전으로 내용이 비었을 수 있다. 이만큼 지난 뒤에만 남은 잠금으로 본다 */
const LOCK_UNREADABLE_MS = 10_000;
const sameFile = (a: fs.Stats | undefined, b: fs.Stats | undefined) => !!a && !!b && a.ino === b.ino && a.mtimeMs === b.mtimeMs;

/**
 * 잠금을 잡고 그 파일의 정보를 돌려준다. 다른 쪽이 쥐고 있으면 그 PID를 돌려준다.
 * PID를 다 적은 임시 파일을 link로 한 번에 옮겨, 다른 쪽이 내용이 빈 잠금을 보는 순간이 없다.
 */
function acquireLock(name: string, lock: string): fs.Stats | number {
  const mine = `${lock}.${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(mine, String(process.pid));
  try {
    for (let i = 0; i < 100; i++) {
      try {
        fs.linkSync(mine, lock);
        return fs.statSync(mine);
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
      }
      const seen = fs.statSync(lock, { throwIfNoEntry: false });
      if (!seen) continue; // 방금 풀렸다
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(lock, 'utf8')) || 0;
      } catch (e: any) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      if (pid ? lockHeld(lock, pid) : Date.now() - seen.mtimeMs < LOCK_UNREADABLE_MS) return pid;
      if (dropStaleLock(lock, seen)) log(`남은 잠금 정리(${name}, pid ${pid || '알 수 없음'})`);
    }
    return 0;
  } finally {
    fs.rmSync(mine, { force: true });
  }
}

/** 주인이 없는 잠금을 치운다. 여럿이 함께 발견해도 표시 파일을 먼저 만든 하나만 지우므로, 그 사이 새로 잡힌 잠금은 지워지지 않는다 */
function dropStaleLock(lock: string, seen: fs.Stats): boolean {
  const claim = `${lock}.stale-${seen.ino}`;
  try {
    fs.linkSync(lock, claim);
  } catch (e: any) {
    if (e.code === 'ENOENT') return false;
    if (e.code !== 'EEXIST') throw e;
    // 치우던 프로세스가 도중에 죽었으면 표시가 남는다
    const old = fs.statSync(claim, { throwIfNoEntry: false });
    if (old && Date.now() - old.ctimeMs > LOCK_UNREADABLE_MS) fs.rmSync(claim, { force: true });
    return false;
  }
  try {
    if (!sameFile(fs.statSync(claim), seen)) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

export type LockResult<T> = { ran: true; value: T } | { ran: false };

/** 파이프라인 전역 잠금. 잠금이 이미 잡혀 있으면 `{ ran: false }`를 돌려준다. */
export async function withLockStatus<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T>> {
  const lock = path.join(config.stateDir, `${name}.lock`);
  ensureDir(path.dirname(lock));
  const mine = acquireLock(name, lock);
  if (typeof mine === 'number') {
    log(`잠금 사용 중(${name}, pid ${mine || '확인 중'}) — 건너뜀`);
    return { ran: false };
  }
  try {
    return { ran: true, value: await fn() };
  } finally {
    // 내가 잡은 잠금일 때만 푼다
    if (sameFile(fs.statSync(lock, { throwIfNoEntry: false }), mine)) fs.rmSync(lock, { force: true });
  }
}

/** 파이프라인 전역 잠금. 한 번에 하나만 쓴다. */
export async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const r = await withLockStatus(name, fn);
  return r.ran ? r.value : undefined;
}

// ---------- git ----------
function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env });
}

/**
 * 파이프라인의 자동 push. GIT_PUSH=1이 소유자의 승인이므로 전역 gated-ship pre-push 훅에
 * T3_ALLOW_PUSH=1을 넘긴다. 훅의 main 삭제·강제 push 차단은 그대로 적용된다.
 */
export function pushEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, T3_ALLOW_PUSH: '1' };
}

/** git/훅 실패 이유: stderr의 첫 비어 있지 않은 줄. 없으면 에러 메시지 첫 줄. 원격 주소에 든 계정·토큰은 가린다(알림에도 나간다) */
export function gitFailureReason(e: { message?: string; stderr?: unknown }): string {
  const line = String(e.stderr ?? '').split('\n').map((l) => l.trim()).find(Boolean);
  return (line || e.message?.split('\n')[0] || '알 수 없는 오류').replace(/:\/\/[^/\s'"]+@/g, '://***@');
}

export const pushFailureReason = gitFailureReason;

/** push 하나가 끝나야 하는 시간. 넘으면 끊고 실패로 적는다. 다음 커밋 때 밀린 것까지 함께 다시 보낸다 */
export const PUSH_TIMEOUT_MS = 120_000;

const pushes = new Map<string, { again: boolean; done: Promise<void> }>();
const pushFailures = new Map<string, string>();

export const isPushing = (dir: string) => pushes.has(dir);
/** 이 프로세스에서 마지막 push가 실패했으면 그 이유 */
export const lastPushFailure = (dir: string) => pushFailures.get(dir);
/** 돌고 있는 push가 끝날 때까지 기다린다 */
export const pushSettled = (dir: string): Promise<void> => pushes.get(dir)?.done ?? Promise.resolve();

function pushOnce(dir: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    // 원격이 응답하지 않으면 git이 띄운 ssh·https 프로세스까지 끊어야 하므로 프로세스 그룹으로 띄운다
    const child = spawn('git', ['push', '-q'], { cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...pushEnv(), GIT_TERMINAL_PROMPT: '0' } });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(0, 4000)));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {}
      child.stderr.destroy();
      resolve(`원격 저장소가 ${Math.round(timeoutMs / 1000)}초 안에 응답하지 않아 중단했습니다`);
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve(pushFailureReason(e));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? undefined : pushFailureReason({ stderr, message: `git push 종료 코드 ${code}` }));
    });
  });
}

/**
 * 커밋을 원격에 보낸다. 부른 쪽은 기다리지 않는다: 원격이 늦어도 웹·MCP·일정이 멈추지 않는다.
 * 저장소마다 한 번에 하나만 돌고, 도는 사이 생긴 커밋은 끝난 뒤 한 번에 모아 보낸다.
 */
export function gitPush(dir: string, timeoutMs = PUSH_TIMEOUT_MS): Promise<void> {
  const running = pushes.get(dir);
  if (running) {
    running.again = true;
    return running.done;
  }
  const job = { again: true, done: Promise.resolve() };
  pushes.set(dir, job);
  job.done = (async () => {
    while (job.again) {
      job.again = false;
      const why = await pushOnce(dir, timeoutMs);
      if (why) {
        pushFailures.set(dir, why);
        log('push 실패(다음 실행에서 재시도):', why);
      } else pushFailures.delete(dir);
    }
    pushes.delete(dir);
  })();
  return job.done;
}

/** 지정 경로를 디스크 파일은 유지한 채 git 색인(staged)에서만 내린다. */
export function gitUnstage(dir: string, paths: string[]): void {
  if (!paths.length) return;
  try {
    git(dir, ['reset', '-q', 'HEAD', '--', ...paths]);
  } catch {
    try {
      git(dir, ['rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', ...paths]);
    } catch {}
  }
}

/** git이 끝난 뒤에도 이만큼 남아 있으면 오래된 잠금으로 본다. 정상 git 명령은 몇 초면 끝난다 */
export const GIT_LOCK_STALE_MS = 5 * 60_000;

/** 저장소의 .git/index.lock이 생긴 뒤 지난 시간(ms). 없으면 null */
export function gitLockAge(dir: string): number | null {
  const st = fs.statSync(path.join(dir, '.git', 'index.lock'), { throwIfNoEntry: false });
  return st ? Date.now() - st.mtimeMs : null;
}

/** 돌고 있는 프로세스의 시작 시각과 명령. 확인하지 못하면 null */
function processList(): { started: number; command: string }[] | null {
  try {
    return execFileSync('ps', ['-axo', 'lstart=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => ({ started: Date.parse(l.slice(0, 24)), command: l.slice(24).trim() }));
  } catch {
    return null;
  }
}

/**
 * git이 도중에 죽어 남긴 .git/index.lock을 치운다. 치웠으면 true.
 * 잠금 파일에는 만든 프로세스가 적혀 있지 않다. 잠금보다 먼저 시작해 아직 살아 있는 git이 하나라도 있으면(다른 저장소의 것이어도)
 * 만든 프로세스일 수 있으므로 두고, 생긴 지 GIT_LOCK_STALE_MS가 안 되었거나 프로세스를 확인하지 못해도 둔다.
 */
export function clearStaleGitLock(dir: string, list = processList): boolean {
  const lock = path.join(dir, '.git', 'index.lock');
  const was = fs.statSync(lock, { throwIfNoEntry: false });
  if (!was || Date.now() - was.mtimeMs < GIT_LOCK_STALE_MS) return false;
  const procs = list();
  if (!procs) return false;
  const mayOwn = (p: { started: number; command: string }) => /(?:^|\/)git(?:-[\w-]+)?(?:\s|$)/.test(p.command) && !(p.started > was.mtimeMs + 1000);
  if (procs.some(mayOwn)) return false;
  // 확인하는 사이 다른 git이 새로 만든 잠금이면 건드리지 않는다
  const cur = fs.statSync(lock, { throwIfNoEntry: false });
  if (!cur || cur.ino !== was.ino || cur.mtimeMs !== was.mtimeMs) return false;
  fs.rmSync(lock, { force: true });
  log(`중단된 git이 남긴 잠금 파일을 지웠습니다(${Math.round((Date.now() - was.mtimeMs) / 60_000)}분 전 생성): ${lock}`);
  return true;
}

/** 저장소에 쓸 수 있는지 단계 시작 전에 확인한다. 잠깐 쓰는 중이면 기다리고, 계속 잠겨 있으면 던진다(모델을 부르고 나서 커밋에 실패하지 않게) */
function requireGitUnlocked(dir: string, waitMs = 3000) {
  clearStaleGitLock(dir);
  const until = Date.now() + waitMs;
  while (gitLockAge(dir) !== null) {
    if (Date.now() >= until) throw new Error(`지식 저장소를 다른 git 작업이 쓰고 있어 이번 실행을 건너뜁니다. 계속되면 실행 중인 git이 없는지 확인한 뒤 ${path.join(dir, '.git', 'index.lock')} 파일을 지우세요`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

export type RepoInfo = { dir: string; git: boolean; head?: string; branch?: string; remote?: string; ahead?: number; dirty: number };

/** 옮기기·점검용 저장소 상태. 네트워크에 접속하지 않는다(ahead는 마지막 fetch/push 기준). */
export function repoInfo(dir: string): RepoInfo {
  const info: RepoInfo = { dir, git: fs.existsSync(path.join(dir, '.git')), dirty: 0 };
  if (!info.git) return info;
  const tryGit = (args: string[]) => {
    try {
      return git(dir, args).trim();
    } catch {
      return undefined;
    }
  };
  info.head = tryGit(['rev-parse', '--short', 'HEAD']);
  info.branch = tryGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  info.remote = tryGit(['remote', 'get-url', 'origin']) || undefined;
  const ahead = tryGit(['rev-list', '--count', '@{u}..HEAD']);
  if (ahead !== undefined) info.ahead = Number(ahead);
  info.dirty = (tryGit(['status', '--porcelain', '-z']) || '').split('\0').filter(Boolean).length;
  return info;
}

export function gitInit(dir: string) {
  ensureDir(dir);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    git(dir, ['init', '-q', '-b', 'main']);
  }
}

/** paths를 주면 그 경로만 커밋한다 */
export function gitCommit(dir: string, message: string, paths: string[] = []): boolean {
  const spec = paths.length ? ['--', ...paths] : [];
  clearStaleGitLock(dir);
  git(dir, ['add', '-A', ...spec]);
  const status = git(dir, ['status', '--porcelain', ...spec]);
  if (!status.trim()) return false;
  git(dir, ['-c', 'user.name=info-pipeline', '-c', 'user.email=pipeline@localhost', 'commit', '-q', '-m', message, ...spec]);
  if (config.gitPush) void gitPush(dir);
  return true;
}

// 사람이 승인한 대화 노트(conversation-knowledge.ts의 review)는 커밋 전이어도 되돌리지 않는다
const CONVERSATIONS = 'notes/conversations';
const KEEP_CONVERSATIONS = `:(exclude)${CONVERSATIONS}`;

/**
 * verify 실패 시 마지막 commit으로 되돌림. 대개 catch 안에서 부르므로 되돌리지 못해도 던지지 않는다
 * (던지면 처음 실패한 이유가 가려진다). 로그로 남기고 그 오류를 돌려준다.
 */
export function gitRevert(dir: string, paths = ['notes', 'topics']): Error | undefined {
  const needsKeep = (p: string) => p === '.' || p === 'notes' || p.startsWith('notes/');
  // 아직 커밋된 파일이 없는 경로는 checkout이 실패하므로 경로마다 따로 되돌린다
  for (const p of paths) {
    const extra = needsKeep(p) ? [KEEP_CONVERSATIONS] : [];
    // 커밋이 실패하면 새 파일이 색인(staged)에만 남는다. checkout은 그것을 지우지 않으므로 먼저 색인에서 내린다
    try {
      git(dir, ['reset', '-q', 'HEAD', '--', p, ...extra]);
    } catch {
      try {
        git(dir, ['rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', p, ...extra]);
      } catch {}
    }
    try {
      git(dir, ['checkout', '-q', 'HEAD', '--', p, ...extra]);
    } catch {}
  }
  const cleanExtra = paths.some(needsKeep) ? [KEEP_CONVERSATIONS] : [];
  try {
    git(dir, ['clean', '-q', '-fd', '--', ...paths, ...cleanExtra]);
  } catch (e: any) {
    log('쓰다 만 파일을 되돌리지 못했습니다(다음 단계 시작 때 다시 시도):', gitFailureReason(e));
    return e;
  }
}

/**
 * 중간에 끊긴 단계가 남긴 커밋 안 된 변경을 정리한다. 단계 시작 전에 잠금 안에서 부른다.
 * 대기열 상태는 커밋 뒤에만 바뀌므로, 커밋 안 된 raw/notes/topics는 다시 만들어진다.
 * 승인된 대화 노트는 지우지 않고 먼저 커밋한다. self/ 등 사람이 고치는 경로는 건드리지 않는다.
 * 되돌린 경로 목록을 돌려준다.
 */
export function recoverInterrupted(dir: string): string[] {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  requireGitUnlocked(dir);
  if (fs.existsSync(path.join(dir, CONVERSATIONS))) gitCommit(dir, 'conversation: 승인된 대화 노트', [CONVERSATIONS]);
  const paths = ['raw', 'notes', 'topics'];
  // -z: 한글 경로를 escape하지 않고 그대로 받는다
  const dirty = git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...paths, KEEP_CONVERSATIONS])
    .split('\0')
    .filter(Boolean)
    .map((l) => l.slice(3));
  if (dirty.length) {
    // 되돌리지 못한 채 시작하면 쓰다 만 파일이 다음 커밋에 섞인다
    const failed = gitRevert(dir, paths);
    if (failed) throw failed;
  }
  return dirty;
}

export const relK = (p: string) => path.relative(config.knowledgeDir, p);
export { kpath };
