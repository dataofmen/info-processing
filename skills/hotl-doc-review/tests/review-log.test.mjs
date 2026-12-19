// node skills/hotl-doc-review/tests/review-log.test.mjs
// 네트워크·절대 경로·시계·난수에 기대지 않는다: 시각은 --now 로 고정하고, 모든 파일은 임시 디렉터리에 만든다.
// CLI 는 일부러 KST 가 아닌 시간대(TZ)로 띄워서 기기 시간대와 무관함을 함께 확인한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as H from '../bin/hotl-review.mjs';
import { buildSample, SAMPLE_DOC, SAMPLE_LOG } from '../fixtures/build-sample.mjs';

const PACK = path.resolve(import.meta.dirname, '..');
const CLI = path.join(PACK, 'bin', 'hotl-review.mjs');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hotl-review-test-')));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ENV = { PATH: process.env.PATH, TZ: 'America/New_York', GIT_CEILING_DIRECTORIES: TMP, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const cli = (cwd, args, input = '') => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input, env: ENV });
const ok = (cwd, args, input) => { const r = cli(cwd, args, input); assert.equal(r.status, 0, `hotl-review ${args.join(' ')}\n${r.stdout}${r.stderr}`); return JSON.parse(r.stdout); };
const read = (f) => fs.readFileSync(f, 'utf8');
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const codes = (text, doc) => H.verifyText(text, doc).errors.map((e) => e.code);
let n = 0;
const newRoot = () => { const d = path.join(TMP, `r${++n}`); fs.mkdirSync(d); return d; };

// 샘플(코멘트 3건)은 한 번만 만들고 테스트마다 복사해 쓴다
const MASTER = newRoot();
const BUILT = buildSample(MASTER);
const sample = () => { const root = newRoot(); fs.cpSync(MASTER, root, { recursive: true }); return { root, doc: path.join(root, SAMPLE_DOC) }; };
const logSection = (text) => text.slice(text.indexOf('\n## Review Log\n') + 1);
const sealAt = (text) => text.lastIndexOf('<!-- hotl-review-log:seal ');

/** entries 를 고친 뒤 key·id·prev·entry_hash·seal 을 전부 다시 계산한다. 즉 "해시까지 맞춘 위조"를 만든다. */
function reforge(text, edit) {
  const p = H.parseDoc(text);
  const entries = edit(p.entries.map((e) => ({ ...e }))) ?? [];
  const renamed = new Map();
  let prev = H.GENESIS;
  for (const e of entries) {
    const old = e.id;
    if (renamed.has(e.supersedes)) e.supersedes = renamed.get(e.supersedes);
    e.prev = prev;
    e.comment_key = H.commentKey(p.front.id, e);
    e.id = 'RL-' + e.comment_key.slice(7, 19);
    e.entry_hash = H.entryHash(e);
    if (!renamed.has(old)) renamed.set(old, e.id); // 후속 엔트리는 원본을 복사해 만들기 때문에 옛 id 가 겹친다
    prev = e.entry_hash;
  }
  return `${p.lines.slice(0, p.logAt).join('\n')}\n${H.LOG_H2}\n\n${H.renderLog(entries)}`;
}

// ---------- 1) 생성 ----------

test('1. init 은 표준 템플릿을 고정 경로에 만든다 (KST 날짜, frontmatter, 마커, 마지막 H2)', () => {
  const root = newRoot();
  // UTC 12-02 15:40 = KST 12-03 00:40. CLI 는 TZ=America/New_York 으로 돈다
  const r = ok(root, ['init', '--title', '설계: 리뷰 흐름 #1', '--slug', 'first-doc', '--dir', '.', '--now', '2026-12-02T15:40:00Z']);
  assert.equal(r.path, path.join('docs', 'reviews', '2026-12-03-first-doc.md'));
  assert.equal(r.id, 'rv-20261203-first-doc');
  const text = read(path.join(root, r.path));
  assert.equal(text, [
    '---', 'hotl: 1', 'id: rv-20261203-first-doc', 'title: "설계: 리뷰 흐름 #1"', 'created_at: 2026-12-03T00:40:00+09:00', 'status: draft', '---', '',
    '# 설계: 리뷰 흐름 #1', '', '## Summary', '', '_(3줄 요약을 여기에 씁니다.)_', '', '## Body', '', '_(본문을 여기에 씁니다.)_', '',
    '## Review Log', '', '<!-- hotl-review-log:start -->', '<!-- hotl-review-log:seal count=0 head=sha256:genesis -->', '<!-- hotl-review-log:end -->', '',
  ].join('\n'));
  assert.equal(text.split('\n').filter((l) => l.startsWith('## ')).at(-1), '## Review Log', 'Review Log 가 마지막 H2');
  assert.deepEqual(ok(root, ['verify', '--doc', r.path]), { ok: true, doc: r.path, errors: [], hotl_id: r.id, entries: 0, head: 'sha256:genesis' });
});

test('1. init 의 날짜는 자정 경계에서도 KST 기준이다', () => {
  const root = newRoot();
  assert.match(ok(root, ['init', '--title', 't', '--slug', 'a', '--dir', '.', '--now', '2026-12-02T14:59:59Z']).path, /2026-12-02-a\.md$/);
  assert.match(ok(root, ['init', '--title', 't', '--slug', 'b', '--dir', '.', '--now', '2026-12-02T15:00:00Z']).path, /2026-12-03-b\.md$/);
});

test('1. init 은 잘못된 slug·겹치는 파일·없는 루트를 거부하고 아무것도 쓰지 않는다', () => {
  const root = newRoot();
  const init = (...extra) => cli(root, ['init', '--title', 't', '--now', '2026-12-03T00:40:00+09:00', ...extra]);
  for (const slug of ['Upper', 'a--b', '-a', 'a-', 'a_b', '한글', 'a b', 'x'.repeat(61)]) {
    assert.equal(init('--slug', slug, '--dir', '.').status, 2, `slug ${slug}`);
  }
  assert.equal(fs.existsSync(path.join(root, 'docs')), false, '거부된 실행은 디렉터리도 만들지 않는다');
  assert.equal(init('--slug', 'x'.repeat(60), '--dir', '.').status, 0, '60자는 허용');
  assert.equal(init('--slug', 'dup', '--dir', '.').status, 0);
  const before = sha256(path.join(root, 'docs', 'reviews', '2026-12-03-dup.md'));
  const again = init('--slug', 'dup', '--dir', '.');
  assert.equal(again.status, 2);
  assert.match(again.stderr, /덮어쓰지 않음/);
  assert.equal(sha256(path.join(root, 'docs', 'reviews', '2026-12-03-dup.md')), before);
  assert.equal(init('--slug', 'ok', '--dir', 'nope').status, 2, '없는 루트');
  assert.equal(init('--slug', 'ok', '--dir', '.', '--vault', '.').status, 2, '--dir 과 --vault 동시 사용');
  const noGit = init('--slug', 'ok');
  assert.equal(noGit.status, 2, 'git 저장소 밖에서 --dir/--vault 없이는 추측하지 않는다');
  assert.match(noGit.stderr, /--dir <루트> 또는 --vault/);
});

test('1. --vault 는 Reviews/ 에, 옵션이 없으면 git 저장소 루트의 docs/reviews/ 에 만든다', () => {
  const vault = newRoot();
  const v = ok(vault, ['init', '--title', 't', '--slug', 'note', '--vault', '.', '--now', '2026-12-03T00:40:00+09:00']);
  assert.equal(v.path, path.join('Reviews', '2026-12-03-note.md'));
  assert.equal(cli(vault, ['verify', '--doc', v.path]).status, 0);

  const repo = newRoot();
  assert.equal(spawnSync('git', ['init', '-q', repo], { env: ENV }).status, 0);
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  const r = ok(path.join(repo, 'src', 'deep'), ['init', '--title', 't', '--slug', 'in-repo', '--now', '2026-12-03T00:40:00+09:00']);
  assert.equal(r.path, path.join(repo, 'docs', 'reviews', '2026-12-03-in-repo.md'));
});

// ---------- 2) 코멘트 반영 ----------

