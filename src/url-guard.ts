import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * 수집 URL은 공개 웹만 받는다(D1). MCP가 공개 인터넷(Grok 커넥터)에서 불리므로,
 * 프롬프트 인젝션으로 로컬 파일(file://)·맥미니 내부 서비스·사설망·tailnet 주소를 수집시키지 못하게 막는다.
 */
export class BlockedUrlError extends Error {}

const BLOCKED_HOST = /(^|\.)(localhost|local|internal|lan|home|arpa|ts\.net)$/i;

function ipv4Blocked(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT · Tailscale
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function ipv6Blocked(ip: string): boolean {
  const s = ip.toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Blocked(mapped[1]);
  return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s);
}

export function ipBlocked(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return ipv4Blocked(ip);
  if (v === 6) return ipv6Blocked(ip);
  return true;
}

/** 형식만 본다(동기). 대기열에 넣을 때 쓴다. */
export function assertPublicUrl(input: string): URL {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new BlockedUrlError(`URL 형식 오류: ${input}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedUrlError(`http(s) 주소만 수집합니다: ${u.protocol}`);
  if (u.username || u.password) throw new BlockedUrlError('계정 정보가 들어간 URL은 받지 않습니다');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || BLOCKED_HOST.test(host) || (!host.includes('.') && !net.isIP(host))) throw new BlockedUrlError(`내부 주소는 수집하지 않습니다: ${host || '(없음)'}`);
  if (net.isIP(host) && ipBlocked(host)) throw new BlockedUrlError(`내부 주소는 수집하지 않습니다: ${host}`);
  return u;
}

/** 형식 + DNS 확인(비동기). 실제로 요청하기 직전, 그리고 리다이렉트 뒤 최종 주소에 쓴다. */
export async function assertPublicHost(input: string): Promise<void> {
  const u = assertPublicUrl(input);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return;
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    return; // 이름을 못 찾으면 요청 자체가 실패한다
  }
  const bad = addrs.find((a) => ipBlocked(a.address));
  if (bad) throw new BlockedUrlError(`내부 주소로 연결되는 URL은 수집하지 않습니다: ${host} → ${bad.address}`);
}
