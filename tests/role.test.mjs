import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// 운영 서비스(웹·MCP·일정)는 PIPELINE_ROLE=production 인 기기에서만 뜬다. knowledge에 쓰는 기기는 하나여야 한다.
const repo = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'role-test-'));
const env = (extra = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, KNOWLEDGE_DIR: path.join(tmp, 'knowledge'), ASSETS_DIR: path.join(tmp, 'assets'), STATE_DIR: path.join(tmp, 'state'), INDEX_DB: path.join(tmp, 'index.db'), BROWSER_PROFILE: path.join(tmp, 'profile'), OLLAMA_URL: 'http://127.0.0.1:9', ...extra });
// 거부하지 않고 서버가 떠 버리면 끝나지 않는다. 제한 시간으로 실패하게 둔다
const cli = (e, ...args) => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: repo, env: e, encoding: 'utf8', timeout: 20000 });

test('serve refuses to start unless the machine is marked production', () => {
  for (const extra of [{}, { PIPELINE_ROLE: 'development' }, { PIPELINE_ROLE: 'Production ' }]) {
    const r = cli(env(extra), 'serve');
    assert.equal(r.status, 1, `PIPELINE_ROLE=${JSON.stringify(extra.PIPELINE_ROLE)}: ${r.stderr}`);
    assert.match(r.stderr, /serve는 운영 기기에서만 실행합니다/);
  }
  assert.equal(fs.existsSync(path.join(tmp, 'knowledge')), false, 'nothing was initialised');
  assert.equal(fs.existsSync(path.join(tmp, 'state')), false, 'no state was written');
});

test('doctor tells a development machine from a production one', () => {
  const dev = cli(env(), 'doctor');
  assert.match(dev.stdout, /✅ 운영 기기 표시: 없음 — 개발용/);
  assert.doesNotMatch(dev.stdout, /launchd 서비스: 등록 안 됨/, 'an unregistered service is normal on a development machine');
  const prod = cli(env({ PIPELINE_ROLE: 'production' }), 'doctor');
  assert.match(prod.stdout, /✅ 운영 기기 표시: production/);
});