test('2. t3-inline 2건 + in-doc callout 1건이 체인으로 이어진 3개 엔트리가 된다 (기존 바이트는 그대로)', () => {
  const root = newRoot();
  const doc = path.join('docs', 'reviews', '2026-12-03-sample-review.md');
  const file = path.join(root, doc);
  ok(root, ['init', '--title', 'HOTL 문서 리뷰 샘플', '--slug', 'sample-review', '--dir', '.', '--now', '2026-12-03T00:40:00+09:00']);
  const empty = read(file);
  fs.writeFileSync(file, empty.slice(0, empty.indexOf('## Summary\n')) + read(path.join(PACK, 'fixtures', 'sample-body.md')) + empty.slice(empty.indexOf('## Review Log\n')));
  const v0 = read(file);
  assert.deepEqual(codes(v0, file), ['callout-uncaptured'], '아직 올리지 않은 callout 이 있으면 verify 는 실패한다');

  // A. 파일 소스 뷰 줄 코멘트(JSON, stdin)
  const a = ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-02T15:45:00Z'], read(path.join(PACK, 'fixtures', 'inline-comments.json')));
  assert.equal(a.appended, true);
  assert.equal(a.added, 2);
  const v1 = read(file);
  assert.ok(v1.startsWith(v0.slice(0, sealAt(v0))), 'append 는 seal 앞까지의 기존 글자를 그대로 둔다');
  assert.equal(v1.slice(0, v1.indexOf(H.START)), v0.slice(0, v0.indexOf(H.START)), 'start 마커 앞(본문)은 바뀌지 않는다');

  // B. 문서 안 callout
  const b = ok(root, ['ingest', '--doc', doc, '--from-doc', '--now', '2026-12-02T15:50:00Z']);
  assert.equal(b.added, 1);
  const v2 = read(file);
  assert.ok(logSection(v2).startsWith(logSection(v1).slice(0, sealAt(logSection(v1)) - 1)), '앞선 두 엔트리의 글자는 그대로다');
  const bodyBefore = v1.slice(0, v1.indexOf('\n## Review Log\n')).split('\n');
  const bodyAfter = v2.slice(0, v2.indexOf('\n## Review Log\n')).split('\n');
  const at = bodyAfter.indexOf(`> status: captured ${b.entries[0].id}`);
  assert.equal(bodyAfter[at - 1], '> rewrite this paragraph to be more specific', '표시는 callout 안 마지막 줄에만 붙는다');
  assert.deepEqual(bodyAfter.toSpliced(at, 1), bodyBefore, '본문에서 달라진 것은 그 한 줄뿐이다');

  const p = H.parseDoc(v2);
  assert.equal(p.entries.length, 3);
  assert.deepEqual(p.entries.map((e) => e.source), ['t3-inline', 't3-inline', 'in-doc']);
  assert.deepEqual(p.entries.map((e) => e.at), ['2026-12-03 00:45 KST', '2026-12-03 00:45 KST', '2026-12-03 00:50 KST']);
  assert.deepEqual(p.entries.map((e) => e.target), ['L21-L22', 'L36-L36', 'L24-L29']);
  assert.deepEqual(p.entries.map((e) => e.prev), [H.GENESIS, p.entries[0].entry_hash, p.entries[1].entry_hash], '체인');
  assert.deepEqual(p.entries.map((e) => e.status), ['open', 'open', 'fanout-pending'], '@codex 가 붙은 코멘트만 팬아웃 대기');
  assert.equal(p.entries[1].comment, '누가 언제 결정했는지도 남는다고 적어 주세요.\n\n예: reviewer, at', '여러 줄 코멘트가 그대로 돌아온다');
  assert.equal(p.entries[2].reviewer, '@codex');
  for (const e of p.entries) {
    assert.equal(e.comment_key, H.sha([p.front.id, e.source, H.norm(e.target), H.norm(e.comment)].join('\n')), 'comment_key 는 명세의 식 그대로');
    assert.equal(e.id, 'RL-' + e.comment_key.slice(7, 19), 'id 는 comment_key 앞 12자리');
    assert.equal(e.entry_hash, H.entryHash(e));
  }
  assert.deepEqual(p.seal, { count: 3, head: p.entries[2].entry_hash });
  assert.deepEqual(ok(root, ['verify', '--doc', doc]).errors, []);
  assert.equal(v2, BUILT.doc, '같은 입력이면 샘플과 바이트까지 같다(결정론)');
});

test('2. 커밋된 샘플 문서와 실행 기록은 CLI 가 지금 만들어 내는 것과 바이트 단위로 같다', () => {
  assert.equal(read(path.join(PACK, 'fixtures', SAMPLE_DOC)), BUILT.doc, 'node fixtures/build-sample.mjs --write 로 다시 만드세요');
  assert.equal(read(path.join(PACK, 'fixtures', SAMPLE_LOG)), BUILT.log, 'node fixtures/build-sample.mjs --write 로 다시 만드세요');
  assert.equal(cli(PACK, ['verify', '--doc', path.join('fixtures', SAMPLE_DOC)]).status, 0);
  assert.equal((BUILT.log.match(/"appended": false,\n  "added": 0,\n  "count": 3,/g) ?? []).length, 2, '기록에 재실행 no-op 두 번이 남아 있다');
  assert.equal(new Set(BUILT.log.split('\n').filter((l) => l.startsWith('sha256(doc)=')).slice(-5)).size, 1, '코멘트 3건이 들어간 뒤로 파일 해시가 변하지 않는다');
});

test('2. callout: 옵션 토큰은 앞에서만 읽고, 코드 블록 안은 무시하고, 빈 코멘트는 거부한다', () => {
  const { root, doc } = sample();
  const base = read(doc);
  const put = (block) => fs.writeFileSync(doc, base.replace('### 남는 것\n', `${block}\n\n### 남는 것\n`));

  put('```markdown\n## Review Log\n\n<!-- hotl-review-log:start -->\n```');
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0, '코드 블록 안의 제목·마커는 로그로 읽지 않는다');
  put('```markdown\n> [!review] @codex L1-L2\n> 예시처럼 보여도 코멘트다\n\n```');
  assert.deepEqual(codes(read(doc), doc), ['callout-uncaptured'], 'callout 은 코드 블록 안이어도 읽는다(조용히 빠지는 것보다 낫다)');

  put('> [!review] "두 길 모두" 여기 L7 을 고쳐 주세요\n> 둘째 줄\n\n> [!REVIEW]- @Opus\n> 접힌 callout');
  const r = ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T01:00:00+09:00']);
  assert.equal(r.added, 2, '기본은 --from-doc');
  const [quoted, folded] = H.parseDoc(read(doc)).entries.slice(-2);
  assert.equal(quoted.quote, '두 길 모두');
  assert.match(quoted.target, /^quote:[0-9a-f]{12}$/);
  assert.equal(quoted.comment, '여기 L7 을 고쳐 주세요\n둘째 줄', '일반 글자 뒤의 L7 은 옵션이 아니라 코멘트다');
  assert.equal(quoted.status, 'open');
  assert.deepEqual([folded.target, folded.reviewer, folded.status], ['doc', '@opus', 'fanout-pending']);

  for (const [block, why] of [['> [!review] @codex L3-L4', '빈 코멘트'], ['> [!review] L9-L3\n> 범위가 거꾸로', '거꾸로 된 범위']]) {
    put(block);
    const before = sha256(doc);
    assert.deepEqual(codes(read(doc), doc), ['callout-invalid'], why);
    assert.equal(cli(root, ['ingest', '--doc', doc, '--from-doc']).status, 1, why);
    assert.equal(sha256(doc), before);
  }
});

test('2. 캡처된 callout 을 고치면 verify 가 실패하고, 다시 ingest 하면 새 엔트리로 남는다(옛 엔트리는 그대로)', () => {
  const { root, doc } = sample();
  const before = read(doc);
  fs.writeFileSync(doc, before.replace('> rewrite this paragraph to be more specific', '> rewrite this paragraph with one concrete example'));
  assert.deepEqual(codes(read(doc), doc), ['callout-stale']);
  const r = ok(root, ['ingest', '--doc', doc, '--from-doc', '--now', '2026-12-03T02:00:00+09:00']);
  assert.equal(r.added, 1);
  const after = read(doc);
  assert.ok(logSection(after).startsWith(logSection(before).slice(0, sealAt(logSection(before)) - 1)));
  assert.equal((after.match(/> status: captured /g) ?? []).length, 1, '표시는 하나만 남는다');
  assert.ok(after.includes(`> status: captured ${r.entries[0].id}`));
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);

  fs.writeFileSync(doc, read(doc).replace(`> status: captured ${r.entries[0].id}`, '> status: captured RL-000000000000'));
  assert.deepEqual(codes(read(doc), doc), ['callout-stale'], '없는 엔트리를 가리키는 표시');
});

// ---------- 3) append-only verify ----------

test('3. 정상 문서는 verify 를 통과하고(exit 0), 깨지면 exit 1 로 이유를 낸다', () => {
  const { root, doc } = sample();
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
  fs.writeFileSync(doc, read(doc).replace('- **comment:** 이 단락을 더 구체적으로', '- **comment:** 이 단락은 그대로 두자'));
  const r = cli(root, ['verify', '--doc', doc]);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.match(r.stderr, /\[hash-mismatch\]/);
  assert.match(r.stderr, /\[key-mismatch\]/);
});

