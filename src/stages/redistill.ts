/**
 * 재증류(D24). 예전 형식으로 증류된 깊게 등급 출처를 원문(raw)에서 다시 증류해 2판 원자 노트로 바꾼다.
 *
 * 출처 하나씩: 다시 증류 → 그 출처의 옛 원자 노트 삭제 → 새 노트·출처 노트 쓰기 → 옛 노트를 가리키던 링크 정리
 * → verify → 커밋. 실패하면 그 출처는 통째로 되돌린다(옛 노트가 그대로 남는다).
 * 새 노트는 reflected: false로 태어나므로 reflect가 주제 지도에 다시 엮는다.
 * 무엇을 다시 할지는 knowledge 자체가 말해 준다(출처 노트에 distill: 2가 없으면 대상). 실패한 출처만 상태 파일에 적는다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, kpath } from '../config.ts';
import { LimitError } from '../llm/runners.ts';
import { gitCommit, gitRevert, log, now, readDoc, readJson, stringifyDoc, walk, writeFile, writeJson } from '../util.ts';
import { LINK_RE, RELATION_TYPES, relationTarget, verifyAll } from '../verify.ts';
import { DISTILL_VERSION } from '../distill.ts';
import { dropCandidatesFor } from '../relations.ts';
import { distill, writeReduced } from './process.ts';

type State = { failed: Record<string, { error: string; at: string }>; started?: boolean; finished?: boolean };
export const redistillStatePath = () => path.join(config.stateDir, 'redistill.json');
const readState = (): State => ({ failed: {}, ...readJson<Partial<State>>(redistillStatePath(), {}) });
/** 상태를 쓰기 직전에 다시 읽어 고친다. 배치가 도는 사이 `retry`가 비운 실패 기록을 옛 값으로 덮어쓰지 않는다 */
function updateState(change: (s: State) => void) {
  const s = readState();
  change(s);
  writeJson(redistillStatePath(), s);
}

const sourceFile = (id: string) => kpath('notes', 'sources', `${id}.md`);

/** 아직 2판이 아닌 깊게 등급 출처(원문이 있는 것). 오래된 것부터 */
export function redistillTargets(): { pending: string[]; failed: string[] } {
  const failed = readState().failed;
  const ids = walk(kpath('notes', 'sources'))
    .map((f) => readDoc(f).data)
    .filter((d) => d.type === 'source' && d.tier === 'deep' && !(Number(d.distill) >= DISTILL_VERSION) && d.raw && fs.existsSync(kpath(String(d.raw))))
    .map((d) => String(d.id))
    .sort();
  return { pending: ids.filter((id) => !failed[id]), failed: ids.filter((id) => failed[id]) };
}

/** 실패로 적어 둔 출처를 다시 대상에 넣는다 */
export function retryRedistill(): number {
  const n = Object.keys(readState().failed).length;
  if (n) updateState((s) => Object.assign(s, { failed: {}, finished: false }));
  return n;
}

const listLine = (l: string) => /^\s*[-*] /.test(l);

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

/** 노트도 참고 자료도 없는 주제 지도를 지운다(재증류가 모두 끝난 뒤에 쓴다). 지운 주제 이름을 돌려준다 */
export function pruneEmptyTopics(): string[] {
  const removed: string[] = [];
  for (const f of walk(kpath('topics'))) {
    const { data, body } = readDoc(f);
    if (data.type !== 'topic' || body.split('\n').some(listLine)) continue;
    fs.rmSync(f);
    removed.push(path.basename(f, '.md'));
  }
  if (!removed.length) return [];
  const dead = new Set(removed);
  for (const f of walk(kpath('notes'))) {
    const { data, body } = readDoc(f);
    if (!Array.isArray(data.topics) || !data.topics.some((t: unknown) => dead.has(String(t)))) continue;
    data.topics = data.topics.filter((t: unknown) => !dead.has(String(t)));
    if (!data.topics.length) delete data.topics;
    writeFile(f, stringifyDoc(data, body));
  }
  gitCommit(config.knowledgeDir, `redistill: 빈 주제 지도 ${removed.length}개 정리`);
  return removed;
}

/**
 * 재증류의 마무리. 남은 출처가 없고 새 노트가 모두 주제에 엮였으면 빈 주제 지도를 정리하고 한 번만 알린다.
 * 아직 할 일이 남았거나 이미 마무리했으면 null.
 */
export function finishRedistill(): { pruned: string[]; failed: number } | null {
  const state = readState();
  if (!state.started || state.finished) return null;
  const left = redistillTargets();
  if (left.pending.length) return null;
  // 아직 주제에 엮이지 않은 것이 있으면 기다린다: 새 원자 노트, 그리고 주장이 없어 가볍게로 내려간 출처
  const notes = kpath('notes');
  const waiting = walk(notes).some((f) => {
    const d = readDoc(f).data;
    if (d.reflected !== false) return false;
    return path.dirname(f) === notes ? d.type === 'claim' : d.type === 'source' && d.tier === 'light';
  });
  if (waiting) return null;
  const pruned = pruneEmptyTopics();
  updateState((s) => (s.finished = true));
  return { pruned, failed: left.failed.length };
}

