import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { config, kpath } from '../config.ts';
import { ensureDir, log, readJson, writeJson } from '../util.ts';
import { download } from './browser.ts';

type ImageMap = Record<string, { original: string; imgur?: string; deletehash?: string }>;
const mapPath = () => kpath('ops', 'image-map.json');

let imgurToken: { token: string; exp: number } | null = null;
let imgurBlockedUntil = 0;
const DEFAULT_IMGUR_COOLDOWN_MS = 30 * 60 * 1000;
const MIN_IMGUR_COOLDOWN_MS = 60_000;
const MAX_IMGUR_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export function resetImgurState() {
  imgurToken = null;
  imgurBlockedUntil = 0;
}

export function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number {
  const raw = (header || '').trim();
  if (!raw) return DEFAULT_IMGUR_COOLDOWN_MS;
  let ms: number;
  if (/^\d+(?:\.\d+)?$/.test(raw)) ms = Number(raw) * 1000;
  else {
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_IMGUR_COOLDOWN_MS;
    ms = parsed - nowMs;
  }
  return Math.min(MAX_IMGUR_COOLDOWN_MS, Math.max(MIN_IMGUR_COOLDOWN_MS, ms));
}

export function isSupportedImage(buf: Buffer, contentType: string): boolean {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  if (mime && !mime.startsWith('image/') && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') return false;
  const trimmed = buf.subarray(0, 64).toString('utf8').trimStart();
  if (/^<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(trimmed)) return false;
  return true;
}

type AssetDeps = { download?: typeof download; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal };

async function imgurAccessToken(fetchFn: typeof fetch, nowMs: number, signal?: AbortSignal): Promise<string | null> {
  const { clientId, clientSecret, refreshToken } = config.imgur;
  if (!clientId) return null;
  if (!clientSecret || !refreshToken) return null; // 익명 업로드는 보존성이 약해 쓰지 않는다
  if (imgurToken && imgurToken.exp > nowMs) return imgurToken.token;
  const r = await fetchFn('https://api.imgur.com/oauth2/token', {
    method: 'POST',
    signal,
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token' }),
  });
  if (!r.ok) throw new Error(`Imgur 토큰 갱신 실패 ${r.status}`);
  const j: any = await r.json();
  imgurToken = { token: j.access_token, exp: nowMs + (j.expires_in - 300) * 1000 };
  return imgurToken.token;
}

async function uploadImgur(buf: Buffer, title: string, filename = 'image.webp', deps?: AssetDeps): Promise<{ link: string; deletehash: string } | null> {
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const nowFn = deps?.now ?? Date.now;
  if (nowFn() < imgurBlockedUntil) return null;
  const token = await imgurAccessToken(fetchFn, nowFn(), deps?.signal).catch((e) => {
    log(e.message);
    return null;
  });
  if (!token || deps?.signal?.aborted) return null; // 시간이 지났으면 올리지 않는다(쓰지 않을 공개 사진이 남는다)
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(buf)]), filename);
  form.append('type', 'file');
  form.append('title', title.slice(0, 120));
  const r = await fetchFn('https://api.imgur.com/3/image', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: deps?.signal });
  if (r.status === 429) {
    const waitMs = parseRetryAfterMs(r.headers.get('retry-after'), nowFn());
    imgurBlockedUntil = nowFn() + waitMs;
    log(`Imgur 업로드 한도(429) — ${Math.ceil(waitMs / 60000)}분간 로컬 자산(/assets)만 사용`);
    return null;
  }
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    log(`Imgur 업로드 실패 ${r.status}${detail ? `: ${detail.slice(0, 240)}` : ''}`);
    return null;
  }
  const j: any = await r.json();
  return { link: j.data.link, deletehash: j.data.deletehash };
}

// URL 안의 괄호 한 겹을 허용한다. 예: .../File:Zettelkasten_(514941699).jpg
export const IMAGE_MD_RE = /!\[((?:\\.|[^\]\\])*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;

export const imageUrls = (markdown: string) =>
  [...new Set([...markdown.matchAll(IMAGE_MD_RE)].map((m) => m[2]).filter((u) => /^https?:/.test(u)))];

/** 이미지 URL을 받아 assets/YYYY/MM/<id>/img-NN.webp 로 저장하고 문서에 쓸 URL을 돌려준다. signal이 끝나면 거기서 멈추고 그때까지 받은 것만 돌려준다(나머지는 원본 URL) */
export async function storeImages(id: string, markdown: string, title: string, deps?: AssetDeps): Promise<{ markdown: string; images: string[] }> {
  const dl = deps?.download ?? download;
  const re = IMAGE_MD_RE;
  const urls = imageUrls(markdown);
  const y = id.slice(0, 4), mo = id.slice(4, 6);
  const rel = path.join(y, mo, id);
  const dir = path.join(config.assetsDir, rel);
  const map = readJson<ImageMap>(mapPath(), {});
  let mapDirty = false;
  const signal = deps?.signal;
  /** 응답하지 않는 서버를 기다리는 중에도 시간이 되면 바로 빠져나온다 */
  const untilStop = <T>(work: Promise<T>): Promise<T> => {
    if (!signal) return work;
    return new Promise((resolve, reject) => {
      const stop = () => reject(new Error('시간 상한'));
      if (signal.aborted) stop();
      signal.addEventListener('abort', stop, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  };
  const replace = new Map<string, string>();
  const images: string[] = [];
  let n = 0;
  for (const u of urls.slice(0, 20)) {
    if (signal?.aborted) break;
    n++;
    try {
      const { buf, type } = await untilStop(dl(u, signal));
      if (buf.length < 1500) continue; // 추적 픽셀·아이콘
      if (!isSupportedImage(buf, type)) {
        log(`이미지 아님 건너뜀(원본 URL 유지): ${type || 'unknown'}`);
        continue;
      }
      const gif = /gif/i.test(type);
      const name = `img-${String(n).padStart(2, '0')}.${gif ? 'gif' : 'webp'}`;
      const out = gif ? buf : await sharp(buf).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      ensureDir(dir);
      fs.writeFileSync(path.join(dir, name), out);
      const local = `${rel}/${name}`;
      const uploadBuf = gif ? out : await sharp(out).png().toBuffer();
      const uploadName = gif ? name : name.replace(/\.webp$/i, '.png');
      const up = await untilStop(uploadImgur(uploadBuf, title, uploadName, deps)).catch((e: any) => {
        if (!signal?.aborted) throw e;
        return null; // 이미 저장한 파일은 쓴다
      });
      map[local] = { original: u, imgur: up?.link, deletehash: up?.deletehash };
      mapDirty = true;
      replace.set(u, up?.link || `/assets/${local}`);
      images.push(local);
    } catch (e: any) {
      log(`이미지 저장 실패(원본 URL 유지): ${e.message}`);
    }
  }
  if (signal?.aborted) log(`이미지를 받는 시간이 지나 ${images.length}장만 저장했습니다(전체 ${urls.length}장, 나머지는 원본 URL 유지)`);
  if (mapDirty) writeJson(mapPath(), map);
  const md = markdown.replace(re, (all, alt, u) => (replace.has(u) ? `![${alt}](${replace.get(u)})` : all));
  return { markdown: md, images };
}

export function storeFile(id: string, buf: Buffer, name: string): string {
  const rel = path.join(id.slice(0, 4), id.slice(4, 6), id, name);
  const p = path.join(config.assetsDir, rel);
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, buf);
  return rel;
}
