import fs from 'node:fs';
import path from 'node:path';
import { kpath } from '../config.ts';
import * as Q from '../queue.ts';
import { notify } from '../notify.ts';
import { capturedMessage } from '../notify-text.ts';
import { gitCommit, gitFailureReason, gitRevert, log, stringifyDoc, writeFile, now } from '../util.ts';
import { config } from '../config.ts';
import { LoginRequired, closeBrowser, download, render } from '../capture/browser.ts';
import { fromClipperMd, fromFxTwitter, fromHtml, fromPdf, type Extracted } from '../capture/extract.ts';
import { storeFile, storeImages } from '../capture/assets.ts';
import { BlockedUrlError, assertPublicHost, guardedFetch } from '../url-guard.ts';

const loginAlerted = new Set<string>();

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

async function extract(item: Q.Item): Promise<Extracted & { pdf?: string; source?: string }> {
  if (item.file) {
    const buf = fs.readFileSync(item.file);
    const name = path.basename(item.file);
    if (/\.pdf$/i.test(name)) return { ...fromPdf(buf, name.replace(/\.pdf$/i, '')), pdf: storeFile(item.id, buf, 'source.pdf') };
    if (/\.md$/i.test(name)) return fromClipperMd(buf.toString('utf8'));
    return await fromHtml(buf.toString('utf8'), item.url);
  }
  await assertPublicHost(item.url);
  if (item.platform === 'pdf') {
    const { buf } = await download(item.url);
    return { ...fromPdf(buf, safeDecode(path.basename(new URL(item.url).pathname)).replace(/\.pdf$/i, '')), pdf: storeFile(item.id, buf, 'source.pdf') };
  }
  if (item.platform === 'x') {
    try {
      const r = await render(item.url, 'x');
      const x = await fromHtml(r.html, r.finalUrl);
      if (x.wordCount >= 5) return x;
    } catch (e) {
      if (e instanceof LoginRequired) log('X 로그인 필요 → FxTwitter 대체 경로');
    }
    return await fromFxTwitter(item.url);
  }
  if (await isPdf(item.url)) {
    const { buf } = await download(item.url);
    return { ...fromPdf(buf, item.url), pdf: storeFile(item.id, buf, 'source.pdf') };
  }
  const r = await render(item.url, item.platform);
  if (/application\/pdf/.test(r.contentType)) {
    const { buf } = await download(item.url);
    return { ...fromPdf(buf, item.url), pdf: storeFile(item.id, buf, 'source.pdf') };
  }
  return await fromHtml(r.html, r.finalUrl);
}

export type CaptureOneResult = { ok: boolean; assets: string[] };
export type RunCaptureResult = { captured: number; assets: string[] };

export async function captureOne(item: Q.Item, deps: { extract?: typeof extract; storeImages?: typeof storeImages } = {}): Promise<CaptureOneResult> {
  item.attempts++;
  try {
    const x = await (deps.extract ?? extract)(item);
    const quality = x.wordCount < 15 && !/!\[/.test(x.markdown) ? 'partial' : 'complete';
    const { markdown, images } = await (deps.storeImages ?? storeImages)(item.id, x.markdown, x.title);
    const writtenAssets = [...images, ...(x.pdf ? [x.pdf] : [])];
    const rel = path.join('raw', item.id.slice(0, 4), item.id.slice(4, 6), `${item.id}.raw.md`);
    const commitPaths = images.length ? [rel, 'ops/image-map.json'] : [rel];
    const data = {
      type: 'raw',
      id: item.id,
      title: x.title,
      source: x.source || item.url,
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
      memo: item.memo,
    };
    try {
      writeFile(kpath(rel), stringifyDoc(data, `# ${x.title}\n\n${markdown}`));
      gitCommit(config.knowledgeDir, `capture: ${item.id} ${x.title.slice(0, 60)}`, commitPaths);
    } catch (e) {
      gitRevert(config.knowledgeDir, commitPaths);
      throw e;
    }
    Object.assign(item, { status: 'captured', raw: rel, title: x.title, error: undefined });
    Q.save(item);
    await notify(capturedMessage({ title: x.title, platform: item.platform, author: x.author, images: images.length, partial: quality === 'partial' }, { web: config.webUrl, id: item.id }));
    return { ok: true, assets: writtenAssets };
  } catch (e: any) {
    if (e instanceof LoginRequired) {
      Object.assign(item, { status: 'waiting', waiting_stage: 'queued', error: e.message });
      Q.save(item);
      if (!loginAlerted.has(e.platform)) {
        loginAlerted.add(e.platform);
        await notify(`🔐 ${e.platform} 재로그인 필요. 맥미니에서 npm run login 후 대기 중인 글을 다시 처리합니다.`);
      }
      return { ok: false, assets: [] };
    }
    const errMsg = e?.stderr ? gitFailureReason(e) : String(e?.message || e);
    log('capture 실패', item.url, errMsg);
    if (item.attempts < 2 && !(e instanceof BlockedUrlError)) {
      item.error = errMsg;
      Q.save(item);
      return { ok: false, assets: [] };
    }
    Object.assign(item, { status: 'failed', error: errMsg });
    Q.save(item);
    await notify(`❌ 추출 실패: ${item.url}\n${errMsg}\n→ 그 기기의 Web Clipper로 "파일로 저장" 후 웹 UI 홈의 파일 수집으로 올려 주세요.`);
    return { ok: false, assets: [] };
  }
}

export async function runCapture(opts: { retryWaiting?: boolean; delayMs?: number; maxItems?: number; capture?: typeof captureOne } = {}): Promise<RunCaptureResult> {
  const delayMs = opts.delayMs ?? 2500;
  const maxItems = Math.max(1, Math.floor(opts.maxItems ?? 20));
  const captureFn = opts.capture ?? captureOne;
  const pick = (seen: Set<string>) =>
    Q.all().filter((i) => !seen.has(i.id) && (i.status === 'queued' || (opts.retryWaiting && i.status === 'waiting' && i.waiting_stage === 'queued')));
  const seen = new Set<string>();
  const initial = pick(seen);
  if (!initial.length) return { captured: 0, assets: [] };
  log(`capture: ${initial.length}건`);
  let captured = 0;
  const assets = new Set<string>();
  try {
    let batch = initial;
    while (batch.length && seen.size < maxItems) {
      for (const it of batch) {
        if (seen.size >= maxItems) break;
        seen.add(it.id);
        const r = await captureFn(it);
        if (r.ok) {
          captured++;
          for (const a of r.assets) assets.add(a);
        }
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
