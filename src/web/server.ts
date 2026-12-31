import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { Marked } from 'marked';
import { config } from '../config.ts';
import * as Q from '../queue.ts';
import * as S from '../query.ts';
import { ensureDir, listenFailure, log } from '../util.ts';
import { parseCaptureText } from '../capture-input.ts';
import { BlockedUrlError } from '../url-guard.ts';
import { opsMetrics } from '../ops.ts';
import * as C from '../conversation-knowledge.ts';
import * as R from '../relations.ts';
import { makeIndex } from '../pipeline.ts';
import { TOOL_NAMES } from '../mcp.ts';
import { lastExposure } from '../exposure.ts';
import { lastNotify } from '../notify.ts';
import { lastInbound } from '../telegram-inbound.ts';
import { redistillStatus, redistillTargets } from '../stages/redistill.ts';
import { explainStatus, explainTargets } from '../stages/explain.ts';
import { EFFORT_TOP, effortReport, lastVaultSync, vaultSyncAge, type EffortReport } from '../efforts.ts';
import { CSS, GRAPH_JS } from './assets.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const enc = encodeURIComponent;

const TYPE_LABEL: Record<string, string> = { topic: '주제', claim: '노트', explainer: '해설', source: '출처', conversation: '대화', raw: '원문' };
const TIER_LABEL: Record<string, string> = { deep: '깊게', light: '가볍게', archive: '보관만' };

const badge = (type: string) => `<span class="badge t-${esc(type)}">${esc(TYPE_LABEL[type] || type)}</span>`;
const tierBadge = (t?: string) => (t ? `<span class="badge tier-${esc(t)}">${esc(TIER_LABEL[t] || t)}</span>` : '');
/** 시각이 든 값은 이 기기의 시간대로 바꾼다("2026-12-28 03:30:55"). 날짜만 있는 값과 읽지 못하는 값은 null */
const local = (s?: string) => {
  const v = String(s ?? '');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(Z|[+-]\d\d:?\d\d)$/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString('sv');
};
const date = (s?: string) => (s ? esc((local(s) ?? String(s)).slice(0, 10)) : '');
/** 게시일은 날짜만 아는 경우가 많아 자정 UTC로 저장된다. 그때는 시간대로 옮기지 않는다 */
const day = (s?: string) => (/T00:00:00(\.0+)?Z$/.test(String(s ?? '')) ? esc(String(s).slice(0, 10)) : date(s));
const time = (s?: string) => (s ? esc((local(s) ?? String(s)).slice(11, 16)) : '');

function layout(title: string, body: string, opts: { q?: string; active?: string } = {}) {
  const nav = [
    ['/', '홈'],
    ['/topics', '주제'],
    ['/sources', '출처'],
    ['/explainers', '해설'],
    ['/notes', '노트'],
    ['/efforts', '에포트'],
    ['/ops', '운영'],
  ]
    .map(([h, l]) => `<a href="${h}" class="${opts.active === h ? 'on' : ''}">${l}</a>`)
    .join('');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · 지식</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/pretendard@1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
<style>${CSS}</style></head><body>
<header class="top"><div class="wrap bar"><a class="brand" href="/">지식</a>
<form action="/search" class="sf"><input name="q" value="${esc(opts.q || '')}" placeholder="검색 (한국어·영어, 의미 검색 포함)" autocomplete="off"></form>
<nav>${nav}</nav></div></header>
<main class="wrap">${body}</main></body></html>`;
}

function itemRow(h: any, extra = '') {
  return `<li class="row"><a href="/n/${enc(h.name)}"><div class="rt">${badge(h.type)}${tierBadge(h.tier)} <span class="ttl">${esc(h.title)}</span></div>
${h.snippet || h.summary ? `<div class="rs">${esc(String(h.snippet || h.summary).replace(/^- /gm, '').slice(0, 200))}</div>` : ''}
<div class="rm">${[h.platform && esc(h.platform), date(h.created), extra].filter(Boolean).join(' · ')}</div></a></li>`;
}

const NAMED_REF: Record<string, string> = { colon: ':', tab: '\t', newline: '\n', sol: '/', period: '.', amp: '&', lpar: '(', rpar: ')', num: '#', quest: '?' };

/**
 * 스킴이 없거나(상대 경로) http·https·mailto 인 주소만 링크로 둔다. javascript:·data: 등은 막는다.
 * 브라우저처럼 문자 참조(&#58; &colon;)를 풀고 제어 문자·공백을 지운 뒤에 본다(javascript&#58;… 우회 방지).
 */
const safeCodePoint = (n: number) => String.fromCodePoint(Number.isInteger(n) && n > 0 && n <= 0x10ffff ? n : 0xfffd);

export const safeHref = (href: unknown) => {
  const h = String(href ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, x) => safeCodePoint(parseInt(x, 16)))
    .replace(/&#(\d+);?/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (all, n) => NAMED_REF[n.toLowerCase()] ?? all)
    .replace(/[\u0000-\u0020\u007f]/g, '');
  const scheme = h.match(/^([^/?#]*?):/)?.[1];
  if (scheme === undefined) return !/&[a-z]+;/i.test(h.split(/[/?#]/)[0]); // 풀지 못한 참조가 스킴 자리에 있으면 막는다
  return /^(https?|mailto)$/i.test(scheme);
};

const isHttpHref = (u: unknown): boolean => typeof u === 'string' && /^https?:\/\//i.test(u.trim()) && safeHref(u);

function safeAssetHref(rel: unknown): string | null {
  if (typeof rel !== 'string') return null;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const segs = trimmed.split(/[\\/]/);
  if (!segs.length || segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  return `/assets/${segs.map(enc).join('/')}`;
}

function parsePage(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(10_000, Math.floor(n)) : 0;
}

/**
 * 원문(PDF·트윗 텍스트)과 LLM 출력은 신뢰할 수 없다. 마크다운 안의 HTML은 글자 그대로 보이게 하고,
 * 위험한 스킴의 링크·이미지는 무력화한다(저장형 XSS 방지).
 */
const md = new Marked({ async: false });
md.use({
  extensions: [
    {
      // 표준 규칙은 **"인용"**가 처럼 닫는 ** 앞이 문장부호이고 뒤에 글자가 붙으면 굵게로 보지 않는다. 조사가 바로 붙는 한글 앞에서만 인정한다
      name: 'strong',
      level: 'inline',
      start: (src) => src.indexOf('**'),
      tokenizer(src) {
        const m = src.match(/^\*\*(?![\s*])((?:(?!\*\*)[^\n])*[^\s\p{L}\p{N}*])\*\*(?=[가-힣])/u);
        if (!m || (m[1].match(/`/g)?.length ?? 0) % 2) return undefined;
        return { type: 'strong', raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
      },
    },
  ],
  renderer: {
    html: (t) => esc(t.text),
    link(t) {
      if (!safeHref(t.href)) t.href = '#';
      return false;
    },
    image(t) {
      if (!safeHref(t.href)) t.href = '';
      return false;
    },
  },
});

export function toHtml(markdown: string, wikilink: (name: string, alias?: string) => string = (n, a) => esc(a || n)) {
  const links: string[] = [];
  const marked = markdown.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_, n, alias) => `WIKILINK${links.push(wikilink(n.trim(), alias)) - 1}END`);
  return (md.parse(marked) as string).replace(/WIKILINK(\d+)END/g, (all, i) => links[Number(i)] ?? all);
}

function renderMarkdown(body: string) {
  const d = S.idx();
  const has = d.prepare('SELECT 1 FROM docs WHERE name = ?');
  return toHtml(body, (name, alias) => {
    const label = esc(alias || name);
    return has.get(name) ? `<a class="wl" href="/n/${enc(name)}">${label}</a>` : `<span class="wl dead">${label}</span>`;
  });
}

export const app = new Hono();

