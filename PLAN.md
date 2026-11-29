# Info Processing — 계획 (v1, 2026-09-29)

## 한 줄
어느 기기에서든 Grok에게 URL을 주며 저장해 달라고 하면(MCP 커넥터), 맥미니가 원문을 그대로 저장하고 AI가 증류해 주제별 지식으로 엮는다. 사람은 웹 UI로, AI는 MCP로 꺼내 쓴다.

## 해결하려는 실패 3가지
| 실패 원인 | 해법 |
|---|---|
| 1. 기기·환경에 구속 | 기기에서 하는 일은 "Grok에게 URL 주기" 하나. 나머지는 맥미니가 한다. |
| 2. 원문 클리핑 품질 | Obsidian Web Clipper의 추출 엔진 Defuddle을 맥미니의 로그인된 브라우저(Playwright)에서 실행. |
| 3. 로컬 프로그램·저장소 구속 | 정본은 GitHub의 plain Markdown. DB·UI는 파생물이라 지워도 재색인으로 복원. |

## 결정 기록
| # | 결정 | 이유 |
|---|---|---|
| D1 | 공개 웹 글·PDF만 넣는다. 사내 정보 금지 | 보안 경계. 외부 모델 사용 가능 조건 |
| D2 | 정본 = GitHub 비공개 `knowledge` 저장소. Obsidian은 선택 뷰어 | 기기 독립 |
| D3 | git 쓰기 주체는 맥미니 파이프라인 하나 | 충돌 원천 차단 |
| D4 | ~~진입점 = 텔레그램 봇(URL·파일·`!`·메모)~~ → D19로 대체 | 설치·동기화 불필요 |
| D5 | 추출 = Playwright(자동화 전용 Chrome 프로필, 본인 계정 로그인) + Defuddle. **Threads는 로그인 없이 공개 글만**(2026-10-02: 맥미니에서 로그인 실패, 비로그인으로 실제 글 추출 확인) | 로그인 필요한 글도 원문 그대로 |
| D6 | 3층 구조: `raw/`(불변) → `notes/`(출처·원자 노트) → `topics/`(MOC, 자동 갱신) | 증류 + 연결 |
| D7 | 증류 방법론 = arscontexta의 6R(reduce/reflect/reweave/verify). **플러그인 자체는 실행하지 않고 방법론을 코드로 구현**(2026-09-29 정정). LLM은 JSON만 반환, 파일 쓰기·검증은 코드 | 플러그인은 대화형 세션 전제라 무인 실행·다중 프로바이더와 맞지 않음. 모델이 파일을 직접 못 건드리게 해 안정성 확보 |
| D8 | 단계별 실행 주체 분리(아래 표). 한도 오류는 실패가 아니라 대기 | 사용량 제한 회피 |
| D9 | 3등급 분류: 깊게(~20%)/가볍게(~50%)/보관만(~30%). `!`는 강제 깊게 | 하루 30~40건 규모 |
| D10 | 관심사 프로필은 클립 200건 시점에 AI가 제안 | 처음엔 일반 기준 |
| D11 | 이미지: 원본은 `assets-YYYY`(GitHub) + 맥미니, 문서엔 Imgur URL(OAuth 계정 업로드), `ops/image-map.json`으로 교체 가능 | 어디서나 표시 + 이탈 가능 |
| D12 | 파생 색인 `index.db`(SQLite, FTS5 trigram + 링크 + 임베딩)가 MCP·웹 UI를 함께 받침 | DB 허용, 재생성 가능 |
| D13 | 웹 UI = 읽기 전용 자체 앱(노트·역링크·로컬 그래프·MOC·검색·운영 화면). 언제든 Quartz로 교체 가능 | 단일 작성자 원칙, 의미 검색·운영 화면 필요 |
| D14 | MCP 1차부터. 쓰기 도구는 `ops/` 대기열에만 넣는다. 접근은 Tailscale 전용 | 확장성, 두 번째 작성자 방지 |
| D15 | ~~텔레그램 질의응답은 2차~~ → D19로 해소(Grok 대화에서 검색·질의) | 봇 단순화 |
| D14a | (2026-10-13) MCP 접근을 ChatGPT 한 곳에 한해 넓힌다: OpenAI Secure MCP Tunnel이 맥미니에서 MCP를 stdio로 띄워 중계. 공개 포트 없음, 이 경로는 토큰 없음(기기 내부 연결) | ChatGPT는 tailnet에 접근 불가·Bearer 토큰 미지원. 데이터는 공개 웹 글이라 D1 경계 안 |
| D16 | 노트·주제는 한국어, 원문·인용은 원어, 용어집 `self/glossary.md` | 표기 일관성 |
| D17 | 언어 TypeScript 하나(Node ≥22.13, 타입 스트리핑), `pipeline` 저장소는 `knowledge`와 분리 | Defuddle·Playwright·MCP SDK 모두 TS |
| D18 | (2026-11-27) 기기에 묶이지 않게: git 밖 상태는 `STATE_DIR` 한 곳, `backup`/`restore`로 파일 하나에 옮기고 `doctor`로 점검. 끊긴 단계의 미커밋 파일은 다음 단계가 되돌린다 | 맥미니 교체·재설치·재부팅 때 손으로 복구하지 않기 위해 |
| D19 | (2026-11-28) 진입점 = **Grok 커스텀 커넥터(MCP)**. 텔레그램 봇은 없앤다. Grok 대화에서 URL을 주면 `capture_url`(메모·깊게 포함)로 대기열에 넣는다. 파일(PDF·Web Clipper)은 웹 UI 업로드(tailnet 전용), 알림은 ntfy | 수집과 검색·질의를 한 대화에서. 봇 코드·토큰 관리 제거 |
| D14b | (2026-11-28) D14를 넓힌다: MCP(HTTP)만 **Tailscale Funnel(:8443)로 공개 인터넷**에 연다(Grok 서버는 사설 주소 거부). 웹 UI는 tailnet 전용 유지. 조건: `MCP_TOKEN` 필수(없으면 전부 거부, Bearer 또는 `/mcp/<token>` — 주소 토큰은 D22에서 기본 끔), 수집 URL은 공개 `http(s)`만(로컬 파일·내부망·tailnet 거부, DNS·리다이렉트 뒤 재확인), 웹 UI 마크다운의 HTML·위험 스킴 무력화 | 공개 엔드포인트가 되면 프롬프트 인젝션으로 `.env`·내부 서비스·로그인 세션 페이지를 수집시키는 경로가 생긴다 |
| D20 | (2026-11-28) 목표를 PIM에서 **PKM**으로 재정의한다(아래 "PKM 원칙"). **지식(아틀라스)은 사람이 쓴다.** 사람 영역은 별도 비공개 vault `obsidian-2026`(캘린더=`Daily/`, `Efforts/`, `Atlas/`)이고, 파이프라인은 vault를 읽기만 한다. `knowledge`의 원문·출처·원자 노트·주제 지도는 **재료**로 남긴다. 자동 주제 지도 갱신(reflect)은 유지한다(2026-11-29 결정) | 수집가의 오류와 "생각의 자동화"를 피하고 통찰이 생기는 시스템으로. D1(공개 웹만)은 `knowledge`에 그대로 두고 개인 성찰은 vault로 분리 |
| D21 | (2026-11-29) 운영 기기는 `.env`의 `PIPELINE_ROLE=production`으로 표시한다. 표시가 없으면 `serve`·`setup.sh`·`deploy.sh`가 실행을 거부한다. 코드 반영은 운영 기기에서 `scripts/deploy.sh`(CI 통과·실행 중인 단계 확인 뒤 pull·재시작·점검) | D3(쓰는 기기는 하나)을 사람의 주의가 아니라 코드로 지킨다. 반영 단계를 빠뜨리거나 CI가 실패한 커밋을 올리지 않게 |
| D22 | (2026-11-30) 공개 MCP를 줄인다: ① 대화 지식 **승인·거절은 MCP에서 뺀다**. 웹 UI(`/ops/candidates`, tailnet 전용)에서 사람만 한다 ② 주소 끝 토큰(`/mcp/<token>`)은 기본 끔(`MCP_PATH_TOKEN=1`일 때만) ③ 토큰 생성 시각을 기록하고 180일이 지나면 `doctor`가 교체를 권한다 ④ `serve`가 30분마다 Funnel 상태를 보고(MCP 공개·웹 UI 비공개) 바뀌면 알린다. 고치지는 않는다 | MCP를 부르는 쪽은 AI라 프롬프트 인젝션으로 스스로 제안·승인할 수 있다(D20 "지식은 사람이 쓴다"). 2026-11-29 다른 작업이 `tailscale serve`를 바꾸다 MCP Funnel이 꺼졌는데 서버가 멀쩡해 아무도 몰랐다 |

