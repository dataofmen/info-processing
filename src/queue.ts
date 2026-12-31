import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, kpath } from './config.ts';
import { assertPublicUrl } from './url-guard.ts';
import { ensureDir, makeId, normalizeUrl, hash, now, platformOf, readDoc, readJson, walk, writeJson } from './util.ts';

export type Status = 'queued' | 'captured' | 'triaged' | 'reduced' | 'done' | 'failed' | 'waiting';
export const STATUS_LABEL: Record<Status, string> = {
  queued: '대기',
  captured: '수집됨',
  triaged: '분류됨',
  reduced: '증류됨',
  done: '완료',
  failed: '실패',
  waiting: '보류',
};
export const statusLabel = (s: string): string => STATUS_LABEL[s as Status] ?? s;
export type Tier = 'deep' | 'light' | 'archive';

export type Item = {
  id: string;
  /** 중복 판정용으로 정규화한 주소. 접속에는 fetchUrl()을 쓴다 */
  url: string;
  /** 사용자가 준 주소. url과 다를 때만 적는다 */
  fetch_url?: string;
  platform: string;
  status: Status;
  force_deep?: boolean;
  memo?: string;
  origin: 'mcp' | 'cli' | 'web' | 'telegram';
  file?: string; // 업로드된 파일(PDF·Web Clipper md·html)
  tier?: Tier;
  raw?: string;
  title?: string;
  attempts: number;
  /** 이름 확인(DNS)에 연달아 실패한 횟수. 추출 실패(attempts)와 따로 센다 */
  dns_failures?: number;
  error?: string;
  /** 이 글이 모델 연결 문제로 기다린다는 알림을 보냈는가. 보내지 못했으면 다음 실행에서 다시 알린다 */
  outage_alerted?: boolean;
  waiting_stage?: Status;
  /** 증류 결과를 커밋하기 직전의 knowledge 커밋. 커밋한 뒤 상태를 적기 전에 꺼졌는지 알아보는 데 쓴다 */
  reduce_base?: string;
  /** 관계 제안(D23): 깊게 증류한 뒤 pending, 주제에 엮인 다음 실행에서 제안하고 done. 이 필드가 없는 예전 항목은 제안하지 않는다 */
  relations?: 'pending' | 'done' | 'failed';
  created_at: string;
  updated_at: string;
};

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const isSafeId = (id: string) => SAFE_ID_RE.test(id);
const isItem = (x: unknown): x is Item =>
  !!x &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  typeof (x as Item).id === 'string' &&
  typeof (x as Item).url === 'string' &&
  typeof (x as Item).status === 'string' &&
  typeof (x as Item).created_at === 'string';

const file = (id: string) => {
  if (!isSafeId(id)) throw new Error('잘못된 대기열 ID');
  return path.join(config.queueDir, `${id}.json`);
};

