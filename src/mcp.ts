import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.ts';
import * as Q from './queue.ts';
import * as S from './query.ts';
import * as C from './conversation-knowledge.ts';
import { listenFailure, log } from './util.ts';
import { notify } from './notify.ts';

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });

// ChatGPT 등은 readOnlyHint 없는 도구를 쓰기로 보고 호출마다 확인을 묻는다. 쓰기 도구도 대기열에 넣기만 하므로 파괴적이지 않다.
const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const GUIDE = `개인 지식 저장소(knowledge). 공개 웹 글·PDF를 원문(raw) → 출처 노트(source) → 원자 노트(claim) → 주제 지도(topic)로 증류한다.
글 하나를 통째로 이해할 때는 해설 노트(explainer, 이름은 "<출처 id>.explainer")를 본다: 글의 줄거리·구조·핵심 개념을 풀어 쓴 노트이고, 그 글의 출처·원자 노트·주제·원문으로 가는 링크가 있다.
읽는 순서: list_topics → get_note(주제) → 주제의 [[노트]] → 글 전체의 맥락은 get_note("<출처 id>.explainer") → 근거가 필요하면 get_source(원문).
답할 때는 노트 이름과 원문 URL을 근거로 함께 밝힌다. 원자 노트와 해설 노트는 AI가 쓴 것이므로 중요한 주장은 원문으로 확인한다.
수집: 사용자가 URL을 주며 저장·수집·클리핑을 요청하면 capture_url을 호출한다. URL 말고 덧붙인 말은 memo로, "깊게"·"!"·"자세히"는 deep=true로 넘긴다. 공개 웹 글·PDF만 받는다.`;

const CAPTURE_OFF = 'MCP 수집이 꺼져 있습니다(MCP_CAPTURE=0). 저장하지 않았습니다. 다시 시도하거나 다른 경로로 넣지 마세요. 필요한 글은 사용자가 텔레그램·단축어·웹 UI로 직접 넣습니다.';

/** search·list_recent에서 고를 수 있는 문서 종류 */
export const DOC_TYPES = ['topic', 'claim', 'explainer', 'source', 'conversation', 'raw'] as const;

/** get_note·get_source가 한 번에 돌려주는 본문 글자 수의 기본값. 넘으면 truncated·next_offset으로 알린다 */
const BODY_CHARS = 30_000;
const partArgs = { offset: z.number().int().min(0).optional(), max_chars: z.number().int().min(1).max(200_000).optional() };
const PART_NOTE = `본문은 한 번에 기본 ${BODY_CHARS.toLocaleString('en-US')}자까지만 준다(max_chars로 200,000자까지). truncated가 true면 뒤가 더 있으니 next_offset 값을 offset에 넣어 이어 읽는다. 전체 길이는 total_chars`;

/** MCP로 내보내는 도구 전부. 운영 화면 표시와 테스트가 이 목록을 쓴다 */
export const TOOL_NAMES = ['search', 'get_note', 'get_source', 'list_topics', 'get_backlinks', 'list_recent', 'capture_url', 'promote', 'propose_conversation_knowledge', 'list_knowledge_candidates', 'get_knowledge_candidate', 'status'] as const;

