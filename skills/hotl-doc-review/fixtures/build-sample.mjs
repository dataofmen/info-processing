#!/usr/bin/env node
// 샘플 리뷰 문서와 그 실행 기록을 실제 CLI 로 만든다: 생성 → 코멘트 3건(t3-inline 2 + callout 1) → verify → 같은 입력 재실행.
// 시각을 --now 로 고정하므로 결과가 항상 같다. 테스트는 임시 디렉터리에 다시 만들어 커밋된 파일과 바이트 단위로 비교한다.
//   node fixtures/build-sample.mjs --write   # fixtures/ 의 샘플과 기록을 다시 만든다
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'bin', 'hotl-review.mjs');
export const SAMPLE_DOC = 'docs/reviews/2026-12-03-sample-review.md';
export const SAMPLE_LOG = 'sample-session.txt'; // 저장소 .gitignore 가 *.log 를 무시하므로 .txt

/** root 아래에 샘플을 만들고 { doc, log } 글자를 돌려준다. 경로는 모두 root 기준 상대 경로라 기록에 절대 경로가 남지 않는다. */
export function buildSample(root) {
  const log = [];
  const sha = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, SAMPLE_DOC))).digest('hex');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC' } });
    log.push(`$ hotl-review ${args.map((a) => (/^[\w@:./=+-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}`, (r.stdout + r.stderr).trimEnd(), `exit=${r.status}`, `sha256(doc)=${sha()}`, '');
    if (r.status !== 0) throw new Error(`샘플 생성 실패: hotl-review ${args.join(' ')}\n${r.stdout}${r.stderr}`);
  };
  if (path.resolve(root) !== HERE) fs.copyFileSync(path.join(HERE, 'inline-comments.json'), path.join(root, 'inline-comments.json'));

  run('init', '--title', 'HOTL 문서 리뷰 샘플', '--slug', 'sample-review', '--dir', '.', '--now', '2026-12-03T00:40:00+09:00');
  // 에이전트가 본문을 쓰는 단계: Summary/Body 자리표시자를 본문으로 바꾼다. Review Log 는 건드리지 않는다.
  const file = path.join(root, SAMPLE_DOC);
  const text = fs.readFileSync(file, 'utf8');
  const from = text.indexOf('## Summary\n');
  const to = text.indexOf('## Review Log\n');
  fs.writeFileSync(file, text.slice(0, from) + fs.readFileSync(path.join(HERE, 'sample-body.md'), 'utf8') + text.slice(to));
  log.push('# (본문 작성: Summary/Body 를 sample-body.md 내용으로 채움)', `sha256(doc)=${sha()}`, '');

  run('ingest', '--doc', SAMPLE_DOC, '--from-json', 'inline-comments.json', '--now', '2026-12-03T00:45:00+09:00');
  run('ingest', '--doc', SAMPLE_DOC, '--from-doc', '--now', '2026-12-03T00:50:00+09:00');
  run('verify', '--doc', SAMPLE_DOC);
  log.push('# (같은 입력을 나중 시각에 다시 실행: 엔트리도 파일 해시도 그대로여야 한다)', '');
  run('ingest', '--doc', SAMPLE_DOC, '--from-json', 'inline-comments.json', '--now', '2026-12-03T09:00:00+09:00');
  run('ingest', '--doc', SAMPLE_DOC, '--from-doc', '--now', '2026-12-03T09:00:00+09:00');
  run('verify', '--doc', SAMPLE_DOC);
  return { doc: fs.readFileSync(file, 'utf8'), log: log.join('\n') };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] !== '--write') { console.error('사용법: node fixtures/build-sample.mjs --write'); process.exit(2); }
  fs.rmSync(path.join(HERE, SAMPLE_DOC), { force: true });
  const { log } = buildSample(HERE);
  fs.writeFileSync(path.join(HERE, SAMPLE_LOG), log);
  console.log(`다시 만들었습니다: fixtures/${SAMPLE_DOC}, fixtures/${SAMPLE_LOG}`);
}
