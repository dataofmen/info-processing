import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isolateTestGit } from './helpers/git-env.mjs';

isolateTestGit();

// vault 다리(D27): 활성 에포트 ↔ 원자 노트. vault 글은 이 기기 밖(루프백이 아닌 Ollama)으로 나가지 않는다
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'efforts-test-'));
const vault = path.join(root, 'vault');

// 가짜 Ollama: "고양이"가 든 글은 x축, 아니면 y축 벡터. 받은 글을 모은다
const embedded = [];
const ollama = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const input = JSON.parse(body).input;
    embedded.push(...input);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ embeddings: input.map((t) => (t.includes('고양이') ? [1, 0, 0] : [0, 1, 0])) }));
  });
});
await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
const localOllama = `http://127.0.0.1:${ollama.address().port}`;

Object.assign(process.env, {
  STATE_DIR: path.join(root, 'state'),
  KNOWLEDGE_DIR: path.join(root, 'knowledge'),
  INDEX_DB: path.join(root, 'index.db'),
  VAULT_DIR: vault,
  OLLAMA_URL: localOllama,
});
const { config } = await import('../src/config.ts');
const E = await import('../src/efforts.ts');
const { app } = await import('../src/web/server.ts');
test.after(() => ollama.close());

const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const effort = (status, body, type = 'effort') => `---\ntype: ${type}\nstatus: ${status}\n---\n${body}`;
const FULL = '## 왜 중요한가\n고양이 행동을 이해하고 싶다.\n\n## 텐션\n관찰 시간이 부족하다.\n\n## 열린 질문\n고양이는 왜 상자를 좋아하나?\n\n## 프로브\n일주일 기록하기\n\n## 기타\n이 절은 쓰지 않는다 SECRET_OTHER';
write('Efforts/<고양이> 연구.md', effort('active', FULL));
write('Efforts/일/빈 에포트.md', effort('active', '## 왜 중요한가\n\n## 텐션\n짧음\n\n## 열린 질문\n\n## 프로브\n'));
write('Efforts/끝난 것.md', effort('done', FULL));
write('Efforts/노트.md', effort('active', FULL, 'note'));
write('Efforts/.숨김/숨은 에포트.md', effort('active', FULL));
write('Atlas/밖.md', effort('active', FULL));

// 색인 픽스처: 원자 노트 32개(고양이 2개 + 무관 30개). 최근 7일 안은 고양이 1개 + 무관 3개
const db = new DatabaseSync(config.indexDb);
db.exec('CREATE TABLE docs(path TEXT PRIMARY KEY, name TEXT, type TEXT, title TEXT, created TEXT, data TEXT); CREATE TABLE emb(path TEXT PRIMARY KEY, v BLOB)');
const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
const addClaim = (name, v, created, data = null) => {
  db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?)').run(`notes/${name}.md`, name, 'claim', `제목 ${name}`, created, data);
  db.prepare('INSERT INTO emb VALUES (?,?)').run(`notes/${name}.md`, Buffer.from(new Float32Array(v).buffer));
};
addClaim('cat-new', [1, 0, 0], day(1));
addClaim('cat-old', [1, 0.2, 0], day(30));
// 재증류된 옛 출처의 노트: created는 오늘이지만 출처 수집일(2025-01-01)로 보면 최근이 아니다
addClaim('cat-redo', [1, 0.1, 0], day(0), JSON.stringify({ sources: ['20250101-web-x'] }));
for (let i = 0; i < 30; i++) addClaim(`other-${i}`, [0, 1, 0], day(i < 3 ? 2 : 40));
db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?)').run('topics/t.md', 't', 'topic', '주제', day(1), null);
db.prepare('INSERT INTO emb VALUES (?,?)').run('topics/t.md', Buffer.from(new Float32Array([1, 0, 0]).buffer));
db.close();

test('a non-loopback Ollama URL turns the feature off and sends nothing', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (sent.push(String(url)), realFetch(url, init));
  config.ollama.url = 'http://10.0.0.5:11434';
  try {
    assert.deepEqual(await E.effortReport(), { on: false, reason: '로컬 임베딩 아님' });
    assert.deepEqual(sent, []);
    const page = await (await app.request('/efforts')).text();
    assert.match(page, /로컬 임베딩 아님/);
    assert.deepEqual(sent, []);
  } finally {
    globalThis.fetch = realFetch;
    config.ollama.url = localOllama;
  }
});

