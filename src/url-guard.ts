import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// Node는 IPv4·IPv6 주소를 함께 가진 서버에 주소마다 250ms만 기다린다. 유럽 서버는 왕복만 그만큼 걸려
// IPv6가 없는 망에서 연결이 자주 끊겼다(CERN 12번 중 8번). 웹 읽기와 자동화 Chrome 프록시가 함께 쓴다.
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);

/**
 * 수집 URL은 공개 웹만 받는다(D1). MCP가 tailnet 전용이라도 호출하는 쪽(뮤즈 봇 등 AI)이 웹 내용으로
 * 프롬프트 인젝션당해 로컬 파일(file://)·맥미니 내부 서비스·사설망·tailnet 주소를 수집시킬 수 있어 막는다.
 *
 * 검사는 실제 연결에 묶는다. 이름 확인과 연결을 따로 하면 그 사이에 DNS 응답이 바뀔 수 있다(DNS rebinding).
 *  - Node 요청: guardedFetch가 http(s).request의 lookup을 safeLookup으로 바꾸고, 리다이렉트는 한 번씩 검사한 뒤 따라간다.
 *  - Chromium: guard-proxy.ts의 로컬 프록시가 모든 요청(리다이렉트·하위 요청 포함)을 같은 방식으로 연결한다.
 */
export class BlockedUrlError extends Error {}
/** 이름을 확인하지 못함. 네트워크가 잠깐 끊겨도 나므로 거부가 아니라 재시도 대상이다 */
export class DnsError extends Error {}

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|lan|home|arpa|ts\.net)$/i;

function ipv4Blocked(ip: string): boolean {
  const [a, b, c] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT · Tailscale
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 예약(192.0.0.0/24)·문서용(192.0.2.0/24). 나머지 192.0.x.x는 공개 주소(WordPress.com 등)
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** IPv6 주소를 16비트 그룹 8개로 편다. 끝이 점 표기 IPv4(::ffff:1.2.3.4)여도 된다. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().split('%')[0];
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[2].split('.').map(Number);
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const part = (x: string | undefined) => (x ? x.split(':').map((g) => parseInt(g, 16)) : []);
  const h = part(head), t = part(tail);
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill(0), ...t] : h;
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

const embeddedV4 = (g: number[], from: number) => `${g[from] >> 8}.${g[from] & 255}.${g[from + 1] >> 8}.${g[from + 1] & 255}`;

function ipv6Blocked(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zero = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zero(5) && g[5] === 0xffff) return ipv4Blocked(embeddedV4(g, 6)); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zero(6)) return g[6] === 0 && g[7] <= 1 ? true : ipv4Blocked(embeddedV4(g, 6)); // ::, ::1, ::a.b.c.d (IPv4-compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b) return ipv4Blocked(embeddedV4(g, 6)); // NAT64
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00 || (g[0] === 0x2001 && g[1] === 0x0db8);
}

export function ipBlocked(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Blocked(ip);
  if (v === 6) return ipv6Blocked(ip);
  return true;
}

const bareHost = (hostname: string) => hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');

