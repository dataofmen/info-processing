# hotl-doc-review

평가(리뷰)를 채팅이 아니라 문서 위에서 하기 위한 스킬 팩입니다. 에이전트가 따를 규칙은 [`SKILL.md`](SKILL.md)에 짧게 있고, 그 규칙을 **지키게 만드는 것**은 [`bin/hotl-review.mjs`](bin/hotl-review.mjs)입니다. 이 글은 스크립트가 무엇을 보장하고 무엇을 보장하지 못하는지를 적습니다.

- 외부 의존 없음(Node 22 이상). 네트워크를 쓰지 않고, 스레드를 열지 않고, 사용자 설정 파일을 읽거나 쓰지 않습니다.
- 이 디렉터리 밖의 어떤 코드도 이 팩을 부르지 않습니다. 저장소의 `npm test`·CI 에도 연결하지 않았습니다.

```bash
node skills/hotl-doc-review/tests/review-log.test.mjs    # 전체 테스트
node skills/hotl-doc-review/fixtures/build-sample.mjs --write   # 샘플 문서·실행 기록 다시 만들기
```

## 문서 형식

`init` 이 만드는 꼴입니다. 실제 예는 [`fixtures/docs/reviews/2026-12-03-sample-review.md`](fixtures/docs/reviews/2026-12-03-sample-review.md), 그 문서를 만든 명령과 출력은 [`fixtures/sample-session.txt`](fixtures/sample-session.txt)에 있습니다.

```markdown
---
hotl: 1
id: rv-20261203-<slug>
title: "<제목>"
created_at: 2026-12-03T00:40:00+09:00
status: draft
---

# <제목>

## Summary
## Body

## Review Log

<!-- hotl-review-log:start -->

### RL-df66b2b7fd9f

- **id:** RL-df66b2b7fd9f
- **at:** 2026-12-03 00:45 KST
- **source:** t3-inline
- **target:** L21-L22
- **quote:** 대상 원문 한 줄 (없으면 none)
- **comment:** 코멘트 원문
  (여러 줄이면 두 칸 들여 이어 씀)
- **decision:** noted
- **result:** pending
- **status:** open
- **reviewer:** hyuck
- **thread:** none
- **comment_key:** sha256:…
- **prev:** sha256:genesis
- **supersedes:** none
- **entry_hash:** sha256:…

<!-- hotl-review-log:seal count=1 head=sha256:… -->
<!-- hotl-review-log:end -->
```

| 필드 | 값 |
| --- | --- |
| `source` | `t3-inline` · `in-doc` · `chat` · `fanout` |
| `target` | `L<시작>-L<끝>` · `quote:<인용 해시 12자리>` · `#<callout id>` · `doc` |
| `decision` → `status` | `noted`→`open`, `applied`→`applied`, `deferred`→`deferred`, `rejected`→`rejected`, `fanout`→`fanout-pending`·`fanout-merged` |
| `result` | `open`·`fanout-pending` 이면 반드시 `pending`, 그 밖에는 반영 결과 |
| `comment_key` | `sha256(hotl_id \n source \n norm(target) \n norm(comment))`. `norm` = NFC, 개행 통일, 양끝 공백 제거, 소문자 |
| `id` | `RL-` + `comment_key` 앞 12자리 |
| `entry_hash` | `id`…`supersedes` 14개 필드를 순서대로 직렬화한 값의 sha256 |
| `prev` | 앞 엔트리의 `entry_hash`, 첫 엔트리는 `sha256:genesis` |

값 목록과 패턴은 [`schema/review-log.schema.json`](schema/review-log.schema.json) 한 곳에 있고 스크립트가 실행 때 읽습니다. 태그→모델 매핑은 [`reviewers.json`](reviewers.json)입니다(`provider` 는 T3 의 providerInstanceId).

명세에서 달라진 점 세 가지와 이유:

