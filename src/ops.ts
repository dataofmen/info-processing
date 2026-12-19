import path from 'node:path';
import { config } from './config.ts';
import * as Q from './queue.ts';
import { writeJson } from './util.ts';
import { idx } from './query.ts';

const ageMs = (days: number) => days * 24 * 60 * 60 * 1000;
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

export type OpsMetrics = ReturnType<typeof opsMetrics>;

export function opsMetrics(days = 3) {
  const since = Date.now() - ageMs(days);
  const items = Q.all().filter((i) => Date.parse(i.created_at) >= since);
  const attempted = items.filter((i) => (i.attempts || 0) > 0 || !!i.raw);
  const captured = items.filter((i) => !!i.raw);
  const failed = items.filter((i) => i.status === 'failed');
  const waiting = items.filter((i) => i.status === 'waiting');
  const pendingProcess = items.filter((i) => ['queued', 'captured', 'triaged'].includes(i.status));
  const pendingReflect = items.filter((i) => i.status === 'reduced');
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

  const suggestions: string[] = [];
  if (attempted.length >= 3 && captureRate < 90) suggestions.push(`수집 성공률이 ${captureRate}%입니다. 실패·보류가 많은 플랫폼의 로그인/추출 경로를 우선 점검하세요.`);
  if (recentRaw >= 3 && partialRate >= 20) suggestions.push(`부분 저장률이 ${partialRate}%입니다. 짧은 본문 플랫폼의 전용 추출기 또는 Web Clipper fallback을 강화하세요.`);
  const badPlatforms = Object.entries(platform).filter(([, v]) => v.total >= 2 && v.failed + v.waiting > 0);
  for (const [name, v] of badPlatforms) suggestions.push(`${name}: 최근 ${v.total}건 중 실패 ${v.failed} · 로그인 보류 ${v.waiting}건입니다.`);
  if (problems.length) suggestions.push(`지식 검증 문제 ${problems.length}건이 있습니다. 깨진 링크·출처 누락을 우선 수정하세요.`);
  if (pendingProcess.length >= 10) suggestions.push(`처리 대기 ${pendingProcess.length}건입니다. process 실행 빈도 또는 1회 처리 상한을 검토하세요.`);
  if (pendingReflect.length >= 10) suggestions.push(`주제 반영(reflect) 대기 ${pendingReflect.length}건입니다. reflect 실행 결과와 LLM 한도를 확인하세요.`);
  if (!suggestions.length) suggestions.push('최근 운영 지표에서 즉시 조치가 필요한 이상 징후가 없습니다.');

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
    suggestions,
  };
}

export function saveOpsSnapshot(days = 3) {
  const m = opsMetrics(days);
  const p = path.join(config.stateDir, 'ops-latest.json');
  writeJson(p, m);
  return m;
}
