/**
 * 해설 노트(D26). 원문을 다 읽지 않아도 글 전체를 일차적으로 이해할 수 있게 풀어 쓴 노트다.
 * 원자 노트가 "따로 떼어 다시 쓸 주장"이라면 해설 노트는 "이 글이 무엇을 어떤 순서로 말하는가"다.
 *
 * - 출처 하나에 해설 하나: `notes/explainers/<출처 id>.explainer.md`, `type: explainer`.
 * - 본문은 두 부분이다. 앞은 모델이 쓴 해설(한눈에 보기 → 핵심 개념 → 글의 흐름 → 근거와 사례 → 시사점),
 *   뒤는 코드가 쓰는 연결(출처 → 원자 노트 → 주제 → 원문). 연결은 원자 노트·주제가 바뀔 때마다 다시 쓴다.
 * - `## 근거와 사례`의 인용은 코드가 원문과 대조한다. 해설자의 해석은 "(추정)"으로 표시한다.
 * - 출처 노트(`explainer` 속성 + `## 해설`)와 원자 노트(`출처:` 줄 끝)에서 해설로 가는 링크도 여기서 맞춘다.
 *
 * 이 파일은 모델과 무관한 규칙만 담는다. 모델 호출은 `stages/explain.ts`에 있다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, kpath } from './config.ts';
import { now, readDoc, stringifyDoc, wikiAlias, writeFile } from './util.ts';
import { MAX_QUOTE, evidenceInRaw, evidenceQuotes, flat, polite, rawBody, safe, sectionText, type Quote } from './distill.ts';
import { splitSentences } from './audit.ts';
import { lintProse } from './writing.ts';

export const EXPLAIN_VERSION = 1;

/** 해설 노트의 머리글. 순서가 곧 읽는 순서다 */
export const EXPLAIN_SECTIONS = { summary: '한눈에 보기', flow: '글의 흐름', concepts: '핵심 개념', evidence: '근거와 사례', implications: '시사점' } as const;
/** 코드가 쓰는 연결 머리글. `## 출처`부터 끝까지가 연결 부분이다 */
const LINKS_START = '출처';

export type Explained = {
  /** 글 전체가 무엇을 말하는가. 한 항목에 한 문장 */
  summary: string[];
  /** 글이 전개되는 순서 */
  flow: { heading: string; text: string }[];
  /** 글을 이해하는 데 필요한 개념·용어·비유 */
  concepts: { term: string; text: string }[];
  /** 원문 그대로의 구절과 그 풀이. 코드가 대조한 것만 남는다 */
  evidence: Quote[];
  /** 해설자의 해석이면 끝에 (추정) */
  implications: string[];
  /** 해설에 있지만 원문에서 찾지 못한 숫자 */
  loose_numbers?: string[];
  /** 원문에 없어 버린 인용 수 */
  dropped: number;
  /** 고치지 못하고 남은 형식 규칙 위반 */
  lint: string[];
  /** 해설한 글자 수 / 전체 글자 수(긴 글은 앞부분만) */
  covered: number;
  total: number;
  /** 쓰기 전에 문장마다 원문과 대조한 모델 */
  reviewed?: string;
  review?: { provider: string; sentences: number; cut: number };
};

// ---------------- 이름·경로 ----------------
const validId = (id: string) => /^[\w.-]+$/.test(id);
export const explainerName = (id: string) => `${id}.explainer`;
export const explainerRel = (id: string) => `notes/explainers/${explainerName(id)}.md`;
export const explainerFile = (id: string) => kpath('notes', 'explainers', `${explainerName(id)}.md`);
export const explainerExists = (id: string) => validId(id) && fs.existsSync(explainerFile(id));
const sourceFile = (id: string) => kpath('notes', 'sources', `${id}.md`);