// Hono는 처리 중에 난 예외를 미들웨어로 던지지 않고 onError로 넘긴다
app.onError((e: any, c) => {
  if (typeof e.getResponse === 'function') return e.getResponse();
  const message = e.code === 'ERR_SQLITE_ERROR' ? `색인 파일을 읽지 못했습니다. npm run cli -- index 로 다시 만드세요. (${e.message})` : e.message;
  log(`웹 요청 처리 실패 ${c.req.method} ${c.req.path}: ${message}`);
  if (c.req.path.startsWith('/api/')) return c.json({ ok: false, error: message }, 500, { 'cache-control': 'no-store' });
  return c.html(layout('오류', `<div class="empty"><h2>문제가 생겼습니다</h2><p>${esc(message)}</p></div>`), 500);
});

/**
 * 쓰기 요청은 이 웹 UI 화면에서 온 것만 받는다(다른 사이트가 사용자의 브라우저로 몰래 보내는 요청 차단).
 * 1순위: 브라우저가 붙이는 Sec-Fetch-Site. 프록시(tailscale serve)가 Host를 바꿔도 영향받지 않는다.
 * 2순위(구형 브라우저): Origin 호스트가 Host 또는 X-Forwarded-Host와 같아야 한다.
 * 둘 다 없으면 브라우저가 아닌 요청(curl 등)이라 이 공격과 무관하므로 통과.
 */
export function isSameOriginWrite(h: (name: string) => string | undefined): boolean {
  const site = h('sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = h('origin');
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return [h('host'), h('x-forwarded-host')].some((x) => !!x && x.split(',')[0].trim() === originHost);
}

app.use('*', async (c, next) => {
  c.header('X-Frame-Options', 'DENY');
  c.header('Content-Security-Policy', "frame-ancestors 'none'");
  c.header('X-Content-Type-Options', 'nosniff');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !isSameOriginWrite((n) => c.req.header(n))) {
    return c.text('forbidden: cross-site request', 403);
  }
  await next();
});

/**
 * 사람만 해야 하는 쓰기(대화 지식 승인·관계 승인·MCP 토큰 교체)는 브라우저 화면에서 온 요청만 받는다.
 * 위 검사는 Sec-Fetch-Site가 없는 요청(curl 등)을 통과시키므로, 여기서는 그 헤더를 반드시 요구한다.
 * tailnet 안에서 셸을 쓰는 AI 에이전트가 프롬프트 인젝션으로 그냥 curl을 보내는 경로를 막는다.
 * 헤더를 일부러 꾸며 보내는 것까지는 막지 못한다(tailnet 기기 자체가 신뢰 경계다).
 */
const browserOnly = async (c: any, next: () => Promise<void>) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('sec-fetch-site') !== 'same-origin') return c.text('forbidden: 웹 UI 화면에서만 할 수 있습니다', 403);
  return next();
};
app.use('/ops/candidates/*', browserOnly);
app.use('/ops/relations/*', browserOnly);
app.use('/ops/mcp-token/*', browserOnly);

app.get('/assets/*', (c) => {
  let rel: string;
  try {
    rel = decodeURIComponent(c.req.path.slice('/assets/'.length));
  } catch {
    return c.text('bad request', 400);
  }
  if (!rel || rel.includes('\0')) return c.notFound();
  const segs = rel.split(/[\\/]/);
  if (!segs.length || segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return c.notFound();
  const root = path.resolve(config.assetsDir);
  const p = path.resolve(root, rel);
  if (!p.startsWith(root + path.sep) || !fs.existsSync(root) || !fs.existsSync(p)) return c.notFound();
  const realRoot = fs.realpathSync(root);
  const realP = fs.realpathSync(p);
  if (!realP.startsWith(realRoot + path.sep) || !fs.statSync(realP).isFile()) return c.notFound();
  const type = realP.endsWith('.webp') ? 'image/webp' : realP.endsWith('.gif') ? 'image/gif' : realP.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
  return c.body(fs.readFileSync(realP), 200, { 'content-type': type, 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff' });
});

app.get('/', (c) => {
  const st = S.stats();
  const q = Q.counts();
  const topics = S.topics().slice(0, 12);
  const recent = S.recentCaptures(12);
  const alerts = (q.failed || 0) + (q.waiting || 0);
  const body = `
<section class="stats">
  <div><b>${st.byType.topic || 0}</b><span>주제</span></div>
  <div><b>${st.byType.claim || 0}</b><span>원자 노트</span></div>
  <div><b>${st.byType.explainer || 0}</b><span>해설 노트</span></div>
  <div><b>${st.byType.source || 0}</b><span>출처 노트</span></div>
  <div><b>${st.byType.raw || 0}</b><span>원문</span></div>
</section>
${alerts ? `<a class="alert" href="/ops">확인 필요 ${alerts}건 (실패 ${q.failed || 0} · 보류 ${q.waiting || 0}) →</a>` : ''}
<form class="capture" method="post" action="/capture"><input name="url" type="url" placeholder="URL 바로 수집하기" required><input name="memo" placeholder="메모(선택)"><label><input type="checkbox" name="deep"> 깊게</label><button>수집</button></form>
<form class="capture" method="post" action="/upload" enctype="multipart/form-data"><input name="file" type="file" accept=".pdf,.md,.html,.htm,application/pdf,text/markdown,text/html" required><input name="memo" placeholder="메모(선택)"><label><input type="checkbox" name="deep"> 깊게</label><button>파일 수집</button></form>
<div class="cols">
<section><h2>주제 지도 <a class="more" href="/topics">전체</a></h2>
${topics.length ? `<ul class="list">${topics.map((t: any) => `<li class="row"><a href="/n/${enc(t.name)}"><div class="rt">${badge('topic')} <span class="ttl">${esc(t.title)}</span></div><div class="rs">${esc(t.summary)}</div><div class="rm">링크 ${t.n} · ${date(t.updated)}</div></a></li>`).join('')}</ul>` : '<p class="muted">아직 주제가 없습니다. 새벽 reflect가 돌면 생깁니다.</p>'}
</section>
<section><h2>최근 수집 <a class="more" href="/sources">전체</a></h2>
<ul class="list">${recent.map((r: any) => itemRow(r)).join('') || '<p class="muted">아직 없습니다.</p>'}</ul>
</section></div>
<p class="foot muted">색인 ${date(st.built)} ${time(st.built)} · 대기열 ${Object.entries(q).map(([k, v]) => `${Q.statusLabel(k)} ${v}`).join(' · ') || '비어 있음'}</p>`;
  return c.html(layout('홈', body, { active: '/' }));
});

const done = (c: any, msg: string, sub: string, status = 200) =>
  c.html(layout('수집', `<div class="empty"><h2>${esc(msg)}</h2><p class="muted">${esc(sub)}</p><p><a href="/">← 홈</a> · <a href="/ops">운영 화면</a></p></div>`), status);

const resultMessage = (r: Q.EnqueueResult) =>
  r.duplicate ? (r.promoted ? '이미 있음 → 깊게로 올렸습니다' : `이미 저장됨 (${Q.statusLabel(r.item.status)})`) : r.requeued ? '다시 수집합니다. 파이프라인이 곧 처리합니다.' : '대기열에 넣었습니다. 파이프라인이 곧 처리합니다.';

const captureFormLimit = bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => done(c, '요청 본문이 너무 큽니다(최대 64KB)', '', 413),
});

app.post('/capture', captureFormLimit, async (c) => {
  const f = await c.req.parseBody();
  const url = typeof f.url === 'string' ? f.url.trim() : '';
  if (!url) return done(c, '수집할 수 없는 주소입니다', 'URL을 입력해 주세요', 400);
  const memo = typeof f.memo === 'string' ? f.memo.trim() || undefined : undefined;
  try {
    const r = Q.enqueue({ url, memo, forceDeep: !!f.deep, origin: 'web' });
    return done(c, resultMessage(r), [Q.memoNote(r), r.item.url].filter(Boolean).join(' · '));
  } catch (e: any) {
    if (e instanceof BlockedUrlError) return done(c, '수집할 수 없는 주소입니다', e.message, 400);
    throw e;
  }
});

app.get('/quick', (c) => {
  const url = (c.req.query('url') || '').trim();
  const memo = (c.req.query('memo') || '').trim();
  const deep = c.req.query('deep') === '1' || c.req.query('deep') === 'true';
  const body = `<h1 class="h">빠른 수집</h1>
<form class="capture" method="post" action="/capture">
  <input name="url" type="url" value="${esc(url)}" placeholder="https://..." required${url ? '' : ' autofocus'}>
  <input name="memo" value="${esc(memo)}" placeholder="메모(선택)">
  <label><input type="checkbox" name="deep"${deep ? ' checked' : ''}> 깊게</label>
  <button${url ? ' autofocus' : ''}>수집</button>
</form>
<p class="muted">이 페이지는 GET으로 자동 수집하지 않습니다. 수집 버튼을 누르거나 Enter를 누르면 대기열에 추가됩니다.</p>
<p class="foot"><a href="/">← 홈</a> · <a href="/ops">운영 화면</a></p>`;
  return c.html(layout('빠른 수집', body));
});

function parseBool(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') return /^(?:true|1|yes|on)$/i.test(v.trim());
  return false;
}

const CAPTURE_API_MAX = 64 * 1024;
const captureApiLimit = bodyLimit({
  maxSize: CAPTURE_API_MAX,
  onError: (c) => c.json({ ok: false, error: '요청 본문이 너무 큽니다(최대 64KB)' }, 413, { 'cache-control': 'no-store' }),
});

app.post('/api/capture', captureApiLimit, async (c) => {
  if (!/^application\/json\b/i.test(c.req.header('content-type') || '')) {
    return c.json({ ok: false, error: 'application/json 요청만 받습니다' }, 415, { 'cache-control': 'no-store' });
  }
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, { 'cache-control': 'no-store' });
  }
  const rawUrl = typeof (body as any).url === 'string' ? (body as any).url.trim() : '';
  const rawText = typeof (body as any).text === 'string' ? (body as any).text.trim() : '';
  const bodyMemo = typeof (body as any).memo === 'string' ? (body as any).memo.trim() : '';
  let urls: string[] = [];
  let memo = bodyMemo || undefined;
  let forceDeep = parseBool((body as any).deep);
  if (rawUrl) {
    if (/\s/.test(rawUrl)) {
      const parsed = parseCaptureText(rawUrl);
      urls = parsed.urls.length ? parsed.urls : [rawUrl];
      if (!memo && parsed.memo) memo = parsed.memo;
      if (parsed.deep) forceDeep = true;
    } else {
      urls = [rawUrl];
    }
  } else if (rawText) {
    const parsed = parseCaptureText(rawText);
    urls = parsed.urls;
    if (!memo && parsed.memo) memo = parsed.memo;
    if (parsed.deep) forceDeep = true;
  }
  if (!urls.length) return c.json({ ok: false, error: 'url이 필요합니다' }, 400, { 'cache-control': 'no-store' });
  const items = urls.map((url) => {
    try {
      const r = Q.enqueue({ url, memo, forceDeep, origin: 'web' });
      const message = [resultMessage(r), Q.memoNote(r)].filter(Boolean).join('. ');
      return { ok: true as const, id: r.item.id, url: r.item.url, status: r.item.status, duplicate: r.duplicate, promoted: !!r.promoted, message };
    } catch (e: any) {
      if (e instanceof BlockedUrlError) return { ok: false as const, url, error: e.message };
      throw e;
    }
  });
  // 하나만 읽는 단축어를 위해 처음 저장된 글을 맨 위에 그대로 두고, 여러 개면 message에 모두 적는다
  const first = items.find((i) => i.ok);
  if (!first) return c.json({ ok: false, error: items.map((i) => (i.ok ? '' : i.error)).join('\n'), items }, 400, { 'cache-control': 'no-store' });
  const message = items.length > 1 ? items.map((i) => `${i.url}: ${i.ok ? i.message : i.error}`).join('\n') : first.message;
  return c.json({ ...first, message, items }, 200, { 'cache-control': 'no-store' });
});

