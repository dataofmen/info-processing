import { config } from './config.ts';
import * as Q from './queue.ts';
import { gitCommit, gitFailureReason, gitUnstage, keepCorrupt, log, readStateFile, recoverInterrupted, withLockStatus, writeJson, type LockResult } from './util.ts';
import { runCapture, type RunCaptureResult } from './stages/capture.ts';
import { runProcess } from './stages/process.ts';
import { runReflect } from './stages/reflect.ts';
import { runRelate } from './stages/relate.ts';
import { closeRun, finishRedistill, redistillStatus, redistillTargets, runRedistill } from './stages/redistill.ts';
import { closeExplainRun, explainStatus, runExplain } from './stages/explain.ts';
import { auditBatch } from './audit.ts';
import { applyApproved, listRelationCandidates } from './relations.ts';
import { buildIndex, buildIndexIsolated } from './indexer.ts';
import { verifyAll } from './verify.ts';
import { notify } from './notify.ts';
import { ALL_CLEAR, diskFree, gib, holdLine, saveOpsSnapshot, serviceAlerts } from './ops.ts';

/** 단계가 색인을 만드는 방법. serve는 시작할 때 따로 띄운 프로세스로 바꾼다. 명령으로 돌릴 때는 그대로 이 프로세스에서 만든다 */
let indexNow: () => Promise<unknown> = () => buildIndex();
export const useIsolatedIndex = () => void (indexNow = () => buildIndexIsolated());
export const makeIndex = () => indexNow();

/** 사람이 읽을 오류 이유 */
export function errorText(e: any): string {
  const why = e?.stderr ? gitFailureReason(e) : String(e?.message || e);
  return /ENOSPC|no space left/i.test(why) ? `디스크가 가득 차 저장하지 못했습니다(${why})` : why;
}

const ALERT_GAP_MS = 6 * 3_600_000;
const alerted = new Map<string, number>();

/** 오류 알림. 1분마다 다시 시도하는 일이 같은 이유로 계속 실패해도 6시간에 한 번만 보낸다. 보내지 못한 것이 확실하면 다음에 다시 보낸다. 보냈으면 true */
export async function alertOnce(source: string, text: string, why = text): Promise<boolean> {
  // 임시 파일 이름·PID처럼 실패할 때마다 바뀌는 부분은 빼고 비교한다
  const key = `${source}|${why.replace(/[0-9a-f]{8,}|\d+/gi, '#')}`;
  if (Date.now() - (alerted.get(key) ?? -Infinity) < ALERT_GAP_MS) return false;
  alerted.set(key, Date.now());
  if (await notify(text)) return true;
  alerted.delete(key);
  return false;
}

export async function runStage<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T | undefined>> {
  return withLockStatus('pipeline', async () => {
    try {
      const undone = recoverInterrupted(config.knowledgeDir);
      if (undone.length) {
        log(`중단된 작업 정리: 커밋 안 된 파일 ${undone.length}개 되돌림`, undone.slice(0, 5));
        await notify(`♻️ 중단된 작업 정리: 커밋 안 된 파일 ${undone.length}개를 되돌렸습니다. 해당 글은 다시 처리됩니다.`);
      }
      // 웹 UI에서 승인된 관계 중 아직 노트에 못 쓴 것(승인 때 다른 단계가 돌고 있었음)을 먼저 반영한다
      const applied = applyApproved();
      let r: T | undefined;
      try {
        r = await fn();
      } finally {
        // 단계가 색인을 만들지 않았으면(할 일이 없었거나 실패) 반영한 관계가 검색·화면에 보이도록 여기서 만든다
        if (applied && !r) await indexNow().catch((e) => log('색인 실패', e.message));
      }
      return r;
    } catch (e: any) {
      const errMsg = errorText(e);
      log(`${name} 오류:`, errMsg);
      await alertOnce(name, `⚠️ ${name} 단계 오류: ${errMsg.slice(0, 300)}`, errMsg);
      return undefined;
    }
  });
}

export type AssetsCommitResult = { ok: true; committed: boolean } | { ok: false; committed: false; error: string };