export function buildServer() {
  const s = new McpServer({ name: 'info-knowledge', version: '0.1.0' }, { instructions: config.mcpCapture ? GUIDE : `${GUIDE}\n지금은 ${CAPTURE_OFF}` });

  s.registerTool(
    'search',
    { annotations: READ,
      description: '지식 저장소 검색(전문 + 의미 검색 융합). 한국어·영어 모두 가능. types로 좁히기: topic, claim, explainer(해설 노트), source, conversation(사용자가 승인한 대화 지식), raw. 결과의 relevance가 모두 "낮음"이면 저장소에 그 주제가 없을 가능성이 크다(sim은 질문과의 의미 유사도). 의미 검색을 쓰지 못했으면 결과 뒤에 안내가 붙는다',
      inputSchema: { query: z.string().max(1000), types: z.array(z.enum(DOC_TYPES)).optional(), limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ query, types, limit }) => {
      const { hits, notice } = await S.searchWithNotice(query, { types, limit });
      const r = text(hits);
      if (notice) r.content.push(...text(`안내: ${notice}`).content); // 첫 항목의 JSON 배열 형식은 그대로 둔다
      return r;
    },
  );

  s.registerTool(
    'get_note',
    { annotations: READ, description: '노트·주제·출처 노트·해설 노트 본문을 이름 또는 경로로 가져온다. 역링크와 나가는 링크 포함. 해설 노트의 이름은 "<출처 id>.explainer". ' + PART_NOTE, inputSchema: { name: z.string().min(1).max(500), ...partArgs } },
    async ({ name, offset, max_chars }) => {
      const d = S.getDoc(name);
      if (!d) return text(`없음: ${name}`);
      return text({ path: d.path, type: d.type, title: d.title, frontmatter: d.data, ...S.bodyPart(d.body, offset, max_chars || BODY_CHARS), backlinks: S.backlinks(d.path).map((b) => b.name), outlinks: S.outlinks(d.path).map((b) => b.name) });
    },
  );

  s.registerTool(
    'get_source',
    { annotations: READ, description: '원문(raw)을 가져온다. 출처 노트 id(예: 20260929-x-ab12cd34) 또는 경로. ' + PART_NOTE, inputSchema: { id: z.string().min(1).max(500), ...partArgs } },
    async ({ id, offset, max_chars }) => {
      const d = S.getDoc(id.endsWith('.raw') ? id : `${id}.raw`) || S.getDoc(id);
      if (!d) return text(`없음: ${id}`);
      return text({ path: d.path, frontmatter: d.data, ...S.bodyPart(d.body, offset, max_chars || BODY_CHARS) });
    },
  );

  s.registerTool('list_topics', { annotations: READ, description: '주제 지도(MOC) 목록과 설명', inputSchema: {} }, async () => text(S.topics().map((t) => ({ name: t.name, description: t.summary, links: t.n, updated: t.updated }))));

  s.registerTool(
    'get_backlinks',
    { annotations: READ, description: '이 노트를 인용한 노트 목록(type으로 종류를 알 수 있다. 원자 노트·출처 노트의 해설 노트도 여기에 나온다)', inputSchema: { name: z.string().min(1).max(500) } },
    async ({ name }) => {
      const d = S.getDoc(name);
      return text(d ? S.backlinks(d.path) : `없음: ${name}`);
    },
  );

  s.registerTool(
    'list_recent',
    { annotations: READ, description: '최근 수집·증류된 항목. type: source(기본) · claim · explainer(해설 노트) · topic · conversation(승인한 대화 지식) · raw', inputSchema: { type: z.enum(DOC_TYPES).optional(), limit: z.number().int().min(1).max(100).optional() } },
    async ({ type, limit }) => text(S.recent([type || 'source'], limit || 20)),
  );

  // --- 쓰기 도구: git에 직접 쓰지 않고 대기열에만 넣는다 ---
  s.registerTool(
    'capture_url',
    { annotations: WRITE, description: 'URL을 수집 대기열에 넣는다(맥미니 파이프라인이 처리). deep=true면 깊게 증류', inputSchema: { url: z.string().url(), memo: z.string().max(4000).optional(), deep: z.boolean().optional() } },
    async ({ url, memo, deep }) => {
      if (!config.mcpCapture) {
        log('MCP capture_url 거부(MCP_CAPTURE=0)');
        return { ...text(CAPTURE_OFF), isError: true };
      }
      const r = Q.enqueue({ url, memo, forceDeep: deep, origin: 'mcp' });
      const what = r.promoted ? `이미 있음 → 깊게로 올림: ${r.item.id}` : r.duplicate ? `이미 저장됨: ${r.item.id} (${Q.statusLabel(r.item.status)})` : r.requeued ? `다시 수집합니다: ${r.item.id}` : `대기열 추가: ${r.item.id}`;
      return text([what, Q.memoNote(r)].filter(Boolean).join('. '));
    },
  );

  s.registerTool(
    'promote',
    { annotations: WRITE, description: '보관만/가볍게 등급의 출처를 깊게로 올려 다시 증류(수집이 끝난 항목만)', inputSchema: { id: z.string().min(1).max(128) } },
    async ({ id }) => text(Q.promote(id).message),
  );

  // 사용자 검토 전에는 정본으로 게시하지 않음. 대화 내용은 호출자가 명시적으로 전달한 것만 접수한다.
  s.registerTool('propose_conversation_knowledge', {
    annotations: WRITE, description: '대화에서 발견한 지식/결정/노하우를 검토 후보로 저장. 승인은 사용자가 웹 UI 운영 화면(대화 지식 후보)에서 직접 한다. 민감 정보는 제출하지 말 것.',
    inputSchema: {
      kind: z.enum(['insight','decision','playbook','experiment','outcome','open_issue']),
      project: z.string().min(1), title: z.string().min(5), content: z.string().min(15),
      evidence: z.array(z.string()).max(20).optional(), conversation_ref: z.string().max(500).optional(),
    },
  }, async (input) => text(await C.propose(input)));

  s.registerTool('list_knowledge_candidates', {
    annotations: READ, description: '대화 지식 저장 후보 목록과 승인 상태 확인',
    inputSchema: { status: z.enum(['pending','approved','rejected']).optional() },
  }, async ({status}) => text(C.listCandidates(status)));

  s.registerTool('get_knowledge_candidate', {
    annotations: READ, description: '승인 전 대화 지식 후보 내용 검토',
    inputSchema: { id: z.string().min(1).max(128) },
  }, async ({id}) => text(C.getCandidate(id)));

  // 승인·거절 도구는 두지 않는다. 승인은 사람이 tailnet 전용 웹 UI(/ops/candidates)에서만 한다.
  // MCP를 부르는 쪽은 AI이고, 읽은 웹페이지의 프롬프트 인젝션으로 스스로 제안하고 스스로 승인할 수 있기 때문이다.

  s.registerTool('status', { annotations: READ, description: '파이프라인 상태(대기열, 색인의 종류별 문서 수: topic·claim·explainer·source·conversation·raw)', inputSchema: {} }, async () => text({ queue: Q.counts(), index: S.stats() }));

  return s;
}

