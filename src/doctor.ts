/**
 * 새 기기에 옮긴 뒤나 재시작 직후에 무엇이 빠졌는지 점검한다. 읽기만 하고 고치지 않는다.
 * 비밀값은 "설정됨/비어 있음"만 보여 주고 값은 출력하지 않는다.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config } from './config.ts';
import * as Q from './queue.ts';
import { GIT_LOCK_STALE_MS, LOCK_LONG_MS, gitLockAge, lockInfo, repoInfo } from './util.ts';
import { latestBackup } from './backup.ts';
import { BACKUP_OLD_MS, DISK_LOW_BYTES, LONG_LOCK_FIX, UNREADABLE_FIX, ago, diskFree, gib, holdCounts, holdLine, missingRaw, unreadableQueueFiles } from './ops.ts';
import { checkExposure } from './exposure.ts';
import { checkTelegram } from './notify.ts';
import { redistillStatus, redistillTargets } from './stages/redistill.ts';
import { explainStatus, explainTargets } from './stages/explain.ts';
import { effortsOff, readEfforts, vaultSyncAge } from './efforts.ts';
import { parseProvider, type ProviderTool } from './llm/runners.ts';

export type Level = 'ok' | 'warn' | 'fail';
export type Check = { level: Level; name: string; detail: string; fix?: string };

const has = (cmd: string) => spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', cmd], { stdio: 'ignore' }).status === 0;

function nodeVersion(): Check {
  const [maj, min] = process.versions.node.split('.').map(Number);
  const ok = maj > 22 || (maj === 22 && min >= 18);
  return { level: ok ? 'ok' : 'fail', name: 'Node.js', detail: process.versions.node, fix: ok ? undefined : 'Node.js 22.18 이상 설치' };
}

function secrets(): Check[] {
  const env = path.join(config.root, '.env');
  const out: Check[] = [];
  out.push(fs.existsSync(env) ? { level: 'ok', name: '.env', detail: '있음' } : { level: 'fail', name: '.env', detail: '없음', fix: 'cp .env.example .env 후 값 채우기' });
  const item = (name: string, set: boolean, level: Level, fix: string): Check => ({ level: set ? 'ok' : level, name, detail: set ? '설정됨' : '비어 있음', fix: set ? undefined : fix });
  out.push(item('TELEGRAM_BOT_TOKEN', !!config.telegram.botToken, 'warn', '.env에 텔레그램 봇 토큰. 없으면 알림이 로그에만 남고 텔레그램 수집이 꺼짐'));
  if (config.telegram.botToken || config.telegram.chatId) out.push(item('TELEGRAM_CHAT_ID', !!config.telegram.chatId, 'warn', '.env에 텔레그램 채팅 ID. 비어 있으면 알림이 로그에만 남고 텔레그램 수집이 꺼짐'));
  out.push(item('MCP_TOKEN', !!config.mcpToken, 'warn', '웹 UI 운영 화면에서 새 토큰 생성. 없으면 MCP HTTP가 모든 요청을 거부(뮤즈 봇·원격 Claude Code 불가, stdio는 가능)'));
  if (config.mcpToken) {
    const days = config.mcpTokenSetAt ? (Date.now() - Date.parse(config.mcpTokenSetAt)) / 86400000 : NaN;
    // 기록이 없는 기존 토큰은 경고하지 않는다(알림 때문에 급히 바꾸다 커넥터를 끊지 않게). 다음 교체부터 기록된다
    out.push(
      days > 180
        ? { level: 'warn', name: 'MCP_TOKEN 교체', detail: `${Math.floor(days)}일 전 생성`, fix: '웹 UI 운영 화면에서 새 토큰 생성 → 뮤즈 봇·Claude Code에 새 값 입력' }
        : { level: 'ok', name: 'MCP_TOKEN 교체', detail: Number.isNaN(days) ? '생성일 기록 없음(다음 교체부터 기록)' : `${Math.floor(days)}일 전 생성` },
    );
  }
  if (!config.mcpCapture) out.push({ level: 'ok', name: 'MCP 수집', detail: 'MCP_CAPTURE=0 — capture_url 거부(텔레그램·단축어·웹 수집은 동작)' });
  if (config.mcpPathToken) out.push({ level: 'warn', name: '주소 토큰', detail: 'MCP_PATH_TOKEN=1 — /mcp/<토큰> 주소도 받는다', fix: '헤더를 보내지 못하는 커넥터가 없으면 .env에서 지운다' });
  return out;
}

function repos(): Check[] {
  const out: Check[] = [];
  for (const [name, dir] of [['knowledge', config.knowledgeDir], ['assets', config.assetsDir]] as const) {
    const r = repoInfo(dir);
    if (!r.git) {
      out.push({ level: 'fail', name: `${name} 저장소`, detail: `${dir} 없음`, fix: 'npm run cli -- restore <백업> 또는 git clone <원격> 후 npm run cli -- init' });
      continue;
    }
    const locked = gitLockAge(dir);
    if (locked !== null) {
      const stale = locked >= GIT_LOCK_STALE_MS;
      out.push({
        level: stale ? 'fail' : 'warn',
        name: `${name} git 잠금`,
        detail: stale ? `${Math.floor(locked / 60_000)}분 전 생긴 잠금 파일이 남아 있어 노트를 저장하지 못한다` : '다른 git 작업이 쓰는 중(방금 생김)',
        fix: stale ? `다음 실행에서 자동으로 지운다. 계속 남으면 실행 중인 git이 없는지 확인한 뒤 rm ${path.join(dir, '.git', 'index.lock')}` : '잠시 뒤 다시 확인',
      });
    }
    if (!r.head) {
      out.push({ level: 'ok', name: `${name} 저장소`, detail: '빈 저장소(아직 커밋 없음)' });
      continue;
    }
    out.push({ level: 'ok', name: `${name} 저장소`, detail: `${r.branch}@${r.head}` });
    if (!r.remote) out.push({ level: 'warn', name: `${name} 원격`, detail: '없음 — 이 기기에만 있음', fix: 'scripts/connect-github.sh, 옮길 때는 npm run cli -- backup' });
    else if (r.ahead) out.push({ level: 'warn', name: `${name} 원격`, detail: `push 안 된 커밋 ${r.ahead}개`, fix: `git -C ${dir} push` });
    else out.push({ level: 'ok', name: `${name} 원격`, detail: r.remote });
    if (r.dirty) out.push({ level: 'warn', name: `${name} 작업 트리`, detail: `커밋 안 된 파일 ${r.dirty}개`, fix: name === 'knowledge' ? '다음 단계 시작 때 끊긴 작업으로 보고 raw/notes/topics를 되돌린다' : `git -C ${dir} status` });
    if (config.gitPush && !r.remote) out.push({ level: 'fail', name: `${name} push`, detail: 'GIT_PUSH=1인데 원격이 없음', fix: 'scripts/connect-github.sh 또는 GIT_PUSH=0' });
  }
  return out;
}

function state(): Check[] {
  const out: Check[] = [];
  const disk = diskFree();
  if (disk) {
    const low = disk.bytes < DISK_LOW_BYTES;
    out.push({ level: low ? (disk.bytes < DISK_LOW_BYTES / 5 ? 'fail' : 'warn') : 'ok', name: '디스크 여유', detail: gib(disk.bytes), fix: low ? '가득 차면 수집·노트 작성·백업이 모두 멈춘다. 쓰지 않는 파일을 지워 5GB 넘게 비운다' : undefined });
  }
  const lock = lockInfo();
  if (lock) {
    const long = lock.ageMs > LOCK_LONG_MS;
    out.push(
      !lock.held
        ? { level: 'warn', name: '잠금', detail: `남은 잠금 (pid ${lock.pid})`, fix: '다음 실행에서 자동 정리' }
        : { level: long ? 'warn' : 'ok', name: '잠금', detail: `${long ? '한 작업이 끝나지 않음' : '실행 중'} (pid ${lock.pid}, ${ago(lock.ageMs)}째)`, fix: long ? LONG_LOCK_FIX(lock.pid) : undefined },
    );
  } else out.push({ level: 'ok', name: '잠금', detail: '없음(대기 중)' });
  const c = Q.counts();
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  out.push({ level: 'ok', name: '대기열', detail: total ? Object.entries(c).map(([k, v]) => `${k} ${v}`).join(' · ') : '비어 있음' });
  const bad = unreadableQueueFiles();
  if (bad.length) out.push({ level: 'fail', name: '깨진 대기열 파일', detail: `${bad.length}개를 읽을 수 없어 처리하지 못한다: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ' 등' : ''}`, fix: UNREADABLE_FIX });
  const lost = missingRaw();
  if (lost.length) out.push({ level: 'fail', name: '원문 파일', detail: `저장했다고 적힌 원문 ${lost.length}건이 지식 저장소에 없음: ${lost.slice(0, 5).map((i) => i.id).join(', ')}${lost.length > 5 ? ' 등' : ''}`, fix: '백업에서 지식 저장소를 복원하거나, 글 주소를 다시 보내 새로 수집한다' });
  if (c.failed) out.push({ level: 'warn', name: '실패 항목', detail: `${c.failed}건`, fix: 'npm run cli -- retry' });
  const waiting = Q.all().filter((i) => i.status === 'waiting');
  if (waiting.length) {
    const hold = holdCounts(waiting);
    out.push({
      level: 'warn',
      name: '보류 항목',
      detail: holdLine(hold),
      fix: ['다음 정기 실행에서 자동으로 이어진다', hold.outage && '계속되면 터미널에서 claude와 agy를 한 번씩 실행해 로그인 확인', hold.login && 'npm run login'].filter(Boolean).join('. '),
    });
  }
  const pendingProcess = (c.captured || 0) + (c.triaged || 0);
  if (pendingProcess >= 10) out.push({ level: 'warn', name: '처리 대기', detail: `${pendingProcess}건`, fix: 'npm run cli -- process (serve 로그의 capture/assets/process 오류 확인)' });
  if ((c.reduced || 0) >= 10) out.push({ level: 'warn', name: '주제 반영 대기', detail: `${c.reduced}건`, fix: 'npm run cli -- reflect (serve 로그의 reflect 오류 확인)' });
  const missing = Q.all().filter((i) => i.status === 'queued' && i.file && !fs.existsSync(i.file));
  if (missing.length) out.push({ level: 'fail', name: '업로드 파일', detail: `대기열이 가리키는 파일 ${missing.length}개 없음`, fix: '백업에서 restore 하거나, 해당 대기열 항목(data/queue/<id>.json)을 지운 뒤 웹 UI 파일 수집으로 다시 올리기(항목이 남아 있으면 같은 내용은 중복으로 처리된다)' });
  {
    const b = latestBackup();
    const days = b ? (Date.now() - b.at.getTime()) / 86400000 : Infinity;
    out.push(
      !b
        ? { level: 'warn', name: '자동 백업', detail: `없음 (${config.backupDir})`, fix: '서비스(serve)가 매일 05:00에 만든다. 지금 만들려면 npm run cli -- backup' }
        : days * 86400000 > BACKUP_OLD_MS
          ? { level: 'warn', name: '자동 백업', detail: `마지막 ${Math.floor(days)}일 전`, fix: 'serve 로그의 backup 오류 확인' }
          : { level: 'ok', name: '자동 백업', detail: `${b.at.toLocaleString('sv')} · ${config.backupDir}` },
    );
  }
  out.push(fs.existsSync(config.indexDb) ? { level: 'ok', name: '색인', detail: 'index.db 있음' } : { level: 'warn', name: '색인', detail: '없음', fix: 'npm run cli -- index (serve 시작 때도 만든다)' });
  return out;
}

async function tools(): Promise<Check[]> {
  const out: Check[] = [];
  const usedTools = new Set<ProviderTool>();
  const unsupported = new Map<string, Set<string>>();
  for (const [stage, order] of Object.entries(config.llm)) {
    for (const raw of order) {
      const p = parseProvider(raw);
      if (p) usedTools.add(p.tool);
      else {
        let stages = unsupported.get(raw);
        if (!stages) unsupported.set(raw, (stages = new Set()));
        stages.add(stage);
      }
    }
  }
  for (const cli of ['agy', 'claude'] as const) {
    if (!usedTools.has(cli)) continue;
    out.push(has(cli) ? { level: 'ok', name: cli, detail: '설치됨 (로그인 상태는 실행해 봐야 안다)' } : { level: 'warn', name: cli, detail: '없음 — 다음 프로바이더로 넘어감', fix: `${cli} 설치 후 한 번 실행해 로그인` });
  }
  if (unsupported.size) {
    const detail = [...unsupported.entries()].map(([name, stages]) => `${name}(${[...stages].join(',')})`).join(', ');
    out.push({ level: 'warn', name: 'LLM 설정', detail: `지원하지 않는 프로바이더 포함: ${detail}`, fix: '.env의 LLM_*_ORDER에서 제거 (사용 가능: agy, claude, ollama)' });
  }
  for (const [stage, order] of Object.entries(config.llm)) {
    const usable = order.filter((n) => {
      const p = parseProvider(n);
      return !!p && (p.tool === 'ollama' || has(p.tool));
    });
    if (!usable.length) out.push({ level: 'fail', name: `LLM ${stage}`, detail: `쓸 수 있는 프로바이더 없음 (${order.join(',')})`, fix: `LLM_${stage.toUpperCase()}_ORDER 확인` });
  }
  try {
    const r = await fetch(`${config.ollama.url}/api/tags`, { signal: AbortSignal.timeout(2000) });
    const names: string[] = r.ok ? ((await r.json()) as any).models.map((m: any) => m.name) : [];
    const present = (m: string) => names.some((n) => n === m || n === `${m}:latest`);
    out.push(present(config.ollama.embedModel) ? { level: 'ok', name: '임베딩 모델', detail: config.ollama.embedModel } : { level: 'warn', name: '임베딩 모델', detail: `${config.ollama.embedModel} 없음 — 전문 검색만`, fix: `ollama pull ${config.ollama.embedModel}` });
    if (usedTools.has('ollama')) out.push(present(config.ollama.chatModel) ? { level: 'ok', name: '로컬 LLM 모델', detail: config.ollama.chatModel } : { level: 'warn', name: '로컬 LLM 모델', detail: `${config.ollama.chatModel} 없음 — 다음 프로바이더로 넘어감`, fix: `ollama pull ${config.ollama.chatModel}` });
  } catch {
    out.push({ level: 'warn', name: 'Ollama', detail: `${config.ollama.url} 응답 없음 — 임베딩 없이 전문 검색만`, fix: 'brew services start ollama' });
  }
  const chrome = os.platform() === 'darwin' ? fs.existsSync('/Applications/Google Chrome.app') : has('google-chrome') || has('google-chrome-stable');
  out.push(chrome ? { level: 'ok', name: 'Chrome', detail: '있음' } : { level: 'fail', name: 'Chrome', detail: '없음 — 웹 수집 불가', fix: 'Google Chrome 설치' });
  out.push(fs.existsSync(config.browserProfile) ? { level: 'ok', name: '브라우저 프로필', detail: '있음' } : { level: 'warn', name: '브라우저 프로필', detail: '없음 — X 로그인 필요', fix: 'npm run login (LinkedIn도 쓰면 -- --linkedin)' });
  out.push(has('pdftotext') && has('pdfinfo') ? { level: 'ok', name: 'pdftotext', detail: '있음' } : { level: 'warn', name: 'pdftotext', detail: '없음 — PDF 수집 불가', fix: 'brew install poppler' });
  return out;
}

function service(): Check[] {
  const production = config.role === 'production';
  // 같은 기기에 다른 폴더(예: 작업용 복제본)가 있을 수 있다. 이 폴더를 실행하는 서비스인지까지 본다
  const uid = process.getuid?.() ?? 0;
  const printed = os.platform() === 'darwin' ? spawnSync('launchctl', ['print', `gui/${uid}/com.hm.info-pipeline`], { encoding: 'utf8' }) : null;
  const dir = printed?.status === 0 ? (printed.stdout.match(/^\s*working directory = (.+)$/m)?.[1] ?? '') : null;
  const registered = dir === config.root;
  const out: Check[] = [
    production
      ? { level: 'ok', name: '운영 기기 표시', detail: 'production' }
      : registered
        ? { level: 'fail', name: '운영 기기 표시', detail: '없음 — 등록된 서비스가 시작을 거부한다', fix: '운영 기기라면 .env에 PIPELINE_ROLE=production 후 재시작. 아니라면 launchctl bootout gui/$(id -u)/com.hm.info-pipeline' }
        : { level: 'ok', name: '운영 기기 표시', detail: '없음 — 개발용(serve·setup.sh·deploy.sh는 실행을 거부)' },
  ];
  if (!printed) return out;
  if (registered) out.push({ level: 'ok', name: 'launchd 서비스', detail: '등록됨' });
  else if (dir !== null) out.push({ level: production ? 'warn' : 'ok', name: 'launchd 서비스', detail: `다른 폴더를 실행 중 (${dir})`, fix: production ? '이 폴더가 운영본이라면 ./scripts/setup.sh' : undefined });
  else if (production) out.push({ level: 'warn', name: 'launchd 서비스', detail: '등록 안 됨 — 상시 실행 안 함', fix: './scripts/setup.sh' });
  return out;
}

export async function doctor(): Promise<Check[]> {
  // 인터넷 공개(Funnel)는 운영 기기에서만 본다. 개발용 기기는 아무것도 공개하지 않는다
  const exposure = config.role === 'production' ? await checkExposure() : [];
  return [nodeVersion(), ...secrets(), ...(await alerts()), ...repos(), ...state(), ...redistill(), ...explainers(), vault(), ...(await tools()), ...service(), ...exposure];
}

/** 알림이 실제로 가는가. 토큰·채팅이 거절되면 멈춤·상태 알림이 모두 사라진다 */
async function alerts(): Promise<Check[]> {
  const r = await checkTelegram();
  if (!r) return [];
  const out: Check[] = [{ level: r.ok ? 'ok' : 'warn', name: '텔레그램 알림', detail: r.detail, fix: r.ok ? undefined : '.env의 TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID를 확인하고 봇과 대화를 시작한 뒤 재시작. 그동안 상태는 웹 UI 운영 화면에서 본다' }];
  out.push(
    config.telegram.inbound
      ? { level: 'ok', name: '텔레그램 수집', detail: '활성 (허용 채팅 1개, getUpdates 롱폴링)' }
      : { level: 'ok', name: '텔레그램 수집', detail: '꺼짐 (TELEGRAM_INBOUND=0, 알림 전용)' },
  );
  return out;
}