/** 형식만 본다(동기). 대기열에 넣을 때와 리다이렉트를 따라가기 전에 쓴다. */
export function assertPublicUrl(input: string): URL {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new BlockedUrlError(`URL 형식 오류: ${input} (https://로 시작하는 전체 주소가 필요합니다)`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedUrlError(`http(s) 주소만 수집합니다: ${u.protocol}`);
  if (u.username || u.password) throw new BlockedUrlError('계정 정보가 들어간 URL은 받지 않습니다');
  const host = bareHost(u.hostname);
  if (!host || BLOCKED_HOST.test(host) || (!host.includes('.') && !net.isIP(host))) throw new BlockedUrlError(`내부 주소는 수집하지 않습니다: ${host || '(없음)'}`);
  if (net.isIP(host) && ipBlocked(host)) throw new BlockedUrlError(`내부 주소는 수집하지 않습니다: ${host}`);
  return u;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/**
 * net·http의 lookup 자리에 넣는다. 이름이 가리키는 주소가 하나라도 내부면 연결하지 않는다.
 * 여기서 돌려준 주소로만 연결되므로 확인과 연결 사이에 DNS가 바뀌어도 소용없다.
 */
export function safeLookup(hostname: string, options: dns.LookupOptions | LookupCb, cb?: LookupCb) {
  const opts = typeof options === 'function' ? {} : options;
  const done = (typeof options === 'function' ? options : cb)!;
  const host = bareHost(hostname);
  if (BLOCKED_HOST.test(host)) return process.nextTick(done, new BlockedUrlError(`내부 주소로는 연결하지 않습니다: ${host}`), '', 0);
  dns.lookup(host, { all: true, family: opts.family as any }, (err, addrs) => {
    if (err) return done(err, '', 0);
    const bad = addrs.find((a) => ipBlocked(a.address));
    if (bad || !addrs.length) return done(new BlockedUrlError(`내부 주소로 연결되는 URL은 수집하지 않습니다: ${host} → ${bad?.address || '(없음)'}`), '', 0);
    if (opts.all) return done(null, addrs);
    done(null, addrs[0].address, addrs[0].family);
  });
}

/** 형식 + DNS 확인(비동기). 내부 주소면 BlockedUrlError, 이름을 확인하지 못하면 DnsError. */
export async function assertPublicHost(input: string): Promise<void> {
  const u = assertPublicUrl(input);
  const host = bareHost(u.hostname);
  if (net.isIP(host)) return;
  await new Promise<void>((resolve, reject) =>
    safeLookup(host, { all: true }, (err) => (err ? reject(err instanceof BlockedUrlError ? err : new DnsError(`이름을 찾을 수 없습니다: ${host} (인터넷 연결이 끊겼거나 주소가 틀렸을 수 있습니다)`)) : resolve())),
  );
}

export type GuardedResponse = { status: number; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

/**
 * 공개 주소로만 연결하는 fetch 대용. 리다이렉트는 따라가기 전에 매번 검사한다.
 * 압축은 요청하지 않는다(identity). maxBytes를 넘으면 끊는다.
 * timeoutMs는 아무것도 오지 않는 시간, totalMs는 전체 시간의 상한이다. 조금씩 끝없이 오는 응답은 timeoutMs에 걸리지 않는다.
 */
export async function guardedFetch(
  input: string,
  opts: { method?: string; headers?: Record<string, string>; maxRedirects?: number; timeoutMs?: number; totalMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<GuardedResponse> {
  const { method = 'GET', maxRedirects = 5, timeoutMs = 30000, totalMs = 240_000, maxBytes = 200 * 1024 * 1024 } = opts;
  const deadline = Date.now() + totalMs;
  let url = assertPublicUrl(input);
  for (let hop = 0; ; hop++) {
    const r = await new Promise<GuardedResponse>((resolve, reject) => {
      const lib = url.protocol === 'https:' ? https : http;
      const req = lib.request(url, { method, headers: { 'accept-encoding': 'identity', ...opts.headers }, lookup: safeLookup as any, timeout: timeoutMs, signal: opts.signal }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const redirect = (res.statusCode || 0) >= 300 && (res.statusCode || 0) < 400 && res.headers.location;
        if (redirect || method === 'HEAD') res.resume();
        res.on('data', (d: Buffer) => {
          if (redirect || method === 'HEAD') return;
          size += d.length;
          if (size > maxBytes) return req.destroy(new Error(`응답이 너무 큽니다(${maxBytes} bytes 초과)`));
          chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, url: url.toString(), headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error(`시간 초과: ${url.host}`)));
      const timer = setTimeout(() => req.destroy(new Error(`시간 초과: ${url.host} 응답이 ${Math.round(totalMs / 1000)}초 안에 끝나지 않음`)), Math.max(1, deadline - Date.now()));
      req.on('close', () => clearTimeout(timer));
      req.on('error', reject);
      req.end();
    });
    const location = r.status >= 300 && r.status < 400 ? r.headers.location : undefined;
    if (!location) return r;
    if (hop >= maxRedirects) throw new Error(`리다이렉트가 너무 많습니다: ${input}`);
    url = assertPublicUrl(new URL(location, url).toString());
  }
}
