import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config, kpath } from './config.ts';
import * as Q from './queue.ts';
import { GIT_LOCK_STALE_MS, LOCK_LONG_MS, gitLockAge, isPushing, lastPushFailure, lockInfo, log, readStateFile, repoInfo, writeJson } from './util.ts';
import { latestBackupSafe } from './backup.ts';
import { OUTAGE_LABEL } from './llm/runners.ts';
import { idx } from './query.ts';

const ageMs = (days: number) => days * 24 * 60 * 60 * 1000;
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

// ---------- 멈춘 것 찾기 ----------
export type HoldReason = 'outage' | 'login' | 'limit';
export const HOLD_LABEL: Record<HoldReason, string> = {
  outage: `${OUTAGE_LABEL}(시간 초과·로그인 만료·설치 안 됨)`,
  login: '사이트 로그인 필요',
  limit: '모델 사용량 제한',
};

/** 보류된 글이 무엇을 기다리는가 */
export const holdReason = (i: Q.Item): HoldReason => (i.waiting_stage === 'queued' ? 'login' : i.error?.startsWith(OUTAGE_LABEL) ? 'outage' : 'limit');

export function holdCounts(items: Q.Item[]): Record<HoldReason, number> {
  const n = { outage: 0, login: 0, limit: 0 };
  for (const i of items) if (i.status === 'waiting') n[holdReason(i)]++;
  return n;
}

/** "모델 사용량 제한 3건 · 사이트 로그인 필요 1건" */
export const holdLine = (n: Record<HoldReason, number>) =>
  (Object.keys(HOLD_LABEL) as HoldReason[]).filter((k) => n[k]).map((k) => `${HOLD_LABEL[k]} ${n[k]}건`).join(' · ');

/** 대기열 폴더에 있지만 항목으로 읽히지 않는 파일. Q.all()은 이런 파일을 말없이 뺀다 */
export function unreadableQueueFiles(): string[] {
  let files: string[];
  try {
    files = fs.readdirSync(config.queueDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const ids = new Set(Q.all().map((i) => `${i.id}.json`));
  return files.filter((f) => !ids.has(f));
}

/** 마지막 기록이 삭제 커밋인 원문. 소유자가 일부러 지운 것이라 잃어버린 것으로 보지 않는다 */
function rawsDeletedOnPurpose(): Set<string> {
  const last = new Map<string, string>();
  try {
    const out = execFileSync('git', ['log', '--no-renames', '--diff-filter=AD', '--name-status', '--format=', '--', 'raw'], { cwd: config.knowledgeDir, encoding: 'utf8', timeout: 10_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const [, st, p] of out.matchAll(/^([AD])\t(.+)$/gm)) if (!last.has(p)) last.set(p, st);
  } catch {
    // 기록을 못 읽으면 지운 이유를 알 수 없으므로 모두 알린다
  }
  return new Set([...last].filter(([, st]) => st === 'D').map(([p]) => p));
}

/** 대기열은 원문을 저장했다고 하는데 지식 저장소에 그 파일이 없는 글(커밋으로 지운 것은 뺀다) */
export function missingRaw(items = Q.all()): Q.Item[] {
  const gone = items.filter((i) => i.raw && !fs.existsSync(kpath(i.raw)));
  if (!gone.length) return gone;
  const onPurpose = rawsDeletedOnPurpose();
  return gone.filter((i) => !onPurpose.has(i.raw!));
}

/** 여유 공간이 이보다 적으면 알린다 */
export const DISK_LOW_BYTES = 5 * 1024 ** 3;

/** 파이프라인이 쓰는 폴더 가운데 여유 공간이 가장 적은 곳. 확인하지 못하면 null */
export function diskFree(statfs: (p: string) => { bavail: number; bsize: number } = fs.statfsSync): { dir: string; bytes: number } | null {
  let least: { dir: string; bytes: number } | null = null;
  for (const dir of [config.stateDir, config.knowledgeDir]) {
    try {
      const s = statfs(dir);
      const bytes = s.bavail * s.bsize;
      if (!least || bytes < least.bytes) least = { dir, bytes };
    } catch {}
  }
  return least;
}

export const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)}GB`;
export const ago = (ms: number) => (ms >= ageMs(1) ? `${Math.floor(ms / ageMs(1))}일` : ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}시간` : `${Math.max(1, Math.floor(ms / 60_000))}분`);
export const LONG_LOCK_FIX = (pid: number) => `ps -o command= -p ${pid} 로 어떤 프로그램인지 보고, 멈춰 있으면 kill ${pid} (서비스라면 30초 안에 저절로 다시 켜진다)`;
export const UNREADABLE_FIX = `마지막 백업에서 같은 이름의 파일을 꺼내 ${config.queueDir}에 넣거나, 그 파일을 다른 폴더로 옮긴 뒤 글 주소를 다시 보낸다`;

