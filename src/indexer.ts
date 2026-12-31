import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { embed } from './llm/runners.ts';
import { ensureDir, hash, log, readDoc, walk } from './util.ts';
import { LINK_RE, verifyAll } from './verify.ts';
import { sectionText } from './distill.ts';
import { EXPLAIN_SECTIONS } from './explain.ts';

/**
 * index.db 는 파생물이다. 지우고 다시 만들어도 knowledge/ 만으로 100% 복원된다.
 * 임베딩은 비용을 아끼려고 별도 캐시(embed-cache.db, 내용 해시 키)를 둔다 — 이것도 지워도 된다.
 */
const SCHEMA = `
CREATE TABLE docs(path TEXT PRIMARY KEY, name TEXT, type TEXT, title TEXT, platform TEXT, tier TEXT,
  created TEXT, updated TEXT, tags TEXT, source TEXT, summary TEXT, body TEXT, data TEXT);
CREATE INDEX docs_name ON docs(name);
CREATE INDEX docs_type ON docs(type, created);
CREATE TABLE links(src TEXT, dst TEXT, dst_path TEXT);
CREATE INDEX links_dst ON links(dst_path);
CREATE INDEX links_src ON links(src);
CREATE VIRTUAL TABLE fts USING fts5(path UNINDEXED, title, body, tokenize='trigram');
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
`;

export function openIndex(): DatabaseSync {
  return new DatabaseSync(config.indexDb, { readOnly: false });
}

function openCache() {
  const db = new DatabaseSync(path.join(path.dirname(config.indexDb), 'embed-cache.db'));
  db.exec('CREATE TABLE IF NOT EXISTS emb(h TEXT PRIMARY KEY, model TEXT, v BLOB)');
  return db;
}

/** 임베딩 묶음 하나(32개)를 기다리는 시간. Ollama가 연결만 받고 답하지 않으면 이만큼만 기다리고 전문 검색만으로 색인한다 */
const EMBED_BATCH_MS = 120_000;

const strOrNull = (v: unknown) => (v == null || typeof v === 'object' ? null : String(v));
const typeOf = (rel: string, data: any) => strOrNull(data.type) || (rel.startsWith('raw/') ? 'raw' : rel.startsWith('topics/') ? 'topic' : 'note');

/** 만들다 만 색인 파일(<색인>.building-<PID>-<난수>와 SQLite 부속 파일)을 지운다. 강제 종료된 프로세스는 스스로 치우지 못한다 */
function dropBuilds(match: (pid: number) => boolean) {
  const dir = path.dirname(config.indexDb);
  const prefix = `${path.basename(config.indexDb)}.building-`;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const pid = f.startsWith(prefix) ? Number(f.slice(prefix.length).match(/^(\d+)-/)?.[1]) : NaN;
    if (pid > 0 && match(pid)) fs.rmSync(path.join(dir, f), { force: true });
  }
}
const isGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: any) {
    return e.code === 'ESRCH';
  }
};