export async function mcpStdio() {
  await buildServer().connect(new StdioServerTransport());
}

/** 토큰이 없으면 아무것도 통과시키지 않는다. 길이가 달라도 일정한 시간에 비교한다. */
export function tokenMatches(given: string | undefined): boolean {
  const want = config.mcpToken;
  if (!want || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 공개 엔드포인트라 요청이 실제로 닿았는지 로그로 보이게 한다.
 * JSON-RPC 메서드와 도구 이름만 남긴다. 인자(URL·메모·검색어)와 토큰은 남기지 않는다.
 */
export async function describeRpc(req: Request): Promise<string> {
  const clean = (v: unknown) => String(v ?? '?').replace(/[^\w/.:-]/g, '?').slice(0, 60);
  try {
    const body = await req.clone().json();
    return (Array.isArray(body) ? body : [body])
      .filter((m) => !String(m?.method ?? '').startsWith('notifications/'))
      .map((m) => (m?.method === 'tools/call' ? `tools/call ${clean(m.params?.name)}` : clean(m?.method)))
      .join(', ');
  } catch {
    return req.method;
  }
}

const clean = (v: unknown) => String(v ?? '-').replace(/[^\w/.:() -]/g, '?').slice(0, 40);

let rejected = 0;
let rejectTimer: NodeJS.Timeout | null = null;
function noteRejected() {
  rejected++;
  rejectTimer ||= setTimeout(() => {
    log(`MCP 거부(토큰 없음·불일치) ${rejected}건 / 1분`);
    rejected = 0;
    rejectTimer = null;
  }, 60_000).unref();
}

/**
 * MCP over HTTP. tailnet 전용(tailscale serve → 뮤즈 봇·Claude Code)이지만 토큰이 반드시 있어야 한다.
 *  - Authorization: Bearer <MCP_TOKEN>  (뮤즈 봇·Claude Code 등)
 *  - /mcp/<MCP_TOKEN>                   (고정 헤더를 보내지 못하는 클라이언트용. MCP_PATH_TOKEN=1일 때만, 기본은 꺼서 404)
 * 토큰은 웹 UI에서 바뀔 수 있으므로 요청마다 config에서 읽는다.
 */
export function mcpHttp() {
  const app = new Hono();
  app.use('/mcp*', bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.text('payload too large', 413) }));
  const handle = async (req: Request, via: string) => {
    const what = await describeRpc(req);
    if (what) log(`MCP ${what} (${via}, ${clean(req.headers.get('user-agent'))})`);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await buildServer().connect(transport);
    return transport.handleRequest(req);
  };
  app.all('/mcp', async (c) => {
    const auth = c.req.header('authorization');
    if (!tokenMatches(auth?.startsWith('Bearer ') ? auth.slice(7) : undefined)) return (noteRejected(), c.text(config.mcpToken ? 'unauthorized' : 'MCP_TOKEN not set', 401));
    return handle(c.req.raw, '헤더');
  });
  app.all('/mcp/:token', async (c) => {
    if (!config.mcpPathToken) return c.text('not found', 404);
    if (!tokenMatches(c.req.param('token'))) return (noteRejected(), c.text(config.mcpToken ? 'unauthorized' : 'MCP_TOKEN not set', 401));
    return handle(c.req.raw, '주소 토큰');
  });
  app.all('*', (c) => c.text('not found', 404));
  if (!config.mcpToken) log('⚠️ MCP_TOKEN 없음 → MCP(HTTP)는 모든 요청을 거부합니다. 웹 UI 운영 화면에서 토큰을 만드세요.');
  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.mcpPort }, () => log(`MCP(HTTP) http://${config.host}:${config.mcpPort}/mcp`));
  // MCP를 열지 못해도 웹 UI와 일정은 계속 돈다
  server.on('error', (e: NodeJS.ErrnoException) => {
    const why = listenFailure('MCP', config.mcpPort, 'MCP_PORT', e);
    log(why);
    if (!server.listening) void notify(`⚠️ AI 연결(MCP)을 열지 못했습니다. 웹 UI와 수집·일정은 계속 돕니다.\n${why}`);
  });
  return server;
}
