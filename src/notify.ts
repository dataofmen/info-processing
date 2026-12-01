import { config } from './config.ts';
import { log } from './util.ts';

/**
 * ntfy로 휴대폰에 푸시한다(파이프라인 어디서든). 토픽이 없으면 로그에만 남긴다.
 * ntfy.sh 공개 서버의 토픽은 이름만 알면 누구나 읽으므로, 추측하기 어려운 토픽 + 액세스 토큰을 쓴다.
 */
/** 이 프로세스가 마지막으로 보낸 알림의 결과. 운영 화면이 "알림이 실제로 가고 있는가"를 보여 주는 데 쓴다 */
export let lastNotify: { at: string; ok: boolean; detail: string } | null = null;
const record = (ok: boolean, detail: string) => (lastNotify = { at: new Date().toISOString(), ok, detail });

/**
 * 알림을 보내지 않고 토큰이 받아들여지는지만 확인한다(doctor용). 토픽·토큰이 없으면 null.
 * 토큰이 거절되면 알림은 조용히 사라지므로(로그 한 줄뿐) 점검에서 드러나게 한다.
 */
export async function checkNtfy(): Promise<{ ok: boolean; detail: string } | null> {
  const { url, topic, token } = config.ntfy;
  if (!topic || !token) return null;
  try {
    const r = await fetch(`${url}/v1/account`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
    if (r.ok) return { ok: true, detail: '토큰 인증됨' };
    return { ok: false, detail: r.status === 401 || r.status === 403 ? `토큰이 거절됨(${r.status})` : `확인 실패(${r.status})` };
  } catch (e: any) {
    return { ok: false, detail: `확인 실패(${String(e.message).slice(0, 80)})` };
  }
}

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
    record(r.ok, r.ok ? '전송됨' : `전송 실패(${r.status})`);
  } catch (e: any) {
    log('ntfy 전송 실패', e.message);
    record(false, `전송 실패(${String(e.message).slice(0, 80)})`);
  }
}
