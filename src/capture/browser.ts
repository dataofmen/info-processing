import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { ensureDir, log, readJson, writeJson } from '../util.ts';
import { assertPublicHost, assertPublicUrl, guardedFetch } from '../url-guard.ts';
import { guardProxy } from './guard-proxy.ts';

export class LoginRequired extends Error {
  platform: string;
  constructor(platform: string) {
    super(`${platform} 로그인 필요`);
    this.platform = platform;
  }
}

/** 로그인 창(npm run login)처럼 다른 Chrome이 같은 프로필을 쓰고 있다. 글의 문제가 아니므로 실패로 세지 않는다 */
export class ProfileBusy extends Error {
  constructor() {
    super('브라우저 프로필을 다른 창이 쓰고 있습니다(로그인 창이 열려 있으면 닫아 주세요)');
  }
}

let ctx: BrowserContext | null = null;

/** 꺼지면서 링크만 남았고 그 PID를 다른 프로그램이 쓰는 경우가 있어, 이 프로필로 뜬 프로세스인지까지 본다 */
function profileInUse(): boolean {
  const pid = chromePid();
  return !!pid && spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout.includes(config.browserProfile);
}

/**
 * Chrome의 'HTTPS 우선' 설정은 http만 되는 옛 사이트를 막는다. 프로필 설정으로 끈다.
 * --disable-features로 끄면 Playwright가 넘기는 같은 스위치를 덮어써 기본값이 풀린다.
 */
function allowHttpSites(profile: string) {
  const file = path.join(profile, 'Default', 'Preferences');
  const prefs = fs.existsSync(file) ? readJson<Record<string, unknown> | null>(file, null) : {};
  if (!prefs || (prefs.https_only_mode_enabled === false && prefs.https_first_balanced_mode_enabled === false)) return;
  writeJson(file, { ...prefs, https_only_mode_enabled: false, https_first_balanced_mode_enabled: false });
}

/** 우리가 띄운 Chrome의 PID. 프로필의 SingletonLock은 "호스트이름-PID"를 가리키는 링크다 */
function chromePid(): number {
  try {
    return Number(fs.readlinkSync(path.join(config.browserProfile, 'SingletonLock')).match(/-(\d+)$/)?.[1]) || 0;
  } catch {
    return 0;
  }
}

/** signal이 끝난 작업은 브라우저를 얻지 못한다. 시간이 지나 버려진 작업이 새 Chrome을 띄워 남기지 않게 한다 */
export async function context(headless = true, signal?: AbortSignal): Promise<BrowserContext> {
  signal?.throwIfAborted();
  if (ctx) return ctx;
  ensureDir(config.browserProfile);
  if (profileInUse()) throw new ProfileBusy();
  allowHttpSites(config.browserProfile);
  const proxy = { server: await guardProxy() };
  signal?.throwIfAborted();
  const opened = await chromium.launchPersistentContext(config.browserProfile, {
    channel: 'chrome',
    headless,
    viewport: { width: 1280, height: 1800 },
    locale: 'ko-KR',
    args: ['--disable-blink-features=AutomationControlled'],
    // 모든 연결을 공개 주소 검사 프록시로 보낸다(리다이렉트·하위 요청·DNS rebinding 포함)
    proxy,
  }).catch((e) => {
    throw /ProcessSingleton|SingletonLock|profile.*in use/i.test(String(e?.message)) ? new ProfileBusy() : e;
  });
  // 뜨는 동안 시간이 지났으면 closeBrowser가 이 창을 보지 못했다
  if (signal?.aborted) {
    await opened.close().catch(() => {});
    signal.throwIfAborted();
  }
  ctx = opened;
  return ctx;
}