test('3. 이력 한 줄 삭제 / 편집 / 순서 바꿈 / 엔트리 삭제 / 마커·H2·시간대 위반이 각각 실패한다', () => {
  const { doc } = sample();
  const good = read(doc);
  assert.deepEqual(codes(good, doc), []);
  const blocks = logSection(good).split('\n### ');
  const [e1, e2, e3] = [1, 2, 3].map((i) => '\n### ' + blocks[i].slice(0, i === 3 ? blocks[i].indexOf('\n<!-- hotl-review-log:seal') : undefined));
  assert.ok(good.includes(e1 + e2 + e3));
  const cases = {
    '필드 한 줄 삭제': [good.replace('- **quote:** none\n', ''), ['format']],
    '코멘트 편집': [good.replace('이 단락을 더 구체적으로', '이 단락을 더 길게'), ['key-mismatch', 'hash-mismatch']],
    '결정 편집': [good.replace('- **decision:** noted\n- **result:** pending\n- **status:** open', '- **decision:** applied\n- **result:** 반영함\n- **status:** applied'), ['hash-mismatch', 'state']],
    '순서 바꿈': [good.replace(e1 + e2, e2 + e1), ['chain-broken', 'chain-broken', 'chain-broken']],
    '가운데 엔트리 삭제': [good.replace(e2, ''), ['chain-broken', 'seal-mismatch']],
    '마지막 엔트리 삭제': [good.replace(e3, ''), ['seal-mismatch', 'callout-stale']],
    '첫 엔트리 삭제': [good.replace(e1, ''), ['chain-broken', 'seal-mismatch']],
    '엔트리 복제': [good.replace(e3, e3 + e3), ['chain-broken', 'duplicate-id', 'seal-mismatch']],
    '로그 전체 비우기': [good.replace(e1 + e2 + e3 + '\n', ''), ['seal-mismatch', 'callout-stale']],
    'entry_hash 한 글자': [good.replace('entry_hash:** sha256:b08e', 'entry_hash:** sha256:b08f'), ['hash-mismatch', 'chain-broken']],
    'start 마커 없음': [good.replace(H.START + '\n', ''), ['marker']],
    'end 마커 없음': [good.replace(H.END + '\n', ''), ['marker']],
    'seal 줄 없음': [good.replace(/<!-- hotl-review-log:seal .*\n/, ''), ['seal']],
    'Review Log 섹션 없음': [good.replace('## Review Log\n', ''), ['marker']],
    'Review Log 뒤에 다른 H2': [good + '\n## Appendix\n\n내용\n', ['not-last-h2']],
    'Review Log 가 Body 앞으로 감': [(() => { const cut = good.indexOf('## Body\n'); const log = good.indexOf('## Review Log\n'); return good.slice(0, cut) + good.slice(log) + '\n' + good.slice(cut, log); })(), ['not-last-h2']],
    'end 마커 뒤에 글': [good + '끝난 뒤의 메모\n', ['trailing-content']],
    '본문에 떠도는 마커': [good.replace('### 남는 것\n', H.END + '\n\n### 남는 것\n'), ['marker']],
    'at 이 KST 가 아님': [good.replace('- **at:** 2026-12-03 00:45 KST', '- **at:** 2026-12-02 15:45 UTC'), ['schema', 'timestamp', 'hash-mismatch']],
    'created_at 이 KST 가 아님': [good.replace('created_at: 2026-12-03T00:40:00+09:00', 'created_at: 2026-12-02T15:40:00Z'), ['timestamp', 'frontmatter']],
    'frontmatter id 바꿈': [good.replace('id: rv-20261203-sample-review', 'id: rv-20261203-other'), ['frontmatter', 'key-mismatch', 'key-mismatch', 'key-mismatch', 'callout-stale']],
    'frontmatter 없음': [good.slice(good.indexOf('# HOTL')), ['frontmatter']],
    'hotl 버전': [good.replace('hotl: 1\n', 'hotl: 2\n'), ['frontmatter']],
    'CRLF 로 저장': [good.replaceAll('\n', '\r\n'), ['format']],
    '본문에 CR 하나': [good.replace('두 길 모두', '두 길\r모두'), ['format']],
    '끝 개행 없음': [good.slice(0, -1), ['format']],
    '필드 순서 바꿈': [good.replace('- **reviewer:** hyuck\n- **thread:** none\n', '- **thread:** none\n- **reviewer:** hyuck\n'), ['format']],
    '엔트리 사이 빈 줄 추가': [good.replace(e2, '\n' + e2), ['format']],
    '줄 끝 공백': [good.replace('- **thread:** none\n', '- **thread:** none \n'), ['format', 'hash-mismatch']],
  };
  for (const [name, [text, want]] of Object.entries(cases)) {
    assert.notEqual(text, good, `${name}: 변형이 적용되지 않았다`);
    assert.deepEqual(codes(text, doc), want, name);
  }
});

