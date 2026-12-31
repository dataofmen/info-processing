/**
 * 원자 노트 형식 2판(D24). 증류(reduce)와 재증류(redistill)가 함께 쓰는, 모델과 무관한 규칙.
 *
 * 노트 하나는 "주장 → 맥락 → 근거(원문 구절) → 조건과 한계 → 열린 질문" 순서다.
 * - 주장 본문은 출처를 몰라도 읽히게 쓴다. 누가 어떤 상황에서 한 말인지는 `## 맥락`에 둔다.
 * - `## 근거`의 인용은 코드가 원문(raw)과 대조한다. 원문에 없는 구절만 가진 주장은 노트가 되지 않는다.
 * - 열린 질문은 읽는 사람이 생각을 이어 가게 하는 질문이다(답을 대신 내리지 않는다).
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, kpath } from './config.ts';
import { readDoc } from './util.ts';
import { lintProse } from './writing.ts';

export const DISTILL_VERSION = 2;

/** 근거의 종류. 속성 UI에서 고르기 쉽게 한 낱말 */
export const EVIDENCE = ['데이터', '사례', '경험', '의견', '문서'] as const;
export type Evidence = (typeof EVIDENCE)[number];

export type Quote = { text: string; gloss?: string };
export type Claim = {
  title: string;
  /** 주장과 그 이유. 글·작성자를 가리키지 않는다 */
  body: string;
  /** 이 노트를 읽는 데 필요한 용어 풀이. 원문 밖의 일반 뜻이면 끝에 (추정)이 붙는다 */
  terms?: Term[];
  /** 누가, 어떤 상황·대상에서, 무엇을 근거로 한 말인가 */
  context: string;
  evidence?: Evidence;
  /** 원문 그대로의 구절. 코드가 대조한 것만 남는다 */
  quotes: Quote[];
  /** 성립 조건·한계. 증류기의 판단이면 끝에 (추정) */
  limits: string[];
  question?: string;
  verify_numbers?: boolean;
  /** 제목·본문에 있지만 원문에서 찾지 못한 숫자. 있으면 노트에 '수치 대조 필요'를 단다 */
  loose_numbers?: string[];
  /** 쓰기 전에 문장마다 원문과 대조한 모델(전수 검수를 거친 노트만) */
  reviewed?: string;
};

// ---------------- 원문 읽기 ----------------
/** 출처 id의 원문 본문. 없으면 null */
export function rawBody(sourceId: string): string | null {
  if (!/^[\w.-]+$/.test(sourceId)) return null;
  const note = kpath('notes', 'sources', `${sourceId}.md`);
  if (!fs.existsSync(note)) return null;
  const rel = String(readDoc(note).data.raw || '');
  const file = path.resolve(config.knowledgeDir, rel);
  if (!rel.startsWith('raw/') || !file.startsWith(path.join(config.knowledgeDir, 'raw') + path.sep) || !fs.existsSync(file)) return null;
  return readDoc(file).body;
}

