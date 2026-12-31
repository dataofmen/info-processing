/**
 * vault 다리(D27): 사람의 비공개 vault(D20)에서 활성 에포트를 읽어, 에포트마다 이어지는 원자 노트를 보여 준다.
 *
 * vault에는 개인·회사 관련 글이 있다. D1(공개 웹 글만 외부 모델에)을 지키려고 vault 글은 이 기기를 떠나지 않는다.
 * - 임베딩은 루프백 Ollama(127.0.0.1·localhost·::1)에만 보낸다. 아니면 기능을 끈다("로컬 임베딩 아님")
 * - LLM에 넣지 않고, knowledge·vault·index.db·STATE_DIR 어디에도 쓰지 않는다(이 프로세스의 메모리 캐시뿐)
 * - MCP에 내놓지 않는다(부르는 쪽이 외부 서비스다). 웹 UI(tailnet 전용)에서만 보이고, doctor는 개수만 보인다
 * vault 작업 트리를 바꾸는 것은 동기화(clone·pull)뿐이다.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { config } from './config.ts';
import { log, parseDoc, walk } from './util.ts';
import { sectionText } from './distill.ts';
import { embed } from './llm/runners.ts';
import { claimVectors } from './query.ts';

export type Effort = { file: string /* vault 기준 경로 */; title: string /* 파일 이름 */; text: string; thin: boolean };
export type EffortLink = { path: string; name: string; title: string; sim: number; z: number };
export type ClaimVec = { path: string; name: string; title: string; created: string; v: ArrayLike<number> };
export type LinkRate = { recent: number; linked: number; rate: number };
export type EffortReport =
  | { on: false; reason: string }
  | { on: true; efforts: (Effort & { links: EffortLink[] })[]; recent: LinkRate; all: LinkRate };

/** 에포트 템플릿의 네 절. 다른 절이 더 있어도 이 넷만 연결에 쓴다 */
const SECTIONS = ['왜 중요한가', '텐션', '열린 질문', '프로브'];
const TEXT_MAX = 2000;
/** 네 절을 합쳐 공백 빼고 이보다 짧으면 템플릿만 있는 에포트다(엉뚱한 노트와 이어졌다, 2026-12-08 측정) */
const THIN_CHARS = 20;
export const EFFORT_TOP = 7;
const WEEK_MS = 7 * 86400000;
/** /ops·/efforts가 Ollama를 기다리는 최대 시간. 넘으면 이번 화면에서만 끈다 */
const EMBED_TIMEOUT_MS = 15_000;

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

/**
 * `<dir>/Efforts/` 아래의 `type: effort`·`status: active` 노트(대소문자·앞뒤 공백·CRLF 무시).
 * 읽지 못한 파일(동기화 중 사라진 파일, 끊긴 링크)은 건너뛴다
 */
