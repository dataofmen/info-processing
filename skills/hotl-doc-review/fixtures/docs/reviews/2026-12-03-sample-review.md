---
hotl: 1
id: rv-20261203-sample-review
title: "HOTL 문서 리뷰 샘플"
created_at: 2026-12-03T00:40:00+09:00
status: draft
---

# HOTL 문서 리뷰 샘플

## Summary

- 리뷰 코멘트는 채팅이 아니라 이 문서의 `## Review Log` 에 쌓인다.
- 로그는 스크립트만 쓰고, 엔트리마다 앞 엔트리의 해시를 품는다.
- 손으로 고치면 `verify` 가 실패한다.

## Body

### 왜 문서 위에서 리뷰하는가

긴 산출물을 채팅에 붙이면 어느 문장에 대한 의견인지 흐려진다.
문서에는 줄 번호가 있어서 의견이 대상에 붙는다.

### 코멘트가 들어오는 두 길

1. T3 Code 파일 소스 뷰에서 줄을 골라 코멘트를 단다.
2. 문서 안에 `> [!review]` callout 을 쓴다.

두 길 모두 같은 로그 형식으로 모인다.

> [!review] #C-1 @codex L24-L29
> rewrite this paragraph to be more specific
> status: captured RL-4203d412c079

### 남는 것

코멘트의 원문, 대상, 결정, 결과가 한 항목으로 남는다.

## Review Log

<!-- hotl-review-log:start -->

### RL-df66b2b7fd9f

- **id:** RL-df66b2b7fd9f
- **at:** 2026-12-03 00:45 KST
- **source:** t3-inline
- **target:** L21-L22
- **quote:** 긴 산출물을 채팅에 붙이면 어느 문장에 대한 의견인지 흐려진다.
- **comment:** 이 단락을 더 구체적으로
- **decision:** noted
- **result:** pending
- **status:** open
- **reviewer:** hyuck
- **thread:** none
- **comment_key:** sha256:df66b2b7fd9f778e8c530de21aeda8aeedf623208ca46aa2339b81a91e982080
- **prev:** sha256:genesis
- **supersedes:** none
- **entry_hash:** sha256:b08e4d592afba286aff8fd0c08f5e146e8d68044d1c65c4c3ef826e5b0058a69

### RL-a6c3c124ccb6

- **id:** RL-a6c3c124ccb6
- **at:** 2026-12-03 00:45 KST
- **source:** t3-inline
- **target:** L36-L36
- **quote:** 코멘트의 원문, 대상, 결정, 결과가 한 항목으로 남는다.
- **comment:** 누가 언제 결정했는지도 남는다고 적어 주세요.

  예: reviewer, at
- **decision:** noted
- **result:** pending
- **status:** open
- **reviewer:** hyuck
- **thread:** none
- **comment_key:** sha256:a6c3c124ccb6e6da5ba3132d404792cd503f201311cbf5991c924c9055f1c042
- **prev:** sha256:b08e4d592afba286aff8fd0c08f5e146e8d68044d1c65c4c3ef826e5b0058a69
- **supersedes:** none
- **entry_hash:** sha256:23ced9c57868d6e875c1865b0a295dcf3f4666db246117b43c92563019857b4d

### RL-4203d412c079

- **id:** RL-4203d412c079
- **at:** 2026-12-03 00:50 KST
- **source:** in-doc
- **target:** L24-L29
- **quote:** none
- **comment:** rewrite this paragraph to be more specific
- **decision:** fanout
- **result:** pending
- **status:** fanout-pending
- **reviewer:** @codex
- **thread:** none
- **comment_key:** sha256:4203d412c07966ec5073eaf0b54cfec373911d9e3818292c648e83c565ca5f92
- **prev:** sha256:23ced9c57868d6e875c1865b0a295dcf3f4666db246117b43c92563019857b4d
- **supersedes:** none
- **entry_hash:** sha256:6b377295df7bc3ed115c12edc9c13e1012d251819ddb550c2b413d26b57426a5

<!-- hotl-review-log:seal count=3 head=sha256:6b377295df7bc3ed115c12edc9c13e1012d251819ddb550c2b413d26b57426a5 -->
<!-- hotl-review-log:end -->