/** LLM에 줄 본문: 글이 아닌 덩어리(SVG·스크립트·data URI)를 뺀다. raw 파일은 그대로다 */
export function forLlm(raw: string): string {
  return raw
    .replace(/<(svg|style|script)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

/** 댓글을 뺀 본문 길이. X 글은 댓글이 본문보다 길 때가 많아 노트 개수를 부풀린다 */
export function mainLength(text: string): number {
  const i = text.search(/\n## Comments\s*\n/);
  return (i < 0 ? text : text.slice(0, i)).trim().length;
}

/** 본문 분량에 맞춘 노트 개수 상한. 채우라는 뜻이 아니라 넘지 말라는 뜻이다 */
export function maxClaims(chars: number): number {
  if (chars < 1000) return 1;
  if (chars < 3000) return 2;
  if (chars < 6000) return 3;
  if (chars < 10000) return 4;
  return 5;
}

/** 긴 글을 문단 경계에서 나눈다. max개를 넘는 뒷부분은 버리고, 덮은 글자 수를 함께 돌려준다 */
export function splitForLlm(text: string, size: number, max: number): { parts: string[]; covered: number } {
  const parts: string[] = [];
  let at = 0;
  while (at < text.length && parts.length < max) {
    let end = Math.min(text.length, at + size);
    if (end < text.length) {
      const window = text.slice(at, end);
      const floor = Math.floor(size * 0.6);
      const cut = Math.max(window.lastIndexOf('\n<!-- p.'), window.lastIndexOf('\n## '), window.lastIndexOf('\n\n'));
      const soft = cut >= floor ? cut : window.lastIndexOf('\n');
      if (soft >= floor) end = at + soft;
    }
    parts.push(text.slice(at, end));
    at = end;
  }
  return { parts, covered: at };
}

// ---------------- 근거 구절 대조 ----------------
const MIN_QUOTE = 8;
export const MAX_QUOTE = 400;

/**
 * 대조용 정규화. 줄바꿈·띄어쓰기·강조·따옴표 모양·마크다운 링크와 이스케이프·PDF 쪽 표시는 무시한다.
 * 낱말이 바뀌거나 요약·번역된 구절은 통과하지 못한다.
 */
const plain = (s: string) =>
  s
    .normalize('NFC')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))*\)/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[*_`#>[\]​-‍﻿]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();

/** 구절이 원문에 있는가. 말줄임(…, ...)으로 이은 구절은 조각마다 따로 찾는다 */
export function evidenceInRaw(quote: string, raw: string | null): boolean {
  if (!raw) return false;
  const hay = plain(raw);
  const pieces = quote
    .split(/…+|\.{3,}|\(중략\)|\[중략\]/)
    .map(plain)
    .filter(Boolean);
  return pieces.length > 0 && pieces.join('').length >= MIN_QUOTE && pieces.every((p) => hay.includes(p));
}

/**
 * 글에 나온 숫자 가운데 원문에 없는 것(두 자리 이상이거나 소수). 지어낸 수치·잘못 옮긴 수치를 잡는다.
 * 단위를 바꿔 쓴 숫자(1.5 million → 150만)도 걸리므로 버리지는 않고 표시만 한다.
 */
/** 원문의 "63.6 billion"·"3B"를 한국어 단위로 옮긴 표현("636억"). 단위를 정확히 옮긴 숫자는 지어낸 것이 아니다. 단위까지 맞아야 한다("8B"가 "80%"를 통과시키지 않게) */
const digits = (s: string) => s.replace(/(?<=\d),(?=\d)/g, '').replace(/(?<![\d.])\.(?=\d)/g, '0.');
function koreanUnits(raw: string): Set<string> {
  const out = new Set<string>();
  const scale: Record<string, number> = { thousand: 1e3, k: 1e3, million: 1e6, m: 1e6, billion: 1e9, bn: 1e9, b: 1e9, trillion: 1e12, t: 1e12 };
  const add = (n: number, unit = '') => out.add(`${Number(n.toPrecision(12))}${unit}`);
  for (const m of digits(raw).matchAll(/(\d+(?:\.\d+)?)[ -]?(thousand|million|billion|trillion|bn|[kmbt])(?![a-z])/gi)) {
    const v = Math.round(Number(m[1]) * scale[m[2].toLowerCase()]);
    add(v);
    for (const [unit, name] of [[1e4, '만'], [1e8, '억'], [1e12, '조']] as const) if (v >= unit) add(v / unit, name);
    // "1조 1910억"처럼 나눠 쓴 꼴. 앞자리만 쓴 것("1조")은 되지만 뒷자리만 떼어 쓴 "1910억"은 다른 금액이다
    const units: [number, string][] = [[Math.floor(v / 1e12), '조'], [Math.floor((v % 1e12) / 1e8), '억'], [Math.floor((v % 1e8) / 1e4), '만']];
    const shown = units.filter(([n]) => n).map(([n, name]) => `${n}${name}`);
    for (let i = 1; i <= shown.length; i++) out.add(shown.slice(0, i).join(''));
  }
  return out;
}

export function numbersNotInRaw(text: string, raw: string): string[] {
  // 숫자 토큰끼리 비교한다(12가 312 안에 들어 있다고 통과하지 않게). 1,200과 1200은 같은 숫자다
  // .69와 0.69도 같은 숫자다. "300~500억"의 300과 "150여만"의 150에도 뒤의 단위가 걸린다
  const tokens = (s: string) => [...digits(s).matchAll(/(\d+(?:\.\d+)?)(?=(?:\s?[~〜∼–-]\s?\d+(?:\.\d+)?)?여?\s?([만억조])?)/g)].map((m) => ({ n: m[1], unit: m[2] || '' }));
  const known = new Set(tokens(raw).map((t) => t.n));
  const scaled = koreanUnits(raw);
  // 이어 쓴 금액("1조 1910억")은 한 숫자로 본다. 원문의 단위를 정확히 옮긴 것이면 그 부분은 더 따지지 않는다
  const rest = digits(text).replace(/\d+조\s?\d+억(?:\s?\d+만)?|\d+억\s?\d+만/g, (m) => (scaled.has(m.replace(/\s/g, '')) ? ' ' : m));
  return [...new Set(tokens(rest).filter(({ n, unit }) => (n.includes('.') || n.length >= 2) && !known.has(n) && !scaled.has(n + unit)).map((t) => t.n))];
}

/** 원문에 없는 뜻풀이나 해석에 붙이는 표시 */
export const isGuess = (text: string) => /\(추정\)[.。]?$/.test(text.trim());
export const asGuess = (text: string) => (isGuess(text) ? text : `${text.trim()} (추정)`);

// ---------------- 문체·형식 규칙 ----------------
/** 모델이 문자열 자리에 {text: "…"} 같은 객체를 주면 안의 글을 꺼낸다. 글이 없으면 빈 문자열이다("[object Object]"를 노트에 쓰지 않는다) */
const str = (v: any): string => (v && typeof v === 'object' ? (Array.isArray(v) ? v.map(str).filter(Boolean).join(' ') : str(['text', 'sentence', 'line', 'content', 'value'].map((k) => v[k]).find((x) => typeof x === 'string') ?? '')) : String(v ?? ''));
export const flat = (s: unknown) => str(s).replace(/\s+/g, ' ').trim();
/** 노트에 쓸 때: [[...]]가 위키링크가 되지 않게, 줄 첫머리 #가 제목이 되지 않게 */
export const safe = (s: string) => s.replace(/\[\[/g, '[').replace(/\]\]/g, ']');
const para = (s: unknown) =>
  safe(str(s))
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(#+|>|---+)\s*/, '').trim())
    .filter(Boolean)
    .join('\n\n');

const SOURCE_REF = /(작성자|글쓴이|필자|저자|발표자)(는|가|의|도|에 따르면)|원문(은|에서|에 따르면|에는|이 |의 )|이 (글|영상|기사|논문|보고서|스레드|트윗|게시물|문서)(은|는|에서|의|이|에)|본문(에서|은|에는)/;
const ENDING = /(니다|세요|해요|돼요|어요|아요|에요|예요|군요|네요|까요|나요|죠)[.!?…"')\]]*(?=\s|$)/g;
/** 합니다체·해요체로 끝나는 문장이 있는가. "아니다"처럼 받침 ㅂ 없이 "니다"로 끝나는 평서형은 제외한다 */
export const polite = (text: string) =>
  [...text.matchAll(ENDING)].some((m) => {
    if (m[1] !== '니다') return true;
    const prev = text.charCodeAt(m.index! - 1) - 0xac00;
    return prev >= 0 && prev < 11172 && prev % 28 === 17;
  });

export const isClaimSentence = (title: string) => title.endsWith('다') && !polite(title);

/** 용어 풀이. 원문이 아니라 일반 지식으로 푼 뜻일 수 있어 본문과 따로 둔다 */
export type Term = { term: string; text: string };
const normalizeTerms = (v: unknown): Term[] =>
  (Array.isArray(v) ? v : [])
    .map((t: any) => ({ term: safe(flat(t?.term)).replace(/[*_`]/g, '').slice(0, 80).trim(), text: safe(flat(t?.text)) }))
    .filter((t) => t.term && t.text)
    .slice(0, 4);

