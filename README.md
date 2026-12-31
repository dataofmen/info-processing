# Info Processing

뮤즈 봇에게 URL을 주며 저장해 달라고 하면(tailnet MCP) 맥미니가 원문을 그대로 저장하고(Defuddle = Obsidian Web Clipper 엔진), AI가 원자 노트와 주제 지도로 증류한다. 사람은 웹 UI로, AI는 MCP로 꺼내 쓴다. 설계와 결정 기록은 [PLAN.md](PLAN.md)에 있다.

## 요구 사항
- macOS 상시 실행 기기(맥미니 권장), Node.js 22.18 이상
- Tailscale(tailnet 전용 원격 접근·뮤즈 봇 MCP 연결), 알림을 받을 텔레그램 봇(선택)
- LLM CLI: Antigravity(agy, Gemini 구독) + Claude Code(claude). 로컬 임베딩(`bge-m3`)·D27 에포트 연결은 Ollama 사용
- 공개 웹 글·PDF 전용. 사내·비공개 정보는 넣지 않는다

## 구조
```
pipeline (이 저장소, 코드)          data/ (맥미니 로컬, git 제외)
  src/capture   Playwright+Defuddle    knowledge/   ← 정본 Markdown (GitHub 비공개 knowledge)
  src/stages    capture·process·reflect assets/      ← 이미지·PDF (GitHub 비공개 assets-YYYY)
  src/llm       CLI 실행기·대체 순서    queue/       ← 대기열 상태 (JSON)
  src/indexer   SQLite 색인             index.db     ← 파생 색인. 지워도 됨
  src/mcp.ts    MCP 서버                browser-profile/ ← 자동화 전용 Chrome 프로필
  src/web       웹 UI (읽기 전용 + 수집)
```

## 명령
| 명령 | 하는 일 |
|---|---|
| `npm run serve` | 상주 실행: 웹 UI(:4321) + MCP HTTP(:4322, 뮤즈 봇·Claude Code 진입점) + 일정 |
| `npm run cli -- add <url> [--deep] [--memo 메모]` | 대기열에 추가 |
| `npm run cli -- capture` / `process` / `reflect` / `run` | 단계별 또는 전 단계 즉시 실행 |
| `npm run cli -- redistill [--limit 10] [--status] [<출처 id>...]` | 옛 형식 원자 노트를 원문에서 다시 증류(D24). `--status`는 남은 출처만 보여 준다 |
| `npm run cli -- explain [--limit 10] [--status] [--force] [<출처 id>...]` | 해설 노트가 없는 기존 출처에 해설 노트를 채운다(D26). `--status`는 남은 출처·멈춤 여부·최근 실행의 증거, `--force`는 이미 있는 해설을 다시 쓴다 |
| `npm run cli -- index` | 색인 재생성 (`rm data/index.db` 후 실행해도 완전 복원) |
| `npm run cli -- verify` | 스키마·출처 링크·깨진 링크·raw 불변 검사 |
| `npm run cli -- retry [--waiting]` | 실패(와 보류) 항목 재시도. 원문 파일이 없는 글은 처음부터 다시 수집한다. 실패한 관계 제안·관계 반영·재증류·해설 노트도 다시 시도하고, 스스로 멈춘 재증류·해설 채우기를 푼다 |
| `npm run login` | 자동화 브라우저에서 X 로그인 (LinkedIn은 `-- --linkedin`, Threads는 공개 글을 로그인 없이 받음. 필요하면 `-- --threads`) |
| `npm run mcp` | MCP stdio 모드 (같은 기기의 에이전트용) |
| `npm run imgur:auth [-- --check \| --test-upload]` | Imgur refresh token 발급·확인 |
| `npm run cli -- doctor` | 설치·설정·저장소·대기열·도구 점검. 비밀값은 설정 여부만 표시(에포트 연결은 개수만) |
| `npm run cli -- backup [--out 파일] [--with-assets]` | git에 없는 상태 + knowledge를 파일 하나로 (옮기기용) |
| `npm run cli -- restore <백업.tar.gz> [--force]` | 다른 기기의 백업을 이 기기에 풀기 |

## 일정 (맥미니 로컬 시각)
| 시각 | 작업 | 실행 주체 |
|---|---|---|
| 수시 | 새 URL 수집(스크립트) 직후 분류·증류·노트 생성까지 즉시 처리. 깊게·가볍게 등급은 해설 노트도 함께 쓴다. 쓴 문장은 다른 모델이 읽어 보고 막히는 곳을 고친다 | 수집은 스크립트, 분류·증류·해설은 agy(Gemini) → Claude, 검수는 Claude → agy:gemini-4-neon-medium |
| 12:00 · 19:00 · 02:00 | 누락·밀린 항목 분류 + reduce 복구 배치 | agy(Gemini) → Claude |
| 03:30 | reflect + reweave (증분), 이어서 관계 제안(새로 증류된 글만, 후보로 저장) | Claude → agy:gemini-4-neon-medium · 관계 제안은 agy(Gemini) → Claude |
| 05:20 | 옛 형식 노트 재증류(`REDISTILL_PER_RUN`을 정한 동안, 남은 출처가 있을 때만) + 새 노트 reflect | agy(Gemini) → Claude |
| 08:00 | 일일 상태 + 최근 3일 품질 진단 알림 (Telegram) | 스크립트 |
| 08:10 | 로그인 대기 항목 재시도 | 스크립트 |
| 09:00 | 기존 출처에 해설 노트 채우기(`EXPLAIN_PER_RUN`을 정한 동안, 해설 없는 출처가 있을 때만) | agy(Gemini) → Claude, 검수는 Claude → agy:gemini-4-neon-medium |

