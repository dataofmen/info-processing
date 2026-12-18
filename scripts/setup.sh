#!/bin/zsh
# 설치·옮기기 스크립트(macOS). 여러 번 실행해도 안전(멱등).
#   ./scripts/setup.sh                    새로 설치, 또는 이 기기에서 다시 설치
#   ./scripts/setup.sh <백업.tar.gz>      다른 기기의 상태를 가져와 이어서 운영 (npm run cli -- backup 으로 만든 파일)
set -e
cd "$(dirname "$0")/.."
ROOT=$(pwd)

# 운영 기기에서만 실행한다(launchd 등록, knowledge 쓰기·push·알림). 개발용 기기에서는 npm ci 만 한다
grep -Eq '^PIPELINE_ROLE="?production"?[[:space:]]*$' .env 2>/dev/null || {
  cat >&2 <<'MSG'
이 기기는 운영 기기로 표시되어 있지 않아 설치하지 않았습니다.
  운영 기기라면:   [ -f .env ] || { cp .env.example .env; chmod 600 .env; }
                   .env에 PIPELINE_ROLE=production 을 적고 다시 실행
  개발용 기기라면: setup.sh를 실행하지 않습니다. npm ci 만 하면 됩니다 (README "개발용 기기")
MSG
  exit 1
}
BACKUP="$1"
[ -z "$BACKUP" ] || [ -f "$BACKUP" ] || { echo "백업 파일 없음: $BACKUP" >&2; exit 1; }
CLI=(node --env-file-if-exists=.env src/cli.ts)
PLIST=~/Library/LaunchAgents/com.hm.info-pipeline.plist

echo "== 1. 의존성"
command -v node >/dev/null || brew install node
command -v pdftotext >/dev/null || brew install poppler
command -v ollama >/dev/null || brew install ollama
npm ci --no-audit --no-fund

echo "== 2. 로컬 모델 (임베딩·분류)"
(brew services start ollama >/dev/null 2>&1 || true)
sleep 3
ollama pull bge-m3 || echo "  ⚠️ bge-m3 받기 실패 — 의미 검색 없이 전문 검색만 동작"
ollama pull qwen3:14b || echo "  ⚠️ qwen3:14b 받기 실패 — 분류는 다음 프로바이더(agy)가 맡음"

# 복원·초기화 중에 서비스가 대기열을 건드리지 않게 먼저 멈춘다
launchctl bootout gui/$(id -u) "$PLIST" 2>/dev/null || true

if [ -n "$BACKUP" ]; then
  echo "== 3a. 백업에서 복원: $BACKUP"
  "${CLI[@]}" restore "$BACKUP" || {
    echo "  복원하지 않았습니다. 이 기기의 상태를 버리고 덮어쓰려면: npm run cli -- restore \"$BACKUP\" --force" >&2
    [ -f "$PLIST" ] && launchctl bootstrap gui/$(id -u) "$PLIST" 2>/dev/null && echo "  서비스는 다시 켰습니다." >&2
    exit 1
  }
fi

echo "== 3. knowledge 저장소 초기화 (이미 있으면 빠진 기본 파일만 만든다)"
"${CLI[@]}" init
"${CLI[@]}" index || echo "  ⚠️ 색인 실패 — serve 시작 때 다시 만든다"

echo "== 4. 상주 실행(launchd)"
sed -e "s#__ROOT__#$ROOT#g" -e "s#__NODE__#$(command -v node)#g" -e "s#__PATH__#$PATH#g" scripts/com.hm.info-pipeline.plist > "$PLIST"
launchctl bootstrap gui/$(id -u) "$PLIST"
echo "  시작됨. 로그: $ROOT/data/serve.log"

echo "== 5. 점검"
"${CLI[@]}" doctor || true

cat <<'MSG'

== 사람이 할 일 (한 번씩, 위 점검에서 ❌·⚠️ 인 것부터)
 a. 상시 실행 기기라면 절전 끄기: sudo pmset -a sleep 0 disksleep 0 && sudo pmset -a autorestart 1
 b. 자동화 브라우저 로그인:        npm run login   (X 로그인 후 창 닫기. LinkedIn은 -- --linkedin. 로그인은 백업으로 옮겨지지 않음)
 c. .env 채우기:                  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, MCP_PUBLIC_URL (MCP_TOKEN은 웹 UI /ops에서 생성)
    원격 접근(웹 UI):              tailscale serve --bg 4321               (tailnet 전용)
    뮤즈 봇·MCP 연결:              tailscale serve --bg --https=9446 4322  (tailnet 전용, Funnel 아님) → README의 "뮤즈 봇 연결"
 d. GitHub 비공개 저장소 연결(선택): scripts/connect-github.sh
 e. CLI 로그인 확인:              agy / codex / claude 를 한 번씩 실행해 로그인
 다 채운 뒤: launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline && npm run cli -- doctor
MSG
