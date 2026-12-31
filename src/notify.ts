import http from 'node:http';
import https from 'node:https';
import { config } from './config.ts';
import type { NotifyMessage, TextLinkEntity } from './notify-text.ts';
import { log } from './util.ts';

/**
 * Telegram Bot API로 휴대폰에 푸시한다(파이프라인 어디서든). 토큰 또는 채팅 ID가 없으면 로그에만 남긴다.
 */
/** 이 프로세스가 마지막으로 보낸 알림의 결과. 운영 화면이 "알림이 실제로 가고 있는가"를 보여 주는 데 쓴다 */
export let lastNotify: { at: string; ok: boolean; detail: string } | null = null;
const record = (ok: boolean, detail: string) => (lastNotify = { at: new Date().toISOString(), ok, detail });

const MAX_TEXT = 4000;
const safeErr = (e: unknown, token: string) => {
  let msg = String((e as any)?.message || (e as any)?.code || e);
  if (token) msg = msg.replaceAll(token, '***').replaceAll(encodeURIComponent(token), '***');
  return msg.slice(0, 80);
};

// api.telegram.org은 IPv4·IPv6을 함께 돌려주며, 한국에서 IPv4 연결이 ~250ms 안팎이라
// Node 기본 autoSelectFamilyAttemptTimeout(250ms)에 걸려 ETIMEDOUT이 잦다. 여유를 둔다.
const httpAgent = new http.Agent({ autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 2000 });
const httpsAgent = new https.Agent({ autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 2000 });

export type TelegramCallResult<T = unknown> = {
  status: number;
  ok: boolean;
  result?: T;
  description?: string;
  retryAfter?: number;
};

/**
 * temporary: 잠시 뒤 다시 하면 될 수 있는 실패(연결 끊김·5xx·429).
 * maybeSent: 연결된 뒤에 끊겨 텔레그램이 요청을 이미 처리했을 수 있다.
 */
export class TelegramError extends Error {
  temporary: boolean;
  maybeSent: boolean;
  retryAfter?: number;
  constructor(message: string, opts: { temporary?: boolean; maybeSent?: boolean; retryAfter?: number } = {}) {
    super(message);
    this.temporary = !!opts.temporary;
    this.maybeSent = !!opts.maybeSent;
    this.retryAfter = opts.retryAfter;
  }
}

/** 짧은 재시도 간격. maxWaitMs: 텔레그램이 이보다 오래 기다리라고 하면(retry_after) 기다리지 않고 포기한다. 단계가 잠금을 쥔 채 알림을 기다리기 때문이다 */
export const telegramRetry = { sendDelaysMs: [1000, 3000], fileDelaysMs: [1000, 3000, 10_000], maxWaitMs: 30_000 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FILE_PATH_RE = /^[A-Za-z0-9_./-]+$/;

export function telegramCall<T = unknown>(
  method: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TelegramCallResult<T>> {
  const { apiUrl, botToken } = config.telegram;
  const u = new URL(`${apiUrl}/bot${encodeURIComponent(botToken)}/${method}`);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const isHttps = u.protocol === 'https:';
  const mod = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = (e: unknown) => reject(new TelegramError(safeErr(e, botToken), { temporary: true, maybeSent: connected }));
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length },
        agent: isHttps ? httpsAgent : httpAgent,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', fail);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          let parsed: { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {}
          resolve({
            status,
            ok: status >= 200 && status < 300 && parsed?.ok === true,
            result: parsed?.result,
            description: parsed?.description ? safeErr(parsed.description, botToken) : undefined,
            retryAfter: typeof parsed?.parameters?.retry_after === 'number' ? parsed.parameters.retry_after : undefined,
          });
        });
      },
    );
    // 연결(https는 TLS까지)이 끝나기 전에는 본문을 보낼 수 없으므로, 그 전의 실패는 전송되지 않은 것이 확실하다
    req.on('socket', (s) => {
      if (!s.connecting) connected = true;
      else s.once(isHttps ? 'secureConnect' : 'connect', () => (connected = true));
    });
    req.on('error', fail);
    req.end(body);
  });
}

export function telegramDownload(filePath: string, maxBytes: number, timeoutMs = 30_000): Promise<Buffer> {
  if (!filePath || filePath.startsWith('/') || filePath.includes('..') || /[?#]/.test(filePath) || !FILE_PATH_RE.test(filePath)) {
    return Promise.reject(new Error('잘못된 텔레그램 파일 경로'));
  }
  const { apiUrl, botToken } = config.telegram;
  const u = new URL(`${apiUrl}/file/bot${encodeURIComponent(botToken)}/${filePath}`);
  const isHttps = u.protocol === 'https:';
  const mod = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof TelegramError ? err : new TelegramError(safeErr(err, botToken), { temporary: true }));
    };
    const req = mod.request(
      u,
      {
        method: 'GET',
        agent: isHttps ? httpsAgent : httpAgent,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          return fail(new TelegramError(`텔레그램 파일 다운로드 실패(${status})`, { temporary: status === 429 || status >= 500, retryAfter: Number(res.headers['retry-after']) || undefined }));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            req.destroy();
            res.destroy();
            return fail(new TelegramError(`파일 크기 제한 초과(${Math.round(maxBytes / (1024 * 1024))}MB)`));
          }
          chunks.push(c);
        });
        res.on('error', fail);
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks));
        });
      },
    );
    req.on('error', fail);
    req.end();
  });
}

let sendHoldUntil = 0; // 429를 받으면 이 시각 전에는 어떤 메시지도 보내지 않는다

