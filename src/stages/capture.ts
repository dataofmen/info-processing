import fs from 'node:fs';
import path from 'node:path';
import { kpath } from '../config.ts';
import * as Q from '../queue.ts';
import { notify } from '../notify.ts';
import { capturedMessage } from '../notify-text.ts';
import { cleanUrl, gitCommit, gitFailureReason, gitRevert, log, stringifyDoc, writeFile, now } from '../util.ts';
import { config } from '../config.ts';
import { LoginRequired, ProfileBusy, closeBrowser, download, render } from '../capture/browser.ts';
import { arxivTitle, decodeText, fromClipperMd, fromFxTwitter, fromHtml, fromPdf, type Extracted } from '../capture/extract.ts';
import { storeFile, storeImages } from '../capture/assets.ts';
import { BlockedUrlError, DnsError, assertPublicHost, guardedFetch } from '../url-guard.ts';

const loginAlerted = new Set<string>();
/** 이름 확인 실패는 네트워크가 끊긴 것일 수 있어 더 오래 기다린다. 대기 항목은 1분마다 다시 시도하므로 약 10분이다 */
const MAX_DNS_FAILURES = 10;

/** 시도를 시작했지만 끝을 적지 못한 채 꺼진 횟수까지 센 상한. 넘으면 그 글이 서버를 멈추게 하는 것으로 본다 */
const MAX_STARTS = 3;