1. **seal 줄.** end 마커 바로 위에 엔트리 수와 마지막 해시를 적습니다. 해시 체인만으로는 마지막 엔트리를 통째로 지운 것을 알 수 없기 때문입니다. 빈 로그에도 있습니다.
2. **`supersedes` 는 항상 적습니다**(없으면 `none`). 후속 엔트리의 `comment_key` 는 처음 값에 "무엇을 잇고 어떤 상태로 바꿨는지"를 더해 계산합니다. 그래야 id 가 겹치지 않습니다.
3. **샘플 위치.** `verify` 가 경로 규칙을 강제하므로 샘플은 `fixtures/sample-review.md` 가 아니라 `fixtures/docs/reviews/2026-12-03-sample-review.md` 에 있습니다.

## 불변식과 그것을 증명하는 테스트

테스트 이름 앞의 번호는 [`tests/review-log.test.mjs`](tests/review-log.test.mjs)의 묶음입니다.

| 불변식 | 강제하는 곳 | 테스트 |
| --- | --- | --- |
| 경로: `docs/reviews/YYYY-MM-DD-<slug>.md` 또는 `Reviews/…`, 날짜는 KST, 이름·`id`·`created_at` 일치 | `init`, `verify`(`path`, `frontmatter`) | 1, 3 경로 규칙 |
| `## Review Log` 가 마지막 H2 이고 그 뒤에 아무것도 없음 | `verify`(`not-last-h2`, `trailing-content`, `marker`) | 3 |
| 로그 구간은 정해진 꼴과 바이트 단위로 같음 | `verify`(`format`) | 3 전수 |
| append 는 seal 앞의 기존 글자를 그대로 둠 | `append`·`ingest`·`apply-result` | 2, 5, 6 |
| 어느 줄을 지우든·끼워넣든, 어느 글자를 바꾸든·지우든 실패 | `verify` | 3 전수(변형 1만 건 이상) |
| 엔트리 삭제·순서 바꿈·복제 실패 | `chain-broken`, `seal-mismatch`, `duplicate-id` | 3 |
| 같은 코멘트는 한 번만(멱등), 파일 해시 불변 | `comment_key` | 4 |
| 로그 순서 = 시간 순서, 시각은 KST | `time-order`, `timestamp` | 3 |
| 결과는 기존 줄을 고치지 않고 후속 엔트리로, 갈래 없이, 코멘트 원문은 그대로 | `apply-result`, `verify`(`supersedes`, `state`) | 5, 3 위조 |
| 문서 안 `[!review]` 는 전부 로그에 올라가 있음. 읽히지 않는 꼴(들여쓰기·목록 안·`>` 없이 이어 쓴 줄)은 실패 | `callout-uncaptured`, `callout-stale`, `callout-invalid` | 2, 3, 점검 2 |
| 캡처된 callout 의 머리줄(태그·인용)은 로그와 같아야 함 | `callout-edited` | 점검 4 |
| 로그에 들어가는 값은 렌더된 화면에서 로그를 가리지 못함(`<!--` 금지), 디스크에 쓴 바이트가 곧 해시한 글자 | 쓰기 명령, `verify`(`format`) | 점검 1, 7·8 |
| 어떤 입력에도 훅 점검은 0(통과) 아니면 2(차단) | `hook-check` | 점검 3 |
| 팬아웃은 계획만 내고 실행 수단이 없음 | `fanout-plan`(읽기 전용) | 6 |
| 깨진 문서에는 쓰지 않음, 쓰기 전 결과를 다시 검증 | `appendTo` | 4 |

## verify 가 혼자서는 잡지 못하는 것

비밀 키가 없으므로, 해시를 계산할 줄 아는 쪽이 로그를 **처음부터 다시 쓰면** 문서만 봐서는 알 수 없습니다.

- 마지막 엔트리들을 지우고 seal 까지 고친 경우
- 코멘트를 고치고 뒤따르는 해시를 전부 다시 계산한 경우
- 문서를 지우거나, 이름·`id` 를 바꿔 새 문서처럼 만든 경우
- frontmatter 의 `created_at` 시각처럼 로그 밖에 있는 값을 고친 경우(날짜는 파일 이름과 대조하지만 시·분은 아님)

이것들은 커밋된 이력과 비교해야 잡힙니다(각각 테스트됨).

```bash
hotl-review verify --dir docs/reviews --base origin/main   # CI·프리커밋용
```

