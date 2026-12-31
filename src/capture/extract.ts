import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Defuddle } from 'defuddle/node';
import { parseDoc } from '../util.ts';
import { guardedFetch } from '../url-guard.ts';

export type Extracted = {
  title: string;
  author?: string;
  published?: string;
  site?: string;
  description?: string;
  language?: string;
  markdown: string;
  wordCount: number;
  extractor: string;
  extract_log?: Record<string, string>;
  doi?: string;
};

/** 본문 변환은 이 프로세스에서 한 번에 돈다. 10MB면 20초쯤 웹 UI·MCP가 멈추므로 상한을 둔다(그림을 글자로 넣은 data: 주소는 빼고 잰다) */
const MAX_HTML_CHARS = 12_000_000;
const DATA_URI = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]{2000,}/g;
/** 영상·도표가 아닌 iframe은 거의 광고다 */
const KEEP_FRAME = /youtube|youtu\.be|vimeo|datawrapper|flourish|tableau|codepen|spotify|soundcloud|google\.com\/maps/i;
/** 코드(글에 실린 <iframe> 예제일 수 있다)와 iframe을 함께 찾아, 코드 안은 건드리지 않는다 */
const CODE_OR_IFRAME = /(```[\s\S]*?```|`[^`\n]+`)|<iframe\b[^>]*>(?:\s*<\/iframe>)?/gi;

export const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** X·Threads 글은 제목이 "Post by @x on X"로만 나온다. 목록에서 구분되도록 본문 첫 줄을 붙인다 */
export function postTitle(title: string, markdown: string): string {
  const m = title.match(/^Post by (@[\w.]+) on (X|Threads)$/i);
  if (!m) return title;
  const line = markdown
    .split('\n')
    .filter((l) => !/^\s*(>|!\[|#|```|---)/.test(l))
    .map((l) => l.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[*_`\\]/g, '').trim())
    .find((l) => /[\p{L}\p{N}]{2}/u.test(l));
  return line ? `${m[1]} on ${m[2]}: ${[...line].slice(0, 80).join('')}` : title;
}

export async function fromHtml(html: string, url: string): Promise<Extracted> {
  const slim = html.length > 1_000_000 ? html.replace(DATA_URI, '') : html;
  if (slim.length > MAX_HTML_CHARS) throw new Error(`페이지가 너무 큽니다(${Math.round(slim.length / 1_000_000)}MB, 상한 ${MAX_HTML_CHARS / 1_000_000}MB)`);
  const r = await Defuddle(slim, url, { markdown: true });
  const markdown = (r.content || '').replace(CODE_OR_IFRAME, (m, code) => (code || KEEP_FRAME.test(m) ? m : '')).trim();
  return {
    title: postTitle((r.title || '').trim(), markdown) || url,
    author: r.author || undefined,
    published: r.published || undefined,
    site: r.site || r.domain || undefined,
    description: r.description || undefined,
    language: r.language || undefined,
    markdown,
    wordCount: markdown ? r.wordCount || words(markdown) : 0,
    extractor: `defuddle:${r.extractorType || 'generic'}`,
  };
}

const PDF_ARGS = ['-enc', 'UTF-8'];
let _ver = '';
function pdftotextVersion() {
  if (_ver) return _ver;
  const r = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });
  _ver = `${r.stdout || ''}${r.stderr || ''}`.match(/version\s+([\d.]+)/)?.[1] || '';
  return (_ver ||= 'unknown');
}

/** 파일 이름·프로그램 이름뿐인 PDF 메타데이터 제목 */
const JUNK_PDF_TITLE = /\.(tex|dvi|docx?|pptx?|hwpx?|xlsx?|pdf|indd|qxd)$|^(microsoft (word|powerpoint|excel)|powerpoint|untitled|제목 ?없음|무제|slide \d+|\d{4}년 ?0+월)/i;
/** 첫 쪽에서 제목으로 볼 수 없는 줄: 저작권 안내, 학회·쪽 번호, 앞 문장이 이어지는 소문자 줄 */
const NOT_TITLE = /arXiv|^\d+$|permission|copyright|licen[sc]e|attribution|proceedings|conference|hereby|solely for|scholarly/i;

export function fromPdf(buf: Buffer, fallbackTitle: string): Extracted {
  if (!buf.subarray(0, 1024).includes('%PDF-')) throw new Error(buf.length ? 'PDF 파일이 아닙니다(내용이 PDF 형식이 아님)' : '빈 PDF 파일입니다(0바이트)');
  const tmp = path.join(os.tmpdir(), `ip-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`);
  fs.writeFileSync(tmp, buf);
  let text = '';
  let title = fallbackTitle;
  try {
    try {
      // -layout 은 두 단 조판을 한 줄에 나란히 붙여 읽기 순서를 섞는다 → 기본(읽기 순서) 모드
      text = execFileSync('pdftotext', PDF_ARGS.concat([tmp, '-']), { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e: any) {
      const why = String(e.stderr || '');
      if (e.code === 'ENOENT') throw new Error('pdftotext가 설치돼 있지 않습니다(brew install poppler)');
      if (/password/i.test(why)) throw new Error('암호가 걸린 PDF라 글자를 꺼내지 못했습니다. 암호를 푼 파일로 다시 올려 주세요');
      throw new Error(`손상된 PDF라 열지 못했습니다(${why.split('\n').find(Boolean)?.slice(0, 120) || e.code || '알 수 없는 오류'})`);
    }
    try {
      const info = execFileSync('pdfinfo', [tmp], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
      const t = info.match(/^Title:[ \t]+(\S.*)$/m)?.[1]?.trim();
      if (t && !JUNK_PDF_TITLE.test(t)) title = t;
    } catch {}
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (title === fallbackTitle || /^\d{4}\.\d{4,5}$/.test(title)) {
    const first = text.split('\n').map((l) => l.trim()).find((l) => l.length > 8 && l.length < 160 && !NOT_TITLE.test(l) && !/^[a-z]/.test(l));
    if (first) title = first.slice(0, 120);
  }
  let page = 1;
  const paged = `<!-- p.1 -->\n\n${text.replace(/\f/g, () => `\n\n<!-- p.${++page} -->\n\n`)}`;
  const doi = text.match(/\b(10\.\d{4,9}\/[^\s"<>]+[^\s"<>.,;)])/)?.[1];
  const clean = paged.replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  return {
    title,
    markdown: clean,
    wordCount: words(text), // 코드가 넣은 쪽 표시는 세지 않는다. 스캔 PDF가 글이 있는 것처럼 보인다
    extractor: text.trim().length > 200 ? 'pdftotext' : 'pdftotext:empty(스캔 PDF 가능성)',
    extract_log: { tool: 'pdftotext', version: pdftotextVersion(), args: PDF_ARGS.join(' '), at: new Date().toISOString(), pages: String(page) },
    doi,
  };
}

/** arXiv PDF는 제목 메타데이터가 없고 첫 줄이 안내문인 경우가 많다. 초록 페이지의 제목을 쓰고, 못 받으면 undefined */
export async function arxivTitle(url: string, fetchFn: typeof guardedFetch = guardedFetch, signal?: AbortSignal): Promise<string | undefined> {
  const id = url.match(/^https?:\/\/(?:www\.)?arxiv\.org\/pdf\/([\w.\-/]+?)(?:\.pdf)?(?:[?#]|$)/i)?.[1];
  if (!id) return undefined;
  try {
    const r = await fetchFn(`https://arxiv.org/abs/${id}`, { timeoutMs: 10_000, totalMs: 15_000, maxBytes: 2_000_000, signal });
    const t = r.status === 200 ? r.body.toString('utf8').match(/<meta name="citation_title" content="([^"]+)"/)?.[1] : undefined;
    return t?.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 올린 글 파일을 읽는다. 문서가 밝힌 인코딩, UTF-8, 옛 한국 사이트의 EUC-KR(CP949) 가운데 깨진 글자가 가장 적은 것으로 푼다. 글자 하나가 깨진 UTF-8 파일도 UTF-8이다 */
export function decodeText(buf: Buffer): string {
  const [a, b] = buf;
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  const named = buf.subarray(0, 4096).toString('latin1').match(/charset=["']?([\w-]+)/i)?.[1];
  let best = { text: '', broken: Infinity };
  for (const enc of [named, 'utf-8', 'euc-kr']) {
    if (!enc) continue;
    try {
      const text = new TextDecoder(enc).decode(buf);
      const broken = text.split('\uFFFD').length - 1;
      if (broken < best.broken) best = { text, broken };
    } catch {} // 모르는 인코딩 이름
  }
  return best.text;
}

function safeHttpSource(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Web Clipper로 저장한 .md 파일(수동 경로) */
export function fromClipperMd(text: string): Extracted & { source?: string } {
  const { data, body } = parseDoc(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  const rawAuthor = Array.isArray(data.author) ? data.author.map(String).join(', ') : data.author != null ? String(data.author) : undefined;
  const title = (data.title != null ? String(data.title).trim() : '') || body.match(/^#\s+(.+)$/m)?.[1]?.trim() || 'untitled';
  const description = data.description != null ? String(data.description) : undefined;
  return {
    title,
    author: rawAuthor?.replace(/\[\[|\]\]/g, ''),
    published: data.published ? String(data.published) : undefined,
    description,
    markdown: body.trim(),
    wordCount: words(body),
    extractor: 'obsidian-web-clipper',
    source: safeHttpSource(data.source),
  };
}

type Block = { type: string; text: string; entityRanges?: { key: number; offset: number; length: number }[]; inlineStyleRanges?: { style: string; offset: number; length: number }[] };

/** 굵게·기울임·링크를 Markdown으로. offset은 UTF-16 단위라 문자열 자르기와 맞는다 */
function inline(b: Block, linkOf: (key: number) => string | undefined): string {
  const marks: { at: number; open: boolean; s: string; len: number; n: number }[] = [];
  let n = 0;
  const wrap = (offset: number, length: number, open: string, close: string) => {
    let from = offset, to = offset + length;
    while (from < to && /\s/.test(b.text[from])) from++; // "** 굵게**"는 Markdown에서 굵게가 되지 않는다
    while (to > from && /\s/.test(b.text[to - 1])) to--;
    if (from < to) marks.push({ at: from, open: true, s: open, len: to - from, n }, { at: to, open: false, s: close, len: to - from, n: n++ });
  };
  for (const r of b.entityRanges || []) {
    const url = linkOf(r.key);
    if (url) wrap(r.offset, r.length, '[', `](${url})`);
  }
  // 제목 전체를 굵게 한 경우가 많다. 제목은 이미 굵게 보이므로 표시하지 않는다
  if (!b.type.startsWith('header')) for (const r of b.inlineStyleRanges || []) if (r.style === 'Bold' || r.style === 'Italic') wrap(r.offset, r.length, r.style === 'Bold' ? '**' : '*', r.style === 'Bold' ? '**' : '*');
  // 같은 자리에서는 닫는 표시가 먼저, 여는 표시는 긴 범위가 먼저, 닫는 표시는 짧은 범위가 먼저다. 범위까지 같으면 나중에 연 것을 먼저 닫는다
  marks.sort((x, y) => x.at - y.at || Number(x.open) - Number(y.open) || (x.open ? y.len - x.len || x.n - y.n : x.len - y.len || y.n - x.n));
  let out = '', at = 0;
  for (const m of marks) {
    out += b.text.slice(at, m.at) + m.s;
    at = m.at;
  }
  return out + b.text.slice(at);
}

/** X 롱폼 아티클의 본문(Draft.js blocks)을 Markdown으로 바꾼다. 형식을 모르면 빈 문자열 */
export function articleMarkdown(article: any): string {
  const content = article?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content?.blocks)) return '';
  const map = content.entityMap || {};
  const entities = new Map<string, any>(Array.isArray(map) ? map.map((e: any) => [String(e.key), e.value]) : Object.entries(map));
  const media = new Map<string, any>([...(article.media_entities || []), article.cover_media].filter(Boolean).map((m: any) => [String(m.media_id), m.media_info]));
  const image = (id: string) => {
    const i = media.get(id);
    const poster = i?.preview_image?.original_img_url;
    return i?.original_img_url ? `![](${i.original_img_url})` : poster ? `![영상 썸네일](${poster})` : '';
  };
  const out: string[] = [];
  let list = '';
  let n = 0;
  const cover = article.cover_media?.media_id ? image(String(article.cover_media.media_id)) : '';
  if (cover) out.push(cover);
  for (const b of content.blocks as Block[]) {
    const kind = b.type === 'ordered-list-item' ? 'ol' : b.type === 'unordered-list-item' ? 'ul' : '';
    let text = '';
    if (b.type === 'atomic') {
      text = (b.entityRanges || [])
        .map(({ key }) => entities.get(String(key)))
        .map((e) => {
          if (e?.type === 'MEDIA') return (e.data.mediaItems || []).map((m: any) => image(String(m.mediaId))).filter(Boolean).join('\n\n');
          if (e?.type === 'MARKDOWN') return String(e.data.markdown || '');
          if (e?.type === 'DIVIDER') return '---';
          if (e?.type === 'TWEET') return `> [인용한 X 게시물](https://x.com/i/status/${e.data.tweetId})`;
          return e?.data?.url ? `<${e.data.url}>` : '';
        })
        .filter(Boolean)
        .join('\n\n');
    } else {
      text = inline(b, (key) => (entities.get(String(key))?.type === 'LINK' ? entities.get(String(key)).data.url : undefined)).trim();
      if (!text) continue;
      if (b.type.startsWith('header')) text = `${b.type === 'header-one' ? '#' : b.type === 'header-two' ? '##' : '###'}# ${text.replace(/\n/g, ' ')}`;
      else if (b.type === 'blockquote') text = `> ${text.replace(/\n/g, '\n> ')}`;
      else if (b.type === 'code-block') text = `\`\`\`\n${b.text}\n\`\`\``;
      else if (kind) text = `${kind === 'ol' ? `${(n = list === 'ol' ? n + 1 : 1)}.` : '-'} ${text.replace(/\n/g, '\n  ')}`;
    }
    if (!text) continue;
    if (kind && kind === list) out[out.length - 1] += `\n${text}`;
    else out.push(text);
    list = kind;
  }
  return out.join('\n\n');
}

/** X 대체 경로: 로그인 없이 FxTwitter 공개 API. (맥미니의 로그인 브라우저가 기본 경로) */
export async function fromFxTwitter(url: string, fetchFn: typeof fetch = fetch): Promise<Extracted> {
  const m = new URL(url).pathname.match(/^\/(\w+)\/(?:web\/)?(status|article)\/(\d+)/);
  // x.com/i/article/<번호>의 번호는 글 번호가 아니라 아티클 번호라 이 경로로는 찾을 수 없다
  if (!m || (m[1] === 'i' && m[2] === 'article')) throw new Error('X 로그인이 풀려 이 주소로는 글을 찾지 못했습니다. 글의 공유 버튼으로 복사한 /status/ 주소로 다시 보내거나 npm run login 후 다시 시도하세요');
  const r = await fetchFn(`https://api.fxtwitter.com/${m[1]}/status/${m[3]}`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`FxTwitter ${r.status}`);
  const t: any = ((await r.json()) as { tweet?: any }).tweet;
  if (!t) throw new Error('FxTwitter 응답에 글 없음');
  const media = (x: any) =>
    [...(x.media?.photos || []).map((p: any) => `![](${p.url})`), ...(x.media?.videos || []).map((v: any) => `![영상 썸네일](${v.thumbnail_url})\n[영상](${v.url})`)].join('\n\n');
  const article = t.article ? articleMarkdown(t.article) : '';
  if (t.article && !article) throw new Error('X 아티클 본문을 읽지 못했습니다(응답 형식이 바뀐 것으로 보임)');
  // 아티클을 올린 글의 본문은 아티클 주소 한 줄뿐이다
  const text = String(t.text || '');
  const parts = [article && /^\s*(https?:\/\/\S+)?\s*$/.test(text) ? '' : text, media(t)];
  if (t.quote) parts.push(`> **@${t.quote.author?.screen_name}** 인용\n>\n> ${String(t.quote.text).replace(/\n/g, '\n> ')}${media(t.quote) ? `\n\n${media(t.quote)}` : ''}\n>\n> ${t.quote.url}`);
  parts.push(article);
  const markdown = parts.filter(Boolean).join('\n\n');
  return {
    title: String(t.article?.title || '').trim() || `${t.author.name} on X: ${text.split('\n')[0].slice(0, 80)}`,
    author: `${t.author.name} (@${t.author.screen_name})`,
    published: t.created_timestamp ? new Date(t.created_timestamp * 1000).toISOString() : t.created_at,
    site: 'X',
    language: t.lang,
    markdown,
    wordCount: words(markdown),
    extractor: article ? 'fxtwitter:article' : 'fxtwitter',
  };
}
