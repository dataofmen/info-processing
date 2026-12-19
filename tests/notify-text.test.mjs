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
  assert.deepEqual(m, { text: '📥 원문 저장: @alphatrends의 X 게시물 (이미지 1장)\n→ 분류·노트 작성은 곧 이어서 진행됩니다' });
  assert.doesNotMatch(m.text, /defuddle/);
  assert.deepEqual(capturedMessage({ title: '글', platform: 'web', images: 0 }), { text: '📥 원문 저장: 글\n→ 분류·노트 작성은 곧 이어서 진행됩니다' });
  assert.match(capturedMessage({ title: '글', images: 0, partial: true }).text, /부분 저장/);
});

test('processedMessage reports notes, source-only, archive and failure', () => {
  const s = { title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends' };
  assert.deepEqual(processedMessage(s, { kind: 'notes', claims: 1, explainer: true }), {
    text: '📝 노트 작성 완료: @alphatrends의 X 게시물\n원자 노트 1개 · 해설 노트 1개',
  });
  assert.deepEqual(
    processedMessage(s, { kind: 'notes', claims: 0, explainer: true }),
    { text: '📝 노트 작성 완료: @alphatrends의 X 게시물\n출처 노트(가볍게 분류: 원자 노트 없이 요약만) · 해설 노트 1개' },
    'light items never get claims, so it must not say there was nothing worth extracting',
  );
  assert.deepEqual(
    processedMessage(s, { kind: 'notes', claims: 0, explainer: false, demoted: true }),
    { text: '📝 노트 작성 완료: @alphatrends의 X 게시물\n출처 노트만(근거 있는 핵심 주장을 뽑지 못해 가볍게로 내림)' },
  );
  assert.match(processedMessage(s, { kind: 'archive' }).text, /^🗂️ 보관만 함: @alphatrends의 X 게시물/);
  const f = processedMessage(s, { kind: 'failed', error: 'verify 실패(되돌림): x' });
  assert.match(f.text, /^❌ 노트 작성 실패: @alphatrends의 X 게시물\nverify 실패/);
  assert.match(f.text, /retry/);
});

const entityLinks = (m) =>
  (m.entities || []).map((e) => {
    assert.equal(e.type, 'text_link');
    return [m.text.slice(e.offset, e.offset + e.length), e.url];
  });

test('links use clickable Telegram text_link entities without raw URLs and are left out without WEB_URL', () => {
  const s = { title: 'Post by @alphatrends on X', platform: 'x', author: '@alphatrends' };
  const web = 'https://box.ts.net:4321';
  const id = '20261217-x-15ce439b';
  assert.equal(noteUrl(web, '한글 노트'), 'https://box.ts.net:4321/n/%ED%95%9C%EA%B8%80%20%EB%85%B8%ED%8A%B8');
  assert.equal(noteUrl('', 'x'), undefined);
  // slugify가 60자에서 이모지를 반으로 자르면 외톨이 서로게이트가 남는다. 파일 이름처럼 U+FFFD로 바꿔 인코딩한다
  const cut = ('가'.repeat(59) + '😀다').slice(0, 60);
  assert.equal(noteUrl(web, cut), `${web}/n/${encodeURIComponent('가'.repeat(59) + '\uFFFD')}`);

  const cap = capturedMessage({ ...s, images: 1 }, { web, id });
  assert.doesNotMatch(cap.text, /https:\/\//);
  assert.match(cap.text, /\n🔗 원문$/);
  assert.deepEqual(entityLinks(cap), [['원문', `${web}/n/${id}.raw`]]);
  const capNoWeb = capturedMessage({ ...s, images: 1 }, { id });
  assert.doesNotMatch(capNoWeb.text, /🔗/, 'no WEB_URL, no links');
  assert.equal(capNoWeb.entities, undefined);

  const names = ['한글 주장(step 140)은 두 벤치마크에서 정확도를 유지했다', 'b', 'c', 'd', 'e', 'f', 'g'];
  const m = processedMessage(s, { kind: 'notes', claims: 7, explainer: true }, { web, id, claimNames: names });
  assert.doesNotMatch(m.text, /https:\/\//);
  assert.ok(m.text.includes('🔗 해설 · 출처 노트'));
  assert.ok(m.text.includes('· e') && !m.text.includes('· f'), 'at most 5 claim links');
  assert.ok(m.text.includes('· 외 2개는 출처 노트에서'));
  assert.deepEqual(entityLinks(m), [
    ['해설', `${web}/n/${id}.explainer`],
    ['출처 노트', `${web}/n/${id}`],
    [names[0], noteUrl(web, names[0])],
    ['b', noteUrl(web, 'b')],
    ['c', noteUrl(web, 'c')],
    ['d', noteUrl(web, 'd')],
    ['e', noteUrl(web, 'e')],
    ['출처 노트', `${web}/n/${id}`],
  ]);

  const light = processedMessage(s, { kind: 'notes', claims: 0, explainer: false }, { web, id, claimNames: [] });
  assert.doesNotMatch(light.text, /해설|· /);
  assert.deepEqual(entityLinks(light), [['출처 노트', `${web}/n/${id}`]]);

  const archived = processedMessage(s, { kind: 'archive' }, { web, id });
  assert.doesNotMatch(archived.text, /https:\/\//);
  assert.deepEqual(entityLinks(archived), [['원문', `${web}/n/${id}.raw`]]);

  const failed = processedMessage(s, { kind: 'failed', error: 'x' }, { web, id });
  assert.doesNotMatch(failed.text, /https:\/\//);
  assert.deepEqual(entityLinks(failed), [
    ['원문', `${web}/n/${id}.raw`],
    ['운영 화면', `${web}/ops`],
  ]);
});