## PKM 원칙 (D20)
판단 기준은 "이 기능이 사람의 생각을 대신하는가, 통찰과 행동을 일으키는가"다.
- **통행지 고리**(통찰 → 행동 → 지식, 행동의 회고와 지식을 렌즈 삼아 보기가 다시 통찰로): 통찰이 생기지 않으면 고리가 돌지 않는 것이다.
- **ACE**: 캘린더(시간 축, 데일리 노트의 조각·열린 질문), 에포츠(중요도 축, 진행 중인 관심사의 이유·텐션·프로브), 아틀라스(공간 축, 개념의 핵심 주장·열린 질문·모순·맥락 있는 링크). 지식화는 캘린더 → 에포트 → 아틀라스, 실천은 그 반대. 활성 에포트와 이어진 것만 지식이 된다.
- **3C 통찰 경로**(게리 클라인): 연결, 모순, 교정(암묵적 가정 의심). AI에게는 "생각해 본 적 없을 법한 것 5개를 이유와 함께"처럼 사람을 생각하게 만드는 질문을 한다.
- **증강, 자동화 아님**(엥겔바트): AI는 외재적 부하를 덜고 사람이 더 잘 생각하게 돕는다. 결과를 사람 영역에 자동으로 쓰지 않는다.

다음 작업 후보(사람 노트가 생긴 뒤 순서대로): 수집을 활성 에포트에 묶기 → 3C 증강 도구(연결부터, 결과는 저장하지 않음) → 주간 회고 재료 → 지표를 수집 성공률에서 고리 지표(에포트 연결 비율·프로브·사람이 고친 아틀라스)로.