/** 멈춘 페이지가 있으면 close도 끝나지 않는다. 10초 안에 닫히지 않으면 프로세스를 끝낸다 */
export async function closeBrowser(graceMs = 10_000) {
  const c = ctx;
  ctx = null;
  if (!c) return;
  const pid = chromePid();
  let timer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    c.close().then(() => true, () => true),
    new Promise<boolean>((r) => (timer = setTimeout(() => r(false), graceMs))),
  ]);
  clearTimeout(timer);
  if (closed || !pid) return;
  log(`브라우저가 닫히지 않아 강제로 끝냅니다(pid ${pid})`);
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

// 로그인 세션을 유지하는 플랫폼: 로그인 화면으로 가면 "재로그인 필요"로 보류
const LOGIN_WALL: Record<string, RegExp> = {
  linkedin: /linkedin\.com\/(authwall|login|checkpoint|uas\/login)/,
  x: /x\.com\/(i\/flow\/login|login)/,
};
// 로그인 없이 쓰는 플랫폼: 공개 글은 그냥 보인다. 로그인 화면으로 가면 그 글만 실패 처리
const PUBLIC_ONLY: Record<string, RegExp> = {
  threads: /threads\.(net|com)\/(login|accounts)/,
};

async function settle(page: Page, ms = 6000) {
  await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
}

async function expand(page: Page, platform: string) {
  if (platform === 'linkedin') {
    const buttons = page.locator(
      'button.feed-shared-inline-show-more-text__see-more-less-toggle, button:has-text("더보기"), button:has-text("see more"), button:has-text("…more")',
    );
    const n = Math.min(await buttons.count().catch(() => 0), 5);
    for (let i = 0; i < n; i++) await buttons.nth(i).click({ timeout: 1500 }).catch(() => {});
  }
  // 스레드·지연 로딩 이미지를 위해 조금 스크롤
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 1400);
    await page.waitForTimeout(500);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

/** 페이지를 열지 못한 이유를 사람이 읽을 말로 바꾼다. 원래 오류 코드는 괄호에 남긴다. */
export function gotoFailure(message: string): string {
  const code = message.match(/net::(ERR_\w+)/)?.[1];
  const why = /Download is starting/.test(message)
    ? '웹 글이 아니라 내려받는 파일입니다'
    : /Timeout \d+ms/.test(message)
      ? '45초 안에 응답이 없습니다'
      : code === 'ERR_TOO_MANY_REDIRECTS'
        ? '주소가 끝없이 다른 주소로 넘어갑니다'
        : code?.startsWith('ERR_CERT') || code?.startsWith('ERR_SSL')
          ? '사이트의 보안 인증서에 문제가 있습니다'
          : code
            ? '사이트에 연결하지 못했습니다'
            : '';
  return why ? `${why}${code ? ` (${code})` : ''}` : message.split('\n')[0];
}

/**
 * page.content()는 shadow DOM 안의 글을 내보내지 않는다(MDN의 코드 예제 등). 본문 영역의 열린 shadow root에
 * 글·코드가 있으면 바깥에서도 보이게 붙인다. 메뉴·광고가 섞이지 않게 본문 영역 밖은 건드리지 않는다.
 */
const flattenShadow = (page: Page) =>
  page.evaluate(() => {
    const area = document.querySelector('main, article, [role=main]') || document.body;
    const visit = (root: ParentNode) => {
      for (const el of root.querySelectorAll('*')) {
        const shadow = el.shadowRoot;
        if (!shadow) continue;
        visit(shadow);
        if (!shadow.querySelector('pre, code, p, table, li, blockquote')) continue;
        const box = document.createElement('div');
        for (const n of shadow.childNodes) box.append(n.cloneNode(true));
        for (const x of box.querySelectorAll('style, script, link, slot, button, nav, input, select, svg')) x.remove();
        if (box.textContent?.trim()) el.append(box);
      }
    };
    visit(area);
  });

export type Rendered = { html: string; finalUrl: string; contentType: string };

const siteOf = (u: string) => new URL(u).hostname.split('.').slice(-2).join('.');

