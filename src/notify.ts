import { config } from './config.ts';
import { log } from './util.ts';

/**
 * ntfy로 휴대폰에 푸시한다(파이프라인 어디서든). 토픽이 없으면 로그에만 남긴다.
 * ntfy.sh 공개 서버의 토픽은 이름만 알면 누구나 읽으므로, 추측하기 어려운 토픽 + 액세스 토큰을 쓴다.
 */
export async function notify(text: string) {
  const { url, topic, token } = config.ntfy;
  if (!topic) {
    log('[알림]', text.replace(/\n/g, ' | '));
    return;
  }
  // HTTP 헤더에는 ASCII만 들어가므로 한국어 내용은 본문으로만 보낸다
  const headers: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8', title: 'info-pipeline' };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const r = await fetch(`${url}/${encodeURIComponent(topic)}`, { method: 'POST', headers, body: text, signal: AbortSignal.timeout(10000) });
    if (!r.ok) log('ntfy 전송 실패', r.status);
  } catch (e: any) {
    log('ntfy 전송 실패', e.message);
  }
}
