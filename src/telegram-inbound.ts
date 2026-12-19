import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import * as Q from './queue.ts';
import { parseCaption, parseCaptureText, type TextEntity } from './capture-input.ts';
import { telegramCall, telegramDownload } from './notify.ts';
import { BlockedUrlError } from './url-guard.ts';
import { ensureDir, log, readJson, writeJson } from './util.ts';

export type TelegramDocument = { file_id: string; file_name?: string; file_size?: number };
export type TelegramMessage = {
  chat?: { id?: number | string };
  text?: string;
  caption?: string;
  entities?: TextEntity[];
  caption_entities?: TextEntity[];
  document?: TelegramDocument;
};
export type TelegramUpdate = { update_id: number; message?: TelegramMessage };

const MAX_TG_FILE_BYTES = 20 * 1024 * 1024;
const ALLOWED_FILE_EXT = /\.(pdf|md|html?)$/i;
const MAX_REPLY_TEXT = 4000;
const offsetPath = () => path.join(config.stateDir, 'telegram-offset.json');

export let lastInbound: { at: string; ok: boolean; detail: string } | null = null;
const recordInbound = (ok: boolean, detail: string) => (lastInbound = { at: new Date().toISOString(), ok, detail });

async function reply(text: string): Promise<void> {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) return;
  const clipped = text.length > MAX_REPLY_TEXT ? `${text.slice(0, MAX_REPLY_TEXT - 3)}...` : text;
  try {
    const r = await telegramCall('sendMessage', { chat_id: chatId, text: clipped, link_preview_options: { is_disabled: true } }, 10_000);
    if (!r.ok) log('telegram 응답 실패', r.status);
  } catch (e: any) {
    log('telegram 응답 실패', String(e?.message || e));
  }
}

function formatCounts(): string {
  const entries = Object.entries(Q.counts());
  return entries.length ? `대기열: ${entries.map(([k, v]) => `${Q.statusLabel(k)} ${v}`).join(' · ')}` : '대기열 비어 있음';
}

