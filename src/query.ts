import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { embed } from './llm/runners.ts';

let db: DatabaseSync | null = null;
let mtime = 0;
let dbPath = '';

/** 색인이 다시 만들어지면 자동으로 새 파일을 연다 */
export function idx(): DatabaseSync {
  const m = fs.existsSync(config.indexDb) ? fs.statSync(config.indexDb).mtimeMs : 0;
  if (!db || m !== mtime || dbPath !== config.indexDb) {
    db?.close();
    db = null;
    mtime = 0;
    dbPath = '';
    if (!m) throw new Error('색인 없음: npm run cli -- index 를 먼저 실행하세요');
    db = new DatabaseSync(config.indexDb, { readOnly: true });
    mtime = m;
    dbPath = config.indexDb;
  }
  return db;
}

/** relevance: 이 결과가 질문과 얼마나 가까운가(relevanceOf). sim: 질문과의 의미 유사도(원문 raw는 임베딩하지 않아 없다) */
export type Hit = { path: string; name: string; type: string; title: string; summary: string; snippet?: string; score: number; created: string; platform?: string; tier?: string; sim?: number; relevance?: '높음' | '보통' | '낮음' };

/** index.db의 임베딩 BLOB(Float32) → 벡터. 정렬된 버퍼가 필요해 복사한다 */
const vec = (blob: Uint8Array) => new Float32Array(Uint8Array.from(blob).buffer);

const COLS = 'd.path, d.name, d.type, d.title, d.summary, d.created, d.platform, d.tier';

