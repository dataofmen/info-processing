import { config } from './config.ts';
import * as Q from './queue.ts';
import { log, readJson, rotateLog, withLock, withLockStatus, writeJson } from './util.ts';
import { initKnowledge } from './init.ts';
import { redistillStatus, redistillTargets, resumeRedistill, retryRedistill } from './stages/redistill.ts';
import { explainStatus, explainTargets, resumeExplain, retryExplain } from './stages/explain.ts';
import { retryFailedApplies } from './relations.ts';
import { buildIndex } from './indexer.ts';
import { verifyAll } from './verify.ts';
import { loginSession } from './capture/browser.ts';
import {
  alertOnce,
  backupDailyStage,
  captureStage,
  createScheduler,
  errorText,
  explainStage,
  healthCheck,
  initScheduleState,
  makeIndex,
  processStage,
  redistillStage,
  reflectStage,
  useIsolatedIndex,
  type ScheduleSlot,
} from './pipeline.ts';
import { BACKUP_OLD_MS, saveOpsSnapshot } from './ops.ts';
import fs from 'node:fs';
import path from 'node:path';

const [cmd, ...args] = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

function scheduleCaptureAfterEnqueue() {
  let timer: NodeJS.Timeout | null = null;
  Q.onEnqueue(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => captureStage().catch((e) => log('수집 시작 오류(다음 주기에 재시도):', errorText(e))), 3000);
  });
}

/** 웹 UI를 열지 못해 끝날 때의 알림. launchd가 30초마다 다시 켜므로 프로세스가 바뀌어도 6시간에 한 번만 보낸다 */
async function alertWebFailure(why: string) {
  const { notify } = await import('./notify.ts');
  const mark = path.join(config.stateDir, 'web-port-alert.json');
  if (Date.now() - Date.parse(readJson<{ at?: string }>(mark, {}).at ?? '') < 6 * 3_600_000) return;
  try {
    writeJson(mark, { at: new Date().toISOString() });
  } catch {}
  await notify(`⛔ 서비스를 시작하지 못했습니다. 수집·일정·웹 UI가 모두 멈춰 있습니다.\n${why}`);
}

/** 처음 색인. 단계가 만드는 색인을 더 오래된 내용으로 덮어쓰지 않게 잠금 안에서 만든다 */
async function firstIndex() {
  try {
    const r = await withLockStatus('pipeline', makeIndex);
    // 다른 프로세스가 단계를 돌리는 중이면 그 단계가 색인을 만든다. 색인이 아예 없을 때만 직접 만든다
    if (!r.ran && !fs.existsSync(config.indexDb)) await makeIndex();
  } catch (e: any) {
    log('초기 색인 실패', errorText(e));
  }
}