test('3. Review Log 구간의 어느 줄을 지우든·끼워넣든, 어느 글자를 바꾸든·지우든 verify 는 실패한다 (전수, 후속 엔트리 포함)', () => {
  const { root, doc } = sample();
  // 처음 달린 코멘트 3건에 후속 엔트리 2건(여러 줄 결과, 팬아웃 합류)을 더해 모든 종류의 줄이 있게 한다
  ok(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-a6c3c124ccb6', '--decision', 'deferred', '--result-file', '-', '--now', '2026-12-03T01:00:00+09:00'], '다음 판에서 본다.\n\n  - 이유: 범위 밖');
  ok(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-4203d412c079', '--decision', 'fanout', '--reviewer', '@codex', '--thread', '[리뷰](t3://thread/abc)', '--result', '표로 바꾸자는 제안', '--now', '2026-12-03T01:05:00+09:00']);
  const good = read(doc);
  assert.deepEqual(codes(good, doc), []);
  const from = good.indexOf('## Review Log\n');
  const lines = good.split('\n');
  const first = lines.indexOf('## Review Log');
  let tried = 0;
  const mustFail = (text, what) => { tried++; assert.equal(H.verifyText(text, doc).ok, false, what); };
  for (let i = first; i < lines.length - 1; i++) {
    mustFail(lines.toSpliced(i, 1).join('\n'), `${i + 1}번째 줄 삭제: ${lines[i]}`);
    mustFail(lines.toSpliced(i, 0, lines[i]).join('\n'), `${i + 1}번째 줄 복제: ${lines[i]}`);
    // 제목 줄 앞은 본문이라 끼워넣기가 허용된다. 그 뒤로는 어디든 안 된다
    for (const extra of ['', '끼워넣은 줄', '  끼워넣은 줄', '- **note:** 끼워넣은 필드']) mustFail(lines.toSpliced(i + 1, 0, extra).join('\n'), `${i + 1}번째 줄 뒤에 ${JSON.stringify(extra)}`);
  }
  for (let i = from; i < good.length; i++) {
    const near = JSON.stringify(good.slice(Math.max(0, i - 20), i + 20));
    mustFail(good.slice(0, i) + (good[i] === 'a' ? 'b' : 'a') + good.slice(i + 1), `${i}번째 글자 바꿈: ${near}`);
    mustFail(good.slice(0, i) + good.slice(i + 1), `${i}번째 글자 삭제: ${near}`);
    if (good[i] !== ' ') mustFail(good.slice(0, i) + ' ' + good.slice(i), `${i}번째 글자 앞에 공백: ${near}`);
  }
  assert.ok(tried > 10000, `변형 ${tried}건`);
  // 엔트리 단위: 어느 것을 빼든, 어느 둘을 바꾸든, 어느 것을 끝에 한 번 더 붙이든
  const p = H.parseDoc(good);
  const withEntries = (entries) => `${p.lines.slice(0, p.logAt).join('\n')}\n${H.LOG_H2}\n\n${H.renderLog(entries, p.seal)}`;
  assert.equal(withEntries(p.entries), good);
  assert.equal(p.entries.length, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(H.verifyText(withEntries(p.entries.toSpliced(i, 1)), doc).ok, false, `엔트리 ${i} 삭제`);
    assert.equal(H.verifyText(withEntries([...p.entries, p.entries[i]]), doc).ok, false, `엔트리 ${i} 다시 붙임`);
    for (let j = i + 1; j < 5; j++) {
      const swapped = [...p.entries]; [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
      assert.equal(H.verifyText(withEntries(swapped), doc).ok, false, `엔트리 ${i}↔${j}`);
    }
  }
});

test('3. 해시까지 다시 맞춘 위조도 규칙을 어기면 걸린다', () => {
  const { doc } = sample();
  const good = read(doc);
  const forged = (edit) => codes(reforge(good, edit), doc);
  assert.deepEqual(forged((es) => es), [], '고치지 않고 다시 계산하면 원본과 같다');
  assert.equal(reforge(good, (es) => es), good);
  assert.deepEqual(forged((es) => { es[0].status = 'done'; return es; }), ['schema', 'state', 'state', 'state'], '스키마에 없는 status');
  assert.deepEqual(forged((es) => { es[0].source = 'email'; return es; }), ['schema']);
  assert.deepEqual(forged((es) => { es[0].at = '2026-12-02 15:45 UTC'; return es; }), ['schema', 'timestamp'], 'KST 가 아닌 시각');
  assert.deepEqual(forged((es) => { es[0].at = '2026-02-30 25:61 KST'; return es; }), ['timestamp'], '없는 날짜·시각');
  assert.deepEqual(forged((es) => { Object.assign(es[0], { decision: 'applied', status: 'applied', result: '반영함' }); return es; }), ['state'], '첫 엔트리를 결과가 난 것처럼 고쳐 쓰기');
  assert.deepEqual(forged((es) => { es[0].result = '이미 반영'; return es; }), ['state'], 'open 인데 result 가 pending 이 아님');
  assert.deepEqual(forged((es) => { es[0].decision = 'rejected'; return es; }), ['state'], 'decision 과 status 짝');
  assert.deepEqual(forged((es) => { es[0].target = 'quote:000000000000'; return es; }), ['target'], '인용 해시와 quote 불일치');
  assert.deepEqual(forged((es) => { es[1].comment = 'Tab\tand  spaces '; return es; }), ['format'], '정규화되지 않은 값');
  const follow = (es, i, extra = {}) => ({ ...es[i], at: '2026-12-03 01:00 KST', decision: 'applied', status: 'applied', result: '반영함', supersedes: es[i].id, ...extra });
  assert.deepEqual(forged((es) => [...es, follow(es, 0)]), [], '올바른 후속 엔트리는 통과');
  assert.deepEqual(forged((es) => [...es, follow(es, 0), follow(es, 0, { result: '다르게 반영함' })]), ['supersedes'], '한 엔트리를 두 번 잇는 갈래');
  assert.deepEqual(forged((es) => [...es, follow(es, 0, { comment: '코멘트를 슬쩍 바꿈' })]), ['supersedes'], '후속 엔트리가 코멘트 원문을 바꿈');
  assert.deepEqual(forged((es) => [...es, follow(es, 0, { supersedes: 'RL-000000000000' })]), ['supersedes'], '없는 엔트리를 이음');
  assert.deepEqual(forged((es) => [follow(es, 0, { at: es[0].at }), ...es]), ['supersedes'], '뒤에 오는 엔트리를 이음');
  assert.deepEqual(forged((es) => { es[2].at = '2026-12-03 00:44 KST'; return es; }), ['time-order'], '앞 엔트리보다 이른 시각');
  assert.deepEqual(forged((es) => { es[0].at = '2026-12-03 00:39 KST'; return es; }), ['time-order'], '문서가 만들어지기 전 시각');
  assert.deepEqual(forged((es) => { es[0].at = '2026-12-03 00:40 KST'; return es; }), [], '생성 시각과 같은 분은 허용');
  assert.deepEqual(forged((es) => [...es, { ...es[0], at: '2026-12-03 01:00 KST', supersedes: es[0].id }]), ['supersedes'], '상태가 같은 후속 엔트리');
});

test('3. verify --base: 꼬리를 지우고 seal 까지 맞춘 위조는 verify 단독으로는 통과하지만 git 기준선과 비교하면 걸린다', () => {
  const { root, doc } = sample();
  const git = (...args) => { const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const rel = SAMPLE_DOC;
  assert.deepEqual(ok(root, ['verify', '--doc', rel, '--base', 'HEAD']).base, 'HEAD');

  // 정상: 커밋 뒤에 엔트리가 늘어난 것은 통과
  const committed = read(doc);
  ok(root, ['apply-result', '--doc', rel, '--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', '--result', '예시를 넣어 고침', '--now', '2026-12-03T03:00:00+09:00']);
  assert.equal(cli(root, ['verify', '--doc', rel, '--base', 'HEAD']).status, 0);
  assert.equal(cli(root, ['verify', '--dir', path.dirname(rel), '--base', 'HEAD']).status, 0);

  // 위조 1: 커밋된 마지막 엔트리를 지우고 seal 을 맞춤(본문 callout 도 함께 지움)
  const truncated = reforge(committed, (es) => es.slice(0, 2)).replace(/> \[!review\][^]*?captured RL-[0-9a-f]{12}\n\n/, '');
  fs.writeFileSync(doc, truncated);
  assert.equal(cli(root, ['verify', '--doc', rel]).status, 0, '문서만 봐서는 알 수 없다(문서화된 한계)');
  const t = cli(root, ['verify', '--doc', rel, '--base', 'HEAD']);
  assert.equal(t.status, 1);
  assert.match(t.stderr, /\[base-diverged\].*이력 삭제/);

  // 위조 2: 코멘트 문장을 고치고 해시를 전부 다시 계산
  fs.writeFileSync(doc, reforge(committed, (es) => { es[1].comment = '완전히 다른 말'; return es; }));
  assert.equal(cli(root, ['verify', '--doc', rel]).status, 0);
  const w = cli(root, ['verify', '--doc', rel, '--base', 'HEAD']);
  assert.equal(w.status, 1);
  assert.match(w.stderr, /\[base-diverged\].*2번째 엔트리/);
  assert.equal(cli(root, ['hook-check', '--base', 'HEAD'], JSON.stringify({ cwd: root })).status, 2, '훅 점검도 같은 기준선을 쓴다');

  // 기준선에 없는 새 문서는 비교 없이 통과, 없는 ref 는 사용법 오류
  fs.writeFileSync(doc, committed);
  const fresh = ok(root, ['init', '--title', 't', '--slug', 'new-doc', '--dir', '.', '--now', '2026-12-03T04:00:00+09:00']);
  assert.equal(ok(root, ['verify', '--doc', fresh.path, '--base', 'HEAD']).base, 'absent');
  assert.equal(cli(root, ['verify', '--doc', rel, '--base', 'no-such-ref']).status, 2);
});

test('3. 로그 순서는 시간 순서다: 마지막 엔트리보다 이른 시각으로는 붙일 수 없다', () => {
  const { root, doc } = sample();
  const before = sha256(doc);
  const body = JSON.stringify({ source: 'chat', comments: [{ text: '과거로 끼워 넣기' }] });
  for (const now of ['2026-12-03T00:49:00+09:00', '2026-12-02T15:49:59Z', '2025-01-01T00:00:00+09:00']) {
    const r = cli(root, ['append', '--doc', doc, '--from-json', '-', '--now', now], body);
    assert.equal(r.status, 1, now);
    assert.match(r.stderr, /\[time-order\]/);
    assert.equal(sha256(doc), before);
  }
  assert.equal(cli(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', '--result', 'x', '--now', '2026-12-03T00:00:00+09:00']).status, 1);
  assert.equal(sha256(doc), before);
  assert.equal(ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T00:50:00+09:00'], body).added, 1, '같은 분은 허용');
});

test('3. 코멘트로 읽히지 않는 [!review] 줄은 조용히 넘기지 않는다 (들여쓰기·목록 안·붙여 쓰기)', () => {
  const { root, doc } = sample();
  const base = read(doc);
  for (const line of ['  > [!review] @codex 들여쓴 callout', '- > [!review] 목록 안 callout', '> > [!review] 겹친 인용', '>[!review]붙여 쓴 것', '여기에 [!review] 를 그냥 적음', '> [!REVIEW]x']) {
    fs.writeFileSync(doc, base.replace('### 남는 것\n', `${line}\n\n### 남는 것\n`));
    assert.deepEqual(codes(read(doc), doc), ['callout-invalid'], line);
    const before = sha256(doc);
    assert.equal(cli(root, ['ingest', '--doc', doc, '--from-doc']).status, 1, line);
    assert.equal(sha256(doc), before, line);
  }
  // `>` 없이 이어 쓴 줄은 화면에서는 callout 안으로 보인다. 잘라 먹지 않고 막는다
  fs.writeFileSync(doc, base.replace('### 남는 것\n', '> [!review] @codex\n> 첫 줄\n이어 쓴 둘째 줄\n\n### 남는 것\n'));
  assert.deepEqual(codes(read(doc), doc), ['callout-invalid']);
  // 울타리가 아닌 줄(정보 문자열에 백틱) 뒤의 callout 은 숨겨지지 않는다
  fs.writeFileSync(doc, base.replace('### 남는 것\n', '``` `x` 는 울타리가 아니다\n\n> [!review]\n> 숨지 않는 코멘트\n\n### 남는 것\n'));
  assert.deepEqual(codes(read(doc), doc), ['callout-uncaptured']);
  assert.equal(ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T03:00:00+09:00']).added, 1);
  fs.writeFileSync(doc, base.replace('### 남는 것\n', '글 속에서는 `> [!review]` 처럼 백틱으로 감싼다.\n\n    > [!review] 들여쓴 코드 블록도 [!review] 로 걸린다\n\n### 남는 것\n'));
  assert.deepEqual(codes(read(doc), doc), ['callout-invalid'], '백틱 안은 괜찮고, 들여쓴 줄은 실패 쪽으로 닫힌다');
});

test('3. verify --dir --base: 기준선에 있던 리뷰 문서를 지우거나 이름을 바꾸면 실패한다', () => {
  const { root, doc } = sample();
  const git = (...args) => { const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const dir = path.join('docs', 'reviews');
  assert.equal(cli(root, ['verify', '--dir', dir, '--base', 'HEAD']).status, 0);
  // 이름을 바꾸고 id·해시를 전부 다시 맞춘 문서: 그 문서만 보면 새 문서라 통과한다
  const moved = path.join(root, dir, '2026-12-03-moved.md');
  fs.writeFileSync(moved, reforge(read(doc).replace('id: rv-20261203-sample-review', 'id: rv-20261203-moved'), (es) => es.slice(0, 1)).replace(/> \[!review\][^]*?captured RL-[0-9a-f]{12}\n\n/, ''));
  fs.rmSync(doc);
  assert.equal(ok(root, ['verify', '--doc', path.join(dir, '2026-12-03-moved.md'), '--base', 'HEAD']).base, 'absent');
  const r = cli(root, ['verify', '--dir', dir, '--base', 'HEAD']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /2026-12-03-sample-review\.md: \[base-deleted\]/);
  assert.equal(cli(root, ['verify', '--dir', dir, '--base', 'nope']).status, 2);
  assert.equal(cli(root, ['verify', '--dir', dir]).status, 0, '기준선 없이는 알 수 없다(문서화된 한계)');
});

test('3. 경로 규칙: docs/reviews/ 또는 Reviews/ 바로 아래, 파일 이름과 id·날짜가 일치해야 한다', () => {
  const { root, doc } = sample();
  const text = read(doc);
  const at = (...parts) => { const f = path.join(root, ...parts); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  const errs = (f) => H.verifyText(read(f), f).errors.map((e) => `${e.code}:${e.message.slice(0, 12)}`);
  assert.deepEqual(codes(text, at('Reviews', '2026-12-03-sample-review.md')), []);
  assert.deepEqual(codes(text, at('notes', '2026-12-03-sample-review.md')), ['path']);
  assert.deepEqual(codes(text, at('reviews', '2026-12-03-sample-review.md')), ['path'], 'docs/ 아래가 아닌 reviews/');
  assert.deepEqual(codes(text, at('docs', 'reviews', 'sub', '2026-12-03-sample-review.md')), ['path']);
  assert.deepEqual(codes(text, at('docs', 'reviews', 'sample-review.md')), ['path']);
  assert.deepEqual(codes(text, at('docs', 'reviews', '2026-12-03-Sample.md')), ['path']);
  assert.deepEqual(errs(at('docs', 'reviews', '2026-12-04-sample-review.md')).map((e) => e.split(':')[0]), ['frontmatter', 'frontmatter'], '이름의 날짜가 id·created_at 과 다름');
  assert.deepEqual(codes(text, at('docs', 'reviews', '2026-12-03-renamed.md')), ['frontmatter']);

  const dir = cli(root, ['verify', '--dir', path.join('docs', 'reviews')]);
  assert.equal(dir.status, 1, '--dir 은 그 안의 모든 .md 를 본다');
  const report = JSON.parse(dir.stdout);
  assert.deepEqual([report.checked, report.failed], [6, 5], '하위 폴더에 숨긴 문서도 보고, 경로 규칙으로 실패시킨다');
  assert.deepEqual(report.docs.map((d) => path.relative(path.join(root, 'docs', 'reviews'), path.resolve(root, d.doc))), ['2026-12-03-Sample.md', '2026-12-03-renamed.md', '2026-12-03-sample-review.md', '2026-12-04-sample-review.md', 'sample-review.md', path.join('sub', '2026-12-03-sample-review.md')]);
  assert.equal(cli(root, ['verify', '--dir', 'nope']).status, 2);
  assert.equal(cli(root, ['verify']).status, 2);
  assert.equal(cli(root, ['verify', '--doc', doc, '--dir', '.']).status, 2);
});

// ---------- 독립 점검에서 실제로 재현된 구멍 (각각 막고 여기서 고정한다) ----------

test('점검 1. 짝 없는 서러게이트가 든 코멘트를 넣어도 로그가 깨지지 않는다', () => {
  const { root, doc } = sample();
  const r = ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T05:00:00+09:00'], '{"source":"chat","comments":[{"text":"broken \\ud83d surrogate"}]}');
  assert.equal(r.added, 1);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0, '쓴 직후의 문서가 검증을 통과한다');
  assert.equal(H.parseDoc(read(doc)).entries.at(-1).comment, 'broken \ufffd surrogate');
  assert.equal(ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T05:01:00+09:00'], '{"source":"chat","comments":[{"text":"broken \\ud83d surrogate"}]}').appended, false);
});

test('점검 2. 화면에는 리뷰 코멘트로 보이는데 도구가 건너뛰던 callout 꼴', () => {
  const { root, doc } = sample();
  const base = read(doc);
  const put = (block) => fs.writeFileSync(doc, base.replace('### 남는 것\n', `${block}\n\n### 남는 것\n`));
  const blocks = {
    '목록 안에서 닫히지 않은 울타리 뒤': '- 예시:\n  ~~~\n  code\n\n> [!review] @codex A\n\n- 또:\n  ~~~\n  more',
    'HTML 주석 안의 울타리 사이': '<!--\n```\n-->\n\n> [!review] B\n\n<!--\n```\n-->',
    'Obsidian 메타데이터 꼴': '> [!review|wide] D',
  };
  for (const [name, block] of Object.entries(blocks)) {
    put(block);
    assert.deepEqual(codes(read(doc), doc), ['callout-uncaptured'], name);
    assert.equal(ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T05:00:00+09:00']).added, 1, name);
    assert.equal(cli(root, ['verify', '--doc', doc]).status, 0, name);
    fs.writeFileSync(doc, base);
  }
  put('설명 `x\r> [!review] C` 끝');
  assert.deepEqual(codes(read(doc), doc), ['format'], 'CR 로 줄을 나눠 백틱 안에 숨긴 callout');
  put('> [!review|wide\n> 닫히지 않은 꼴');
  assert.deepEqual(codes(read(doc), doc), ['callout-invalid']);
});

test('점검 3. 프로토타입 키 이름으로 검증기를 죽일 수 없고, 훅 점검은 어떤 오류에도 exit 2 다', () => {
  const { root, doc } = sample();
  for (const word of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    fs.writeFileSync(doc, BUILT.doc.replace('- **decision:** noted', `- **decision:** ${word}`));
    const v = cli(root, ['verify', '--doc', doc]);
    assert.equal(v.status, 1, word);
    assert.doesNotMatch(v.stderr, /TypeError|\[internal\]/, word);
    assert.match(v.stderr, /\[schema\]/);
    const h = cli(root, ['hook-check'], JSON.stringify({ cwd: root }));
    assert.equal(h.status, 2, word);
    fs.writeFileSync(doc, BUILT.doc);
    const before = sha256(doc);
    for (const args of [['apply-result', '--doc', doc, '--comment-key', 'RL-df66b2b7fd9f', '--decision', word, '--result', 'x'], [word], ['verify', `--${word}`, 'x'], ['fanout-plan', '--doc', doc, '--fanout', `@${word}`]]) {
      const r = cli(root, args);
      assert.ok(r.status === 2 || (args[0] === 'fanout-plan' && r.status === 0), `${args.join(' ')} → ${r.status}`);
      assert.doesNotMatch(r.stderr, /TypeError|\[internal\]/, args.join(' '));
    }
    assert.equal(sha256(doc), before);
  }
  // 읽을 수 없는 문서: 훅은 통과(0)나 비차단 오류(1)로 새지 않는다
  fs.chmodSync(doc, 0o000);
  try {
    const h = cli(root, ['hook-check'], JSON.stringify({ cwd: root }));
    assert.equal(h.status, 2, h.stderr);
    assert.equal(cli(root, ['verify', '--doc', doc]).status, 1);
  } finally { fs.chmodSync(doc, 0o644); }
});

test('점검 4. 캡처된 callout 의 머리줄(태그·인용)만 바꾸면 verify 가 실패한다', () => {
  const { root, doc } = sample();
  const base = read(doc);
  for (const [from, to] of [['> [!review] #C-1 @codex L24-L29', '> [!review] #C-1 L24-L29'], ['> [!review] #C-1 @codex L24-L29', '> [!review] #C-1 @codex @opus L24-L29'], ['> [!review] #C-1 @codex L24-L29', '> [!review] #C-1 @codex "새로 붙인 인용" L24-L29']]) {
    fs.writeFileSync(doc, base.replace(from, to));
    assert.deepEqual(codes(read(doc), doc), ['callout-edited'], to);
    const before = sha256(doc);
    for (const args of [['ingest', '--doc', doc, '--from-doc'], ['fanout-plan', '--doc', doc], ['append', '--doc', doc, '--from-json', '-']]) {
      const r = cli(root, args, '{"source":"chat","comments":[{"text":"x"}]}');
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /\[callout-edited\].*머리줄을 되돌리세요/);
    }
    assert.equal(sha256(doc), before, to);
  }
  fs.writeFileSync(doc, base.replace('> [!review] #C-1 @codex L24-L29', '> [!review] #C-9 @codex L24-L29'));
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0, '줄 범위가 있을 때 #id 는 로그에 남지 않으므로 바꿔도 된다');
});

test('점검 5·6. 앞부분이 같은 긴 인용은 서로 다른 코멘트다. 표시처럼 생긴 코멘트 줄은 지워지지 않는다', () => {
  const { root, doc } = sample();
  const long = '가'.repeat(400);
  const r = ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T05:00:00+09:00'], JSON.stringify({ source: 'chat', comments: [{ target: { quote: long + ' 하나' }, text: '같은 말' }, { target: { quote: long + ' 둘' }, text: '같은 말' }] }));
  assert.deepEqual(r.entries.map((e) => e.appended), [true, true]);
  assert.deepEqual(H.parseDoc(read(doc)).entries.slice(-2).map((e) => e.quote), [long + ' 하나', long + ' 둘'], '인용은 잘리지 않는다');

  fs.writeFileSync(doc, read(doc).replace('### 남는 것\n', '> [!review] 아래 줄이 왜 남아 있나요\n> status: captured RL-4203d412c079\n> 지워야 하지 않나요\n\n### 남는 것\n'));
  const c = ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T05:10:00+09:00']);
  assert.equal(c.added, 1);
  assert.equal(H.parseDoc(read(doc)).entries.at(-1).comment, '아래 줄이 왜 남아 있나요\nstatus: captured RL-4203d412c079\n지워야 하지 않나요');
  assert.ok(read(doc).includes(`> 지워야 하지 않나요\n> status: captured ${c.entries.at(-1).id}\n`));
  const once = sha256(doc);
  assert.equal(ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T05:20:00+09:00']).appended, false);
  assert.equal(sha256(doc), once);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
});

test('점검 7·8. 해시를 맞춘 위조의 나머지 규칙과 지나치게 큰 줄 번호', () => {
  const { root, doc } = sample();
  const good = read(doc);
  const forged = (edit) => codes(reforge(good, edit), doc);
  assert.deepEqual(forged((es) => { es[0].target = 'L9-L3'; return es; }), ['target'], '거꾸로 된 범위');
  assert.deepEqual(forged((es) => { es[0].target = 'L1-L99999999999'; return es; }), ['schema'], '열 자리 넘는 줄 번호');
  assert.deepEqual(forged((es) => [...es, { ...es[0], at: '2026-12-03 01:00 KST', decision: 'applied', status: 'applied', result: 'Pending', supersedes: es[0].id }]), ['state'], '대소문자만 바꾼 pending');
  assert.deepEqual(forged((es) => { es[1].comment = '앞\n<!--\n뒤'; return es; }), ['format'], '렌더된 화면에서 뒤 엔트리를 가리는 코멘트');

  const before = sha256(doc);
  const send = (comments) => cli(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T05:00:00+09:00'], JSON.stringify({ source: 'chat', comments }));
  for (const comments of [[{ text: 'x', target: { startLine: 1e21 } }], [{ text: 'x', target: { startLine: 1, endLine: 1e10 } }], [{ text: 'x', target: { startLine: 1.5 } }], [{ text: '앞 <!-- 뒤' }], [{ text: 'x', target: { quote: '<!--' } }], [{ text: 'x', reviewer: '<!--' }]]) {
    const r = send(comments);
    assert.equal(r.status, 2, JSON.stringify(comments));
    assert.doesNotMatch(r.stderr, /\[internal\]/);
  }
  for (const args of [['--result', '끝 <!--'], ['--result', 'x', '--thread', '<!--']]) assert.equal(cli(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', ...args]).status, 2);
  assert.equal(sha256(doc), before);
  assert.equal(cli(root, ['init', '--title', '[!REVIEW] 제목', '--slug', 't', '--dir', '.']).status, 2);
  assert.equal(cli(root, ['init', '--title', '<!-- 제목', '--slug', 't', '--dir', '.']).status, 2);

  // 다시 열 때 PENDING 이라고 써도 로그에는 정해진 꼴로 남는다
  ok(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-df66b2b7fd9f', '--decision', 'rejected', '--result', '범위 밖', '--now', '2026-12-03T05:00:00+09:00']);
  ok(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-df66b2b7fd9f', '--decision', 'noted', '--result', ' PENDING ', '--now', '2026-12-03T05:01:00+09:00']);
  assert.equal(H.parseDoc(read(doc)).entries.at(-1).result, 'pending');

  // callout 의 터무니없는 줄 번호는 옵션으로 읽지 않고 코멘트 글자로 남긴다(막히지 않는다)
  fs.writeFileSync(doc, read(doc).replace('### 남는 것\n', '> [!review] L99999999999999999999999 줄을 봐 주세요\n\n> [!review] 주석 <!-- 열기\n\n### 남는 것\n'));
  assert.deepEqual(codes(read(doc), doc), ['callout-uncaptured', 'callout-invalid']);
  fs.writeFileSync(doc, read(doc).replace('> [!review] 주석 <!-- 열기\n\n', ''));
  assert.equal(ok(root, ['ingest', '--doc', doc, '--now', '2026-12-03T05:02:00+09:00']).added, 1);
  const e = H.parseDoc(read(doc)).entries.at(-1);
  assert.deepEqual([e.target, e.comment], ['doc', 'L99999999999999999999999 줄을 봐 주세요']);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
});

test('점검 9. verify --dir: 대문자 확장자로 숨기거나, 문서를 같은 이름의 폴더로 바꿔도 걸린다', () => {
  const { root, doc } = sample();
  const git = (...args) => { const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: ENV }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  const dir = path.dirname(doc);
  fs.writeFileSync(path.join(dir, '2026-12-03-shout.MD'), read(doc));
  const upper = cli(root, ['verify', '--dir', dir]);
  assert.equal(upper.status, 1);
  assert.match(upper.stderr, /2026-12-03-shout\.MD: \[path\]/);
  fs.rmSync(path.join(dir, '2026-12-03-shout.MD'));

  const committed = read(doc);
  fs.rmSync(doc);
  fs.mkdirSync(doc);
  const r = cli(root, ['verify', '--dir', dir, '--base', 'HEAD']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\[base-deleted\]/);
  fs.rmSync(doc, { recursive: true });

  // 폴더 이름의 대소문자만 바꿔도(docs/reviews → docs/Reviews) 기준선과 비교된다
  fs.renameSync(dir, path.join(root, 'docs', 'tmp'));
  fs.renameSync(path.join(root, 'docs', 'tmp'), path.join(root, 'docs', 'Reviews'));
  const moved = path.join(root, 'docs', 'Reviews', path.basename(doc));
  fs.writeFileSync(moved, committed);
  assert.equal(ok(root, ['verify', '--doc', moved, '--base', 'HEAD']).base, 'HEAD');
  fs.writeFileSync(moved, reforge(committed, (es) => es.slice(0, 2)).replace(/> \[!review\][^]*?captured RL-[0-9a-f]{12}\n\n/, ''));
  assert.equal(cli(root, ['verify', '--doc', moved]).status, 0);
  for (const args of [['--doc', moved], ['--dir', path.dirname(moved)]]) {
    const c = cli(root, ['verify', ...args, '--base', 'HEAD']);
    assert.equal(c.status, 1, args[0]);
    assert.match(c.stderr, /\[base-diverged\].*이력 삭제/);
  }
  fs.rmSync(moved);
  assert.match(cli(root, ['verify', '--dir', path.dirname(moved), '--base', 'HEAD']).stderr, /\[base-deleted\]/);
});

// ---------- 4) 멱등성 ----------

test('4. 같은 입력을 다시 넣어도 파일 해시·건수가 그대로이고 exit 0, "appended": false', () => {
  const { root, doc } = sample();
  const before = sha256(doc);
  const json = read(path.join(root, 'inline-comments.json'));
  for (const args of [['ingest', '--doc', doc, '--from-json', 'inline-comments.json'], ['append', '--doc', doc, '--from-json', '-'], ['ingest', '--doc', doc, '--from-doc'], ['ingest', '--doc', doc]]) {
    const r = cli(root, [...args, '--now', '2027-01-01T00:00:00+09:00'], json);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.appended, false, args.join(' '));
    assert.equal(out.count, 3);
    assert.ok(out.entries.every((e) => e.appended === false));
    assert.equal(sha256(doc), before, args.join(' '));
  }
});

test('4. comment_key 정규화: 대소문자·NFC/NFD·개행·양끝 공백이 달라도 같은 코멘트, 대상이나 출처가 다르면 다른 코멘트', () => {
  const { root, doc } = sample();
  const before = sha256(doc);
  const send = (source, comments) => ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T05:00:00+09:00'], JSON.stringify({ source, comments }));
  const multi = '누가 언제 결정했는지도 남는다고 적어 주세요.\n\n예: reviewer, at';
  const same = send('t3-inline', [
    { target: { startLine: 21, endLine: 22 }, text: '  이 단락을 더 구체적으로\n' },
    { target: { startLine: 21, endLine: 22 }, text: '이 단락을 더 구체적으로'.normalize('NFD'), reviewer: '다른 사람' },
    { target: { startLine: 36 }, text: multi.replaceAll('\n', '\r\n').replace('reviewer', 'REVIEWER') + '   ' },
  ]);
  assert.equal(same.appended, false);
  assert.deepEqual(same.entries.map((e) => e.id), ['RL-df66b2b7fd9f', 'RL-df66b2b7fd9f', 'RL-a6c3c124ccb6']);
  assert.equal(sha256(doc), before);

  const twice = send('t3-inline', [{ target: { startLine: 22, endLine: 22 }, text: '이 단락을 더 구체적으로' }, { target: { startLine: 22, endLine: 22 }, text: '이 단락을 더 구체적으로' }]);
  assert.deepEqual(twice.entries.map((e) => e.appended), [true, false], '한 번에 두 번 넣어도 한 건');
  assert.equal(send('chat', [{ target: { startLine: 21, endLine: 22 }, text: '이 단락을 더 구체적으로' }]).added, 1, '출처가 다르면 다른 코멘트');
  assert.equal(send('t3-inline', [{ text: '문서 전체에 대한 의견', thread: 'T3 스레드 링크' }]).added, 1);
  assert.equal(send('t3-inline', [{ target: { quote: '두 길 모두   같은 로그\n형식으로 모인다.' }, text: '문서 전체에 대한 의견' }]).added, 1, '인용만 있는 대상');
  const p = H.parseDoc(read(doc));
  assert.equal(p.entries.length, 7);
  assert.deepEqual(p.entries.slice(-2).map((e) => [e.target.replace(/[0-9a-f]{12}$/, '…'), e.quote, e.thread]), [['doc', 'none', 'T3 스레드 링크'], ['quote:…', '두 길 모두 같은 로그 형식으로 모인다.', 'none']]);
  assert.equal(new Set(p.entries.map((e) => e.id)).size, 7, 'id 는 겹치지 않는다');
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
});

test('4. 잘못된 입력은 exit 2 이고 문서를 건드리지 않는다. 깨진 문서에는 append 하지 않는다(exit 1)', () => {
  const { root, doc } = sample();
  const before = sha256(doc);
  const send = (body) => cli(root, ['append', '--doc', doc, '--from-json', '-'], typeof body === 'string' ? body : JSON.stringify(body));
  const c = { text: '의견' };
  const bad = {
    'JSON 아님': '{',
    'source 없음': { comments: [c] },
    'in-doc 은 JSON 으로 못 넣음': { source: 'in-doc', comments: [c] },
    '모르는 항목': { source: 'chat', comments: [c], extra: 1 },
    '빈 text': { source: 'chat', comments: [{ text: '' }] },
    '공백뿐인 text': { source: 'chat', comments: [{ text: ' \n ' }] },
    '줄 번호 0': { source: 'chat', comments: [{ text: '의견', target: { startLine: 0 } }] },
    '거꾸로 된 범위': { source: 'chat', comments: [{ text: '의견', target: { startLine: 9, endLine: 3 } }] },
    'endLine 만': { source: 'chat', comments: [{ text: '의견', target: { endLine: 3 } }] },
    '다른 문서': { source: 'chat', doc: 'docs/reviews/2026-12-03-other.md', comments: [c] },
    'comments 가 배열이 아님': { source: 'chat', comments: c },
  };
  for (const [name, body] of Object.entries(bad)) {
    const r = send(body);
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.equal(sha256(doc), before, name);
  }
  assert.equal(send({ source: 'chat', comments: [] }).status, 0, '빈 목록은 no-op');
  assert.equal(sha256(doc), before);
  assert.equal(cli(root, ['append', '--doc', 'docs/reviews/none.md', '--from-json', '-'], '{}').status, 2);
  assert.equal(cli(root, ['verify', '--doc', path.dirname(doc)]).status, 2, '디렉터리를 --doc 으로');
  assert.equal(cli(root, ['append', '--doc', doc, '--from-json', path.dirname(doc)]).status, 2);
  assert.equal(cli(root, ['append', '--doc', doc]).status, 2);
  assert.equal(cli(root, ['ingest', '--doc', doc, '--from-doc', '--from-json', '-'], '{}').status, 2);
  assert.equal(cli(root, ['frobnicate']).status, 2);
  assert.equal(cli(root, ['verify', '--doc', doc, '--nope']).status, 2);
  assert.equal(cli(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03 00:40'], '{}').status, 2, '시간대 없는 --now');

  fs.writeFileSync(doc, read(doc).replace('- **reviewer:** hyuck', '- **reviewer:** someone'));
  const broken = sha256(doc);
  const r = send({ source: 'chat', comments: [c] });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /\[hash-mismatch\]/);
  assert.equal(sha256(doc), broken, '깨진 로그 위에 덧쓰지 않는다');
  assert.equal(cli(root, ['apply-result', '--doc', doc, '--comment-key', 'RL-a6c3c124ccb6', '--decision', 'applied', '--result', 'x']).status, 1);
  assert.equal(cli(root, ['fanout-plan', '--doc', doc]).status, 1);
  assert.equal(sha256(doc), broken);
});

test('4. 읽은 뒤 다른 쪽이 파일을 바꿨으면 덮어쓰지 않는다', () => {
  const { doc } = sample();
  const before = read(doc);
  fs.writeFileSync(doc, before + ' ');
  assert.throws(() => H.writeAtomic(doc, before, before + 'x'), (err) => err.code === 'conflict' && err.exit === 1);
  assert.equal(read(doc), before + ' ');
  H.writeAtomic(doc, before + ' ', before);
  assert.equal(read(doc), before);
  assert.deepEqual(fs.readdirSync(path.dirname(doc)), [path.basename(doc)], '임시 파일이 남지 않는다');
});

// ---------- 5) follow-up ----------

test('5. apply-result 는 새 엔트리만 붙이고 이전 항목은 그대로 두며 supersedes 로 잇는다', () => {
  const { root, doc } = sample();
  const before = read(doc);
  const key = H.parseDoc(before).entries[0].comment_key;
  const apply = (...args) => ok(root, ['apply-result', '--doc', doc, ...args]);

  const a = apply('--comment-key', key, '--decision', 'applied', '--result', '예시 두 개를 넣어 단락을 고쳤다', '--now', '2026-12-03T01:10:00+09:00');
  assert.deepEqual([a.appended, a.added, a.count, a.supersedes, a.root], [true, 1, 4, 'RL-df66b2b7fd9f', 'RL-df66b2b7fd9f']);
  const v1 = read(doc);
  assert.ok(v1.startsWith(before.slice(0, sealAt(before))), '이전 엔트리의 글자는 한 바이트도 바뀌지 않는다');
  const p1 = H.parseDoc(v1);
  const f = p1.entries[3];
  assert.deepEqual([f.supersedes, f.decision, f.status, f.result, f.at, f.prev], ['RL-df66b2b7fd9f', 'applied', 'applied', '예시 두 개를 넣어 단락을 고쳤다', '2026-12-03 01:10 KST', p1.entries[2].entry_hash]);
  assert.deepEqual([f.source, f.target, f.quote, f.comment, f.reviewer], ['t3-inline', 'L21-L22', p1.entries[0].quote, '이 단락을 더 구체적으로', 'hyuck'], '코멘트 원문과 대상은 그대로 옮겨진다');
  assert.notEqual(f.id, p1.entries[0].id);
  assert.deepEqual([p1.entries[0].status, p1.entries[0].result], ['open', 'pending'], '이전 항목은 그대로');
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);

  // 같은 결과를 다시 넣으면 no-op
  const sha1 = sha256(doc);
  for (const k of [key, 'RL-df66b2b7fd9f', f.id]) {
    const again = apply('--comment-key', k, '--decision', 'applied', '--result', '  예시 두 개를 넣어 단락을 고쳤다\n', '--now', '2026-12-04T00:00:00+09:00');
    assert.deepEqual([again.appended, again.count, again.entries[0].id], [false, 4, f.id]);
    assert.equal(sha256(doc), sha1);
  }

  // 결정을 바꾸면 최신 엔트리를 잇는 또 하나의 엔트리. 원래 key 로 불러도 최신을 잇는다(갈래 없음)
  const b = apply('--comment-key', key, '--decision', 'deferred', '--result', '다음 판에서 다시 본다', '--now', '2026-12-03T01:20:00+09:00');
  assert.equal(b.supersedes, f.id);
  const c = apply('--comment-key', key, '--decision', 'applied', '--result', '예시 두 개를 넣어 단락을 고쳤다', '--now', '2026-12-03T01:30:00+09:00');
  assert.equal(c.supersedes, b.entries[0].id);
  assert.notEqual(c.entries[0].id, f.id, '같은 결과로 되돌아와도 id 는 겹치지 않는다');
  const d = apply('--comment-key', key, '--decision', 'noted', '--result', 'pending', '--now', '2026-12-03T01:40:00+09:00');
  assert.equal(d.entries[0].status, 'open', '다시 열기');
  const v2 = read(doc);
  assert.ok(v2.startsWith(v1.slice(0, sealAt(v1))));
  assert.equal(H.parseDoc(v2).entries.length, 7);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
});

test('5. apply-result: 여러 줄 결과, 잘못된 조합, 없는 key', () => {
  const { root, doc } = sample();
  const run = (args, input) => cli(root, ['apply-result', '--doc', doc, '--now', '2026-12-03T01:50:00+09:00', ...args], input);
  const r = run(['--comment-key', 'RL-a6c3c124ccb6', '--decision', 'rejected', '--result-file', '-'], '이미 at 과 reviewer 가 있다.\n\n  - 항목에 그대로 남는다\r\n');
  assert.equal(r.status, 0, r.stderr);
  const e = H.parseDoc(read(doc)).entries.at(-1);
  assert.equal(e.result, '이미 at 과 reviewer 가 있다.\n\n  - 항목에 그대로 남는다');
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
  const before = sha256(doc);
  const bad = [
    ['--comment-key', 'RL-000000000000', '--decision', 'applied', '--result', 'x'],
    ['--decision', 'applied', '--result', 'x'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'done', '--result', 'x'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', '--result', 'pending'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', '--status', 'open', '--result', 'x'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'noted', '--result', '반영함'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'fanout', '--status', 'fanout-pending', '--result', '결과'],
    ['--comment-key', 'RL-df66b2b7fd9f', '--decision', 'applied', '--result', 'x', '--result-file', '-'],
  ];
  for (const args of bad) {
    assert.equal(run(args).status, 2, args.join(' '));
    assert.equal(sha256(doc), before, args.join(' '));
  }
});

// ---------- 6) fanout-plan dry-run ----------

test('6. fanout-plan 은 @codex 코멘트를 launch JSON 으로 내놓을 뿐, 문서를 바꾸지도 스레드를 열지도 않는다', () => {
  const { root, doc } = sample();
  const before = sha256(doc);
  const plan = ok(root, ['fanout-plan', '--doc', SAMPLE_DOC]);
  assert.equal(sha256(doc), before, '문서는 그대로');
  assert.deepEqual([plan.ok, plan.dry_run, plan.availability_checked, plan.skipped.length, plan.launches.length], [true, true, false, 0, 1]);
  const [l] = plan.launches;
  assert.deepEqual([l.tool, l.entry_id, l.tags], ['t3_thread_launch', 'RL-4203d412c079', ['@codex']]);
  assert.deepEqual(Object.keys(l.args).sort(), ['clientRequestId', 'message', 'modelSelection', 'title'], 't3_thread_launch 가 받는 항목만');
  assert.deepEqual(l.args.modelSelection, { provider: 'codex', model: 'gpt-6.2-astra' });
  assert.equal(l.args.clientRequestId, 'hotl-rv-20261203-sample-review-RL-4203d412c079-codex-gpt-6.2-astra', '다시 계획해도 같은 요청 id');
  for (const part of [doc, 'rv-20261203-sample-review', 'L24-L29', 'rewrite this paragraph to be more specific', l.comment_key, '결과를 Review Log 항목으로 돌려주세요. 문서 이력을 지우거나 다시 쓰지 말 것']) {
    assert.ok(l.args.message.includes(part), `프롬프트에 ${part}`);
  }
  assert.deepEqual(l.merge.slice(0, 9), ['apply-result', '--doc', doc, '--comment-key', l.comment_key, '--decision', 'fanout', '--status', 'fanout-merged']);
  assert.deepEqual(ok(root, ['fanout-plan', '--doc', SAMPLE_DOC]), plan, '계획은 결정론적이다');

  // 실행 수단이 없다는 구조적 증거: 스크립트는 네트워크 모듈을 쓰지 않고, 자식 프로세스는 git 뿐이다
  const src = read(CLI);
  assert.doesNotMatch(src, /node:(http|https|net|tls|dgram|worker_threads)|\bfetch\(|WebSocket|XMLHttpRequest/);
  assert.deepEqual([...src.matchAll(/spawnSync\(([^,]+),/g)].map((m) => m[1]), ["'git'", "'git'"]);
});

test('6. 태그 매핑(reviewers.json), --fanout 강제, 없는 프로바이더·모르는 태그 생략', () => {
  const { root, doc } = sample();
  const reviewers = H.loadReviewers();
  assert.deepEqual(reviewers, {
    '@codex': { provider: 'codex', model: 'gpt-6.2-astra' },
    '@astra': { provider: 'codex', model: 'gpt-6.2-astra' },
    '@neon': { provider: 'antigravity', model: 'gemini-4-neon' },
    '@opus': { provider: 'claudeAgent', model: 'claude-opus-5-5' },
    '@reviewer': { provider: 'claudeAgent', model: 'claude-fable-5-2', options: [{ id: 'effort', value: 'high' }] },
  });

  const none = ok(root, ['fanout-plan', '--doc', doc, '--available', 'claudeAgent,antigravity']);
  assert.equal(none.availability_checked, true);
  assert.deepEqual(none.launches, [], '환경에 없는 프로바이더는 launch 에서 빠진다');
  assert.deepEqual(none.skipped, [{ entry_id: 'RL-4203d412c079', tag: '@codex', reason: 'provider-unavailable', provider: 'codex' }]);

  const forced = ok(root, ['fanout-plan', '--doc', doc, '--fanout', '@opus,neon,@Reviewer,@astra,@nobody', '--available', 'codex,claudeAgent']);
  const brief = forced.launches.map((l) => [l.entry_id, l.tags.join('+'), l.args.modelSelection.provider, l.args.modelSelection.model, l.args.modelSelection.options?.[0]?.value ?? '-']);
  const codex = (id, tags) => [id, tags, 'codex', 'gpt-6.2-astra', '-'];
  const claude = (id) => [[id, '@opus', 'claudeAgent', 'claude-opus-5-5', '-'], [id, '@reviewer', 'claudeAgent', 'claude-fable-5-2', 'high']];
  assert.deepEqual(brief, [
    ...claude('RL-df66b2b7fd9f'), codex('RL-df66b2b7fd9f', '@astra'),
    ...claude('RL-a6c3c124ccb6'), codex('RL-a6c3c124ccb6', '@astra'),
    codex('RL-4203d412c079', '@codex+@astra'), ...claude('RL-4203d412c079'),
  ], '--fanout 은 열린 코멘트 전부에, 같은 모델로 가는 태그는 한 번만');
  assert.deepEqual(forced.skipped.filter((s) => s.entry_id === 'RL-df66b2b7fd9f'), [
    { entry_id: 'RL-df66b2b7fd9f', tag: '@neon', reason: 'provider-unavailable', provider: 'antigravity' },
    { entry_id: 'RL-df66b2b7fd9f', tag: '@nobody', reason: 'unknown-tag' },
  ]);
  assert.equal(forced.skipped.length, 6);

  // 본문에 태그를 쓴 줄 코멘트도 팬아웃 대기로 들어온다. 이메일 주소는 태그가 아니다
  ok(root, ['append', '--doc', doc, '--from-json', '-', '--now', '2026-12-03T06:00:00+09:00'], JSON.stringify({ source: 't3-inline', comments: [
    { target: { startLine: 13 }, text: '(@neon, @Opus) 둘 다 봐 주세요', reviewer: 'hyuck' },
    { target: { startLine: 14 }, text: 'someone@example.com 에게 물어보기 @someone', reviewer: 'hyuck' },
  ] }));
  const entries = H.parseDoc(read(doc)).entries.slice(-2);
  assert.deepEqual(entries.map((e) => e.status), ['fanout-pending', 'open']);
  const tagged = ok(root, ['fanout-plan', '--doc', doc]).launches.filter((l) => l.entry_id === entries[0].id);
  assert.deepEqual(tagged.map((l) => [l.tags[0], l.args.modelSelection.model]), [['@neon', 'gemini-4-neon'], ['@opus', 'claude-opus-5-5']]);
});

test('6. 팬아웃 결과는 apply-result 로 같은 Review Log 에 합류하고, 합류한 코멘트는 계획에서 빠진다', () => {
  const { root, doc } = sample();
  const before = read(doc);
  const [l] = ok(root, ['fanout-plan', '--doc', doc]).launches;
  const merged = ok(root, [...l.merge.slice(0, 9), '--reviewer', '@codex', '--thread', '[HOTL 리뷰](t3://thread/abc)', '--result-file', '-', '--now', '2026-12-03T02:00:00+09:00'], '제안: 두 길을 표로 바꾸고 각 길의 입력 예시를 한 줄씩 붙인다.\n근거: 지금 단락은 차이를 말하지 않는다.');
  assert.equal(merged.appended, true);
  const after = read(doc);
  assert.ok(after.startsWith(before.slice(0, sealAt(before))));
  const e = H.parseDoc(after).entries.at(-1);
  assert.deepEqual([e.decision, e.status, e.supersedes, e.reviewer, e.thread, e.source], ['fanout', 'fanout-merged', 'RL-4203d412c079', '@codex', '[HOTL 리뷰](t3://thread/abc)', 'in-doc']);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
  assert.deepEqual(ok(root, ['fanout-plan', '--doc', doc]).launches, []);
  // 사람이 최종 결정을 남긴다
  const done = ok(root, ['apply-result', '--doc', doc, '--comment-key', l.comment_key, '--decision', 'applied', '--result', '표로 바꿈', '--now', '2026-12-03T02:10:00+09:00']);
  assert.equal(done.supersedes, e.id);
  assert.equal(cli(root, ['verify', '--doc', doc]).status, 0);
});

// ---------- 스키마·훅 초안·SKILL.md ----------

test('스키마 파일이 값 목록의 단일 출처다: 스크립트의 필드 순서와 같고, 모르는 키워드는 조용히 넘기지 않는다', () => {
  const s = H.schema();
  assert.deepEqual(s.$defs.entry.required, H.FIELDS);
  assert.deepEqual(Object.keys(s.$defs.entry.properties), H.FIELDS);
  assert.deepEqual(s.$defs.entry.properties.decision.enum, Object.keys(H.STATE));
  assert.deepEqual(s.$defs.entry.properties.status.enum.toSorted(), Object.values(H.STATE).flat().toSorted());
  assert.deepEqual(H.validate({ a: 1 }, { type: 'object', additionalProperties: false, properties: {} }), ['$.a: 알 수 없는 항목입니다']);
  assert.throws(() => H.validate('x', { type: 'string', format: 'uri' }), /지원하지 않는 스키마 키워드 format/);
  assert.throws(() => H.validate('x', { oneOf: [] }), /지원하지 않는 스키마 키워드/);
  assert.throws(() => H.validate('x', { $ref: '#/$defs/nope' }), /\$ref/);
  for (const e of H.parseDoc(BUILT.doc).entries) assert.deepEqual(H.validate(e, { $ref: '#/$defs/entry' }), []);
  const bad = path.join(newRoot(), 'reviewers.json');
  fs.writeFileSync(bad, JSON.stringify({ version: 1, reviewers: { codex: { provider: 'codex' } } }));
  assert.throws(() => H.loadReviewers(bad), /model: 없습니다.*태그는 @/);
});

test('hook-check: 리뷰 문서가 없으면 조용히 통과, 올리지 않은 callout 이나 깨진 로그가 있으면 exit 2, 재진입이면 통과', () => {
  const empty = newRoot();
  const quiet = cli(empty, ['hook-check'], JSON.stringify({ cwd: empty }));
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', '']);
  const { root, doc } = sample();
  assert.equal(cli(empty, ['hook-check'], JSON.stringify({ cwd: root, hook_event_name: 'Stop' })).status, 0, 'stdin 의 cwd 를 쓴다');
  assert.equal(cli(root, ['hook-check'], '').status, 0, 'stdin 이 비면 현재 디렉터리');

  fs.writeFileSync(doc, read(doc).replace('### 남는 것\n', '> [!review]\n> 새 코멘트\n\n### 남는 것\n'));
  const r = cli(empty, ['hook-check'], JSON.stringify({ cwd: root }));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /\[callout-uncaptured\]/);
  assert.match(r.stderr, /ingest --doc <문서> --from-doc/);
  assert.equal(cli(empty, ['hook-check'], JSON.stringify({ cwd: root, stop_hook_active: true })).status, 0, '멈춤 훅이 자기 자신을 다시 부르는 고리를 만들지 않는다');
  assert.equal(cli(empty, ['hook-check', '--dir', path.dirname(doc)], 'JSON 아님').status, 2);
  ok(root, ['ingest', '--doc', doc, '--from-doc', '--now', '2026-12-03T07:00:00+09:00']);
  assert.equal(cli(empty, ['hook-check'], JSON.stringify({ cwd: root })).status, 0);
});

test('훅은 초안으로만 들어 있다: 프래그먼트는 hook-check 만 부르고, 스크립트는 홈 디렉터리나 설정 파일을 모른다', () => {
  for (const [file, event] of [['claude-settings.fragment.json', 'Stop'], ['codex-hooks.fragment.json', 'Stop']]) {
    const frag = JSON.parse(read(path.join(PACK, 'hooks', file)));
    const hooks = frag.hooks[event].flatMap((g) => g.hooks);
    assert.equal(hooks.length, 1, file);
    assert.equal(hooks[0].type, 'command');
    assert.match(hooks[0].command, /skills\/hotl-doc-review\/bin\/hotl-review\.mjs"? hook-check$/, file);
  }
  const src = read(CLI);
  assert.doesNotMatch(src, /homedir|\.claude|\.codex|\.gemini|\.agents|_vaults|settings\.json|hooks\.json/, '스크립트는 사용자 설정·vault 경로를 알지 못한다');
  assert.deepEqual(fs.readdirSync(path.join(PACK, 'hooks')).sort(), ['README.md', 'claude-settings.fragment.json', 'codex-hooks.fragment.json']);
  assert.match(read(path.join(PACK, 'hooks', 'README.md')), /설치하지 않습니다/);
  assert.match(read(path.join(PACK, 'hooks', 'README.md')), /Antigravity/);
});

test('SKILL.md 는 짧고(60줄 이하) 꼭 필요한 규칙과 명령 네 개를 담고 있다', () => {
  const skill = read(path.join(PACK, 'SKILL.md'));
  assert.match(skill, /^---\nname: hotl-doc-review\ndescription: .+\n---\n/);
  assert.ok(skill.split('\n').length <= 60, `SKILL.md ${skill.split('\n').length}줄`);
  for (const must of ['$hotl-doc-review', '3줄', 'init', 'append', 'ingest', 'verify', 'apply-result', 'fanout-plan', '소스 뷰', '손으로', '--base']) assert.ok(skill.includes(must), `SKILL.md 에 ${must}`);
  const help = cli(PACK, ['--help']);
  assert.equal(help.status, 0);
  for (const cmd of ['init', 'append', 'ingest', 'verify', 'apply-result', 'fanout-plan', 'hook-check']) assert.match(help.stdout, new RegExp(`^  ${cmd} `, 'm'));
});