function snippetOf(body: string, q: string) {
  const i = body.toLowerCase().indexOf(q.toLowerCase());
  const s = Math.max(0, i - 60);
  return i < 0 ? body.replace(/^---[\s\S]*?---/, '').replace(/[#>*\-\n]+/g, ' ').slice(0, 160) : (s ? '…' : '') + body.slice(s, i + q.length + 100).replace(/\n+/g, ' ');
}

const escLike = (t: string) => t.replace(/[\\%_]/g, '\\$&');

/** 낱말 앞뒤의 문장부호. %·$·#처럼 뜻이 있는 기호는 남긴다 */
const EDGE = /^["'“”‘’「」『』《》〈〉()[\]{}<>]+|["'“”‘’「」『』《》〈〉()[\]{}<>?!.,;:…~·、。]+$/g;
/** 낱말 끝에 붙은 조사와 "하다" 활용. 떼고도 두 글자 이상 남을 때만 뗀다 */
const TAIL = /(이란|이라는|으로는|에서는|으로|에서|에게|한테|까지|부터|처럼|보다|하는|하기|하려면|하면|하나|하지|은|는|이|가|을|를|의|에|로|와|과|도|만|란)$/;
/** 질문에 흔히 붙어 글을 가려내지 못하는 말 */
const COMMON = new Set('어떻게 어떤 어디 어디에 어디까지 언제 얼마 얼마나 얼마야 왜 뭐 뭐야 뭔가 뭔가요 무엇 무엇인가 무엇인가요 누가 몇 지금 정말 방법 이유 법 수 것 할 하는 되나 되나요 되는 돼 있나 있나요 있을까 있어 해 해야 하나 하나요 줘 줘야 알려줘 알려 대해 대한 관련 the a an of to in on for and or is are do does how what why when which with'.split(' '));

/** "버려야·맡기지·쓰나요"처럼 활용한 동사나 "전에·보면"처럼 한 글자에 어미가 붙은 말. 글을 가려내는 힘이 약해 무게를 줄인다 */
const WEAK = /(야|나|까|요|게|려|는|[기하]지)$|^.(에|을|를|은|면|로)$/;
/** 일부 낱말만 맞은 글은 순위를 이만큼 뒤에서 시작한다. 뜻이 가장 가까운 몇 건보다 앞서지 않게 */
const PARTIAL_LAG = 5;

const termsOf = (q: string) => q.trim().split(/\s+/).map((t) => t.replace(EDGE, '') || t).filter(Boolean).slice(0, 12);

function coreTerms(terms: string[]) {
  const cut = terms.filter((t) => !COMMON.has(t.toLowerCase())).map((t) => {
    const stem = /[가-힣]$/.test(t) ? t.replace(TAIL, '') : t;
    return [...stem].length >= 2 ? stem : t;
  });
  return [...new Set(cut)].filter((t) => [...t].length >= 2 && !COMMON.has(t.toLowerCase()));
}

/** 모든 낱말이 든 글(all)을 앞에 두고, limit에 못 미치면 핵심 낱말 일부가 든 글로 채운다 */
function keyword(q: string, types: string[] | undefined, limit: number): (Hit & { all: boolean })[] {
  const d = idx();
  const tf = types?.length ? `AND d.type IN (${types.map(() => '?').join(',')})` : '';
  const terms = termsOf(q);
  if (!terms.length) return [];
  const runLike = () => {
    const where = terms.map(() => "(d.title LIKE ? ESCAPE '\\' OR d.body LIKE ? ESCAPE '\\')").join(' AND ');
    const args = terms.flatMap((t) => {
      const pat = `%${escLike(t)}%`;
      return [pat, pat];
    });
    return d.prepare(`SELECT ${COLS}, d.body, 0 s FROM docs d WHERE ${where} ${tf} ORDER BY (d.title LIKE ? ESCAPE '\\') DESC, d.created DESC LIMIT ?`).all(...args, ...(types || []), `%${escLike(terms[0])}%`, limit) as any[];
  };
  let rows: any[] = [];
  if (terms.every((t) => [...t].length >= 3)) {
    const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
    try {
      rows = d.prepare(`SELECT ${COLS}, d.body, bm25(fts, 5.0, 1.0) s FROM fts JOIN docs d ON d.path = fts.path WHERE fts MATCH ? ${tf} ORDER BY s LIMIT ?`).all(match, ...(types || []), limit) as any[];
    } catch {
      rows = runLike();
    }
  } else {
    rows = runLike();
  }
  rows = rows.map((r) => ({ ...r, term: terms[0], all: true }));
  if (rows.length < limit) rows.push(...someTerms(terms, types, limit - rows.length, new Set(rows.map((r) => r.path))));
  return rows.map(({ body, term, s, ...r }, i) => ({ ...r, snippet: snippetOf(body, term), score: 1 / (60 + i + (r.all ? 0 : PARTIAL_LAG)) }));
}

/**
 * 문장으로 물었을 때: 조사·흔한 말을 덜어 낸 낱말 가운데 일부가 든 글을 bm25 순으로 찾는다.
 * trigram 색인은 두 글자 낱말(환율·토큰)을 찾지 못하므로 bm25를 여기서 직접 센다(제목 가중치 5, FTS5와 같은 식).
 * 낱말의 첫머리에서 맞은 것만 센다("사도"가 "조사도"에 걸리지 않게).
 * 흔한 낱말 하나만 겹친 글이 섞이지 않게, 저장소에 있는 낱말들의 무게(idf) 합에서 절반 이상이 맞아야 한다.
 * 짧은 낱말은 다른 뜻으로 걸리기 쉬워("사도"→성경의 사도) 네 글자를 기준으로 무게를 줄인다.
 */
function someTerms(terms: string[], types: string[] | undefined, limit: number, skip: Set<string>): any[] {
  const core = coreTerms(terms);
  if (!core.length || (terms.length === 1 && core[0] === terms[0])) return [];
  const d = idx();
  const { n, avg } = d.prepare('SELECT count(*) n, avg(length(body)) avg FROM docs').get() as any;
  // 고른 종류만 읽는다. 본문이 긴 원문까지 읽어 점수를 매기면 그동안 다른 요청이 멈춘다
  const only = types?.length ? ` AND type IN (${types.map(() => '?').join(',')})` : '';
  const find = d.prepare(`SELECT path, title, body, length(body) len FROM docs WHERE (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')${only}`);
  const found = new Map<string, { s: number; weight: number; term: string; best: number }>();
  let total = 0;
  for (const term of core) {
    const pat = `%${escLike(term)}%`;
    const head = new RegExp(`(?<![\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'giu');
    const count = (text: string) => text.match(head)?.length ?? 0;
    const rows = (find.all(pat, pat, ...(types || [])) as any[]).map(({ title, body, ...r }) => ({ ...r, f: 5 * count(title) + count(body) })).filter((r) => r.f);
    if (!rows.length) continue;
    const idf = Math.log(1 + (n - rows.length + 0.5) / (rows.length + 0.5)) * Math.min(1, [...term].length / 4) * (WEAK.test(term) ? 0.3 : 1);
    total += idf;
    for (const r of rows) {
      const e = found.get(r.path) || { s: 0, weight: 0, term, best: 0 };
      e.s += (idf * r.f * 2.2) / (r.f + 1.2 * (0.25 + (0.75 * r.len) / (avg || 1)));
      e.weight += idf;
      if (idf > e.best) (e.best = idf), (e.term = term);
      found.set(r.path, e);
    }
  }
  const get = d.prepare(`SELECT ${COLS}, d.body FROM docs d WHERE d.path = ?`);
  return [...found]
    .filter(([p, e]) => !skip.has(p) && e.weight >= total / 2)
    .sort((a, b) => b[1].s - a[1].s)
    .slice(0, limit)
    .map(([p, e]) => ({ ...(get.get(p) as any), term: e.term, all: false }));
}

/** 화면과 AI가 기다리는 요청이라 짧게 끊는다(모델을 처음 올리는 데 약 2초). 색인할 때의 embed에는 이 제한을 두지 않는다 */
const EMBED_WAIT_MS = 5000;

/** 유사도가 높은 순서의 모든 문서. 의미 검색을 못 했으면 그 이유를 off로 돌려준다 */
async function semantic(q: string, types: string[] | undefined): Promise<{ hits: (Hit & { sim: number })[]; off?: string }> {
  if (types?.length && types.every((t) => t === 'raw')) return { hits: [] }; // 원문은 임베딩하지 않는다
  const d = idx();
  const has = d.prepare("SELECT 1 FROM sqlite_master WHERE name='emb'").get() && d.prepare('SELECT 1 FROM emb LIMIT 1').get();
  if (!has) return { hits: [], off: '색인에 의미 검색용 자료가 없습니다' };
  const qv = (await embed([q], EMBED_WAIT_MS))?.[0];
  if (!qv) return { hits: [], off: `의미 검색 서버(Ollama)가 꺼져 있거나 ${EMBED_WAIT_MS / 1000}초 안에 답하지 않았습니다` };
  const rows = idx().prepare(`SELECT e.v, ${COLS} FROM emb e JOIN docs d ON d.path = e.path`).all() as any[];
  const qn = Math.hypot(...qv);
  if (!qn) return { hits: [] };
  const hits = rows
    .filter((r) => !types?.length || types.includes(r.type))
    .map(({ v: blob, ...r }) => {
      const v = vec(blob);
      if (v.length !== qv.length) return { ...r, sim: 0 };
      let dot = 0, n = 0;
      for (let i = 0; i < v.length; i++) (dot += v[i] * qv[i]), (n += v[i] * v[i]);
      const denom = Math.sqrt(n) * qn;
      return { ...r, sim: denom > 0 ? dot / denom : 0 };
    })
    .sort((a, b) => b.sim - a.sim);
  return { hits };
}

/**
 * 결과를 자르지 않고 관련도로 알린다. 운영 색인에서 질문 90개의 1위 유사도를 재니(2026-12-31, bge-m3)
 * 저장소에 있는 주제 45개는 0.455~0.745, 없는 주제 45개는 0.333~0.551로 겹쳐서, 한 값으로 자르면 맞는 결과도 잃는다.
 * SIM_HIGH 이상은 없는 주제에서 나온 적이 없고, SIM_LOW 미만은 있는 주제의 1위에서 나온 적이 없는 값이다.
 * 물은 낱말이 다 든 글(all)은 높음이지만, 뜻이 멀면 다른 말의 일부에 걸린 것일 수 있어(RAG→storage) 보통으로 낮춘다.
 */
const SIM_HIGH = 0.56;
const SIM_LOW = 0.45;
const relevanceOf = (all: boolean, sim: number | undefined): Hit['relevance'] =>
  (all && (sim ?? 1) >= SIM_LOW) || (sim ?? 0) >= SIM_HIGH ? '높음' : all || sim === undefined || sim >= SIM_LOW ? '보통' : '낮음';

/** 출처 id 앞의 수집일(YYYYMMDD). 재증류는 노트의 created를 새로 찍으므로 "최근"은 이 날로 본다 */
const capturedOf = (data: string | null) => {
  try {
    const m = String(JSON.parse(data || '{}').sources?.[0] ?? '').match(/^(\d{4})(\d{2})(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z` : '';
  } catch {
    return '';
  }
};

/** 임베딩이 있는 원자 노트 전부(에포트 연결용, D27). created는 출처 수집일(없으면 노트 생성일). 임베딩 표가 없으면 빈 목록 */
export function claimVectors(): { path: string; name: string; title: string; created: string; v: Float32Array }[] {
  const d = idx();
  if (!d.prepare("SELECT 1 FROM sqlite_master WHERE name='emb'").get()) return [];
  const rows = d.prepare("SELECT d.path, d.name, d.title, d.created, d.data, e.v FROM emb e JOIN docs d ON d.path = e.path WHERE d.type = 'claim'").all() as any[];
  return rows.map(({ data, ...r }) => ({ ...r, created: capturedOf(data) || r.created, v: vec(r.v) }));
}

/** 전문 + 의미 검색을 순위 융합(RRF). notice는 의미 검색을 쓰지 못했을 때 사용자에게 보일 안내 */
export async function searchWithNotice(q: string, opts: { types?: string[]; limit?: number } = {}): Promise<{ hits: Hit[]; notice?: string }> {
  const clean = String(q ?? '').normalize('NFC').trim();
  if (!clean) return { hits: [] };
  const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit) || 20)));
  const a = keyword(clean, opts.types, limit * 2);
  const b = await semantic(clean, opts.types);
  const sims = new Map(b.hits.map((h) => [h.path, h.sim]));
  const m = new Map<string, Hit>();
  for (const { all, ...h } of a) {
    const sim = sims.get(h.path);
    m.set(h.path, { ...h, ...(sim === undefined ? {} : { sim }), relevance: relevanceOf(all, sim) });
  }
  b.hits.slice(0, limit * 2).forEach((h, i) => {
    const e = m.get(h.path);
    if (e) e.score += 1 / (60 + i);
    else m.set(h.path, { ...h, score: 1 / (60 + i), relevance: relevanceOf(false, h.sim) });
  });
  const hits = [...m.values()].sort((x, y) => y.score - x.score).slice(0, limit);
  return b.off ? { hits, notice: `${b.off}. 그래서 낱말이 들어 있는 글만 찾았습니다. 뜻은 비슷하지만 낱말이 다른 글은 빠졌을 수 있습니다.` } : { hits };
}

