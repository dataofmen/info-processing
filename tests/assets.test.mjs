import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-test-'));
Object.assign(process.env, {
  STATE_DIR: path.join(tmp, 'state'),
  KNOWLEDGE_DIR: path.join(tmp, 'knowledge'),
  ASSETS_DIR: path.join(tmp, 'assets'),
  IMGUR_CLIENT_ID: 'cid',
  IMGUR_CLIENT_SECRET: 'csec',
  IMGUR_REFRESH_TOKEN: 'rtok',
});

const {
  IMAGE_MD_RE,
  imageUrls,
  isSupportedImage,
  parseRetryAfterMs,
  resetImgurState,
  storeImages,
} = await import('../src/capture/assets.ts');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('image URL keeps balanced parentheses', () => {
  const md = '![](https://upload.wikimedia.org/a/Zettelkasten_(514941699).jpg)';
  assert.deepEqual(imageUrls(md), ['https://upload.wikimedia.org/a/Zettelkasten_(514941699).jpg']);
});

test('image URL stops before a title and ignores relative paths', () => {
  const md = '![x](https://e.com/a.png "title") ![](/assets/2026/11/x/img-01.webp) ![](https://e.com/a.png)';
  assert.deepEqual(imageUrls(md), ['https://e.com/a.png']);
});

test('replacement rewrites the whole image link, parentheses included', () => {
  const md = 'before ![alt](https://e.com/a_(1).jpg) after';
  const out = md.replace(IMAGE_MD_RE, (_all, alt) => `![${alt}](/assets/img-01.webp)`);
  assert.equal(out, 'before ![alt](/assets/img-01.webp) after');
});

test('isSupportedImage rejects HTML/JSON responses and accepts image buffers', () => {
  assert.equal(isSupportedImage(Buffer.from('<html><body>403</body></html>'), 'text/html; charset=utf-8'), false);
  assert.equal(isSupportedImage(Buffer.from('{"error":true}'), 'application/json'), false);
  assert.equal(isSupportedImage(Buffer.from('  <!DOCTYPE html><html></html>'), 'image/svg+xml'), false);
  assert.equal(isSupportedImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'), true);
  assert.equal(isSupportedImage(Buffer.from([0xff, 0xd8, 0xff]), 'application/octet-stream'), true);
});

test('parseRetryAfterMs parses seconds, HTTP dates, fallback, and clamps bounds', () => {
  const base = Date.parse('2026-12-24T00:00:00.000Z');
  assert.equal(parseRetryAfterMs(null, base), 30 * 60 * 1000);
  assert.equal(parseRetryAfterMs('not-a-date', base), 30 * 60 * 1000);
  assert.equal(parseRetryAfterMs('5', base), 60_000);
  assert.equal(parseRetryAfterMs('120', base), 120_000);
  assert.equal(parseRetryAfterMs('999999', base), 24 * 60 * 60 * 1000);
  assert.equal(parseRetryAfterMs(new Date(base + 10 * 60 * 1000).toUTCString(), base), 10 * 60 * 1000);
});

test('storeImages skips HTML and corrupt buffers without creating empty dirs or rewriting image-map', async () => {
  resetImgurState();
  const id = '20261224-web-00000001';
  const html = Buffer.from(`<!DOCTYPE html><html><body>${'x'.repeat(2000)}</body></html>`);
  const corrupt = Buffer.alloc(2000, 0x41);
  const res = await storeImages(
    id,
    '![](https://e.com/a.png)\n![](https://e.com/b.png)',
    'bad images',
    {
      download: async (u) => (u.endsWith('a.png') ? { buf: html, type: 'image/png' } : { buf: corrupt, type: 'image/png' }),
      fetch: async () => {
        throw new Error('should not call imgur');
      },
    },
  );
  assert.deepEqual(res.images, []);
  assert.equal(fs.existsSync(path.join(process.env.ASSETS_DIR, '2026', '12', id)), false);
  assert.equal(fs.existsSync(path.join(process.env.KNOWLEDGE_DIR, 'ops', 'image-map.json')), false);
});

test('storeImages enters Imgur 429 cooldown and falls back to local /assets paths', async () => {
  resetImgurState();
  const id = '20261224-web-00000002';
  const png = await sharp({
    create: { width: 200, height: 200, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  assert.ok(png.length >= 1500);

  let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  let tokenCalls = 0;
  let uploadCalls = 0;
  const fakeFetch = async (url) => {
    if (String(url).includes('/oauth2/token')) {
      tokenCalls++;
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    uploadCalls++;
    return new Response(JSON.stringify({ errors: [{ status: '429' }] }), {
      status: 429,
      headers: { 'retry-after': '180' },
    });
  };

  const res = await storeImages(
    id,
    '![](https://e.com/one.png)\n![](https://e.com/two.png)',
    'cooldown test',
    {
      download: async () => ({ buf: png, type: 'image/png' }),
      fetch: fakeFetch,
      now: () => nowMs,
    },
  );
  assert.equal(tokenCalls, 1);
  assert.equal(uploadCalls, 1, 'second image must skip Imgur while 429 cooldown is active');
  assert.deepEqual(res.images, [`2026/12/${id}/img-01.webp`, `2026/12/${id}/img-02.webp`]);
  assert.ok(res.markdown.includes(`![](/assets/2026/12/${id}/img-01.webp)`));
  assert.ok(res.markdown.includes(`![](/assets/2026/12/${id}/img-02.webp)`));
  assert.equal(fs.existsSync(path.join(process.env.KNOWLEDGE_DIR, 'ops', 'image-map.json')), true);

  nowMs += 181_000;
  await storeImages('20261224-web-00000003', '![](https://e.com/three.png)', 'after cooldown', {
    download: async () => ({ buf: png, type: 'image/png' }),
    fetch: async (url) => {
      if (String(url).includes('/oauth2/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      uploadCalls++;
      return new Response(JSON.stringify({ data: { link: 'https://i.imgur.com/ok.png', deletehash: 'dh' } }), { status: 200 });
    },
    now: () => nowMs,
  });
  assert.equal(uploadCalls, 2, 'Imgur should be retried once cooldown expires');
});
