import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { hash, log } from '../util.ts';
import { CliInvocation, agyCli } from '../cli-tool.ts';

/** 글의 문제가 아니라 지금 모델을 쓸 수 없다. 받은 쪽은 항목을 waiting으로 두고 그 실행을 멈춘다. reason으로 이유를 가른다 */
export class LimitError extends Error {
  readonly reason: 'limit' | 'outage' = 'limit';
}
/** 사용량 제한은 아니지만 모든 프로바이더에 연결하지 못했다(시간 초과·로그인 만료·설치 안 됨). LimitError처럼 다음 실행에서 이어 간다 */
export class OutageError extends LimitError {
  override readonly reason = 'outage' as const;
}
/** OutageError 메시지의 첫머리. 대기열의 error만 보고도 사용량 제한과 구별한다 */
export const OUTAGE_LABEL = '모델 연결 문제';
/** 진짜 사용량 제한인지(연결 문제는 아니다). 덤인 단계는 연결 문제면 건너뛰고, 사용량 제한이면 글 전체를 미룬다 */
export const isUsageLimit = (e: unknown): boolean => e instanceof LimitError && e.reason === 'limit';
/** 로그에 쓸 이유 */
export const pauseReason = (e: LimitError): string => (e.reason === 'outage' ? OUTAGE_LABEL : '사용량 제한');
/** 설치·모델·로그인 문제. 같은 요청을 다시 보내도 소용없으므로 곧바로 다음 프로바이더로 넘어간다. */
export class UnavailableError extends Error {}

const LIMIT_RE = /rate.?limit|quota|usage limit|limit reached|resource.?exhausted|\b429\b|too many requests|exceeded|credit balance|hit your (?:\S+\s+){0,3}limit|(?:weekly|daily|5-hour|session|spending)\s+limit/i;
// 종료 코드 0 응답에서는 일반 본문에 등장하는 'quota'/'exceeded'/'429' 단어를 한도 오류로 오판하지 않는다.
const EXIT0_LIMIT_RE = /rate.?limit(?:ed)?|usage limit|limit reached|resource.?exhausted|too many requests|credit balance|quota\s+(?:exceeded|reached|exhausted)|hit your (?:\S+\s+){0,3}limit|(?:weekly|daily|5-hour|session|spending)\s+limit/i;

const UNAVAILABLE_RE = /ECONNREFUSED|fetch failed|Auth method|not logged in|login required|종료 코드 41|invalid model selection|not recognized as a known model|시간 초과|timed? out|timeout|failed to authenticate|session expired|token has expired|please (log ?in|run .*login)/i;
const TIMEOUT_RE = /시간 초과|timed? out|timeout/i;

function sandboxDir() {
  const d = path.join(os.tmpdir(), 'info-pipeline-llm');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function run(cmd: string, args: string[], stdin: string | null, timeoutMs = 6 * 60 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: sandboxDir(), env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    let stdinError: Error | null = null;
    // 청크 경계에서 여러 바이트 글자(한글)가 잘리지 않게 한다
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    // 입력을 다 읽기 전에 자식이 끝나면 EPIPE가 온다. 받지 않으면 이 프로세스 전체가 죽는다. 결과는 close에서 판단한다
    p.stdin.on('error', (e) => (stdinError = e));
    const t = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error(`${cmd} 시간 초과`));
    }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(t);
      const both = `${out}\n${err}`;
      if (code !== 0) {
        if (LIMIT_RE.test(both)) return reject(new LimitError(`${cmd}: 사용량 제한`));
        const parts = [out.trim().slice(-250), err.trim().slice(-250)].filter(Boolean);
        const detail = parts.join(' | ').slice(-450);
        return reject(new Error(`${cmd} 종료 코드 ${code}${detail ? `: ${detail}` : ''}`));
      }
      if (!out.trim() && LIMIT_RE.test(err)) return reject(new LimitError(`${cmd}: 사용량 제한`));
      if (!out.includes('{') && EXIT0_LIMIT_RE.test(both)) return reject(new LimitError(`${cmd}: 사용량 제한`));
      const failure = errorReply(out);
      if (failure) return reject(LIMIT_RE.test(failure) ? new LimitError(`${cmd}: 사용량 제한`) : new Error(`${cmd} 오류 응답: ${failure.slice(0, 250)}`));
      if (stdin && stdinError) return reject(new Error(`${cmd}가 입력을 다 읽지 않고 종료(${stdinError.message})`));
      resolve(out);
    });
    if (stdin !== null) p.stdin.end(stdin);
    else p.stdin.end();
  });
}

/** 종료 코드 0으로 온 응답이 결과가 아니라 CLI의 오류 객체({"type":"error",…})이면 그 내용 */
function errorReply(out: string): string | null {
  try {
    const v = parseJson(out);
    return v?.type === 'error' || v?.is_error === true ? JSON.stringify(v) : null;
  } catch {
    return null;
  }
}