/** 출처 하나를 다시 증류한다. 사용량 제한이면 LimitError를 던지고 아무것도 바꾸지 않는다 */
async function redistillOne(id: string) {
  const src = readDoc(sourceFile(id));
  const raw = readDoc(kpath(String(src.data.raw)));
  const memo = src.body.match(/## 왜 저장했나\n(.+) \(사용자 메모\)/)?.[1];
  // 이 출처에서만 나온 노트만 바꾼다
  const old = (Array.isArray(src.data.claims) ? src.data.claims.map(String) : []).filter((n: string) => {
    const f = kpath('notes', `${n}.md`);
    if (n !== path.basename(n) || !fs.existsSync(f)) return false;
    const d = readDoc(f).data;
    return d.type === 'claim' && Array.isArray(d.sources) && d.sources.length === 1 && String(d.sources[0]) === id;
  });
  // strict: 긴 글의 뒷구간이 실패하면 앞 구간만으로 옛 노트를 바꾸지 않는다
  const r = await distill({ ...raw.data, memo }, raw.body, true, config.llm.redistill, true);
  let gone: string[] = [];
  try {
    for (const n of old) fs.rmSync(kpath('notes', `${n}.md`));
    const written = writeReduced({ id, tier: r.value.claims.length ? 'deep' : 'light', memo, raw: String(src.data.raw) }, raw, r.value, r.provider);
    const fresh = new Set(written.map((w) => path.basename(w, '.md')));
    gone = old.filter((n: string) => !fresh.has(n));
    const touched = unlinkRemoved(gone);
    const problems = verifyAll({ only: [...new Set([...written, ...touched])] });
    if (problems.length) throw new Error(`verify 실패: ${problems.slice(0, 3).join(' / ')}`);
    gitCommit(config.knowledgeDir, `redistill(${r.provider}): ${id} -${old.length} +${r.value.claims.length} notes`);
  } catch (e) {
    gitRevert(config.knowledgeDir);
    throw e;
  }
  // 여기부터는 이미 커밋된 뒤다. 후보 정리가 실패해도 재증류는 성공이고, 남은 후보는 승인해도 반영 단계가 걸러 낸다
  try {
    dropCandidatesFor(gone);
  } catch (e: any) {
    log(`redistill ${id}: 관계 후보 정리 실패(노트는 바뀌었음):`, String(e.message).slice(0, 160));
  }
  return { removed: old.length, added: r.value.claims.length, dropped: r.value.dropped, lint: r.value.lint.length, provider: r.provider };
}

/**
 * 재증류를 limit건까지 돌린다. ids를 주면 그 출처만(이미 2판이어도 다시).
 * 사용량 제한이나 시간 한도에 걸리면 멈추고, 남은 것은 다음 실행에서 이어 간다.
 * 시간 한도는 출처와 출처 사이에서만 본다(시작한 출처는 끝까지 한다).
 */
export async function runRedistill(opts: { limit?: number; ids?: string[]; minutes?: number } = {}) {
  const targets = opts.ids?.length ? opts.ids.filter((id) => fs.existsSync(sourceFile(id))) : redistillTargets().pending;
  const until = Date.now() + (opts.minutes ?? config.limits.redistillMinutes) * 60_000;
  let done = 0, removed = 0, added = 0;
  for (const id of targets.slice(0, opts.limit ?? targets.length)) {
    if (Date.now() > until) {
      log('redistill: 시간 한도 — 다음 실행에서 이어 갑니다');
      break;
    }
    try {
      const r = await redistillOne(id);
      done++;
      removed += r.removed;
      added += r.added;
      updateState((s) => {
        Object.assign(s, { started: true, finished: false });
        delete s.failed[id];
      });
      log(`redistill ${id}: 노트 ${r.removed} → ${r.added} (${r.provider})${r.dropped ? ` · 근거 없는 주장 ${r.dropped}건 버림` : ''}${r.lint ? ` · 형식 주의 ${r.lint}건` : ''}`);
    } catch (e: any) {
      if (e instanceof LimitError) {
        log('redistill: 모든 프로바이더 한도 — 다음 실행으로 미룸');
        break;
      }
      updateState((s) => (s.failed[id] = { error: String(e.message).slice(0, 300), at: now() }));
      log(`redistill ${id} 실패(옛 노트 유지):`, String(e.message).slice(0, 200));
    }
  }
  const left = redistillTargets();
  log(`redistill: ${done}건 완료(노트 ${removed} → ${added}) · 남은 출처 ${left.pending.length} · 실패 ${left.failed.length}`);
  return { done, removed, added, pending: left.pending.length, failed: left.failed.length };
}