function enqueueOutcomeLine(r: Q.EnqueueResult, label: string): string {
  if (r.duplicate) return r.promoted ? `↑ 깊게로 올림: ${label}` : `이미 저장됨(${Q.statusLabel(r.item.status)}): ${label}`;
  return `⏳ 수집 중: ${label}`;
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<boolean> {
  const msg = update.message;
  if (!msg) return false;
  const allowedChat = String(config.telegram.chatId || '').trim();
  const chatId = String(msg.chat?.id ?? '').trim();
  if (!allowedChat || chatId !== allowedChat) {
    log('텔레그램 허용되지 않은 chat 무시');
    return false;
  }

  const text = (msg.text || '').trim();
  if (/^\/status(?:@\w+)?(?:\s|$)/.test(text)) {
    await reply(formatCounts());
    return true;
  }

  if (msg.document) {
    const doc = msg.document;
    const name = doc.file_name || `${doc.file_id}.bin`;
    if (!ALLOWED_FILE_EXT.test(name)) {
      await reply('PDF, .md(Web Clipper), .html 파일만 받습니다.');
      return true;
    }
    if ((doc.file_size || 0) > MAX_TG_FILE_BYTES) {
      await reply('20MB를 넘는 파일은 텔레그램 봇이 받을 수 없습니다. PDF URL로 보내 주세요.');
      return true;
    }
    let local: string | null = null;
    try {
      const info = await telegramCall<{ file_path?: string }>('getFile', { file_id: doc.file_id }, 15_000);
      if (!info.ok || !info.result?.file_path) throw new Error(`getFile 실패(${info.status})`);
      const buf = await telegramDownload(info.result.file_path, MAX_TG_FILE_BYTES);
      ensureDir(config.uploadsDir);
      local = path.join(config.uploadsDir, `${randomUUID()}-${name.replace(/[^\w.\-가-힣]/g, '_')}`);
      fs.writeFileSync(local, buf, { flag: 'wx' });
      const { deep, memo } = parseCaption(msg.caption);
      const r = Q.enqueue({ file: local, name, memo, forceDeep: deep, origin: 'telegram' });
      if (r.duplicate) fs.rmSync(local, { force: true });
      await reply(enqueueOutcomeLine(r, name));
    } catch (e: any) {
      if (local) fs.rmSync(local, { force: true });
      await reply(`파일 수집 실패: ${name} (${String(e?.message || e)})`);
    }
    return true;
  }

  const rawText = msg.text ?? msg.caption ?? '';
  const entities = msg.text ? msg.entities : msg.caption_entities;
  const parsed = parseCaptureText(rawText, entities);
  if (!parsed.urls.length) {
    await reply('URL이나 파일(PDF·.md·.html)을 보내 주세요. ! 를 함께 적으면 깊게 증류합니다. (/status로 상태 확인)');
    return true;
  }

  const lines: string[] = [];
  for (const url of parsed.urls) {
    try {
      const r = Q.enqueue({ url, memo: parsed.memo, forceDeep: parsed.deep, origin: 'telegram' });
      lines.push(enqueueOutcomeLine(r, r.item.title || r.item.url));
    } catch (e: any) {
      if (e instanceof BlockedUrlError) lines.push(`수집할 수 없는 주소: ${url} (${e.message})`);
      else lines.push(`URL 오류: ${url} (${String(e?.message || e)})`);
    }
  }
  await reply(lines.join('\n'));
  return true;
}

export function startTelegramInbound(opts: { pollTimeoutSec?: number; errorDelayMs?: number; minIdleMs?: number } = {}): { stop: () => void } | null {
  if (!config.telegram.inbound || !config.telegram.botToken || !config.telegram.chatId) return null;
  const pollTimeoutSec = opts.pollTimeoutSec ?? 30;
  const errorDelayMs = opts.errorDelayMs ?? 5000;
  const minIdleMs = opts.minIdleMs ?? 250;
  const stopCtrl = new AbortController();
  let stopped = false;
  let sleepTimer: NodeJS.Timeout | null = null;
  let sleepDone: (() => void) | null = null;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopped) return resolve();
      sleepDone = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepDone = null;
        resolve();
      }, ms);
      sleepTimer.unref();
    });

  const stop = () => {
    stopped = true;
    stopCtrl.abort();
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepDone) {
      const done = sleepDone;
      sleepDone = null;
      done();
    }
  };

  let offset = readJson<{ offset?: number }>(offsetPath(), {}).offset ?? 0;
  log('텔레그램 수집 수신 시작 (getUpdates 롱폴링)');

  (async () => {
    while (!stopped) {
      let delayMs = 0;
      const startedAt = Date.now();
      try {
        const res = await telegramCall<TelegramUpdate[]>(
          'getUpdates',
          { offset, timeout: pollTimeoutSec, allowed_updates: ['message'] },
          (pollTimeoutSec + 10) * 1000,
          stopCtrl.signal,
        );
        if (!res.ok) {
          const detail = res.status === 409 ? '409 충돌 (다른 폴링 또는 웹훅 활성화됨)' : `HTTP ${res.status}${res.description ? `: ${res.description}` : ''}`;
          recordInbound(false, detail);
          log(`텔레그램 getUpdates 실패(${res.status})${res.description ? `: ${res.description}` : ''}`);
          delayMs = res.retryAfter ? res.retryAfter * 1000 : res.status === 409 ? 30_000 : errorDelayMs;
        } else {
          recordInbound(true, '정상');
          const updates = res.result || [];
          for (const u of updates) {
            if (stopped) break;
            try {
              await handleTelegramUpdate(u);
            } catch (e: any) {
              log(`텔레그램 update 처리 실패(${u.update_id}):`, String(e?.message || e));
            }
            if (typeof u.update_id === 'number' && u.update_id + 1 > offset) {
              offset = u.update_id + 1;
              writeJson(offsetPath(), { offset });
            }
          }
          if (!updates.length && Date.now() - startedAt < 200) {
            delayMs = minIdleMs;
          }
        }
      } catch (e: any) {
        if (!stopped) {
          const msg = String(e?.message || e);
          recordInbound(false, msg);
          log('텔레그램 getUpdates 오류:', msg);
        }
        delayMs = errorDelayMs;
      }
      if (delayMs > 0 && !stopped) await sleep(delayMs);
    }
  })();

  return { stop };
}
