#!/usr/bin/env node
// hotl-review — HOTL 문서 리뷰의 Review Log 를 만들고(append-only) 검증한다.
// 외부 의존 없음(Node 22+). 네트워크를 쓰지 않고, 스레드를 열지 않으며, --doc/--dir 로 받은 문서 말고는 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
export const PACK = path.resolve(path.dirname(SELF), '..');

export const LOG_H2 = '## Review Log';
export const START = '<!-- hotl-review-log:start -->';
export const END = '<!-- hotl-review-log:end -->';
export const GENESIS = 'sha256:genesis';
const SEAL_RE = /^<!-- hotl-review-log:seal count=(0|[1-9][0-9]*) head=(sha256:(?:genesis|[0-9a-f]{64})) -->$/;
/** 로그에 적히는 순서. 앞의 14개(entry_hash 제외)가 그 순서대로 해시에 들어간다. */
export const FIELDS = ['id', 'at', 'source', 'target', 'quote', 'comment', 'decision', 'result', 'status', 'reviewer', 'thread', 'comment_key', 'prev', 'supersedes', 'entry_hash'];
const MULTILINE = new Set(['comment', 'result']);
/** decision 마다 허용되는 status. 아직 반영 전인 상태(PENDING)는 result 가 반드시 `pending` 이다. */
export const STATE = { applied: ['applied'], deferred: ['deferred'], rejected: ['rejected'], noted: ['open'], fanout: ['fanout-pending', 'fanout-merged'] };
const PENDING = new Set(['open', 'fanout-pending']);
const SLUG = '[a-z0-9]+(?:-[a-z0-9]+)*';
const FRONT_KEYS = ['hotl', 'id', 'title', 'created_at', 'status'];
const CAPTURED_RE = /^status: captured (RL-[0-9a-f]{12})$/;
const CALLOUT_RE = /^>\s?\[!review(?:\|[^\]]*)?\][+-]?(?:\s+(.*))?$/i;

/** exit 2 = 사용법·입력 오류, exit 1 = 문서가 검증을 통과하지 못함. */
export class HotlError extends Error {
  constructor(code, message, exit = 2) { super(message); this.code = code; this.exit = exit; }
}
export class VerifyFailure extends HotlError {
  constructor(doc, errors) { super('verify', `${doc}: 검증 실패`, 1); this.doc = doc; this.errors = errors; }
}
const broken = (code, message) => { throw new HotlError(code, message, 1); };
const usage = (message) => { throw new HotlError('usage', message, 2); };

// ---------- 글자·시각·해시 ----------

const nfc = (s) => String(s).toWellFormed().normalize('NFC').replace(/\r\n?/g, '\n');
/** 여러 줄 값을 로그에 적는 꼴: NFC, 개행 통일, 줄 끝 공백 제거, 양끝 공백 제거. */
export const cleanMulti = (s) => nfc(s).split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').trim();
/** 한 줄 값: 공백·개행 묶음을 한 칸으로. */
export const cleanOne = (s) => nfc(s).replace(/\s+/g, ' ').trim();
/** comment_key 에 들어가는 정규화: NFC, 개행 통일, 양끝 공백 제거, 소문자. */
export const norm = (s) => nfc(s).trim().toLowerCase();
export const sha = (s) => 'sha256:' + crypto.createHash('sha256').update(s, 'utf8').digest('hex');
/** 렌더된 화면에서 `<!--` 는 그 뒤의 로그를 통째로 가린다. 값에 들어오지 못하게 한다. */
const hidesLog = (s) => s.includes('<!--');
const isPending = (s) => norm(s) === 'pending';
const quoteTarget = (quote) => 'quote:' + sha(norm(quote)).slice(7, 19);

const pad = (n, w = 2) => String(n).padStart(w, '0');
/** 기기 시간대와 무관하게 KST 로 바꾼다. */
function kst(date) {
  const k = new Date(date.getTime() + 9 * 3600 * 1000);
  const ymd = `${pad(k.getUTCFullYear(), 4)}-${pad(k.getUTCMonth() + 1)}-${pad(k.getUTCDate())}`;
  const hm = `${pad(k.getUTCHours())}:${pad(k.getUTCMinutes())}`;
  return { ymd, at: `${ymd} ${hm} KST`, rfc3339: `${ymd}T${hm}:${pad(k.getUTCSeconds())}+09:00` };
}
export function parseNow(s) {
  if (s === undefined) return new Date();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) usage(`--now 는 시간대가 붙은 RFC3339 여야 합니다: ${s}`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) usage(`--now 를 읽을 수 없습니다: ${s}`);
  return d;
}
function realTime(y, mo, d, h, mi, s = 0) {
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return h < 24 && mi < 60 && s < 60 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}
const validAt = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) KST$/.exec(v); return !!m && realTime(...m.slice(1).map(Number)); };
/** created_at 을 at 과 같은 꼴(분 단위)로. 고정 폭이라 글자 비교가 곧 시간 비교다. */
const createdMinute = (v) => `${v.slice(0, 10)} ${v.slice(11, 16)} KST`;
const validCreatedAt = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+09:00$/.exec(v); return !!m && realTime(...m.slice(1).map(Number)); };

/** 처음 달린 코멘트는 명세 그대로. 후속 엔트리는 그 값에 무엇을 잇고 어떤 상태로 바꿨는지를 더해 서로 다른 key 가 되게 한다. */
export function commentKey(hotlId, e) {
  const root = sha([hotlId, e.source, norm(e.target), norm(e.comment)].join('\n'));
  if (e.supersedes === 'none') return root;
  return sha([root, e.supersedes, e.decision, e.status, norm(e.reviewer), norm(e.thread), norm(e.result)].join('\n'));
}
export const entryHash = (e) => sha('hotl-review-log/1\n' + JSON.stringify(FIELDS.slice(0, -1).map((k) => [k, e[k]])));
export function buildEntry(hotlId, f, prev, at) {
  const e = { ...f, at, prev, supersedes: f.supersedes ?? 'none' };
  e.comment_key = commentKey(hotlId, e);
  e.id = 'RL-' + e.comment_key.slice(7, 19);
  e.entry_hash = entryHash(e);
  return e;
}

