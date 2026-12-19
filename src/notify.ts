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
        res.on('error', (e) => reject(new Error(safeErr(e, botToken))));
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
    req.on('error', (e) => reject(new Error(safeErr(e, botToken))));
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
      reject(new Error(safeErr(err, botToken)));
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
          return fail(`텔레그램 파일 다운로드 실패(${status})`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            req.destroy();
            res.destroy();
            return fail(`파일 크기 제한 초과(${Math.round(maxBytes / (1024 * 1024))}MB)`);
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

export async function notify(msg: string | NotifyMessage) {
  const text = typeof msg === 'string' ? msg : msg.text;
  const rawEntities = typeof msg === 'string' ? undefined : msg.entities;
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) {
    log('[알림]', formatForLog(text, rawEntities).replace(/\n/g, ' | '));
    return;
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
  try {
    const r = await telegramCall('sendMessage', payload, 10000);
    if (!r.ok) log('telegram 전송 실패', r.status);
    record(r.ok, r.ok ? '전송됨' : `전송 실패(${r.status})`);
  } catch (e) {
    const err = safeErr(e, botToken);
    log('telegram 전송 실패', err);
    record(false, `전송 실패(${err})`);
  }
}