## 실행 주체
| 작업 | 1순위 | 대체 |
|---|---|---|
| 캡처·변환·검증·색인 | 스크립트 | — |
| 임베딩 | 로컬 Ollama(bge-m3 등) | — |
| 분류 | 로컬 LLM(PoC) | Antigravity(agy) |
| reduce | Antigravity(agy) | Codex → Claude |
| reflect / reweave | Claude(증분, reweave 1회 10개 상한) | 한도 풀릴 때까지 대기 |

## 흐름
```
Grok(MCP)·웹 URL ─▶ ops/queue ─▶ capture(Playwright+Defuddle) ─▶ raw/ + assets + Imgur ─▶ git
                                   ▼
                         triage ─▶ reduce ─▶ verify ─▶ git       (하루 3회)
                                   ▼
                         reflect/reweave(Claude) ─▶ verify ─▶ git (새벽 1회)
                                   ▼
                         indexer ─▶ index.db ─▶ MCP 서버 · 웹 UI (Tailscale)
```

## 저장소 구조 (`knowledge/`)
```
AGENTS.md            에이전트 입구: 구조·읽는 순서
self/                관심사 프로필, 용어집, 방법론
raw/YYYY/MM/<id>.md  원문(불변)
notes/sources/<id>.md   출처 노트(요약·인용·등급)
notes/<slug>.md      원자 노트(주장 한 문장 제목, 출처 링크 필수)
topics/<slug>.md     MOC(주제 지도)
ops/image-map.json   이미지 대응표
```

## 안정성 규칙
- 대기열은 맥미니 로컬 `data/queue/*.json`(knowledge 저장소 밖, 2026-09-29 정정). 상태 `queued → captured → triaged → reduced → reflected` / `failed` / `waiting`(한도). 멱등·재시작 가능.
- 파이프라인 전역 잠금 1개. 단계마다 verify 통과 후에만 commit, 실패 시 되돌림.
- `raw/`는 쓰기 금지(검증기가 수정 감지 시 차단).
- 일일 상태 알림(아무 일 없어도), 주간 주제 변경 요약.
- 비밀값은 키체인/`.env`만. commit 전 비밀값 검사.

## 예외 기본값
중복 URL은 정규화로 판정 · X 본인 스레드는 한 문서 · LinkedIn 접힌 본문 펼침(실패 시 부분 저장) · 동영상은 링크 · 원문 삭제돼도 보존 · 추출 실패 1회 재시도 후 수동 Web Clipper 파일 → 웹 UI 파일 수집 · 큰 PDF(50MB 초과)는 URL · 내부 주소 URL은 거부(재시도 없음).

## 단계와 합격 기준
| 단계 | 합격 기준 |
|---|---|
| 0 PoC | 플랫폼별 원문 충실도 90%↑, Antigravity 헤드리스, FTS5 trigram(✅ 2026-09-29 확인), 임베딩, 분류 일치율, Imgur OAuth |
| 1 캡처 | 2주 연속 URL 유실 0, 자동 성공률 95%↑ |
| 2 색인+MCP | 노트북 Claude Code에서 MCP 검색, DB 삭제→재색인 복원 시연 |
| 3 분류+reduce | verify 100%, 1주 Claude 한도 미도달 |
| 4 reflect | 주제 문장 출처 누락 0, 200건 시점 프로필 제안 |
| 5 웹 UI | 아이폰 검색→노트→원문→이미지 막힘없음 |