/** 파일 수집: PDF, Web Clipper로 "파일로 저장"한 .md, .html */
const UPLOAD_MAX = 50 * 1024 * 1024;
// 본문을 다 읽기 전에 실제 바이트 수로 끊는다(Content-Length를 믿지 않는다). 폼 필드·경계 몫으로 여유를 둔다
const uploadLimit = bodyLimit({ maxSize: UPLOAD_MAX + 1024 * 1024, onError: (c) => done(c, '50MB를 넘는 파일은 받지 않습니다', 'PDF라면 URL로 수집해 주세요', 413) });
app.post('/upload', uploadLimit, async (c) => {
  const f = await c.req.parseBody();
  const file = f.file;
  if (!(file instanceof File) || !file.size) return done(c, '파일을 골라 주세요', 'PDF, .md(Web Clipper), .html', 400);
  if (!/\.(pdf|md|html?)$/i.test(file.name)) return done(c, 'PDF, .md(Web Clipper), .html 파일만 받습니다', file.name, 400);
  if (file.size > UPLOAD_MAX) return done(c, '50MB를 넘는 파일은 받지 않습니다', 'PDF라면 URL로 수집해 주세요', 400);
  ensureDir(config.uploadsDir);
  const local = path.join(config.uploadsDir, `${randomUUID()}-${file.name.replace(/[^\w.\-가-힣]/g, '_')}`);
  fs.writeFileSync(local, Buffer.from(await file.arrayBuffer()), { flag: 'wx' });
  const r = Q.enqueue({ file: local, name: file.name, memo: String(f.memo || '') || undefined, forceDeep: !!f.deep, origin: 'web' });
  if (r.duplicate) fs.rmSync(local, { force: true }); // 같은 내용이 이미 있으면 새로 받은 파일은 남기지 않는다
  return done(c, resultMessage(r), file.name);
});

app.post('/promote/:id', (c) => {
  Q.promote(c.req.param('id'));
  return c.redirect(`/n/${enc(c.req.param('id'))}`);
});

app.get('/search', async (c) => {
  const tag = (c.req.query('tag') || '').trim();
  if (tag) return tagPage(c, tag);
  const q = (c.req.query('q') || '').trim();
  const type = c.req.query('type') || '';
  if (!q) return c.redirect('/');
  const { hits, notice } = await S.searchWithNotice(q, { types: type ? [type] : undefined, limit: 40 });
  const weak = hits.length > 0 && hits.every((h) => h.relevance === '낮음');
  const tabs = ['', 'topic', 'claim', 'explainer', 'source', 'conversation', 'raw'].map((t) => `<a class="${t === type ? 'on' : ''}" href="/search?q=${enc(q)}&type=${t}">${t ? TYPE_LABEL[t] : '전체'}</a>`).join('');
  const body = `<h1 class="h">"${esc(q)}" 검색 결과 <small>${hits.length}건</small></h1><div class="tabs">${tabs}</div>
${notice ? `<p class="warn">${esc(notice)}</p>` : ''}${weak ? '<p class="warn">물어보신 내용과 맞는 글이 저장소에 없는 것 같습니다. 아래는 그나마 가까운 글입니다.</p>' : ''}
<ul class="list">${hits.map((h) => itemRow(h, `관련도 ${h.relevance}`)).join('') || '<p class="muted">결과가 없습니다. 낱말을 줄이거나 다른 말로 바꿔 찾아보세요.</p>'}</ul>`;
  return c.html(layout(`검색: ${q}`, body, { q }));
});