export function all(): Item[] {
  ensureDir(config.queueDir);
  return fs
    .readdirSync(config.queueDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson<unknown>(path.join(config.queueDir, f), null))
    .filter(isItem)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export const get = (id: string): Item | null => {
  if (!isSafeId(id)) return null;
  const it = readJson<unknown>(file(id), null);
  return isItem(it) ? it : restoreFromRaw(id);
};

// ---------- 저장소(raw/)에만 있는 글 ----------
// 대기열 없이 저장소만 옮긴 기기에는 예전 원문의 대기열 항목이 없다. 중복 판정과 '깊게로 올리기'가 되도록 원문에서 되살린다
const RAW_EXT = '.raw.md';
const rawPath = (id: string) => path.join('raw', id.slice(0, 4), id.slice(4, 6), `${id}${RAW_EXT}`);

const sourceKey = (source: unknown): string => {
  try {
    return normalizeUrl(String(source));
  } catch {
    return String(source || '');
  }
};

/** 원문은 바뀌지 않으므로 한 번 읽은 주소는 다시 읽지 않는다(파일 경로 → 정규화한 source) */
const rawSources = new Map<string, string>();

/** id 순서. 다시 수집한 글의 번호는 숫자로 견준다(-10이 -9보다 새것) */
const idOrder = new Intl.Collator('en', { numeric: true }).compare;

/** 저장소의 원문 중 match에 맞는 가장 최근 글의 id */
function findRawId(match: (source: string, id: string) => boolean): string | undefined {
  let found: string | undefined;
  for (const f of walk(kpath('raw'), RAW_EXT)) {
    let source = rawSources.get(f);
    if (source === undefined) rawSources.set(f, (source = sourceKey(readDoc(f).data.source)));
    const id = path.basename(f, RAW_EXT);
    if (isSafeId(id) && match(source, id) && (!found || idOrder(id, found) > 0)) found = id;
  }
  return found;
}

/** 원문과 출처 노트로 대기열 항목을 되살린다(저장은 부르는 쪽에서). 원문이 없으면 null. 출처 노트가 없으면 보관만 한 글이다 */
function restoreFromRaw(id: string): Item | null {
  const raw = rawPath(id);
  if (!fs.existsSync(kpath(raw))) return null;
  const d = readDoc(kpath(raw)).data;
  if (d.id !== id || !d.source) return null;
  const note = kpath('notes', 'sources', `${id}.md`);
  const tier = fs.existsSync(note) ? readDoc(note).data.tier : 'archive';
  const at = String(d.captured || now());
  const url = sourceKey(d.source);
  return {
    id,
    url,
    // 정규화하면 다른 글이 될 수 있는 주소는 원래 꼴도 남긴다. 다시 수집할 때 그 주소로 연다
    fetch_url: String(d.source) !== url && URL.canParse(String(d.source)) ? String(d.source) : undefined,
    platform: String(d.platform || 'web'),
    status: 'done',
    memo: d.memo ? String(d.memo) : undefined,
    origin: 'cli',
    tier: ['deep', 'light', 'archive'].includes(tier) ? tier : 'light',
    raw,
    title: d.title ? String(d.title) : undefined,
    attempts: 1,
    created_at: at,
    updated_at: at,
  };
}

/** 대기열은 원문이 있다고 하는데 파일이 지워졌는가. raw/ 폴더 자체가 없으면(저장소를 아직 안 옮김) 지워진 것으로 보지 않는다. 삭제를 커밋하지 않았으면 다음 단계가 되살리므로 역시 아니다 */
export const rawMissing = (item: Item) =>
  !!item.raw && fs.existsSync(kpath('raw')) && !fs.existsSync(kpath(item.raw)) && spawnSync('git', ['cat-file', '-e', `HEAD:${item.raw}`], { cwd: config.knowledgeDir, stdio: 'ignore' }).status !== 0;

/** 웹 글인데 본문을 거의 못 받은 채 처리가 끝났는가. X·Threads는 원래 짧은 글이 많아 보지 않는다 */
const capturedPoorly = (item: Item) =>
  item.platform === 'web' && item.status === 'done' && !!item.raw && fs.existsSync(kpath(item.raw)) && readDoc(kpath(item.raw)).data.quality === 'partial';

/** 원문은 고치지 않으므로 다시 수집한 글은 새 id로 저장한다 */
function freshId(base: string): string {
  let id = base;
  for (let n = 2; fs.existsSync(file(id)) || fs.existsSync(kpath(rawPath(id))); n++) id = `${base}-${n}`;
  return id;
}

/**
 * 원문이 지워진 항목을 처음부터 다시 수집할 항목을 돌려준다(저장은 부른 쪽이 한다). 노트가 남아 있으면 새 id로 수집한다:
 * 같은 id로 받으면 옛 노트의 인용이 새 원문과 어긋나 verify에 걸리고, 옛 노트를 지우거나 바꿔야 한다.
 */
export function recapture(item: Item, forceDeep?: boolean): Item {
  const fresh = { status: 'queued', force_deep: !!(forceDeep || item.force_deep), tier: undefined, raw: undefined, relations: undefined, reduce_base: undefined, attempts: 0, dns_failures: undefined, error: undefined, outage_alerted: undefined, waiting_stage: undefined } satisfies Partial<Item>;
  if (!fs.existsSync(kpath('notes', 'sources', `${item.id}.md`))) return Object.assign(item, fresh);
  if (item.status !== 'done') update(item.id, { status: 'done', error: undefined, outage_alerted: undefined, waiting_stage: undefined });
  const t = now();
  const { url, fetch_url, platform, memo, origin, file } = item;
  return { id: freshId(item.id.replace(/(-[0-9a-f]{6,})-\d+$/, '$1')), url, fetch_url, platform, memo, origin, file, created_at: t, updated_at: t, ...fresh };
}

export function save(item: Item) {
  item.updated_at = now();
  writeJson(file(item.id), item);
  return item;
}

/**
 * 파일을 다시 읽어 patch의 필드만 바꾼다. 단계는 오래 걸리므로 들고 있던 객체를 save하면
 * 그 사이 사람이 붙인 '!'(force_deep·tier)와 메모가 지워진다. 고친 뒤의 최신 항목을 돌려준다.
 */
export function update(id: string, patch: Partial<Item>): Item {
  const cur = get(id);
  if (!cur) throw new Error(`대기열에 없는 항목: ${id}`);
  return save(Object.assign(cur, patch));
}

/** 접속할 주소. 네이버 블로그의 PC 화면은 본문이 iframe 안에 있어 모바일 주소로 연다 */
export function fetchUrl(item: Item): string {
  const u = new URL(item.fetch_url || item.url);
  if (/^(www\.)?blog\.naver\.com$/.test(u.hostname)) u.hostname = 'm.blog.naver.com';
  return u.toString();
}

export function findByUrl(url: string): Item | undefined {
  return findByKey(normalizeUrl(url), null);
}

/** 대기열에서 찾고, 없으면 저장소의 원문에서 찾는다. id 끝은 수집할 때 쓴 주소의 해시다(원문의 source가 다른 주소로 적혀도 맞는다) */
function findByKey(key: string, prefix: string | null): Item | undefined {
  const items = all();
  const queued = items.findLast((i) => (prefix ? i.url.startsWith(prefix) : i.url === key)); // 다시 수집한 글이면 새것
  if (queued) return queued;
  const id = findRawId((source, id) => (prefix ? source.startsWith(prefix) : source === key || id.replace(/(-[0-9a-f]{6,})-\d+$/, '$1').endsWith(`-${hash(key)}`)));
  return id ? (get(id) ?? undefined) : undefined;
}

/** requeued: 원문 없이 실패했던 글을 다시 수집한다. memo: 이미 있는 글에 붙인 메모를 저장했는지 */
export type EnqueueResult = { item: Item; duplicate: boolean; promoted?: boolean; requeued?: boolean; memo?: 'added' | 'ignored' };

/** 이미 있는 글에 메모를 붙여 보냈을 때 덧붙일 안내. 없으면 빈 문자열 */
export const memoNote = (r: EnqueueResult): string =>
  r.memo === 'added' ? '메모를 추가했습니다' : r.memo === 'ignored' ? '이미 처리 중이거나 처리한 글이라 메모는 반영하지 않았습니다' : '';

const mergeMemo = (old: string | undefined, add: string | undefined) => (!add || old?.includes(add) ? old : old ? `${old} / ${add}` : add);

const listeners = new Set<() => void>();
/** 같은 프로세스(serve)에서 새 항목이 들어오면 바로 수집을 깨운다 */
export const onEnqueue = (fn: () => void) => void listeners.add(fn);
const notifyEnqueued = () => listeners.forEach((fn) => fn());

/** 업로드 파일은 이름이 아니라 내용으로 중복을 판정한다(paper.pdf가 여러 개일 수 있다) */
const fileHash = (file: string) => `file://${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16)}/`;

export function enqueue(input: { url?: string; file?: string; name?: string; memo?: string; forceDeep?: boolean; origin: Item['origin'] }): EnqueueResult {
  if (input.url) assertPublicUrl(input.url);
  const prefix = input.url ? null : fileHash(input.file!);
  const key = input.url ? normalizeUrl(input.url) : `${prefix}${input.name || path.basename(input.file!)}`;
  const given = input.url ? new URL(input.url.trim()).toString() : undefined;
  const fetch_url = given !== key ? given : undefined;
  const existing = findByKey(key, prefix);
  const again = !!existing && !!input.url && capturedPoorly(existing);
  if (existing && !again) {
    const failedCapture = existing.status === 'failed' && !existing.raw;
    if (failedCapture) existing.fetch_url = fetch_url; // 다른 형태의 주소로 다시 보냈을 수 있다
    if (rawMissing(existing) || (failedCapture && (!input.forceDeep || input.file))) {
      const item = recapture(existing, input.forceDeep);
      item.fetch_url = fetch_url;
      item.memo = mergeMemo(item.memo, input.memo);
      if (input.file) item.file = input.file;
      save(item);
      notifyEnqueued();
      return { item, duplicate: false, requeued: true };
    }
    if (input.forceDeep && !(existing.status === 'queued' && existing.force_deep) && (existing.tier !== 'deep' || existing.status === 'failed')) {
      existing.force_deep = true;
      existing.tier = 'deep';
      if (existing.status === 'failed') {
        existing.status = existing.raw ? 'triaged' : 'queued';
        if (!existing.raw) Object.assign(existing, { attempts: 0, dns_failures: undefined });
        existing.error = existing.outage_alerted = undefined;
        existing.waiting_stage = undefined;
      } else if (['done', 'reduced', 'triaged'].includes(existing.status) || (existing.status === 'waiting' && existing.raw)) {
        existing.status = 'triaged';
        existing.error = existing.outage_alerted = undefined;
        existing.waiting_stage = undefined;
      }
      existing.memo = mergeMemo(existing.memo, input.memo);
      save(existing);
      notifyEnqueued();
      return { item: existing, duplicate: true, promoted: true };
    }
    if (input.memo) {
      // 메모는 증류할 때 쓴다. 분류까지 끝난 글은 지금 증류 중일 수 있어 받지 않는다
      const pending = ['queued', 'captured', 'waiting'].includes(existing.status);
      if (pending) save(Object.assign(existing, { memo: mergeMemo(existing.memo, input.memo) }));
      else if (!fs.existsSync(file(existing.id))) save(existing);
      return { item: existing, duplicate: true, memo: pending ? 'added' : 'ignored' };
    }
    // 원문에서 되살린 항목이면 대기열에 남겨 다음부터 바로 찾는다
    if (!fs.existsSync(file(existing.id))) save(existing);
    return { item: existing, duplicate: true };
  }
  const platform = input.url ? platformOf(key) : /\.pdf$/i.test(key) ? 'pdf' : 'clip';
  const t = now();
  const item: Item = {
    id: again ? freshId(makeId(key, platform)) : makeId(key, platform),
    url: key,
    fetch_url,
    platform,
    status: 'queued',
    force_deep: !!input.forceDeep,
    memo: input.memo,
    origin: input.origin,
    file: input.file,
    attempts: 0,
    created_at: t,
    updated_at: t,
  };
  save(item);
  notifyEnqueued();
  return again ? { item, duplicate: false, requeued: true } : { item, duplicate: false };
}

/**
 * 보관만·가볍게 등급을 깊게로 올린다. 원문이 있어야 하고(수집 전이면 증류할 것이 없다),
 * 이미 깊게면 다시 증류하지 않는다(원자 노트가 중복으로 생긴다).
 */
export function promote(id: string): { ok: boolean; message: string; item?: Item } {
  const it = get(id);
  if (!it) return { ok: false, message: `없음: ${id}` };
  if (!it.raw) return { ok: false, message: `아직 수집 전입니다(${it.status}). 수집이 끝난 뒤 다시 올려 주세요: ${id}`, item: it };
  if (rawMissing(it)) {
    const newest = findByKey(it.url, null); // 이미 새 id로 다시 수집했으면 그 글을 올린다
    if (newest && newest.id !== it.id) return promote(newest.id);
    if (it.url.startsWith('file:') && !(it.file && fs.existsSync(it.file))) return { ok: false, message: `원문이 지워졌고 올렸던 파일도 없습니다. 파일을 다시 올려 주세요: ${id}`, item: it };
    const item = save(recapture(it, true));
    notifyEnqueued();
    return { ok: true, message: `원문이 지워져 있어 다시 수집합니다: ${item.id} (수집 뒤 깊게 증류)`, item };
  }
  if (it.tier === 'deep') return { ok: false, message: `이미 깊게 등급입니다: ${id}`, item: it };
  Object.assign(it, { tier: 'deep', force_deep: true, status: 'triaged', waiting_stage: undefined, error: undefined, outage_alerted: undefined });
  save(it);
  return { ok: true, message: `깊게로 올림: ${id} (다음 처리 때 증류)`, item: it };
}

export function counts() {
  const c: Record<string, number> = {};
  for (const i of all()) c[i.status] = (c[i.status] || 0) + 1;
  return c;
}