export const search = async (q: string, opts: { types?: string[]; limit?: number } = {}): Promise<Hit[]> => (await searchWithNotice(q, opts)).hits;

/** 이 태그가 실제로 붙은 문서(최근 순) */
export function tagged(tag: string, limit = 50, offset = 0): { total: number; rows: any[] } {
  const d = idx();
  const where = 'EXISTS (SELECT 1 FROM json_each(d.tags) t WHERE t.value = ?)';
  return {
    total: (d.prepare(`SELECT count(*) c FROM docs d WHERE ${where}`).get(tag) as any).c,
    rows: d.prepare(`SELECT ${COLS} FROM docs d WHERE ${where} ORDER BY d.created DESC, d.path LIMIT ? OFFSET ?`).all(tag, limit, offset) as any[],
  };
}

/** 경로나 이름으로 문서 하나. 한글이 자모로 풀린 이름(NFD, macOS 파일 이름)도 같은 이름으로 본다 */
export function getDoc(key: string) {
  const d = idx();
  const byPath = d.prepare('SELECT * FROM docs WHERE path = ?');
  const byName = d.prepare("SELECT * FROM docs WHERE name = ? ORDER BY CASE type WHEN 'raw' THEN 1 ELSE 0 END LIMIT 1");
  for (const k of new Set([key, key.normalize('NFC'), key.normalize('NFD')])) {
    const row = (byPath.get(k) || byName.get(k)) as any;
    if (row) return { ...row, data: JSON.parse(row.data), tags: JSON.parse(row.tags) };
  }
  return null;
}

