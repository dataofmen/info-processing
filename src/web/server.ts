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
import { ensureDir, log } from '../util.ts';
import { BlockedUrlError } from '../url-guard.ts';
import { opsMetrics } from '../ops.ts';
import { CSS, GRAPH_JS } from './assets.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const enc = encodeURIComponent;

const TYPE_LABEL: Record<string, string> = { topic: '주제', claim: '노트', source: '출처', raw: '원문' };
const TIER_LABEL: Record<string, string> = { deep: '깊게', light: '가볍게', archive: '보관만' };
const STATUS_LABEL: Record<string, string> = { queued: '대기', captured: '수집됨', triaged: '분류됨', reduced: '증류됨', done: '완료', failed: '실패', waiting: '보류' };

const badge = (type: string) => `<span class="badge t-${esc(type)}">${esc(TYPE_LABEL[type] || type)}</span>`;
const tierBadge = (t?: string) => (t ? `<span class="badge tier-${esc(t)}">${esc(TIER_LABEL[t] || t)}</span>` : '');
const date = (s?: string) => (s ? esc(String(s).slice(0, 10)) : '');

function layout(title: string, body: string, opts: { q?: string; active?: string } = {}) {
  const nav = [
    ['/', '홈'],
    ['/topics', '주제'],
    ['/sources', '출처'],
    ['/notes', '노트'],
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
<div class="rm">${h.platform ? esc(h.platform) + ' · ' : ''}${date(h.created)}${extra}</div></a></li>`;
}

const NAMED_REF: Record<string, string> = { colon: ':', tab: '\t', newline: '\n', sol: '/', period: '.', amp: '&', lpar: '(', rpar: ')', num: '#', quest: '?' };

/**
 * 스킴이 없거나(상대 경로) http·https·mailto 인 주소만 링크로 둔다. javascript:·data: 등은 막는다.
 * 브라우저처럼 문자 참조(&#58; &colon;)를 풀고 제어 문자·공백을 지운 뒤에 본다(javascript&#58;… 우회 방지).
 */
export const safeHref = (href: unknown) => {
  const h = String(href ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, x) => String.fromCodePoint(parseInt(x, 16) || 0xfffd))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d) || 0xfffd))
    .replace(/&([a-z]+);/gi, (all, n) => NAMED_REF[n.toLowerCase()] ?? all)
    .replace(/[\u0000-\u0020\u007f]/g, '');
  const scheme = h.match(/^([^/?#]*?):/)?.[1];
  if (scheme === undefined) return !/&[a-z]+;/i.test(h.split(/[/?#]/)[0]); // 풀지 못한 참조가 스킴 자리에 있으면 막는다
  return /^(https?|mailto)$/i.test(scheme);
};

/**
 * 원문(PDF·트윗 텍스트)과 LLM 출력은 신뢰할 수 없다. 마크다운 안의 HTML은 글자 그대로 보이게 하고,
 * 위험한 스킴의 링크·이미지는 무력화한다(저장형 XSS 방지).
 */
const md = new Marked({ async: false });
md.use({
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

app.use('*', async (c, next) => {
  try {
    await next();
  } catch (e: any) {
    return c.html(layout('오류', `<div class="empty"><h2>문제가 생겼습니다</h2><p>${esc(e.message)}</p></div>`), 500);
  }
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
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
  if (!isSameOriginWrite((n) => c.req.header(n))) return c.text('forbidden: cross-site request', 403);
  return next();
});

app.get('/assets/*', (c) => {
  const rel = decodeURIComponent(c.req.path.slice('/assets/'.length));
  const p = path.resolve(config.assetsDir, rel);
  if (!p.startsWith(config.assetsDir) || !fs.existsSync(p)) return c.notFound();
  const type = p.endsWith('.webp') ? 'image/webp' : p.endsWith('.gif') ? 'image/gif' : p.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
  return c.body(fs.readFileSync(p), 200, { 'content-type': type, 'cache-control': 'public, max-age=604800' });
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
<p class="foot muted">색인 ${date(st.built)} ${esc(String(st.built || '').slice(11, 16))} · 대기열 ${Object.entries(q).map(([k, v]) => `${STATUS_LABEL[k] || k} ${v}`).join(' · ') || '비어 있음'}</p>`;
  return c.html(layout('홈', body, { active: '/' }));
});

