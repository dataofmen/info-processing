import http from 'node:http';
import net from 'node:net';
import { log } from '../util.ts';
import { BlockedUrlError, assertPublicUrl, safeLookup } from '../url-guard.ts';

/**
 * 자동화 Chrome 전용 로컬 프록시. 페이지 이동·리다이렉트·이미지·스크립트·WebSocket까지 모든 연결이
 * 이 프록시를 거치고, 프록시는 safeLookup으로 확인한 공개 주소로만 연결한다.
 * Playwright는 프록시를 주면 loopback도 프록시로 보낸다(<-loopback>), 그래서 localhost 요청도 여기서 막힌다.
 */
let started: Promise<string> | null = null;

/** 우리가 막은 주소와 연결에 실패한 주소를 구분해 남긴다. 주소를 모두 시도하다 실패한 오류(AggregateError)는 message가 비어 있다. */
const deny = (where: string, e: unknown) => {
  const why = e instanceof AggregateError ? e.errors.map((x) => x.code || x.message).join(', ') : e instanceof Error ? e.message : String(e);
  log(`${e instanceof Error && !(e instanceof BlockedUrlError) ? '연결 실패' : '차단'}(${where}): ${why}`);
};

function connectTunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer) {
  const target = req.url || '';
  const m = target.match(/^\[?([^\]]+?)\]?:(\d+)$/);
  const refuse = (e: unknown) => {
    deny(target, e);
    client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  };
  if (!m) return refuse('CONNECT 형식 오류');
  const [, host, port] = m;
  try {
    assertPublicUrl(`https://${host.includes(':') ? `[${host}]` : host}:${port}/`);
  } catch (e) {
    return refuse(e);
  }
  const upstream = net.connect({ host, port: Number(port), lookup: safeLookup as any });
  upstream.once('connect', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on('error', (e) => (upstream.connecting ? refuse(e) : client.destroy()));
  client.on('error', () => upstream.destroy());
}

function forward(req: http.IncomingMessage, res: http.ServerResponse) {
  let url: URL;
  try {
    url = assertPublicUrl(req.url || '');
    if (url.protocol !== 'http:') throw new BlockedUrlError('평문 프록시 요청은 http만');
  } catch (e) {
    deny(req.url || '', e);
    res.writeHead(403).end();
    return;
  }
  const headers = { ...req.headers };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  const up = http.request(url, { method: req.method, headers, lookup: safeLookup as any }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on('error', (e) => {
    deny(url.host, e);
    if (!res.headersSent) res.writeHead(e instanceof BlockedUrlError ? 403 : 502);
    res.end();
  });
  req.pipe(up);
}

/** 프록시 주소(http://127.0.0.1:<port>)를 돌려준다. 처음 부를 때 한 번만 띄운다. */
export function guardProxy(): Promise<string> {
  started ||= new Promise((resolve, reject) => {
    const server = http.createServer(forward);
    server.on('connect', connectTunnel);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
    });
  });
  return started;
}