async function serve() {
  useIsolatedIndex();
  try {
    initKnowledge();
  } catch (e: any) {
    log('지식 저장소 준비 실패:', errorText(e));
    await alertOnce('시작', `⚠️ 서비스는 켜졌지만 지식 저장소를 준비하지 못했습니다: ${errorText(e).slice(0, 300)}\n→ 맥미니에서 npm run cli -- doctor 로 확인하세요.`);
  }
  // 웹과 MCP를 먼저 연다. 색인은 오래 걸릴 수 있고, 그동안은 이전 색인으로 답한다
  const { startWeb } = await import('./web/server.ts');
  const { mcpHttp } = await import('./mcp.ts');
  try {
    await startWeb();
    fs.rmSync(path.join(config.stateDir, 'web-port-alert.json'), { force: true });
  } catch (e: any) {
    // 이미 다른 serve가 떠 있을 때도 여기로 온다. 일정을 두 곳에서 돌리지 않도록 끝낸다
    await alertWebFailure(e.message);
    throw e;
  }
  mcpHttp();
  const { watchExposure } = await import('./exposure.ts');
  watchExposure((await import('./notify.ts')).notify, log);
  // vault 다리(D27): 활성 에포트를 읽으려고 vault 사본을 시작할 때와 30분마다 받아 온다(vault에 쓰지는 않는다)
  if (config.vault.dir) {
    const { syncVault } = await import('./efforts.ts');
    syncVault();
    setInterval(syncVault, 30 * 60_000).unref();
  }
  scheduleCaptureAfterEnqueue();
  const { startTelegramInbound } = await import('./telegram-inbound.ts');
  startTelegramInbound();

  // 일정(맥미니 로컬 시각). 같은 날 같은 슬롯은 한 번만. 잠금 사용 중이면 완료 표시하지 않고 다음 주기에 재시도한다.
  const SLOTS: ScheduleSlot[] = [
    ['process-noon', '12:00', processStage],
    ['process-evening', '19:00', processStage],
    ['process-night', '02:00', processStage],
    ['reflect', '03:30', reflectStage],
    ['backup', '05:00', backupDailyStage],
    // 기존 노트 재증류. REDISTILL_PER_RUN을 정한 동안만, 남은 출처가 있을 때만 돈다(백업 뒤, 아침 점검 전)
    ...(config.limits.redistillPerRun ? [['redistill', '05:20', async () => (redistillTargets().pending.length ? redistillStage({ limit: config.limits.redistillPerRun }) : 0)] as ScheduleSlot] : []),
    ['health', '08:00', healthCheck],
    // 기존 출처에 해설 노트 채우기. EXPLAIN_PER_RUN을 정한 동안만, 해설 없는 출처가 있을 때만 돈다(아침 점검 뒤, 낮 처리 전)
    ...(config.limits.explainPerRun ? [['explain', '09:00', async () => (explainTargets().pending.length ? explainStage({ limit: config.limits.explainPerRun }) : 0)] as ScheduleSlot] : []),
    ['ops-snapshot', '08:05', async () => { saveOpsSnapshot(3); }],
    ['retry-login', '08:10', () => captureStage(true)],
  ];
  const serveLog = path.join(config.stateDir, 'serve.log');
  const safeRotateLog = () => {
    try {
      rotateLog(serveLog);
    } catch (e: any) {
      log('로그 로테이션 실패:', e.message);
    }
  };
  safeRotateLog();
  const statePath = path.join(config.stateDir, 'schedule.json');
  // 꺼져 있던 동안 백업이 이틀 넘게 밀렸으면, 오늘 시각이 지났어도 한 번 만든다
  const { latestBackupSafe } = await import('./backup.ts');
  const last = await latestBackupSafe();
  const overdue = last !== 'blocked' && (!last || Date.now() - last.at.getTime() > BACKUP_OLD_MS);
  const initial = initScheduleState(SLOTS, statePath, new Date(), overdue ? ['backup'] : []);
  const { tick } = createScheduler({
    slots: SLOTS,
    statePath,
    initial,
    hasQueued: () => Q.all().some((i) => i.status === 'queued'),
    runCapture: () => captureStage(),
    onTick: safeRotateLog,
  });
  setInterval(() => tick().catch((e) => log('tick 오류', e.message)), 60_000);
  // 재시작 직후: 수집만 되고 증류를 기다리던 글은 다음 일정까지 미루지 않고 바로 처리한다.
  // 잠금을 같은 프로세스가 쥐고 있으면 건너뛰므로 tick이 끝난 뒤에 순서대로 돌린다.
  (async () => {
    await firstIndex();
    await tick();
    if (Q.all().some((i) => i.status === 'captured' || i.status === 'triaged')) {
      log('재시작: 밀린 분류·증류 처리');
      await processStage();
    }
  })().catch((e) => log('시작 처리 오류', e.message));
}

