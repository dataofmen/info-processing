import test from 'node:test';
import assert from 'node:assert/strict';

const { sourceLabel, capturedMessage, processedMessage, noteUrl } = await import('../src/notify-text.ts');

test('sourceLabel turns mechanical X titles into "@handle의 X 게시물"', () => {
  // defuddle:twitter 실제 수집 예(20261217-x-15ce439b)
  assert.equal(sourceLabel({ title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends' }), '@alphatrends의 X 게시물');
  // FxTwitter 형식: 첫 줄을 덧붙인다
  assert.equal(
    sourceLabel({ title: 'Brian Shannon on X: Volume confirms the move', platform: 'x', author: 'Brian Shannon (@alphatrends)' }),
    '@alphatrends의 X 게시물 — Volume confirms the move',
  );
  assert.equal(sourceLabel({ title: '어떤 블로그 글', platform: 'web' }), '어떤 블로그 글');
  assert.equal(sourceLabel({ title: 'x'.repeat(200), platform: 'web' }).length, 80);
});

test('capturedMessage says the original is saved and notes come next, without internal extractor names', () => {
  const m = capturedMessage({ title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends', images: 1 });
  assert.equal(m, '📥 원문 저장: @alphatrends의 X 게시물 (이미지 1장)\n→ 분류·노트 작성은 곧 이어서 진행됩니다');
  assert.doesNotMatch(m, /defuddle/);
  assert.equal(capturedMessage({ title: '글', platform: 'web', images: 0 }), '📥 원문 저장: 글\n→ 분류·노트 작성은 곧 이어서 진행됩니다');
  assert.match(capturedMessage({ title: '글', images: 0, partial: true }), /부분 저장/);
});

test('processedMessage reports notes, source-only, archive and failure', () => {
  const s = { title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends' };
  assert.equal(processedMessage(s, { kind: 'notes', claims: 1, explainer: true }), '📝 노트 작성 완료: @alphatrends의 X 게시물\n원자 노트 1개 · 해설 노트 1개');
  assert.equal(
    processedMessage(s, { kind: 'notes', claims: 0, explainer: true }),
    '📝 노트 작성 완료: @alphatrends의 X 게시물\n출처 노트(가볍게 분류: 원자 노트 없이 요약만) · 해설 노트 1개',
    'light items never get claims, so it must not say there was nothing worth extracting',
  );
  assert.equal(
    processedMessage(s, { kind: 'notes', claims: 0, explainer: false, demoted: true }),
    '📝 노트 작성 완료: @alphatrends의 X 게시물\n출처 노트만(근거 있는 핵심 주장을 뽑지 못해 가볍게로 내림)',
  );
  assert.match(processedMessage(s, { kind: 'archive' }), /^🗂️ 보관만 함: @alphatrends의 X 게시물/);
  const f = processedMessage(s, { kind: 'failed', error: 'verify 실패(되돌림): x' });
  assert.match(f, /^❌ 노트 작성 실패: @alphatrends의 X 게시물\nverify 실패/);
  assert.match(f, /retry/);
});

test('links point at the web UI note pages and are left out without WEB_URL', () => {
  const s = { title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends' };
  const web = 'https://box.ts.net:4321';
  const id = '20261217-x-15ce439b';
  assert.equal(noteUrl(web, '한글 노트'), 'https://box.ts.net:4321/n/%ED%95%9C%EA%B8%80%20%EB%85%B8%ED%8A%B8');
  assert.equal(noteUrl('', 'x'), undefined);
  // slugify가 60자에서 이모지를 반으로 자르면 외톨이 서로게이트가 남는다. 파일 이름처럼 U+FFFD로 바꿔 인코딩한다
  const cut = ('가'.repeat(59) + '😀다').slice(0, 60);
  assert.equal(noteUrl(web, cut), `${web}/n/${encodeURIComponent('가'.repeat(59) + '\uFFFD')}`);

  assert.match(capturedMessage({ ...s, images: 1 }, { web, id }), /\n🔗 원문: https:\/\/box\.ts\.net:4321\/n\/20261217-x-15ce439b\.raw$/);
  assert.doesNotMatch(capturedMessage({ ...s, images: 1 }, { id }), /🔗/, 'no WEB_URL, no links');

  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const m = processedMessage(s, { kind: 'notes', claims: 7, explainer: true }, { web, id, claimNames: names });
  assert.ok(m.includes(`🔗 해설: ${web}/n/${id}.explainer`));
  assert.ok(m.includes(`🔗 출처 노트: ${web}/n/${id}`));
  assert.ok(m.includes(`· e\n  ${web}/n/e`) && !m.includes(`${web}/n/f`), 'at most 5 claim links');
  assert.match(m, /외 2개는 출처 노트에서/);

  const light = processedMessage(s, { kind: 'notes', claims: 0, explainer: false }, { web, id, claimNames: [] });
  assert.doesNotMatch(light, /해설:|원자 노트:/, 'no links to notes that were not written');
  assert.ok(processedMessage(s, { kind: 'archive' }, { web, id }).endsWith(`🔗 원문: ${web}/n/${id}.raw`));
  assert.ok(processedMessage(s, { kind: 'failed', error: 'x' }, { web, id }).endsWith(`🔗 원문: ${web}/n/${id}.raw`));
});
