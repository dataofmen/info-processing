import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { config } from '../config.ts';
import { ensureDir, log } from '../util.ts';
import { assertPublicHost, assertPublicUrl, guardedFetch } from '../url-guard.ts';
import { guardProxy } from './guard-proxy.ts';

export class LoginRequired extends Error {
  platform: string;
  constructor(platform: string) {
    super(`${platform} 로그인 필요`);
    this.platform = platform;
  }
}

let ctx: BrowserContext | null = null;

export async function context(headless = true): Promise<BrowserContext> {
  if (ctx) return ctx;
  ensureDir(config.browserProfile);
  ctx = await chromium.launchPersistentContext(config.browserProfile, {
    channel: 'chrome',
    headless,
    viewport: { width: 1280, height: 1800 },
    locale: 'ko-KR',
    args: ['--disable-blink-features=AutomationControlled'],
    // 모든 연결을 공개 주소 검사 프록시로 보낸다(리다이렉트·하위 요청·DNS rebinding 포함)
    proxy: { server: await guardProxy() },
  });
  return ctx;
}

export async function closeBrowser() {
  await ctx?.close();
  ctx = null;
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

export type Rendered = { html: string; finalUrl: string; contentType: string };

export async function render(url: string, platform: string): Promise<Rendered> {
  const c = await context();
  const page = await c.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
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
    const html = await page.content();
    return { html, finalUrl, contentType };
  } finally {
    await page.close().catch(() => {});
  }
}

/** 쿠키가 필요한 이미지·PDF를 브라우저 세션으로 받는다 */
export async function download(url: string): Promise<{ buf: Buffer; type: string }> {
  assertPublicUrl(url);
  const r = await guardedFetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140 Safari/537.36' } }).catch(() => null);
  if (r && r.status >= 200 && r.status < 300) return { buf: r.body, type: String(r.headers['content-type'] || '') };
  // 로그인 쿠키가 필요한 경우: 브라우저 세션으로 받는다. 이 요청도 컨텍스트의 검사 프록시를 거친다
  const c = await context();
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