/** 옛 형식 노트 재증류의 진행과 멈춤 여부 */
function redistill(): Check[] {
  const left = redistillTargets();
  const st = redistillStatus();
  if (!left.pending.length && !left.failed.length && !st.halted) return [];
  if (st.halted) return [{ level: 'warn', name: '재증류', detail: `스스로 멈춤: ${st.halted.reason}`, fix: '원인을 확인한 뒤 npm run cli -- retry (웹 UI 운영 화면에 최근 실행의 증거가 있다)' }];
  return [{ level: 'ok', name: '재증류', detail: `남은 출처 ${left.pending.length}건${left.failed.length ? ` · 실패 ${left.failed.length}건(retry로 다시)` : ''}${config.limits.redistillPerRun ? ` · 하루 ${config.limits.redistillPerRun}건` : ' · 일정 꺼짐'}` }];
}

/** 해설 노트(D26)를 아직 받지 못한 출처와 멈춤 여부 */
function explainers(): Check[] {
  const left = explainTargets();
  const st = explainStatus();
  if (!left.pending.length && !left.failed.length && !st.halted) return [];
  if (st.halted) return [{ level: 'warn', name: '해설 노트', detail: `스스로 멈춤: ${st.halted.reason}`, fix: '원인을 확인한 뒤 npm run cli -- retry (웹 UI 운영 화면에 최근 실행의 증거가 있다)' }];
  return [{ level: 'ok', name: '해설 노트', detail: `해설 없는 출처 ${left.pending.length}건${left.failed.length ? ` · 실패 ${left.failed.length}건(retry로 다시)` : ''}${config.limits.explainPerRun ? ` · 하루 ${config.limits.explainPerRun}건` : ' · 일정 꺼짐(npm run cli -- explain)'}` }];
}

