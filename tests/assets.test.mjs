import test from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_MD_RE, imageUrls } from '../src/capture/assets.ts';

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
