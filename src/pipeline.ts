import { config } from './config.ts';
import * as Q from './queue.ts';
import { gitCommit, gitFailureReason, gitUnstage, log, readJson, recoverInterrupted, withLockStatus, writeJson, type LockResult } from './util.ts';
import { runCapture, type RunCaptureResult } from './stages/capture.ts';
import { runProcess } from './stages/process.ts';
import { runReflect } from './stages/reflect.ts';
import { runRelate } from './stages/relate.ts';
import { closeRun, finishRedistill, redistillStatus, redistillTargets, runRedistill } from './stages/redistill.ts';
import { closeExplainRun, explainStatus, runExplain } from './stages/explain.ts';
import { auditBatch } from './audit.ts';
import { applyApproved, listRelationCandidates } from './relations.ts';
import { buildIndex } from './indexer.ts';
import { verifyAll } from './verify.ts';
import { notify } from './notify.ts';
import { saveOpsSnapshot } from './ops.ts';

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
        if (applied && !r) await buildIndex().catch((e) => log('색인 실패', e.message));
      }
      return r;
    } catch (e: any) {
      const errMsg = e?.stderr ? gitFailureReason(e) : String(e?.message || e);
      log(`${name} 오류:`, errMsg);
      await notify(`⚠️ ${name} 단계 오류: ${errMsg.slice(0, 300)}`);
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
  try {
    const committed = commitFn(config.assetsDir, `assets: ${capturedCount}건`, files);
    return { ok: true, committed };
  } catch (e: any) {
    unstageFn(config.assetsDir, files);
    const reason = gitFailureReason(e);
    log(`assets 커밋 실패(수집·색인·증류는 계속 진행): ${reason}`);
    await notifyFn(`⚠️ assets 저장소 커밋 실패(${files.length}개 파일): ${reason}\n→ 원문 수집·증류는 계속 진행됩니다. assets 저장소 상태를 확인하세요.`);
    return { ok: false, committed: false, error: reason };
  }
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
      const indexFn = deps.buildIndex ?? buildIndex;
      await indexFn().catch((e) => log('색인 실패', e.message));
      // 새로 수집된 항목은 같은 실행에서 즉시 triage → reduce까지 처리한다.
      const processed = await (deps.runProcess ?? runProcess)();
      if (processed) await indexFn();
    }
    return res.captured;
  });

