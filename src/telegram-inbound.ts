import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import * as Q from './queue.ts';
import { parseCaption, parseCaptureText, type TextEntity } from './capture-input.ts';
import { TelegramError, telegramCall, telegramFile, telegramSend } from './notify.ts';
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
/** 파일을 끝내 못 받은 메시지는 확정하지 않고 다시 받는다. 이 횟수까지 안 되면 실패로 답하고 넘어간다 */
const MAX_UPDATE_TRIES = 5;
/** 일주일 넘게 새 메시지가 없으면 텔레그램이 update 번호를 무작위로 다시 정한다(Bot API 문서). 그 전에 저장한 번호를 버린다 */
const OFFSET_TTL_MS = 6 * 24 * 3600_000;
const MAX_POLL_DELAY_MS = 24 * 3600_000;
const offsetPath = () => path.join(config.stateDir, 'telegram-offset.json');

export let lastInbound: { at: string; ok: boolean; detail: string } | null = null;
const recordInbound = (ok: boolean, detail: string) => (lastInbound = { at: new Date().toISOString(), ok, detail });

async function reply(text: string): Promise<void> {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) return;
  const clipped = text.length > MAX_REPLY_TEXT ? `${text.slice(0, MAX_REPLY_TEXT - 3).toWellFormed()}...` : text.toWellFormed();
  const r = await telegramSend({ chat_id: chatId, text: clipped, link_preview_options: { is_disabled: true } });
  if (!r.ok) log('telegram 응답 실패', r.detail);
}

function formatCounts(): string {
  const entries = Object.entries(Q.counts());
  return entries.length ? `대기열: ${entries.map(([k, v]) => `${Q.statusLabel(k)} ${v}`).join(' · ')}` : '대기열 비어 있음';
}

function enqueueOutcomeLine(r: Q.EnqueueResult, label: string): string {
  const note = Q.memoNote(r);
  if (r.duplicate) return r.promoted ? `↑ 깊게로 올림: ${label}` : `이미 저장됨(${Q.statusLabel(r.item.status)}): ${label}${note ? ` (${note})` : ''}`;
  if (r.requeued) return `🔁 다시 수집 중: ${label}`;
  return `⏳ 수집 중: ${label}`;
}

/** final이 false면 파일을 일시적으로 못 받았을 때 답하지 않고 TelegramError(temporary)를 던진다(부르는 쪽이 다시 받는다) */
export async function handleTelegramUpdate(update: TelegramUpdate, opts: { final?: boolean } = {}): Promise<boolean> {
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

  const lines: string[] = [];
  const doc = msg.document;
  const name = doc ? doc.file_name || `${doc.file_id}.bin` : '';
  if (doc && !ALLOWED_FILE_EXT.test(name)) lines.push('PDF, .md(Web Clipper), .html 파일만 받습니다.');
  else if (doc && (doc.file_size || 0) > MAX_TG_FILE_BYTES) lines.push('20MB를 넘는 파일은 텔레그램 봇이 받을 수 없습니다. PDF URL로 보내 주세요.');
  if (doc && !lines.length) {
    let local: string | null = null;
    try {
      const buf = await telegramFile(doc.file_id, MAX_TG_FILE_BYTES);
      ensureDir(config.uploadsDir);
      local = path.join(config.uploadsDir, `${randomUUID()}-${name.replace(/[^\w.\-가-힣]/g, '_')}`);
      fs.writeFileSync(local, buf, { flag: 'wx' });
      const { deep, memo } = parseCaption(msg.caption);
      const r = Q.enqueue({ file: local, name, memo, forceDeep: deep, origin: 'telegram' });
      if (r.duplicate) fs.rmSync(local, { force: true });
      await reply(enqueueOutcomeLine(r, name));
    } catch (e: any) {
      if (local) fs.rmSync(local, { force: true });
      const temporary = e instanceof TelegramError && e.temporary;
      if (temporary && opts.final === false) throw e;
      await reply(`파일 수집 실패: ${name} (${String(e?.message || e)})${temporary ? '\n저장되지 않았습니다. 잠시 뒤 파일을 다시 보내 주세요.' : ''}`);
    }
    return true;
  }

  const rawText = msg.text ?? msg.caption ?? '';
  const entities = msg.text ? msg.entities : msg.caption_entities;
  const parsed = parseCaptureText(rawText, entities);
  if (!parsed.urls.length && lines.length) {
    await reply(lines.join('\n'));
    return true;
  }
  if (!parsed.urls.length) {
    await reply('URL이나 파일(PDF·.md·.html)을 보내 주세요. ! 를 함께 적으면 깊게 증류합니다. (/status로 상태 확인)');
    return true;
  }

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

  const validId = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  const saved = readJson<{ offset?: unknown; at?: unknown } | null>(offsetPath(), null);
  let offset = validId(saved?.offset) ? saved.offset : 0;
  let lastAt = Date.parse(String(saved?.at)) || Date.now();
  const handled = new Set<number>(); // 확정이 먹히지 않아 같은 메시지가 다시 와도 두 번 처리하지 않는다
  let failing = { id: -1, tries: 0 };
  log('텔레그램 수집 수신 시작 (getUpdates 롱폴링)');

  (async () => {
    while (!stopped) {
      let delayMs = 0;
      const startedAt = Date.now();
      if (startedAt - lastAt > OFFSET_TTL_MS) offset = 0;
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
          delayMs = Math.min(MAX_POLL_DELAY_MS, Math.max(errorDelayMs, res.retryAfter ? res.retryAfter * 1000 : res.status === 409 ? 30_000 : 0));
        } else {
          recordInbound(true, '정상');
          const updates = Array.isArray(res.result) ? res.result : [];
          let progressed = false;
          for (const u of updates) {
            if (stopped) break;
            const id: unknown = u?.update_id;
            if (!validId(id)) {
              log('텔레그램 update 번호가 올바르지 않아 건너뜀');
              continue;
            }
            if (!handled.has(id)) {
              if (failing.id !== id) failing = { id, tries: 0 };
              failing.tries++;
              try {
                await handleTelegramUpdate(u, { final: failing.tries >= MAX_UPDATE_TRIES });
              } catch (e: any) {
                log(`텔레그램 update 처리 실패(${id}):`, String(e?.message || e));
                if (e instanceof TelegramError && e.temporary) {
                  // 확정하지 않고 남겨 두면 다음 요청에서 이 메시지부터 다시 온다
                  offset = id;
                  delayMs = Math.min(MAX_POLL_DELAY_MS, Math.max(errorDelayMs * 2 ** (failing.tries - 1), (e.retryAfter ?? 0) * 1000));
                  break;
                }
              }
              handled.add(id);
              if (handled.size > 1000) handled.delete(handled.values().next().value!);
              lastAt = Date.now();
              progressed = true;
            }
            // 번호가 다시 매겨지면 저장한 값보다 작아질 수 있으므로 커졌는지 따지지 않고 받은 번호를 따른다
            offset = id + 1;
            writeJson(offsetPath(), { offset, at: new Date(lastAt).toISOString() });
          }
          // 어떤 응답이 와도 쉬지 않고 다시 묻지 않는다
          if (!delayMs && updates.length && !progressed) delayMs = Math.max(errorDelayMs, minIdleMs);
          else if (!delayMs && Date.now() - startedAt < 200) delayMs = minIdleMs;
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