/**
 * 이번 실행에서 새로 쓴 자산 파일만 명시 경로로 커밋한다.
 * assets 저장소 커밋이 실패해도 원문 수집·색인·증류는 멈추지 않고, 파일은 디스크에 둔 채 색인(staged)에서만 내린다.
 */
export async function commitAssetsBestEffort(
  assets: string[],
  capturedCount: number,
  deps: { commit?: typeof gitCommit; unstage?: typeof gitUnstage; notify?: typeof notify } = {},
): Promise<AssetsCommitResult> {
  const files = [...new Set(assets.filter(Boolean))];
  if (!files.length) return { ok: true, committed: false };
  const commitFn = deps.commit ?? gitCommit;
  const unstageFn = deps.unstage ?? gitUnstage;
  const notifyFn = deps.notify ?? notify;
  const tryCommit = (paths: string[]): { committed: boolean; error?: string } => {
    try {
      return { committed: commitFn(config.assetsDir, `assets: ${capturedCount}건`, paths) };
    } catch (e: any) {
      unstageFn(config.assetsDir, paths);
      return { committed: false, error: gitFailureReason(e) };
    }
  };
  const all = tryCommit(files);
  if (!all.error) return { ok: true, committed: all.committed };
  // 큰 PDF 하나 때문에 다른 글의 이미지까지 빠지지 않게 파일마다 나눠 다시 커밋한다
  const results = files.length > 1 ? files.map((f) => ({ f, ...tryCommit([f]) })) : [{ f: files[0], ...all }];
  const failed = results.filter((r) => r.error);
  if (!failed.length) return { ok: true, committed: true };
  const reason = failed[0].error!;
  log(`assets 커밋 실패(수집·색인·증류는 계속 진행): ${failed.map((r) => r.f).join(', ')} — ${reason}`);
  await notifyFn(`⚠️ assets 저장소 커밋 실패(${failed.length}개 파일): ${reason}\n→ 원문 수집·증류는 계속 진행됩니다. 파일은 디스크에 남아 있습니다. assets 저장소 상태를 확인하세요.`);
  return { ok: false, committed: false, error: reason };
}

export const captureStage = (
  retryWaiting = false,
  deps: {
    runCapture?: (opts: { retryWaiting?: boolean }) => Promise<RunCaptureResult>;
    commitAssets?: typeof commitAssetsBestEffort;
    buildIndex?: typeof buildIndex;
    runProcess?: typeof runProcess;
  } = {},
) =>
  runStage('capture', async () => {
    const res = await (deps.runCapture ?? runCapture)({ retryWaiting });
    if (res.captured) {
      await (deps.commitAssets ?? commitAssetsBestEffort)(res.assets, res.captured);
      const indexFn = deps.buildIndex ?? indexNow;
      await indexFn().catch((e) => log('색인 실패', e.message));
      // 새로 수집된 항목은 같은 실행에서 즉시 triage → reduce까지 처리한다.
      const processed = await (deps.runProcess ?? runProcess)();
      if (processed) await indexFn();
    }
    return res.captured;
  });

export const processStage = () => runStage('process', async () => ((await runProcess()) ? indexNow() : 0));

/** 재증류가 끝났으면(남은 출처 없음 + 새 노트가 모두 주제에 엮임) 빈 주제 지도를 정리하고 알린다 */
export async function wrapUpRedistill() {
  const end = finishRedistill();
  if (!end) return false;
  log(`redistill 마무리: 빈 주제 지도 ${end.pruned.length}개 정리`);
  await notify(`♻️ 재증류 완료: 옛 형식 출처가 더 없습니다. 빈 주제 지도 ${end.pruned.length}개 정리${end.failed ? ` · 실패 ${end.failed}건은 retry로 다시` : ''}.`);
  return true;
}

export const reflectStage = () =>
  runStage('reflect', async () => {
    const more = { overviews: 0 };
    const n = await runReflect(more);
    // 주제에 엮인 새 claim과 같은 주제 claim 사이의 관계를 제안한다. 후보로만 저장하므로 색인과 무관하다
    await runRelate().catch((e) => log('relate 오류:', e.message));
    const wrapped = await wrapUpRedistill();
    // 새 노트가 없어도 개요를 다시 썼으면 검색·화면에 보이게 색인한다
    return n || wrapped || more.overviews ? indexNow() : 0;
  });

