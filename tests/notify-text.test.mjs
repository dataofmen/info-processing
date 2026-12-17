import test from 'node:test';
import assert from 'node:assert/strict';

const { sourceLabel, capturedMessage, processedMessage } = await import('../src/notify-text.ts');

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