/** 본문의 offset부터 max자. 잘렸으면 이어 읽을 next_offset을 준다. 이모지 한 글자가 둘로 갈리지 않게 처음과 끝을 맞춘다(offset은 실제로 읽은 자리) */
export function bodyPart(body: string, offset = 0, max = 30_000) {
  let from = Math.min(offset, body.length);
  if (/[\udc00-\udfff]/.test(body[from] ?? '') && /[\ud800-\udbff]/.test(body[from - 1] ?? '')) from--;
  let to = Math.min(from + max, body.length);
  const c = body.charCodeAt(to - 1);
  if (to < body.length && c >= 0xd800 && c <= 0xdbff) to += to - from > 1 ? -1 : 1;
  const truncated = to < body.length;
  return { body: body.slice(from, to), offset: from, total_chars: body.length, truncated, ...(truncated ? { next_offset: to } : {}) };
}

export function backlinks(path: string) {
  return idx().prepare(`SELECT DISTINCT ${COLS} FROM links l JOIN docs d ON d.path = l.src WHERE l.dst_path = ? ORDER BY d.type, d.title`).all(path) as any[];
}

export function outlinks(path: string) {
  return idx().prepare(`SELECT DISTINCT ${COLS} FROM links l JOIN docs d ON d.path = l.dst_path WHERE l.src = ?`).all(path) as any[];
}