## 수집 방법
- **텔레그램 봇**(추천 1순위, Tailscale 불필요): 알림을 받는 같은 봇 채팅방에 URL(여러 개 가능), `!`(깊게, 맨 앞 또는 단독 토큰), 메모, PDF·`.md`(Web Clipper)·`.html` 파일(20MB 이하)을 보낸다. `/status`로 대기열을 본다. `TELEGRAM_CHAT_ID` 한 곳만 허용하며 `getUpdates` 롱폴링으로 동작한다(공개 포트 없음, AI 미개입). 알림 전용으로만 쓰려면 `.env`에 `TELEGRAM_INBOUND=0`.
- **iOS 단축어 / Raycast**(추천 2순위, tailnet 전용): `POST https://<맥미니>.<tailnet>.ts.net:4321/api/capture`에 `Content-Type: application/json`으로 `{"url": "...", "memo": "", "deep": false}`(또는 공유 시트 원본 `{"text": "..."}`)를 보낸다. 응답은 `{ ok, id, url, status, duplicate, promoted, message }` JSON이다.
- **브라우저 북마클릿**(`/quick`, tailnet 전용): 운영 화면(`/ops`)의 "빠른 수집" 패널에서 북마클릿 코드를 복사해 북마크 주소로 저장한다. 누르면 현재 URL이 미리 채워진 확인 폼이 열리며, Enter나 버튼으로 수집한다(`GET /quick` 자체는 대기열에 넣지 않는다).
- **웹 UI · 파일**: 홈 상단 URL 입력칸과 **파일 수집**(PDF, Web Clipper `.md`, `.html`, 50MB 이하). 같은 내용의 파일은 이름이 달라도 한 번만 받는다.
- **MCP**(뮤즈 봇·Claude Code·ChatGPT 등): `capture_url` 도구. 결정적 수집은 위 경로를 쓰고 MCP는 검색·질의·대화 지식 제안 위주로 쓰는 것을 권한다. AI의 자동 수집을 막으려면 `.env`에 `MCP_CAPTURE=0`(`capture_url`만 거부, 바꾼 뒤 서비스 재시작. ChatGPT 터널이나 로컬 stdio로 띄운 MCP는 별도 프로세스라 그것도 다시 시작해야 한다). 연결 방법은 아래 [뮤즈 봇 연결](#뮤즈-봇-연결-tailnet-전용-mcp).

수집 URL은 공개 웹(`http`·`https`)만 받는다. `file://`, `localhost`, 사설·Tailscale IP, `*.ts.net`·`*.local` 같은 내부 주소는 대기열에 넣지 않고, 리다이렉트로 내부 주소에 닿아도 버린다(tailnet 전용 MCP라도 뮤즈 봇 등 AI 호출자가 웹 내용으로 프롬프트 인젝션당해 로컬 파일이나 내부 서비스를 수집시키는 것을 막는다).

## MCP 연결 (Tailscale 안에서)
서버는 `HOST=127.0.0.1`로 맥미니 안에서만 열고, 다른 기기 접근은 `tailscale serve`가 tailnet 전용 HTTPS로 중계한다.
```bash
# 맥미니: 웹 UI와 MCP를 tailnet에 연다 (이미 쓰는 HTTPS 포트와 겹치지 않게)
tailscale serve --bg 4321                    # 웹 UI → https://<맥미니>.<tailnet>.ts.net/
tailscale serve --bg --https=9446 4322       # MCP   → https://<맥미니>.<tailnet>.ts.net:9446/mcp
# .env 의 MCP_PUBLIC_URL 에 위 MCP 주소를 적으면 운영 화면(/ops)에 등록 명령이 표시된다

# 다른 기기(노트북 등)의 Claude Code
claude mcp add --transport http knowledge https://<맥미니>.<tailnet>.ts.net:9446/mcp --header "Authorization: Bearer <MCP_TOKEN>"
# 맥미니 로컬(stdio)
claude mcp add knowledge -- node /path/to/info-processing/src/cli.ts mcp
```
도구: `search`, `get_note`, `get_source`, `list_topics`, `get_backlinks`, `list_recent`, `capture_url`, `promote`, `status`, `propose_conversation_knowledge`, `list_knowledge_candidates`, `get_knowledge_candidate`. 대화 지식 **승인 도구는 없다**(승인은 웹 UI에서 사람만, 아래 "대화 지식")

## 뮤즈 봇 연결 (Tailnet 전용 MCP)
뮤즈 봇은 같은 tailnet 안에서 동작하므로 MCP를 공개 인터넷에 열지 않는다. `tailscale serve`로 MCP와 웹 UI 모두 tailnet 전용으로 두고, Tailscale Funnel은 끈다.
```bash
# 맥미니: MCP(4322)를 tailnet 전용 HTTPS로 연다
tailscale serve --bg --https=9446 4322       # → https://<맥미니>.<tailnet>.ts.net:9446/mcp
tailscale funnel --https=8443 off            # 예전에 켜 둔 공개 Funnel이 있다면 끈다
tailscale funnel status                      # 공개된 서비스가 없는지 확인
# .env: MCP_PUBLIC_URL=https://<맥미니>.<tailnet>.ts.net:9446/mcp
```
1. 웹 UI 운영 화면(`/ops`)에서 **새 토큰 생성·복사**. **MCP_TOKEN이 없으면 MCP(HTTP)는 모든 요청을 거부한다.**
2. 뮤즈 봇의 MCP HTTP 클라이언트 설정에 아래 값을 넣는다.
   - 서버 URL: `https://<맥미니>.<tailnet>.ts.net:9446/mcp`
   - 헤더: `Authorization: Bearer <MCP_TOKEN>`
   - 주소 끝에 토큰을 붙이는 방식(`/mcp/<MCP_TOKEN>`)은 **기본으로 꺼져 있다**(404). 주소에 든 토큰은 기록·화면에 남기 쉬워서다. 헤더를 보낼 수 없는 클라이언트에만 `.env`에 `MCP_PATH_TOKEN=1`
3. 뮤즈 봇 대화에서 `status` 도구로 연결을 확인한 뒤 URL을 하나 저장해 본다.

토큰을 바꾸면(`/ops`) 기존 연결은 바로 끊기므로 뮤즈 봇과 Claude Code에 새 값을 넣는다. 토큰은 3~6개월마다, 또는 유출이 의심되면 바로 바꾼다(`/ops`에서 만든 시각이 `.env`의 `MCP_TOKEN_SET_AT`에 남고, 180일이 지나면 `doctor`가 알린다).

**공개 상태 감시.** `serve`는 30분마다 `tailscale funnel status`를 읽어 인터넷에 공개된 서비스가 없는지 확인하고 상태가 바뀔 때 텔레그램으로 알린다(08:00 일일 알림과 `doctor`, `/ops`에도 나온다). 고치지는 않는다. 웹 UI나 MCP가 Funnel로 공개되면 문제(`fail`), 그 밖의 서비스가 공개되면 주의(`warn`), 공개된 서비스가 하나도 없으면 정상(tailnet 전용)이다.

## ChatGPT 연결 (OpenAI Secure MCP Tunnel)
ChatGPT 서버는 tailnet 주소에 접근할 수 없고, 고정 토큰(Bearer) 인증도 보내지 못한다(OAuth 또는 인증 없음만 지원). 그래서 OpenAI의 `tunnel-client`가 맥미니에서 MCP를 **로컬 연결(stdio)**로 직접 띄우고, OpenAI 쪽으로 나가는 연결로만 중계한다. 인터넷에 포트를 열지 않는다.
1. https://platform.openai.com/settings/organization/tunnels 에서 터널을 만들고 ChatGPT 워크스페이스와 연결한다. 실행용 API 키(Tunnels Read·Use)를 발급한다.
2. 맥미니 터미널: `./scripts/setup-chatgpt-tunnel.sh <tunnel_id>` — 설치, 키 저장(입력값 숨김, 파일 권한 600), 설정 검사, 상주 실행 등록.
3. https://chatgpt.com/plugins → + → Add custom MCP server → Connection: **Tunnel** → 인증 **No authentication**.

검색·조회 도구 7개는 읽기 전용으로 표시되어 확인 없이 호출되고, `capture_url`·`promote`는 쓰기 도구라 호출할 때 ChatGPT가 확인을 묻는다. 쓰기 도구도 대기열에 넣기만 한다.

## Knowledge-first 활용 정책

중요한 기획·연구·분석에서는 `knowledge` MCP 검색을 우선 검토하고, 검색된 지식의 원문·주장을 최신 웹 근거와 대조한다. 정책은 사업·투자·가족 교육·커리어·콘텐츠 등 모든 주제에 적용되며 단순 질문은 검색을 생략할 수 있다. 상세 트리거·검증·보안 경계: [docs/knowledge-use-policy.md](docs/knowledge-use-policy.md).

**주의:** 저장소의 `AGENTS.md`는 저장소를 사용하는 에이전트에게 적용되는 규칙이며 ChatGPT 전체 대화에 적용되는 전역 자동 검색 설정은 아니다.

## 설치
```bash
git clone https://github.com/dataofmen/info-processing.git && cd info-processing
cp .env.example .env && chmod 600 .env   # PIPELINE_ROLE=production 을 적는다(운영 기기 표시. 없으면 setup.sh·serve가 거부)
./scripts/setup.sh             # 의존성·Ollama 모델·초기화·launchd 등록·점검(doctor)
npm run login                  # 자동화 브라우저 로그인
vi .env                        # TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID, MCP_PUBLIC_URL (HOST는 127.0.0.1 유지. MCP_TOKEN은 /ops에서 생성)
./scripts/connect-github.sh    # (선택) knowledge·assets 비공개 저장소 생성·연결
```
비밀값(텔레그램 봇 토큰·채팅 ID, Imgur, MCP 토큰)은 `.env`에만 둔다. `.env`는 git에도 백업에도 들어가지 않는다.

## 코드 반영 (운영 기기)
```bash
./scripts/deploy.sh
```
`main`의 새 코드를 운영 기기에 반영한다. 운영 기기 표시와 작업 폴더(브랜치 `main`, 수정 없음)를 확인하고, 반영할 커밋의 CI가 통과했는지, 지금 돌고 있는 단계가 없는지 본 뒤에 pull → (`package-lock.json`이 바뀌었으면) `npm ci` → 서비스 재시작 → 웹 UI 응답 확인 → `doctor` 순서로 진행한다. 확인에서 걸리면 아무것도 바꾸지 않고 멈춘다. 재시작 뒤 60초 안에 응답이 없으면 이전 코드로 되돌리는 명령을 알려 준다.

## 개발용 기기
코드를 고치고 시험하는 기기(노트북, 또는 운영 기기의 별도 작업 폴더)에서는 운영 서비스를 띄우지 않는다. knowledge에 쓰는 기기는 하나여야 한다.
- `npm ci`만 하고 `setup.sh`는 실행하지 않는다. `.env`의 `PIPELINE_ROLE`은 비워 둔다. 비어 있으면 `serve`·`setup.sh`·`deploy.sh`가 실행을 거부한다.
- `.env`를 만든다면 운영 데이터와 섞이지 않게 `STATE_DIR`·`KNOWLEDGE_DIR`·`ASSETS_DIR`·`INDEX_DB`를 시험용 경로로 두고, `TELEGRAM_BOT_TOKEN`·`TELEGRAM_CHAT_ID`는 비우고(알림은 로그에만), `GIT_PUSH=0`으로 둔다.
- 화면만 볼 때는 `npm run cli -- web`, 단계 하나를 시험할 때는 `npm run cli -- capture` 같은 개별 명령을 쓴다. 지식 검색은 운영 기기의 MCP에 연결한다("MCP 연결").
- 흐름: 수정 → `npm test` → PR → 병합 → 운영 기기에서 `./scripts/deploy.sh`.

## 알림 (Telegram)
일일 상태, 저장 완료, 추출 실패, 재로그인 필요, 단계 오류를 텔레그램 Bot API로 받는다(단방향 발송 전용). `TELEGRAM_BOT_TOKEN`이나 `TELEGRAM_CHAT_ID`가 비면 알림은 로그(`data/serve.log`)에만 남는다.
1. `@BotFather`에서 봇을 만들어 토큰을 발급받는다.
2. 봇에게 먼저 `/start` 메시지를 보낸 뒤 알림을 받을 채팅 ID를 확인한다.
3. `.env`: `TELEGRAM_BOT_TOKEN=<봇 토큰>`, `TELEGRAM_CHAT_ID=<채팅 ID>`
4. `launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline`

## 다시 시작
```bash
launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline   # 서비스 재시작
npm run cli -- doctor                                       # 무엇이 빠졌는지 점검
```
재시작·정전·강제 종료 뒤에도 따로 손볼 것은 없다.
- 단계가 중간에 끊겨 커밋 안 된 `raw/`·`notes/`·`topics/`는 다음 단계 시작 때 되돌리고 그 글을 다시 처리한다(♻️ 알림). 승인된 대화 노트와 `self/`는 건드리지 않는다.
- 재부팅 뒤 남은 잠금은 자동으로 정리한다.
- 수집만 되고 증류를 기다리던 글은 서비스가 켜지자마자 처리한다. 그날 이미 지난 일정(reflect·일일 알림)은 다시 돌리지 않는다.

## 자동 백업
`serve`가 매일 05:00에 `backup`을 돌려 `BACKUP_DIR`(기본 `data/backups`)에 `info-state-날짜-시각.tar.gz`를 만들고, 최근 `BACKUP_KEEP`개(기본 14)만 남긴다. 내용은 아래 "옮기기" 표의 백업 대상과 같다(`.env`·로그인·assets 제외). 맥미니 디스크가 망가져도 남게 하려면 `BACKUP_DIR`을 iCloud Drive처럼 다른 기기로 동기화되는 폴더로 둔다. 경고(push 안 된 커밋 등)가 있으면 텔레그램으로 알리고, `doctor`는 마지막 백업이 2일보다 오래되면 경고한다.

macOS는 프로그램이 iCloud Drive 같은 폴더에 처음 접근할 때 화면에 허용 창을 띄우고, 누를 때까지 그 접근을 붙잡아 둔다. 서비스의 `node`가 처음 백업하는 날 이 창이 뜬다. 그래서 자동 백업은 따로 띄운 프로세스에서 돌고, 10분 안에 끝나지 않으면 중단한 뒤 텔레그램으로 알린다(웹 UI·MCP·일정은 계속 돈다). 알림을 받으면 맥미니 화면에서 "허용"을 누른다. 다음 날 05:00부터 정상으로 돈다(터미널에서 `npm run cli -- backup`으로 만드는 것은 서비스의 허용과 별개다).

## 옮기기 (다른 기기로)
| 무엇 | 어디에 | 옮기는 방법 |
|---|---|---|
| knowledge 저장소 | `data/knowledge` (git) | 백업에 포함(git bundle). 원격 주소도 함께 옮겨진다 |
| assets 저장소 | `data/assets` (git) | GitHub 원격에서 받거나 `backup --with-assets` |
| 대기열·대화 후보·업로드·일정 기록 | `data/` (`STATE_DIR`) | 백업에 포함 |
| 비밀값 | `.env` | **직접 옮긴다**(백업에 넣지 않음) |
| X 로그인(LinkedIn은 쓸 때만) | `data/browser-profile` | 새 기기에서 `npm run login` |
| 색인 | `data/index.db` | 옮기지 않음. 설치 때 다시 만든다 |

```bash
# 옛 기기: 서비스를 멈추고 백업 (멈추지 않으면 그 사이 들어온 글이 빠질 수 있다)
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.hm.info-pipeline.plist
npm run cli -- backup --out ~/info-state.tar.gz      # 경고가 나오면 읽어 본다(push 안 된 커밋 등)

# 새 기기: 백업 파일과 .env를 복사한 뒤
git clone https://github.com/dataofmen/info-processing.git && cd info-processing
cp ~/옮긴/.env .env
./scripts/setup.sh ~/info-state.tar.gz              # 복원 → 초기화 → 색인 → launchd → 점검
npm run login
```
- 백업 파일에는 메모와 대화 후보가 들어 있어 권한 600으로 만든다. 옮긴 뒤 지운다.
- 이미 상태가 있는 기기에는 복원하지 않는다. 덮어쓰려면 `restore <파일> --force`(knowledge·assets 저장소는 이미 있으면 그대로 둔다).
- 두 기기가 동시에 돌면 둘 다 같은 원격 저장소에 커밋한다. 옛 기기의 서비스를 꼭 멈추고, `tailscale serve`·뮤즈 봇 MCP 주소도 새 기기로 바꾼다.

## Imgur 연결 (선택)
이미지를 문서 안에서 Imgur URL로 보여 주려면 계정 연결 토큰이 필요하다. 없으면 이미지는 맥미니에 저장되고 웹 UI에서만 보인다.
1. https://imgur.com/account/settings/apps 에서 앱의 **Authorization callback URL**을 `http://localhost:8765/imgur/callback` 으로 바꾼다.
2. 같은 화면의 Client ID와 Client Secret(없으면 "generate new secret")을 `.env`의 `IMGUR_CLIENT_ID`, `IMGUR_CLIENT_SECRET`에 **직접** 넣는다.
3. 맥미니에서 `npm run imgur:auth` 를 실행한다. 브라우저가 열리면 Allow를 누른다. refresh token은 `.env`에 바로 저장되고 화면에는 출력되지 않는다.
4. `npm run imgur:auth -- --test-upload` 로 확인한다. 작은 테스트 이미지를 올렸다가 바로 지운다.
5. 서비스를 재시작한다: `launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline`

`npm run imgur:auth -- --check` 는 저장된 토큰이 아직 유효한지만 확인한다. 브라우저 콜백이 localhost라서 **스크립트와 브라우저가 같은 기기**에 있어야 한다(맥미니 화면 또는 화면 공유로 실행).

## 설계 원칙 (요약)
- 정본은 Markdown. DB·UI는 파생물이라 지워도 복원된다.
- git에 쓰는 것은 맥미니 파이프라인 하나. MCP·웹은 대기열에만 넣는다.
- LLM은 JSON만 돌려주고 파일은 코드가 쓴다. 어떤 모델이든 같은 검증을 거친다.
- 사용량 제한은 실패가 아니라 "보류". 다음 프로바이더로 넘기거나 다음 실행으로 미룬다.
- `raw/`는 불변. 주제 지도의 모든 목록 줄은 노트 링크를 가진다.

## 운영 품질 대시보드

`/ops`에서 최근 3일 수집 성공률, 부분 저장률, 플랫폼별 실패·보류, 생성 원자 노트 수, 증류 provider, 검증 문제와 자동 개선 제안을 확인합니다. 08:00 일일 상태 알림에도 핵심 품질 지표와 우선 진단 1건이 포함됩니다.

운영 화면 `/ops`에서 MCP 상태와 연결 방법, Tailnet/로컬 주소, 인터넷 공개 상태, Claude Code·뮤즈 봇 등록 방법을 확인할 수 있습니다. 토큰 값은 화면에 노출하지 않습니다. 대화 지식 후보 승인은 `/ops/candidates`, 관계 후보 승인은 `/ops/relations`에서 합니다.

## 라이선스
MIT. [LICENSE](LICENSE) 참고.

## 대화 지식 (review 정책)
- \`propose_conversation_knowledge\`(MCP): 대화의 결정·인사이트·실험·노하우를 구조화해 로컬 후보 대기열에 저장. 호출자가 명시적으로 전달한 내용만 처리한다.
- \`list_knowledge_candidates\`, \`get_knowledge_candidate\`(MCP): 검토용 조회.
- **승인·거절은 웹 UI 운영 화면 `/ops/candidates`에서 사람만 한다**(tailnet 전용). MCP에는 승인 도구가 없다. MCP를 부르는 쪽은 AI라, 읽은 웹페이지의 프롬프트 인젝션으로 스스로 제안하고 스스로 승인할 수 있기 때문이다. 승인 시 \`notes/conversations/\`에 추적 가능한 Markdown 생성. 검토 대기 건수는 08:00 일일 알림에 나온다. 승인·토큰 교체 요청은 브라우저 화면에서 온 것(`Sec-Fetch-Site: same-origin`)만 받는다. tailnet 기기에서 AI 에이전트가 그냥 `curl`로 승인하는 경로를 막기 위해서다.
- 저장 후보는 제목·본문 기반 정확 중복 검사와 유사 제목 후보 탐색을 수행한다. 의미상 모순 판정은 자동 확정하지 않으며 인간 검토 대상이다.
- 승인 후 검색 반영은 \`npm run cli -- index\` 실행이 필요하다. 자동으로 대화 전체를 읽거나 종료를 감지하는 기능은 제공하지 않는다.
- 공개 자료가 아닌 사용자 대화 내용에는 민감 정보가 포함될 수 있으므로, 반드시 비식별화 후 사용자가 저장 여부를 결정한다.

## 원자 노트 형식과 재증류 (D24)
원자 노트는 따로 떼어 읽어도 주장과 그 맥락·근거·한계를 알 수 있게 쓴다. 모아 두는 것이 아니라 다시 꺼내 쓰는 것이 목적이다.

```markdown
# 실패 유형 분류가 자동 채점보다 먼저다

출력을 직접 읽고 실패를 분류해야 무엇을 고칠지 정할 수 있다. …   ← 주장과 이유. 글·작성자를 가리키지 않는다

## 맥락
LLM 제품 팀의 평가 담당자가 자기 팀의 회귀 사고를 돌아보며 쓴 글이다.   ← 누가, 어떤 상황에서, 무엇을 근거로

## 근거
> 실패 유형을 분류하지 않으면 개선할 방향을 알 수 없다   ← 원문 그대로. 코드가 원문과 대조한 것만 남는다

## 조건과 한계
- 출력 100개를 읽을 수 있는 규모일 때의 이야기다(추정)

## 열린 질문
- 실패 유형이 계속 바뀌는 제품에서는 분류를 얼마나 자주 다시 해야 하는가?

---
출처: [[20261201-web-…|글 제목]]
```

- **근거는 코드가 확인한다.** 인용 구절이 원문에 없으면 그 주장은 노트가 되지 않는다(띄어쓰기·줄바꿈·강조·링크 표기 차이는 무시, 낱말이 바뀌면 탈락). `verify`도 2판 노트의 인용을 원문과 다시 대조한다.
- **숫자도 확인한다.** 제목·본문의 숫자가 원문에 없으면 노트 위에 경고를 달고 `verify: 수치 원문 대조 필요`를 적는다.
- **개수를 채우지 않는다.** 본문 분량에 따라 1~5개까지만(1,000자 미만 1개, 댓글은 세지 않음). 근거 있는 주장이 없으면 깊게 등급이라도 출처 노트만 남기고 가볍게로 내린다.
- **긴 글은 끝까지.** 4만 자를 넘으면 구간으로 나눠 뒷부분에서도 주장을 뽑는다(최대 4구간, 뒷구간마다 3개까지 더). 그래서 아주 긴 글은 5개를 넘을 수 있다. 못 덮은 분량은 출처 노트에 적는다(`partial`).
- frontmatter에 `distill: 2`(형식 판)와 `evidence`(근거 종류: 데이터·사례·경험·의견·문서)가 붙는다.

**재증류.** 2판 이전에 증류된 깊게 등급 출처는 원문에서 다시 증류한다. 출처 하나씩 옛 노트를 지우고 새 노트를 쓰며, 옛 노트를 가리키던 주제 지도 줄·`## 관련`·관계 속성을 정리한 뒤 verify를 통과해야 커밋한다(출처당 커밋 1개). 실패하면 그 출처의 옛 노트는 그대로 남고 `retry` 전까지 다시 시도하지 않는다. 새 노트는 reflect가 주제 지도에 다시 엮고, 모두 끝나면 비어 버린 주제 지도를 정리한다. 재증류한 노트에는 관계 후보(D23)를 자동으로 만들지 않는다.

**승인 대신 증거 (D25).** 재증류는 사람이 건마다 확인하지 않는다. 대신 실행마다 증거를 남기고 알림으로 보내며, 증거가 나쁘면 스스로 멈춘다.

| 증거 | 어떻게 얻나 | 멈추는 기준 |
|---|---|---|
| 인용·숫자가 원문에 있다 | 코드가 원문과 대조 | 없는 인용의 주장은 버림(멈춤 아님) |
| 저장소가 깨지지 않았다 | 실행 전후 전체 `verify` | 문제가 늘어남 |
| 본문이 원문을 벗어나지 않았다 | ① 쓰기 전 전수 검수: 다른 모델이 모든 노트의 제목·본문 문장을 원문과 대조. 지적된 문장은 한 번 고쳐 쓰고, 다시 봐도 원문 밖이면 그 문장을 지운다(제목이 원문 밖이면 주장을 버림). 거친 노트에 `reviewed: <모델>` ② 실행 뒤 제3의 모델이 표본 출처 3건을 다시 검수. "뒷받침한다"는 판정은 검수자가 든 구절이 원문에 있을 때만 인정 | 표본 재검수 문장의 20% 초과가 원문 밖(8문장 이상일 때). 재증류는 전수 검수를 못 받으면 옛 노트를 바꾸지 않는다 |
| 증류가 제대로 돌고 있다 | 실패 건수 | 3건 연속 실패, 또는 5건 이상 중 30% 초과 실패 |
| 검수가 실제로 돌았다 | 검수 실행 여부 | 3번 이어서 못 함 |

멈추면 알림(`⛔ 멈춤: 이유`)이 가고, `npm run cli -- retry` 전까지 일정으로는 돌지 않는다. 기록은 웹 UI 운영 화면(`/ops`의 "원자 노트 재증류": 남은 출처, 멈춤 여부, 최근 실행의 증거, 마지막 알림 전송 결과)이나 `redistill --status`로 본다(최근 5회). 알림 토큰이나 채팅이 거절되면 알림은 조용히 사라지므로 `doctor`가 "텔레그램 알림"으로 인증 여부를 확인한다. 전수 검수 모델은 `LLM_REVIEW_ORDER`(기본 `claude,agy:gemini-4-neon-medium`), 표본 재검수 모델은 `LLM_AUDIT_ORDER`(기본 `agy:gemini-4-neon-medium,claude:opus,claude`, 증류·전수 검수에 쓴 모델은 건너뜀), 표본 수는 `AUDIT_PER_RUN`(기본 3). `agy:<모델>`·`claude:<모델>`·`ollama:<모델>`은 같은 도구를 그 모델로 부른다. 독립성은 이름이 아니라 실제 모델로 가린다: 노트를 쓴 모델에게는 검수를 맡기지 않고, 다른 모델이 없으면 검수하지 못한 것으로 친다. 새로 수집한 글도 같은 전수 검수를 거치며(`REVIEW_ON_DISTILL=0`이면 끔), 검수가 실패하면 `reviewed` 없이 쓴다.

```bash
npm run cli -- redistill --status        # 남은 출처·실패한 출처·멈춤 여부·최근 실행의 증거
npm run cli -- redistill --limit 10      # 10건만 지금
npm run cli -- redistill 20261014-web-fb1ba805   # 특정 출처만(이미 2판이어도 다시)
```
매일 자동으로 돌리려면 `.env`에 `REDISTILL_PER_RUN=30`처럼 하루 분량을 적는다(05:20). `REDISTILL_MINUTES`(기본 90)분이 지나면 새 출처를 더 시작하지 않는다. 출처와 출처 사이에서만 보므로 하던 출처와 뒤따르는 reflect는 끝까지 간다. 재증류가 도는 동안은 파이프라인 잠금을 쥐므로 새 URL 수집이 그만큼 늦어진다. 시작 전에 knowledge 저장소에 태그를 하나 남겨 두면 언제든 되돌릴 수 있다(`git -C data/knowledge tag pre-distill-v2`).

**원자 노트 제목 검수.** 제목은 검색 결과에서 단독으로 읽히므로 검수자는 근거 구절과 별도로 제목의 적용 범위를 판정한다. 계산 예시의 가정, 특정 실험의 비교 조건, 관찰한 지표와 저자의 해석을 구별한다. 범위를 넘기거나 범위 판정이 빠지면 제목을 고쳐 다시 검수한다. 제목이 ‘상관관계’ 같은 주제명으로 끝나면 대상과 결과를 읽을 수 있는 평서문으로 고친다. 재검수에서도 확인되지 않으면 그 주장을 버린다. 첫 검수에서 문제를 발견한 뒤 수정이나 재검수가 중단되면 해당 출처 처리를 재시도 대상으로 남긴다. 기존 출처를 재증류할 때 새 후보가 전부 검수에서 탈락하면 기존 노트와 링크를 보존한다.

검수 모델이나 프롬프트를 바꾼 뒤에는 원문 4건이 있는 환경에서 아래 명령으로 실제 제목 7개를 하나씩 대조한다. 과장된 제목 3개는 거부하고 한정된 제목 4개는 근거 구절과 함께 통과해야 한다. 결과가 다르면 명령은 실패로 끝난다. 모델을 명시하려면 명령 끝에 프로바이더 이름을 붙인다.

```bash
node --env-file-if-exists=.env scripts/check-claim-titles.mjs
```

## 해설 노트 (D26)
원자 노트는 따로 떼어 다시 쓸 주장이다. 그것만으로는 "이 글이 무엇을 어떤 순서로 말했는가"를 알 수 없다. 그래서 출처마다 **해설 노트**를 하나 둔다. 원문을 다 읽지 않아도 글 전체를 일차적으로 이해할 수 있게 풀어 쓴 노트이고, 원문을 대신하지는 않는다.

```
notes/explainers/<출처 id>.explainer.md      # 이름: <출처 id>.explainer

---
type: explainer
title: "해설: 평가는 실패 읽기에서 시작한다"
sources: [20261201-web-…]                  # 출처 노트 id (원자 노트와 같은 속성)
source: https://example.com/…              # 원문 URL (출처 노트와 같은 속성)
raw: raw/2026/12/20261201-web-….raw.md     # 원문 경로 (출처 노트와 같은 속성)
claims: [실패 유형 분류가 자동 채점보다 먼저다]   # 이 글에서 뽑은 원자 노트 이름
topics: [LLM 평가]                          # 그 노트들이 엮인 주제
tags: [llm-평가]
created: …
processed_by: agy
reviewed: claude                           # 쓰기 전에 줄거리 문장을 원문과 대조한 모델
reflected: true                            # 이 글의 노트가 모두 주제에 엮였는가
explain: 1                                 # 형식 판
---

# 해설: 평가는 실패 읽기에서 시작한다
> AI가 원문을 풀어 쓴 해설입니다. 원문을 대신하지 않습니다. …

## 한눈에 보기        글 전체가 무엇을 말하는가 (2~4문장)
## 글의 흐름          글이 전개되는 순서대로, 대목마다 쉽게 풀어 쓴 설명
## 핵심 개념          글을 이해하는 데 필요한 개념·용어·비유
## 근거와 사례        원문 구절 그대로 + 그 구절이 보여 주는 것
## 시사점             해설자의 해석이면 끝에 (추정)

## 출처               - [[20261201-web-…|글 제목]]
## 원자 노트          - [[실패 유형 분류가 자동 채점보다 먼저다]]
## 주제               - [[LLM 평가]]
## 원문               - [[20261201-web-….raw|원문 보기]] · https://example.com/…
```

- **별도 타입이다.** `type: explainer`. 색인의 `note`는 타입이 없는 파일(AGENTS.md·`self/`)을 받는 자리라 다시 쓰지 않는다. 검색·`list_recent`·웹 UI(`/explainers`, 검색 탭)에서 `explainer`로 고른다.
- **서로 잇는다.** 해설 → 출처·원자 노트·주제·원문은 속성과 본문 링크 둘 다. 반대 방향은 출처 노트의 `explainer` 속성과 `## 해설` 한 줄(`- [[<id>.explainer|해설 노트 보기]]`), 원자 노트의 `출처:` 줄 끝(`출처: [[id|제목]] · 해설: [[<id>.explainer|해설 노트]]`). 주제 지도 파일은 바꾸지 않는다(주제 → 노트 → 해설, 또는 주제의 역링크).
- **연결은 코드가 쓴다.** `## 출처`부터 끝까지는 원자 노트·주제가 바뀔 때마다 다시 쓴다: reflect가 주제에 엮을 때, 재증류로 원자 노트가 바뀔 때, 가볍게 → 깊게로 올릴 때, 빈 주제 지도를 정리할 때. 해설 본문은 원문이 바뀌지 않으므로 그대로다.
- **근거는 코드가 확인한다.** `## 근거와 사례`의 구절이 원문에 없으면 버리고, 하나도 안 남으면 해설을 쓰지 않는다. 숫자가 원문에 없으면 한 번 되돌려 보내고, 그래도 남으면 `verify: 수치 원문 대조 필요`. `verify`도 인용과 링크를 다시 본다.
- **쓰기 전에 검수한다.** 해설을 쓴 모델이 아닌 모델(`LLM_REVIEW_ORDER`)이 한눈에 보기·글의 흐름·핵심 개념의 문장마다 원문이 뒷받침하는지 판정하고, 확인되지 않은 문장은 지운다. 지울 문장이 30%를 넘으면(2문장 이상) 그 해설은 쓰지 않는다. 검수를 못 하면(다른 모델 없음·사용량 제한) 쓰지 않고 다음으로 미룬다: 저장소에는 검수받은 해설만 있다. 시사점과 "(추정)" 문장은 해설자의 해석으로 표시된 채 남는다. `REVIEW_ON_DISTILL=0`이면 검수 없이 쓴다(`reviewed` 없음).
- **증류를 막지 않는다.** 새 글은 증류할 때 해설도 받지만, 해설이 실패해도 원자 노트와 출처 노트는 그대로 쓴다. 해설이 없는 출처는 아래 백필 대상으로 남는다.
- 긴 글은 증류와 같은 구간으로 나눠 흐름·개념·근거를 이어 붙인다(가볍게 등급은 첫 구간만). 못 덮은 분량은 `partial`.

**기존 출처 채우기(백필).** 해설 노트가 없는 출처 노트가 대상이다(최근 것부터). 출처 하나씩 해설 쓰기 → 출처·원자 노트 연결 → verify → 커밋 1개. 실패하면 아무것도 바꾸지 않고 `retry` 전까지 다시 시도하지 않는다. 실행마다 증거(쓴 수, 실패, 버린 인용, 검수에서 지운 문장, 전체 verify 문제 수 전후)를 `STATE_DIR/explain.json`에 남기고 알림으로 보내며, 3건 연속 실패·한 실행의 실패 30% 초과(5건 이상)·verify 문제 증가면 스스로 멈춘다. 웹 UI 운영 화면의 "해설 노트"와 `doctor`에서 본다.

```bash
npm run cli -- explain --status          # 해설 없는 출처·실패·멈춤 여부·최근 실행
npm run cli -- explain --limit 5         # 5건만 지금
npm run cli -- explain 20261202-x-f9e6ba76           # 특정 출처만
npm run cli -- explain --force 20261202-x-f9e6ba76   # 이미 있는 해설을 다시 쓴다
```

매일 자동으로 채우려면 `.env`에 `EXPLAIN_PER_RUN=20`처럼 하루 분량을 적는다(09:00, `EXPLAIN_MINUTES` 기본 45분). 해설을 만들 등급은 `EXPLAIN_TIERS`(기본 `deep,light`, `off`면 끔), 모델은 `LLM_EXPLAIN_ORDER`(비우면 증류와 같음).

## 주장 사이의 관계 (D23)
원자 노트(claim)에 선택 속성 세 개를 둔다. 값은 위키링크 리스트뿐이고 폴더 구조는 바뀌지 않는다.

```yaml
upstream:        # 이 주장보다 인과·순서상 앞서는 주장
  - "[[실패 유형 분류가 개선보다 먼저다]]"
symmetry_pair:   # 대립하거나 보완하는 짝
  - "[[...]]"
contradicts:     # 이 주장이 반박하는 주장
  - "[[...]]"
```

본문에는 `## 관계` 아래 한 줄씩 근거가 붙는다: `- upstream:: [[주장]] — 근거 구절 ([[출처id]])`.

- **한쪽에만 쓴다.** 역관계(downstream 등)는 상대 노트에 쓰지 않는다. 거꾸로 보는 것은 Obsidian의 Breadcrumbs(implied relations)나 Dataview에 맡긴다.
- **제안은 후보일 뿐이다.** 깊게 증류된 글이 주제에 엮이면(03:30 reflect 뒤) 새 주장과 같은 주제의 주장 사이의 관계를 AI가 제안하고, `STATE_DIR/relation-candidates/`에 후보로만 저장한다. 후보에는 출발·도착 주장, 타입, 짧은 라벨, 원문 근거 구절, 출처 id가 들어간다.
- **구절은 코드가 원문과 대조한다.** 줄바꿈·띄어쓰기·강조 기호 차이만 봐준다. 구절이 없는 제안은 버리고, 원문에 없는 구절은 "확인 필요"로 표시한다. 확인 필요 후보는 사람이 원문에서 구절을 복사해 넣어야 승인된다(그 구절도 대조한다).
- **승인은 웹 UI `/ops/relations`에서 사람만 한다**(tailnet 전용, 브라우저 화면에서 온 요청만). 승인하면 파이프라인 잠금 안에서 출발 노트에 쓰고 검증·커밋한다. 다른 단계가 돌고 있으면 다음 단계가 시작할 때 반영된다. 검토 대기 건수는 08:00 일일 알림에 나온다.
- 기존 `## 관련`의 무유형 링크는 그대로 둔다(자동 승격 없음). D23 전에 증류된 글은 제안 대상이 아니다.
- `verify`는 세 속성이 `"[[이름]]"` 리스트인지, 대상이 실제 claim인지 검사한다. MCP에는 관계 후보 도구가 없다.

## 에포트 연결 (D27)
활성 에포트(사람의 비공개 vault `Efforts/`, `type: effort`·`status: active`)마다 의미가 가까운 원자 노트를 웹 UI `/efforts`에서 보여 준다. vault는 읽기만 하고, 결과는 어디에도 저장하지 않는다.

- `.env`의 `VAULT_DIR`에 vault 사본 경로(예: `data/vault`), `VAULT_REMOTE`에 그 git 주소를 넣는다. `serve`가 시작할 때와 30분마다 받아 온다(처음엔 `clone --depth 1`, 이후 `pull --ff-only`). git 저장소가 아닌 폴더는 그대로 읽는다. vault 사본은 백업 대상이 아니다(원본이 따로 있다).
- 에포트 글은 `## 왜 중요한가`·`## 텐션`·`## 열린 질문`·`## 프로브`만 쓴다. 넷을 합쳐 20자가 안 되면 "내용 부족"으로 표시하고 잇지 않는다.
- 잇는 기준: 에포트마다 모든 원자 노트와의 유사도를 그 에포트 자신의 분포로 표준화해 z ≥ 3(`EFFORT_LINK_Z`)인 노트만, 가까운 순으로 7개까지. 에포트 글 길이에 따라 유사도 수준이 달라서 절대값 하나로 자르지 않는다.
- 고리 지표: "최근 7일 원자 노트 중 활성 에포트와 이어진 비율"(전체 비율과 함께). `/efforts`와 `/ops`에 나오고, `doctor`는 활성 에포트 수·내용 부족 수·마지막 동기화만 보인다.
- **vault 글은 이 기기를 떠나지 않는다.** 임베딩은 이 기기의 Ollama(`OLLAMA_URL`이 127.0.0.1·localhost·::1)에만 보내고, 아니면 기능이 꺼진다("로컬 임베딩 아님"). LLM에 넣지 않고, MCP에도 내놓지 않는다(MCP를 부르는 AI 클라이언트에 비공개 vault 글이 나가지 않게 한다).
