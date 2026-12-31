import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const env = process.env;
const p = (v: string | undefined, d: string) => path.resolve(root, v || d);
const list = (v: string | undefined, d: string) => (v || d).split(',').map((s) => s.trim()).filter(Boolean);

const stateDir = p(env.STATE_DIR, 'data');
const defaultReduce = 'agy,claude';

export const config = {
  root,
  /** 'production'이면 운영 기기. 그 밖에는 serve·setup.sh·deploy.sh가 실행을 거부한다(운영 서비스를 다른 기기에서 실수로 띄우지 않게) */
  role: env.PIPELINE_ROLE || '',
  /** git에 없는 운영 상태(대기열·잠금·일정·업로드·대화 후보·관계 후보·재증류·해설 기록). backup/restore 대상 */
  stateDir,
  uploadsDir: path.join(stateDir, 'uploads'),
  knowledgeDir: p(env.KNOWLEDGE_DIR, 'data/knowledge'),
  assetsDir: p(env.ASSETS_DIR, 'data/assets'),
  browserProfile: p(env.BROWSER_PROFILE, 'data/browser-profile'),
  indexDb: p(env.INDEX_DB, 'data/index.db'),
  queueDir: p(env.QUEUE_DIR, path.join(stateDir, 'queue')),
  /** 매일 자동 백업을 둘 곳. 다른 기기로 동기화되는 폴더(iCloud Drive 등)를 가리키면 기기를 잃어도 남는다 */
  backupDir: p(env.BACKUP_DIR, path.join(stateDir, 'backups')),
  backupKeep: Math.max(1, Number(env.BACKUP_KEEP || 14)),
  host: env.HOST || '127.0.0.1',
  webPort: Number(env.WEB_PORT || 4321),
  mcpPort: Number(env.MCP_PORT || 4322),
  mcpToken: env.MCP_TOKEN || '',
  /** 웹 UI에서 토큰을 만든 시각(ISO). 오래되면 doctor가 교체를 권한다 */
  mcpTokenSetAt: env.MCP_TOKEN_SET_AT || '',
  /** 1이면 주소 끝 토큰(/mcp/<token>)도 받는다. 기본은 끔: 주소에 든 토큰은 기록·화면에 남기 쉽다. 헤더를 못 보내는 커넥터만 켠다 */
  mcpPathToken: env.MCP_PATH_TOKEN === '1',
  /** 0이면 MCP capture_url이 대기열에 넣지 않고 거부한다(AI의 자동 수집 차단). 사람이 쓰는 텔레그램·단축어·웹 수집은 그대로다 */
  mcpCapture: env.MCP_CAPTURE !== '0',
  mcpPublicUrl: env.MCP_PUBLIC_URL || '',
  /** 알림에 넣을 웹 UI 주소(예: https://<기기>.ts.net:4321). tailnet 안에서만 열린다. 비면 알림에 링크를 넣지 않는다 */
  webUrl: /^https?:\/\//.test(env.WEB_URL || '') ? (env.WEB_URL as string).replace(/\/+$/, '') : '',
  telegram: {
    apiUrl: (env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/+$/, ''),
    botToken: env.TELEGRAM_BOT_TOKEN || '',
    chatId: env.TELEGRAM_CHAT_ID || '',
    inbound: env.TELEGRAM_INBOUND !== '0',
  },
  imgur: {
    clientId: env.IMGUR_CLIENT_ID || '',
    clientSecret: env.IMGUR_CLIENT_SECRET || '',
    refreshToken: env.IMGUR_REFRESH_TOKEN || '',
  },
  gitPush: env.GIT_PUSH === '1',
  /** 사람의 비공개 vault(D20·D27). 읽기만 한다. dir이 비면 에포트 연결이 꺼진다. remote가 있으면 serve가 이 git 주소에서 받아 온다 */
  vault: {
    dir: env.VAULT_DIR ? path.resolve(root, env.VAULT_DIR) : '',
    remote: env.VAULT_REMOTE || '',
  },
  llm: {
    triage: list(env.LLM_TRIAGE_ORDER, 'agy,claude'),
    reduce: list(env.LLM_REDUCE_ORDER, defaultReduce),
    reflect: list(env.LLM_REFLECT_ORDER, 'claude,agy:gemini-4-neon-medium'),
    /** 관계 제안. 따로 정하지 않으면 증류(reduce)와 같은 순서 */
    relate: list(env.LLM_RELATE_ORDER || env.LLM_REDUCE_ORDER, defaultReduce),
    /** 기존 노트 재증류. 따로 정하지 않으면 증류(reduce)와 같은 순서 */
    redistill: list(env.LLM_REDISTILL_ORDER || env.LLM_REDUCE_ORDER, defaultReduce),
    /** 해설 노트(D26). 따로 정하지 않으면 증류(reduce)와 같은 순서 */
    explain: list(env.LLM_EXPLAIN_ORDER || env.LLM_REDUCE_ORDER, defaultReduce),
    /** 읽어 보고 고치기(D32). 증류와 같은 작은 모델로 고치면 나아지지 않아(2026-12-31 측정) 한 단계 큰 모델을 쓴다 */
    polish: list(env.LLM_POLISH_ORDER, 'agy:gemini-4-neon-medium'),
    /** 노트 검수(D25). 증류한 모델과 다른 모델이 맡도록 순서를 따로 둔다 */
    audit: list(env.LLM_AUDIT_ORDER, 'agy:gemini-4-neon-medium,claude:opus,claude'),
    /** 증류 직후의 전수 검수(D25): 모든 노트의 제목·본문 문장을 원문과 대조한다 */
    review: list(env.LLM_REVIEW_ORDER, 'claude,agy:gemini-4-neon-medium'),
  },
  agy: {
    model: env.AGY_MODEL || 'gemini-4-hydrogen-low',
    timeoutMs: Math.max(1000, Math.floor(Number(env.AGY_TIMEOUT_MS) || 90000)),
  },
  claude: {
    model: env.CLAUDE_MODEL || 'sonnet',
    timeoutMs: Math.max(1000, Math.floor(Number(env.CLAUDE_TIMEOUT_MS) || 360000)),
  },
  ollama: {
    url: env.OLLAMA_URL || 'http://127.0.0.1:11434',
    chatModel: env.OLLAMA_CHAT_MODEL || 'qwen3:14b',
    embedModel: env.OLLAMA_EMBED_MODEL || 'bge-m3',
  },
  log: {
    maxBytes: Math.max(64 * 1024, Math.floor(Number(env.LOG_MAX_BYTES) || 5 * 1024 * 1024)),
    keep: Math.max(1, Math.floor(Number(env.LOG_KEEP) || 3)),
  },
  limits: {
    /** 글 하나를 여는 시간과 그 글의 이미지를 받는 시간의 상한(각각) */
    captureMs: Number(process.env.CAPTURE_TIMEOUT_MS || 300_000),
    reducePerRun: 15,
    reflectNotesPerRun: 40,
    reweavePerRun: 10,
    /** 예전 방식으로 쓴 주제 개요를 reflect 한 번에 몇 개까지 다시 쓸지. 0이면 새 노트가 들어온 주제만 다시 쓴다 */
    overviewPerRun: Math.max(0, Number(env.OVERVIEW_PER_RUN) || 0),
    rawCharsForLlm: 40000,
    /** 긴 글을 나눠 증류할 때의 최대 구간 수(구간 하나가 rawCharsForLlm). 넘는 뒷부분은 증류하지 않고 출처 노트에 표시한다 */
    reduceChunks: 4,
    /** 일정으로 하루에 재증류할 출처 수. 0이면 일정으로는 돌리지 않는다(명령으로만) */
    redistillPerRun: Math.max(0, Number(env.REDISTILL_PER_RUN || 0)),
    /** 재증류 한 번이 잠금을 쥐는 최대 시간(분). 넘으면 남은 출처는 다음 실행으로 미룬다 */
    redistillMinutes: Math.max(1, Number(env.REDISTILL_MINUTES || 90)),
    /** 재증류 한 번마다 검수할 출처 수(0이면 검수하지 않는다) */
    auditPerRun: Math.max(0, Number(env.AUDIT_PER_RUN ?? 3)),
    /** 증류한 노트를 쓰기 전에 다른 모델에게 문장마다 검수받고, 지적된 문장은 고치거나 지운다(REVIEW_ON_DISTILL=0이면 끔) */
    reviewOnDistill: env.REVIEW_ON_DISTILL !== '0',
    /** 다 쓴 노트를 처음 보는 독자의 눈으로 다시 읽고 막히는 문장을 고친다(POLISH_ON_DISTILL=0이면 끔) */
    polishOnDistill: env.POLISH_ON_DISTILL !== '0',
    /** 이보다 긴 글은 검수 대상으로 고르지 않는다(검수 모델에 원문 전체를 주므로) */
    auditMaxChars: 60000,
    /** 검수한 문장 가운데 원문이 뒷받침하지 않는 비율이 이를 넘으면 재증류를 멈춘다(검수 문장이 auditMinSentences개 이상일 때) */
    auditHaltRate: 0.2,
    auditMinSentences: 8,
    /** 해설 노트(D26)를 만드는 등급. deep·light 가운데 고른다(EXPLAIN_TIERS=off면 만들지 않는다) */
    explainTiers: list(env.EXPLAIN_TIERS, 'deep,light').filter((t) => t === 'deep' || t === 'light'),
    /** 일정으로 하루에 해설 노트를 채울 기존 출처 수. 0이면 일정으로는 돌리지 않는다(명령으로만) */
    explainPerRun: Math.max(0, Number(env.EXPLAIN_PER_RUN) || 0),
    /** 해설 채우기 한 번이 잠금을 쥐는 최대 시간(분) */
    explainMinutes: Math.max(1, Number(env.EXPLAIN_MINUTES || 45)),
    /** 검수에서 지워야 할 문장이 이 비율을 넘으면(2문장 이상) 그 해설은 쓰지 않는다 */
    explainMaxCutRate: 0.3,
    /** 에포트 연결(D27): 에포트마다 모든 원자 노트와의 유사도 분포에서 이 z 점수 이상인 노트만 잇는다 */
    effortLinkZ: Number(env.EFFORT_LINK_Z) > 0 ? Number(env.EFFORT_LINK_Z) : 3,
    relatePerRun: 10,
    relateTargets: 120,
  },
};

export const kpath = (...parts: string[]) => path.join(config.knowledgeDir, ...parts);
