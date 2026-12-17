// 텔레그램 알림 문구. 사람이 읽는 문장만 만들고, 추출기 이름 같은 내부 정보는 넣지 않는다.

export type SourceInfo = { title?: string; platform?: string; author?: string };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** 알림에 쓸 글 이름. X 글은 제목이 "Post by @x on X"처럼 기계적이라 "@x의 X 게시물"로 바꾼다. */
export function sourceLabel(s: SourceInfo): string {
  const title = (s.title || '').trim();
  if (s.platform === 'x') {
    const handle = (s.author || '').match(/@(\w+)/)?.[1] || title.match(/@(\w+)/)?.[1];
    if (handle) {
      const text = title.match(/ on X: (.+)$/)?.[1]?.trim();
      return `@${handle}의 X 게시물${text ? ` — ${clip(text, 60)}` : ''}`;
    }
  }
  return clip(title || '제목 없는 글', 80);
}

/** 원문 수집이 끝났을 때. 노트는 아직이므로 다음 단계가 이어진다는 것을 함께 알린다. */
export function capturedMessage(s: SourceInfo & { images: number; partial?: boolean }): string {
  const lines = [`📥 원문 저장: ${sourceLabel(s)}${s.images ? ` (이미지 ${s.images}장)` : ''}`];
  lines.push(s.partial ? '⚠️ 본문이 짧습니다(부분 저장). 필요하면 Web Clipper 파일로 다시 보내 주세요.' : '→ 분류·노트 작성은 곧 이어서 진행됩니다');
  return lines.join('\n');
}

export type ProcessOutcome =
  | { kind: 'notes'; claims: number; explainer: boolean; demoted?: boolean }
  | { kind: 'archive' }
  | { kind: 'failed'; error: string };

/** 분류·노트 작성 단계가 그 글에 대해 끝났을 때(성공, 보관만, 실패). 사용량 제한으로 미룬 경우는 알리지 않는다. */
export function processedMessage(s: SourceInfo, o: ProcessOutcome): string {
  const label = sourceLabel(s);
  if (o.kind === 'archive') return `🗂️ 보관만 함: ${label}\n노트로 만들 만한 내용이 아니라고 분류해 원문만 남겼습니다`;
  if (o.kind === 'failed') return `❌ 노트 작성 실패: ${label}\n${clip(o.error, 200)}\n→ 원문은 저장돼 있습니다. 웹 UI /ops에서 확인하거나 retry로 다시 시도할 수 있습니다`;
  // light는 원래 원자 노트를 만들지 않는다. "뽑을 내용 없음"은 deep에서 근거 있는 주장이 하나도 안 나와 내려간 경우뿐이다
  const parts = o.claims
    ? [`원자 노트 ${o.claims}개`]
    : [o.demoted ? '출처 노트만(근거 있는 핵심 주장을 뽑지 못해 가볍게로 내림)' : '출처 노트(가볍게 분류: 원자 노트 없이 요약만)'];
  if (o.explainer) parts.push('해설 노트 1개');
  return `📝 노트 작성 완료: ${label}\n${parts.join(' · ')}`;
}
