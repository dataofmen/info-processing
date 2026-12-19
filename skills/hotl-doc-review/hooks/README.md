# 훅 초안 (설치하지 않습니다)

이 디렉터리의 JSON 은 **초안**입니다. 스킬 팩은 어떤 훅도 설치하지 않습니다. `~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.gemini/**` 를 쓰는 코드는 팩 안에 없습니다(테스트가 확인). 쓰려면 사람이 직접 자기 설정에 합쳐 넣습니다.

## 하는 일

턴이 끝날 때(`Stop`) `hotl-review hook-check` 를 한 번 실행합니다.

- 훅 입력 JSON 의 `cwd`(없으면 현재 디렉터리) 아래에 `docs/reviews/` 가 없으면 아무 말 없이 exit 0.
- 있으면 그 안의 모든 `.md` 를 `verify` 합니다. 통과하면 exit 0.
- 아직 Review Log 에 올라가지 않은 `> [!review]` callout(`callout-uncaptured`)이나 깨진 로그가 있으면 **exit 2** 와 함께 stderr 로 무엇을 실행해야 하는지 알립니다(`ingest --from-doc` → `verify`).
- 입력의 `stop_hook_active` 가 참이면 바로 exit 0. 훅이 자기 자신을 다시 부르는 고리를 막습니다.
- `ingest` 를 대신 실행하지는 않습니다. 훅이 문서를 고치면 사용자가 보지 않은 변경이 생기기 때문에, 알리기만 합니다.
- `hook-check --base origin/main` 처럼 쓰면 커밋된 이력과도 비교합니다.

T3 파일 소스 뷰의 줄 코멘트는 훅 입력으로 오지 않으므로 훅이 알아챌 수 없습니다. 그쪽은 `SKILL.md` 의 규칙(받은 코멘트를 그대로 `append`)으로만 다룹니다.

## 검증된 것과 아닌 것

- 검증됨(테스트): `hook-check` 의 동작 — 문서 없음 0, 정상 0, 미캡처 callout 2, 재진입 0.
- **검증 안 됨**: 실제 Claude Code·Codex 훅 실행기 안에서의 동작. 설치하지 않았기 때문에 돌려 보지 않았습니다. 아래 형식은 쓰기 전에 설치된 버전의 문서와 맞는지 확인하세요.

## 넣는 방법 (원할 때 직접)

**Claude Code** — `claude-settings.fragment.json` 의 `hooks.Stop` 항목을 프로젝트 `.claude/settings.json` 또는 `~/.claude/settings.json` 의 `hooks.Stop` 배열에 합칩니다. `$CLAUDE_PROJECT_DIR` 는 훅 실행 때 Claude Code 가 주는 프로젝트 루트이고, 스킬 팩이 그 저장소의 `skills/hotl-doc-review/` 에 있다고 가정합니다. exit 2 는 멈춤을 막고 stderr 를 모델에게 돌려줍니다. `Stop` 대신 `UserPromptSubmit` 에 넣으면 막지 않고 다음 프롬프트 때 알리는 용도가 됩니다(그 경우 exit 2 는 프롬프트를 막으므로 권하지 않습니다).

**Codex** — `codex-hooks.fragment.json` 의 항목을 `~/.codex/hooks.json` 에 합치고, 경로 자리표시자를 실제 절대 경로로 바꿉니다. Codex 훅은 버전에 따라 기능 플래그가 필요할 수 있습니다.

**Antigravity** — 초안을 두지 않았습니다. T3 Code 는 Antigravity 를 자체 `GEMINI_HOME` 으로 띄우기 때문에 사용자 `hooks.json` 이 기본으로는 읽히지 않을 수 있습니다(T3 Code Discussion #30405). 훅 없이 `SKILL.md` 의 "끝내기 전에 `verify`" 규칙으로만 다룹니다.

훅이 없어도 불변식은 유지됩니다. 훅은 `verify` 를 잊지 않게 해 줄 뿐이고, 깨진 로그를 잡는 것은 언제나 `verify`(와 CI 의 `verify --dir … --base …`)입니다.