const done = (c: any, msg: string, sub: string, status = 200) =>
  c.html(layout('수집', `<div class="empty"><h2>${esc(msg)}</h2><p class="muted">${esc(sub)}</p><p><a href="/">← 홈</a> · <a href="/ops">운영 화면</a></p></div>`), status);

const resultMessage = (r: Q.EnqueueResult) =>
  r.duplicate ? (r.promoted ? '이미 있음 → 깊게로 올렸습니다' : `이미 저장됨 (${STATUS_LABEL[r.item.status]})`) : '대기열에 넣었습니다. 파이프라인이 곧 처리합니다.';

app.post('/capture', async (c) => {
  const f = await c.req.parseBody();
  try {
    const r = Q.enqueue({ url: String(f.url), memo: String(f.memo || '') || undefined, forceDeep: !!f.deep, origin: 'web' });
    return done(c, resultMessage(r), r.item.url);
  } catch (e: any) {
    if (e instanceof BlockedUrlError) return done(c, '수집할 수 없는 주소입니다', e.message, 400);
    throw e;
  }
});

/** 파일 수집: PDF, Web Clipper로 "파일로 저장"한 .md, .html (텔레그램 봇 파일 수집을 대신한다) */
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
  const q = (c.req.query('q') || '').trim();
  const type = c.req.query('type') || '';
  if (!q) return c.redirect('/');
  const hits = await S.search(q, { types: type ? [type] : undefined, limit: 40 });
  const tabs = ['', 'topic', 'claim', 'source', 'raw'].map((t) => `<a class="${t === type ? 'on' : ''}" href="/search?q=${enc(q)}&type=${t}">${t ? TYPE_LABEL[t] : '전체'}</a>`).join('');
  const body = `<h1 class="h">"${esc(q)}" 검색 결과 <small>${hits.length}건</small></h1><div class="tabs">${tabs}</div>
<ul class="list">${hits.map((h) => itemRow(h)).join('') || '<p class="muted">결과가 없습니다. 두 글자 이하 단어는 정확히 일치하는 것만 찾습니다.</p>'}</ul>`;
  return c.html(layout(`검색: ${q}`, body, { q }));
});

function listPage(c: any, title: string, active: string, types: string[], intro = '') {
  const page = Math.max(0, Number(c.req.query('p') || 0));
  const rows = S.recent(types, 50, page * 50);
  const body = `<h1 class="h">${esc(title)}</h1>${intro}<ul class="list">${rows.map((r: any) => itemRow(r)).join('') || '<p class="muted">없습니다.</p>'}</ul>
<div class="pager">${page ? `<a href="?p=${page - 1}">← 이전</a>` : ''}${rows.length === 50 ? `<a href="?p=${page + 1}">다음 →</a>` : ''}</div>`;
  return c.html(layout(title, body, { active }));
}

app.get('/sources', (c) => {
  const page = Math.max(0, Number(c.req.query('p') || 0));
  const rows = S.recentCaptures(50, page * 50);
  const body = `<h1 class="h">출처</h1><p class="muted">깊게·가볍게 등급은 출처 노트로, 보관만 등급과 처리 전 항목은 원문으로 보입니다.</p><ul class="list">${rows.map((r: any) => itemRow(r)).join('') || '<p class="muted">없습니다.</p>'}</ul>
<div class="pager">${page ? `<a href="?p=${page - 1}">← 이전</a>` : ''}${rows.length === 50 ? `<a href="?p=${page + 1}">다음 →</a>` : ''}</div>`;
  return c.html(layout('출처', body, { active: '/sources' }));
});
app.get('/notes', (c) => listPage(c, '원자 노트', '/notes', ['claim']));
app.get('/raw', (c) => listPage(c, '원문', '/sources', ['raw']));

