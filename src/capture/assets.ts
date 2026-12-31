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

async function imgurAccessToken(fetchFn: typeof fetch, nowMs: number): Promise<string | null> {
  const { clientId, clientSecret, refreshToken } = config.imgur;
  if (!clientId) return null;
  if (!clientSecret || !refreshToken) return null; // 익명 업로드는 보존성이 약해 쓰지 않는다
  if (imgurToken && imgurToken.exp > nowMs) return imgurToken.token;
  const r = await fetchFn('https://api.imgur.com/oauth2/token', {
    method: 'POST',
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
  const token = await imgurAccessToken(fetchFn, nowFn()).catch((e) => {
    log(e.message);
    return null;
  });
  if (!token) return null;
  const form = new FormData();
  form.append('image', new Blob([new Uint8Array(buf)]), filename);
  form.append('type', 'file');
  form.append('title', title.slice(0, 120));
  const r = await fetchFn('https://api.imgur.com/3/image', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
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

/** 이미지 URL을 받아 assets/YYYY/MM/<id>/img-NN.webp 로 저장하고 문서에 쓸 URL을 돌려준다 */
export async function storeImages(id: string, markdown: string, title: string, deps?: AssetDeps): Promise<{ markdown: string; images: string[] }> {
  const dl = deps?.download ?? download;
  const re = IMAGE_MD_RE;
  const urls = imageUrls(markdown);
  const y = id.slice(0, 4), mo = id.slice(4, 6);
  const rel = path.join(y, mo, id);
  const dir = path.join(config.assetsDir, rel);
  const map = readJson<ImageMap>(mapPath(), {});
  let mapDirty = false;
  const replace = new Map<string, string>();
  const images: string[] = [];
  let n = 0;
  for (const u of urls.slice(0, 20)) {
    if (deps?.signal?.aborted) break;
    n++;
    try {
      const { buf, type } = await dl(u);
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
      const up = await uploadImgur(uploadBuf, title, uploadName, deps);
      map[local] = { original: u, imgur: up?.link, deletehash: up?.deletehash };
      mapDirty = true;
      replace.set(u, up?.link || `/assets/${local}`);
      images.push(local);
    } catch (e: any) {
      log(`이미지 저장 실패(원본 URL 유지): ${e.message}`);
    }
  }
  if (mapDirty && !deps?.signal?.aborted) writeJson(mapPath(), map);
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
