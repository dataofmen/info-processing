import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { config, kpath } from './config.ts';

export const now = () => new Date().toISOString();
export const log = (...a: unknown[]) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

const TRACKING = /^(utm_|fbclid|gclid|igshid|mc_|ref_src|ref_url|s$|t$|si$|trk|rcm|lipi|mibextid)/i;

export function normalizeUrl(input: string): string {
  const u = new URL(input.trim());
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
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

export function slugify(s: string, max = 60): string {
  return s
    .normalize('NFC')
    .replace(/[\\/:*?"<>|#^[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim()
    .replace(/[ .]+$/, '');
}

/** 위키링크 표시 이름: ] 가 들어가면 링크가 일찍 끝나 깨지므로 [ ] | 와 줄바꿈을 뺀다 */
export const wikiAlias = (s: unknown, max = 60) =>
  String(s ?? '').replace(/[\[\]|]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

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

export const writeJson = (p: string, v: unknown) => writeFile(p, JSON.stringify(v, null, 2) + '\n');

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
  return !(started && started > fs.statSync(lock).mtimeMs + 1000);
}

export type LockResult<T> = { ran: true; value: T } | { ran: false };

/** 파이프라인 전역 잠금. 잠금이 이미 잡혀 있으면 `{ ran: false }`를 돌려준다. */
export async function withLockStatus<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T>> {
  const lock = path.join(config.stateDir, `${name}.lock`);
  ensureDir(path.dirname(lock));
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (lockHeld(lock, pid)) {
      log(`잠금 사용 중(${name}, pid ${pid}) — 건너뜀`);
      return { ran: false };
    }
    log(`남은 잠금 정리(${name}, pid ${pid})`);
    fs.writeFileSync(lock, String(process.pid));
  }
  try {
    return { ran: true, value: await fn() };
  } finally {
    fs.rmSync(lock, { force: true });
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

/** git/훅 실패 이유: stderr의 첫 비어 있지 않은 줄. 없으면 에러 메시지 첫 줄. */
export function gitFailureReason(e: { message?: string; stderr?: unknown }): string {
  const line = String(e.stderr ?? '').split('\n').map((l) => l.trim()).find(Boolean);
  return line || e.message?.split('\n')[0] || '알 수 없는 오류';
}

export const pushFailureReason = gitFailureReason;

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
  git(dir, ['add', '-A', ...spec]);
  const status = git(dir, ['status', '--porcelain', ...spec]);
  if (!status.trim()) return false;
  git(dir, ['-c', 'user.name=info-pipeline', '-c', 'user.email=pipeline@localhost', 'commit', '-q', '-m', message, ...spec]);
  if (config.gitPush) {
    try {
      git(dir, ['push', '-q'], pushEnv());
    } catch (e: any) {
      log('push 실패(다음 실행에서 재시도):', pushFailureReason(e));
    }
  }
  return true;
}

// 사람이 승인한 대화 노트(conversation-knowledge.ts의 review)는 커밋 전이어도 되돌리지 않는다
const CONVERSATIONS = 'notes/conversations';
const KEEP_CONVERSATIONS = `:(exclude)${CONVERSATIONS}`;

/** verify 실패 시 마지막 commit으로 되돌림 */
export function gitRevert(dir: string, paths = ['notes', 'topics']) {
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
  git(dir, ['clean', '-q', '-fd', '--', ...paths, ...cleanExtra]);
}

/**
 * 중간에 끊긴 단계가 남긴 커밋 안 된 변경을 정리한다. 단계 시작 전에 잠금 안에서 부른다.
 * 대기열 상태는 커밋 뒤에만 바뀌므로, 커밋 안 된 raw/notes/topics는 다시 만들어진다.
 * 승인된 대화 노트는 지우지 않고 먼저 커밋한다. self/ 등 사람이 고치는 경로는 건드리지 않는다.
 * 되돌린 경로 목록을 돌려준다.
 */
export function recoverInterrupted(dir: string): string[] {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  if (fs.existsSync(path.join(dir, CONVERSATIONS))) gitCommit(dir, 'conversation: 승인된 대화 노트', [CONVERSATIONS]);
  const paths = ['raw', 'notes', 'topics'];
  // -z: 한글 경로를 escape하지 않고 그대로 받는다
  const dirty = git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...paths, KEEP_CONVERSATIONS])
    .split('\0')
    .filter(Boolean)
    .map((l) => l.slice(3));
  if (dirty.length) gitRevert(dir, paths);
  return dirty;
}

export const relK = (p: string) => path.relative(config.knowledgeDir, p);
export { kpath };