/**
 * 옛 형식 원자 노트를 원문에서 다시 증류한다(D24). 새 노트는 곧바로 주제 지도에 다시 엮는다.
 * 남은 출처가 없어지면 빈 주제 지도를 정리한다.
 */
export const redistillStage = (opts: { limit?: number; ids?: string[] } = {}) =>
  runStage('redistill', async () => {
    const r = await runRedistill(opts);
    if (!r.done && !r.failedNow) return 0;
    try {
      // reflect는 한 번에 reflectNotesPerRun개씩 엮는다. 방금 만든 노트를 다 엮을 때까지(최대 5번)
      if (r.done) for (let i = 0; i < 5 && (await runReflect({ refresh: false })); i++);
    } finally {
      // 사람이 확인하지 않아도 되게, 실행마다 증거를 남기고 증거가 나쁘면 스스로 멈춘다(D25)
      // AUDIT_PER_RUN=0이면 표본 재검수를 끈 것이다. '검수 못 함'으로 세지 않는다
      const audit = r.done && config.limits.auditPerRun > 0 ? await auditBatch(r.ids).catch((e) => ({ skipped: `검수 오류: ${String(e.message).slice(0, 120)}` })) : undefined;
      const end = closeRun(r, audit);
      log(end.line);
      await notify(end.line);
      // 노트는 이미 바뀌어 커밋되었다. reflect가 실패해도 지워진 노트가 검색에 남지 않게 색인은 다시 만든다
      if (r.done) await indexNow();
    }
    if (r.done) await wrapUpRedistill();
    return r.done;
  });

/**
 * 이미 처리된 출처에 해설 노트를 채운다(D26). 새로 수집한 글은 증류할 때 함께 받으므로 여기는 그 전의 출처와
 * 그때 받지 못한 출처가 대상이다. 실행마다 증거를 남기고, 증거가 나쁘면 스스로 멈춘다(D25).
 */
export const explainStage = (opts: { limit?: number; ids?: string[]; force?: boolean } = {}) =>
  runStage('explain', async () => {
    const r = await runExplain(opts);
    if (!r.done && !r.failedNow) return 0;
    const end = closeExplainRun(r);
    log(end.line);
    await notify(end.line);
    if (r.done) await indexNow();
    return r.done;
  });

export const backupDailyStage = () =>
  runStage('backup', async () => {
    // 따로 띄운 프로세스에서 돌린다. 백업 폴더가 막혀도 웹·MCP·일정이 멈추지 않는다
    const { dailyBackupIsolated } = await import('./backup.ts');
    const r = await dailyBackupIsolated();
    log(`자동 백업: ${r.out}${r.removed.length ? ` · 오래된 백업 ${r.removed.length}개 정리` : ''}`);
    if (r.warnings.length) await notify(`🗄️ 자동 백업 경고\n${r.warnings.join('\n')}`);
  });

/**
 * 매일 08:00 알림. 소유자가 받는 유일한 정기 신호이므로 항목 하나를 확인하지 못해도 나머지는 보낸다.
 * 확인할 일이 있으면 맨 위에 무엇이 문제이고 무엇을 하면 되는지 적는다.
 */
