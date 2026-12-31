/**
 * 한 출처의 원자 노트를 새 노트로 바꿀 때 쓰는 규칙(재증류, 원문을 다시 수집한 글의 증류).
 * 쓰는 쪽이 파이프라인 잠금 안에서 삭제 → 새로 쓰기 → 링크 정리 → verify → 커밋을 한 번에 한다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, kpath } from '../config.ts';
import { gitUnstage, now, readDoc, stringifyDoc, walk, writeFile } from '../util.ts';
import { LINK_RE, RELATION_TYPES, relationTarget } from '../verify.ts';

/** 출처 노트에 적힌 원자 노트 가운데 이 출처에서만 나온 것 */
export function ownClaims(id: string): string[] {
  const file = kpath('notes', 'sources', `${id}.md`);
  const claims = fs.existsSync(file) ? readDoc(file).data.claims : undefined;
  return (Array.isArray(claims) ? claims.map(String) : []).filter((n) => {
    const f = kpath('notes', `${n}.md`);
    if (n !== path.basename(n) || !fs.existsSync(f)) return false;
    const d = readDoc(f).data;
    return d.type === 'claim' && Array.isArray(d.sources) && d.sources.length === 1 && String(d.sources[0]) === id;
  });
}

/**
 * 승인된 대화 노트의 지금 내용을 기억하고 되돌리는 함수를 돌려준다. gitRevert는 대화 노트를 건드리지 않으므로
 * (커밋 전일 수 있다) unlinkRemoved가 고친 것은 실패했을 때 이것으로 되돌린다.
 */
export function keepConversations(): () => void {
  const dir = kpath('notes', 'conversations');
  const before = new Map(fs.existsSync(dir) ? walk(dir).map((f) => [f, fs.readFileSync(f, 'utf8')]) : []);
  return () => {
    for (const [f, was] of before) if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== was) writeFile(f, was);
    // 커밋이 실패했으면 고친 판이 색인에 남아 있다
    if (before.size) gitUnstage(config.knowledgeDir, ['notes/conversations']);
  };
}

export const listLine = (l: string) => /^\s*[-*] /.test(l);

/**
 * 사라진 원자 노트를 가리키던 곳을 정리한다. 목록 줄의 첫 링크가 사라진 노트면 그 줄을 지우고,
 * 문장 속 링크는 글자만 남긴다. 관계 속성에서도 뺀다. 고친 파일의 상대 경로를 돌려준다.
 */
export function unlinkRemoved(gone: string[]): string[] {
  if (!gone.length) return [];
  const dead = new Set(gone);
  const needles = gone.map((n) => `[[${n}`);
  const touched: string[] = [];
  for (const f of [...walk(kpath('notes')), ...walk(kpath('topics'))]) {
    const text = fs.readFileSync(f, 'utf8');
    if (!needles.some((n) => text.includes(n))) continue;
    const { data, body } = readDoc(f);
    const isDead = (name: string) => dead.has(name.trim());
    const lines = body
      .split('\n')
      .filter((l) => !(listLine(l) && isDead([...l.matchAll(LINK_RE)][0]?.[1] || '')))
      .map((l) => l.replace(LINK_RE, (all, name, alias) => (isDead(name) ? alias || name.trim() : all)));
    // 목록이 비어 버린 관련·관계 머리글은 지운다
    let next = lines.join('\n').replace(/\n## (관련|관계)\n+(?=\n## |\n---\n|$)/g, '\n');
    next = next.replace(/\n{3,}/g, '\n\n');
    for (const key of RELATION_TYPES) {
      if (!Array.isArray(data[key])) continue;
      data[key] = data[key].filter((v: unknown) => !isDead(relationTarget(v) || ''));
      if (!data[key].length) delete data[key];
    }
    if (data.type === 'topic') {
      const count = (heading: string) => (next.match(new RegExp(`## ${heading}\\n([\\s\\S]*?)(?=\\n## |$)`))?.[1] || '').split('\n').filter(listLine).length;
      data.notes_count = count('노트');
      data.refs_count = count('참고 자료');
      data.updated = now();
    }
    writeFile(f, stringifyDoc(data, next));
    touched.push(path.relative(config.knowledgeDir, f));
  }
  return touched;
}
