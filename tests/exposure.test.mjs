import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 인터넷 공개 점검: MCP만 공개돼 있어야 하고, 웹 UI가 공개되면 안 된다(2026-11-29 Funnel이 꺼진 장애)
const { assessFunnel, checkExposure } = await import('../src/exposure.ts');
const H = 'mini.example.ts.net';
const opts = { mcpPort: 4322, webPort: 4321, publicUrl: `https://${H}:8443/mcp` };
const web = (port, proxy) => ({ [`${H}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } });
const levels = (checks) => checks.map((c) => `${c.level}:${c.name}`);

test('MCP funneled on the public URL port and nothing else is ok', () => {
  const sc = { TCP: { 8443: { HTTPS: true }, 4321: { HTTPS: true } }, Web: { ...web(8443, 'http://127.0.0.1:4322'), ...web(4321, 'http://127.0.0.1:4321') }, AllowFunnel: { [`${H}:8443`]: true } };
  assert.deepEqual(levels(assessFunnel(sc, opts)), ['ok:MCP 공개(Funnel)']);
});

test('MCP served tailnet-only (Funnel off) fails with the fix command', () => {
  const sc = { TCP: { 8443: { HTTPS: true } }, Web: web(8443, 'http://127.0.0.1:4322') };
  const [c] = assessFunnel(sc, opts);
  assert.equal(c.level, 'fail');
  assert.match(c.fix, /tailscale funnel --bg --https=8443 4322/);
  assert.equal(assessFunnel({}, opts)[0].level, 'fail', 'empty config');
});

test('MCP funneled on a different port than MCP_PUBLIC_URL is not ok', () => {
  const sc = { Web: web(10000, 'http://127.0.0.1:4322'), AllowFunnel: { [`${H}:10000`]: true } };
  assert.deepEqual(levels(assessFunnel(sc, opts)), ['fail:MCP 공개(Funnel)', 'warn:인터넷 공개']);
  assert.deepEqual(levels(assessFunnel(sc, { ...opts, publicUrl: '' })), ['ok:MCP 공개(Funnel)'], 'without a public URL any port is fine');
});

test('a funneled web UI fails and other funneled services warn', () => {
  const sc = {
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 10000: { TCPForward: '127.0.0.1:22' } },
    Web: { ...web(443, 'http://127.0.0.1:4321'), ...web(8443, 'http://127.0.0.1:4322') },
    AllowFunnel: { [`${H}:443`]: true, [`${H}:8443`]: true, [`${H}:10000`]: true },
  };
  const checks = assessFunnel(sc, opts);
  assert.deepEqual(levels(checks), ['ok:MCP 공개(Funnel)', 'fail:인터넷 공개', 'warn:인터넷 공개']);
  assert.match(checks[1].detail, /웹 UI/);
  assert.match(checks[2].detail, /TCP 127\.0\.0\.1:22/);
});

test('foreground (non --bg) serve/funnel sessions are checked too', () => {
  const sc = {
    TCP: { 8443: { HTTPS: true } }, Web: web(8443, 'http://127.0.0.1:4322'), AllowFunnel: { [`${H}:8443`]: true },
    Foreground: { abc: { TCP: { 443: { HTTPS: true } }, Web: web(443, 'http://127.0.0.1:4321'), AllowFunnel: { [`${H}:443`]: true } } },
  };
  assert.deepEqual(levels(assessFunnel(sc, opts)), ['ok:MCP 공개(Funnel)', 'fail:인터넷 공개']);
  const fgOnly = { Foreground: { abc: { Web: web(8443, 'http://127.0.0.1:4322'), AllowFunnel: { [`${H}:8443`]: true } } } };
  assert.deepEqual(levels(assessFunnel(fgOnly, opts)), ['ok:MCP 공개(Funnel)']);
});

test('checkExposure reads tailscale without throwing, even when the command fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exposure-test-'));
  const fake = (name, body) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };
  const prev = process.env.TAILSCALE_BIN;
  try {
    process.env.TAILSCALE_BIN = fake('ok', `echo '{"AllowFunnel":{"h:8443":true},"Web":{"h:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4322"}}}}}'`);
    assert.equal((await checkExposure())[0].level, 'ok');
    // macOS 앱 실행 파일처럼: 셸 환경(PWD·SHLVL·TERM)이 없으면 JSON 대신 GUI 메시지를 찍는 경우
    process.env.TAILSCALE_BIN = fake('gui', `if [ -z "$TERM" ] || [ -z "$SHLVL" ]; then echo "The Tailscale GUI failed to start"; else echo '{"AllowFunnel":{"h:8443":true},"Web":{"h:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4322"}}}}}'; fi`);
    const saved = { TERM: process.env.TERM, SHLVL: process.env.SHLVL };
    delete process.env.TERM;
    delete process.env.SHLVL;
    try {
      assert.equal((await checkExposure())[0].level, 'ok', 'works under launchd, which has no TERM/SHLVL');
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
    process.env.TAILSCALE_BIN = fake('down', 'echo "failed to connect to local Tailscale" >&2; exit 1');
    const down = await checkExposure();
    assert.equal(down[0].level, 'warn');
    assert.match(down[0].detail, /확인 불가/);
    process.env.TAILSCALE_BIN = fake('hang', 'sleep 5');
    const t = Date.now();
    assert.match((await checkExposure(300))[0].detail, /확인 불가/);
    assert.ok(Date.now() - t < 3000, 'times out instead of waiting');
  } finally {
    if (prev === undefined) delete process.env.TAILSCALE_BIN;
    else process.env.TAILSCALE_BIN = prev;
  }
});