/** LLM이 준 주장 하나를 다듬는다. 제목·본문이 없으면 null */
export function normalizeClaim(c: any): Claim | null {
  const title = safe(flat(c?.title)).replace(/[.。]+$/, '');
  const body = para(c?.body);
  if (!title || !body) return null;
  const evidence = EVIDENCE.find((e) => e === flat(c.evidence));
  const quotes: Quote[] = (Array.isArray(c.quotes) ? c.quotes : [])
    .map((q: any) => ({ text: flat(typeof q === 'string' ? q : q?.text).slice(0, MAX_QUOTE), gloss: flat(typeof q === 'string' ? '' : q?.gloss) || undefined }))
    .filter((q: Quote) => q.text);
  const limits = (Array.isArray(c.limits) ? c.limits : c.limits ? [c.limits] : []).map((l: unknown) => safe(flat(l)).replace(/^[-*]\s*/, '')).filter(Boolean).slice(0, 3);
  return { title, body, terms: normalizeTerms(c.terms), context: safe(flat(c.context)), evidence, quotes, limits, question: safe(flat(c.question)).replace(/^[-*]\s*/, '') || undefined, verify_numbers: c.verify_numbers === true };
}

/** 노트의 꼴에 관한 위반(긴 문장·번역하지 않은 표현은 빼고). 항목마다 문구가 늘 같다 */
export function lintForm(c: Claim): string[] {
  const out: string[] = [];
  if (c.title.length < 12 || c.title.length > 60) out.push('title은 12~60자');
  if (!isClaimSentence(c.title)) out.push('title은 평서체(…다)');
  if (SOURCE_REF.test(c.body)) out.push('body가 글·작성자를 가리킴(그 내용은 context로)');
  if ([c.body, c.context, ...c.limits, ...c.quotes.map((q) => q.gloss || ''), ...(c.terms || []).map((t) => t.text)].some(polite)) out.push('평서체(…다)로 쓸 것');
  if (c.context.length < 15) out.push('context 누락');
  if (c.body.length > 700) out.push('body가 너무 김(700자 이내)');
  return out;
}