function tagPage(c: any, tag: string) {
  const page = parsePage(c.req.query('p'));
  const { total, rows } = S.tagged(tag, 50, page * 50);
  const link = (p: number, label: string) => `<a href="?tag=${enc(tag)}&p=${p}">${label}</a>`;
  const body = `<h1 class="h">#${esc(tag)} <small>이 태그가 붙은 글 ${total}건</small></h1><ul class="list">${rows.map((r: any) => itemRow(r)).join('') || '<p class="muted">이 태그가 붙은 글이 없습니다.</p>'}</ul>
<div class="pager">${page ? link(page - 1, '← 이전') : ''}${(page + 1) * 50 < total ? link(page + 1, '다음 →') : ''}</div>`;
  return c.html(layout(`#${tag}`, body));
}

function listPage(c: any, title: string, active: string, types: string[], intro = '') {
  const page = parsePage(c.req.query('p'));
  const rows = S.recent(types, 50, page * 50);
  const body = `<h1 class="h">${esc(title)}</h1>${intro}<ul class="list">${rows.map((r: any) => itemRow(r)).join('') || '<p class="muted">없습니다.</p>'}</ul>
<div class="pager">${page ? `<a href="?p=${page - 1}">← 이전</a>` : ''}${rows.length === 50 ? `<a href="?p=${page + 1}">다음 →</a>` : ''}</div>`;
  return c.html(layout(title, body, { active }));
}

app.get('/sources', (c) => {
  const page = parsePage(c.req.query('p'));
  const rows = S.recentCaptures(50, page * 50);
  const body = `<h1 class="h">출처</h1><p class="muted">깊게·가볍게 등급은 출처 노트로, 보관만 등급과 처리 전 항목은 원문으로 보입니다.</p><ul class="list">${rows.map((r: any) => itemRow(r)).join('') || '<p class="muted">없습니다.</p>'}</ul>
<div class="pager">${page ? `<a href="?p=${page - 1}">← 이전</a>` : ''}${rows.length === 50 ? `<a href="?p=${page + 1}">다음 →</a>` : ''}</div>`;
  return c.html(layout('출처', body, { active: '/sources' }));
});
app.get('/notes', (c) => listPage(c, '원자 노트', '/notes', ['claim']));
app.get('/explainers', (c) => listPage(c, '해설 노트', '/explainers', ['explainer'], '<p class="muted">글 하나를 원문을 읽기 전에 파악하도록 풀어 쓴 노트입니다. 각 해설에서 출처·원자 노트·주제·원문으로 이어집니다.</p>'));
app.get('/raw', (c) => listPage(c, '원문', '/sources', ['raw']));

app.get('/topics', (c) => {
  const ts = S.topics();
  const body = `<h1 class="h">주제 지도 <small>${ts.length}개</small></h1><div class="grid">${ts
    .map((t: any) => `<a class="card" href="/n/${enc(t.name)}"><h3>${esc(t.title)}</h3><p>${esc(t.summary)}</p><span class="muted">링크 ${t.n} · ${date(t.updated)}</span></a>`)
    .join('') || '<p class="muted">아직 없습니다.</p>'}</div>`;
  return c.html(layout('주제', body, { active: '/topics' }));
});

const loopLine = (r: Extract<EffortReport, { on: true }>) =>
  `최근 7일 원자 노트 중 활성 에포트와 이어진 비율 <b>${r.recent.rate}%</b> (${r.recent.linked}/${r.recent.recent}) · 전체 ${r.all.rate}%`;

/** vault 다리(D27). vault 글은 신뢰할 수 없는 글로 보고 모두 이스케이프한다 */
app.get('/efforts', async (c) => {
  const r = await effortReport();
  if (!r.on) {
    const body = `<h1 class="h">에포트</h1><div class="empty"><h2>꺼져 있음: ${esc(r.reason)}</h2><p class="muted">.env의 VAULT_DIR에 vault 사본 경로(예: data/vault), VAULT_REMOTE에 그 git 주소를 넣고 재시작합니다. 에포트 글은 이 기기의 Ollama(OLLAMA_URL이 127.0.0.1·localhost·::1)에만 보내고, 아니면 이 화면을 끕니다.</p></div>`;
    return c.html(layout('에포트', body, { active: '/efforts' }));
  }
  const sync = lastVaultSync?.status.startsWith('실패') ? `<span class="warn">동기화 ${esc(lastVaultSync.status)}</span>` : esc(vaultSyncAge(config.vault.dir).detail);
  const sections = r.efforts
    .map((e) => {
      const thin = e.thin ? '<p class="warn">내용 부족: 왜 중요한가·열린 질문을 채우면 노트와 이어집니다.</p>' : '';
      const rows = e.links
        .map((l) => `<li class="row"><a href="/n/${enc(l.name)}"><div class="rt">${badge('claim')} <span class="ttl">${esc(l.title)}</span></div><div class="rm">유사도 ${l.sim.toFixed(2)} · z ${l.z.toFixed(1)}</div></a></li>`)
        .join('');
      return `<section><h2>${esc(e.title)} <small>${e.links.length}개 · ${esc(e.file)}</small></h2>${thin}${rows ? `<ul class="list">${rows}</ul>` : e.thin ? '' : '<p class="muted">이어진 노트가 없습니다.</p>'}</section>`;
    })
    .join('');
  const body = `<h1 class="h">에포트 <small>활성 ${r.efforts.length}개</small></h1>
<p>${loopLine(r)}</p>
<p class="muted">vault의 활성 에포트(읽기만 함)와 의미가 가까운 원자 노트입니다. 에포트마다 모든 노트와의 유사도 분포에서 z ≥ ${config.limits.effortLinkZ}인 노트만 잇고, 가까운 순으로 ${EFFORT_TOP}개까지 보입니다. 에포트 글은 이 기기의 Ollama에만 보내고 어디에도 저장하지 않습니다. ${sync}</p>
${sections || '<p class="muted">활성 에포트(type: effort, status: active)가 없습니다.</p>'}`;
  return c.html(layout('에포트', body, { active: '/efforts' }));
});

app.get('/n/:name', (c) => {
  // Hono가 이미 한 번 디코딩한다. 다시 풀면 이름에 든 %(예: "-46%")에서 URIError가 난다
  const d = S.getDoc(c.req.param('name'));
  if (!d) return c.html(layout('없음', '<div class="empty"><h2>노트를 찾을 수 없습니다</h2></div>'), 404);
  const fm = d.data || {};
  const back = S.backlinks(d.path);
  const out = S.outlinks(d.path);
  const qItem = d.type === 'source' || d.type === 'raw' ? Q.get(String(fm.id || '')) : null;
  const meta = [
    isHttpHref(fm.source) && `<a href="${esc(String(fm.source).trim())}" target="_blank" rel="noopener noreferrer">원문 링크 ↗</a>`,
    fm.author && `작성자 ${esc(fm.author)}`,
    fm.platform && esc(fm.platform),
    fm.published && `게시 ${day(fm.published)}`,
    (fm.captured || fm.created) && `수집 ${date(fm.captured || fm.created)}`,
    fm.processed_by && `증류 ${esc(fm.processed_by)}`,
    fm.extractor && esc(fm.extractor),
    fm.quality === 'partial' && '<b class="warn">부분 저장</b>',
  ]
    .filter(Boolean)
    .join(' · ');
  const tags = (Array.isArray(d.tags) ? d.tags : []).map((t: string) => `<a class="tag" href="/search?tag=${enc(t)}">#${esc(t)}</a>`).join('');
  const promote = qItem && qItem.tier !== 'deep' ? `<form method="post" action="/promote/${enc(qItem.id)}" class="inline"><button class="ghost">깊게로 올리기</button></form>` : '';
  const pdfHref = safeAssetHref(fm.pdf);
  const pdf = pdfHref ? `<p><a href="${pdfHref}" target="_blank" rel="noopener noreferrer">PDF 원본 열기</a></p>` : '';
  const body = `<div class="doc">
<article>
  <div class="dm">${badge(d.type)}${tierBadge(fm.tier)} ${meta}</div>
  ${tags ? `<div class="tags">${tags}</div>` : ''}
  <div class="md">${renderMarkdown(d.body)}</div>${pdf}
  ${promote}
</article>
<aside>
  <section><h4>로컬 그래프</h4><div id="graph" data-src="/api/graph/${enc(d.path)}"></div></section>
  <section><h4>역링크 <small>${back.length}</small></h4>${back.length ? `<ul class="mini">${back.map((b: any) => `<li><a href="/n/${enc(b.name)}">${badge(b.type)} ${esc(b.title)}</a></li>`).join('')}</ul>` : '<p class="muted">없음</p>'}</section>
  <section><h4>나가는 링크 <small>${out.length}</small></h4>${out.length ? `<ul class="mini">${out.map((b: any) => `<li><a href="/n/${enc(b.name)}">${badge(b.type)} ${esc(b.title)}</a></li>`).join('')}</ul>` : '<p class="muted">없음</p>'}</section>
</aside></div><script>${GRAPH_JS}</script>`;
  return c.html(layout(d.title, body));
});

