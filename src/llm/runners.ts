import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { log } from '../util.ts';
import { CliInvocation, agyCli } from '../cli-tool.ts';

export class LimitError extends Error {}
/** 설치·모델·로그인 문제. 같은 요청을 다시 보내도 소용없으므로 곧바로 다음 프로바이더로 넘어간다. */
export class UnavailableError extends Error {}

const LIMIT_RE = /rate.?limit|quota|usage limit|limit reached|resource.?exhausted|\b429\b|too many requests|exceeded|credit balance|hit your (?:\S+\s+){0,3}limit|(?:weekly|daily|5-hour|session|spending)\s+limit/i;
// 종료 코드 0 응답에서는 일반 본문에 등장하는 'quota'/'exceeded'/'429' 단어를 한도 오류로 오판하지 않는다.
const EXIT0_LIMIT_RE = /rate.?limit(?:ed)?|usage limit|limit reached|resource.?exhausted|too many requests|credit balance|quota\s+(?:exceeded|reached|exhausted)|hit your (?:\S+\s+){0,3}limit|(?:weekly|daily|5-hour|session|spending)\s+limit/i;

function sandboxDir() {
  const d = path.join(os.tmpdir(), 'info-pipeline-llm');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function run(cmd: string, args: string[], stdin: string | null, timeoutMs = 6 * 60 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: sandboxDir(), env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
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
      resolve(out);
    });
    if (stdin !== null) p.stdin.end(stdin);
    else p.stdin.end();
  });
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

/**
 * 순서대로 시도. 사용량 제한이면 다음 프로바이더로, 모두 제한이면 LimitError.
 * validate가 던지면(형식 불량) 같은 프로바이더로 1회 재시도 후 다음으로.
 */
export async function ask<T>(order: string[], prompt: string, validate: (v: any) => T, opts?: { minTimeoutMs?: number }): Promise<LlmResult<T>> {
  let limited = 0, unavailable = 0, tried = 0;
  let lastErr: Error | null = null;
  for (const name of order) {
    const fn = provider(name);
    if (!fn) continue;
    tried++;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await fn(attempt ? `${prompt}\n\n(직전 출력이 형식 오류였습니다: ${lastErr?.message}. 스키마를 정확히 지키세요.)` : prompt, opts?.minTimeoutMs);
        return { value: validate(parseJson(out)), provider: name };
      } catch (e: any) {
        lastErr = e;
        if (e instanceof LimitError) {
          limited++;
          log(`${name} 사용량 제한 → 다음 프로바이더`);
          break;
        }
        if (e instanceof UnavailableError || e.code === 'ENOENT' || /ECONNREFUSED|fetch failed|Auth method|not logged in|login required|종료 코드 41|invalid model selection|not recognized as a known model|시간 초과|timed? out|timeout|failed to authenticate|session expired|please (log ?in|run .*login)/i.test(e.message)) {
          unavailable++;
          log(`${name} 사용 불가(${e.code || e.message}) → 다음`);
          break;
        }
        log(`${name} 실패(${attempt + 1}/2): ${e.message.slice(0, 200)}`);
      }
    }
  }
  if (limited && limited + unavailable === tried) throw new LimitError('모든 프로바이더 사용량 제한');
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