/** 형식 규칙 위반 목록. 비어 있으면 통과 */
export const lintClaim = (c: Claim): string[] => [...lintForm(c), ...lintProse([c.body, c.context, ...c.quotes.map((q) => q.gloss), ...c.limits, c.question, ...(c.terms || []).map((t) => t.text)])];

// ---------------- 노트 본문 ----------------
/** `출처:` 줄을 뺀 원자 노트 본문 */
export function renderClaim(c: Claim, opts: { warn?: string } = {}): string {
  const quotes = c.quotes.map((q) => `> ${safe(q.text)}${q.gloss ? `\n\n— ${safe(q.gloss)}` : ''}`).join('\n\n');
  return [
    `# ${c.title}`,
    `${opts.warn ? `> ⚠️ ${opts.warn}\n\n` : ''}${c.body}`,
    c.terms?.length && `## 용어\n${c.terms.map((t) => `- **${t.term}** — ${t.text}`).join('\n')}`,
    c.context && `## 맥락\n${c.context}`,
    quotes && `## 근거\n${quotes}`,
    c.limits.length && `## 조건과 한계\n${c.limits.map((l) => `- ${l}`).join('\n')}`,
    c.question && `## 열린 질문\n- ${c.question}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export const sectionText = (body: string, heading: string) => body.match(new RegExp(`(?:^|\\n)## ${heading}\\n([\\s\\S]*?)(?=\\n## |\\n---\\n|$)`))?.[1] || '';

/** 노트 본문의 `## 근거`(해설 노트는 `## 근거와 사례`)에서 인용 구절만 뽑는다(verify가 원문과 다시 대조한다) */
export function evidenceQuotes(body: string, heading = '근거'): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of `${sectionText(body, heading)}\n`.split('\n')) {
    if (/^>\s?/.test(line)) cur.push(line.replace(/^>\s?/, ''));
    else if (cur.length) {
      out.push(cur.join(' ').trim());
      cur = [];
    }
  }
  return out.filter(Boolean);
}

/** 2판 원자 노트가 갖춰야 할 것. 문제 문자열 목록을 돌려준다 */
export function checkClaimNote(data: Record<string, any>, body: string): string[] {
  if (!(Number(data.distill) >= DISTILL_VERSION)) return [];
  const out: string[] = [];
  if (!sectionText(body, '맥락').trim()) out.push('맥락 누락');
  const quotes = evidenceQuotes(body);
  if (!quotes.length) return [...out, '근거 인용 누락'];
  const raws = (Array.isArray(data.sources) ? data.sources : []).map((s: unknown) => rawBody(String(s)));
  for (const q of quotes) if (!raws.some((r: string | null) => evidenceInRaw(q, r))) out.push(`근거가 원문에 없음: "${q.slice(0, 30)}"`);
  return out;
}
