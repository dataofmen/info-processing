#!/bin/zsh
# 운영 기기에서 main의 새 코드를 반영한다. 여러 번 실행해도 안전(멱등).
#   ./scripts/deploy.sh
# 순서: 운영 기기·작업 폴더 확인 → main의 CI 통과 확인 → 실행 중인 단계 확인 → pull → (의존성이 바뀌었으면) npm ci → 재시작 → 응답 확인 → doctor
# 확인에서 걸리면 아무것도 바꾸지 않고 멈춘다.
set -e
cd "$(dirname "$0")/.."
TARGET=gui/$(id -u)/com.hm.info-pipeline
CLI=(node --env-file-if-exists=.env src/cli.ts)
die() { echo "❌ $*" >&2; exit 1; }
short() { git rev-parse --short "$1"; }

echo "== 1. 운영 기기·작업 폴더"
grep -Eq '^PIPELINE_ROLE="?production"?[[:space:]]*$' .env 2>/dev/null || die "운영 기기가 아닙니다(.env에 PIPELINE_ROLE=production 없음). 개발용 기기에는 반영할 서비스가 없습니다."
launchctl print "$TARGET" >/dev/null 2>&1 || die "서비스가 등록되어 있지 않습니다. 처음 설치는 ./scripts/setup.sh"
BRANCH=$(git rev-parse --abbrev-ref HEAD)
[ "$BRANCH" = main ] || die "main 브랜치가 아닙니다($BRANCH). 운영본은 main만 씁니다."
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "커밋 안 된 수정이 있습니다. 운영본은 손으로 고치지 않습니다(git status)."
git fetch --quiet origin main
OLD=$(git rev-parse HEAD)
NEW=$(git rev-parse origin/main)
if [ "$OLD" = "$NEW" ]; then
  echo "  이미 최신입니다($(short HEAD)). 점검만 합니다."
  "${CLI[@]}" doctor
  exit
fi
git merge-base --is-ancestor "$OLD" "$NEW" || die "운영본에 origin/main에 없는 커밋이 있습니다(git log origin/main..HEAD)."

echo "== 2. CI ($(short "$NEW"))"
RUNS=$(gh run list --commit "$NEW" --workflow test --json status,conclusion --jq '.[] | "\(.status)/\(.conclusion)"') || die "CI 결과를 읽지 못했습니다(gh auth status, 네트워크 확인)."
[ -n "$RUNS" ] || die "이 커밋의 CI 실행이 아직 없습니다. 잠시 뒤 다시 실행하세요."
if echo "$RUNS" | grep -qv '^completed/success$'; then die "CI가 아직 돌고 있거나 실패했습니다: $(echo "$RUNS" | tr '\n' ' ')"; fi
echo "  통과"

echo "== 3. 실행 중인 단계"
INFO=("${(@f)$(node --env-file-if-exists=.env --input-type=module -e "import { config } from './src/config.ts'; console.log(config.stateDir); console.log(config.webPort)")}")
LOCK="$INFO[1]/pipeline.lock"
PORT=$INFO[2]
# 재시작해도 끊긴 단계는 다시 처리되지만, 쓴 LLM 한도는 돌아오지 않는다
if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then die "지금 단계가 실행 중입니다(수집·증류·reflect·백업). 끝난 뒤 다시 실행하세요(tail -f data/serve.log)."; fi
echo "  없음"

echo "== 4. 반영: $(short "$OLD") → $(short "$NEW")"
git log --oneline --no-merges "$OLD..$NEW" | sed 's/^/  /'
git merge --quiet --ff-only "$NEW"
# 서비스가 떠 있는 동안 node_modules를 비우지 않도록, 잠금 파일이 바뀐 때만 다시 설치한다
if git diff --quiet "$OLD" "$NEW" -- package-lock.json; then echo "  의존성 변화 없음(npm ci 생략)"; else npm ci --no-audit --no-fund; fi
git diff --quiet "$OLD" "$NEW" -- scripts/com.hm.info-pipeline.plist || echo "  ⚠️ 서비스 정의(plist)가 바뀌었습니다. 이 스크립트가 끝난 뒤 ./scripts/setup.sh 를 다시 실행하세요."

echo "== 5. 재시작"
launchctl kickstart -k "$TARGET"
UP=
for i in {1..30}; do
  sleep 2
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/"; then UP=1; break; fi
done
if [ -z "$UP" ]; then
  tail -5 data/serve.log >&2 || true
  die "서비스가 60초 안에 응답하지 않습니다(위는 data/serve.log 끝). 이전 코드로 되돌리려면: git reset --hard $(short "$OLD") && npm ci && launchctl kickstart -k $TARGET"
fi
echo "  웹 UI 응답 확인(:$PORT)"

echo "== 6. 점검"
"${CLI[@]}" doctor
echo "✅ 반영 완료: $(short HEAD)"
