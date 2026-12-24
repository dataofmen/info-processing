import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { assertPublicUrl } from './url-guard.ts';
import { ensureDir, makeId, normalizeUrl, now, platformOf, readJson, writeJson } from './util.ts';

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
  url: string;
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
  error?: string;
  waiting_stage?: Status;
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
  return isItem(it) ? it : null;
};

export function save(item: Item) {
  item.updated_at = now();
  writeJson(file(item.id), item);
  return item;
}

export function findByUrl(url: string): Item | undefined {
  const n = normalizeUrl(url);
  return all().find((i) => i.url === n);
}

export type EnqueueResult = { item: Item; duplicate: boolean; promoted?: boolean };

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
  const existing = all().find((i) => (prefix ? i.url.startsWith(prefix) : i.url === key));
  if (existing) {
    if (input.forceDeep && !(existing.status === 'queued' && existing.force_deep) && (existing.tier !== 'deep' || existing.status === 'failed')) {
      existing.force_deep = true;
      existing.tier = 'deep';
      if (existing.status === 'failed') {
        existing.status = existing.raw ? 'triaged' : 'queued';
        if (!existing.raw) existing.attempts = 0;
        existing.error = undefined;
        existing.waiting_stage = undefined;
      } else if (['done', 'reduced', 'triaged'].includes(existing.status) || (existing.status === 'waiting' && existing.raw)) {
        existing.status = 'triaged';
        existing.error = undefined;
        existing.waiting_stage = undefined;
      }
      if (input.memo) existing.memo = input.memo;
      save(existing);
      notifyEnqueued();
      return { item: existing, duplicate: true, promoted: true };
    }
    return { item: existing, duplicate: true };
  }
  const platform = input.url ? platformOf(key) : /\.pdf$/i.test(key) ? 'pdf' : 'clip';
  const t = now();
  const item: Item = {
    id: makeId(key, platform),
    url: key,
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
  return { item, duplicate: false };
}

/**
 * 보관만·가볍게 등급을 깊게로 올린다. 원문이 있어야 하고(수집 전이면 증류할 것이 없다),
 * 이미 깊게면 다시 증류하지 않는다(원자 노트가 중복으로 생긴다).
 */
export function promote(id: string): { ok: boolean; message: string; item?: Item } {
  const it = get(id);
  if (!it) return { ok: false, message: `없음: ${id}` };
  if (!it.raw) return { ok: false, message: `아직 수집 전입니다(${it.status}). 수집이 끝난 뒤 다시 올려 주세요: ${id}`, item: it };
  if (it.tier === 'deep') return { ok: false, message: `이미 깊게 등급입니다: ${id}`, item: it };
  Object.assign(it, { tier: 'deep', force_deep: true, status: 'triaged', waiting_stage: undefined, error: undefined });
  save(it);
  return { ok: true, message: `깊게로 올림: ${id} (다음 처리 때 증류)`, item: it };
}

export function counts() {
  const c: Record<string, number> = {};
  for (const i of all()) c[i.status] = (c[i.status] || 0) + 1;
  return c;
}