export function readEfforts(dir: string): Effort[] {
  return walk(path.join(dir, 'Efforts')).flatMap((p) => {
    let doc;
    try {
      doc = parseDoc(fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n'));
    } catch {
      return [];
    }
    const { data, body } = doc;
    if (norm(data.type) !== 'effort' || norm(data.status) !== 'active') return [];
    const title = path.basename(p, '.md');
    const parts = SECTIONS.map((h) => sectionText(body, h).trim());
    const text = [title, ...parts].filter(Boolean).join('\n\n').slice(0, TEXT_MAX);
    return [{ file: path.relative(dir, p), title, text, thin: parts.join('').replace(/\s/g, '').length < THIN_CHARS }];
  });
}

export const isLoopback = (url: string) => {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) (dot += a[i] * b[i]), (na += a[i] * a[i]), (nb += b[i] * b[i]);
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

/**
 * 에포트(벡터, 내용 부족이면 null)마다 모든 노트와의 유사도를 그 에포트 자신의 분포로 표준화한다(z).
 * 절대 유사도 하나로 자르면 글이 긴 에포트일수록 많이 이어진다(에포트별 중앙값 0.33~0.46, 0.5에서 노트의 25%가 걸림).
 * links: z ≥ opts.z인 노트를 유사도 순으로 opts.top개까지. linked: 어느 에포트든 z를 넘은 노트 전부(top과 무관)
 */
export function scoreEfforts(effortVecs: (ArrayLike<number> | null)[], claims: ClaimVec[], opts: { z: number; top: number }) {
  const linked = new Set<string>();
  const links = effortVecs.map((ev): EffortLink[] => {
    if (!ev || !claims.length) return [];
    const sims = claims.map((c) => cosine(ev, c.v));
    const mean = sims.reduce((a, b) => a + b, 0) / sims.length;
    const sd = Math.sqrt(sims.reduce((a, s) => a + (s - mean) ** 2, 0) / sims.length);
    if (!sd) return [];
    const hits = claims.map((c, i) => ({ path: c.path, name: c.name, title: c.title, sim: sims[i], z: (sims[i] - mean) / sd })).filter((l) => l.z >= opts.z);
    for (const h of hits) linked.add(h.path);
    return hits.sort((a, b) => b.sim - a.sim).slice(0, opts.top);
  });
  return { links, linked };
}

/** sinceIso 이후에 생긴 노트 가운데 에포트와 이어진 비율(%). sinceIso가 ''이면 전체 */
export function linkRate(claims: { path: string; created: string }[], linked: Set<string>, sinceIso: string): LinkRate {
  const recent = claims.filter((c) => c.created >= sinceIso);
  const n = recent.filter((c) => linked.has(c.path)).length;
  return { recent: recent.length, linked: n, rate: recent.length ? Math.round((n / recent.length) * 100) : 0 };
}

/** 켤 수 없는 이유. null이면 켤 수 있다 */
export function effortsOff(): string | null {
  if (!config.vault.dir) return 'VAULT_DIR 비어 있음';
  if (!fs.existsSync(config.vault.dir)) return 'vault 폴더 없음';
  if (!isLoopback(config.ollama.url)) return '로컬 임베딩 아님';
  return null;
}

const cache = new Map<string, number[]>();
/** 임베딩이 실패하면 잠시 다시 묻지 않는다(Ollama가 멈췄을 때 /ops를 열 때마다 제한 시간만큼 기다리지 않게) */
const FAIL_BACKOFF_MS = 60_000;
let failedAt = 0;
const key = (text: string) => crypto.createHash('sha256').update(`${config.ollama.embedModel}\0${text}`).digest('hex');

/** 내용 부족이 아닌 에포트만 임베딩한다(같은 글은 다시 보내지 않는다). 실패하면 null */
async function embedEfforts(efforts: Effort[]): Promise<(number[] | null)[] | null> {
  const todo = efforts.filter((e) => !e.thin && !cache.has(key(e.text)));
  if (todo.length) {
    if (Date.now() - failedAt < FAIL_BACKOFF_MS) return null;
    const vs = await embed(todo.map((e) => e.text), EMBED_TIMEOUT_MS);
    if (vs?.length !== todo.length) {
      failedAt = Date.now();
      return null;
    }
    if (cache.size > 200) cache.clear();
    todo.forEach((e, i) => cache.set(key(e.text), vs[i]));
  }
  return efforts.map((e) => (e.thin ? null : cache.get(key(e.text))!));
}

/** /efforts·/ops에 보여 줄 연결과 고리 지표 */
export async function effortReport(opts = { z: config.limits.effortLinkZ, top: EFFORT_TOP }): Promise<EffortReport> {
  const off = effortsOff();
  if (off) return { on: false, reason: off };
  let claims: ClaimVec[];
  try {
    claims = claimVectors();
  } catch (e: any) {
    return { on: false, reason: e.message };
  }
  if (!claims.length) return { on: false, reason: '원자 노트 임베딩 없음(npm run cli -- index)' };
  let efforts: Effort[];
  try {
    efforts = readEfforts(config.vault.dir);
  } catch {
    // 경로에 에포트 제목이 들어 있으므로 오류 내용은 내보내지 않는다
    return { on: false, reason: 'vault 읽기 실패' };
  }
  const vecs = await embedEfforts(efforts);
  if (!vecs) return { on: false, reason: `임베딩 실패(${config.ollama.embedModel})` };
  const dim = vecs.find((v) => v)?.length;
  if (dim && dim !== claims[0].v.length) return { on: false, reason: '임베딩 차원이 색인과 다름(npm run cli -- index로 다시 색인)' };
  const { links, linked } = scoreEfforts(vecs, claims, opts);
  return {
    on: true,
    efforts: efforts.map((e, i) => ({ ...e, links: links[i] })),
    recent: linkRate(claims, linked, new Date(Date.now() - WEEK_MS).toISOString()),
    all: linkRate(claims, linked, ''),
  };
}

/** 마지막으로 vault를 받아 온 때(읽기만 한다). doctor는 별도 프로세스라 git이 남긴 파일 시각으로 본다 */
export function vaultSyncAge(dir: string): { detail: string; days: number } {
  const git = path.join(dir, '.git');
  if (!fs.existsSync(git)) return { detail: 'git 아님(폴더 그대로 읽음)', days: 0 };
  const f = ['FETCH_HEAD', 'HEAD'].map((n) => path.join(git, n)).find((p) => fs.existsSync(p));
  if (!f) return { detail: '동기화 기록 없음', days: 0 };
  const min = Math.floor((Date.now() - fs.statSync(f).mtimeMs) / 60000);
  return { detail: `마지막 동기화 ${min < 120 ? `${min}분` : min < 2880 ? `${Math.floor(min / 60)}시간` : `${Math.floor(min / 1440)}일`} 전`, days: min / 1440 };
}

/** 상주 프로세스의 마지막 동기화 결과(웹 UI용) */
export let lastVaultSync: { at: string; status: string } | null = null;

/**
 * vault 사본을 최신으로 맞춘다. 몇 번을 돌려도 같은 상태로 수렴한다:
 * 폴더가 없고 VAULT_REMOTE가 있으면 clone, git 저장소면 pull --ff-only, 그 밖에는 폴더를 그대로 읽는다.
 * 던지지 않고 짧은 상태를 돌려준다. 실패는 상태가 바뀔 때 한 번만 로그에 남긴다(원격 주소는 남기지 않는다)
 */
export function syncVault(timeoutMs = 60_000): Promise<string> {
  const { dir, remote } = config.vault;
  const finish = (status: string) => {
    if (status !== lastVaultSync?.status && (status.startsWith('실패') || lastVaultSync?.status.startsWith('실패'))) log(`vault 동기화: ${status}`);
    lastVaultSync = { at: new Date().toISOString(), status };
    return status;
  };
  if (!dir) return Promise.resolve('꺼짐');
  let exists: boolean;
  try {
    exists = fs.existsSync(dir) && !(fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0);
  } catch {
    // 경로에 접근하지 못해도 던지지 않는다(serve 타이머에서 던지면 서버가 죽는다)
    return Promise.resolve(finish('실패: vault 폴더에 접근할 수 없음'));
  }
  const args = !exists && remote ? ['clone', '--depth', '1', '-q', remote, dir] : exists && fs.existsSync(path.join(dir, '.git')) ? ['-C', dir, 'pull', '--ff-only', '-q'] : null;
  if (!args) return Promise.resolve(finish(exists ? '폴더 그대로 읽음(git 아님)' : '폴더 없음(VAULT_REMOTE 비어 있음)'));
  return new Promise((resolve) => {
    execFile('git', args, { timeout: timeoutMs, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, _out, stderr) => {
      const why = () => String(stderr || err?.message || '').trim().split('\n')[0].replace(/\S+:\/\/\S+|\S+@[^\s:]+:\S+/g, '<원격>').slice(0, 160);
      resolve(finish(err ? `실패: ${why()}` : exists ? '동기화됨' : '처음 받음'));
    });
  });
}