// ---------- 스키마 (schema/review-log.schema.json 이 값 목록·패턴의 단일 출처) ----------

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const readDoc = (p) => (isFile(p) ? fs.readFileSync(p, 'utf8') : usage(`문서가 없습니다: ${p}`));
let schemaCache;
export const schema = () => (schemaCache ??= readJson(path.join(PACK, 'schema', 'review-log.schema.json')));
const SCHEMA_KEYS = new Set(['$schema', '$id', '$defs', '$ref', 'title', 'description', 'type', 'required', 'properties', 'additionalProperties', 'enum', 'pattern', 'minLength', 'minimum', 'maximum', 'items']);
/** 이 팩이 쓰는 만큼만 구현한 JSON Schema 검증. 모르는 키워드는 조용히 넘기지 않고 오류로 낸다. */
export function validate(value, node, root = schema(), at = '$') {
  for (const k of Object.keys(node)) if (!SCHEMA_KEYS.has(k)) throw new HotlError('schema', `지원하지 않는 스키마 키워드 ${k} (${at})`);
  if (node.$ref !== undefined) {
    const target = root.$defs?.[/^#\/\$defs\/([\w-]+)$/.exec(node.$ref)?.[1]];
    if (!target) throw new HotlError('schema', `$ref 를 찾을 수 없습니다: ${node.$ref}`);
    return validate(value, target, root, at);
  }
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  const typeOk = { string: typeof value === 'string', integer: Number.isSafeInteger(value), object: isObject, array: Array.isArray(value) };
  if (node.type !== undefined) {
    if (!Object.hasOwn(typeOk, node.type)) throw new HotlError('schema', `지원하지 않는 type ${node.type} (${at})`);
    if (!typeOk[node.type]) return [`${at}: ${node.type} 이어야 합니다`];
  }
  const errs = [];
  if (node.enum && !node.enum.includes(value)) errs.push(`${at}: ${JSON.stringify(value)} 는 허용 값(${node.enum.join(' | ')})이 아닙니다`);
  if (typeof value === 'string') {
    if (node.pattern !== undefined && !new RegExp(node.pattern, 'u').test(value)) errs.push(`${at}: ${JSON.stringify(value)} 가 형식 ${node.pattern} 에 맞지 않습니다`);
    if (node.minLength !== undefined && [...value].length < node.minLength) errs.push(`${at}: 비어 있습니다`);
  }
  if (typeof value === 'number' && node.minimum !== undefined && value < node.minimum) errs.push(`${at}: ${node.minimum} 이상이어야 합니다`);
  if (typeof value === 'number' && node.maximum !== undefined && value > node.maximum) errs.push(`${at}: ${node.maximum} 이하여야 합니다`);
  if (isObject) {
    for (const k of node.required ?? []) if (!(k in value)) errs.push(`${at}.${k}: 없습니다`);
    for (const [k, v] of Object.entries(value)) {
      const sub = node.properties?.[k] ?? (typeof node.additionalProperties === 'object' ? node.additionalProperties : undefined);
      if (sub) errs.push(...validate(v, sub, root, `${at}.${k}`));
      else if (node.additionalProperties === false) errs.push(`${at}.${k}: 알 수 없는 항목입니다`);
    }
  }
  if (Array.isArray(value) && node.items) value.forEach((v, i) => errs.push(...validate(v, node.items, root, `${at}[${i}]`)));
  return errs;
}
export function loadReviewers(file = path.join(PACK, 'reviewers.json')) {
  const data = readJson(file);
  const errs = validate(data, { $ref: '#/$defs/reviewers' });
  for (const tag of Object.keys(data.reviewers ?? {})) if (!/^@[a-z0-9][a-z0-9-]*$/.test(tag)) errs.push(`reviewers.${tag}: 태그는 @소문자-숫자 꼴이어야 합니다`);
  if (errs.length) throw new HotlError('reviewers', `reviewers.json 오류: ${errs.join('; ')}`);
  return data.reviewers;
}

// ---------- 문서 읽기 ----------

export function renderEntry(e) {
  const lines = [`### ${e.id}`, ''];
  for (const k of FIELDS) {
    const [first, ...rest] = String(e[k]).split('\n');
    lines.push(`- **${k}:** ${first}`);
    for (const r of rest) lines.push(r === '' ? '' : `  ${r}`);
  }
  return lines.join('\n') + '\n';
}
const sealOf = (entries) => ({ count: entries.length, head: entries.length ? entries.at(-1).entry_hash : GENESIS });
/** start 마커부터 파일 끝까지의 유일한 꼴. verify 는 로그 구간이 이것과 바이트 단위로 같은지 본다. */
export function renderLog(entries, seal = sealOf(entries)) {
  return `${START}\n${entries.map((e) => '\n' + renderEntry(e)).join('')}${entries.length ? '\n' : ''}<!-- hotl-review-log:seal count=${seal.count} head=${seal.head} -->\n${END}\n`;
}

function parseFront(lines) {
  if (lines[0] !== '---') broken('frontmatter', '첫 줄이 `---` 가 아닙니다');
  const end = lines.indexOf('---', 1);
  if (end < 0) broken('frontmatter', 'frontmatter 가 닫히지 않았습니다');
  const front = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!m || !FRONT_KEYS.includes(m[1])) continue; // Obsidian 속성 등 다른 키는 건드리지 않는다
    if (m[1] in front) broken('frontmatter', `${m[1]} 가 두 번 나옵니다`);
    let v = (m[2] ?? '').trim();
    if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { broken('frontmatter', `${m[1]} 의 따옴표 값을 읽을 수 없습니다`); } }
    front[m[1]] = String(v);
  }
  for (const k of FRONT_KEYS) if (!(k in front)) broken('frontmatter', `frontmatter 에 ${k} 가 없습니다`);
  return { front, end };
}

function parseEntries(ls) {
  const entries = [];
  let i = 0;
  const bad = (msg) => broken('format', `Review Log 형식이 깨졌습니다(로그 구간 ${i + 1}번째 줄): ${msg}`);
  if (!ls.length) return entries;
  for (;;) {
    if (ls[i] !== '') bad('빈 줄이 와야 합니다');
    i++;
    if (i === ls.length) { if (!entries.length) bad('엔트리 없이 빈 줄만 있습니다'); break; }
    const h = /^### (RL-[0-9a-f]{12})$/.exec(ls[i]);
    if (!h) bad('`### RL-<id>` 제목이 와야 합니다');
    i++;
    if (ls[i] !== '') bad('제목 다음에 빈 줄이 와야 합니다');
    i++;
    const e = {};
    for (const k of FIELDS) {
      const prefix = `- **${k}:** `;
      if (!ls[i]?.startsWith(prefix)) bad(`\`${k}\` 필드가 와야 합니다`);
      const v = [ls[i].slice(prefix.length)];
      i++;
      if (MULTILINE.has(k)) while (i < ls.length && (ls[i] === '' || ls[i].startsWith('  '))) { v.push(ls[i].slice(2)); i++; }
      e[k] = v.join('\n');
    }
    if (e.id !== h[1]) bad('제목의 id 와 id 필드가 다릅니다');
    entries.push(e);
    if (i >= ls.length) bad('엔트리 뒤에 빈 줄이 없습니다');
  }
  return entries;
}