/**
 * sendMessage를 짧게 재시도한다. 텔레그램에는 중복을 걸러 주는 요청 번호가 없으므로,
 * 전송되지 않은 것이 확실할 때(연결 전 실패, 429·500·502·503 응답)만 다시 보낸다.
 * 보낸 뒤 응답을 못 받았으면 이미 도착했을 수 있어 다시 보내지 않는다.
 */
export async function telegramSend(payload: Record<string, unknown>): Promise<{ ok: boolean; detail: string; maybe?: boolean }> {
  const { sendDelaysMs, maxWaitMs } = telegramRetry;
  for (let i = 0; ; i++) {
    const hold = sendHoldUntil - Date.now();
    if (hold > maxWaitMs) return { ok: false, detail: `429, 텔레그램이 ${Math.ceil(hold / 1000)}초 뒤에 보내라고 함` };
    if (hold > 0) await sleep(hold);
    let detail: string;
    let again: boolean;
    let maybe = false;
    try {
      const r = await telegramCall('sendMessage', payload, 10_000);
      if (r.ok) return { ok: true, detail: '전송됨' };
      detail = String(r.status);
      again = [429, 500, 502, 503].includes(r.status);
      if (r.status === 429 && r.retryAfter && r.retryAfter > 0) sendHoldUntil = Date.now() + r.retryAfter * 1000;
    } catch (e: any) {
      detail = String(e?.message || e);
      again = e instanceof TelegramError && !e.maybeSent;
      maybe = !again;
      if (maybe) detail += ', 도착했는지 확인하지 못함';
    }
    if (!again || i >= sendDelaysMs.length) return { ok: false, detail, maybe };
    if (sendHoldUntil <= Date.now()) await sleep(sendDelaysMs[i]);
  }
}

/** 봇이 받은 파일을 내려받는다. 다시 받아도 해가 없으므로 일시적인 실패는 모두 재시도하고, 끝내 안 되면 temporary 오류를 던진다 */
export async function telegramFile(fileId: string, maxBytes: number): Promise<Buffer> {
  const { fileDelaysMs, maxWaitMs } = telegramRetry;
  for (let i = 0; ; i++) {
    try {
      const info = await telegramCall<{ file_path?: string }>('getFile', { file_id: fileId }, 15_000);
      if (!info.ok || !info.result?.file_path) {
        throw new TelegramError(`getFile 실패(${info.status})`, { temporary: info.status === 429 || info.status >= 500, retryAfter: info.retryAfter });
      }
      return await telegramDownload(info.result.file_path, maxBytes);
    } catch (e) {
      if (!(e instanceof TelegramError) || !e.temporary || i >= fileDelaysMs.length) throw e;
      const wait = Math.max(fileDelaysMs[i], (e.retryAfter ?? 0) * 1000);
      if (wait > maxWaitMs) throw e;
      await sleep(wait);
    }
  }
}

/**
 * 알림을 보내지 않고 봇 토큰과 채팅 접근이 받아들여지는지만 확인한다(doctor용). 설정이 비면 null.
 * 토큰·채팅이 거절되면 알림은 조용히 사라지므로(로그 한 줄뿐) 점검에서 드러나게 한다.
 */
export async function checkTelegram(): Promise<{ ok: boolean; detail: string } | null> {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) return null;
  try {
    const r = await telegramCall('getChat', { chat_id: chatId }, 8000);
    if (r.ok) return { ok: true, detail: '봇·채팅 인증됨' };
    if (r.status === 401) return { ok: false, detail: '토큰이 거절됨(401)' };
    if (r.status === 400 || r.status === 403) return { ok: false, detail: `채팅 확인 실패(${r.status})` };
    return { ok: false, detail: `확인 실패(${r.status})` };
  } catch (e) {
    return { ok: false, detail: `확인 실패(${safeErr(e, botToken)})` };
  }
}

function formatForLog(text: string, entities?: TextLinkEntity[]): string {
  if (!entities?.length) return text;
  const sorted = [...entities].sort((a, b) => a.offset - b.offset);
  let out = '';
  let pos = 0;
  for (const e of sorted) {
    if (e.offset < pos || e.length <= 0 || e.offset + e.length > text.length) continue;
    out += `${text.slice(pos, e.offset)}${text.slice(e.offset, e.offset + e.length)}(${e.url})`;
    pos = e.offset + e.length;
  }
  return out + text.slice(pos);
}

/** 보내지 못한 것이 확실하면 false. 보냈거나, 도착했을 수 있거나, 텔레그램을 쓰지 않아 로그로만 남겼으면 true */
export async function notify(msg: string | NotifyMessage): Promise<boolean> {
  const text = typeof msg === 'string' ? msg : msg.text;
  const rawEntities = typeof msg === 'string' ? undefined : msg.entities;
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) {
    log('[알림]', formatForLog(text, rawEntities).replace(/\n/g, ' | '));
    return true;
  }
  const truncated = text.length > MAX_TEXT;
  const maxEnd = truncated ? MAX_TEXT - 3 : text.length;
  const clipped = truncated ? `${text.slice(0, maxEnd).toWellFormed()}...` : text.toWellFormed();
  const entities = rawEntities?.filter((e) => e.offset >= 0 && e.length > 0 && e.offset + e.length <= maxEnd);
  const payload = {
    chat_id: chatId,
    text: clipped,
    ...(entities?.length ? { entities } : {}),
    link_preview_options: { is_disabled: true },
  };
  const r = await telegramSend(payload);
  if (!r.ok) log('telegram 전송 실패', r.detail);
  record(r.ok, r.ok ? r.detail : `전송 실패(${r.detail})`);
  return r.ok || !!r.maybe;
}
