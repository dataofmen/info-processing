/**
 * claim 사이의 유형 관계(D23). 박문호의 순서화(upstream)·대칭화(symmetry_pair)에 반론(contradicts)을 더한다.
 *
 * 정본은 출발 claim의 frontmatter 리스트(`upstream: ["[[주장]]"]`)와 본문 `## 관계`의 한 줄이다.
 * 역관계(downstream 등)는 상대 노트에 쓰지 않는다. 조회는 Breadcrumbs implied relations·Dataview에 맡긴다.
 * 제안(AI) → 후보(STATE_DIR/relation-candidates) → 사람 승인(웹 UI) → 파이프라인 잠금 안에서 반영·커밋.
 * 근거 구절은 코드가 원문(raw)과 대조한다. 원문에 없는 구절은 노트에 쓰이지 않는다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { config, kpath } from './config.ts';
import { ensureDir, gitCommit, gitFailureReason, log, now, readDoc, readJson, stringifyDoc, withLock, writeFile, writeJson } from './util.ts';
import { RELATION_TYPES, relationTarget, verifyAll } from './verify.ts';
import { rawBody } from './distill.ts';

export { RELATION_TYPES, rawBody };
export type RelationType = (typeof RELATION_TYPES)[number];
export const RELATION_LABEL: Record<RelationType, string> = { upstream: '선행(인과·순서)', symmetry_pair: '대칭 쌍(대립·보완)', contradicts: '반론' };
const isType = (v: unknown): v is RelationType => RELATION_TYPES.includes(v as RelationType);

export type RelationCandidate = {
  id: string;
  /** 출발 claim(파일 이름). 승인되면 이 노트만 바뀐다 */
  from: string;
  /** 도착 claim(파일 이름). 실제로 있는 claim만 */
  to: string;
  type: RelationType;
  /** 검토용 짧은 라벨. 노트에는 쓰지 않는다 */
  label: string;
  /** 원문 근거 구절 */
  quote: string;
  /** 구절이 나온 출처 id */
  source_id: string;
  /** 코드가 raw와 대조한 결과. missing이면 '확인 필요'이고 그대로는 승인할 수 없다 */
  quote_check: 'found' | 'missing';
  status: 'pending' | 'approved' | 'rejected';
  proposed_by: string;
  created_at: string;
  reviewed_at?: string;
  /** 승인된 관계가 노트에 반영·커밋된 시각. 없으면 반영 대기 */
  applied_at?: string;
  apply_error?: string;
};

export type RelationProposal = { from?: unknown; to?: unknown; type?: unknown; label?: unknown; quote?: unknown };

export const relationDir = () => process.env.RELATION_CANDIDATE_DIR || path.join(config.stateDir, 'relation-candidates');
const ID_RE = /^rel-[a-f0-9-]{36}$/;
const location = (id: string) => {
  if (!ID_RE.test(id)) throw new Error('잘못된 ID');
  return path.join(relationDir(), `${id}.json`);
};
const isRelationCandidate = (x: unknown): x is RelationCandidate =>
  !!x &&
  typeof x === 'object' &&
  !Array.isArray(x) &&
  typeof (x as RelationCandidate).id === 'string' &&
  typeof (x as RelationCandidate).from === 'string' &&
  typeof (x as RelationCandidate).to === 'string' &&
  typeof (x as RelationCandidate).type === 'string' &&
  typeof (x as RelationCandidate).quote === 'string' &&
  typeof (x as RelationCandidate).source_id === 'string' &&
  typeof (x as RelationCandidate).status === 'string' &&
  typeof (x as RelationCandidate).created_at === 'string';
const all = (): RelationCandidate[] => {
  ensureDir(relationDir());
  return fs
    .readdirSync(relationDir())
    .filter((f) => ID_RE.test(f.replace(/\.json$/, '')) && f.endsWith('.json'))
    .map((f) => readJson<unknown>(path.join(relationDir(), f), null))
    .filter(isRelationCandidate);
};

export const listRelationCandidates = (status?: string) => all().filter((x) => !status || x.status === status).sort((a, b) => b.created_at.localeCompare(a.created_at));
export const getRelationCandidate = (id: string): RelationCandidate | null => {
  const c = readJson<unknown>(location(id), null);
  return isRelationCandidate(c) ? c : null;
};