/** `> [!review] #id @tag L1-L3 "인용" 제목` 의 앞쪽 토큰만 옵션으로 읽고, 처음 만난 일반 글자부터는 코멘트로 본다. */
function parseCallout(lines, start) {
  let end = start;
  while (end + 1 < lines.length && lines[end + 1].startsWith('>') && !CALLOUT_RE.test(lines[end + 1])) end++;
  let rest = (CALLOUT_RE.exec(lines[start])[1] ?? '').trim();
  const c = { start, end, id: null, tags: [], range: null, quote: null, marker: null, problem: null };
  for (;;) {
    let m;
    if ((m = /^#([A-Za-z0-9][A-Za-z0-9_-]*)(?=\s|$)/.exec(rest))) c.id = m[1];
    else if ((m = /^@([A-Za-z0-9][A-Za-z0-9-]*)(?=\s|$)/.exec(rest))) c.tags.push('@' + m[1].toLowerCase());
    else if ((m = /^L([1-9][0-9]{0,8})(?:-L?([1-9][0-9]{0,8}))?(?=\s|$)/.exec(rest))) c.range = [Number(m[1]), Number(m[2] ?? m[1])];
    else if ((m = /^"([^"]+)"(?=\s|$)/.exec(rest))) c.quote = m[1];
    else break;
    rest = rest.slice(m[0].length).trimStart();
  }
  const body = [rest];
  for (let i = start + 1; i <= end; i++) {
    const text = lines[i].replace(/^> ?/, '');
    const m = i === end ? CAPTURED_RE.exec(text.trim()) : null; // 표시는 마지막 줄에만 온다. 그 위의 같은 꼴은 코멘트 내용이다
    if (m) c.marker = m[1]; else body.push(text);
  }
  const comment = cleanMulti(body.join('\n'));
  const quote = c.quote ? cleanOne(c.quote) : '';
  // `>` 없이 바로 이어 쓴 줄은 마크다운에서는 callout 의 일부로 보이지만 여기서는 읽지 않는다. 조용히 잘라 먹지 않고 막는다
  if (end + 1 < lines.length && lines[end + 1] !== '' && !lines[end + 1].startsWith('>')) c.problem = 'callout 바로 다음 줄이 비어 있지 않습니다. 이어지는 내용이면 `>` 를 붙이고, 아니면 빈 줄을 두세요';
  else if (!comment) c.problem = '코멘트 내용이 비어 있습니다';
  else if (hidesLog(comment) || hidesLog(quote)) c.problem = '코멘트·인용에 `<!--` 를 넣을 수 없습니다(렌더된 화면에서 로그를 가립니다)';
  else if (c.range && c.range[0] > c.range[1]) c.problem = `줄 범위가 거꾸로입니다(L${c.range[0]}-L${c.range[1]})`;
  c.candidate = {
    source: 'in-doc',
    target: c.range ? `L${c.range[0]}-L${c.range[1]}` : quote ? quoteTarget(quote) : c.id ? `#${c.id}` : 'doc',
    quote: quote || 'none',
    comment,
    reviewer: c.tags.length ? [...new Set(c.tags)].join(' ') : 'human',
    thread: 'none',
  };
  return c;
}

/** 구조가 깨져 있으면 HotlError(exit 1)를 던진다. 통과하면 내용 검사는 checkDoc 이 한다. */
export function parseDoc(text) {
  if (text.includes('\r')) broken('format', 'CR(\\r) 문자가 있습니다. 줄 끝은 LF 만 씁니다');
  if (!text.endsWith('\n')) broken('format', '파일이 개행으로 끝나지 않습니다');
  const lines = text.split('\n');
  const { front, end } = parseFront(lines);
  let fence = null;
  let logAt = -1;
  const callouts = [];
  const strays = [];
  for (let i = end + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!fence && line === LOG_H2) { logAt = i; break; }
    // callout 은 코드 울타리 안이어도 읽는다. 울타리 판별이 렌더러와 어긋나면 눈에 보이는 코멘트가 조용히 빠지기 때문이다.
    // 읽히지 않는 꼴(들여쓰기·목록 안·붙여 쓰기)은 strays 로 모아 verify 가 실패시킨다. 글 속에서는 백틱으로 감싼다.
    if (CALLOUT_RE.test(line)) { const c = parseCallout(lines, i); callouts.push(c); i = c.end; continue; }
    if (/\[!review/i.test(line.replace(/`[^`]*`/g, ''))) strays.push(i);
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && f[2].trim() === '') fence = null; continue; }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) { fence = f[1]; continue; } // 백틱 울타리의 정보 문자열에는 백틱이 올 수 없다(CommonMark)
    if (line === START || line === END || SEAL_RE.test(line)) broken('marker', `Review Log 밖에 로그 마커가 있습니다(${i + 1}번째 줄)`);
  }
  if (logAt < 0) broken('review-log-missing', '`## Review Log` 섹션이 없습니다(코드 블록 밖, 줄 전체가 정확히 일치해야 합니다)');
  const tail = lines.slice(logAt);
  const h2 = tail.findIndex((l, i) => i > 0 && /^## /.test(l));
  if (h2 > 0) broken('not-last-h2', `\`## Review Log\` 뒤에 다른 H2 가 있습니다: ${tail[h2]}`);
  if (tail[1] !== '' || tail[2] !== START) broken('marker', '`## Review Log` 바로 아래(빈 줄 하나 뒤)에 start 마커가 없습니다');
  const endAt = tail.indexOf(END);
  if (endAt < 0) broken('marker', 'end 마커가 없습니다');
  if (endAt !== tail.length - 2) broken('trailing-content', 'end 마커 뒤에 내용이 있습니다. Review Log 는 문서의 마지막이어야 합니다');
  const sealMatch = SEAL_RE.exec(tail[endAt - 1] ?? '');
  if (!sealMatch || endAt - 1 < 3) broken('seal', 'end 마커 바로 위에 seal 줄이 없습니다');
  const seal = { count: Number(sealMatch[1]), head: sealMatch[2] };
  const entries = parseEntries(tail.slice(3, endAt - 1));
  if (tail.join('\n') !== `${LOG_H2}\n\n${renderLog(entries, seal)}`) broken('format', 'Review Log 구간이 정해진 꼴과 다릅니다(공백·빈 줄·필드 순서)');
  return { front, lines, logAt, entries, seal, callouts, strays };
}

/** 엔트리마다 { rootKey, supersededBy } 를 붙인 표. */
function threads(entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const supersededBy = new Map();
  for (const e of entries) if (e.supersedes !== 'none' && !supersededBy.has(e.supersedes)) supersededBy.set(e.supersedes, e);
  const rootOf = (e) => { let r = e; const seen = new Set(); while (r.supersedes !== 'none' && byId.has(r.supersedes) && !seen.has(r.id)) { seen.add(r.id); r = byId.get(r.supersedes); } return r; };
  const headOf = (e) => { let h = e; const seen = new Set(); while (supersededBy.has(h.id) && !seen.has(h.id)) { seen.add(h.id); h = supersededBy.get(h.id); } return h; };
  return { byId, supersededBy, rootOf, headOf, heads: entries.filter((e) => !supersededBy.has(e.id)) };
}
const stateOf = (e) => JSON.stringify([e.decision, e.status, norm(e.result), norm(e.reviewer), norm(e.thread)]);

/** 내용 검사. 반환값은 [{ code, message }] 이고 비어 있으면 통과다. */
export function checkDoc(p, docPath) {
  const errs = [];
  const add = (code, message) => errs.push({ code, message });
  const { front, entries } = p;

  if (front.hotl !== '1') add('frontmatter', `hotl 은 1 이어야 합니다: ${front.hotl}`);
  const idMatch = new RegExp(`^rv-(\\d{8})-(${SLUG})$`).exec(front.id);
  if (!idMatch || idMatch[2].length > 60) add('frontmatter', `id 는 rv-YYYYMMDD-<slug>(slug 60자 이하) 여야 합니다: ${front.id}`);
  if (!front.title.trim()) add('frontmatter', 'title 이 비어 있습니다');
  if (!validCreatedAt(front.created_at)) add('timestamp', `created_at 은 KST(+09:00) RFC3339 여야 합니다: ${front.created_at}`);
  if (!/^[a-z][a-z0-9-]*$/.test(front.status)) add('frontmatter', `status 형식이 잘못됐습니다: ${front.status}`);
  if (docPath !== undefined) {
    const abs = path.resolve(docPath);
    const dir = path.dirname(abs);
    const inPlace = path.basename(dir) === 'Reviews' || (path.basename(dir) === 'reviews' && path.basename(path.dirname(dir)) === 'docs');
    if (!inPlace) add('path', '문서는 `docs/reviews/`(레포) 또는 `Reviews/`(vault) 바로 아래에 있어야 합니다');
    const m = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})-(${SLUG})\\.md$`).exec(path.basename(abs));
    if (!m || m[4].length > 60) add('path', `파일 이름은 YYYY-MM-DD-<slug>.md 여야 합니다: ${path.basename(abs)}`);
    else {
      if (front.id !== `rv-${m[1]}${m[2]}${m[3]}-${m[4]}`) add('frontmatter', `id(${front.id})가 파일 이름과 다릅니다`);
      if (!front.created_at.startsWith(`${m[1]}-${m[2]}-${m[3]}T`)) add('frontmatter', `created_at 의 날짜가 파일 이름(${m[1]}-${m[2]}-${m[3]})과 다릅니다`);
    }
  }

  const entrySchema = { $ref: '#/$defs/entry' };
  const seen = new Map();
  const superseded = new Set();
  let prev = GENESIS;
  let floor = createdMinute(front.created_at);
  for (const e of entries) {
    const at = (code, message) => add(code, `${e.id}: ${message}`);
    for (const m of validate(e, entrySchema)) at('schema', m.replace(/^\$\.?/, ''));
    for (const k of FIELDS) if ((MULTILINE.has(k) ? cleanMulti(e[k]) : cleanOne(e[k])) !== e[k]) at('format', `${k} 값이 정규화된 꼴이 아닙니다(공백·유니코드)`);
    if (!validAt(e.at)) at('timestamp', `at 은 "YYYY-MM-DD HH:mm KST" 여야 합니다: ${e.at}`);
    if (validAt(e.at)) {
      if (e.at < floor) at('time-order', `at(${e.at})이 앞 엔트리나 문서 생성 시각(${floor})보다 이릅니다`);
      else floor = e.at;
    }
    if (e.prev !== prev) at('chain-broken', `prev 가 앞 엔트리의 entry_hash 와 다릅니다(삭제·순서 바꿈)`);
    if (e.comment_key !== commentKey(front.id, e)) at('key-mismatch', 'comment_key 가 필드에서 다시 계산한 값과 다릅니다');
    if (e.id !== 'RL-' + e.comment_key.slice(7, 19)) at('id-mismatch', 'id 가 comment_key 앞 12자리와 다릅니다');
    if (e.entry_hash !== entryHash(e)) at('hash-mismatch', 'entry_hash 가 필드에서 다시 계산한 값과 다릅니다(내용이 바뀜)');
    if (seen.has(e.id)) at('duplicate-id', '같은 id 가 두 번 나옵니다');
    if (!Object.hasOwn(STATE, e.decision) || !STATE[e.decision].includes(e.status)) at('state', `decision ${e.decision} 과 status ${e.status} 는 함께 쓸 수 없습니다`);
    if (PENDING.has(e.status) ? e.result !== 'pending' : isPending(e.result)) at('state', `status ${e.status} 일 때 result 는 ${PENDING.has(e.status) ? '`pending` 이어야' : '`pending` 이 아니어야'} 합니다`);
    if (e.target.startsWith('quote:') && e.target !== quoteTarget(e.quote)) at('target', 'target 의 인용 해시가 quote 와 맞지 않습니다');
    const range = /^L(\d+)-L(\d+)$/.exec(e.target);
    if (range && Number(range[1]) > Number(range[2])) at('target', `줄 범위가 거꾸로입니다: ${e.target}`);
    for (const k of ['quote', 'comment', 'result', 'reviewer', 'thread']) if (hidesLog(e[k])) at('format', `${k} 에 \`<!--\` 가 있습니다(렌더된 화면에서 로그를 가립니다)`);
    if (e.supersedes === 'none') {
      if (!PENDING.has(e.status)) at('state', '처음 달린 코멘트는 open/fanout-pending 이어야 합니다. 결과는 후속 엔트리로 남깁니다');
    } else {
      const old = seen.get(e.supersedes);
      if (!old) at('supersedes', `supersedes 가 가리키는 ${e.supersedes} 가 앞쪽에 없습니다`);
      else {
        if (superseded.has(old.id)) at('supersedes', `${old.id} 를 잇는 엔트리가 이미 있습니다(갈래 금지)`);
        for (const k of ['source', 'target', 'quote', 'comment']) if (old[k] !== e[k]) at('supersedes', `후속 엔트리의 ${k} 가 ${old.id} 와 다릅니다`);
        if (stateOf(old) === stateOf(e)) at('supersedes', `${old.id} 와 상태가 같아 후속 엔트리가 될 수 없습니다`);
        superseded.add(old.id);
      }
    }
    if (!seen.has(e.id)) seen.set(e.id, e);
    prev = e.entry_hash;
  }
  const want = sealOf(entries);
  if (p.seal.count !== want.count || p.seal.head !== want.head) add('seal-mismatch', `seal(count=${p.seal.count})이 실제 로그(count=${want.count})의 끝과 다릅니다(꼬리 삭제 또는 손 편집)`);

  for (const i of p.strays) add('callout-invalid', `${i + 1}번째 줄: \`[!review]\` 는 줄 맨 앞의 \`> [!review] …\` 꼴만 코멘트로 읽습니다. 글 속에서 말할 때는 백틱으로 감싸세요`);
  for (const c of p.callouts) {
    const where = `${c.start + 1}번째 줄 callout`;
    if (c.problem) { add('callout-invalid', `${where}: ${c.problem}`); continue; }
    const id = 'RL-' + commentKey(front.id, { ...c.candidate, supersedes: 'none' }).slice(7, 19);
    const logged = seen.get(id);
    if (!c.marker) add('callout-uncaptured', `${where}: 아직 Review Log 에 올라가지 않았습니다. \`ingest --from-doc\` 을 실행하세요`);
    else if (c.marker !== id) add('callout-stale', `${where}: 캡처 표시가 지금 내용과 맞지 않습니다(캡처 뒤 수정됨). \`ingest --from-doc\` 을 다시 실행하세요`);
    else if (!logged) add('callout-stale', `${where}: 캡처 표시가 가리키는 ${id} 가 Review Log 에 없습니다`);
    // comment_key 에는 태그와 (줄 범위가 있을 때의) 인용이 들어가지 않는다. 캡처 뒤에 머리줄만 바꾸면 로그와 어긋난 채로 남으므로 따로 본다
    else if (logged.reviewer !== c.candidate.reviewer || logged.quote !== c.candidate.quote) add('callout-edited', `${where}: 캡처 뒤에 머리줄의 태그·인용이 바뀌어 ${id} 와 다릅니다. 머리줄을 되돌리세요. 리뷰어를 더하려면 \`fanout-plan --fanout @태그\`, 다른 코멘트라면 문장을 고쳐 새로 올립니다`);
  }
  return errs;
}

export function verifyText(text, docPath) {
  try {
    const parsed = parseDoc(text);
    const errors = checkDoc(parsed, docPath);
    return { ok: errors.length === 0, errors, parsed };
  } catch (err) {
    if (err instanceof HotlError && err.exit === 1) return { ok: false, errors: [{ code: err.code, message: err.message }], parsed: null };
    throw err;
  }
}

// ---------- git 기준선 ----------

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.error) throw new HotlError('git', `git 을 실행할 수 없습니다: ${r.error.message}`);
  return r;
}
/** 기준 커밋의 모든 파일 경로(저장소 루트 기준)와, 주어진 디렉터리의 루트 기준 접두사. */
function baseTree(dir, ref) {
  const r = git(dir, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', `${ref}^{commit}`]);
  if (r.status !== 0) usage(`--base 를 찾을 수 없습니다(git 저장소가 아니거나 없는 ref): ${ref}`);
  return { files: r.stdout.split('\0').filter(Boolean), prefix: git(dir, ['rev-parse', '--show-prefix']).stdout.trim() };
}
/**
 * 기준 커밋에 있던 로그가 지금 로그의 앞부분 그대로인지 본다. 해시를 다시 계산한 재작성과 꼬리 삭제는 이것만 잡는다.
 * 경로는 대소문자를 무시하고 찾는다. 대소문자를 가리지 않는 파일 시스템에서 폴더 이름의 대소문자만 바꿔 비교를 피할 수 없게 한다.
 */
export function checkBase(docPath, parsed, ref) {
  const dir = path.dirname(path.resolve(docPath));
  const { files, prefix } = baseTree(dir, ref);
  const want = (prefix + path.basename(docPath)).toLowerCase();
  const rel = files.find((f) => f.toLowerCase() === want);
  if (rel === undefined) return { base: 'absent', errors: [] };
  const old = verifyText(git(dir, ['show', `${ref}:${rel}`]).stdout);
  if (!old.parsed) return { base: ref, errors: [{ code: 'base-invalid', message: `${ref} 의 문서를 읽을 수 없습니다: ${old.errors[0].message}` }] };
  const errors = [];
  for (const k of ['id', 'created_at']) if (old.parsed.front[k] !== parsed.front[k]) errors.push({ code: 'base-diverged', message: `frontmatter ${k} 가 ${ref} 와 다릅니다` });
  const was = old.parsed.entries;
  if (was.length > parsed.entries.length) errors.push({ code: 'base-diverged', message: `${ref} 에는 엔트리가 ${was.length}개였는데 지금은 ${parsed.entries.length}개입니다(이력 삭제)` });
  was.slice(0, parsed.entries.length).forEach((e, i) => {
    if (renderEntry(e) !== renderEntry(parsed.entries[i])) errors.push({ code: 'base-diverged', message: `${i + 1}번째 엔트리(${e.id})가 ${ref} 와 다릅니다(이력 수정·재작성)` });
  });
  return { base: ref, errors };
}

export function verifyDoc(docPath, { base } = {}) {
  const r = verifyText(readDoc(docPath), docPath);
  const out = { ok: r.ok, doc: docPath, errors: r.errors };
  if (r.parsed) Object.assign(out, { hotl_id: r.parsed.front.id, entries: r.parsed.entries.length, head: sealOf(r.parsed.entries).head });
  if (base !== undefined && r.parsed) {
    const b = checkBase(docPath, r.parsed, base);
    out.base = b.base;
    out.errors = [...out.errors, ...b.errors];
    out.ok = out.errors.length === 0;
  }
  return out;
}
const isDoc = (name) => /\.md$/i.test(name) && !name.startsWith('.'); // .MD 도 문서로 보고 이름 규칙으로 실패시킨다
function walk(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).filter((d) => !d.name.startsWith('.')).sort((x, y) => (x.name < y.name ? -1 : 1))
    .flatMap((d) => (d.isDirectory() ? walk(dir, path.join(rel, d.name)) : isDoc(d.name) ? [path.join(rel, d.name)] : []));
}
/** 디렉터리 아래 모든 .md 를 본다. 하위 폴더의 문서는 경로 규칙에 걸리고, --base 가 있으면 그때 있던 문서가 사라진 것도 실패다. */
export function verifyDir(dir, opts = {}) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) usage(`디렉터리가 없습니다: ${dir}`);
  const found = walk(dir);
  const docs = found.map((f) => verifyDoc(path.join(dir, f), opts));
  if (opts.base !== undefined) {
    const { files, prefix } = baseTree(dir, opts.base);
    const now = new Set(found.map((f) => f.toLowerCase()));
    for (const f of files.filter((x) => x.toLowerCase().startsWith(prefix.toLowerCase()) && isDoc(path.basename(x))).map((x) => x.slice(prefix.length))) {
      if (!now.has(f.toLowerCase())) docs.push({ ok: false, doc: path.join(dir, f), errors: [{ code: 'base-deleted', message: `${opts.base} 에 있던 리뷰 문서가 없어졌습니다(삭제·이름 바꿈)` }], base: opts.base });
    }
  }
  return { ok: docs.every((d) => d.ok), dir, checked: docs.length, failed: docs.filter((d) => !d.ok).length, docs };
}

