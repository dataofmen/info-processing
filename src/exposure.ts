/**
 * 인터넷 공개 상태 점검: Tailscale Funnel이 MCP만, 정확히 MCP를 공개하고 있는지 본다. 읽기만 하고 고치지 않는다.
 *
 * 2026-11-29 밤: 같은 기기의 다른 작업이 tailscale serve 설정을 바꾸면서 MCP의 Funnel이 꺼졌다.
 * 서버는 멀쩡해서 아무 알림도 없었고, Grok 커넥터만 연결에 실패했다. 그래서 공개 상태를 따로 감시한다.
 * 반대로 웹 UI(대화 지식 승인·토큰 생성 화면)나 다른 서비스가 공개되면 그것도 문제로 알린다.
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { config } from './config.ts';
import type { Check } from './doctor.ts';

type Handler = { Proxy?: string };
export type ServeConfig = {
  TCP?: Record<string, { HTTPS?: boolean; TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, Handler> }>;
  AllowFunnel?: Record<string, boolean>;
  /** --bg 없이 띄운 serve·funnel은 세션별로 여기에 들어간다 */
  Foreground?: Record<string, ServeConfig>;
};

/** 백그라운드(--bg) 설정과 포그라운드 세션 설정을 하나로 합친다 */
function flatten(sc: ServeConfig): ServeConfig {
  const all = [sc, ...Object.values(sc.Foreground || {})];
  return {
    TCP: Object.assign({}, ...all.map((x) => x.TCP || {})),
    Web: Object.assign({}, ...all.map((x) => x.Web || {})),
    AllowFunnel: Object.assign({}, ...all.map((x) => x.AllowFunnel || {})),
  };
}

const MAC_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'; // 앱 안의 실행 파일이 CLI로도 동작한다(launchd에서 확인)

const targetPort = (proxy: string | undefined): number | null => {
  if (!proxy) return null;
  if (/^\d+$/.test(proxy)) return Number(proxy);
  const m = proxy.match(/:(\d+)(?:\/|$)/);
  return m ? Number(m[1]) : null;
};

const publicPort = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.port || (u.protocol === 'https:' ? '443' : null);
  } catch {
    return null;
  }
};

/**
 * Funnel 설정(`tailscale funnel status --json`)을 판정한다.
 *  - MCP(mcpPort)가 공개돼 있어야 한다. MCP_PUBLIC_URL이 있으면 그 포트로 공개돼 있어야 한다
 *  - 웹 UI(webPort)가 공개돼 있으면 안 된다
 *  - 그 밖의 공개는 의도한 것인지 확인하라고 알린다
 */
export function assessFunnel(input: ServeConfig, opts: { mcpPort: number; webPort: number; publicUrl?: string }): Check[] {
  const sc = flatten(input);
  const out: Check[] = [];
  const funneled = Object.entries(sc.AllowFunnel || {}).filter(([, on]) => on).map(([hp]) => hp);
  const wantPort = opts.publicUrl ? publicPort(opts.publicUrl) : null;
  let mcpOk = false;
  for (const hp of funneled) {
    const port = hp.split(':').pop() || '';
    const handlers = Object.values(sc.Web?.[hp]?.Handlers || {});
    const forward = sc.TCP?.[port]?.TCPForward;
    const targets = forward ? [targetPort(forward)] : handlers.map((h) => targetPort(h.Proxy));
    const where = `:${port} → ${forward ? `TCP ${forward}` : handlers.map((h) => h.Proxy || '(정적 파일)').join(', ') || '(처리기 없음)'}`;
    if (targets.includes(opts.webPort)) {
      out.push({ level: 'fail', name: '인터넷 공개', detail: `웹 UI가 인터넷에 열려 있음 ${where}`, fix: `대화 지식 승인·토큰 생성 화면이 공개된다. tailscale funnel --https=${port} off` });
    } else if (!forward && handlers.length === 1 && targets[0] === opts.mcpPort && (!wantPort || wantPort === port)) {
      mcpOk = true;
    } else {
      out.push({ level: 'warn', name: '인터넷 공개', detail: `MCP 말고도 열려 있음 ${where}`, fix: `의도한 공개가 아니면 tailscale funnel --https=${port} off` });
    }
  }
  const port = wantPort || '8443';
  out.unshift(
    mcpOk
      ? { level: 'ok', name: 'MCP 공개(Funnel)', detail: `:${port} → 127.0.0.1:${opts.mcpPort}` }
      : { level: 'fail', name: 'MCP 공개(Funnel)', detail: `꺼져 있음 — Grok 커넥터가 연결하지 못한다`, fix: `tailscale funnel --bg --https=${port} ${opts.mcpPort} 후 tailscale funnel status` },
  );
  return out;
}

