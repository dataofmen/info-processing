# 인수인계: 맥미니 상시 운영 설정 (2026-11-28)

개발용 노트북에서 2026-11-27~28에 한 작업과, 맥미니에서 이어서 할 일을 정리한다.
맥미니에서 이 저장소를 여는 에이전트는 `CLAUDE.md` → `AGENTS.md` → 이 문서 순서로 읽는다.

> 이 저장소는 공개 저장소다. 이 문서와 커밋에 기기 주소(tailnet 이름), 토큰, 개인 정보를 적지 않는다.

## 1. 운영 원칙 (결정됨)

| | 맥미니 | 개발용 노트북 |
|---|---|---|
| 역할 | **운영, 24시간**. 수집·증류·reflect, 웹 UI·MCP 제공(모두 tailnet 전용, Funnel 끔) | 개발. 코드 수정·테스트·푸시, MCP로 지식 검색 |
| launchd 서비스 | `./scripts/setup.sh`로 등록 | **등록하지 않는다** (`setup.sh`를 실행하지 않는다) |
| `.env`의 `PIPELINE_ROLE` | `production` | 비움 (`serve`·`setup.sh`·`deploy.sh`가 거부, PLAN D21) |
| knowledge 저장소 쓰기 | 유일한 쓰기 주체 (PLAN D3) | 쓰지 않는다 |
| 알림·MCP | `TELEGRAM_BOT_TOKEN`·`TELEGRAM_CHAT_ID`, `tailscale serve`(tailnet 전용), 뮤즈 봇(MCP), Funnel 끔 | 텔레그램 비움(로그로만), Funnel 켜지 않음 |
| 데이터 | 기본 `data/` | 시험용 경로(`STATE_DIR`, `KNOWLEDGE_DIR` 등) |

코드 흐름: 수정 → `npm test` → PR → 병합 → GitHub Actions 통과 → 맥미니에서 `./scripts/deploy.sh`(아래 3-3).

## 2. 이번에 바뀐 것 (`main`, 모두 CI 통과)

| 커밋 | 내용 | 맥미니에 미치는 영향 |
|---|---|---|
| `e209111` | `CLAUDE.md` 추가 | 없음 |
| `b73b83d` | `npm audit fix` (hono node-server, MCP SDK, body-parser, fast-uri) | `npm ci` 필요. 웹 UI·MCP 동작은 노트북에서만 확인 |
| `670a9af` | Defuddle 0.19.4→0.19.13: 위키백과 이미지가 설명 페이지(`/wiki/File:`)로 저장되던 문제. 이미지 주소 정규식이 괄호에서 잘리던 문제 | 새로 수집하는 글부터 적용. 기존 글의 깨진 이미지는 재수집해야 고쳐짐 |
| `b7e3b80` | 재시작 안정성: 끊긴 단계의 미커밋 파일을 다음 단계가 되돌림(`recoverInterrupted`), 재부팅 뒤 PID 재사용 잠금 정리, 시작 시 밀린 증류 처리. **기존 버그 2개**: `initKnowledge`가 `git add -A`로 끊긴 작업까지 커밋, `gitRevert`가 승인된 대화 노트를 지움 | 재시작 후 첫 단계에서 끊긴 파일이 있으면 정리하고 ♻️ 알림 |
| `7f93019` | `doctor` / `backup` / `restore`, `STATE_DIR`, `scripts/setup.sh [백업]` (`setup-macmini.sh`는 호환용) | `STATE_DIR` 기본값이 기존과 같은 `data/`라 옮길 것 없음 |
| `5b2ae1f` | Ollama 모델이 없을 때(404) 재시도 없이 다음 프로바이더로, `ollama pull` 안내 | 없음(모델이 있으면 동작 동일) |
| PR #3 | 진입점을 텔레그램 봇 → Grok 커스텀 커넥터(MCP)로(D19·D14b). ntfy 알림, 웹 UI 파일 수집, MCP 토큰 필수, 공개 주소 검사를 실제 연결에 묶음(검사 프록시·guardedFetch), 웹 UI XSS 차단 | 3절대로 설치·설정함 |