app.get('/topics', (c) => {
  const ts = S.topics();
  const body = `<h1 class="h">주제 지도 <small>${ts.length}개</small></h1><div class="grid">${ts
    .map((t: any) => `<a class="card" href="/n/${enc(t.name)}"><h3>${esc(t.title)}</h3><p>${esc(t.summary)}</p><span class="muted">링크 ${t.n} · ${date(t.updated)}</span></a>`)
    .join('') || '<p class="muted">아직 없습니다.</p>'}</div>`;
  return c.html(layout('주제', body, { active: '/topics' }));
});

app.get('/n/:name', (c) => {
  const d = S.getDoc(decodeURIComponent(c.req.param('name')));
  if (!d) return c.html(layout('없음', '<div class="empty"><h2>노트를 찾을 수 없습니다</h2></div>'), 404);
  const fm = d.data || {};
  const back = S.backlinks(d.path);
  const out = S.outlinks(d.path);
  const qItem = d.type === 'source' || d.type === 'raw' ? Q.get(String(fm.id || '')) : null;
  const meta = [
    fm.source && `<a href="${esc(fm.source)}" target="_blank" rel="noopener">원문 링크 ↗</a>`,
    fm.author && `작성자 ${esc(fm.author)}`,
    fm.platform && esc(fm.platform),
    fm.published && `게시 ${date(fm.published)}`,
    (fm.captured || fm.created) && `수집 ${date(fm.captured || fm.created)}`,
    fm.processed_by && `증류 ${esc(fm.processed_by)}`,
    fm.extractor && esc(fm.extractor),
    fm.quality === 'partial' && '<b class="warn">부분 저장</b>',
  ]
    .filter(Boolean)
    .join(' · ');
  const tags = (d.tags || []).map((t: string) => `<a class="tag" href="/search?q=${enc(t)}">#${esc(t)}</a>`).join('');
  const promote = qItem && qItem.tier !== 'deep' ? `<form method="post" action="/promote/${enc(qItem.id)}" class="inline"><button class="ghost">깊게로 올리기</button></form>` : '';
  const pdf = fm.pdf ? `<p><a href="/assets/${esc(fm.pdf)}" target="_blank">PDF 원본 열기</a></p>` : '';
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
  const p = decodeURIComponent(c.req.path.slice('/api/graph/'.length));
  const g = S.neighborhood(p, 2, 50);
  return c.json({ center: p, nodes: g.nodes.map((n: any) => ({ id: n.path, name: n.name, type: n.type, title: n.title })), edges: g.edges });
});


app.post('/ops/mcp-token/set', async (c) => {
  // JSON 요청만 받는다: 다른 사이트는 사전 확인(CORS) 없이 application/json을 보낼 수 없다(이중 방어)
  if (!/^application\/json\b/i.test(c.req.header('content-type') || '')) return c.json({ ok: false, error: 'json only' }, 415);
  const body = await c.req.json().catch(() => ({}));
  const token = String(body.token || '');
  if (!/^[a-f0-9]{48}$/.test(token)) return c.json({ ok: false, error: 'invalid token' }, 400);
  const envPath = path.join(config.root, '.env');
  const current = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const next = /^MCP_TOKEN=.*$/m.test(current)
    ? current.replace(/^MCP_TOKEN=.*$/m, `MCP_TOKEN=${token}`)
    : `${current.replace(/\s*$/, '')}\nMCP_TOKEN=${token}\n`;
  fs.writeFileSync(envPath, next, { mode: 0o600 });
  config.mcpToken = token;
  return c.json({ ok: true }, 200, { 'cache-control': 'no-store' });
});

