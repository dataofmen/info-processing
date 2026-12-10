---
name: hotl-doc-review
description: 긴 분석·설계·중간 산출물을 채팅 대신 리뷰 문서(.md)에 쓰고, 줄 코멘트와 그 결정을 문서의 append-only Review Log 에 남긴다. 긴 산출물을 낼 때, 문서 리뷰를 요청받았을 때, 사용자가 리뷰 문서에 코멘트를 달았을 때, `$hotl-doc-review` 로 불렸을 때 쓴다.
---

# HOTL 문서 리뷰

평가는 채팅이 아니라 문서 위에서 한다. 규칙은 이 글이 아니라 스크립트가 지킨다: `HR="node <이 스킬 디렉터리>/bin/hotl-review.mjs"`.

## 1. 문서를 만든다

- 긴 산출물은 채팅에 붙이지 않는다. `$HR init --title "<제목>" --slug <slug>` 로 문서를 만들고 `## Summary`, `## Body` 를 채운다.
- 경로는 스크립트가 정한다: 레포는 `docs/reviews/YYYY-MM-DD-<slug>.md`(KST). vault 작업일 때만 `--vault <vault 루트>` → `Reviews/…`(vault 경로는 스킬에 적혀 있지 않다. 사용자에게 받은 경로를 넘긴다).
- 채팅에는 **3줄 요약 + 파일 경로 + 다음 동작**만 쓴다. 다음 동작: "T3 에서 이 파일을 **소스 뷰**로 열고 줄을 골라 코멘트를 달아 주세요"(렌더된 화면에서는 드래그 인용이 안 된다).

## 2. 코멘트를 로그에 올린다

`## Review Log` 를 **손으로 고치지 않는다.** 받은 코멘트를 고쳐 쓰지 말고 그대로 넘긴다.

- T3 줄 코멘트·채팅 의견 → JSON 으로 `$HR append --doc <문서> --from-json -`
  `{"source":"t3-inline","comments":[{"target":{"startLine":12,"endLine":18,"quote":"…"},"text":"…","reviewer":"…"}]}` (`source`: `t3-inline` | `chat` | `fanout`)
- 문서 안 callout → `$HR ingest --doc <문서> --from-doc`
  `> [!review] #C-1 @codex L40-L52` 다음 줄부터 `> 코멘트`. 줄 맨 앞에서 시작하고 뒤에 빈 줄을 둔다. 캡처되면 callout 끝에 `> status: captured RL-…` 가 붙는다. callout 은 지우지 않고, 캡처 뒤에는 머리줄을 바꾸지 않는다.
- 같은 코멘트를 다시 넣어도 안전하다(`"appended": false`). T3 줄 코멘트는 스레드를 옮기면 사라질 수 있으니, 받은 즉시 올린다. Review Log 가 원본이다.

## 3. 반영하고 결과를 남긴다

- 본문을 고친 뒤 `$HR apply-result --doc <문서> --comment-key <RL-id> --decision applied|deferred|rejected --result "<무엇을 했는지>"`.
- 기존 항목은 바뀌지 않고 `supersedes` 로 이어진 새 항목이 붙는다. 결정을 바꿀 때도 같은 명령을 다시 쓴다.

## 4. 끝내기 전에 검증한다

- `$HR verify --doc <문서>` (또는 `--dir docs/reviews`). **실패하면 답을 보내지 말고** 메시지대로 고친다. 로그를 손으로 맞추지 않는다.
- 커밋된 문서는 `--base <git ref>`(예: `origin/main`)를 붙인다. 이미 커밋된 이력이 지워지거나 다시 쓰인 것은 이것만 잡는다.

## 5. 팬아웃 (태그가 있을 때만)

- 코멘트에 `@codex` `@astra` `@neon` `@opus` `@reviewer` 가 있거나 사용자가 팬아웃을 요청했을 때만 `$HR fanout-plan --doc <절대 경로> --available <쓸 수 있는 provider,…>`.
- 출력은 실행되지 않는 계획이다. 각 `launches[].args` 를 `t3_thread_launch` 에 넘기고, 돌아온 답을 `launches[].merge` 의 `apply-result … --decision fanout --status fanout-merged` 로 같은 로그에 합친다.

## 명령 네 개

```bash
$HR init --title "<제목>" --slug <slug>            # 문서 생성
$HR append --doc <문서> --from-json -              # 코멘트 → 로그 (callout 은 ingest --from-doc)
$HR apply-result --doc <문서> --comment-key <RL-id> --decision applied --result "<결과>"
$HR verify --doc <문서> [--base <git ref>]         # 0 통과 · 1 실패 · 2 사용법 오류
```

형식·불변식·한계는 `README.md`, 훅 초안(설치되지 않음)은 `hooks/README.md`, 예시는 `fixtures/`.