const HEAD = '위 지시를 따르세요. 파일을 만들거나 도구를 쓰지 말고, 설명 없이 JSON 한 개만 출력하세요.';

// --sandbox: 터미널 제한(이중 방어). --mode plan 은 --disable-slash-commands 와 함께면 효과가 없어 CliInvocation이 거절한다(2026-10-07 확인, e5da1d4).
const agy = (model: string) => (prompt: string, minTimeoutMs = 0) =>
  run(agyCli.name, new CliInvocation(agyCli, ['--sandbox', '--disable-slash-commands', '--model', model, '-p', `${prompt}\n\n${HEAD}`]).argv, null, Math.max(config.agy.timeoutMs, minTimeoutMs));

const claude = (model: string) => (prompt: string, minTimeoutMs = 0) =>
  run('claude', ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--tools', '', '--model', model, '--output-format', 'text'], `${prompt}\n\n${HEAD}`, Math.max(config.claude.timeoutMs, minTimeoutMs));

const ollama = (model: string) => async (prompt: string, minTimeoutMs = 0) => {
  const r = await fetch(`${config.ollama.url}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model, stream: false, format: 'json', think: false, messages: [{ role: 'user', content: `${prompt}\n\n${HEAD}` }] }),
    signal: AbortSignal.timeout(Math.max(config.agy.timeoutMs, minTimeoutMs)),
  });
  if (r.status === 404) throw new UnavailableError(`ollama: 모델 ${model} 없음 (ollama pull ${model})`);
  if (!r.ok) throw new Error(`ollama ${r.status}`);
  const j: any = await r.json();
  if (typeof j?.message?.content !== 'string') throw new Error('ollama 응답 형식 오류');
  return j.message.content;
};

export type ProviderTool = 'agy' | 'claude' | 'ollama';
export type ParsedProvider = { raw: string; tool: ProviderTool; model: string; id: string };

/** `agy`는 `agy:<기본 모델>`, `claude`는 `claude:<기본 모델>`과 같은 모델이다. */
export function parseProvider(name: string): ParsedProvider | null {
  const raw = name.trim();
  if (!raw) return null;
  const i = raw.indexOf(':');
  const tool = i >= 0 ? raw.slice(0, i) : raw;
  const explicit = i >= 0 ? raw.slice(i + 1).trim() : '';
  if (i >= 0 && !explicit) return null;
  if (tool === 'agy') {
    const model = explicit || config.agy.model;
    return { raw, tool, model, id: `agy:${model}` };
  }
  if (tool === 'claude') {
    const model = explicit || config.claude.model;
    return { raw, tool, model, id: `claude:${model}` };
  }
  if (tool === 'ollama') {
    const model = explicit || config.ollama.chatModel;
    return { raw, tool, model, id: `ollama:${model}` };
  }
  return null;
}

export const providerId = (name: string) => parseProvider(name)?.id ?? name.trim();

function provider(name: string) {
  const p = parseProvider(name);
  if (!p) return undefined;
  return p.tool === 'agy' ? agy(p.model) : p.tool === 'claude' ? claude(p.model) : ollama(p.model);
}

export function parseJson(text: string): any {
  const s = text.replace(/```(?:json)?/g, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('JSON 없음');
  return JSON.parse(s.slice(start, end + 1));
}

export type LlmResult<T> = { value: T; provider: string };

// 연결 문제로 끝난 요청의 기록(프로세스 안에서만). 같은 글이 시간 초과를 끝없이 되풀이하며 뒤의 글까지 막지 않게 센다
const OUTAGE_LIMIT = 3;
const OUTAGE_GAP_MS = 60 * 60_000;
const outages = new Map<string, { n: number; at: number; answers: number }>();
let answers = 0;

/**
 * 같은 글의 같은 요청인지 알아보는 열쇠. 프롬프트 앞부분에는 실행마다 달라지는 글(관심사, 노트 목록)이 있어
 * 글의 제목부터 끝까지로 본다(끝부분만 보면 꼬리말이 같은 다른 글과 섞인다). 글 하나를 다루는 요청이 아니면 끝부분으로 본다
 */
function requestKey(order: string[], prompt: string): string {
  const at = prompt.search(/\n(?:(?:문서 )?제목|## 원문): /);
  return hash(`${order.join(',')}\n${at < 0 ? prompt.slice(-2000) : prompt.slice(at)}`, 16);
}

/**
 * 모든 프로바이더에 연결하지 못했을 때 던질 오류를 고른다. 보통은 OutageError(대기)다.
 * 비용이 든 실패(시간 초과이거나, 그 사이 다른 요청에는 모델이 답함)가 같은 글에서 1시간 넘는 간격으로 OUTAGE_LIMIT번
 * 이어지면 그 글의 문제로 보고 보통 오류(실패)를 던진다. 로그인 만료처럼 바로 끝나는 실패만 이어지면 계속 기다린다.
 */
function outage(order: string[], prompt: string, timedOut: boolean, lastErr: Error | null): Error {
  const why = String(lastErr?.message || '').slice(0, 200);
  const key = requestKey(order, prompt);
  const was = outages.get(key);
  const costly = timedOut || was?.answers !== answers;
  if (!was) outages.set(key, { n: 1, at: Date.now(), answers });
  else if (costly && Date.now() - was.at >= OUTAGE_GAP_MS) Object.assign(was, { n: was.n + 1, at: Date.now(), answers });
  if ((was?.n ?? 0) >= OUTAGE_LIMIT) {
    outages.delete(key);
    return new Error(`같은 요청에서 모델 연결 문제가 ${OUTAGE_LIMIT}번 되풀이되어 멈춥니다(마지막: ${why})`);
  }
  return new OutageError(`${OUTAGE_LABEL}(사용량 제한 아님): 모든 모델이 시간 초과·로그인 만료·설치 안 됨 중 하나입니다. 마지막 오류: ${why}`);
}

/**
 * 순서대로 시도. 사용량 제한이면 다음 프로바이더로, 모두 제한이면 LimitError, 모두 연결 문제이면 OutageError.
 * validate가 던지면(형식 불량) 같은 프로바이더로 1회 재시도 후 다음으로.
 */
export async function ask<T>(order: string[], prompt: string, validate: (v: any) => T, opts?: { minTimeoutMs?: number }): Promise<LlmResult<T>> {
  let limited = 0, unavailable = 0, tried = 0, recoverable = 0, timedOut = false;
  let lastErr: Error | null = null;
  for (const name of order) {
    const fn = provider(name);
    if (!fn) continue;
    tried++;
    for (let attempt = 0; attempt < 2; attempt++) {
      let answered = false;
      try {
        const out = await fn(attempt ? `${prompt}\n\n(직전 출력이 형식 오류였습니다: ${lastErr?.message}. 스키마를 정확히 지키세요.)` : prompt, opts?.minTimeoutMs);
        answered = true;
        answers++;
        const value = validate(parseJson(out));
        outages.delete(requestKey(order, prompt)); // 답을 받았으니 앞선 연결 문제는 잊는다
        return { value, provider: name };
      } catch (e: any) {
        lastErr = e;
        if (e instanceof LimitError) {
          limited++;
          log(`${name} 사용량 제한 → 다음 프로바이더`);
          break;
        }
        // 답이 온 뒤의 오류는 형식 검증이다. 그 메시지에 든 글의 낱말("timeout" 등)을 연결 문제로 오해하지 않는다
        if (!answered && (e instanceof UnavailableError || e.code === 'ENOENT' || UNAVAILABLE_RE.test(e.message))) {
          unavailable++;
          // 모델 이름이 틀린 것은 설정 문제라 기다려도 낫지 않는다
          if (!(e instanceof UnavailableError) && !/invalid model selection|not recognized as a known model/i.test(e.message)) recoverable++;
          timedOut ||= TIMEOUT_RE.test(e.message);
          log(`${name} 사용 불가(${e.code || e.message}) → 다음`);
          break;
        }
        log(`${name} 실패(${attempt + 1}/2): ${e.message.slice(0, 200)}`);
      }
    }
  }
  if (limited && limited + unavailable === tried) throw new LimitError('모든 프로바이더 사용량 제한');
  if (recoverable && unavailable === tried) throw outage(order, prompt, timedOut, lastErr);
  throw lastErr || new Error('사용 가능한 프로바이더 없음');
}

let embedModelWarned = false;

/** timeoutMs를 주면 그 안에 답이 없을 때 null(화면 요청이 Ollama에 묶여 멈추지 않게) */
export async function embed(texts: string[], timeoutMs?: number): Promise<number[][] | null> {
  try {
    const r = await fetch(`${config.ollama.url}/api/embed`, { method: 'POST', body: JSON.stringify({ model: config.ollama.embedModel, input: texts }), signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined });
    if (r.status === 404) {
      if (!embedModelWarned) log(`임베딩 모델 ${config.ollama.embedModel} 없음 (ollama pull ${config.ollama.embedModel})`);
      embedModelWarned = true;
      return null;
    }
    if (!r.ok) return null;
    const embs = ((await r.json()) as any)?.embeddings;
    return Array.isArray(embs) && embs.length === texts.length && embs.every((v: unknown) => Array.isArray(v) && v.length > 0) ? embs : null;
  } catch {
    return null;
  }
}