function tailscaleBin(): string | null {
  if (process.env.TAILSCALE_BIN) return process.env.TAILSCALE_BIN;
  for (const dir of (process.env.PATH || '').split(':')) if (dir && fs.existsSync(`${dir}/tailscale`)) return `${dir}/tailscale`;
  return fs.existsSync(MAC_APP) ? MAC_APP : null;
}

/** 이벤트 루프를 막지 않는다(상주 프로세스에서 주기적으로 부른다). 실패해도 던지지 않는다 */
export function checkExposure(timeoutMs = 10_000): Promise<Check[]> {
  const bin = tailscaleBin();
  const unknown = (detail: string): Check[] => [{ level: 'warn', name: 'MCP 공개(Funnel)', detail: `확인 불가 — ${detail}`, fix: 'Tailscale 앱이 켜져 있고 로그인돼 있는지 확인' }];
  if (!bin) return Promise.resolve(unknown('tailscale 명령을 찾지 못함(TAILSCALE_BIN으로 지정 가능)'));
  return new Promise((resolve) => {
    // macOS 앱 안의 실행 파일은 셸에서 부른 것처럼 보일 때(PWD·SHLVL·TERM)만 CLI로 동작한다.
    // launchd 서비스에는 이 값들이 없어서, 그대로 부르면 JSON 대신 "Tailscale GUI failed to start"만 찍는다(2026-12-01 확인)
    const env = { ...process.env, PWD: process.env.PWD || process.cwd(), SHLVL: process.env.SHLVL || '1', TERM: process.env.TERM || 'xterm' };
    execFile(bin, ['funnel', 'status', '--json'], { timeout: timeoutMs, encoding: 'utf8', env }, (err, stdout) => {
      if (err) return resolve(unknown(String(err.message).split('\n')[0].slice(0, 160)));
      try {
        resolve(assessFunnel(JSON.parse(stdout.trim() || '{}'), { mcpPort: config.mcpPort, webPort: config.webPort, publicUrl: config.mcpPublicUrl }));
      } catch {
        resolve(unknown(`tailscale 출력이 JSON이 아님: ${stdout.trim().split('\n')[0].slice(0, 80) || '(빈 출력)'}`));
      }
    });
  });
}

/** 운영 화면에 보여 줄 마지막 결과(상주 프로세스의 감시가 채운다) */
export let lastExposure: { at: string; checks: Check[] } | null = null;

const summary = (checks: Check[]) => checks.filter((c) => c.level !== 'ok').map((c) => `${c.detail}${c.fix ? ` → ${c.fix}` : ''}`);

/**
 * 상주 프로세스용 감시. 상태가 바뀔 때만 알린다(문제 생김·풀림). 처음 정상이면 조용히 지나간다.
 * "확인 불가"(Tailscale 앱이 아직 안 뜬 재부팅 직후 등)는 두 번 연속일 때만 문제로 본다.
 * 한 번에 하나만 돌고, 겹치면 건너뛴다.
 */
export function watchExposure(notify: (msg: string) => Promise<unknown>, log: (...a: unknown[]) => void, everyMs = 30 * 60_000) {
  let last: string | null = null;
  let running = false;
  let unknownOnce = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const checks = await checkExposure();
      lastExposure = { at: new Date().toISOString(), checks };
      const unknown = checks.some((c) => c.detail.startsWith('확인 불가'));
      if (unknown && !unknownOnce) {
        unknownOnce = true;
        setTimeout(run, 5 * 60_000).unref(); // 30분을 기다리지 않고 5분 뒤 다시 본다
        return;
      }
      unknownOnce = unknown;
      const problems = summary(checks);
      const sig = problems.join('\n');
      if (sig !== last) {
        if (problems.length) {
          log('인터넷 공개 점검:', problems.join(' / '));
          await notify(`🌐 인터넷 공개 상태 확인 필요\n${problems.join('\n')}`);
        } else if (last !== null) {
          log('인터넷 공개 점검: 정상으로 돌아옴');
          await notify('🌐 인터넷 공개 상태 정상: MCP만 공개돼 있습니다');
        }
        last = sig;
      }
    } catch (e: any) {
      log('인터넷 공개 점검 오류', e?.message);
    } finally {
      running = false;
    }
  };
  setTimeout(run, 60_000).unref();
  setInterval(run, everyMs).unref();
}

/** 일일 알림에 붙일 한 줄 */
export async function exposureLine(): Promise<string> {
  const problems = summary(await checkExposure());
  return problems.length ? `⚠️ 인터넷 공개: ${problems.join(' / ')}` : '인터넷 공개: MCP만(정상)';
}
