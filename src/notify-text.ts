// 텔레그램 알림 문구. 사람이 읽는 문장만 만들고, 추출기 이름 같은 내부 정보는 넣지 않는다.

export type SourceInfo = { title?: string; platform?: string; author?: string };
export type TextLinkEntity = { type: 'text_link'; offset: number; length: number; url: string };
export type NotifyMessage = { text: string; entities?: TextLinkEntity[] };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).toWellFormed()}…` : s.toWellFormed());

function createMessageBuilder() {
  let text = '';
  const entities: TextLinkEntity[] = [];
  return {
    add(s: string) {
      text += s;
    },
    line(s = '') {
      if (text) text += '\n';
      text += s;
    },
    link(label: string, url: string | undefined) {
      const safe = label.toWellFormed();
      if (url && safe.length > 0) {
        entities.push({ type: 'text_link', offset: text.length, length: safe.length, url });
      }
      text += safe;
    },
    build(): NotifyMessage {
      return entities.length ? { text, entities } : { text };
    },
  };
}

/** 알림에 쓸 글 이름. X 글은 제목이 "Post by @x on X"처럼 기계적이라 "@x의 X 게시물"로 바꾼다. 롱폼 아티클은 글쓴이가 붙인 제목이 따로 있어 그 제목을 쓴다. */
export function sourceLabel(s: SourceInfo): string {
  const title = (s.title || '').trim();
  if (s.platform === 'x') {
    const handle = (s.author || '').match(/@(\w+)/)?.[1] || title.match(/@(\w+)/)?.[1];
    if (handle) {
      const text = title.match(/ on X: (.+)$/)?.[1]?.trim();
      if (!text && title && !/ on X$/.test(title)) return `@${handle}의 X 아티클 — ${clip(title, 60)}`;
      return `@${handle}의 X 게시물${text ? ` — ${clip(text, 60)}` : ''}`;
    }
  }
  return clip(title || '제목 없는 글', 80);
}

/** 원문 수집이 끝났을 때. 노트는 아직이므로 다음 단계가 이어진다는 것을 함께 알린다. */
export function capturedMessage(s: SourceInfo & { images: number; partial?: boolean }, links?: Links): NotifyMessage {
  const b = createMessageBuilder();
  b.line(`📥 원문 저장: ${sourceLabel(s)}${s.images ? ` (이미지 ${s.images}장)` : ''}`);
  b.line(s.partial ? '⚠️ 본문이 짧습니다(부분 저장). 필요하면 Web Clipper 파일로 다시 보내 주세요.' : '→ 분류·노트 작성은 곧 이어서 진행됩니다');
  appendLinks(b, links, { raw: true });
  return b.build();
}

/** 웹 UI의 노트 주소. web이 비면 링크를 만들지 않는다 */
export function noteUrl(web: string | undefined, name: string): string | undefined {
  // 잘린 서로게이트(slugify가 60자에서 이모지를 반으로 자름)는 파일 시스템처럼 U+FFFD로 바꿔야 encodeURIComponent가 던지지 않는다
  return web ? `${web}/n/${encodeURIComponent(name.toWellFormed())}` : undefined;
}

/** 링크를 만들 재료: 웹 UI 주소와 글 id. 원자 노트는 파일 이름(확장자 없음)을 준다 */
export type Links = { web?: string; id?: string; claimNames?: string[] };

const MAX_CLAIM_LINKS = 5;

function appendLinks(
  b: ReturnType<typeof createMessageBuilder>,
  l: Links | undefined,
  what: { raw?: boolean; source?: boolean; explainer?: boolean; claims?: boolean; ops?: boolean },
) {
  if (!l?.web || !l.id) return;
  const head: [string, string | undefined][] = [];
  if (what.explainer) head.push(['해설', noteUrl(l.web, `${l.id}.explainer`)]);
  if (what.source) head.push(['출처 노트', noteUrl(l.web, l.id)]);
  if (what.raw) head.push(['원문', noteUrl(l.web, `${l.id}.raw`)]);
  if (what.ops) head.push(['운영 화면', `${l.web}/ops`]);
  if (head.length) {
    b.line('🔗 ');
    head.forEach(([label, url], i) => {
      if (i > 0) b.add(' · ');
      b.link(label, url);
    });
  }
  if (what.claims && l.claimNames?.length) {
    for (const n of l.claimNames.slice(0, MAX_CLAIM_LINKS)) {
      b.line('· ');
      b.link(clip(n, 60), noteUrl(l.web, n));
    }
    if (l.claimNames.length > MAX_CLAIM_LINKS) {
      b.line(`· 외 ${l.claimNames.length - MAX_CLAIM_LINKS}개는 `);
      b.link('출처 노트', noteUrl(l.web, l.id));
      b.add('에서');
    }
  }
}

export type ProcessOutcome =
  | { kind: 'notes'; claims: number; explainer: boolean; demoted?: boolean }
  | { kind: 'archive' }
  /** rawSaved: 원문 파일이 지금 저장소에 있는가. 주지 않으면 원문이 남아 있다고 말하지 않는다 */
  | { kind: 'failed'; error: string; rawSaved?: boolean };

/** 분류·노트 작성 단계가 그 글에 대해 끝났을 때(성공, 보관만, 실패). 사용량 제한으로 미룬 경우는 알리지 않는다. */
export function processedMessage(s: SourceInfo, o: ProcessOutcome, links?: Links): NotifyMessage {
  const label = sourceLabel(s);
  const b = createMessageBuilder();
  if (o.kind === 'archive') {
    b.line(`🗂️ 보관만 함: ${label}`);
    b.line('노트로 만들 만한 내용이 아니라고 분류해 원문만 남겼습니다');
    appendLinks(b, links, { raw: true });
    return b.build();
  }
  if (o.kind === 'failed') {
    b.line(`❌ 노트 작성 실패: ${label}`);
    b.line(clip(o.error, 200));
    const saved = o.rawSaved === undefined ? '' : o.rawSaved ? '원문은 저장돼 있습니다. ' : '원문 파일이 없어 다시 수집해야 합니다. ';
    b.line(`→ ${saved}웹 UI /ops에서 확인하거나 맥미니에서 npm run cli -- retry 로 다시 시도할 수 있습니다`);
    appendLinks(b, links, { raw: o.rawSaved !== false, ops: true });
    return b.build();
  }
  // light는 원래 원자 노트를 만들지 않는다. "뽑을 내용 없음"은 deep에서 근거 있는 주장이 하나도 안 나와 내려간 경우뿐이다
  const parts = o.claims
    ? [`원자 노트 ${o.claims}개`]
    : [o.demoted ? '출처 노트만(근거 있는 핵심 주장을 뽑지 못해 가볍게로 내림)' : '출처 노트(가볍게 분류: 원자 노트 없이 요약만)'];
  if (o.explainer) parts.push('해설 노트 1개');
  b.line(`📝 노트 작성 완료: ${label}`);
  b.line(parts.join(' · '));
  appendLinks(b, links, { explainer: o.explainer, source: true, claims: true });
  return b.build();
}

/** AI 모델에 연결하지 못해 노트 작성이 멈췄을 때. 원문은 이미 저장돼 있고, 연결되면 다음 실행에서 이어 간다 */
export function outageMessage(error: string, web?: string): NotifyMessage {
  const b = createMessageBuilder();
  b.line('⏸️ AI 모델에 연결하지 못해 노트 작성을 멈췄습니다');
  b.line(clip(error, 200));
  b.line('→ Mac mini에서 agy와 claude의 로그인 상태를 확인해 주세요. 연결되면 다음 실행에서 이어서 씁니다');
  if (web) {
    b.line('🔗 ');
    b.link('운영 화면', `${web}/ops`);
  }
  return b.build();
}