/** 1~2단계 이웃 그래프 (raw 제외) */
export function neighborhood(path: string, depth = 2, max = 60) {
  const d = idx();
  const nodes = new Map<string, any>();
  const edges = new Set<string>();
  const nb = d.prepare(`SELECT src a, dst_path b FROM links WHERE (src = ? OR dst_path = ?) AND dst_path IS NOT NULL`);
  const info = d.prepare('SELECT path, name, type, title FROM docs WHERE path = ?');
  let frontier = [path];
  const add = (p: string) => {
    if (nodes.has(p) || nodes.size >= max) return false;
    const r = info.get(p) as any;
    if (!r || r.type === 'raw') return false;
    nodes.set(p, r);
    return true;
  };
  add(path);
  for (let k = 0; k < depth; k++) {
    const next: string[] = [];
    for (const p of frontier) {
      for (const e of nb.all(p, p) as any[]) {
        const other = e.a === p ? e.b : e.a;
        if (add(other)) next.push(other);
        if (nodes.has(other) && nodes.has(p)) edges.add([e.a, e.b].join('\u0000'));
      }
    }
    frontier = next;
  }
  return { nodes: [...nodes.values()], edges: [...edges].map((e) => e.split('\u0000')).map(([s, t]) => ({ s, t })) };
}

export function recent(types: string[], limit = 30, offset = 0) {
  if (!types.length) return [];
  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
  const off = Math.max(0, Math.floor(Number(offset) || 0));
  return idx()
    .prepare(`SELECT ${COLS} FROM docs d WHERE d.type IN (${types.map(() => '?').join(',')}) ORDER BY d.created DESC LIMIT ? OFFSET ?`)
    .all(...types, lim, off) as any[];
}

export function topics() {
  return idx().prepare("SELECT d.path, d.name, d.title, d.summary, d.updated, (SELECT count(*) FROM links l WHERE l.src = d.path) n FROM docs d WHERE d.type='topic' ORDER BY n DESC").all() as any[];
}

export function stats() {
  const d = idx();
  const byType = d.prepare('SELECT type, count(*) c FROM docs GROUP BY type').all() as any[];
  const built = (d.prepare("SELECT v FROM meta WHERE k='built_at'").get() as any)?.v;
  return { byType: Object.fromEntries(byType.map((r) => [r.type, r.c])), built };
}

/** 최근 수집: 출처 노트가 있으면 출처 노트, 없으면(보관만·처리 전) 원문 */
export function recentCaptures(limit = 30, offset = 0) {
  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
  const off = Math.max(0, Math.floor(Number(offset) || 0));
  return idx()
    .prepare(
      `SELECT ${COLS} FROM docs d WHERE d.type = 'source'
       OR (d.type = 'raw' AND NOT EXISTS (SELECT 1 FROM docs s WHERE s.type = 'source' AND s.name || '.raw' = d.name))
       ORDER BY d.created DESC LIMIT ? OFFSET ?`,
    )
    .all(lim, off) as any[];
}