app.get('/api/graph/*', (c) => {
  let p: string;
  try {
    p = decodeURIComponent(c.req.path.slice('/api/graph/'.length));
  } catch {
    return c.json({ ok: false, error: '잘못된 경로 인코딩' }, 400, { 'cache-control': 'no-store' });
  }
  const g = S.neighborhood(p, 2, 50);
  return c.json({ center: p, nodes: g.nodes.map((n: any) => ({ id: n.path, name: n.name, type: n.type, title: n.title })), edges: g.edges });
});


app.post('/ops/mcp-token/set', captureApiLimit, async (c) => {
  // JSON 요청만 받는다: 다른 사이트는 사전 확인(CORS) 없이 application/json을 보낼 수 없다(이중 방어)
  if (!/^application\/json\b/i.test(c.req.header('content-type') || '')) return c.json({ ok: false, error: 'json only' }, 415);
  const body = await c.req.json().catch(() => ({}));
  const token = String(body.token || '');
  if (!/^[a-f0-9]{48}$/.test(token)) return c.json({ ok: false, error: 'invalid token' }, 400);
  const envPath = path.join(config.root, '.env');
  const current = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const setAt = new Date().toISOString();
  const put = (text: string, key: string, value: string) =>
    new RegExp(`^${key}=.*$`, 'm').test(text) ? text.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}=${value}`) : `${text.replace(/\s*$/, '')}\n${key}=${value}\n`;
  ensureDir(path.dirname(envPath));
  const tmp = `${envPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmp, put(put(current, 'MCP_TOKEN', token), 'MCP_TOKEN_SET_AT', setAt), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, envPath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  config.mcpToken = token;
  config.mcpTokenSetAt = setAt;
  return c.json({ ok: true }, 200, { 'cache-control': 'no-store' });
});

/**
 * 대화 지식 후보 승인(사람 전용). MCP에는 승인 도구가 없다: 부르는 쪽이 AI라 스스로 제안하고 스스로 승인할 수 있어서다.
 * 이 화면은 tailnet 전용이고, 다른 사이트에서 보낸 요청은 위의 같은 출처 검사가 막는다.
 * 후보 내용은 AI가 쓴 것이라 마크다운으로 렌더링하지 않고 글자 그대로 보여 준다.
 */
const CAND_STATUS: Record<string, string> = { pending: '검토 대기', approved: '승인됨', rejected: '거절됨' };
const KIND_LABEL: Record<string, string> = { insight: '통찰', decision: '결정', playbook: '노하우', experiment: '실험', outcome: '결과', open_issue: '열린 문제' };
app.get('/ops/candidates', (c) => {
  const status = ['pending', 'approved', 'rejected'].includes(c.req.query('status') || '') ? c.req.query('status')! : 'pending';
  const all = C.listCandidates();
  const tabs = Object.entries(CAND_STATUS)
    .map(([k, l]) => `<a href="/ops/candidates?status=${k}" class="${k === status ? 'on' : ''}">${l} ${all.filter((x) => x.status === k).length}</a>`)
    .join(' · ');
  const rows = all
    .filter((x) => x.status === status)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 100)
    .map((x) => C.getCandidate(x.id) || x)
    .map((x) => {
      const evidence = x.evidence.map((e) => {
        const link = /^https?:\/\//i.test(e) && safeHref(e);
        return `<li>${link ? `<a href="${esc(e)}" target="_blank" rel="noopener noreferrer">${esc(e)}</a>` : esc(e)}</li>`;
      });
      const actions = x.status === 'pending'
        ? `<div class="cand-actions"><form method="post" action="/ops/candidates/${enc(x.id)}" onsubmit="return confirm('승인하면 knowledge의 notes/conversations/에 노트로 저장됩니다. 승인할까요?')"><input type="hidden" name="decision" value="approve"><button>승인</button></form><form method="post" action="/ops/candidates/${enc(x.id)}"><input type="hidden" name="decision" value="reject"><button class="ghost">거절</button></form></div>`
        : `<div class="rm">${esc(CAND_STATUS[x.status])} ${date(x.reviewed_at)}${x.note_path ? ` · ${esc(x.note_path)}` : ''}</div>`;
      return `<li class="row cand"><div class="rt"><span class="badge">${esc(KIND_LABEL[x.kind] || x.kind)}</span> <span class="ttl">${esc(x.title)}</span></div>
<div class="rm">프로젝트 ${esc(x.project)} · 제안 ${date(x.created_at)} ${time(x.created_at)}${x.conversation_ref ? ` · 대화 ${esc(x.conversation_ref.slice(0, 120))}` : ''}</div>
<div class="cand-body">${esc(x.content)}</div>
${evidence.length ? `<ul class="cand-evidence">${evidence.join('')}</ul>` : '<p class="muted">근거 없음(대화 중 판단·경험)</p>'}
${actions}</li>`;
    })
    .join('');
  const body = `<h1 class="h">대화 지식 후보</h1>
<p class="muted">AI가 대화에서 제안한 후보입니다. 승인은 이 화면에서만 합니다. 내용과 근거를 읽고, 내 판단과 맞는 것만 승인하세요.</p>
<p class="cand-tabs">${tabs}</p>
${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted">${esc(CAND_STATUS[status])} 후보가 없습니다.</p>`}
<p class="foot"><a href="/ops">← 운영</a></p>`;
  return c.html(layout('대화 지식 후보', body, { active: '/ops' }));
});

app.post('/ops/candidates/:id', async (c) => {
  const f = await c.req.parseBody();
  const decision = String(f.decision || '');
  if (decision !== 'approve' && decision !== 'reject') return c.text('bad decision', 400);
  let r: { status: string; note_path?: string };
  try {
    r = C.review(c.req.param('id'), decision);
  } catch (e: any) {
    return c.html(layout('대화 지식 후보', `<div class="empty"><h2>처리하지 못했습니다</h2><p class="muted">${esc(e.message)}</p><p><a href="/ops/candidates">← 후보 목록</a></p></div>`), 400);
  }
  log(`대화 지식 후보 ${r.status === 'approved' ? '승인' : r.status === 'rejected' ? '거절' : r.status}: ${c.req.param('id')} (웹 UI)`);
  const msg = r.status === 'approved' ? '승인했습니다' : r.status === 'rejected' ? '거절했습니다' : `이미 처리된 후보입니다(${CAND_STATUS[r.status] || r.status})`;
  const sub = r.note_path ? `${r.note_path} · 다음 파이프라인 단계가 커밋합니다. 검색에는 색인을 다시 만든 뒤 나옵니다(npm run cli -- index).` : '';
  return c.html(layout('대화 지식 후보', `<div class="empty"><h2>${esc(msg)}</h2><p class="muted">${esc(sub)}</p><p><a href="/ops/candidates">← 후보 목록</a></p></div>`));
});

/**
 * 관계 후보 승인(사람 전용, D23). 증류가 제안한 claim 사이의 관계(upstream·symmetry_pair·contradicts)를 검토한다.
 * 승인하면 출발 claim에만 쓴다(리스트 속성 + 본문 `## 관계` 한 줄). 쓰는 것은 파이프라인 잠금 안에서 한다.
 * 라벨·구절은 AI·웹 글에서 온 것이라 글자 그대로 보여 준다.
 */