export async function healthCheck() {
  const unknown: string[] = [];
  const attempt = async <T>(what: string, fn: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e: any) {
      log(`일일 상태 확인 실패(${what}):`, errorText(e));
      unknown.push(what);
      return undefined;
    }
  };
  const ops = await attempt('운영 지표', () => saveOpsSnapshot(3));
  const service = await attempt('백업·원격 저장·일정', serviceAlerts);
  const queue = await attempt('대기열', () => {
    const c = Q.counts();
    const day = Date.now() - 24 * 3_600_000;
    const recent = Q.all().filter((i) => Date.parse(i.created_at) >= day).length;
    const hold = ops ? holdLine(ops.hold) : '';
    return `지난 24시간 수집 ${recent}건 · 대기 ${(c.queued || 0) + (c.captured || 0) + (c.triaged || 0)} · 주제 반영 대기 ${c.reduced || 0} · 보류 ${c.waiting || 0}${hold ? `(${hold})` : ''} · 실패 ${c.failed || 0}${c.failed ? '(다시 시도: npm run cli -- retry)' : ''}`;
  });
  const problems = await attempt('노트 검증', () => verifyAll().length);
  const pending = await attempt('대화 지식 후보', async () => (await import('./conversation-knowledge.ts')).listCandidates('pending').length);
  const relations = await attempt('관계 후보', () => listRelationCandidates('pending').length);
  const old = await attempt('재증류', () => {
    const { pending, failed } = redistillTargets();
    const stopped = redistillStatus().halted;
    return pending.length + failed.length || stopped ? `재증류 남은 출처 ${pending.length}건${failed.length ? ` · 실패 ${failed.length}건` : ''}${stopped ? ` · ⛔ 멈춰 있음(${stopped.reason})` : ''}` : '';
  });
  const explain = await attempt('해설 노트', () => {
    const stopped = explainStatus().halted;
    return stopped ? `해설 노트 채우기 ⛔ 멈춰 있음(${stopped.reason})` : '';
  });
  const exposure = config.role === 'production' ? await attempt('인터넷 공개', async () => (await import('./exposure.ts')).exposureLine()) : '';
  // 운영 지표를 계산하지 못했을 때도 디스크 부족은 알린다
  const disk = ops ? null : diskFree();

  const alerts = [...(ops?.alerts ?? []), ...(service ?? [])];
  if (disk) alerts.push(`운영 지표를 계산하지 못했습니다(디스크 여유 ${gib(disk.bytes)}). → 맥미니에서 npm run cli -- doctor`);
  const others = ops ? ops.suggestions.filter((s) => s !== ALL_CLEAR && !ops.alerts.includes(s)) : [];
  if (!others.length && !alerts.length && !unknown.length) others.push(ALL_CLEAR);
  const lines = [
    `📋 일일 상태 ${timeParts(new Date()).day}`,
    ...(alerts.length ? [`⚠️ 확인할 일 ${alerts.length}가지`, ...alerts.map((a, i) => `${i + 1}. ${a}`), ''] : []),
    queue,
    ops && `최근 3일 수집 성공률 ${ops.capture_rate}% · 부분 저장 ${ops.partial_rate}% · 원자 노트 ${ops.claims}개`,
    problems !== undefined && `검증 문제 ${problems}건${pending ? ` · 대화 지식 후보 ${pending}건 검토 대기(웹 UI 운영 화면)` : ''}${relations ? ` · 관계 후보 ${relations}건 검토 대기(/ops/relations)` : ''}`,
    old,
    explain,
    exposure,
    unknown.length > 0 && `확인하지 못한 항목: ${unknown.join(', ')} (이유는 serve.log)`,
    others.length > 0 && `진단: ${others[0]}`,
  ];
  await notify(lines.filter((l) => typeof l === 'string' && (l || alerts.length)).join('\n').replace(/\n{3,}/g, '\n\n'));
}

// ---------------- 스케줄러 ----------------
export type ScheduleSlot = [key: string, at: string, fn: () => Promise<unknown>];

const isLockBusy = (r: unknown): boolean => !!r && typeof r === 'object' && 'ran' in r && (r as { ran?: unknown }).ran === false;

const timeParts = (d: Date) => ({
  hm: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  day: d.toLocaleDateString('sv'),
});

type ScheduleState = Record<string, string>;

/** 일정 기록을 저장한다. 디스크가 가득 차도 던지지 않는다(이 프로세스 안의 기록으로 계속 돈다) */
function saveSchedule(statePath: string, st: ScheduleState) {
  try {
    keepCorrupt(statePath);
    writeJson(statePath, st);
  } catch (e: any) {
    log('일정 기록을 저장하지 못했습니다:', errorText(e));
  }
}

/**
 * 오늘 시작했지만 끝내지 못한 슬롯의 표시: "날짜#시작한 횟수". 다른 단계가 돌고 있어 미뤘거나(0번) 도는 중에 서버가 꺼진 것(1번)은
 * 다시 켠 뒤 돌린다. 두 번 시작하고도 끝나지 않았으면 그 슬롯이 서버를 끄는 것일 수 있어 내일로 넘긴다.
 */