"2주 연속" 등 운영 기준은 신뢰 기준이다. 코드는 전 단계를 얇게 먼저 만든다(2026-09-29 결정).

## 사람이 해야 하는 일 (맥미니)
1. ntfy 토픽·액세스 토큰 → 맥미니 `.env`에만. Tailscale Funnel 켜고 Grok 커스텀 커넥터 등록(README "Grok 연결").
2. 자동화 전용 Chrome 프로필로 X·LinkedIn·Threads 로그인 (`npm run login`).
3. GitHub `knowledge`, `assets-2026` 비공개 저장소 생성 승인.
4. Imgur OAuth 1회 승인.
5. Tailscale 로그인(맥미니·아이폰·노트북).
6. (선택) arscontexta setup으로 `self/` 관심사·방법론 초안 받기 — 파이프라인 동작에는 필요 없음.

## 2026-09-29 구현 현황
| 항목 | 상태 |
|---|---|
| 전 단계 코드(캡처·분류·reduce·reflect/reweave·verify·색인·MCP·웹 UI·봇·일정) | 작성, 노트북에서 end-to-end 1회 통과 |
| PoC ② agy 헤드리스 | ✅ (`agy -p`, 분류·reduce 실제 수행) |
| PoC ③ FTS5 trigram 한국어 | ✅ |
| 대체 순서(agy 기본 경로) | ✅ |
| DB 삭제 → 재색인 복원 | ✅ |
| MCP stdio·HTTP 도구 9개 | ✅ |
| PoC ① 플랫폼 충실도 | Threads ✅ 비로그인 실제 글 추출 확인(2026-10-02, 이전 이상 사례는 존재하지 않는 테스트 URL 때문). X·LinkedIn ❌ 로그인 상태 수집 미검증 — 맥미니에서 |
| PoC ④ 로컬 임베딩 / ⑤ 로컬 분류 일치율 | ❌ 미검증(이 노트북에 Ollama 없음) |
| PoC ⑥ Imgur OAuth | ✅ 맥미니에서 연결·업로드 확인(2026-10-02, 사용자 보고). Imgur가 WebP를 받지 않아 업로드만 PNG로 변환 |
| Codex CLI | ❌ 미설치 기기에서 테스트 |
| assets-YYYY 연 1GB 자동 분할 | 미구현(2차) |

## PDF 원칙 (참고: LLM Wiki for Scientists 1부 4장, 2026-09-29 반영)
| 원칙 | 구현 |
|---|---|
| 정본 PDF는 복사 후 고치지 않는다 | `assets/…/source.pdf` 불변, `raw/` 불변 ✅ |
| 추출기는 두 단 순서를 섞고 표·수식·위첨자를 잃는다 | `pdftotext` 읽기 순서 모드(-layout 제거) ✅, 쪽 표시 `<!-- p.N -->` ✅ |
| 어떤 도구로 언제 어떤 인자로 추출했는지 기록 | raw frontmatter `extract_log`(tool·version·args·at·pages) ✅ |
| 결론을 좌우하는 수치·부호·표 비교군은 원문과 대조 | 해당 원자 노트에 `verify: 수치 원문 대조 필요` + 경고 줄, 본문에 (p.N) ✅ |
| DOI | 본문에서 추출해 frontmatter `doi` ✅ |
| 저자-연도-제목 토큰 stem | 2차: 출처 노트에 `stem` 필드(LLM 제안 → 검증) |
| 프리프린트 vs 출판본 정본 판단, 교체 시 stem 유지 | 2차: DOI로 출판본 조회, 교체는 새 raw + 출처 노트 링크 교체 |
| 보충 자료는 저자가 직접 쓴 문장이 있는 것만 | 2차: 웹 UI로 여러 파일을 올릴 때 규칙 적용 |
| 스캔 PDF | `pdftotext:empty` 표시 → 2차: Gemini로 변환 |

- ✅ 3일 운영 품질 대시보드: 수집 성공률·부분 저장률·플랫폼별 실패/보류·provider·검증 문제·자동 진단
- ✅ 일일 상태 알림(2026-11-28부터 ntfy): 08:00 최근 3일 품질 요약 포함