export async function buildIndex(opts: { embeddings?: boolean } = {}) {
  ensureDir(path.dirname(config.indexDb));
  const tmp = `${config.indexDb}.building-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  dropBuilds(isGone);
  const db = new DatabaseSync(tmp);
  let closed = false;
  let renamed = false;
  try {
    db.exec(SCHEMA);
    const files = walk(config.knowledgeDir).filter((f) => !path.relative(config.knowledgeDir, f).startsWith('ops/'));
    const names = new Map<string, string>();
    for (const f of files) names.set(path.basename(f, '.md').normalize('NFC'), path.relative(config.knowledgeDir, f));

    const insDoc = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const insLink = db.prepare('INSERT INTO links VALUES (?,?,?)');
    const insFts = db.prepare('INSERT INTO fts VALUES (?,?,?)');
    const forEmbed: { path: string; text: string }[] = [];
    db.exec('BEGIN');
    for (const f of files) {
      const rel = path.relative(config.knowledgeDir, f);
      // 검색어는 NFC로 맞춰 찾는다. 자모로 풀린 글(macOS·일부 PDF)도 찾히게 색인할 글을 같은 꼴로 바꾼다(경로와 파일은 그대로)
      const doc = readDoc(f);
      const { data } = doc;
      const body = doc.body.normalize('NFC');
      const type = typeOf(rel, data);
      const title = String(data.title || body.match(/^#\s+(.+)$/m)?.[1] || path.basename(f, '.md')).normalize('NFC');
      const summary =
        type === 'source' ? (body.match(/## 요약\n([\s\S]*?)(?=\n## |$)/)?.[1] || '').trim() : type === 'topic' ? String(data.description || '') : type === 'explainer' ? sectionText(body, EXPLAIN_SECTIONS.summary).trim() : '';
      const tags = Array.isArray(data.tags) ? data.tags.map(String) : typeof data.tags === 'string' && data.tags.trim() ? [data.tags.trim()] : [];
      insDoc.run(
        rel,
        path.basename(f, '.md'),
        type,
        title,
        strOrNull(data.platform),
        strOrNull(data.tier),
        String(data.captured || data.created || ''),
        String(data.updated || ''),
        JSON.stringify(tags),
        strOrNull(data.source),
        summary,
        body,
        JSON.stringify(data),
      );
      insFts.run(rel, title, body);
      for (const m of body.matchAll(LINK_RE)) {
        const dst = m[1].trim();
        insLink.run(rel, dst, names.get(dst.normalize('NFC')) || null);
      }
      if (type !== 'raw') forEmbed.push({ path: rel, text: `${title}\n${summary || body}`.slice(0, 2000) });
    }
    db.exec('COMMIT');

    let embedded = 0;
    if (opts.embeddings !== false) {
      db.exec('CREATE TABLE emb(path TEXT PRIMARY KEY, v BLOB)');
      const cache = openCache();
      try {
        const model = config.ollama.embedModel;
        const get = cache.prepare('SELECT v FROM emb WHERE h=? AND model=?');
        const put = cache.prepare('INSERT OR REPLACE INTO emb VALUES (?,?,?)');
        const ins = db.prepare('INSERT INTO emb VALUES (?,?)');
        const missing: { path: string; text: string; h: string }[] = [];
        for (const d of forEmbed) {
          const h = hash(d.text, 16);
          const row = get.get(h, model) as any;
          if (row) ins.run(d.path, row.v);
          else missing.push({ ...d, h });
        }
        for (let i = 0; i < missing.length; i += 32) {
          const batch = missing.slice(i, i + 32);
          const vecs = await embed(batch.map((b) => b.text), EMBED_BATCH_MS);
          if (!vecs) {
            if (i === 0) log('임베딩 사용 불가(서버 또는 모델 없음) → 의미 검색 없이 색인(전문 검색만)');
            break;
          }
          batch.forEach((b, j) => {
            const blob = Buffer.from(new Float32Array(vecs[j]).buffer);
            put.run(b.h, model, blob);
            ins.run(b.path, blob);
          });
        }
        embedded = (db.prepare('SELECT count(*) c FROM emb').get() as any).c;
      } finally {
        cache.close();
      }
    }
    db.prepare('INSERT INTO meta VALUES (?,?)').run('built_at', new Date().toISOString());
    // 전체 검증은 색인을 만들 때 한 번만 돌려 저장한다(운영 화면은 이 값을 읽는다)
    db.prepare('INSERT INTO meta VALUES (?,?)').run('verify_problems', JSON.stringify(verifyAll()));
    db.close();
    closed = true;
    fs.renameSync(tmp, config.indexDb);
    renamed = true;
    log(`색인 완료: 문서 ${files.length}, 임베딩 ${embedded}`);
    return { docs: files.length, embedded };
  } finally {
    if (!closed) {
      try {
        db.close();
      } catch {}
    }
    if (!renamed) for (const end of ['', '-journal', '-wal', '-shm']) fs.rmSync(`${tmp}${end}`, { force: true });
  }
}

export type IndexResult = Awaited<ReturnType<typeof buildIndex>>;

/**
 * 상주 프로세스(serve)용: 색인을 따로 띄운 프로세스에서 만든다. 문서 3,000개에서 4~5초 걸리는 동기 작업이라
 * serve 안에서 돌리면 그동안 웹·MCP가 멈춘다. 다 만든 뒤 파일 이름을 바꾸므로 읽는 쪽은 이전 색인으로 계속 답한다.
 */
export function buildIndexIsolated(opts: { timeoutMs?: number; worker?: string } = {}): Promise<IndexResult> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [opts.worker || path.join(import.meta.dirname, 'index-worker.ts')], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`색인이 ${Math.round(timeoutMs / 60_000)}분 안에 끝나지 않아 중단했습니다`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && child.pid) dropBuilds((pid) => pid === child.pid);
      if (code !== 0) return reject(new Error(`색인 프로세스가 실패했습니다(종료 코드 ${code}). 바로 위 로그에 이유가 있습니다`));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error('색인 결과를 읽지 못했습니다'));
      }
    });
  });
}