export const processStage = () => runStage('process', async () => ((await runProcess()) ? buildIndex() : 0));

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
    const n = await runReflect();
    // 주제에 엮인 새 claim과 같은 주제 claim 사이의 관계를 제안한다. 후보로만 저장하므로 색인과 무관하다
    await runRelate().catch((e) => log('relate 오류:', e.message));
    const wrapped = await wrapUpRedistill();
    return n || wrapped ? buildIndex() : 0;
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
      if (r.done) for (let i = 0; i < 5 && (await runReflect()); i++);
    } finally {
      // 사람이 확인하지 않아도 되게, 실행마다 증거를 남기고 증거가 나쁘면 스스로 멈춘다(D25)
      // AUDIT_PER_RUN=0이면 표본 재검수를 끈 것이다. '검수 못 함'으로 세지 않는다
      const audit = r.done && config.limits.auditPerRun > 0 ? await auditBatch(r.ids).catch((e) => ({ skipped: `검수 오류: ${String(e.message).slice(0, 120)}` })) : undefined;
      const end = closeRun(r, audit);
      log(end.line);
      await notify(end.line);
      // 노트는 이미 바뀌어 커밋되었다. reflect가 실패해도 지워진 노트가 검색에 남지 않게 색인은 다시 만든다
      if (r.done) await buildIndex();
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
    if (r.done) await buildIndex();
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

export async function healthCheck() {
  const c = Q.counts();
  const today = new Date().toISOString().slice(0, 10);
  const todays = Q.all().filter((i) => i.created_at.startsWith(today)).length;
  const problems = verifyAll();
  const ops = saveOpsSnapshot(3);
  const action = ops.suggestions[0] || '이상 징후 없음';
  const { exposureLine } = await import('./exposure.ts');
  const exposure = config.role === 'production' ? `\n${await exposureLine()}` : '';
  const { listCandidates } = await import('./conversation-knowledge.ts');
  const pending = listCandidates('pending').length;
  const relations = listRelationCandidates('pending').length;
  const old = redistillTargets();
  const stopped = redistillStatus().halted;
  const exHalted = explainStatus().halted;
  const exLine = exHalted ? `\n해설 노트 채우기 ⛔ 멈춰 있음(${exHalted.reason})` : '';
  const oldLine = old.pending.length + old.failed.length ? `\n재증류 남은 출처 ${old.pending.length}건${old.failed.length ? ` · 실패 ${old.failed.length}건` : ''}${stopped ? ` · ⛔ 멈춰 있음(${stopped.reason})` : ''}` : '';
  await notify(
    `📋 일일 상태 ${today}\n수집 ${todays}건 · 대기 ${(c.queued || 0) + (c.captured || 0) + (c.triaged || 0)} · 주제 반영 대기 ${c.reduced || 0} · 보류 ${c.waiting || 0} · 실패 ${c.failed || 0}\n최근 3일 수집 성공률 ${ops.capture_rate}% · 부분 저장 ${ops.partial_rate}% · 원자 노트 ${ops.claims}개\n검증 문제 ${problems.length}건${pending ? ` · 대화 지식 후보 ${pending}건 검토 대기(웹 UI 운영 화면)` : ''}${relations ? ` · 관계 후보 ${relations}건 검토 대기(/ops/relations)` : ''}${oldLine}${exLine}${exposure}\n진단: ${action}`,
  );
}

// ---------------- 스케줄러 ----------------
export type ScheduleSlot = [key: string, at: string, fn: () => Promise<unknown>];

const isLockBusy = (r: unknown): boolean => !!r && typeof r === 'object' && 'ran' in r && (r as { ran?: unknown }).ran === false;

const timeParts = (d: Date) => ({
  hm: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  day: d.toLocaleDateString('sv'),
});

/** 처음 켤 때 지난 슬롯을 한꺼번에 돌리지 않도록 오늘 지난 슬롯은 표시만 한다 */
export function initScheduleState(slots: ScheduleSlot[], statePath: string, nowDate = new Date()) {
  const { hm, day } = timeParts(nowDate);
  const st = readJson<Record<string, string>>(statePath, {});
  for (const [key, at] of slots) if (hm >= at && !st[key]) st[key] = day;
  writeJson(statePath, st);
  return st;
}

export function createScheduler(opts: {
  slots: ScheduleSlot[];
  statePath: string;
  hasQueued: () => boolean;
  runCapture: () => Promise<unknown>;
  now?: () => Date;
  onTick?: () => void;
}) {
  const nowFn = opts.now ?? (() => new Date());
  let ticking = false;
  const tick = async (): Promise<boolean> => {
    if (ticking) return false;
    ticking = true;
    try {
      opts.onTick?.();
      const { hm, day } = timeParts(nowFn());
      const st = readJson<Record<string, string>>(opts.statePath, {});
      for (const [key, at, fn] of opts.slots) {
        if (hm >= at && st[key] !== day) {
          log(`일정 실행: ${key}`);
          let res: unknown;
          try {
            res = await fn();
          } catch (e: any) {
            const errMsg = e?.stderr ? gitFailureReason(e) : String(e?.message || e);
            log(`일정 오류(${key}):`, errMsg);
            st[key] = day;
            writeJson(opts.statePath, st);
            continue;
          }
          if (isLockBusy(res)) {
            log(`일정 보류(${key}): 다른 단계 실행 중 — 다음 주기에 재시도`);
            continue;
          }
          st[key] = day;
          writeJson(opts.statePath, st);
        }
      }
      if (opts.hasQueued()) await opts.runCapture();
      return true;
    } finally {
      ticking = false;
    }
  };
  return { tick, isTicking: () => ticking };
}