// ---------- 쓰기 (append-only) ----------

/** 읽은 뒤 다른 쪽이 고쳤으면 덮어쓰지 않는다. 같은 디렉터리의 임시 파일에 쓰고 rename 한다. */
export function writeAtomic(file, before, after) {
  if (fs.readFileSync(file, 'utf8') !== before) throw new HotlError('conflict', `${file}: 읽은 뒤에 파일이 바뀌었습니다. 다시 실행하세요`, 1);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, after);
  fs.renameSync(tmp, file);
}
const isCalloutError = (e) => e.code === 'callout-uncaptured' || e.code === 'callout-stale';

/**
 * 문서를 읽어 검증하고, plan(parsed) 이 돌려준 새 엔트리만 로그 끝에 붙인다.
 * 기존 엔트리는 다시 그리지 않고 읽은 바이트를 그대로 둔다. 쓰기 전에 결과를 다시 검증한다.
 */
function appendTo(docPath, { strictCallouts }, plan) {
  const before = readDoc(docPath);
  // 아직 올라가지 않은 callout 은 ingest --from-doc 이 풀 문제라, 쓰기 전 검사에서는 막지 않는다
  const pre = verifyText(before, docPath);
  const preErrors = pre.errors.filter((e) => !isCalloutError(e));
  if (preErrors.length) throw new VerifyFailure(docPath, preErrors);
  const p = pre.parsed;
  const { added, bodyLines, report } = plan(p);
  const floor = p.entries.at(-1)?.at ?? createdMinute(p.front.created_at);
  if (added.length && added[0].at < floor) throw new HotlError('time-order', `지금 시각(${added[0].at})이 마지막 엔트리(${floor})보다 이릅니다. 시계나 --now 를 확인하세요`, 1);
  const all = [...p.entries, ...added];
  const sealCut = (text, n) => text.lastIndexOf(`${n ? '\n' : ''}<!-- hotl-review-log:seal `);
  const head = (bodyLines ?? p.lines.slice(0, p.logAt)).join('\n') + '\n';
  const logText = p.lines.slice(p.logAt).join('\n');
  const closing = renderLog(all);
  const after = head + logText.slice(0, sealCut(logText, p.entries.length)) + added.map((e) => '\n' + renderEntry(e)).join('') + closing.slice(sealCut(closing, all.length));
  if (after !== before) {
    if (Buffer.from(after, 'utf8').toString('utf8') !== after) throw new HotlError('internal', '쓰려던 글자가 UTF-8 로 그대로 저장되지 않아 쓰지 않았습니다', 1);
    const post = verifyText(after, docPath).errors.filter((e) => strictCallouts || !isCalloutError(e));
    if (post.length) throw new HotlError('internal', `쓰려던 결과가 검증을 통과하지 못해 쓰지 않았습니다: ${post.map((e) => `[${e.code}] ${e.message}`).join('; ')}`, 1);
    writeAtomic(docPath, before, after);
  }
  return { ok: true, doc: docPath, hotl_id: p.front.id, appended: added.length > 0, added: added.length, count: all.length, head: sealOf(all).head, ...report };
}

