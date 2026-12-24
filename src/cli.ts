import { config } from './config.ts';
import * as Q from './queue.ts';
import { log, rotateLog, withLock } from './util.ts';
import { initKnowledge } from './init.ts';
import { redistillStatus, redistillTargets, resumeRedistill, retryRedistill } from './stages/redistill.ts';
import { explainStatus, explainTargets, resumeExplain, retryExplain } from './stages/explain.ts';
import { retryFailedApplies } from './relations.ts';
import { buildIndex } from './indexer.ts';
import { verifyAll } from './verify.ts';
import { loginSession } from './capture/browser.ts';
import { saveOpsSnapshot } from './ops.ts';
import {
  backupDailyStage,
  captureStage,
  createScheduler,
  explainStage,
  healthCheck,
  initScheduleState,
  processStage,
  redistillStage,
  reflectStage,
  type ScheduleSlot,
} from './pipeline.ts';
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
    timer = setTimeout(() => captureStage(), 3000);
  });
}

async function serve() {
  initKnowledge();
  await buildIndex().catch((e) => log('초기 색인 실패', e.message));
  const { startWeb } = await import('./web/server.ts');
  const { mcpHttp } = await import('./mcp.ts');
  startWeb();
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
  initScheduleState(SLOTS, statePath);
  const { tick } = createScheduler({
    slots: SLOTS,
    statePath,
    hasQueued: () => Q.all().some((i) => i.status === 'queued'),
    runCapture: () => captureStage(),
    onTick: safeRotateLog,
  });
  setInterval(() => tick().catch((e) => log('tick 오류', e.message)), 60_000);
  // 재시작 직후: 수집만 되고 증류를 기다리던 글은 다음 일정까지 미루지 않고 바로 처리한다.
  // 잠금을 같은 프로세스가 쥐고 있으면 건너뛰므로 tick이 끝난 뒤에 순서대로 돌린다.
  (async () => {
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
      initKnowledge();
      for (const u of args.filter((a) => /^https?:/.test(a))) {
        try {
          const r = Q.enqueue({ url: u, memo: opt('--memo'), forceDeep: flag('--deep'), origin: 'cli' });
          log(r.duplicate ? `중복: ${r.item.id} (${r.item.status})` : `추가: ${r.item.id}`);
        } catch (e: any) {
          log(`건너뜀: ${e.message}`);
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
