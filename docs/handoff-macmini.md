# 인수인계: 맥미니 상시 운영 설정 (2026-11-28)

개발용 노트북에서 2026-11-27~28에 한 작업과, 맥미니에서 이어서 할 일을 정리한다.
맥미니에서 이 저장소를 여는 에이전트는 `CLAUDE.md` → `AGENTS.md` → 이 문서 순서로 읽는다.

> 이 저장소는 공개 저장소다. 이 문서와 커밋에 기기 주소(tailnet 이름), 토큰, 개인 정보를 적지 않는다.

## 1. 운영 원칙 (결정됨)

| | 맥미니 | 개발용 노트북 |
|---|---|---|
| 역할 | **운영, 24시간**. 수집·증류·reflect, 웹 UI·MCP 제공(MCP는 Funnel로 Grok에 공개) | 개발. 코드 수정·테스트·푸시, MCP로 지식 검색 |
| launchd 서비스 | `./scripts/setup.sh`로 등록 | **등록하지 않는다** (`setup.sh`를 실행하지 않는다) |
| knowledge 저장소 쓰기 | 유일한 쓰기 주체 (PLAN D3) | 쓰지 않는다 |
| 알림·공개 MCP | `NTFY_TOPIC`·`NTFY_TOKEN`, Tailscale Funnel(:8443), Grok 커넥터 | ntfy 비움(로그로만), Funnel 켜지 않음 |
| 데이터 | 기본 `data/` | 시험용 경로(`STATE_DIR`, `KNOWLEDGE_DIR` 등) |

코드 흐름: 노트북에서 수정 → `npm test` → `main` 푸시 → GitHub Actions 통과 → 맥미니에서 반영(아래 3절).

## 2. 이번에 바뀐 것 (`main`, 모두 CI 통과)

| 커밋 | 내용 | 맥미니에 미치는 영향 |
|---|---|---|
| `e209111` | `CLAUDE.md` 추가 | 없음 |
| `b73b83d` | `npm audit fix` (hono node-server, MCP SDK, body-parser, fast-uri) | `npm ci` 필요. 웹 UI·MCP 동작은 노트북에서만 확인 |
| `670a9af` | Defuddle 0.19.4→0.19.13: 위키백과 이미지가 설명 페이지(`/wiki/File:`)로 저장되던 문제. 이미지 주소 정규식이 괄호에서 잘리던 문제 | 새로 수집하는 글부터 적용. 기존 글의 깨진 이미지는 재수집해야 고쳐짐 |
| `b7e3b80` | 재시작 안정성: 끊긴 단계의 미커밋 파일을 다음 단계가 되돌림(`recoverInterrupted`), 재부팅 뒤 PID 재사용 잠금 정리, 시작 시 밀린 증류 처리. **기존 버그 2개**: `initKnowledge`가 `git add -A`로 끊긴 작업까지 커밋, `gitRevert`가 승인된 대화 노트를 지움 | 재시작 후 첫 단계에서 끊긴 파일이 있으면 정리하고 ♻️ 알림 |
| `7f93019` | `doctor` / `backup` / `restore`, `STATE_DIR`, `scripts/setup.sh [백업]` (`setup-macmini.sh`는 호환용) | `STATE_DIR` 기본값이 기존과 같은 `data/`라 옮길 것 없음 |
| `5b2ae1f` | Ollama 모델이 없을 때(404) 재시도 없이 다음 프로바이더로, `ollama pull` 안내 | 없음(모델이 있으면 동작 동일) |

자세한 설계는 `CLAUDE.md`(Architecture·Portability), README(다시 시작·옮기기), PLAN D18.

## 3. 맥미니에서 할 일 (순서대로)

### 3-1. 코드 반영
```bash
cd <저장소>
git pull --ff-only && npm ci
launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline
npm run cli -- doctor     # ❌·⚠️ 항목을 아래에서 처리
npm run cli -- verify     # 아래 3-2 참고
```
아직 launchd에 등록되지 않았다면 `./scripts/setup.sh`(의존성·Ollama 모델·초기화·launchd·doctor까지 한 번에).

### 3-2. 기존 데이터 점검
`b7e3b80` 이전의 `initKnowledge` 버그 때문에, 중간에 끊긴 증류가 남긴 **반쯤 쓴 노트가 이미 커밋돼 있을 수 있다**(노트북 시험 데이터에서 실제로 재현됨). `verify`에 `type 누락`·`title 누락`이 나오면 해당 커밋과 파일을 확인하고 사람이 판단해 정리한다. 자동으로 지우지 않는다.

