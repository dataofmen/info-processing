import { config } from './config.ts';
import * as Q from './queue.ts';
import { gitCommit, log, readJson, recoverInterrupted, rotateLog, withLock, writeJson } from './util.ts';
import { initKnowledge } from './init.ts';
import { runCapture } from './stages/capture.ts';
import { runProcess } from './stages/process.ts';
import { runReflect } from './stages/reflect.ts';
import { runRelate } from './stages/relate.ts';
import { closeRun, finishRedistill, redistillStatus, redistillTargets, resumeRedistill, retryRedistill, runRedistill } from './stages/redistill.ts';
import { closeExplainRun, explainStatus, explainTargets, resumeExplain, retryExplain, runExplain } from './stages/explain.ts';
import { auditBatch } from './audit.ts';
import { applyApproved, listRelationCandidates, retryFailedApplies } from './relations.ts';
import { buildIndex } from './indexer.ts';
import { verifyAll } from './verify.ts';
import { notify } from './notify.ts';
import { loginSession } from './capture/browser.ts';
import { saveOpsSnapshot } from './ops.ts';
import path from 'node:path';

const [cmd, ...args] = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

async function stage(name: string, fn: () => Promise<unknown>) {
  return withLock('pipeline', async () => {
    try {
      const undone = recoverInterrupted(config.knowledgeDir);
      if (undone.length) {
        log(`중단된 작업 정리: 커밋 안 된 파일 ${undone.length}개 되돌림`, undone.slice(0, 5));
        await notify(`♻️ 중단된 작업 정리: 커밋 안 된 파일 ${undone.length}개를 되돌렸습니다. 해당 글은 다시 처리됩니다.`);
      }
      // 웹 UI에서 승인된 관계 중 아직 노트에 못 쓴 것(승인 때 다른 단계가 돌고 있었음)을 먼저 반영한다
      const applied = applyApproved();
      let r: unknown;
      try {
        r = await fn();
      } finally {
        // 단계가 색인을 만들지 않았으면(할 일이 없었거나 실패) 반영한 관계가 검색·화면에 보이도록 여기서 만든다
        if (applied && !r) await buildIndex().catch((e) => log('색인 실패', e.message));
      }
      return r;
    } catch (e: any) {
      log(`${name} 오류:`, e.message);
      await notify(`⚠️ ${name} 단계 오류: ${e.message.slice(0, 300)}`);
    }
  });
}

const capture = (retryWaiting = false) =>
  stage('capture', async () => {
    const n = await runCapture({ retryWaiting });
    if (n) {
      gitCommit(config.assetsDir, `assets: ${n}건`);
      await buildIndex();
      // 새로 수집된 항목은 같은 실행에서 즉시 triage → reduce까지 처리한다.
      const processed = await runProcess();
      if (processed) await buildIndex();
    }
    return n;
  });