/** 시간 안에 끝나지 않으면 브라우저를 끄고 실패로 끝낸다. 글 하나가 뒤의 모든 글을 멈추지 않게 한다 */
async function within<T>(what: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ms = config.limits.captureMs;
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let late = false;
  const work = run(stop.signal);
  work.catch(() => {}); // 시간이 지난 뒤의 실패는 이미 처리했다
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => (timer = setTimeout(() => {
        late = true;
        reject(new Error(`${what}이 ${Math.round(ms / 1000)}초 안에 끝나지 않아 멈췄습니다`));
      }, ms))),
    ]);
  } catch (e) {
    stop.abort();
    if (late) await closeBrowser(3000);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 로봇 확인·차단·브라우저 오류 화면의 문구. 정상 글에도 나오는 말이라 본문이 짧을 때만 본다 */
const BLOCK_PAGE =
  /just a moment|checking your browser|verify(ing)? (that )?you are (a )?human|are you a robot|enable javascript and cookies|blocked by network security|access denied|unusual traffic|this page isn.t working|HTTP ERROR \d{3}|\bERR_[A-Z_]{5,}|브라우저 확인 중|로봇이 아닙니다|비정상적인 (접근|트래픽)|사이트에 연결할 수 없음|페이지가 작동하지 않습니다/i;

/** 글이 아닌 화면을 원문으로 저장하지 않는다 */
export function assertArticle(x: Extracted, platform: string) {
  if (!x.wordCount && !/!\[/.test(x.markdown)) throw new Error('본문을 찾지 못했습니다(빈 페이지이거나 로그인해야 보이는 글)');
  if (platform === 'web' && x.wordCount < 120) {
    const m = `${x.title}\n${x.markdown}`.match(BLOCK_PAGE);
    if (m) throw new Error(`사이트가 자동 접속을 막았거나 오류 화면을 보였습니다("${m[0]}")`);
  }
}

async function isPdf(url: string) {
  try {
    const r = await guardedFetch(url, { method: 'HEAD', timeoutMs: 10000 });
    return /application\/pdf/.test(String(r.headers['content-type'] || ''));
  } catch {
    return false;
  }
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

async function extract(item: Q.Item, signal?: AbortSignal): Promise<Extracted & { pdf?: string; source?: string }> {
  if (item.file) {
    const buf = fs.readFileSync(item.file);
    const name = path.basename(item.file);
    if (/\.pdf$/i.test(name)) return { ...fromPdf(buf, name.replace(/\.pdf$/i, '')), pdf: storeFile(item.id, buf, 'source.pdf') };
    const x = /\.md$/i.test(name) ? fromClipperMd(decodeText(buf)) : await fromHtml(decodeText(buf), item.url);
    assertArticle(x, 'file');
    return x;
  }
  const url = Q.fetchUrl(item);
  await assertPublicHost(url);
  if (item.platform === 'pdf') {
    return await fetchPdf(item.id, url, safeDecode(path.basename(new URL(url).pathname)).replace(/\.pdf$/i, ''), signal);
  }
  if (item.platform === 'x') {
    try {
      const r = await render(url, 'x', signal);
      const x = await fromHtml(r.html, r.finalUrl);
      if (x.wordCount >= 5) return x;
    } catch (e) {
      if (e instanceof LoginRequired) log('X 로그인 필요 → FxTwitter 대체 경로');
    }
    return await fromFxTwitter(url);
  }
  if (await isPdf(url)) return await fetchPdf(item.id, url, url, signal);
  const r = await render(url, item.platform, signal);
  if (/application\/pdf/.test(r.contentType)) return await fetchPdf(item.id, url, url, signal);
  const x = await fromHtml(r.html, r.finalUrl);
  assertArticle(x, item.platform);
  return x;
}

async function fetchPdf(id: string, url: string, fallbackTitle: string, signal?: AbortSignal) {
  const { buf } = await download(url, signal);
  const x = fromPdf(buf, fallbackTitle);
  const title = (await arxivTitle(url, undefined, signal)) ?? x.title;
  signal?.throwIfAborted(); // 이미 포기한 수집이 파일을 남기지 않게 한다
  return { ...x, title, pdf: storeFile(id, buf, 'source.pdf') };
}

/** halt: 이 글이 아니라 브라우저 쪽 사정이라 이번 실행을 끝낸다 */
export type CaptureOneResult = { ok: boolean; assets: string[]; halt?: boolean };
export type RunCaptureResult = { captured: number; assets: string[] };

export async function captureOne(item: Q.Item, deps: { extract?: typeof extract; storeImages?: typeof storeImages } = {}): Promise<CaptureOneResult> {
  // 로그인을 기다린 횟수는 이 글을 읽다가 실패한 횟수가 아니다
  if (item.status === 'waiting' && item.error === new LoginRequired(item.platform).message) Object.assign(item, { attempts: 0, error: undefined });
  item.attempts++;
  const save = (patch: Partial<Q.Item>) => Object.assign(item, Q.update(item.id, { attempts: item.attempts, dns_failures: undefined, ...patch }));
  try {
    if (item.attempts > MAX_STARTS) throw new Error(`이 글을 수집하다가 ${MAX_STARTS}번 중단됐습니다`);
    // 시도 횟수를 먼저 적는다. 수집 중에 서버가 꺼지면 다음에 0부터 다시 세어 같은 글에서 계속 멈춘다
    if (Q.get(item.id)) Q.update(item.id, { attempts: item.attempts, error: item.error });
    const x = await within('글을 여는 작업', (signal) => (deps.extract ?? extract)(item, signal));
    const quality = x.wordCount < 15 && !/!\[/.test(x.markdown) ? 'partial' : 'complete';
    // 이미지는 시간 안에 받은 것까지만 저장한다. 죽은 이미지 서버 때문에 읽어 온 글까지 버리지 않는다
    const { markdown, images } = await (deps.storeImages ?? storeImages)(item.id, x.markdown, x.title, { signal: AbortSignal.timeout(config.limits.captureMs) });
    const writtenAssets = [...images, ...(x.pdf ? [x.pdf] : [])];
    const rel = path.join('raw', item.id.slice(0, 4), item.id.slice(4, 6), `${item.id}.raw.md`);
    const commitPaths = images.length ? [rel, 'ops/image-map.json'] : [rel];
    const data = {
      type: 'raw',
      id: item.id,
      title: x.title,
      source: x.source || (item.fetch_url ? cleanUrl(item.fetch_url) : item.url),
      platform: item.platform,
      author: x.author,
      published: x.published,
      captured: now(),
      site: x.site,
      description: x.description,
      language: x.language,
      word_count: x.wordCount,
      extractor: x.extractor,
      extract_log: x.extract_log,
      doi: x.doi,
      quality,
      images: images.length ? images : undefined,
      pdf: x.pdf,
      memo: (Q.get(item.id) ?? item).memo, // 수집하는 동안 붙인 메모까지
    };
    try {
      writeFile(kpath(rel), stringifyDoc(data, `# ${x.title}\n\n${markdown}`));
      gitCommit(config.knowledgeDir, `capture: ${item.id} ${x.title.slice(0, 60)}`, commitPaths);
    } catch (e) {
      gitRevert(config.knowledgeDir, commitPaths);
      throw e;
    }
    save({ status: 'captured', raw: rel, title: x.title, error: undefined });
    await notify(capturedMessage({ title: x.title, platform: item.platform, author: x.author, images: images.length, partial: quality === 'partial' }, { web: config.webUrl, id: item.id }));
    return { ok: true, assets: writtenAssets };
  } catch (e: any) {
    if (e instanceof LoginRequired) {
      item.attempts--;
      save({ status: 'waiting', waiting_stage: 'queued', error: e.message });
      if (!loginAlerted.has(e.platform)) {
        loginAlerted.add(e.platform);
        await notify(`🔐 ${e.platform} 재로그인 필요. 맥미니에서 npm run login 후 대기 중인 글을 다시 처리합니다.`);
      }
      return { ok: false, assets: [] };
    }
    if (e instanceof ProfileBusy) {
      item.attempts--;
      save({ error: e.message });
      log('capture 미룸:', e.message);
      return { ok: false, assets: [], halt: true };
    }
    const errMsg = e?.stderr ? gitFailureReason(e) : String(e?.message || e);
    log('capture 실패', item.url, errMsg);
    if (e instanceof DnsError) {
      item.attempts--;
      const n = (item.dns_failures ?? 0) + 1;
      if (n < MAX_DNS_FAILURES) {
        save({ dns_failures: n, error: errMsg });
        return { ok: false, assets: [] };
      }
    } else if (item.attempts < 2 && !(e instanceof BlockedUrlError)) {
      save({ error: errMsg });
      return { ok: false, assets: [] };
    }
    save({ status: 'failed', error: errMsg });
    await notify(`❌ 추출 실패: ${item.fetch_url || item.url}\n${errMsg}\n→ 그 기기의 Web Clipper로 "파일로 저장" 후 웹 UI 홈의 파일 수집으로 올려 주세요.`);
    return { ok: false, assets: [] };
  }
}

export async function runCapture(opts: { retryWaiting?: boolean; delayMs?: number; maxItems?: number; capture?: typeof captureOne } = {}): Promise<RunCaptureResult> {
  const delayMs = opts.delayMs ?? 2500;
  const maxItems = Math.max(1, Math.floor(opts.maxItems ?? 20));
  const captureFn = opts.capture ?? captureOne;
  const ready = (i: Q.Item) => i.status === 'queued' || (!!opts.retryWaiting && i.status === 'waiting' && i.waiting_stage === 'queued');
  const pick = (seen: Set<string>) => Q.all().filter((i) => !seen.has(i.id) && ready(i));
  const seen = new Set<string>();
  const initial = pick(seen);
  if (!initial.length) return { captured: 0, assets: [] };
  log(`capture: ${initial.length}건`);
  let captured = 0;
  const assets = new Set<string>();
  try {
    let batch = initial;
    while (batch.length && seen.size < maxItems) {
      for (const { id } of batch) {
        if (seen.size >= maxItems) break;
        seen.add(id);
        const it = Q.get(id); // 앞 글을 수집하는 동안 바뀌었을 수 있다
        if (!it || !ready(it)) continue;
        const r = await captureFn(it);
        if (r.ok) {
          captured++;
          for (const a of r.assets) assets.add(a);
        }
        if (r.halt) return { captured, assets: [...assets] };
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs)); // 사람 속도
      }
      if (seen.size >= maxItems) break;
      batch = pick(seen);
    }
  } finally {
    await closeBrowser();
  }
  return { captured, assets: [...assets] };
}