const openKey = (key: string) => `${key}:open`;
const starts = (st: ScheduleState, key: string, day: string) => (st[openKey(key)]?.startsWith(`${day}#`) ? Number(st[openKey(key)].slice(day.length + 1)) : -1);
const unfinished = (st: ScheduleState, key: string, day: string) => {
  const n = starts(st, key, day);
  return st[key] !== day && (n === 0 || n === 1);
};

/**
 * 켤 때 지난 슬롯을 한꺼번에 돌리지 않도록 오늘 지난 슬롯은 표시만 한다.
 * 오늘 미뤘거나 도는 중에 꺼진 슬롯은 표시하지 않아 이어서 돈다.
 * rerun에 든 슬롯은 표시를 지워, 시각이 지났으면 첫 tick에서 한 번 돈다(오래 밀린 백업).
 */
export function initScheduleState(slots: ScheduleSlot[], statePath: string, nowDate = new Date(), rerun: string[] = []) {
  const { hm, day } = timeParts(nowDate);
  const st = readStateFile<ScheduleState>(statePath).value as ScheduleState;
  for (const [key, at] of slots) {
    if (rerun.includes(key)) delete st[key];
    else if (hm >= at && !unfinished(st, key, day)) st[key] = day;
  }
  saveSchedule(statePath, st);
  return st;
}

export function createScheduler(opts: {
  slots: ScheduleSlot[];
  statePath: string;
  hasQueued: () => boolean;
  runCapture: () => Promise<unknown>;
  now?: () => Date;
  /** initScheduleState가 돌려준 기록. 파일에 쓰지 못했거나 도는 중에 파일이 깨져도 같은 일정을 다시 돌리지 않는다 */
  initial?: ScheduleState;
  onTick?: () => void;
}) {
  const nowFn = opts.now ?? (() => new Date());
  let ticking = false;
  const known: ScheduleState = { ...opts.initial };
  const tick = async (): Promise<boolean> => {
    if (ticking) return false;
    ticking = true;
    try {
      opts.onTick?.();
      const { hm, day } = timeParts(nowFn());
      const file = readStateFile<ScheduleState>(opts.statePath);
      const st = { ...file.value, ...known } as ScheduleState;
      if (file.corrupt) saveSchedule(opts.statePath, st);
      const markDone = (key: string) => {
        st[key] = known[key] = day;
        delete st[openKey(key)];
        delete known[openKey(key)];
        saveSchedule(opts.statePath, st);
      };
      const markOpen = (key: string, n: number) => {
        st[openKey(key)] = known[openKey(key)] = `${day}#${n}`;
        saveSchedule(opts.statePath, st);
      };
      for (const [key, at, fn] of opts.slots) {
        if (hm >= at && st[key] !== day) {
          log(`일정 실행: ${key}`);
          const before = Math.max(0, starts(st, key, day));
          markOpen(key, before + 1);
          let res: unknown;
          try {
            res = await fn();
          } catch (e: any) {
            const errMsg = errorText(e);
            log(`일정 오류(${key}):`, errMsg);
            markDone(key);
            await alertOnce(`일정 ${key}`, `⚠️ ${at} 일정(${key})이 실패했습니다: ${errMsg.slice(0, 300)}\n→ 다른 일정은 계속 돌고, 이 일정은 내일 ${at}에 다시 시도합니다.`, errMsg);
            continue;
          }
          if (isLockBusy(res)) {
            log(`일정 보류(${key}): 다른 단계 실행 중 — 다음 주기에 재시도`);
            markOpen(key, before);
            continue;
          }
          markDone(key);
        }
      }
      try {
        if (opts.hasQueued()) await opts.runCapture();
      } catch (e: any) {
        const errMsg = errorText(e);
        log('수집 시작 오류:', errMsg);
        await alertOnce('capture', `⚠️ 새로 들어온 글을 수집하지 못하고 있습니다: ${errMsg.slice(0, 300)}\n→ 1분마다 다시 시도합니다.`, errMsg);
      }
      return true;
    } finally {
      ticking = false;
    }
  };
  return { tick, isTicking: () => ticking };
}
