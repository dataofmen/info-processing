import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { assessFunnel, checkExposure } = await import('../src/exposure.ts');
const H = 'mini.example.ts.net';
const opts = { mcpPort: 4322, webPort: 4321 };
const web = (port, proxy) => ({ [`${H}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } });
const levels = (checks) => checks.map((c) => `${c.level}:${c.name}`);

test('no Funnel (empty config or tailnet-only serve for MCP and web UI) is ok', () => {
  const tailnetOnly = {
    TCP: { 4321: { HTTPS: true }, 9446: { HTTPS: true } },
    Web: { ...web(4321, 'http://127.0.0.1:4321'), ...web(9446, 'http://127.0.0.1:4322') },
  };
  for (const sc of [{}, tailnetOnly]) {
    const checks = assessFunnel(sc, opts);
    assert.deepEqual(levels(checks), ['ok:인터넷 공개(Funnel)']);
    assert.equal(checks[0].detail, '없음(tailnet 전용)');
  }
});

test('funneled MCP fails with the off command', () => {
  const sc = {
    TCP: { 8443: { HTTPS: true } },
    Web: web(8443, 'http://127.0.0.1:4322'),
    AllowFunnel: { [`${H}:8443`]: true },
  };
  const checks = assessFunnel(sc, opts);
  assert.deepEqual(levels(checks), ['fail:인터넷 공개']);
  assert.match(checks[0].detail, /MCP/);
  assert.match(checks[0].fix, /tailscale funnel --https=8443 off/);
});

test('funneled web UI fails with the off command', () => {
  const sc = {
    TCP: { 443: { HTTPS: true } },
    Web: web(443, 'http://127.0.0.1:4321'),
    AllowFunnel: { [`${H}:443`]: true },
  };
  const checks = assessFunnel(sc, opts);
  assert.deepEqual(levels(checks), ['fail:인터넷 공개']);
  assert.match(checks[0].detail, /웹 UI/);
  assert.match(checks[0].fix, /tailscale funnel --https=443 off/);
});

test('other funneled services warn', () => {
  const sc = {
    TCP: { 10000: { TCPForward: '127.0.0.1:22' } },
    AllowFunnel: { [`${H}:10000`]: true },
  };
  const checks = assessFunnel(sc, opts);
  assert.deepEqual(levels(checks), ['warn:인터넷 공개']);
  assert.match(checks[0].detail, /TCP 127\.0\.0\.1:22/);
  assert.match(checks[0].fix, /tailscale funnel --https=10000 off/);
});

test('foreground (non --bg) funneled MCP or web UI fails too', () => {
  const fgWeb = {
    Foreground: { abc: { TCP: { 443: { HTTPS: true } }, Web: web(443, 'http://127.0.0.1:4321'), AllowFunnel: { [`${H}:443`]: true } } },
  };
  const webChecks = assessFunnel(fgWeb, opts);
  assert.deepEqual(levels(webChecks), ['fail:인터넷 공개']);
  assert.match(webChecks[0].detail, /웹 UI/);

  const fgMcp = {
    Foreground: { def: { TCP: { 8443: { HTTPS: true } }, Web: web(8443, 'http://127.0.0.1:4322'), AllowFunnel: { [`${H}:8443`]: true } } },
  };
  const mcpChecks = assessFunnel(fgMcp, opts);
  assert.deepEqual(levels(mcpChecks), ['fail:인터넷 공개']);
  assert.match(mcpChecks[0].detail, /MCP/);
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
    process.env.TAILSCALE_BIN = fake('ok', `echo '{}'`);
    const ok = await checkExposure();
    assert.deepEqual(levels(ok), ['ok:인터넷 공개(Funnel)']);
    assert.equal(ok[0].detail, '없음(tailnet 전용)');

    process.env.TAILSCALE_BIN = fake('mcp-funnel', `echo '{"AllowFunnel":{"h:8443":true},"Web":{"h:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4322"}}}}}'`);
    const fail = await checkExposure();
    assert.deepEqual(levels(fail), ['fail:인터넷 공개']);
    assert.match(fail[0].detail, /MCP/);

    // macOS 앱 실행 파일처럼: 셸 환경(PWD·SHLVL·TERM)이 없으면 JSON 대신 GUI 메시지를 찍는 경우
    process.env.TAILSCALE_BIN = fake('gui', `if [ -z "$TERM" ] || [ -z "$SHLVL" ]; then echo "The Tailscale GUI failed to start"; else echo '{}'; fi`);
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
    assert.deepEqual(levels(down), ['warn:인터넷 공개(Funnel)']);
    assert.match(down[0].detail, /확인 불가/);

    process.env.TAILSCALE_BIN = fake('hang', 'sleep 5');
    const t = Date.now();
    const timedOut = await checkExposure(300);
    assert.equal(timedOut[0].level, 'warn');
    assert.match(timedOut[0].detail, /확인 불가/);
    assert.ok(Date.now() - t < 3000, 'times out instead of waiting');
  } finally {
    if (prev === undefined) delete process.env.TAILSCALE_BIN;
    else process.env.TAILSCALE_BIN = prev;
  }
});