/** 이 기기의 디스크만 보고 바로 알 수 있는 문제. 문장마다 무엇이 문제이고 무엇을 하면 되는지 적는다 */
export function localAlerts(items = Q.all(), statfs?: Parameters<typeof diskFree>[0]): string[] {
  const out: string[] = [];
  const disk = diskFree(statfs);
  if (disk && disk.bytes < DISK_LOW_BYTES) out.push(`디스크 여유 공간이 ${gib(disk.bytes)}뿐입니다. 가득 차면 수집·노트 작성·백업이 모두 멈춥니다. → 쓰지 않는 파일을 지워 5GB 넘게 비우세요.`);

  const lock = lockInfo();
  if (lock?.held && lock.ageMs > LOCK_LONG_MS) out.push(`한 작업이 ${ago(lock.ageMs)}째 끝나지 않아 수집·노트 작성·백업이 기다리고 있습니다(pid ${lock.pid}). → ${LONG_LOCK_FIX(lock.pid)}.`);

  for (const [name, dir] of [['지식', config.knowledgeDir], ['이미지', config.assetsDir]] as const) {
    const age = gitLockAge(dir);
    if (age !== null && age >= GIT_LOCK_STALE_MS) out.push(`${name} 저장소에 ${ago(age)} 전 생긴 git 잠금 파일이 남아 있어 저장하지 못합니다. → 실행 중인 git이 없으면 rm ${path.join(dir, '.git', 'index.lock')}`);
  }

  const bad = unreadableQueueFiles();
  if (bad.length) out.push(`대기열 파일 ${bad.length}개가 깨져 읽을 수 없습니다: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ' 등' : ''}. 이 글들은 처리되지 않습니다. → ${UNREADABLE_FIX}.`);

  const lost = missingRaw(items);
  if (lost.length) out.push(`저장했다고 적힌 원문 ${lost.length}건이 지식 저장소에 없습니다(${lost.slice(0, 3).map((i) => i.id).join(', ')}${lost.length > 3 ? ' 등' : ''}). → 백업에서 지식 저장소를 복원하거나, 글 주소를 다시 보내 새로 수집하세요.`);

  // 상태가 바뀔 때마다 updated_at이 새로 적힌다. reflect는 하루 한 번이라 하루 더 기다린다
  const idle = (i: Q.Item) => Date.now() - Date.parse(i.updated_at || i.created_at);
  const stuck = items.filter((i) => (['queued', 'captured', 'triaged'].includes(i.status) && idle(i) > ageMs(1)) || (i.status === 'reduced' && idle(i) > ageMs(2)));
  if (stuck.length) out.push(`${stuck.length}건이 하루 넘게 다음 단계로 넘어가지 못했습니다(가장 오래된 것 ${ago(Math.max(...stuck.map(idle)))}째). → 맥미니에서 npm run cli -- run 을 실행하고, 그래도 남으면 ${path.join(config.stateDir, 'serve.log')}의 오류를 확인하세요.`);

  const hold = holdCounts(items);
  if (hold.login) out.push(`사이트 로그인이 풀려 ${hold.login}건을 수집하지 못하고 있습니다. → 맥미니에서 npm run login`);
  if (hold.outage) out.push(`AI 모델에 연결하지 못해 ${hold.outage}건이 기다립니다(사용량 제한 아님). → 맥미니 터미널에서 claude와 agy를 한 번씩 실행해 로그인을 확인하세요.`);
  return out;
}