// ---------------- 다듬기 ----------------
/** 목록 한 줄로 쓸 글: 한 줄로 펴고, 위키링크·줄 첫머리의 목록 기호·머리글 기호를 뺀다 */
const line = (s: unknown) =>
  safe(flat(s))
    .replace(/^(?:[-*#>]+\s*|\d+[.)]\s+)+/, '')
    .trim();
/** 굵게 쓸 짧은 이름(단계 이름·용어). 용어는 괄호 안의 원어가 잘리지 않게 넉넉히 둔다 */
const label = (s: unknown, max = 40) => line(s).replace(/[*_`]/g, '').replace(/[.。:：]+$/, '').slice(0, max).trim();
const GUESS = /\(추정\)\s*[.!?。]?$/;
/** 줄거리(요약·흐름)는 원문이 말한 것만 쓰는 자리라 (추정) 표시를 받지 않는다. 떼어 내고 검수받게 한다 */
const noGuess = (s: string) => s.replace(/\s*\(추정\)/g, '').trim();
/** "…다. (추정)"처럼 마침표 뒤에 붙인 표시를 그 문장 안으로 옮긴다(문장을 나눌 때 표시가 떨어져 나가지 않게) */
const guessInside = (s: string) => s.replace(/([.!?。])\s*\(추정\)/g, '(추정)$1');
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export type Caps = { summary: number; flow: number; concepts: number; evidence: number; implications: number };
export const FIRST_CAPS: Caps = { summary: 4, flow: 7, concepts: 5, evidence: 4, implications: 3 };
/** 긴 글의 뒷구간 하나가 더 보탤 수 있는 양 */
export const LATER_CAPS: Caps = { summary: 1, flow: 3, concepts: 2, evidence: 2, implications: 0 };

/** LLM이 준 해설을 다듬는다. 인용 대조·형식 판단은 하지 않는다 */
export function normalizeExplained(v: any, caps: Caps = FIRST_CAPS): Explained {
  return {
    summary: arr(v?.summary).map((s) => noGuess(line(s))).filter(Boolean).slice(0, caps.summary),
    flow: arr(v?.flow)
      .map((f) => ({ heading: label(f?.heading), text: noGuess(line(f?.text)) }))
      .filter((f) => f.text)
      .slice(0, caps.flow),
    concepts: arr(v?.concepts)
      .map((c) => ({ term: label(c?.term, 80), text: guessInside(line(c?.text)) }))
      .filter((c) => c.term && c.text)
      .slice(0, caps.concepts),
    evidence: arr(v?.evidence)
      // 노트에 쓰일 꼴(safe)로 맞춰 둔다. 쓰기 전 대조와 verify가 같은 글자를 보게 된다
      .map((q) => ({ text: safe(flat(typeof q === 'string' ? q : q?.quote ?? q?.text).slice(0, MAX_QUOTE)), gloss: line(typeof q === 'string' ? '' : q?.gloss) || undefined }))
      .filter((q) => q.text),
    implications: arr(v?.implications).map((s) => guessInside(line(s))).filter(Boolean).slice(0, caps.implications),
    dropped: 0,
    lint: [],
    covered: 0,
    total: 0,
  };
}

/** 해설에 쓴 글 전부(인용 원문 제외). 숫자 대조·문체 검사에 쓴다 */
export const explainedProse = (e: Explained): string[] => [...e.summary, ...e.flow.flatMap((f) => [f.heading, f.text]), ...e.concepts.flatMap((c) => [c.term, c.text]), ...e.evidence.map((q) => q.gloss || ''), ...e.implications].filter(Boolean);

/** 형식 규칙 위반 목록. 비어 있으면 통과 */
export function lintExplained(e: Explained): string[] {
  const out: string[] = [];
  if (explainedProse(e).some(polite)) out.push('평서체(…다)로 쓸 것');
  out.push(...lintProse(explainedProse(e)));
  if (e.summary.some((s) => s.length > 300)) out.push('summary는 한 항목에 한 문장(300자 이내)');
  if (e.flow.some((f) => f.text.length > 600)) out.push('flow의 text가 너무 김(600자 이내)');
  return out;
}

// ---------------- 문장 검수용 ----------------
/**
 * 검수 대상 문장을 차례로 돌며 남길지 묻는다. 대상은 요약·흐름·개념 풀이이고, (추정)으로 표시된 문장과
 * 시사점·인용 풀이는 해설자의 해석이라 묻지 않는다(표시된 채로 남는다). 문장이 모두 빠진 항목은 없앤다.
 */
function mapSentences(e: Explained, keep: (shown: string, n: number) => boolean): Explained {
  let n = 0;
  const pass = (text: string, of = '') => {
    const all = text
      // 。로 끝난 문장도 따로 본다(표시 없는 문장이 뒤의 (추정) 문장에 묻어 검수를 건너뛰지 않게)
      .split(/(?<=。)\s*/)
      .flatMap(splitSentences)
      .map((s) => ({ s, ok: GUESS.test(s) || keep(of ? `${of}: ${s}` : s, n++) }));
    // 개념 풀이(of)는 첫 문장이 "무엇인가"다. 그 문장이 지워지면 남은 문장("이 원판 위에…")은 뜻이 통하지 않아 함께 뺀다
    return of && !all[0]?.ok ? '' : all.filter((x) => x.ok).map((x) => x.s).join(' ');
  };
  return {
    ...e,
    summary: e.summary.map((s) => pass(s)).filter(Boolean),
    flow: e.flow.map((f) => ({ ...f, text: pass(f.text) })).filter((f) => f.text),
    concepts: e.concepts.map((c) => ({ ...c, text: pass(c.text, c.term) })).filter((c) => c.text),
  };
}

/** 원문과 대조받을 문장들(개념 풀이는 "용어: 문장"으로 보여 준다) */
export function reviewSentences(e: Explained): string[] {
  const out: string[] = [];
  mapSentences(e, (s) => (out.push(s), true));
  return out;
}

/** reviewSentences의 순번으로 가리킨 문장을 지운다 */
export const cutSentences = (e: Explained, bad: Set<number>): Explained => mapSentences(e, (_s, n) => !bad.has(n));

// ---------------- 노트 본문 ----------------
const num = (n: number) => n.toLocaleString('en-US');

/** 해설 부분(연결 머리글 앞까지)의 본문 */
export function renderExplainer(title: string, e: Explained): string {
  const notices = [
    'AI가 원문을 풀어 쓴 해설입니다. 원문을 대신하지 않습니다. 인용하거나 판단할 때는 원문과 원자 노트의 근거를 확인하세요.',
    e.total > e.covered && `⚠️ 원문 ${num(e.total)}자 가운데 앞 ${num(e.covered)}자까지만 해설했습니다.`,
    e.loose_numbers?.length && `⚠️ 해설의 수치 ${e.loose_numbers.join(', ')}이(가) 원문에서 확인되지 않았습니다. 인용 전 원문과 대조하세요.`,
  ].filter(Boolean);
  const quotes = e.evidence.map((q) => `> ${safe(q.text)}${q.gloss ? `\n\n— ${q.gloss}` : ''}`).join('\n\n');
  const S = EXPLAIN_SECTIONS;
  return [
    `# 해설: ${safe(flat(title))}`,
    notices.map((l) => `> ${l}`).join('\n\n'),
    `## ${S.summary}\n${e.summary.map((s) => `- ${s}`).join('\n')}`,
    // 용어를 먼저 알아야 흐름이 읽힌다
    e.concepts.length && `## ${S.concepts}\n${e.concepts.map((c) => `- **${c.term}** — ${c.text}`).join('\n')}`,
    e.flow.length && `## ${S.flow}\n${e.flow.map((f, i) => `${i + 1}. ${f.heading ? `**${f.heading}** — ` : ''}${f.text}`).join('\n')}`,
    quotes && `## ${S.evidence}\n${quotes}`,
    e.implications.length && `## ${S.implications}\n${e.implications.map((s) => `- ${s}`).join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const link = (name: string, alias?: string) => (alias ? `[[${name}|${alias}]]` : `[[${name}]]`);

/** 연결 부분: 출처 노트 → 원자 노트 → 주제 → 원문. 출처 노트의 `## 원자 노트`·`## 원문`과 같은 꼴이다 */
function renderLinks(id: string, src: Record<string, any>, claims: string[], topics: string[]): string {
  const raw = src.raw ? path.basename(String(src.raw), '.md') : '';
  return [
    `## ${LINKS_START}\n- ${link(id, wikiAlias(src.title))}`,
    claims.length && `## 원자 노트\n${claims.map((n) => `- ${link(n)}`).join('\n')}`,
    topics.length && `## 주제\n${topics.map((t) => `- ${link(t)}`).join('\n')}`,
    raw && `## 원문\n- ${link(raw, '원문 보기')}${src.source ? ` · ${src.source}` : ''}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 연결 머리글 앞까지(모델이 쓴 해설) */
const prose = (body: string) => body.split(new RegExp(`\\n## ${LINKS_START}\\n`))[0].trimEnd();

const SOURCE_SECTION = '해설';
const CLAIM_LINK_LABEL = '해설 노트';

/**
 * 출처 하나의 해설 노트와 그 이웃(출처 노트·원자 노트)의 연결을 지금 상태에 맞춘다. 해설 노트가 없으면 아무것도 하지 않는다.
 * - 해설 노트: `sources`·`source`(URL)·`raw`·`claims`·`topics` 속성과 본문의 연결 부분을 다시 쓴다.
 *   주제는 이 출처의 원자 노트(가볍게 등급이면 출처 노트)가 엮인 주제다. 모두 엮였으면 `reflected: true`.
 * - 출처 노트: `explainer` 속성과 `## 해설` 한 줄.
 * - 원자 노트: `출처:` 줄 끝에 해설 링크.
 * 여러 번 불러도 결과가 같다. 바뀐 파일의 상대 경로만 돌려준다(쓰는 쪽이 verify·커밋한다).
 */
export function connectExplainer(id: string): string[] {
  if (!explainerExists(id) || !fs.existsSync(sourceFile(id))) return [];
  const touched: string[] = [];
  const save = (file: string, data: Record<string, any>, body: string) => {
    const next = stringifyDoc(data, body);
    if (fs.readFileSync(file, 'utf8') === next) return;
    writeFile(file, next);
    touched.push(path.relative(config.knowledgeDir, file));
  };
  const name = explainerName(id);
  const src = readDoc(sourceFile(id));
  const claims = (Array.isArray(src.data.claims) ? src.data.claims.map(String) : [])
    .filter((n: string) => n === path.basename(n) && fs.existsSync(kpath('notes', `${n}.md`)))
    .map((n: string) => ({ name: n, file: kpath('notes', `${n}.md`), ...readDoc(kpath('notes', `${n}.md`)) }))
    .filter((c: { data: Record<string, any> }) => c.data.type === 'claim');

  // 출처 노트 → 해설
  {
    let body = src.body;
    if (!sectionText(body, SOURCE_SECTION).includes(`[[${name}`)) {
      const section = `## ${SOURCE_SECTION}\n- ${link(name, '해설 노트 보기')}`;
      const before = ['원자 노트', '원문'].map((h) => body.search(new RegExp(`(^|\\n)## ${h}\\n`))).find((i) => i >= 0);
      body = before === undefined ? `${body.trim()}\n\n${section}\n` : `${body.slice(0, before).trimEnd()}\n\n${section}\n\n${body.slice(before).trimStart()}`;
    }
    save(sourceFile(id), { ...src.data, explainer: name }, body);
  }

  // 원자 노트 → 해설: `출처: [[id|…]]` 줄 끝에 붙인다(그 줄이 없으면 맨 끝에 한 줄)
  for (const c of claims) {
    if (c.body.includes(`[[${name}`)) continue;
    const tail = ` · 해설: ${link(name, CLAIM_LINK_LABEL)}`;
    const lines = c.body.split('\n');
    const at = lines.findIndex((l: string) => l.startsWith('출처:') && (l.includes(`[[${id}|`) || l.includes(`[[${id}]]`)));
    const body = at >= 0 ? lines.map((l: string, i: number) => (i === at ? `${l.trimEnd()}${tail}` : l)).join('\n') : `${c.body.trimEnd()}\n\n해설: ${link(name, CLAIM_LINK_LABEL)}\n`;
    save(c.file, c.data, body);
  }

  // 해설 → 출처·원자 노트·주제·원문
  const ex = readDoc(explainerFile(id));
  const topics = [...new Set<string>([...claims.flatMap((c: { data: Record<string, any> }) => (Array.isArray(c.data.topics) ? c.data.topics : [])), ...(Array.isArray(src.data.topics) ? src.data.topics : [])].map(String))].filter(
    (t) => t === path.basename(t) && fs.existsSync(kpath('topics', `${t}.md`)),
  );
  const names = claims.map((c: { name: string }) => c.name);
  const reflected = claims.length ? claims.every((c: { data: Record<string, any> }) => c.data.reflected !== false) : src.data.reflected === true;
  const d = ex.data;
  save(
    explainerFile(id),
    {
      type: 'explainer',
      title: d.title,
      sources: [id],
      source: src.data.source,
      raw: src.data.raw,
      claims: names.length ? names : undefined,
      topics: topics.length ? topics : undefined,
      tags: d.tags,
      created: d.created,
      processed_by: d.processed_by,
      reviewed: d.reviewed,
      reflected,
      explain: d.explain,
      partial: d.partial,
      verify: d.verify,
    },
    `${prose(ex.body)}\n\n${renderLinks(id, src.data, names, topics)}`,
  );
  return touched;
}

/** 해설 노트의 인용이 지금 원문에 없는가(원문을 다시 수집해 글이 바뀐 경우). 이런 해설은 새로 써야 한다 */
export function staleExplainer(id: string): boolean {
  if (!explainerExists(id)) return false;
  const raw = rawBody(id);
  return evidenceQuotes(readDoc(explainerFile(id)).body, EXPLAIN_SECTIONS.evidence).some((q) => !evidenceInRaw(q, raw));
}

/** 해설을 노트로 쓰고 이웃과 연결한다. 출처 노트가 먼저 있어야 한다. 쓴(바뀐) 파일의 상대 경로를 돌려준다 */
export function writeExplainer(id: string, e: Explained, provider: string): string[] {
  if (!validId(id) || !fs.existsSync(sourceFile(id))) throw new Error(`출처 노트 없음: ${id}`);
  const src = readDoc(sourceFile(id)).data;
  writeFile(
    explainerFile(id),
    stringifyDoc(
      {
        type: 'explainer',
        title: `해설: ${flat(src.title)}`,
        sources: [id],
        tags: src.tags,
        created: now(),
        processed_by: provider,
        reviewed: e.reviewed,
        reflected: false,
        explain: EXPLAIN_VERSION,
        partial: e.total > e.covered ? `${e.covered}/${e.total}` : undefined,
        verify: e.loose_numbers?.length ? '수치 원문 대조 필요' : undefined,
      },
      renderExplainer(String(src.title), e),
    ),
  );
  return [...new Set([explainerRel(id), ...connectExplainer(id)])];
}

/** 해설 노트가 갖춰야 할 것(verify가 쓴다). links는 본문의 위키링크 이름들. 문제 문자열 목록을 돌려준다 */
export function checkExplainerNote(data: Record<string, any>, body: string, links: string[]): string[] {
  const out: string[] = [];
  const sources: string[] = Array.isArray(data.sources) ? data.sources.map(String) : [];
  if (!sectionText(body, EXPLAIN_SECTIONS.summary).trim()) out.push(`${EXPLAIN_SECTIONS.summary} 누락`);
  if (data.raw && !links.includes(path.basename(String(data.raw), '.md'))) out.push('원문 링크 누락');
  for (const key of ['claims', 'topics'] as const) {
    if (data[key] === undefined) continue;
    if (!Array.isArray(data[key])) out.push(`${key}는 이름 리스트여야 함`);
    else for (const n of data[key]) if (!links.includes(String(n))) out.push(`${key} 링크 누락(${String(n).slice(0, 30)})`);
  }
  const quotes = evidenceQuotes(body, EXPLAIN_SECTIONS.evidence);
  if (!quotes.length) return [...out, '근거 인용 누락'];
  const raws = sources.map((s) => rawBody(s));
  for (const q of quotes) if (!raws.some((r) => evidenceInRaw(q, r))) out.push(`근거가 원문에 없음: "${q.slice(0, 30)}"`);
  return out;
}