| PR #5 | `npm run login`이 기본으로 X만 연다 | 없음 |
| PR #7 | MCP 요청 로그(메서드·도구 이름만), 매일 05:00 자동 백업(`BACKUP_DIR`, 맥미니는 iCloud Drive) | 반영됨. 아래 3-5 장애 |
| PR #8 | PLAN D20(목표를 PKM으로 재정의) | 문서만. 맥미니 운영본에는 아직 pull 안 함 |

자세한 설계는 `CLAUDE.md`(Architecture·Portability), README(다시 시작·옮기기), PLAN D18.

## 3. 맥미니 상태 (2026-11-28 설치 완료)

노트북 T3 스레드에서 SSH로 확인해 보니 맥미니에는 파이프라인이 **설치되어 있지 않았다**(저장소·launchd·Homebrew·Chrome·Ollama 없음). 그날 처음부터 설치했다. 예전 기기의 git 밖 상태(대기열·대화 후보)는 백업이 없어 옮기지 못했고, 대기열은 비어서 시작한다.

### 3-1. 된 것
- Homebrew, poppler(`pdftotext`), Ollama(`bge-m3`, `qwen3:14b`), Google Chrome 설치. `brew services`로 Ollama 상시 실행
- `gh` 로그인, `~/Projects/info-processing`에 `main`(PR #3 병합본) clone, `npm ci`, 맥미니에서 `npm test` 통과
- `data/knowledge` ← GitHub `knowledge`, `data/assets` ← GitHub `assets-2026`. 색인 재생성(문서 약 1,960)
- `.env`: `GIT_PUSH=1`, ntfy 토픽·토큰, `MCP_PUBLIC_URL`(Funnel 주소), `LLM_REFLECT_ORDER=claude,codex`(Claude Code 로그인 전까지 codex가 대신)
- launchd 서비스 등록·실행. ntfy 테스트 알림 전송(HTTP 200)
- Tailscale: **웹 UI는 tailnet 전용 `https://<맥미니>:4321`**(443은 같은 맥미니의 다른 서비스가 쓰고 있어서 README 예시와 다르다), **MCP는 Funnel `https://<맥미니>:8443/mcp`**
- 공개 인터넷에서 확인: MCP는 토큰 없거나 틀리면 401, 그 밖의 경로는 404, 웹 UI(:4321)와 443은 닿지 않음
- MCP 토큰 생성(`/ops`). 공개 경로로 Bearer 헤더·주소 끝 토큰 모두 200, 도구 13개 확인
- X 로그인: 수집 전용 프로필에 세션 쿠키 저장, 화면 없는 실행에서도 로그인 유지 확인. Google 로그인은 자동화 Chrome에서 막히므로 아이디·비밀번호로 로그인한다. LinkedIn은 쓰지 않는다(`npm run login`은 기본으로 X만 연다, PR #5)
- 전원: 잠자기 꺼짐, 정전 후 자동 켜짐(`autorestart 1`), FileVault 켜짐(4절 결정)
- `doctor`: 문제 0건

### 3-2. 사람이 할 일
- [ ] **뮤즈 봇(tailnet MCP) 전환 (D28)**:
  - 맥미니에서 기존 공개 Funnel 끄기: `tailscale funnel --https=8443 off` → `tailscale funnel status`로 공개 0건 확인
  - 맥미니에서 MCP를 tailnet 전용으로 열기: `tailscale serve --bg --https=9446 4322`
  - 맥미니 `.env`의 `MCP_PUBLIC_URL`을 `https://<맥미니>.<tailnet>.ts.net:9446/mcp`로 바꾸고 서비스 재시작 후 `npm run cli -- doctor` 확인
  - tailnet 안의 뮤즈 봇에 위 MCP 주소와 `Authorization: Bearer <MCP_TOKEN>` 헤더를 등록하고 `status`·`capture_url` 동작 확인(후보 승인은 웹 UI `/ops/candidates`에서 사람만, MCP 승인 도구는 없음)
  - 기존 Grok 커스텀 커넥터 제거
- [ ] **Claude Code 로그인·토큰 갱신**: 맥미니의 현재 `claude` 로그인은 2026-12-25 만료 예정이다. 만료 전 `claude auth login` 또는 무인 실행용 `claude setup-token`으로 갱신한다.
- [ ] **LLM 설정 마이그레이션 (D29 반영 배포 시)**: 맥미니 `.env`에서 `codex`와 `ollama` 분류 설정을 정리하고 `LLM_TRIAGE_ORDER=agy,claude`, `LLM_REDUCE_ORDER=agy,claude`, `LLM_REFLECT_ORDER=claude,agy:gemini-4-neon-medium`, `CLAUDE_MODEL=sonnet`, `CLAUDE_TIMEOUT_MS=360000`으로 갱신한다. `redistill`이 완료(`pending 0`) 상태면 `REDISTILL_PER_RUN=0`으로 조정하고, 서비스 재시작 후 `npm run cli -- doctor`에서 미지원 프로바이더 경고가 없는지 확인한다. (Ollama `bge-m3` 임베딩은 검색·D27 에포트 연결용으로 유지한다.)
- [ ] (선택) `agy` 모델 목록은 `agy models`로 확인한다. 기본값은 `AGY_MODEL=gemini-4-hydrogen-low`다.
- [ ] (선택) Imgur: README "Imgur 연결"
- [ ] **에포트 연결(D27)**: 맥미니 `.env`에 `VAULT_DIR=data/vault`(예)와 `VAULT_REMOTE=<vault git 주소>`를 넣고 재시작. `serve`가 받아 오고 30분마다 pull한다. vault 사본은 그 자체로 git 저장소라 `backup`에 들어가지 않는다. 확인은 `doctor`의 "에포트 연결" 줄과 웹 UI `/efforts`. `OLLAMA_URL`이 127.0.0.1이어야 켜진다
- [ ] 노트북 Claude Code의 MCP 주소를 tailnet `tailscale serve` 주소(:9446)로 등록. 노트북 `.env`는 시험용 경로, 텔레그램 비움, `GIT_PUSH=0`

### 3-3. 코드 반영 (이후)
```bash
cd ~/Projects/info-processing
./scripts/deploy.sh
```
운영 기기 표시, 작업 폴더, CI 통과, 실행 중인 단계를 확인한 뒤 pull → 재시작 → 응답 확인 → `doctor`까지 한다(README "코드 반영").

**`deploy.sh`가 들어오는 첫 반영만 손으로 한다.** 맥미니 운영본에는 아직 이 스크립트가 없다. 운영본 `.env`에는 `PIPELINE_ROLE=production`을 2026-11-29에 미리 적어 두었다(없으면 새 코드의 `serve`가 시작을 거부한다).
```bash
cd ~/Projects/info-processing
git pull --ff-only && npm ci
launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline
npm run cli -- doctor
```

### 3-4. 기존 데이터 점검
`b7e3b80` 이전의 `initKnowledge` 버그 때문에, 중간에 끊긴 증류가 남긴 **반쯤 쓴 노트가 이미 커밋돼 있을 수 있다**. `npm run cli -- verify`에 `type 누락`·`title 누락`이 나오면 해당 커밋과 파일을 확인하고 사람이 판단해 정리한다. 자동으로 지우지 않는다.

### 3-5. 장애 기록: 첫 자동 백업에서 서비스가 12시간 43분 멈춤 (2026-11-29)
- 05:00:06 첫 자동 백업이 iCloud Drive 폴더에 접근하자 macOS가 "node가 iCloud Drive에 접근" 허용 창을 띄웠다(시스템 로그 `tccd`: `Prompting for access to indirect object iCloud Drive by node`). 백업이 서비스 프로세스 안에서 동기 호출로 돌고 있어서, 17:43:28에 화면에서 허용을 누를 때까지 **웹 UI·MCP·일정이 모두 멈췄다**. 잠자기·재부팅은 없었다.
- 영향: 08:00 일일 알림과 12:00 증류가 17:43에 몰려서 실행됨. 그 사이 Grok 커넥터·Claude Code의 MCP 요청은 응답을 받지 못함. 데이터 손실 없음(백업 파일은 05:00에 정상 생성, `verify` 0건, 대기열 `done 1`).
- 지금 상태: 허용이 기록돼 이 맥미니의 현재 `node`로는 다시 뜨지 않는다. node를 다른 경로로 다시 설치하거나 새 기기로 옮기면 처음 한 번 다시 뜬다.
- 수정(브랜치 `t3/backup-no-freeze`): 자동 백업을 따로 띄운 프로세스에서 돌리고 10분 제한을 둔다. 막히면 중단하고 ntfy로 알리며 서비스는 계속 돈다. 쓰다 만 백업 파일은 온전한 백업으로 세지 않는다. 맥미니 반영은 병합 뒤 3-3.

### 3-5b. 장애 기록: MCP Funnel이 꺼져 Grok이 연결 못 함 (2026-11-29 밤 ~ 11-30 00:3x)
- 증상: 11-30 00:00 Grok이 `initialize`부터 `Unavailable`("error sending request"). 서버·launchd·웹 UI는 정상이었다.
- 원인: `tailscale funnel status`에서 `:8443 → 127.0.0.1:4322`가 `(tailnet only)`로 바뀌어 있었다. 11-29 17:49(Grok 요청 마지막 성공)와 00:00 사이에 꺼졌다. 같은 기기의 tailscale 설정에 다른 프로젝트의 `:443 → 127.0.0.1:8000`이 함께 있어, 다른 작업이 `tailscale serve`를 바꾸다 풀린 것으로 본다(시스템 로그에 기록 없음, 확정 못 함).
- 놓친 이유: 노트북에서 보낸 확인 요청은 tailnet 안이라 Funnel을 거치지 않아 401(정상)이 나왔다. 공개 경로는 공개 DNS 주소로 직접 보내야 확인된다(`curl --resolve <host>:8443:<공개 IP>`; 공개 IP는 `dig +short @1.1.1.1 <host>`).
- 조치: `tailscale funnel --bg --https=8443 4322`(8443만 다시 공개, `--bg`라 재부팅 뒤에도 유지). 공개 경로로 `initialize`·`tools/call status` 200 확인.
- 재발 방지(D22): `serve`가 30분마다 Funnel 상태를 보고 바뀌면 ntfy로 알린다. `doctor`·08:00 알림·`/ops`에도 나온다.

### 3-6. 2026-11-29 맥미니에서 확인한 것
- 운영본(`~/Projects/info-processing`)은 `main`의 PR #7까지. `doctor` 문제 0건(서비스 PATH 기준. Homebrew가 PATH에 없는 셸에서는 `pdftotext` 주의가 뜬다)
- X 글 1건이 MCP로 들어와 수집·처리가 끝났다(대기열 `done`, 2026-11-28). 03:30 reflect는 `claude`로 끝났다(대체 프로바이더로 넘어간 로그 없음). `agy`는 설치돼 있다(로그인은 실행해 봐야 안다)
- 17:49 Grok 커넥터 관리자(`grok-connectors-manager`)의 `initialize`·`tools/list`가 헤더 토큰으로 받아들여졌다. Grok에서 `capture_url` → 수집 → 증류 전체 흐름은 아직 확인하지 않았다
- 맥미니에는 저장소가 둘이다: 운영본 `~/Projects/info-processing`(launchd가 실행, 손으로 고치지 않는다)과 작업용 `~/info-processing`(T3 스레드가 여는 곳, `data/`·`.env` 없음)

## 4. 결정

### 결정됨
- **FileVault 유지, 자동 로그인 안 씀**(2026-11-28). 맥미니에 MCP·ntfy 토큰, GitHub 로그인, X 세션 쿠키, 다른 서비스의 SSH 키가 있어 도난·디스크 분리 시 노출을 막는 쪽을 택했다. 서비스가 몇 시간 멈춰도 받은 데이터는 그대로이고, 다시 켜지면 밀린 증류를 바로 처리한다.
  - 예상 못 한 재부팅(정전·업데이트) 뒤에는 FileVault 잠금 화면에서 멈춘다. 맥미니 앞에서 비밀번호를 한 번 넣으면 그 사용자로 로그인되고 서비스가 시작된다. 같은 기기의 다른 서비스도 그때까지 멈춘다.
  - 계획된 재시작은 `sudo fdesetup authrestart`(잠금 화면 없이 다시 켜짐).
  - 매일 08:00 텔레그램 상태 알림이 오지 않으면 멈춘 것으로 본다. 정전이 잦으면 FileVault를 끄기보다 UPS를 단다.
- **자동 reflect 유지**(2026-11-29). D20 뒤에도 새벽 주제 지도 갱신은 계속 돈다. 그 결과는 재료다(PLAN D20).
- **운영 기기 표시와 `deploy.sh`**(2026-11-29, PLAN D21). 2026-11-28에 제안만 해 두었던 세 가지를 정했다.
  1. `scripts/deploy.sh`: 맥미니에서 한 번에 반영(3-3).
  2. `.env`에 `PIPELINE_ROLE=production`이 없으면 `serve`·`setup.sh`·`deploy.sh`가 거부한다.
  3. 개발용 `.env` 예시 파일은 만들지 않는다. 2번이 같은 실수를 코드에서 막으므로 README "개발용 기기"에 설정 안내만 둔다.

- **해설 노트**(2026-12-02, PLAN D26). 코드가 반영되면 새로 수집하는 깊게·가볍게 등급 글부터 해설 노트가 함께 생긴다. 정해야 할 것 두 가지:
  1. 기존 출처(2026-12-02 기준 421건)에 채울지. 채우려면 `.env`에 `EXPLAIN_PER_RUN=20`처럼 하루 분량을 적는다(09:00). 출처 하나에 모델 호출 2번(해설 + 검수)이 든다. 먼저 `npm run cli -- explain --limit 3`으로 몇 건을 보고 정한다. 채우기 전에 knowledge에 태그를 남긴다(`git -C data/knowledge tag pre-explainers`).
  2. 가볍게 등급에도 만들지. 가볍게 등급은 지금까지 Claude를 쓰지 않았는데, 해설 검수(기본 `claude,codex`)가 글마다 한 번 든다. 부담되면 `EXPLAIN_TIERS=deep`.
  - 운영 knowledge 저장소의 `AGENTS.md`는 이미 있는 파일이라 자동으로 바뀌지 않는다. 해설 노트 줄(README "해설 노트")을 사람이 한 번 넣는다.

## 5. 확인 못 한 것
- Grok 커넥터 실제 등록(Funnel 8443 포트, 주소 끝 토큰 방식은 xAI 문서에 없음)과 Grok에서 `capture_url` → 수집 → 증류까지의 전체 흐름
- 맥미니에서의 실제 수집(X 로그인은 됨, 실제 글 수집은 아직), PDF 수집, Imgur 업로드
- 텔레그램 알림은 `doctor`의 `checkTelegram`으로 인증 상태를 확인한다. 휴대폰 수신은 사람이 확인

## 6. 참고: T3 Code로 여러 기기를 다룰 때 (2026-11-28 조사)
- 스레드는 시작한 기기에 묶인다. 한 스레드가 여러 기기에서 명령을 실행하지 않는다. 그 기기가 켜져 있어야 한다.
- 다른 기기의 스레드를 만들거나 메시지를 보내는 기능은 공개 토론 기준(2026-10 말) 진행 중인 PR·제안 단계였다. 사용자들은 `ssh <다른 기기> 't3 thread send <id> -'` 같은 방식으로 우회했다.
- 따라서 맥미니 작업은 **맥미니에서 시작한 스레드**에서 하고, 노트북 스레드에서는 이 문서와 git으로 주고받는다.
- 출처: [Implicator, 2026-11-20](https://www.implicator.ai/t3-code-every-computer-same-threads/), [pingdotgg/t3code 토론 #24793](https://github.com/pingdotgg/t3code/discussions/24793). 공식 문서로 최신 동작을 다시 확인할 것.