/** 백업·원격 저장·일정처럼 따로 확인해야 아는 문제까지 더한 것(일일 알림용) */
export async function serviceAlerts(): Promise<string[]> {
  const out: string[] = [];
  const b = await latestBackupSafe();
  if (b === 'blocked') out.push(`백업 폴더를 열 수 없습니다(${config.backupDir}). → 맥미니 화면에 폴더 접근 허용 창이 떠 있으면 허용하고, 폴더가 있는지 확인하세요.`);
  else if (!b) out.push(`백업이 하나도 없습니다(${config.backupDir}). → 맥미니에서 npm run cli -- backup`);
  else if (Date.now() - b.at.getTime() > BACKUP_OLD_MS) out.push(`마지막 백업이 ${ago(Date.now() - b.at.getTime())} 전입니다. → 맥미니에서 npm run cli -- backup 을 실행해 오류가 나는지 확인하세요.`);

  if (config.gitPush)
    for (const [name, dir] of [['지식', config.knowledgeDir], ['이미지', config.assetsDir]] as const) {
      const r = repoInfo(dir);
      if (!r.head || isPushing(dir)) continue;
      const why = lastPushFailure(dir);
      if (r.ahead === undefined) out.push(`${name} 저장소를 올릴 원격 저장소가 연결되지 않아 이 기기에만 있습니다. → scripts/connect-github.sh`);
      else if (r.ahead) out.push(`${name} 저장소의 커밋 ${r.ahead}개가 원격에 올라가지 않았습니다${why ? `(${why.slice(0, 160)})` : ''}. → 맥미니에서 git -C ${dir} push 를 실행해 이유를 확인하세요.`);
    }

  // 하루 한 번씩 도는 일정이 어제도 돌지 못했으면 마지막 날짜가 그제이거나 더 앞이다
  const ran = readStateFile<Record<string, string>>(path.join(config.stateDir, 'schedule.json')).value;
  const yesterday = new Date(Date.now() - ageMs(1)).toLocaleDateString('sv');
  for (const [key, label] of [['process-noon', '노트 작성'], ['reflect', '주제 정리']] as const) if (ran[key] && ran[key] < yesterday) out.push(`${label} 일정이 ${ran[key]} 뒤로 돌지 못했습니다. → ${path.join(config.stateDir, 'serve.log')}에서 "일정 보류"와 "오류"를 확인하세요.`);
  return out;
}

export const ALL_CLEAR = '최근 운영 지표에서 즉시 조치가 필요한 이상 징후가 없습니다.';
/** 자동 백업은 하루 한 번이다. 이보다 오래되면 끊긴 것으로 본다 */
export const BACKUP_OLD_MS = ageMs(2);

export type OpsMetrics = ReturnType<typeof opsMetrics>;