### 3-3. 24시간 운영 설정
- [ ] 절전 끄기·정전 후 자동 켜짐: `sudo pmset -a sleep 0 disksleep 0 && sudo pmset -a autorestart 1`
- [ ] **자동 로그인**: 서비스는 사용자 세션의 LaunchAgent라 재부팅 후 로그인 화면에 멈추면 시작되지 않는다. 시스템 설정 → 사용자 및 그룹 → 자동 로그인.
  - FileVault가 켜져 있으면 자동 로그인이 안 된다. 끌지 말지는 **사용자 결정 대기**. 계획된 재시작은 `sudo fdesetup authrestart`.
- [ ] GitHub 백업: `./scripts/connect-github.sh`, `.env`의 `GIT_PUSH=1`. git 밖 상태는 가끔 `npm run cli -- backup`.
- [ ] 원격 접근: 웹 UI는 `tailscale serve --bg 4321`(tailnet 전용).
- [ ] **Grok 진입점(D19·D14b)**: 텔레그램 봇은 없어졌다. 반영 후 순서대로.
  1. `npm ci`(grammy 제거) → 서비스 재시작.
  2. `.env`에서 `TELEGRAM_*` 줄 삭제, `NTFY_TOPIC`·`NTFY_TOKEN` 추가(README "알림").
  3. `/ops`에서 MCP 토큰 생성(**토큰이 없으면 MCP HTTP는 전부 거부**).
  4. `tailscale funnel --bg --https=8443 4322`, 예전 `tailscale serve --https=9446` 정리, `.env`의 `MCP_PUBLIC_URL`을 8443 주소로.
  5. grok.com/connectors에 등록(README "Grok 연결"). 헤더를 못 넣으면 주소 끝에 토큰.
  6. 노트북 Claude Code의 MCP 등록 주소도 8443으로 바꾼다.
  7. `npm run cli -- doctor`.
- [ ] 로그인: `npm run login`(X·LinkedIn), agy·codex·claude 각각 한 번 실행.
- [ ] 마지막에 `npm run cli -- doctor`가 ❌ 0건인지 확인.

### 3-4. 노트북 쪽 (맥미니 설정 후)
- [ ] 노트북 Claude Code에 맥미니 MCP 등록(README "MCP 연결"). knowledge-first 정책 검색이 이 경로로 동작한다.
- [ ] 노트북 `.env`는 시험용 경로, ntfy 비움, `GIT_PUSH=0`.

## 4. 결정 대기 (제안만 됨, 구현 안 함)
1. **`scripts/deploy.sh`**: 맥미니에서 pull → CI 통과 확인 → `npm ci` → 재시작 → `doctor`를 한 번에.
2. **운영 기기 표시**: `.env`에 `PIPELINE_ROLE=production`이 없으면 `serve`·`setup.sh`가 거부. 노트북에서 실수로 운영 서비스를 띄우는 것을 막는다.
3. **`.env.development.example`**: 노트북용 개발 설정 예시. `.env*` 파일이라 만들기 전에 사람에게 묻는다(상위 폴더 `TEAM.md` 규칙).
4. FileVault와 자동 로그인 중 무엇을 택할지(3-3).

## 5. 확인 못 한 것
- 맥미니 실제 운영 상태: 노트북에서 맥미니에 접근할 경로가 없었다. 위 3절로 확인한다.
- 의존성 업데이트 후 웹 UI·MCP는 노트북의 임시 데이터로만 확인했다(정상).
- `setup.sh` 자체는 노트북에서 실행하지 않았다(모델 다운로드·launchd 등록 때문). 문법 검사와 단계별 명령만 확인.
- Grok 커넥터 실제 등록(Funnel 8443 포트, 주소 끝 토큰 방식은 xAI 문서에 없음), ntfy 실제 수신, Imgur 업로드, PDF(`pdftotext`), X·LinkedIn 로그인 수집은 이번에 시험하지 않았다.
- 노트북에서는 Ollama `qwen3:14b`(분류)·`bge-m3`(임베딩)으로 로컬 분류와 의미 검색이 동작함을 확인했다.

## 6. 참고: T3 Code로 여러 기기를 다룰 때 (2026-11-28 조사)
- 스레드는 시작한 기기에 묶인다. 한 스레드가 여러 기기에서 명령을 실행하지 않는다. 그 기기가 켜져 있어야 한다.
- 다른 기기의 스레드를 만들거나 메시지를 보내는 기능은 공개 토론 기준(2026-10 말) 진행 중인 PR·제안 단계였다. 사용자들은 `ssh <다른 기기> 't3 thread send <id> -'` 같은 방식으로 우회했다.
- 따라서 맥미니 작업은 **맥미니에서 시작한 스레드**에서 하고, 노트북 스레드에서는 이 문서와 git으로 주고받는다.
- 출처: [Implicator, 2026-11-20](https://www.implicator.ai/t3-code-every-computer-same-threads/), [pingdotgg/t3code 토론 #24793](https://github.com/pingdotgg/t3code/discussions/24793). 공식 문서로 최신 동작을 다시 확인할 것.