`--base` 는 그 커밋에 있던 엔트리가 지금 로그의 앞부분에 글자 그대로 있는지, `id`·`created_at` 이 그대로인지, 그때 있던 문서가 지금도 있는지를 봅니다. 경로는 대소문자를 무시하고 찾습니다. 한 번도 커밋되지 않은 문서는 비교할 기준이 없어 보호받지 못합니다. `docs/reviews` 자체를 심볼릭 링크로 바꾼 경우는 다루지 않습니다.

그 밖에 범위 밖인 것:

- **본문.** 본문은 고치라고 있는 것이라 해시로 묶지 않습니다. `applied` 라고 적었는데 실제로 고쳤는지는 스크립트가 알 수 없습니다.
- **캡처된 callout 을 본문에서 지우는 것.** 로그에는 남아 있으므로 막지 않습니다.
- **코드 블록 안의 callout 예시.** 코드 울타리 판별이 렌더러와 어긋나면 눈에 보이는 코멘트가 조용히 빠질 수 있어서, `> [!review]` 는 코드 블록 안이어도 코멘트로 읽습니다. 글 속에서 형식을 말할 때는 `` `> [!review]` `` 처럼 백틱으로 감쌉니다.
- **`reviewers.json` 과 로그의 관계.** 태그가 붙었는데 `open` 인 코멘트, 태그 없이 `fanout-pending` 인 코멘트는 막지 않습니다. 매핑 파일이 바뀌면 옛 문서가 실패하게 되기 때문입니다.
- **미래 시각.** `--now` 로 뒤쪽 시각을 줄 수는 있습니다(앞쪽은 `time-order` 가 막습니다).
- **동시 쓰기.** 읽은 뒤 파일이 바뀌었으면 쓰지 않지만(`conflict`), 잠금은 없습니다.
- **T3 줄 코멘트 자체.** 화면에 달린 코멘트를 스크립트가 읽을 수는 없습니다. 에이전트가 받은 것을 JSON 으로 넘겨야 로그에 남습니다.
- **`reviewers.json` 의 `options`.** T3 가 알려 주는 옵션 꼴(`[{id, value}]`)에 맞췄지만, 실제 `t3_thread_launch` 로 보내 보지는 않았습니다.

## 독립 점검

구현과 따로 띄운 에이전트가 임시 폴더에서 검증기를 속이는 방법을 찾았고, 재현된 것은 모두 막은 뒤 테스트(`점검 1`~`점검 9`)로 고정했습니다: 짝 없는 서러게이트로 로그가 깨지던 것, 목록·HTML 주석·`[!review|…]` 꼴 callout 이 조용히 빠지던 것, `toString` 같은 값으로 검증기와 훅 점검이 죽던 것, 캡처 뒤 머리줄만 바꾼 callout, 앞부분이 같은 긴 인용이 한 건으로 합쳐지던 것, 표시처럼 생긴 코멘트 줄이 지워지던 것, 거꾸로 된 줄 범위·대소문자만 바꾼 `pending`·지나치게 큰 줄 번호, `.MD`·같은 이름의 폴더·폴더 이름 대소문자로 `--base` 를 피하던 것.

막지 않기로 한 것은 위 "잡지 못하는 것"에 적었습니다. 그 점검은 도중에 실행 환경이 끊겨 일부 항목을 돌리지 못했고, 돌리지 못한 항목은 여기서 직접 재현해 확인했습니다(심볼릭 링크 항목만 미확인).

## 명령

```
init          --title <제목> --slug <slug> [--dir <루트> | --vault <vault 루트>] [--now <RFC3339>]
append        --doc <문서> --from-json <파일|-> [--now]
ingest        --doc <문서> [--from-json <파일|-> | --from-doc] [--now]
verify        --doc <문서> | --dir <디렉터리> [--base <git ref>]
apply-result  --doc <문서> --comment-key <sha256:…|RL-…> --decision <…> (--result <글> | --result-file <파일|->) [--status] [--reviewer] [--thread] [--now]
fanout-plan   --doc <문서> [--fanout @태그,…] [--available provider,…]
hook-check    [--dir <디렉터리>] [--base <git ref>]
```

exit 0 성공(이미 있는 코멘트는 `"appended": false`), 1 검증 실패, 2 사용법·입력 오류. `hook-check` 만 실패 시 2 입니다([`hooks/README.md`](hooks/README.md)).
