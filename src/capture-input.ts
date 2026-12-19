export type TextEntity = { type?: string; url?: string };
export type ParsedCapture = { urls: string[]; deep: boolean; memo?: string };

const RAW_URL_RE = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"`]+$/;
const CLOSERS = new Map<string, string>([
  [')', '('],
  [']', '['],
  ['}', '{'],
  ['>', '<'],
]);
const OPENERS = new Map<string, string>([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
]);

function trimUrl(raw: string): string {
  let u = raw;
  while (u) {
    const stripped = u.replace(TRAILING_PUNCT_RE, '');
    if (stripped !== u) {
      u = stripped;
      continue;
    }
    const last = u[u.length - 1];
    const open = CLOSERS.get(last);
    if (!open) break;
    let opens = 0;
    let closes = 0;
    for (const ch of u) {
      if (ch === open) opens++;
      else if (ch === last) closes++;
    }
    if (closes > opens) {
      u = u.slice(0, -1);
      continue;
    }
    break;
  }
  return u;
}

function parseDeepAndMemo(raw: string): { deep: boolean; memo?: string } {
  const trimmed = raw.trim();
  const deep = trimmed.startsWith('!') || /(?:^|\s)!(?=\s|$)/.test(trimmed);
  const memo = trimmed
    .replace(/^!+\s*/, '')
    .replace(/(?:^|\s)!(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { deep, memo: memo || undefined };
}

export function parseCaption(caption: string | undefined): { deep: boolean; memo?: string } {
  return parseDeepAndMemo(caption || '');
}

export function parseCaptureText(text: string, entities: TextEntity[] = []): ParsedCapture {
  const seen = new Set<string>();
  const urls: string[] = [];
  const pushUrl = (candidate: string) => {
    const u = trimUrl(candidate.trim());
    if (!/^https?:\/\//i.test(u) || seen.has(u)) return;
    seen.add(u);
    urls.push(u);
  };

  let remainder = '';
  let lastIndex = 0;
  for (const m of text.matchAll(RAW_URL_RE)) {
    const start = m.index ?? 0;
    const raw = m[0];
    const clean = trimUrl(raw);
    const strippedTail = raw.slice(clean.length);
    let before = text.slice(lastIndex, start);
    let nextIndex = start + raw.length;
    const prev = before.length ? before[before.length - 1] : '';
    const closer = OPENERS.get(prev);
    if (closer && strippedTail.includes(closer)) {
      before = before.slice(0, -1);
    } else if (prev === '<' && text[nextIndex] === '>') {
      before = before.slice(0, -1);
      nextIndex += 1;
    }
    remainder += before + ' ';
    lastIndex = nextIndex;
    pushUrl(clean);
  }
  remainder += text.slice(lastIndex);

  for (const entity of entities) {
    if (entity?.type === 'text_link' && typeof entity.url === 'string') pushUrl(entity.url);
  }

  const { deep, memo } = parseDeepAndMemo(remainder);
  return { urls, deep, memo };
}