export function opsMetrics(days = 3) {
  const since = Date.now() - ageMs(days);
  const everything = Q.all();
  const items = everything.filter((i) => Date.parse(i.created_at) >= since);
  const attempted = items.filter((i) => (i.attempts || 0) > 0 || !!i.raw);
  const captured = items.filter((i) => !!i.raw);
  const failed = items.filter((i) => i.status === 'failed');
  const waiting = items.filter((i) => i.status === 'waiting');
  // 대기는 기간과 무관하게 센다. 최근 것만 세면 오래 멈춘 글일수록 보이지 않는다
  const pendingProcess = everything.filter((i) => ['queued', 'captured', 'triaged'].includes(i.status));
  const pendingReflect = everything.filter((i) => i.status === 'reduced');
  const pendingCount = pendingProcess.length + pendingReflect.length;

  const platform: Record<string, { total: number; captured: number; failed: number; waiting: number }> = {};
  for (const i of items) {
    const p = (platform[i.platform] ||= { total: 0, captured: 0, failed: 0, waiting: 0 });
    p.total++;
    if (i.raw) p.captured++;
    if (i.status === 'failed') p.failed++;
    if (i.status === 'waiting') p.waiting++;
  }

  // 파일을 다시 읽지 않고 파생 색인(index.db)에서 센다 — 데이터가 늘어도 화면이 느려지지 않게
  const sinceIso = new Date(since).toISOString();
  let partial = 0, recentRaw = 0, sources = 0, claims = 0;
  const providers: Record<string, number> = {};
  let problems: string[] = [];
  try {
    const d = idx();
    const raw = d.prepare("SELECT count(*) n, sum(json_extract(data, '$.quality') = 'partial') p FROM docs WHERE type = 'raw' AND created >= ?").get(sinceIso) as any;
    recentRaw = raw?.n || 0;
    partial = raw?.p || 0;
    for (const r of d.prepare("SELECT coalesce(json_extract(data, '$.processed_by'), 'unknown') k, count(*) n FROM docs WHERE type = 'source' AND created >= ? GROUP BY k").all(sinceIso) as any[]) {
      providers[r.k] = r.n;
      sources += r.n;
    }
    claims = (d.prepare("SELECT count(*) n FROM docs WHERE type = 'claim' AND created >= ?").get(sinceIso) as any)?.n || 0;
    problems = JSON.parse(((d.prepare("SELECT v FROM meta WHERE k = 'verify_problems'").get() as any)?.v) || '[]');
  } catch {
    // 색인이 아직 없으면 0으로 보인다(다음 색인 때 채워짐)
  }

  const captureRate = pct(captured.length, attempted.length || items.length);
  const partialRate = pct(partial, recentRaw);

  const alerts = localAlerts(everything);
  const suggestions: string[] = [...alerts];
  if (attempted.length >= 3 && captureRate < 90) suggestions.push(`수집 성공률이 ${captureRate}%입니다. 실패·보류가 많은 플랫폼의 로그인/추출 경로를 우선 점검하세요.`);
  if (recentRaw >= 3 && partialRate >= 20) suggestions.push(`부분 저장률이 ${partialRate}%입니다. 짧은 본문 플랫폼의 전용 추출기 또는 Web Clipper fallback을 강화하세요.`);
  const badPlatforms = Object.entries(platform).filter(([, v]) => v.total >= 2 && v.failed + v.waiting > 0);
  for (const [name, v] of badPlatforms) {
    const hold = holdLine(holdCounts(items.filter((i) => i.platform === name)));
    suggestions.push(`${name}: 최근 ${v.total}건 중 실패 ${v.failed}건 · 보류 ${v.waiting}건${hold ? `(${hold})` : ''}입니다.`);
  }
  if (problems.length) suggestions.push(`지식 검증 문제 ${problems.length}건이 있습니다. 깨진 링크·출처 누락을 우선 수정하세요.`);
  if (pendingProcess.length >= 10) suggestions.push(`처리 대기 ${pendingProcess.length}건입니다. 다음 정기 처리(12:00·19:00·02:00) 뒤에도 줄지 않으면 npm run cli -- process 를 실행하세요.`);
  if (pendingReflect.length >= 10) suggestions.push(`주제 반영(reflect) 대기 ${pendingReflect.length}건입니다. reflect 실행 결과와 LLM 한도를 확인하세요.`);
  if (!suggestions.length) suggestions.push(ALL_CLEAR);

  return {
    generated_at: new Date().toISOString(),
    window_days: days,
    total: items.length,
    attempted: attempted.length,
    captured: captured.length,
    capture_rate: captureRate,
    failed: failed.length,
    waiting: waiting.length,
    pending: pendingCount,
    partial,
    partial_rate: partialRate,
    recent_raw: recentRaw,
    sources,
    claims,
    providers,
    platform,
    verify_problems: problems,
    hold: holdCounts(everything),
    alerts,
    suggestions,
  };
}

export function saveOpsSnapshot(days = 3) {
  const m = opsMetrics(days);
  const p = path.join(config.stateDir, 'ops-latest.json');
  try {
    writeJson(p, m);
  } catch (e: any) {
    // 저장은 참고용이다. 디스크가 가득 차도 계산한 값은 알림에 쓴다
    log('운영 지표를 저장하지 못했습니다:', e.message);
  }
  return m;
}