/** vault 다리(D27). 개수와 상태만 보인다(vault 제목·글은 출력하지 않는다) */
function vault(): Check {
  const name = '에포트 연결';
  const off = effortsOff();
  if (off === 'VAULT_DIR 비어 있음') return { level: 'ok', name, detail: '꺼짐(VAULT_DIR 비어 있음)' };
  if (off === 'vault 폴더 없음') return { level: 'warn', name, detail: 'vault 폴더 없음', fix: config.vault.remote ? 'serve가 시작할 때 VAULT_REMOTE에서 받는다. serve 로그의 vault 동기화 확인' : '.env에 VAULT_REMOTE(vault git 주소)를 넣거나 VAULT_DIR 경로 확인' };
  let es;
  try {
    es = readEfforts(config.vault.dir);
  } catch {
    return { level: 'warn', name, detail: 'vault 읽기 실패', fix: 'VAULT_DIR 폴더의 접근 권한 확인' };
  }
  const sync = vaultSyncAge(config.vault.dir);
  const detail = `활성 에포트 ${es.length}개(내용 부족 ${es.filter((e) => e.thin).length}) · ${sync.detail}`;
  if (off) return { level: 'warn', name, detail: `${off} — 꺼짐 · ${detail}`, fix: 'OLLAMA_URL을 이 기기(127.0.0.1)로. vault 글은 다른 기기에 보내지 않는다' };
  return sync.days > 1 ? { level: 'warn', name, detail, fix: 'serve 로그의 vault 동기화 오류 확인' } : { level: 'ok', name, detail };
}

const ICON: Record<Level, string> = { ok: '✅', warn: '⚠️ ', fail: '❌' };

export function formatChecks(checks: Check[]): string {
  const lines = checks.map((c) => `${ICON[c.level]} ${c.name}: ${c.detail}${c.fix ? `\n     → ${c.fix}` : ''}`);
  const n = (l: Level) => checks.filter((c) => c.level === l).length;
  lines.push('', `문제 ${n('fail')}건 · 주의 ${n('warn')}건 · 정상 ${n('ok')}건`);
  return lines.join('\n');
}