test('loopback hosts only', () => {
  for (const u of ['http://127.0.0.1:11434', 'http://localhost:11434', 'http://[::1]:11434']) assert.ok(E.isLoopback(u), u);
  for (const u of ['http://10.0.0.5:11434', 'http://127.0.0.1.nip.io:11434', 'https://ollama.example.com', 'nonsense']) assert.ok(!E.isLoopback(u), u);
});

test('feature is off when VAULT_DIR is empty or missing', async () => {
  const dir = config.vault.dir;
  try {
    config.vault.dir = '';
    assert.deepEqual(await E.effortReport(), { on: false, reason: 'VAULT_DIR 비어 있음' });
    config.vault.dir = path.join(root, 'nope');
    assert.deepEqual(await E.effortReport(), { on: false, reason: 'vault 폴더 없음' });
  } finally {
    config.vault.dir = dir;
  }
});

test('reads only active efforts under Efforts/, skipping dot dirs, and marks template-only ones thin', () => {
  const es = E.readEfforts(vault).sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(es.map((e) => [e.file, e.title, e.thin]), [
    [path.join('Efforts', '<고양이> 연구.md'), '<고양이> 연구', false],
    [path.join('Efforts', '일', '빈 에포트.md'), '빈 에포트', true],
  ]);
  const text = es[0].text;
  for (const s of ['<고양이> 연구', '고양이 행동을 이해하고 싶다.', '관찰 시간이 부족하다.', '상자를 좋아하나?', '일주일 기록하기']) assert.ok(text.includes(s), s);
  assert.ok(!text.includes('SECRET_OTHER'), 'only the four effort sections are used');
});

test('effort text is capped at 2000 characters', () => {
  write('Efforts/긴 것.md', effort('active', `## 왜 중요한가\n${'가'.repeat(5000)}`));
  try {
    assert.equal(E.readEfforts(vault).find((e) => e.title === '긴 것').text.length, 2000);
  } finally {
    fs.rmSync(path.join(vault, 'Efforts/긴 것.md'));
  }
});

const claim = (name, v) => ({ path: `${name}.md`, name, title: name, created: '', v });
const noise = Array.from({ length: 30 }, (_, i) => claim(`n${i}`, [0, 1, 0]));

test('scoreEfforts links by z-score within each effort, keeps top by similarity, skips thin', () => {
  const claims = [...noise, claim('strong', [1, 0, 0]), claim('weaker', [1, 1, 0])];
  const { links, linked } = E.scoreEfforts([[1, 0, 0], null], claims, { z: 3, top: 1 });
  assert.deepEqual(links[0].map((l) => l.name), ['strong']);
  assert.ok(links[0][0].z >= 3 && Math.abs(links[0][0].sim - 1) < 1e-9);
  assert.deepEqual(links[1], [], 'a thin effort (no vector) gets no links');
  assert.deepEqual([...linked].sort(), ['strong.md', 'weaker.md'], 'linked counts every claim over z, not just the top');
  const strict = E.scoreEfforts([[1, 0, 0]], claims, { z: 4, top: 7 });
  assert.deepEqual(strict.links[0].map((l) => l.name), ['strong']);
});

test('a uniformly similar effort links nothing, however high the absolute similarity', () => {
  const claims = Array.from({ length: 10 }, (_, i) => claim(`s${i}`, [1, 0.1, 0]));
  const { links, linked } = E.scoreEfforts([[1, 0, 0]], claims, { z: 3, top: 7 });
  assert.deepEqual(links[0], []);
  assert.equal(linked.size, 0);
});

test('linkRate counts recent claims linked to any effort', () => {
  const claims = [
    { path: 'a', created: '2026-12-07T00:00:00Z' },
    { path: 'b', created: '2026-12-06T00:00:00Z' },
    { path: 'c', created: '2026-12-05T00:00:00Z' },
    { path: 'd', created: '2026-11-01T00:00:00Z' },
  ];
  const linked = new Set(['a', 'd']);
  assert.deepEqual(E.linkRate(claims, linked, '2026-12-01T00:00:00Z'), { recent: 3, linked: 1, rate: 33 });
  assert.deepEqual(E.linkRate(claims, linked, ''), { recent: 4, linked: 2, rate: 50 });
  assert.deepEqual(E.linkRate([], linked, ''), { recent: 0, linked: 0, rate: 0 });
});