const process_ = () => stage('process', async () => ((await runProcess()) ? buildIndex() : 0));
const reflect = () =>
  stage('reflect', async () => {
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
const redistill = (opts: { limit?: number; ids?: string[] } = {}) =>
  stage('redistill', async () => {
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
const explainNotes = (opts: { limit?: number; ids?: string[]; force?: boolean } = {}) =>
  stage('explain', async () => {
    const r = await runExplain(opts);
    if (!r.done && !r.failedNow) return 0;
    const end = closeExplainRun(r);
    log(end.line);
    await notify(end.line);
    if (r.done) await buildIndex();
    return r.done;
  });
/** 재증류가 끝났으면(남은 출처 없음 + 새 노트가 모두 주제에 엮임) 빈 주제 지도를 정리하고 알린다 */
async function wrapUpRedistill() {
  const end = finishRedistill();
  if (!end) return false;
  log(`redistill 마무리: 빈 주제 지도 ${end.pruned.length}개 정리`);
  await notify(`♻️ 재증류 완료: 옛 형식 출처가 더 없습니다. 빈 주제 지도 ${end.pruned.length}개 정리${end.failed ? ` · 실패 ${end.failed}건은 retry로 다시` : ''}.`);
  return true;
}
const backupDaily = () =>
  stage('backup', async () => {
    // 따로 띄운 프로세스에서 돌린다. 백업 폴더가 막혀도 웹·MCP·일정이 멈추지 않는다
    const { dailyBackupIsolated } = await import('./backup.ts');
    const r = await dailyBackupIsolated();
    log(`자동 백업: ${r.out}${r.removed.length ? ` · 오래된 백업 ${r.removed.length}개 정리` : ''}`);
    if (r.warnings.length) await notify(`🗄️ 자동 백업 경고\n${r.warnings.join('\n')}`);
  });

async function health() {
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

function scheduleCaptureAfterEnqueue() {
  let timer: NodeJS.Timeout | null = null;
  Q.onEnqueue(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => capture(), 3000);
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
  watchExposure(notify, log);
  // vault 다리(D27): 활성 에포트를 읽으려고 vault 사본을 시작할 때와 30분마다 받아 온다(vault에 쓰지는 않는다)
  if (config.vault.dir) {
    const { syncVault } = await import('./efforts.ts');
    syncVault();
    setInterval(syncVault, 30 * 60_000).unref();
  }
  scheduleCaptureAfterEnqueue();
  const { startTelegramInbound } = await import('./telegram-inbound.ts');
  startTelegramInbound();

  // 일정(맥미니 로컬 시각). 같은 날 같은 슬롯은 한 번만.
  const SLOTS: [string, string, () => Promise<unknown>][] = [
    ['process-noon', '12:00', process_],
    ['process-evening', '19:00', process_],
    ['process-night', '02:00', process_],
    ['reflect', '03:30', reflect],
    ['backup', '05:00', backupDaily],
    // 기존 노트 재증류. REDISTILL_PER_RUN을 정한 동안만, 남은 출처가 있을 때만 돈다(백업 뒤, 아침 점검 전)
    ...(config.limits.redistillPerRun ? [['redistill', '05:20', async () => (redistillTargets().pending.length ? redistill({ limit: config.limits.redistillPerRun }) : 0)] as [string, string, () => Promise<unknown>]] : []),
    ['health', '08:00', health],
    // 기존 출처에 해설 노트 채우기. EXPLAIN_PER_RUN을 정한 동안만, 해설 없는 출처가 있을 때만 돈다(아침 점검 뒤, 낮 처리 전)
    ...(config.limits.explainPerRun ? [['explain', '09:00', async () => (explainTargets().pending.length ? explainNotes({ limit: config.limits.explainPerRun }) : 0)] as [string, string, () => Promise<unknown>]] : []),
    ['ops-snapshot', '08:05', async () => { saveOpsSnapshot(3); }],
    ['retry-login', '08:10', () => capture(true)],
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
  const tick = async () => {
    safeRotateLog();
    const d = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const day = d.toLocaleDateString('sv');
    const st = readJson<Record<string, string>>(statePath, {});
    for (const [key, at, fn] of SLOTS) {
      if (hm >= at && st[key] !== day) {
        st[key] = day;
        writeJson(statePath, st);
        log(`일정 실행: ${key}`);
        await fn();
      }
    }
    if (Q.all().some((i) => i.status === 'queued')) await capture();
  };
  // 처음 켤 때 지난 슬롯을 한꺼번에 돌리지 않도록 오늘 지난 슬롯은 표시만 한다
  {
    const d = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const st = readJson<Record<string, string>>(statePath, {});
    for (const [key, at] of SLOTS) if (hm >= at && !st[key]) st[key] = d.toLocaleDateString('sv');
    writeJson(statePath, st);
  }
  setInterval(() => tick().catch((e) => log('tick 오류', e.message)), 60_000);
  // 재시작 직후: 수집만 되고 증류를 기다리던 글은 다음 일정까지 미루지 않고 바로 처리한다.
  // 잠금을 같은 프로세스가 쥐고 있으면 건너뛰므로 tick이 끝난 뒤에 순서대로 돌린다.
  (async () => {
    await tick();
    if (Q.all().some((i) => i.status === 'captured' || i.status === 'triaged')) {
      log('재시작: 밀린 분류·증류 처리');
      await process_();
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
      return void (await capture(flag('--retry')));
    case 'process':
      return void (await process_());
    case 'reflect':
      return void (await reflect());
    case 'redistill': {
      const ids = args.filter((a) => /^\d{8}-[\w-]+$/.test(a));
      if (flag('--status')) return console.log(JSON.stringify({ ...redistillTargets(), ...redistillStatus() }, null, 2));
      return void (await redistill({ ids, limit: Number(opt('--limit') || config.limits.redistillPerRun || 10) }));
    }
    case 'explain': {
      const ids = args.filter((a) => /^\d{8}-[\w-]+$/.test(a));
      if (flag('--status')) return console.log(JSON.stringify({ ...explainTargets(), ...explainStatus() }, null, 2));
      return void (await explainNotes({ ids, limit: Number(opt('--limit') || config.limits.explainPerRun || 10), force: flag('--force') }));
    }
    case 'run': // 전 단계 한 번에
      await capture(true);
      await process_();
      await reflect();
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
      return health();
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
