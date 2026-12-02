import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config, kpath } from './config.ts';
import { readDoc, walk } from './util.ts';
import { checkClaimNote } from './distill.ts';
import { checkExplainerNote } from './explain.ts';

export const LINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g;
export const linksOf = (body: string) => [...body.matchAll(LINK_RE)].map((m) => m[1].trim());

/** claim 사이의 유형 관계 속성(D23). 값은 `"[[이름]]"` 문자열의 리스트만: 별칭·머리글·중첩 객체는 받지 않는다 */
export const RELATION_TYPES = ['upstream', 'symmetry_pair', 'contradicts'] as const;
const WIKILINK_ONLY = /^\[\[([^\[\]|#]+)\]\]$/;
export const relationTarget = (v: unknown) => (typeof v === 'string' ? v.match(WIKILINK_ONLY)?.[1].trim() : undefined);

/** basename → 상대경로 */
export function nameMap(): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of walk(config.knowledgeDir)) {
    const rel = path.relative(config.knowledgeDir, f);
    if (rel.startsWith('ops/')) continue;
    m.set(path.basename(f, '.md'), rel);
  }
  return m;
}

/**
 * 모델과 무관한 검증(arscontexta의 write-validate hook 대체).
 * only를 주면 그 파일만, 아니면 전체.
 */
export function verifyAll(opts: { only?: string[] } = {}): string[] {
  const problems: string[] = [];
  const names = nameMap();
  const files = opts.only?.length ? opts.only.map((r) => kpath(r)) : walk(kpath('notes')).concat(walk(kpath('topics')));

  // basename 충돌
  if (!opts.only) {
    const seen = new Map<string, string>();
    for (const f of walk(config.knowledgeDir)) {
      const b = path.basename(f, '.md');
      const rel = path.relative(config.knowledgeDir, f);
      if (rel.startsWith('ops/') || rel === 'AGENTS.md' || rel.startsWith('self/')) continue;
      if (seen.has(b)) problems.push(`이름 충돌: ${seen.get(b)} ↔ ${rel}`);
      seen.set(b, rel);
    }
  }

  for (const f of files) {
    const rel = path.relative(config.knowledgeDir, f);
    if (!fs.existsSync(f)) {
      problems.push(`없음: ${rel}`);
      continue;
    }
    const { data, body } = readDoc(f);
    if (!data.type) problems.push(`type 누락: ${rel}`);
    if (!data.title) problems.push(`title 누락: ${rel}`);
    const links = linksOf(body);
    for (const l of links) if (!names.has(l)) problems.push(`깨진 링크: ${rel} → [[${l}]]`);
    if (data.type === 'claim' || data.type === 'explainer') {
      if (!Array.isArray(data.sources) || !data.sources.length) problems.push(`출처 누락: ${rel}`);
      else for (const s of data.sources) if (!links.includes(s)) problems.push(`출처 링크 누락: ${rel} (${s})`);
    }
    // 해설 노트(D26): 요약이 있고, 근거 인용이 원문에 있고, 속성에 적은 원자 노트·주제·원문을 본문에서도 링크해야 한다
    if (data.type === 'explainer') for (const p of checkExplainerNote(data, body, links)) problems.push(`${p}: ${rel}`);
    if (data.type === 'source' && data.explainer && !links.includes(String(data.explainer))) problems.push(`해설 링크 누락: ${rel} (${data.explainer})`);
    if (data.type === 'claim') {
      // 2판 원자 노트: 맥락이 있고, 근거 인용이 실제로 원문에 있어야 한다
      for (const p of checkClaimNote(data, body)) problems.push(`${p}: ${rel}`);
      for (const key of RELATION_TYPES) {
        if (data[key] === undefined) continue;
        if (!Array.isArray(data[key])) {
          problems.push(`관계 형식 오류: ${rel} (${key}는 "[[이름]]" 리스트여야 함)`);
          continue;
        }
        for (const v of data[key]) {
          const target = relationTarget(v);
          const to = target && names.get(target);
          if (!target) problems.push(`관계 형식 오류: ${rel} (${key}: "[[이름]]"만 허용)`);
          else if (target === path.basename(f, '.md')) problems.push(`관계가 자기 자신: ${rel} (${key})`);
          else if (!to) problems.push(`깨진 관계: ${rel} → ${key} [[${target}]]`);
          else if (readDoc(kpath(to)).data.type !== 'claim') problems.push(`관계 대상이 claim 아님: ${rel} → ${key} [[${target}]]`);
        }
      }
    }
    if (data.type === 'topic') {
      const lines = body.split('\n').filter((l) => /^\s*[-*] /.test(l));
      for (const l of lines) if (!/\[\[[^\]]+\]\]/.test(l)) problems.push(`출처 없는 줄: ${rel}: ${l.slice(0, 50)}`);
    }
  }

  // raw 불변: 이미 commit된 raw 파일이 수정되면 차단
  try {
    const st = execFileSync('git', ['status', '--porcelain', '--', 'raw'], { cwd: config.knowledgeDir, encoding: 'utf8' });
    for (const line of st.split('\n')) if (/^( M|M |MM| D|D )/.test(line)) problems.push(`raw 수정 금지: ${line.slice(3)}`);
  } catch {}
  return problems;
}
