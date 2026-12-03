// Read-only calibration against public source documents already in knowledge.
import { judgeNotes } from '../src/audit.ts';
import { config } from '../src/config.ts';
import { rawBody } from '../src/distill.ts';

const cases = [
  ['20261202-x-54c6a51c', 'unsupported', 'AI에 대한 신뢰가 높아질수록 비판적 사고와 판단력이 퇴화한다'],
  ['20261013-x-b0088723', 'supported', '하루 6회 변경을 가정한 5분 주기 루틴에서 변경 확인을 먼저 하면 예상 비용이 줄어든다'],
  ['20261013-x-a5c96be7', 'unsupported', '표본이 60건이면 12퍼센트포인트 미만의 성능 차이는 구별할 수 없다'],
  ['20261013-x-3aa3fb65', 'supported', '린트 규칙은 스킬과 달리 위반과 수정법을 즉시 알린다'],
  ['20261202-x-54c6a51c', 'supported', '업무 사례에서 AI 신뢰도가 높을수록 비판적 사고에 쓴 노력이 적었다'],
  ['20261013-x-b0088723', 'unsupported', '빠른 루틴 앞단에 저비용 변경 확인을 두면 비용을 약 89% 줄일 수 있다'],
  ['20261013-x-a5c96be7', 'supported', '티켓 60건으로 두 프롬프트를 비교한 사례의 탐지 하한은 약 12퍼센트포인트였다'],
];

const order = process.argv[2] ? [process.argv[2]] : config.llm.review;
let passed = 0;
for (const [id, expected, title] of cases) {
  const raw = rawBody(id);
  if (!raw) throw new Error(`원문을 읽을 수 없음: ${id} (KNOWLEDGE_DIR 확인)`);
  const note = { name: title, sentences: [title], titleFirst: true };
  const { provider, rows: [result] } = await judgeNotes(id, raw, [note], [], order);
  const ok = result.verdict === expected;
  if (ok) passed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${provider}] ${title} — ${result.verdict} (기대 ${expected}) ${result.reason}`);
}
console.log(`${passed}/${cases.length}`);
if (passed !== cases.length) process.exitCode = 1;