const REL_STATUS: Record<string, string> = { pending: '검토 대기', approved: '승인됨', rejected: '거절됨' };
const relPage = (inner: string, status: 200 | 400 = 200) => [layout('관계 후보', inner, { active: '/ops' }), status] as const;
app.get('/ops/relations', (c) => {
  const status = ['pending', 'approved', 'rejected'].includes(c.req.query('status') || '') ? c.req.query('status')! : 'pending';
  const all = R.listRelationCandidates();
  const tabs = Object.entries(REL_STATUS)
    .map(([k, l]) => `<a href="/ops/relations?status=${k}" class="${k === status ? 'on' : ''}">${l} ${all.filter((x) => x.status === k).length}</a>`)
    .join(' · ');
  const note = (name: string) => `<a href="/n/${enc(name)}">${esc(name)}</a>`;
  const rows = all
    .filter((x) => x.status === status)
    .slice(0, 100)
    .map((x) => {
      const found = x.quote_check === 'found';
      const action = `/ops/relations/${enc(x.id)}`;
      const approve = found
        ? `<form method="post" action="${action}" onsubmit="return confirm('승인하면 출발 노트에 관계를 씁니다. 승인할까요?')"><input type="hidden" name="decision" value="approve"><button>승인</button></form>`
        : `<form method="post" action="${action}" class="rel-fix"><input type="hidden" name="decision" value="approve"><input type="text" name="quote" required minlength="8" maxlength="400" placeholder="원문에서 근거 구절을 그대로 복사해 넣으면 대조 후 승인됩니다"><button>구절 넣고 승인</button></form>`;
      const actions = x.status === 'pending'
        ? `<div class="cand-actions">${approve}<form method="post" action="${action}"><input type="hidden" name="decision" value="reject"><button class="ghost">거절</button></form></div>`
        : `<div class="rm">${esc(REL_STATUS[x.status])} ${date(x.reviewed_at)}${x.status === 'approved' ? (x.applied_at ? ` · 노트에 반영 ${date(x.applied_at)}` : x.apply_error ? ` · <span class="warn">반영 실패: ${esc(x.apply_error)}</span>` : ' · 반영 대기(다음 파이프라인 단계)') : ''}</div>`;
      return `<li class="row cand"><div class="rt"><span class="badge">${esc(R.RELATION_LABEL[x.type] || x.type)}</span> <code>${esc(x.type)}</code> <span class="ttl">${esc(x.label || '(라벨 없음)')}</span></div>
<div class="rm">출발 ${note(x.from)}</div>
<div class="rm">도착 ${note(x.to)}</div>
<div class="cand-body">“${esc(x.quote)}”</div>
<div class="rm">출처 ${note(x.source_id)} · <a href="/n/${enc(`${x.source_id}.raw`)}">원문</a> · ${found ? '원문 대조 일치' : '<b class="warn">확인 필요: 구절이 원문에 없음</b>'} · 제안 ${esc(x.proposed_by)} ${date(x.created_at)}</div>
${actions}</li>`;
    })
    .join('');
  const body = `<h1 class="h">관계 후보</h1>
<p class="muted">증류가 제안한 주장 사이의 관계입니다. 승인하면 <b>출발 노트에만</b> 씁니다(속성 리스트와 본문 "관계" 한 줄). 반대 방향은 쓰지 않습니다. 근거 구절이 원문에 없는 후보는 구절을 직접 넣어야 승인됩니다.</p>
<p class="cand-tabs">${tabs}</p>
${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted">${esc(REL_STATUS[status])} 후보가 없습니다.</p>`}
<p class="foot"><a href="/ops">← 운영</a></p>`;
  return c.html(layout('관계 후보', body, { active: '/ops' }));
});

app.post('/ops/relations/:id', async (c) => {
  const f = await c.req.parseBody();
  const decision = String(f.decision || '');
  const back = '<p><a href="/ops/relations">← 후보 목록</a></p>';
  if (decision !== 'approve' && decision !== 'reject') return c.text('bad decision', 400);
  let r: { status: string };
  try {
    r = R.reviewRelation(c.req.param('id'), decision, { quote: typeof f.quote === 'string' ? f.quote : undefined });
  } catch (e: any) {
    return c.html(...relPage(`<div class="empty"><h2>처리하지 못했습니다</h2><p class="muted">${esc(e.message)}</p>${back}</div>`, 400));
  }
  log(`관계 후보 ${r.status === 'approved' ? '승인' : r.status === 'rejected' ? '거절' : r.status}: ${c.req.param('id')} (웹 UI)`);
  let sub = '';
  if (decision === 'approve' && r.status === 'approved') {
    // 지금 다른 단계가 돌고 있으면 건너뛴다. 그 경우 다음 단계가 시작할 때 반영된다
    const applied = await R.applyApprovedNow(() => makeIndex().catch((e) => log('색인 실패', e.message)));
    const after = R.getRelationCandidate(c.req.param('id'));
    sub = after?.applied_at ? '출발 노트에 반영하고 커밋했습니다.' : after?.apply_error ? `반영하지 못했습니다: ${after.apply_error}` : applied === undefined ? '지금 파이프라인이 다른 단계를 돌리는 중이라, 다음 단계가 시작할 때 노트에 반영됩니다.' : '다음 파이프라인 단계에서 노트에 반영됩니다.';
  }
  const msg = r.status === 'approved' ? '승인했습니다' : r.status === 'rejected' ? '거절했습니다' : `이미 처리된 후보입니다(${REL_STATUS[r.status] || r.status})`;
  return c.html(...relPage(`<div class="empty"><h2>${esc(msg)}</h2><p class="muted">${esc(sub)}</p>${back}</div>`));
});

app.get('/ops', async (c) => {
  const er = await effortReport();
  const items = Q.all().reverse();
  const groups = ['failed', 'waiting', 'queued', 'captured', 'triaged', 'reduced'];
  const counts = Q.counts();
  const m = opsMetrics(3);
  const sec = groups
    .map((g) => {
      const rows = items.filter((i) => i.status === g).slice(0, 50);
      if (!rows.length) return '';
      return `<section><h2>${Q.statusLabel(g)} <small>${counts[g]}</small></h2><ul class="list">${rows
        .map((i) => `<li class="row"><div class="rt"><span class="badge st-${g}">${Q.statusLabel(g)}</span>${tierBadge(i.tier)} <span class="ttl">${esc(i.title || i.url)}</span></div>
<div class="rm">${esc(i.platform)} · ${esc(i.origin)} · ${date(i.created_at)} ${time(i.created_at)}${i.error ? ` · <span class="warn">${esc(i.error.slice(0, 160))}</span>` : ''}</div>
<div class="rm">${isHttpHref(i.url) ? `<a href="${esc(i.url.trim())}" target="_blank" rel="noopener noreferrer">${esc(i.url.slice(0, 80))}</a>` : esc(i.url.slice(0, 80))}</div></li>`)
        .join('')}</ul></section>`;
    })
    .join('');
  const st = S.stats();
  const platformRows = Object.entries(m.platform).map(([p,v]) => `<tr><td>${esc(p)}</td><td>${v.total}</td><td>${v.captured}</td><td>${v.failed}</td><td>${v.waiting}</td></tr>`).join('');
  const providerRows = Object.entries(m.providers).sort((a,b)=>b[1]-a[1]).map(([p,n]) => `${esc(p)} ${n}`).join(' · ') || '-';
  const mcpPublic = config.mcpPublicUrl || `http://${config.host}:${config.mcpPort}/mcp`;
  const mcpAuth = config.mcpToken ? 'Bearer 토큰 설정됨' : '토큰 없음';
  const mcpTools = TOOL_NAMES;
  const pendingCandidates = C.listCandidates('pending').length;
  const pendingRelations = R.listRelationCandidates('pending').length;
  const exposure = lastExposure
    ? lastExposure.checks.map((x) => `<span class="${x.level === 'ok' ? '' : 'warn'}">${esc(x.detail)}</span>`).join('<br>') + ` <small class="muted">(${time(lastExposure.at)} 확인)</small>`
    : '<span class="muted">서비스 시작 1분 뒤부터 30분마다 확인</span>';
  const tokenDays = Math.floor((Date.now() - Date.parse(config.mcpTokenSetAt)) / 86400000);
  const tokenAge = Number.isNaN(tokenDays) ? '생성일 기록 없음' : `${tokenDays}일 전 생성`;
  const claudeCmd = `claude mcp add --transport http knowledge ${mcpPublic} --header "Authorization: Bearer <MCP_TOKEN>"`;
  const webBase = config.webUrl || `http://${config.host}:${config.webPort}`;
  const tgConfigured = !!(config.telegram.botToken && config.telegram.chatId);
  const tgInboundHtml = !tgConfigured
    ? esc('미설정 (토큰·채팅 ID 비어 있음)')
    : !config.telegram.inbound
      ? esc('꺼짐 (TELEGRAM_INBOUND=0, 알림 전용)')
      : lastInbound
        ? `${esc('활성')} · ${lastInbound.ok ? esc(lastInbound.detail) : `<span class="warn">${esc(lastInbound.detail)}</span>`} <small class="muted">(${time(lastInbound.at)})</small>`
        : esc('활성 (허용 채팅 1개, getUpdates 롱폴링)');
  const shortcutCurl = `curl -X POST ${webBase}/api/capture -H "Content-Type: application/json" -d '{"url":"https://example.com","memo":"","deep":false}'`;
  const bookmarklet = `javascript:(()=>{const u=location.href;window.open(${JSON.stringify(`${webBase}/quick?url=`)}+encodeURIComponent(u),'_blank','noopener');})();`;
  const quickCapturePanel = `<section class="mcp-panel"><h2>빠른 수집 (텔레그램 · 단축어 · 북마클릿)</h2><div class="mcp-grid"><div><b>텔레그램 수신</b><span>${tgInboundHtml}</span></div><div><b>텔레그램 사용법</b><span>URL · <code>!</code>(깊게) · 메모 · PDF/<code>.md</code>/<code>.html</code>(20MB 이하) · <code>/status</code></span></div><div><b>단축어 API</b><code>POST ${esc(webBase)}/api/capture</code></div></div><h3>iOS 단축어 / Raycast (tailnet 전용)</h3><p class="muted">공유 시트 URL(또는 <code>text</code>)을 JSON으로 보냅니다. AI를 거치지 않고 바로 대기열에 넣습니다.</p><pre class="cmd"><code>${esc(shortcutCurl)}</code></pre><h3>브라우저 북마클릿 (<code>/quick</code>)</h3><p class="muted">아래 코드를 복사해 브라우저 북마크 주소로 저장하면, 어느 페이지에서든 <code>/quick</code> 확인 폼이 열립니다.</p><pre class="cmd"><code>${esc(bookmarklet)}</code></pre></section>`;
  const suggestions = m.suggestions.map((x) => `<li>${esc(x)}</li>`).join('');
  // 재증류(D24·D25): 알림이 가지 않아도 진행·증거·멈춤을 여기서 볼 수 있어야 한다
  const left = redistillTargets();
  const rd = redistillStatus();
  const pct = (a: number, b: number) => (b ? `${a}/${b}` : '-');
  const runRows = [...rd.runs]
    .reverse()
    .map((r) => {
      const a = r.audit;
      const audit = !a ? '-' : 'skipped' in a ? `못 함(${esc(a.skipped)})` : `${pct(a.unsupported, a.sentences)}${a.sources < a.selected ? ' · 일부만' : ''}`;
      return `<tr><td>${date(r.at)} ${time(r.at)}</td><td>${r.done}${r.failed ? ` <span class="warn">(실패 ${r.failed})</span>` : ''}</td><td>${r.removed} → ${r.added}</td><td>${r.review ? pct(r.review.flagged, r.review.sentences) : '-'}</td><td>${audit}</td><td>${r.verify ? r.verify[1] : '-'}</td><td>${r.halted ? `<span class="warn">${esc(r.halted)}</span>` : '계속'}</td></tr>`;
    })
    .join('');
  const redistill =
    left.pending.length || left.failed.length || rd.runs.length || rd.halted
      ? `<section class="mcp-panel"><h2>원자 노트 재증류</h2><div class="mcp-grid"><div><b>상태</b><span>${rd.halted ? `<span class="warn">⛔ 스스로 멈춤: ${esc(rd.halted.reason)}</span><br><small class="muted">확인한 뒤 npm run cli -- retry</small>` : rd.finished ? '완료' : config.limits.redistillPerRun ? `진행 중 · 매일 05:20에 ${config.limits.redistillPerRun}건` : '일정 꺼짐(명령으로만)'}</span></div><div><b>남은 출처</b><span>${left.pending.length}건${left.failed.length ? ` · <span class="warn">실패 ${left.failed.length}건</span>` : ''}</span></div><div><b>알림(텔레그램)</b><span>${lastNotify ? `${lastNotify.ok ? '' : '<span class="warn">'}${esc(lastNotify.detail)}${lastNotify.ok ? '' : '</span>'} <small class="muted">(${time(lastNotify.at)})</small>` : '<span class="muted">재시작 뒤 보낸 알림 없음</span>'}</span></div></div>
${runRows ? `<h3>최근 실행의 증거</h3><div class="tablewrap"><table class="ops-table"><thead><tr><th>실행 시각</th><th>출처</th><th>노트</th><th>전수 검수 지적/문장</th><th>표본 재검수 원문 밖/문장</th><th>검증 문제</th><th>결과</th></tr></thead><tbody>${runRows}</tbody></table></div><p class="muted">멈춤 기준: 표본 재검수의 원문 밖 문장 ${Math.round(config.limits.auditHaltRate * 100)}% 초과 · 3건 연속 실패 · 검증 문제 증가 · 재검수 3회 연속 불가</p>` : ''}</section>`
      : '';
  // 해설 노트(D26): 남은 출처·멈춤·최근 실행의 증거
  const exLeft = explainTargets();
  const ex = explainStatus();
  const exRows = [...ex.runs]
    .reverse()
    .map((r) => `<tr><td>${date(r.at)} ${time(r.at)}</td><td>${r.done}${r.failed ? ` <span class="warn">(실패 ${r.failed})</span>` : ''}</td><td>${r.review ? pct(r.review.cut, r.review.sentences) : '-'}</td><td>${r.dropped}</td><td>${r.verify[1]}</td><td>${r.halted ? `<span class="warn">${esc(r.halted)}</span>` : '계속'}</td></tr>`)
    .join('');
  const explainPanel =
    exLeft.pending.length || exLeft.failed.length || ex.runs.length || ex.halted
      ? `<section class="mcp-panel"><h2>해설 노트</h2><div class="mcp-grid"><div><b>상태</b><span>${ex.halted ? `<span class="warn">⛔ 스스로 멈춤: ${esc(ex.halted.reason)}</span><br><small class="muted">확인한 뒤 npm run cli -- retry</small>` : config.limits.explainPerRun ? `기존 출처 채우는 중 · 매일 09:00에 ${config.limits.explainPerRun}건` : '새 글만 자동(기존 출처는 명령으로: npm run cli -- explain)'}</span></div><div><b>해설 없는 출처</b><span>${exLeft.pending.length}건${exLeft.failed.length ? ` · <span class="warn">실패 ${exLeft.failed.length}건</span>` : ''}</span></div><div><b>해설 노트</b><span><a href="/explainers">${st.byType.explainer || 0}개 →</a></span></div></div>
${exRows ? `<h3>최근 실행의 증거</h3><div class="tablewrap"><table class="ops-table"><thead><tr><th>실행 시각</th><th>출처</th><th>검수에서 지운 문장/문장</th><th>버린 인용</th><th>검증 문제</th><th>결과</th></tr></thead><tbody>${exRows}</tbody></table></div><p class="muted">멈춤 기준: 3건 연속 실패 · 한 실행의 실패 30% 초과(5건 이상) · 검증 문제 증가. 검수에서 지울 문장이 ${Math.round(config.limits.explainMaxCutRate * 100)}%를 넘는 해설은 쓰지 않고 실패로 셉니다.</p>` : ''}</section>`
      : '';
  const body = `<h1 class="h">운영</h1>
<h2>최근 3일 운영 품질</h2>
<section class="stats">
  <div><b>${m.capture_rate}%</b><span>수집 성공률</span></div>
  <div><b>${m.partial_rate}%</b><span>부분 저장률</span></div>
  <div><b>${m.claims}</b><span>생성 원자 노트</span></div>
  <div><b>${m.failed + m.waiting}</b><span>실패·보류</span></div>
  <div><b>${m.verify_problems.length}</b><span>검증 문제</span></div>
</section>
<p class="muted"><a href="/efforts">에포트 연결 →</a> ${er.on ? loopLine(er) : `꺼짐(${esc(er.reason)})`}</p>
<div class="cols"><section><h2>플랫폼별</h2><div class="tablewrap"><table class="ops-table"><thead><tr><th>플랫폼</th><th>입력</th><th>수집</th><th>실패</th><th>보류</th></tr></thead><tbody>${platformRows || '<tr><td colspan="5">데이터 없음</td></tr>'}</tbody></table></div></section>
<section><h2>자동 진단</h2><ul class="diagnosis">${suggestions}</ul><p class="muted">증류 provider · ${providerRows}</p></section></div>
${redistill}
${explainPanel}
${quickCapturePanel}
<section class="mcp-panel"><h2>MCP 연결</h2><div class="mcp-grid"><div><b>상태</b><span>서비스 실행 중 · ${esc(mcpAuth)}</span></div><div><b>Tailnet 주소</b><code>${esc(mcpPublic)}</code></div><div><b>로컬 주소</b><code>http://127.0.0.1:${config.mcpPort}/mcp</code></div><div><b>도구</b><span>${mcpTools.map(esc).join(' · ')}</span></div><div><b>인터넷 공개</b><span>${exposure}</span></div><div><b>대화 지식 후보</b><span><a href="/ops/candidates">검토 대기 ${pendingCandidates}건 →</a> (승인은 여기서만)</span></div><div><b>관계 후보</b><span><a href="/ops/relations">검토 대기 ${pendingRelations}건 →</a> (MCP에는 없음)</span></div></div><div class="tokenbox"><div><b>MCP_TOKEN</b><span>${config.mcpToken ? `설정됨 · ${esc(tokenAge)}` : '설정 안 됨'}</span></div><button type="button" class="ghost" id="rotate-mcp-token">새 토큰 생성·복사</button></div><div id="new-token-box" class="new-token" hidden><b>새 토큰</b><code id="new-token-value" style="user-select:all;cursor:pointer" title="눌러서 복사"></code><span id="new-token-note"></span></div><h3>Claude Code 등록</h3><pre class="cmd"><code>${esc(claudeCmd)}</code></pre><h3>뮤즈 봇 등록</h3><p class="muted">뮤즈 봇(tailnet 안의 MCP 클라이언트)에 아래 <code>tailscale serve</code> 주소와 헤더 키 <code>Authorization</code>, 값 <code>Bearer &lt;MCP_TOKEN&gt;</code>을 넣습니다(tailnet 전용, Tailscale Funnel은 쓰지 않습니다). 주소 끝에 토큰을 붙이는 방식은 ${config.mcpPathToken ? '<b>켜져 있습니다</b>(MCP_PATH_TOKEN=1). 쓰지 않으면 끄세요' : '꺼져 있습니다(헤더를 못 보내는 클라이언트만 .env에 MCP_PATH_TOKEN=1)'}.</p><pre class="cmd"><code>${esc(mcpPublic)}</code></pre><p class="muted">토큰은 3~6개월마다, 또는 유출이 의심되면 바로 새로 만드세요. 새로 만들면 기존 연결은 즉시 끊기므로 뮤즈 봇·Claude Code에 새 값을 넣습니다.</p><p class="muted">저장된 기존 토큰은 다시 표시하지 않습니다. 새 토큰은 이 브라우저에서 직접 생성한 뒤 서버에 저장하며, 생성 순간 자동으로 클립보드에 복사됩니다.</p></section><script>
(()=>{const btn=document.getElementById('rotate-mcp-token'),box=document.getElementById('new-token-box'),val=document.getElementById('new-token-value');
const make=()=>{const a=new Uint8Array(24);crypto.getRandomValues(a);return Array.from(a,b=>b.toString(16).padStart(2,'0')).join('')};
const note=document.getElementById('new-token-note');const copy=async t=>{try{await navigator.clipboard.writeText(t);return true}catch(e){return false}};if(btn)btn.onclick=async()=>{if(!confirm('새 토큰을 만들면 기존 MCP_TOKEN은 즉시 사용할 수 없게 됩니다. 계속할까요?'))return;const token=make();btn.disabled=true;btn.textContent='적용 중…';let r;try{r=await fetch('/ops/mcp-token/set',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token}),cache:'no-store'})}catch(e){btn.textContent='적용 실패(연결 오류)';btn.disabled=false;return}if(!r.ok){btn.textContent='적용 실패('+r.status+')';btn.disabled=false;return}/* 서버 저장이 끝났으면 복사 성공 여부와 무관하게 먼저 보여 준다. Safari는 await 뒤의 자동 복사를 막는다 */val.textContent=token;box.hidden=false;btn.textContent='새 토큰 다시 생성·복사';btn.disabled=false;note.textContent=(await copy(token))?'클립보드에 복사됨 · 기존 토큰은 즉시 무효화됨':'자동 복사가 막혔습니다. 토큰을 눌러 복사하세요 · 기존 토큰은 즉시 무효화됨'};if(val)val.onclick=async()=>{if(await copy(val.textContent))note.textContent='클립보드에 복사됨 · 기존 토큰은 즉시 무효화됨';else{const g=document.createRange();g.selectNodeContents(val);const sel=getSelection();sel.removeAllRanges();sel.addRange(g);note.textContent='선택됨 · ⌘C(아이폰은 길게 눌러 복사)'}};
})();</script>
<h2 style="margin-top:26px">현재 처리 상태</h2>
<section class="stats">${Object.entries(counts).map(([k, v]) => `<div><b>${v}</b><span>${Q.statusLabel(k)}</span></div>`).join('')}</section>
<p class="muted">색인 갱신 ${st.built ? `${date(st.built)} ${time(st.built)}` : '-'} · 운영 지표 ${date(m.generated_at)} ${time(m.generated_at)} · 완료 항목은 아래 목록에 나오지 않습니다.</p>${sec || '<p class="muted">처리할 항목이 없습니다.</p>'}`;
  return c.html(layout('운영', body, { active: '/ops' }));
});

/** 웹 UI를 연다. 실제로 열린 뒤에 돌아오고, 열지 못하면 이유를 담아 던진다 */
export function startWeb(): Promise<void> {
  return new Promise((resolve, reject) => {
    let open = false;
    const server = serve({ fetch: app.fetch, hostname: config.host, port: config.webPort }, () => {
      open = true;
      log(`웹 UI http://${config.host}:${config.webPort}`);
      resolve();
    });
    server.on('error', (e: NodeJS.ErrnoException) => {
      if (open) return log('웹 서버 오류:', e.message);
      reject(new Error(listenFailure('웹 UI', config.webPort, 'WEB_PORT', e)));
    });
  });
}