app.get('/ops', (c) => {
  const items = Q.all().reverse();
  const groups = ['failed', 'waiting', 'queued', 'captured', 'triaged', 'reduced'];
  const counts = Q.counts();
  const m = opsMetrics(3);
  const sec = groups
    .map((g) => {
      const rows = items.filter((i) => i.status === g).slice(0, 50);
      if (!rows.length) return '';
      return `<section><h2>${STATUS_LABEL[g]} <small>${counts[g]}</small></h2><ul class="list">${rows
        .map((i) => `<li class="row"><div class="rt"><span class="badge st-${g}">${STATUS_LABEL[g]}</span>${tierBadge(i.tier)} <span class="ttl">${esc(i.title || i.url)}</span></div>
<div class="rm">${esc(i.platform)} · ${esc(i.origin)} · ${date(i.created_at)} ${esc(i.created_at.slice(11, 16))}${i.error ? ` · <span class="warn">${esc(i.error.slice(0, 160))}</span>` : ''}</div>
<div class="rm"><a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.url.slice(0, 80))}</a></div></li>`)
        .join('')}</ul></section>`;
    })
    .join('');
  const st = S.stats();
  const platformRows = Object.entries(m.platform).map(([p,v]) => `<tr><td>${esc(p)}</td><td>${v.total}</td><td>${v.captured}</td><td>${v.failed}</td><td>${v.waiting}</td></tr>`).join('');
  const providerRows = Object.entries(m.providers).sort((a,b)=>b[1]-a[1]).map(([p,n]) => `${esc(p)} ${n}`).join(' · ') || '-';
  const mcpPublic = config.mcpPublicUrl || `http://${config.host}:${config.mcpPort}/mcp`;
  const mcpAuth = config.mcpToken ? 'Bearer 토큰 설정됨' : '토큰 없음';
  const mcpTools = ['search','get_note','get_source','list_topics','get_backlinks','list_recent','capture_url','promote','status','propose_conversation_knowledge','list_knowledge_candidates','get_knowledge_candidate','review_knowledge_candidate'];
  const claudeCmd = `claude mcp add --transport http knowledge ${mcpPublic} --header "Authorization: Bearer <MCP_TOKEN>"`;
  const suggestions = m.suggestions.map((x) => `<li>${esc(x)}</li>`).join('');
  const body = `<h1 class="h">운영</h1>
<h2>최근 3일 운영 품질</h2>
<section class="stats">
  <div><b>${m.capture_rate}%</b><span>수집 성공률</span></div>
  <div><b>${m.partial_rate}%</b><span>부분 저장률</span></div>
  <div><b>${m.claims}</b><span>생성 원자 노트</span></div>
  <div><b>${m.failed + m.waiting}</b><span>실패·로그인 보류</span></div>
  <div><b>${m.verify_problems.length}</b><span>검증 문제</span></div>
</section>
<div class="cols"><section><h2>플랫폼별</h2><div class="tablewrap"><table class="ops-table"><thead><tr><th>플랫폼</th><th>입력</th><th>수집</th><th>실패</th><th>보류</th></tr></thead><tbody>${platformRows || '<tr><td colspan="5">데이터 없음</td></tr>'}</tbody></table></div></section>
<section><h2>자동 진단</h2><ul class="diagnosis">${suggestions}</ul><p class="muted">증류 provider · ${providerRows}</p></section></div>
<section class="mcp-panel"><h2>MCP 연결</h2><div class="mcp-grid"><div><b>상태</b><span>서비스 실행 중 · ${esc(mcpAuth)}</span></div><div><b>외부 주소</b><code>${esc(mcpPublic)}</code></div><div><b>로컬 주소</b><code>http://127.0.0.1:${config.mcpPort}/mcp</code></div><div><b>도구</b><span>${mcpTools.map(esc).join(' · ')}</span></div></div><div class="tokenbox"><div><b>MCP_TOKEN</b><span>${config.mcpToken ? '설정됨' : '설정 안 됨'}</span></div><button type="button" class="ghost" id="rotate-mcp-token">새 토큰 생성·복사</button></div><div id="new-token-box" class="new-token" hidden><b>새 토큰</b><code id="new-token-value" style="user-select:all;cursor:pointer" title="눌러서 복사"></code><span id="new-token-note"></span></div><h3>Claude Code 등록</h3><pre class="cmd"><code>${esc(claudeCmd)}</code></pre><h3>Grok 등록</h3><p class="muted">grok.com/connectors → New Connector → Custom. 고정 헤더를 넣을 수 없으면 주소 끝에 토큰을 붙입니다(Tailscale Funnel 주소여야 합니다).</p><pre class="cmd"><code>${esc(`${mcpPublic.replace(/\/+$/, '')}/<MCP_TOKEN>`)}</code></pre><p class="muted">저장된 기존 토큰은 다시 표시하지 않습니다. 새 토큰은 이 브라우저에서 직접 생성한 뒤 서버에 저장하며, 생성 순간 자동으로 클립보드에 복사됩니다.</p></section><script>
(()=>{const btn=document.getElementById('rotate-mcp-token'),box=document.getElementById('new-token-box'),val=document.getElementById('new-token-value');
const make=()=>{const a=new Uint8Array(24);crypto.getRandomValues(a);return Array.from(a,b=>b.toString(16).padStart(2,'0')).join('')};
const note=document.getElementById('new-token-note');const copy=async t=>{try{await navigator.clipboard.writeText(t);return true}catch(e){return false}};if(btn)btn.onclick=async()=>{if(!confirm('새 토큰을 만들면 기존 MCP_TOKEN은 즉시 사용할 수 없게 됩니다. 계속할까요?'))return;const token=make();btn.disabled=true;btn.textContent='적용 중…';let r;try{r=await fetch('/ops/mcp-token/set',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token}),cache:'no-store'})}catch(e){btn.textContent='적용 실패(연결 오류)';btn.disabled=false;return}if(!r.ok){btn.textContent='적용 실패('+r.status+')';btn.disabled=false;return}/* 서버 저장이 끝났으면 복사 성공 여부와 무관하게 먼저 보여 준다. Safari는 await 뒤의 자동 복사를 막는다 */val.textContent=token;box.hidden=false;btn.textContent='새 토큰 다시 생성·복사';btn.disabled=false;note.textContent=(await copy(token))?'클립보드에 복사됨 · 기존 토큰은 즉시 무효화됨':'자동 복사가 막혔습니다. 토큰을 눌러 복사하세요 · 기존 토큰은 즉시 무효화됨'};if(val)val.onclick=async()=>{if(await copy(val.textContent))note.textContent='클립보드에 복사됨 · 기존 토큰은 즉시 무효화됨';else{const g=document.createRange();g.selectNodeContents(val);const sel=getSelection();sel.removeAllRanges();sel.addRange(g);note.textContent='선택됨 · ⌘C(아이폰은 길게 눌러 복사)'}};
})();</script>
<h2 style="margin-top:26px">현재 처리 상태</h2>
<section class="stats">${Object.entries(counts).map(([k, v]) => `<div><b>${v}</b><span>${STATUS_LABEL[k] || k}</span></div>`).join('')}</section>
<p class="muted">색인 갱신 ${esc(st.built || '-')} · 운영 지표 ${esc(m.generated_at)} · 완료 항목은 아래 목록에 나오지 않습니다.</p>${sec || '<p class="muted">처리할 항목이 없습니다.</p>'}`;
  return c.html(layout('운영', body, { active: '/ops' }));
});

export function startWeb() {
  serve({ fetch: app.fetch, hostname: config.host, port: config.webPort });
  log(`웹 UI http://${config.host}:${config.webPort}`);
}