const tagsOf = (e) => [...new Set([...e.reviewer.split(' ').filter((t) => t.startsWith('@')), ...[...e.comment.matchAll(/(?:^|[\s(])(@[A-Za-z0-9][A-Za-z0-9-]*)/g)].map((m) => m[1])].map((t) => t.toLowerCase()))];

/** 후보(코멘트)들을 엔트리로 만든다. 이미 있는 comment_key 는 건너뛴다(멱등). */
function addCandidates(p, candidates, now) {
  const known = loadReviewers();
  const have = new Map(p.entries.map((e) => [e.comment_key, e]));
  const added = [];
  const results = [];
  let prev = sealOf(p.entries).head;
  for (const c of candidates) {
    const fanout = tagsOf(c).some((t) => Object.hasOwn(known, t));
    const e = buildEntry(p.front.id, { ...c, decision: fanout ? 'fanout' : 'noted', result: 'pending', status: fanout ? 'fanout-pending' : 'open' }, prev, kst(now).at);
    const dup = have.get(e.comment_key);
    if (!dup && p.entries.some((x) => x.id === e.id)) throw new HotlError('id-collision', `${e.id}: 다른 코멘트와 id 앞 12자리가 겹칩니다. 코멘트 문장을 조금 바꿔 다시 넣으세요`, 1);
    if (!dup) { have.set(e.comment_key, e); added.push(e); prev = e.entry_hash; }
    results.push({ id: e.id, comment_key: e.comment_key, appended: !dup, status: (dup ?? e).status });
  }
  return { added, results };
}

export function readInput(raw, docPath) {
  let data;
  try { data = JSON.parse(raw); } catch (err) { usage(`JSON 을 읽을 수 없습니다: ${err.message}`); }
  const errs = validate(data, { $ref: '#/$defs/ingestInput' });
  if (errs.length) usage(`입력 JSON 이 형식에 맞지 않습니다: ${errs.join('; ')}`);
  if (data.doc !== undefined && path.basename(data.doc) !== path.basename(docPath)) usage(`입력의 doc(${data.doc})이 --doc(${docPath})과 다른 문서입니다`);
  return data.comments.map((c, i) => {
    const t = c.target ?? {};
    const quote = t.quote ? cleanOne(t.quote) : '';
    if (t.endLine !== undefined && t.startLine === undefined) usage(`comments[${i}].target: endLine 만 있고 startLine 이 없습니다`);
    const endLine = t.endLine ?? t.startLine;
    if (t.startLine !== undefined && t.startLine > endLine) usage(`comments[${i}].target: startLine 이 endLine 보다 큽니다`);
    const comment = cleanMulti(c.text);
    if (!comment) usage(`comments[${i}].text 가 비어 있습니다`);
    if ([comment, quote, c.reviewer ?? '', c.thread ?? data.thread ?? ''].some(hidesLog)) usage(`comments[${i}]: 코멘트·인용 등에 \`<!--\` 를 넣을 수 없습니다(렌더된 화면에서 로그를 가립니다)`);
    return {
      source: data.source,
      target: t.startLine !== undefined ? `L${t.startLine}-L${endLine}` : quote ? quoteTarget(quote) : 'doc',
      quote: quote || 'none',
      comment,
      reviewer: cleanOne(c.reviewer ?? '') || 'human',
      thread: cleanOne(c.thread ?? data.thread ?? '') || 'none',
    };
  });
}

export function appendJson(docPath, raw, now = new Date()) {
  const candidates = readInput(raw, docPath);
  return appendTo(docPath, { strictCallouts: false }, (p) => {
    const { added, results } = addCandidates(p, candidates, now);
    return { added, report: { entries: results } };
  });
}

/** 문서 안 `> [!review]` callout 을 로그에 올리고, callout 마지막 줄에 `> status: captured RL-<id>` 를 맞춰 둔다. */
export function ingestDoc(docPath, now = new Date()) {
  return appendTo(docPath, { strictCallouts: true }, (p) => {
    const { added, results } = addCandidates(p, p.callouts.map((c) => c.candidate), now);
    const body = p.lines.slice(0, p.logAt);
    [...p.callouts].map((c, i) => ({ c, id: results[i].id })).reverse().forEach(({ c, id }) => {
      body.splice(c.marker ? c.end : c.end + 1, c.marker ? 1 : 0, `> status: captured ${id}`);
    });
    return { added, bodyLines: body, report: { entries: results } };
  });
}

/** 기존 줄은 그대로 두고, 그 코멘트의 가장 최신 엔트리를 잇는 후속 엔트리를 붙인다. 상태가 같으면 아무것도 하지 않는다. */
export function applyResult(docPath, o, now = new Date()) {
  if (!o.commentKey) usage('--comment-key 가 필요합니다(sha256:<hex> 또는 RL-<id>)');
  if (!Object.hasOwn(STATE, o.decision ?? '')) usage(`--decision 은 ${Object.keys(STATE).join(' | ')} 중 하나여야 합니다`);
  const status = o.status ?? (o.decision === 'fanout' ? 'fanout-merged' : STATE[o.decision][0]);
  if (!STATE[o.decision].includes(status)) usage(`decision ${o.decision} 에는 status ${STATE[o.decision].join(' | ')} 만 쓸 수 있습니다`);
  const given = cleanMulti(o.result ?? '');
  if (!given) usage('--result(또는 --result-file)가 필요합니다');
  const result = isPending(given) ? 'pending' : given;
  if ([result, o.reviewer ?? '', o.thread ?? ''].some(hidesLog)) usage('결과·리뷰어·스레드에 `<!--` 를 넣을 수 없습니다(렌더된 화면에서 로그를 가립니다)');
  if (PENDING.has(status) !== (result === 'pending')) usage(`status ${status} 일 때 result 는 ${PENDING.has(status) ? '`pending` 이어야' : '`pending` 일 수 없고 반영 결과를 적어야'} 합니다`);
  return appendTo(docPath, { strictCallouts: false }, (p) => {
    const t = threads(p.entries);
    const found = p.entries.find((e) => e.comment_key === o.commentKey || e.id === o.commentKey);
    if (!found) usage(`Review Log 에 ${o.commentKey} 가 없습니다`);
    const head = t.headOf(found);
    const next = {
      source: head.source, target: head.target, quote: head.quote, comment: head.comment,
      decision: o.decision, result, status,
      reviewer: cleanOne(o.reviewer ?? '') || head.reviewer,
      thread: cleanOne(o.thread ?? '') || head.thread,
      supersedes: head.id,
    };
    const report = { supersedes: head.id, root: t.rootOf(head).id };
    if (stateOf(next) === stateOf(head)) return { added: [], report: { ...report, entries: [{ id: head.id, comment_key: head.comment_key, appended: false, status: head.status }] } };
    const e = buildEntry(p.front.id, next, sealOf(p.entries).head, kst(now).at);
    if (p.entries.some((x) => x.id === e.id)) throw new HotlError('id-collision', `${e.id}: 기존 엔트리와 id 가 겹칩니다`, 1);
    return { added: [e], report: { ...report, entries: [{ id: e.id, comment_key: e.comment_key, appended: true, status: e.status }] } };
  });
}

// ---------- init ----------

export function initDoc(o) {
  const title = cleanOne(o.title ?? '');
  if (!title) usage('--title 이 필요합니다');
  if (/\[!review/i.test(title) || hidesLog(title)) usage('--title 에 `[!review` 나 `<!--` 를 넣을 수 없습니다');
  if (!new RegExp(`^${SLUG}$`).test(o.slug ?? '') || o.slug.length > 60) usage('--slug 는 [a-z0-9]+(-[a-z0-9]+)* 꼴이고 60자 이하여야 합니다');
  if (o.dir !== undefined && o.vault !== undefined) usage('--dir 과 --vault 는 함께 쓸 수 없습니다');
  let root = o.vault ?? o.dir;
  if (root === undefined) {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (r.error || r.status !== 0) usage('git 저장소 안이 아닙니다. --dir <루트> 또는 --vault <vault 루트> 를 주세요');
    root = r.stdout.trim();
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) usage(`루트 디렉터리가 없습니다: ${root}`);
  const t = kst(o.now ?? new Date());
  const file = path.join(root, ...(o.vault !== undefined ? ['Reviews'] : ['docs', 'reviews']), `${t.ymd}-${o.slug}.md`);
  if (fs.existsSync(file)) usage(`이미 있는 문서입니다(덮어쓰지 않음): ${file}`);
  const id = `rv-${t.ymd.replaceAll('-', '')}-${o.slug}`;
  const text = `---\nhotl: 1\nid: ${id}\ntitle: ${JSON.stringify(title)}\ncreated_at: ${t.rfc3339}\nstatus: draft\n---\n\n# ${title}\n\n## Summary\n\n_(3줄 요약을 여기에 씁니다.)_\n\n## Body\n\n_(본문을 여기에 씁니다.)_\n\n${LOG_H2}\n\n${renderLog([])}`;
  const check = verifyText(text, file);
  if (!check.ok) throw new HotlError('internal', `만든 문서가 검증을 통과하지 못했습니다: ${check.errors[0].message}`, 1);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { flag: 'wx' });
  return { ok: true, path: file, id, created_at: t.rfc3339, next: 'T3 파일 소스 뷰에서 줄 코멘트를 달거나 문서에 `> [!review]` callout 을 쓰면 ingest 로 Review Log 에 올립니다' };
}

// ---------- 팬아웃 계획 (실행하지 않음) ----------

const FANOUT_RULE = '결과를 Review Log 항목으로 돌려주세요. 문서 이력을 지우거나 다시 쓰지 말 것';
export function fanoutPlan(docPath, { forced = [], available = null } = {}) {
  const v = verifyText(readDoc(docPath), docPath);
  if (!v.ok) throw new VerifyFailure(docPath, v.errors);
  const p = v.parsed;
  const reviewers = loadReviewers();
  const abs = path.resolve(docPath);
  const t = threads(p.entries);
  const launches = [];
  const skipped = [];
  for (const h of t.heads) {
    if (!(h.status === 'fanout-pending' || (forced.length && h.status === 'open'))) continue;
    const root = t.rootOf(h);
    const targets = new Map();
    for (const tag of new Set([...tagsOf(h), ...forced])) {
      const r = Object.hasOwn(reviewers, tag) ? reviewers[tag] : null;
      if (!r) { skipped.push({ entry_id: h.id, tag, reason: 'unknown-tag' }); continue; }
      if (available && !available.includes(r.provider)) { skipped.push({ entry_id: h.id, tag, reason: 'provider-unavailable', provider: r.provider }); continue; }
      const key = JSON.stringify([r.provider, r.model, r.options ?? []]);
      if (targets.has(key)) targets.get(key).tags.push(tag); else targets.set(key, { tags: [tag], r });
    }
    for (const { tags, r } of targets.values()) {
      const message = [
        'HOTL 문서 리뷰 요청입니다. 아래 문서의 대상 구간을 코멘트의 관점에서 검토해 주세요.',
        '',
        `- 문서: ${abs}`,
        `- 문서 ID: ${p.front.id}`,
        `- Review Log 항목: ${h.id} (comment_key ${root.comment_key})`,
        `- 대상 구간: ${h.target}`,
        `- 대상 원문: ${h.quote === 'none' ? '(없음)' : h.quote}`,
        '- 원문 코멘트:',
        ...h.comment.split('\n').map((l) => (l ? `  ${l}` : '')),
        '',
        `${FANOUT_RULE}.`,
        '문서 파일과 `## Review Log` 는 직접 고치지 마세요. 판단(반영 제안·보류·반대)과 근거, 제안 문안을 답변 본문으로만 돌려주면 부모 스레드가 `hotl-review apply-result` 로 같은 Review Log 에 합칩니다.',
      ].join('\n');
      launches.push({
        tool: 't3_thread_launch',
        entry_id: h.id,
        comment_key: root.comment_key,
        tags,
        args: {
          title: `HOTL 리뷰 ${h.id} ${tags[0]}`,
          message,
          modelSelection: { provider: r.provider, model: r.model, ...(r.options ? { options: r.options } : {}) },
          clientRequestId: `hotl-${p.front.id}-${h.id}-${r.provider}-${r.model}`,
        },
        merge: ['apply-result', '--doc', abs, '--comment-key', root.comment_key, '--decision', 'fanout', '--status', 'fanout-merged', '--reviewer', tags[0], '--thread', '<스레드 link>', '--result-file', '<결과 파일 또는 ->'],
      });
    }
  }
  return { ok: true, dry_run: true, doc: docPath, hotl_id: p.front.id, availability_checked: available !== null, launches, skipped };
}

// ---------- 훅용 점검 (설치는 사용자가 한다. hooks/README.md) ----------

export function hookCheck({ dir, base, input = {} }) {
  if (input.stop_hook_active) return { exit: 0, message: '' };
  const target = dir ?? path.join(input.cwd ?? process.cwd(), 'docs', 'reviews');
  if (!fs.existsSync(target)) return { exit: 0, message: '' };
  const r = verifyDir(target, base !== undefined ? { base } : {});
  if (r.ok) return { exit: 0, message: '' };
  const lines = [`HOTL 리뷰 문서가 검증을 통과하지 못했습니다(${target}).`];
  for (const d of r.docs.filter((x) => !x.ok)) for (const e of d.errors) lines.push(`- ${path.basename(d.doc)}: [${e.code}] ${e.message}`);
  lines.push(`끝내기 전에: callout 이 남았으면 \`node ${SELF} ingest --doc <문서> --from-doc\`, 그다음 \`node ${SELF} verify --dir ${target}\` 가 통과해야 합니다. Review Log 를 손으로 고치지 마세요.`);
  return { exit: 2, message: lines.join('\n') };
}

// ---------- CLI ----------

const COMMANDS = {
  init: { title: 1, slug: 1, dir: 1, vault: 1, now: 1 },
  append: { doc: 1, 'from-json': 1, now: 1 },
  ingest: { doc: 1, 'from-json': 1, 'from-doc': 0, now: 1 },
  verify: { doc: 1, dir: 1, base: 1 },
  'fanout-plan': { doc: 1, fanout: 1, available: 1 },
  'apply-result': { doc: 1, 'comment-key': 1, decision: 1, result: 1, 'result-file': 1, status: 1, reviewer: 1, thread: 1, now: 1 },
  'hook-check': { dir: 1, base: 1 },
};
const HELP = `hotl-review <명령> [옵션]

  init          --title <제목> --slug <slug> [--dir <루트> | --vault <vault 루트>] [--now <RFC3339>]
  append        --doc <문서> --from-json <파일|-> [--now]
  ingest        --doc <문서> [--from-json <파일|-> | --from-doc] [--now]   (기본 --from-doc)
  verify        --doc <문서> | --dir <디렉터리> [--base <git ref>]
  apply-result  --doc <문서> --comment-key <sha256:…|RL-…> --decision <applied|deferred|rejected|noted|fanout>
                (--result <글> | --result-file <파일|->) [--status] [--reviewer] [--thread] [--now]
  fanout-plan   --doc <문서> [--fanout @태그,…] [--available provider,…]   (실행하지 않는 launch JSON)
  hook-check    [--dir <디렉터리>] [--base <git ref>]   (훅 초안용. 실패 시 exit 2)

exit 0 성공(이미 있는 코멘트는 "appended": false), 1 검증 실패, 2 사용법·입력 오류`;

function parseArgs(cmd, argv) {
  const spec = COMMANDS[cmd];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : usage(`알 수 없는 인자: ${argv[i]}`);
    if (!Object.hasOwn(spec, name)) usage(`${cmd} 에 없는 옵션: --${name}`);
    if (Object.hasOwn(o, name)) usage(`--${name} 이 두 번 나옵니다`);
    if (spec[name] === 0) o[name] = true;
    else { if (i + 1 >= argv.length) usage(`--${name} 에 값이 없습니다`); o[name] = argv[++i]; }
  }
  return o;
}
const readSource = (src) => (src === '-' ? fs.readFileSync(0, 'utf8') : isFile(src) ? fs.readFileSync(src, 'utf8') : usage(`파일이 없습니다: ${src}`));
const need = (o, name) => o[name] ?? usage(`--${name} 이 필요합니다`);
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const printFailures = (docs) => { for (const d of docs) for (const e of d.errors) process.stderr.write(`✗ ${d.doc}: [${e.code}] ${e.message}\n`); };

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === 'help') { process.stdout.write(HELP + '\n'); return cmd ? 0 : 2; }
  if (!Object.hasOwn(COMMANDS, cmd)) usage(`알 수 없는 명령: ${cmd}\n\n${HELP}`);
  const o = parseArgs(cmd, rest);
  const now = Object.hasOwn(COMMANDS[cmd], 'now') ? parseNow(o.now) : undefined;
  const out = (v) => process.stdout.write(JSON.stringify(v, null, 2) + '\n');
  if (cmd === 'init') return out(initDoc({ ...o, now })), 0;
  if (cmd === 'append') return out(appendJson(need(o, 'doc'), readSource(need(o, 'from-json')), now)), 0;
  if (cmd === 'ingest') {
    if (o['from-json'] !== undefined && o['from-doc']) usage('--from-json 과 --from-doc 은 한 번에 하나만 씁니다');
    return out(o['from-json'] !== undefined ? appendJson(need(o, 'doc'), readSource(o['from-json']), now) : ingestDoc(need(o, 'doc'), now)), 0;
  }
  if (cmd === 'apply-result') {
    if (o.result !== undefined && o['result-file'] !== undefined) usage('--result 와 --result-file 은 하나만 씁니다');
    const result = o['result-file'] !== undefined ? readSource(o['result-file']) : o.result;
    return out(applyResult(need(o, 'doc'), { commentKey: o['comment-key'], decision: o.decision, status: o.status, result, reviewer: o.reviewer, thread: o.thread }, now)), 0;
  }
  if (cmd === 'verify') {
    if ((o.doc === undefined) === (o.dir === undefined)) usage('verify 에는 --doc 또는 --dir 중 하나가 필요합니다');
    const opts = o.base !== undefined ? { base: o.base } : {};
    const r = o.doc !== undefined ? verifyDoc(o.doc, opts) : verifyDir(o.dir, opts);
    out(r);
    if (!r.ok) printFailures(r.docs ?? [r]);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'fanout-plan') {
    const forced = o.fanout !== undefined ? list(o.fanout).map((t) => (t.startsWith('@') ? t : '@' + t).toLowerCase()) : [];
    return out(fanoutPlan(need(o, 'doc'), { forced, available: o.available !== undefined ? list(o.available) : null })), 0;
  }
  if (cmd === 'hook-check') {
    let input = {};
    if (!process.stdin.isTTY) { try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}') ?? {}; } catch { input = {}; } }
    try {
      const r = hookCheck({ dir: o.dir, base: o.base, input });
      if (r.message) process.stderr.write(r.message + '\n');
      return r.exit;
    } catch (err) {
      process.stderr.write(`HOTL 리뷰 문서를 점검하지 못했습니다: ${err.message}\n`);
      return 2;
    }
  }
  return 2;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof HotlError)) { process.stderr.write(`hotl-review: [internal] ${err.stack ?? err}\n`); process.exitCode = 1; }
    else if (err instanceof VerifyFailure) printFailures([{ doc: err.doc, errors: err.errors }]);
    else process.stderr.write(`hotl-review: [${err.code}] ${err.message}\n`);
    if (err instanceof HotlError) process.exitCode = err.exit;
  }
}
