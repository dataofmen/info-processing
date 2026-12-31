export type TextEntity = { type?: string; url?: string };
export type ParsedCapture = { urls: string[]; deep: boolean; memo?: string };

// 둥근 따옴표·낫표·전각 괄호와 전각 구두점은 주소에 그대로 쓰이지 않으므로 거기서 끊는다. 짝이 맞는 따옴표가 물음표 뒤의 값으로 온 것(?q=「책」)만 주소로 본다
const RAW_URL_RE = /https?:\/\/(?:(?<=\?[^\s]*[=+])(?:“[^\s“”]*”|‘[^\s‘’]*’|「[^\s「」]*」|『[^\s『』]*』|《[^\s《》]*》|〈[^\s〈〉]*〉|【[^\s【】]*】|（[^\s（）]*）)|[^\s<>"'“”‘’„«»「」『』【】〔〕〈〉《》（）、。，；：！？…])+/gi;
const TRAILING_PUNCT_RE = /(?:[.,;:!?'"`|]|\*\*)+$/;
/** 주소 끝에 띄어쓰기 없이 붙은 조사. 바로 앞이 ASCII일 때만 뗀다(한글 경로의 끝 글자는 남긴다). '-'·'_' 뒤는 이어지는 낱말이다(/너와_나) */
const JOSA_RE = /(?<=[!-,.-^`-~”’」』》〉】）])(?:을|를|은|는|이|가|의|에|에서|에는|에도|으로|로|와|과|랑|이랑|도|만|까지|부터|보다|처럼|이나|나|이라는|라는|입니다|이다)$/;
/** 검색어처럼 글이 들어가는 물음표 값. 끝 글자가 조사처럼 보여도 검색어의 일부다(?q=AI로) */
const TEXT_QUERY_RE = /[?&](?:q|query|search|keyword|text|title|name|tag|wd)=[^&#]*$/i;
/** 조사이기도 하지만 홀로 한 낱말일 수 있는 글자. 경로 한 칸이 이것뿐이면 주소다(example.com/나). "/를"은 주소일 수 없어 뗀다 */
const WORD_JOSA_RE = /\/(?:이|가|의|로|와|과|랑|도|만|나)$/;
/** 닫는 괄호·따옴표·Markdown 표시 바로 뒤의 조사는 검색어일 수 없다(…?q=abc)를) */
const AFTER_CLOSER_RE = /[)\]}>"'”’」』》〉】）*~`][가-힣]+$/;
/** ends: 주소 뒤로 그 줄에 글이 더 없다(닫는 기호, '!', 다음 주소는 글로 보지 않는다). 글이 이어지면 "https://e.com/의 글"의 의는 조사다 */
const cutJosa = (u: string, ends: boolean) => ((TEXT_QUERY_RE.test(u) && !AFTER_CLOSER_RE.test(u)) || (ends && WORD_JOSA_RE.test(u)) ? u : u.replace(JOSA_RE, ''));
/** 호스트 끝 이름이 영문으로 시작해 한글로 끝나면 한글부터는 주소가 아니다(naver.com에서). 한글 도메인은 라벨 전체가 한글이라 걸리지 않는다 */
const HOST_JOSA_RE = /^(https?:\/\/(?:[^/?#]*\.)?[a-z0-9-]*[a-z0-9])[가-힣]+(?=[/?#:]|$)/i;
/** 붙어 있는 다음 주소의 시작. web.archive.org/…/https://… 나 ?url=https://… 처럼 주소 안에 든 주소는 나누지 않는다 */
const NEXT_URL_RE = /(?<![/=?&#:])https?:\/\//gi;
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
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['（', '）'],
]);

/** 공백 없이 이어진 문자열에서 첫 주소가 끝나는 자리까지만 남긴다. prev는 바로 앞 글자다 */
function cutUrl(raw: string, prev: string): string {
  const ends = [raw.indexOf(']('), prev === '<' ? raw.indexOf('|') : -1]; // [주소](주소), <주소|제목>
  NEXT_URL_RE.lastIndex = 1;
  ends.push(NEXT_URL_RE.exec(raw)?.index ?? -1, raw.match(HOST_JOSA_RE)?.[1].length ?? -1);
  return raw.slice(0, Math.min(raw.length, ...ends.filter((i) => i > 0)));
}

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
  const re = new RegExp(RAW_URL_RE);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    const raw = cutUrl(m[0], text[start - 1] ?? '');
    re.lastIndex = start + raw.length;
    const bare = trimUrl(raw); // 끝의 닫는 기호나 문장 부호가 떨어졌으면 주소는 거기서 끝난 것이다
    const clean = trimUrl(cutJosa(bare, bare !== raw || !/^[^\S\n]+["'“‘「『《〈]?(?!https?:)[\p{L}\p{N}]/iu.test(text.slice(start + raw.length))));
    const strippedTail = raw.slice(clean.length);
    let before = text.slice(lastIndex, start);
    let nextIndex = start + raw.length;
    const prev = before.length ? before[before.length - 1] : '';
    const closer = OPENERS.get(prev);
    if (closer && strippedTail.includes(closer)) {
      before = before.slice(0, -1);
    } else if (closer && text[nextIndex] === closer) {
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

  const { deep, memo } = parseDeepAndMemo(remainder.replace(/\[\s*\]/g, ' ').replace(/<\s*\|([^>]*)>/g, ' $1 '));
  return { urls, deep, memo };
}