export async function render(url: string, platform: string, signal?: AbortSignal): Promise<Rendered> {
  const c = await context(true, signal);
  const page = await c.newPage();
  // 글이 열린 뒤 스크립트가 다른 문서로 옮기면 그 문서의 응답 상태도 봐야 한다
  let lastStatus = 0;
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) lastStatus = r.status();
  });
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
      throw new Error(gotoFailure(String(e?.message || e)));
    });
    const contentType = resp?.headers()['content-type'] || '';
    await settle(page);
    const finalUrl = page.url();
    await assertPublicHost(finalUrl); // 리다이렉트로 내부 주소에 닿았으면 버린다
    const wall = LOGIN_WALL[platform];
    if (wall && wall.test(finalUrl)) throw new LoginRequired(platform);
    if (PUBLIC_ONLY[platform]?.test(finalUrl)) throw new Error(`${platform}: 로그인해야 보이는 글(비공개·제한된 글일 수 있음)`);
    const status = resp?.status() || 0;
    if (status >= 400) throw new Error(`HTTP ${status} (없는 페이지이거나 접근 거부)`);
    if (platform === 'x') await page.locator('article').first().waitFor({ timeout: 12000 }).catch(() => {});
    await expand(page, platform);
    await settle(page, 3000);
    // 요청 없이 늦게 그리는 화면은 여기까지도 껍데기뿐이다
    if (platform !== 'x' && (await page.evaluate(() => document.body?.innerText.trim().length ?? 0)) < 100) {
      await page.waitForTimeout(4000);
      await settle(page, 3000);
    }
    await flattenShadow(page).catch((e) => log('shadow DOM 펼치기 실패:', String(e.message).split('\n')[0]));
    const html = await page.content();
    const endUrl = page.url();
    if (endUrl.startsWith('chrome-error:')) throw new Error('페이지를 여는 도중 오류 화면으로 바뀌었습니다');
    await assertPublicHost(endUrl);
    if (lastStatus >= 400) throw new Error(`HTTP ${lastStatus} (글을 연 뒤 오류 페이지로 이동함)`);
    if (siteOf(endUrl) !== siteOf(finalUrl)) throw new Error(`글을 연 뒤 다른 사이트로 이동했습니다: ${new URL(endUrl).host}`);
    return { html, finalUrl: endUrl, contentType };
  } finally {
    await page.close().catch(() => {});
  }
}

/** 쿠키가 필요한 이미지·PDF를 브라우저 세션으로 받는다 */
export async function download(url: string, signal?: AbortSignal): Promise<{ buf: Buffer; type: string }> {
  assertPublicUrl(url);
  const r = await guardedFetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140 Safari/537.36' }, signal }).catch(() => null);
  if (r && r.status >= 200 && r.status < 300) return { buf: r.body, type: String(r.headers['content-type'] || '') };
  // 로그인 쿠키가 필요한 경우: 브라우저 세션으로 받는다. 이 요청도 컨텍스트의 검사 프록시를 거친다
  const c = await context(true, signal);
  const res = await c.request.get(url, { timeout: 30000 });
  if (!res.ok()) throw new Error(`다운로드 실패 ${res.status()} ${url}`);
  assertPublicUrl(res.url());
  return { buf: Buffer.from(await res.body()), type: res.headers()['content-type'] || '' };
}

/** 사람이 직접 로그인하는 창 (npm run login) */
export async function loginSession() {
  const c = await context(false);
  // 기본은 X만. LinkedIn은 쓸 때만(--linkedin), Threads는 공개 글을 로그인 없이 받으므로 필요할 때만(--threads)
  const sites = ['https://x.com/login'];
  if (process.argv.includes('--linkedin')) sites.push('https://www.linkedin.com/login');
  if (process.argv.includes('--threads')) sites.push('https://www.instagram.com/accounts/login/', 'https://www.threads.com/login');
  for (const s of sites) await (await c.newPage()).goto(s).catch(() => {});
  log('열린 탭에서 로그인한 뒤, 브라우저 창을 닫으세요.');
  await new Promise<void>((res) => c.on('close', () => res()));
  ctx = null;
}