test('effortReport links claims from the index to efforts and embeds only non-thin effort text locally', async () => {
  embedded.length = 0;
  const r = await E.effortReport();
  assert.equal(r.on, true);
  const cat = r.efforts.find((e) => e.title === '<고양이> 연구');
  assert.deepEqual(cat.links.map((l) => l.name).sort(), ['cat-new', 'cat-old', 'cat-redo'], 'topics are not claims');
  assert.deepEqual(r.efforts.find((e) => e.thin).links, []);
  assert.deepEqual(r.recent, { recent: 4, linked: 1, rate: 25 }, 'a re-distilled claim counts by its source capture date');
  assert.deepEqual(r.all, { recent: 33, linked: 3, rate: 9 });
  assert.equal(embedded.length, 1, 'only the non-thin effort is embedded');
  assert.ok(embedded[0].startsWith('<고양이> 연구'));
  await E.effortReport();
  assert.equal(embedded.length, 1, 'unchanged effort text is not sent again');
});

test('/efforts shows the metric, escapes vault text, and tells the owner to fill thin efforts', async () => {
  const page = await (await app.request('/efforts')).text();
  assert.match(page, /최근 7일 원자 노트 중 활성 에포트와 이어진 비율 <b>25%<\/b> \(1\/4\) · 전체 9%/);
  assert.ok(page.includes('&lt;고양이&gt; 연구') && !page.includes('<고양이>'));
  assert.match(page, /href="\/n\/cat-new"/);
  assert.match(page, /내용 부족/);
});

test('syncVault clones once, then pulls; a plain folder is read as is', async () => {
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
  const src = path.join(root, 'src-vault');
  fs.mkdirSync(path.join(src, 'Efforts'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Efforts', 'e.md'), effort('active', FULL));
  git('init', '-q', src);
  git('-C', src, 'add', '-A');
  git('-C', src, 'commit', '-qm', 'v1');
  const { dir, remote } = config.vault;
  try {
    config.vault.dir = path.join(root, 'clone');
    config.vault.remote = src;
    assert.equal(await E.syncVault(), '처음 받음');
    assert.equal(E.readEfforts(config.vault.dir).length, 1);
    fs.writeFileSync(path.join(src, 'Efforts', 'f.md'), effort('active', FULL));
    git('-C', src, 'add', '-A');
    git('-C', src, 'commit', '-qm', 'v2');
    assert.equal(await E.syncVault(), '동기화됨');
    assert.equal(E.readEfforts(config.vault.dir).length, 2);
    assert.equal(await E.syncVault(), '동기화됨');
    config.vault.dir = vault;
    assert.equal(await E.syncVault(), '폴더 그대로 읽음(git 아님)');
    config.vault.dir = path.join(root, 'clone2');
    config.vault.remote = path.join(root, 'no-such-remote');
    assert.match(await E.syncVault(), /^실패/);
  } finally {
    Object.assign(config.vault, { dir, remote });
  }
});

test('status and type are read case- and space-insensitively, CRLF files parse, unreadable files are skipped', () => {
  const dir = fs.mkdtempSync(path.join(root, 'v2-'));
  fs.mkdirSync(path.join(dir, 'Efforts'));
  fs.writeFileSync(path.join(dir, 'Efforts', 'a.md'), '---\r\ntype: Effort\r\nstatus: "Active "\r\n---\r\n## 왜 중요한가\r\n충분히 긴 이유를 여기에 적어 두어서 내용 부족이 아니게 한다.\r\n');
  fs.symlinkSync(path.join(dir, 'nowhere.md'), path.join(dir, 'Efforts', 'dangling.md'));
  const es = E.readEfforts(dir);
  assert.deepEqual(es.map((e) => [e.title, e.thin]), [['a', false]]);
});

test('syncVault reports a failure instead of throwing when VAULT_DIR cannot be listed', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'locked-'));
  const saved = config.vault.dir;
  config.vault.dir = dir;
  fs.chmodSync(dir, 0o000);
  try {
    if (process.getuid?.() === 0) return; // root는 권한 검사를 건너뛴다
    assert.match(await E.syncVault(), /^실패/);
  } finally {
    fs.chmodSync(dir, 0o700);
    config.vault.dir = saved;
  }
});