// ---------------- 노트·원문 읽기 ----------------
const MIN_QUOTE = 8;
const MAX_QUOTE = 400;
const MAX_LABEL = 40;

const claimFile = (name: string) => kpath('notes', `${name}.md`);
/** claim은 notes/ 바로 아래에만 있다. 경로 조각이 섞인 이름은 받지 않는다 */
function readClaim(name: string) {
  if (!name || name !== path.basename(name) || name.startsWith('.')) return null;
  const f = claimFile(name);
  if (!fs.existsSync(f)) return null;
  const d = readDoc(f);
  return d.data.type === 'claim' ? d : null;
}
export const isClaim = (name: string) => !!readClaim(name);

/**
 * 대조용 정규화: 줄바꿈·띄어쓰기·강조 기호·따옴표 모양·PDF 쪽 표시(<!-- p.N -->) 차이는 무시한다.
 * 낱말이 바뀌거나 요약·번역된 구절은 통과하지 못한다.
 */
const squash = (s: string) =>
  s
    .normalize('NFC')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[*_`​-‍﻿]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();

export function quoteInRaw(quote: string, raw: string | null): boolean {
  const q = squash(quote);
  return !!raw && q.length >= MIN_QUOTE && squash(raw).includes(q);
}

/** 한 줄로. 구절은 원문 글자 그대로 둔다(대조에 쓰인다) */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** 노트·화면에 쓸 때: 구절 안의 [[...]]가 위키링크가 되지 않게 */
const unlink = (s: string) => flat(s).replace(/\[\[/g, '[').replace(/\]\]/g, ']');

const relationsOf = (data: Record<string, any>, type: RelationType): string[] => (Array.isArray(data[type]) ? data[type].map(relationTarget).filter((x: unknown): x is string => !!x) : []);

// ---------------- 제안 ----------------
/**
 * 증류가 낸 관계 제안을 걸러 후보로 저장한다. knowledge에는 아무것도 쓰지 않는다.
 * newClaims: 이 출처에서 나온 claim. 출발·도착 중 하나는 여기 있어야 한다(근거 구절이 이 출처의 원문이므로).
 */
export function proposeRelations(input: { source_id: string; provider: string; newClaims: string[]; offered?: string[]; proposals: RelationProposal[] }) {
  const raw = rawBody(input.source_id);
  const fresh = new Set(input.newClaims);
  // offered: 모델에게 보여 준 이름 전부. 주면 그 밖의 claim(다른 주제)을 가리키는 제안은 받지 않는다
  const offered = input.offered && new Set([...input.offered, ...input.newClaims]);
  const existing = all();
  const saved: RelationCandidate[] = [];
  const dropped: string[] = [];
  const same = (c: { from: string; to: string; type: RelationType }, from: string, to: string, type: RelationType) =>
    c.type === type && ((c.from === from && c.to === to) || (type === 'symmetry_pair' && c.from === to && c.to === from));
  for (const p of input.proposals.slice(0, 20)) {
    const from = String(p?.from ?? '').trim();
    const to = String(p?.to ?? '').trim();
    const quote = flat(String(p?.quote ?? '')).slice(0, MAX_QUOTE);
    const drop = (why: string) => dropped.push(`${why}: ${from || '?'} → ${to || '?'}`);
    const type = p?.type;
    if (!isType(type)) { drop('모르는 관계 타입'); continue; }
    if (from === to) { drop('자기 자신'); continue; }
    if (!fresh.has(from) && !fresh.has(to)) { drop('이 출처의 claim이 아님'); continue; }
    if (offered && !(offered.has(from) && offered.has(to))) { drop('보여 준 목록 밖의 claim'); continue; }
    const fromDoc = readClaim(from);
    if (!fromDoc) { drop('출발 claim 없음'); continue; }
    if (!isClaim(to)) { drop('도착 claim 없음'); continue; }
    if (squash(quote).length < MIN_QUOTE) { drop('근거 구절 없음'); continue; }
    if (relationsOf(fromDoc.data, type).includes(to) || (type === 'symmetry_pair' && relationsOf(readClaim(to)!.data, type).includes(from))) { drop('이미 있는 관계'); continue; }
    if ([...existing, ...saved].some((c) => same(c, from, to, type))) { drop('이미 제안됨'); continue; }
    const c: RelationCandidate = {
      id: `rel-${randomUUID()}`,
      from,
      to,
      type,
      label: unlink(String(p?.label ?? '')).slice(0, MAX_LABEL),
      quote,
      source_id: input.source_id,
      quote_check: quoteInRaw(quote, raw) ? 'found' : 'missing',
      status: 'pending',
      proposed_by: input.provider,
      created_at: now(),
    };
    writeJson(location(c.id), c);
    saved.push(c);
  }
  return { saved, dropped };
}

// ---------------- 검토(사람) ----------------
/**
 * 승인·거절 표시만 한다. 노트는 건드리지 않는다(쓰는 것은 파이프라인 하나: applyApproved).
 * quote를 주면 사람이 원문에서 고른 구절로 바꾼다. 어느 쪽이든 원문에 없으면 승인되지 않는다.
 */
export function reviewRelation(id: string, decision: 'approve' | 'reject', opts: { quote?: string } = {}) {
  const c = getRelationCandidate(id);
  if (!c) throw new Error('후보 없음');
  if (c.status !== 'pending') return { id, status: c.status };
  if (decision === 'reject') {
    Object.assign(c, { status: 'rejected', reviewed_at: now() });
    writeJson(location(id), c);
    return { id, status: c.status };
  }
  if (!isClaim(c.from) || !isClaim(c.to)) throw new Error('출발 또는 도착 claim이 더 이상 없습니다');
  const quote = flat(opts.quote?.trim() ? opts.quote : c.quote).slice(0, MAX_QUOTE);
  if (!quoteInRaw(quote, rawBody(c.source_id))) throw new Error('근거 구절이 원문에 없습니다. 원문에서 구절을 그대로 복사해 넣어 주세요');
  Object.assign(c, { status: 'approved', reviewed_at: now(), quote, quote_check: 'found' });
  writeJson(location(id), c);
  return { id, status: c.status };
}

/** 재증류로 사라진 claim에 걸린 대기 후보를 닫는다(반영된 관계는 노트 쪽에서 이미 정리된다) */
export function dropCandidatesFor(names: string[]): number {
  if (!names.length) return 0;
  const gone = new Set(names);
  let n = 0;
  for (const c of all()) {
    if (c.applied_at || c.status === 'rejected' || !(gone.has(c.from) || gone.has(c.to))) continue;
    writeJson(location(c.id), { ...c, status: 'rejected', reviewed_at: now(), apply_error: 'claim이 재증류로 사라짐' });
    n++;
  }
  return n;
}

// ---------------- 반영(파이프라인) ----------------
export const relationLine = (c: Pick<RelationCandidate, 'type' | 'to' | 'quote' | 'source_id'>) => `- ${c.type}:: [[${c.to}]] — ${unlink(c.quote)} ([[${c.source_id}]])`;

/** 출발 claim에 리스트 항목과 `## 관계` 한 줄을 더한다. 이미 있으면 그대로 둔다 */
export function addRelation(doc: { data: Record<string, any>; body: string }, c: Pick<RelationCandidate, 'type' | 'to' | 'quote' | 'source_id'>) {
  const data = { ...doc.data };
  const link = `[[${c.to}]]`;
  const list = Array.isArray(data[c.type]) ? [...data[c.type]] : [];
  if (!list.includes(link)) list.push(link);
  data[c.type] = list;
  let body = doc.body;
  const section = body.match(/(^|\n)## 관계\n([\s\S]*?)(?=\n## |\n---\n|$)/);
  const has = section?.[2].split('\n').some((l) => l.startsWith(`- ${c.type}:: ${link}`));
  if (!has) {
    const line = relationLine(c);
    if (section) {
      const end = section.index! + section[0].trimEnd().length;
      body = `${body.slice(0, end)}\n${line}${body.slice(end)}`;
    } // 바꿀 문자열은 함수로 준다: 구절에 든 `$&` 같은 글자가 치환 기호로 읽히지 않게
    else if (/(^|\n)## 관련\n/.test(body)) body = body.replace(/(^|\n)## 관련\n/, (_m, pre) => `${pre}## 관계\n${line}\n\n## 관련\n`);
    else if (body.includes('\n---\n출처:')) body = body.replace('\n---\n출처:', () => `\n## 관계\n${line}\n\n---\n출처:`);
    else body = `${body.trim()}\n\n## 관계\n${line}\n`;
  }
  return { data, body };
}

const gitK = (args: string[]) => execFileSync('git', args, { cwd: config.knowledgeDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * 승인됐지만 아직 반영되지 않은 관계를 출발 claim에 쓰고 커밋한다. 파이프라인 잠금 안에서만 부른다.
 * 관계 하나마다 쓰기 → 검증 → 커밋. 검증에 걸리면 그 파일만 되돌리고 apply_error를 남긴다.
 * 커밋 안 된 변경이 있는 노트는 건너뛴다(끊긴 단계의 흔적이면 다음 단계가 정리한 뒤 반영된다).
 */
export function applyApproved(): number {
  const waiting = all().filter((c) => c.status === 'approved' && !c.applied_at && !c.apply_error).sort((a, b) => (a.reviewed_at || '').localeCompare(b.reviewed_at || ''));
  if (!waiting.length || !fs.existsSync(path.join(config.knowledgeDir, '.git'))) return 0;
  let applied = 0;
  for (const c of waiting) {
    const rel = `notes/${c.from}.md`;
    const fail = (why: string) => {
      log(`관계 반영 실패 ${c.id}: ${why}`);
      writeJson(location(c.id), { ...c, apply_error: why });
    };
    // 쓴 뒤 커밋 전에 무슨 일이 나든 노트를 되돌린다. 남겨 두면 다음 단계의 커밋에 검증 없이 섞여 들어간다
    let written = false, committed = false;
    const restore = () => {
      try {
        gitK(['checkout', '-q', 'HEAD', '--', rel]);
      } catch (e: any) {
        log(`관계 반영 되돌리기 실패 ${rel}: ${String(e.message).split('\n')[0]}`);
      }
    };
    try {
      const doc = readClaim(c.from);
      if (!doc || !isClaim(c.to)) { fail('출발 또는 도착 claim이 없습니다'); continue; }
      if (!quoteInRaw(c.quote, rawBody(c.source_id))) { fail('근거 구절이 원문에 없습니다'); continue; }
      if (gitK(['status', '--porcelain', '--', rel]).trim()) continue;
      const next = addRelation(doc, c);
      written = true;
      writeFile(claimFile(c.from), stringifyDoc(next.data, next.body));
      const problems = verifyAll({ only: [rel] });
      if (problems.length) {
        restore();
        fail(`verify 실패(되돌림): ${problems.slice(0, 3).join(' / ')}`);
        continue;
      }
      gitCommit(config.knowledgeDir, `relation: ${c.type} ${c.from} → ${c.to} (${c.source_id})`, [rel]);
      committed = true;
      writeJson(location(c.id), { ...c, applied_at: now() });
      applied++;
    } catch (e: any) {
      const why = (e?.stderr ? gitFailureReason(e) : String(e?.message || e).split('\n')[0]).slice(0, 200);
      // 커밋까지 됐으면 되돌리지 않는다. 반영 시각만 못 적은 것이라 다음 실행이 같은 내용임을 보고 표시한다
      if (committed) log(`관계 반영 기록 실패 ${c.id}: ${why}`);
      else {
        if (written) restore();
        try {
          fail(why);
        } catch {}
      }
    }
  }
  if (applied) log(`관계 반영: ${applied}건`);
  return applied;
}

/** 반영에 실패한 승인 건을 다음 단계에서 다시 시도하게 한다(retry 명령) */
export function retryFailedApplies(): number {
  const failed = all().filter((c) => c.status === 'approved' && c.apply_error);
  for (const { apply_error: _, ...c } of failed) writeJson(location(c.id), c);
  return failed.length;
}

/**
 * 웹 UI 승인 직후 바로 반영해 본다. 단계가 돌고 있으면(잠금) 건너뛰고, 다음 단계 시작 때 반영된다.
 * 돌려주는 값: 반영 건수, 잠금 때문에 미뤘으면 undefined.
 */
export const applyApprovedNow = (after?: (applied: number) => Promise<unknown>) =>
  withLock('pipeline', async () => {
    const n = applyApproved();
    if (n && after) await after(n);
    return n;
  });