async function main() {
  switch (cmd) {
    case 'init':
      initKnowledge();
      return log('knowledge 초기화:', config.knowledgeDir);
    case 'add': {
      const memoAt = args.indexOf('--memo');
      const memo = opt('--memo');
      const targets = args.filter((a, i) => a !== '--deep' && (memoAt < 0 || (i !== memoAt && i !== memoAt + 1)));
      const unknown = targets.filter((a) => a.startsWith('--'));
      if (!targets.length || unknown.length || (memoAt >= 0 && !memo)) {
        if (unknown.length) log(`모르는 옵션: ${unknown.join(' ')}`);
        log('추가한 글이 없습니다. 사용법: npm run cli -- add <https://주소> [<https://주소> ...] [--deep] [--memo "메모"]');
        process.exitCode = 1;
        return;
      }
      initKnowledge();
      for (const u of targets) {
        try {
          const r = Q.enqueue({ url: u, memo, forceDeep: flag('--deep'), origin: 'cli' });
          const note = Q.memoNote(r);
          log(`${r.duplicate ? (r.promoted ? '깊게로 올림' : '이미 저장됨') : r.requeued ? '다시 수집' : '추가'}: ${r.item.id} (${Q.statusLabel(r.item.status)})${note ? ` · ${note}` : ''}`);
        } catch (e: any) {
          log(`추가하지 못함: ${u} (${e.message})`);
          process.exitCode = 1;
        }
      }
      return;
    }
    case 'capture':
      return void (await captureStage(flag('--retry')));
    case 'process':
      return void (await processStage());
    case 'reflect':
      return void (await reflectStage());
    case 'redistill': {
      const ids = args.filter((a) => /^\d{8}-[\w-]+$/.test(a));
      if (flag('--status')) return console.log(JSON.stringify({ ...redistillTargets(), ...redistillStatus() }, null, 2));
      return void (await redistillStage({ ids, limit: Number(opt('--limit') || config.limits.redistillPerRun || 10) }));
    }
    case 'explain': {
      const ids = args.filter((a) => /^\d{8}-[\w-]+$/.test(a));
      if (flag('--status')) return console.log(JSON.stringify({ ...explainTargets(), ...explainStatus() }, null, 2));
      return void (await explainStage({ ids, limit: Number(opt('--limit') || config.limits.explainPerRun || 10), force: flag('--force') }));
    }
    case 'run': // 전 단계 한 번에
      await captureStage(true);
      await processStage();
      await reflectStage();
      return;
    case 'index':
      return void (await buildIndex({ embeddings: !flag('--no-embed') }));
    case 'verify': {
      const p = verifyAll();
      p.forEach((x) => console.log('-', x));
      return log(`검증 문제 ${p.length}건`);
    }
    case 'status':
      return console.log(Q.counts());
    case 'health':
      return healthCheck();
    case 'ops':
      return console.log(JSON.stringify(saveOpsSnapshot(Number(opt('--days') || 3)), null, 2));
    case 'retry': {
      const redo = retryRedistill();
      if (redo) log(`재증류 재시도: ${redo}건`);
      if (resumeRedistill()) log('재증류 멈춤 해제');
      const reExplain = retryExplain();
      if (reExplain) log(`해설 노트 재시도: ${reExplain}건`);
      if (resumeExplain()) log('해설 노트 채우기 멈춤 해제');
      const again = retryFailedApplies();
      if (again) log(`관계 반영 재시도: ${again}건(다음 단계 시작 때)`);
      for (const i of Q.all().filter((i) => i.relations === 'failed')) {
        Q.save(Object.assign(i, { relations: 'pending' }));
        log('관계 제안 재시도:', i.id);
      }
      for (const i of Q.all().filter((i) => i.status === 'failed' || (i.status === 'waiting' && flag('--waiting')))) {
        // 원문 파일이 지워졌으면 이어서 처리할 것이 없다. 처음부터 다시 수집한다
        if (Q.rawMissing(i)) {
          Q.save(Object.assign(i, { status: 'queued', raw: undefined, tier: undefined, relations: undefined, reduce_base: undefined, attempts: 0, error: undefined, waiting_stage: undefined }));
          log('원문 파일이 없어 다시 수집:', i.id);
          continue;
        }
        Q.save(Object.assign(i, { status: i.raw ? 'captured' : 'queued', attempts: i.raw ? i.attempts : 0, error: undefined, waiting_stage: undefined }));
        log('재시도 대기열:', i.id);
      }
      return;
    }
    case 'doctor': {
      const { doctor, formatChecks } = await import('./doctor.ts');
      const checks = await doctor();
      console.log(formatChecks(checks));
      if (checks.some((c) => c.level === 'fail')) process.exitCode = 1;
      return;
    }
    case 'backup': {
      const { backup } = await import('./backup.ts');
      const r = await withLock('pipeline', async () => backup({ out: opt('--out'), withAssets: flag('--with-assets') }));
      if (!r) return void (process.exitCode = 1);
      r.warnings.forEach((w) => log('⚠️', w));
      return log(`백업: ${r.out} (상태 ${r.manifest.state.join(', ') || '없음'} · 저장소 ${Object.entries(r.manifest.repos).filter(([, v]) => v.bundled).map(([k]) => k).join(', ') || '없음'})`);
    }
    case 'restore': {
      const file = args.find((a) => !a.startsWith('--'));
      if (!file) throw new Error('사용법: restore <백업.tar.gz> [--force]');
      const { restore } = await import('./backup.ts');
      // 서비스가 단계를 돌리는 중이면 잠금 때문에 건너뛴다. 옮길 때는 서비스를 멈춘 뒤 실행한다.
      const r = await withLock('pipeline', async () => restore(file, { force: flag('--force') }));
      if (!r) return void (process.exitCode = 1);
      r.done.forEach((d) => log('복원:', d));
      r.skipped.forEach((s) => log('건너뜀:', s));
      if (!r.knowledge) {
        log(`지식 저장소가 복원되지 않았습니다(${config.knowledgeDir}). 이 상태로 init을 실행하면 빈 저장소가 만들어집니다. 지식 저장소가 든 백업으로 다시 복원하세요`);
        return void (process.exitCode = 1);
      }
      return log('다음: npm run cli -- init && npm run cli -- index && npm run cli -- doctor');
    }
    case 'login':
      return loginSession();
    case 'mcp':
      return (await import('./mcp.ts')).mcpStdio();
    case 'web':
      return (await import('./web/server.ts')).startWeb();
    case 'serve':
      // 웹·MCP·일정이 함께 돌며 knowledge에 쓰고 push·알림까지 한다. 쓰는 기기는 하나여야 한다
      if (config.role !== 'production') {
        console.error('serve는 운영 기기에서만 실행합니다. 이 기기가 운영 기기라면 .env에 PIPELINE_ROLE=production 을 적으세요.\n개발용 기기에서 화면만 볼 때는 npm run cli -- web, MCP는 npm run mcp');
        return void (process.exitCode = 1);
      }
      return serve();
    default:
      console.log(`사용법: npm run cli -- <명령>
  init | add <url...> [--deep] [--memo 메모] | capture [--retry] | process | reflect | run
  redistill [--limit 10] [--status] [<출처 id>...]
  explain [--limit 10] [--status] [--force] [<출처 id>...]
  index [--no-embed] | verify | status | health | ops [--days 3] | retry [--waiting] | login | mcp | web | serve
  doctor | backup [--out 파일] [--with-assets] | restore <백업.tar.gz> [--force]`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
