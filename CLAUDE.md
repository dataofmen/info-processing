# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Personal knowledge pipeline: a URL handed to Grok (custom MCP connector calling `capture_url`) or the web UI is captured verbatim on an always-on Mac mini (Playwright + Defuddle), distilled by LLMs into atomic notes and topic maps (MOCs), and served to humans via a web UI and to agents via MCP. Design decisions (D1–D18) and their rationale live in `PLAN.md`; read it before changing pipeline behavior. Current operating setup (Mac mini = 24/7 production and the only writer; dev laptop = code only), pending decisions and unverified items: `docs/handoff-macmini.md`. User-facing docs, comments and log/notify strings are in Korean.

## Commands

TypeScript runs directly via Node's type stripping (Node ≥ 22.18). There is no build step, no `tsc`, and no linter.

```bash
npm ci
npm test                                   # node --test tests/*.test.mjs (same as CI)
node --test tests/cli-tool.test.mjs        # single test file
node --test --test-name-pattern 'either order' tests/cli-tool.test.mjs   # single test

npm run cli -- <cmd>     # init | add <url...> [--deep] [--memo m] | capture [--retry] | process | reflect | run
                         # index [--no-embed] | verify | status | health | ops [--days 3] | retry [--waiting] | login | mcp | web | serve
                         # doctor | backup [--out f] [--with-assets] | restore <f.tar.gz> [--force]
npm run serve            # long-running: web UI (:4321) + MCP HTTP (:4322, Grok entry point) + scheduler
npm run mcp              # MCP over stdio
```

All npm scripts load `.env` via `--env-file-if-exists`. Data defaults to `./data/` (git-ignored); see `.env.example` for paths, ports and LLM provider order.

Run `npm test` before committing changes to `src/cli-tool.ts`, the agy argv in `src/llm/runners.ts`, `tests/`, the `test` script, or `.github/workflows/test.yml` (from `.cursor/skills/info-processing-verify`).

## Architecture

**Two repositories.** This repo is the pipeline code. The canonical data is a separate git repo at `KNOWLEDGE_DIR` (`data/knowledge`, layout created by `src/init.ts`): `raw/YYYY/MM/<id>.md` (immutable originals), `notes/sources/` (source notes), `notes/<slug>.md` (atomic claims), `topics/` (MOCs), `self/` (interest profile, glossary). Assets go to a second repo at `ASSETS_DIR`. The pipeline commits to these repos itself (`gitCommit` in `src/util.ts`, author `info-pipeline`); `GIT_PUSH=1` enables push.

**Single writer.** Only the pipeline stages write to the knowledge repo. The web UI (URL form, file upload) and MCP write tools (`capture_url`, `promote`) only enqueue into `data/queue/*.json` (`src/queue.ts`). Stages in `src/cli.ts` run under one file lock (`withLock('pipeline')`). Keep this invariant when adding entry points.

**Queue state machine** (`src/queue.ts`): `queued → captured → triaged → reduced → done`, plus `failed` and `waiting`. `waiting` means a usage limit, not a failure: `waiting_stage` records where to resume. Dedup is by normalized URL; re-sending with `!`/`--deep` promotes an existing item to `deep` and re-triages it.

**Stages** (`src/stages/`):
- `capture.ts`: Playwright with a dedicated Chrome profile (`src/capture/browser.ts`) + Defuddle extraction (`src/capture/extract.ts`), PDFs via `pdftotext`, images to assets/Imgur (`src/capture/assets.ts`). Writes `raw/` and commits. Successful capture immediately runs `process` in the same run.
- `process.ts`: triage (deep/light/archive; `force_deep` and very short texts skip the LLM) then reduce (deep → atomic claims + source note).
- `reflect.ts`: incremental reflect/reweave across notes, updates topic MOCs.
- Write → `verifyAll({ only: written })` → commit, or `gitRevert` (restores `notes/` and `topics/`) on any problem.
- Queue status advances only after the commit, so anything uncommitted is redone. Every stage starts with `recoverInterrupted` (`src/util.ts`), which discards uncommitted `raw/`, `notes/`, `topics/` left by a killed run. Approved conversation notes (`notes/conversations/`, written uncommitted by MCP review) are committed first and never reverted; `self/` is never touched. Never commit with a bare `git add -A` outside a stage (`initKnowledge` commits only the files it created).

**LLM contract** (`src/llm/runners.ts`): models return JSON only; code writes all files. `ask(order, prompt, validate)` tries providers in order (`LLM_TRIAGE_ORDER`, `LLM_REDUCE_ORDER`, `LLM_REFLECT_ORDER`, `LLM_RELATE_ORDER` (defaults to the reduce order); providers `ollama`, `agy`, `codex`, `claude`). A validation error retries the same provider once. A usage limit (`LimitError`) or unavailability (missing binary, auth expired, timeout) moves to the next provider. If every provider is limited, `LimitError` propagates and the item becomes `waiting`. CLI providers run in a temp sandbox dir with tools disabled.

**agy flag guard** (`src/cli-tool.ts`): `--mode plan` combined with `--disable-slash-commands` is a silent no-op in agy. `CliInvocation` rejects the pair at type level and at runtime (`IncompatibleFlagsError`); use `--sandbox`. A test also asserts `runners.ts` builds agy argv through `CliInvocation`.

**Verification** (`src/verify.ts`), model-independent: frontmatter `type`/`title`, unresolved `[[wikilinks]]` (resolved by basename across the knowledge repo, so basenames must be unique), every `claim` must link each of its `sources`, relation properties must be lists of plain wikilinks to existing claims, every list line in a `topic` must contain a wikilink, and any modification to committed `raw/` files is blocked.

**Derived index** (`src/indexer.ts`): `data/index.db` is SQLite (FTS5 trigram for Korean, links, Ollama embeddings). It is fully rebuildable (`rm data/index.db && npm run cli -- index`). `src/query.ts` is the shared read layer for both `src/mcp.ts` and `src/web/server.ts`.

**Serving**: `src/mcp.ts` exposes the same tools over stdio and HTTP. HTTP is public (Tailscale Funnel :8443 → Grok custom connector), so it rejects every request while `MCP_TOKEN` is empty and accepts the token as `Authorization: Bearer`; the last-path-segment form (`/mcp/<token>`) answers 404 unless `MCP_PATH_TOKEN=1` (tokens in URLs leak into logs). Read tools are annotated read-only. `TOOL_NAMES` in `src/mcp.ts` is the exposed tool list (tested against `tools/list`); never add a tool that approves, deletes or otherwise acts as the human, because the caller is an AI that can be prompt-injected. Each accepted request is logged as JSON-RPC method + tool name only (`describeRpc`), never arguments or the token; rejected requests are summarized once a minute. Servers bind `HOST=127.0.0.1`; the web UI stays tailnet-only via `tailscale serve`, and ChatGPT goes through OpenAI's Secure MCP Tunnel launching stdio (`scripts/setup-chatgpt-tunnel.sh`). `/ops` (`src/ops.ts`) is the 3-day quality dashboard and must not display token values. `src/exposure.ts` reads `tailscale funnel status --json` (async, timeout, never throws): MCP must be funneled (on the `MCP_PUBLIC_URL` port), the web UI must not be, anything else funneled is a warning; `serve` checks every 30 min and notifies only on change, and `doctor` (production only), the 08:00 health message and `/ops` show it. It reports, it never changes Tailscale. A request from a tailnet device does not go through Funnel, so it does not prove the public path works.

**Entry-point safety**: every URL goes through `src/url-guard.ts` (public `http(s)` only; no `file:`, loopback, private, Tailscale, `*.ts.net`/`*.local`), synchronously in `Q.enqueue`, and is enforced at connection time: Node requests use `guardedFetch` (vetted `lookup`, each redirect checked before it is followed), and the automation Chrome routes every request, redirect hop and subrequest through `src/capture/guard-proxy.ts`, so DNS rebinding cannot slip past a separate check. Do not add plain `fetch` calls to user-supplied URLs. Web UI markdown (`toHtml` in `src/web/server.ts`) renders embedded HTML as text and drops non-http(s) link schemes, because PDF text, tweets and LLM output are untrusted. Notifications go to ntfy (`src/notify.ts`, `NTFY_TOPIC`/`NTFY_TOKEN`); there is no Telegram bot.

**Conversation knowledge** (`src/conversation-knowledge.ts`): review-gated. `propose_conversation_knowledge` stores candidates in `data/conversation-candidates/`; only a human approving in the web UI (`/ops/candidates`, tailnet-only, content shown as plain text) writes to `notes/conversations/`. Human-only POSTs (`/ops/candidates/*`, `/ops/relations/*`, `/ops/mcp-token/*`) require `Sec-Fetch-Site: same-origin`, so a plain `curl` from an agent on a tailnet device is refused (a deliberately forged header is not; the tailnet is the trust boundary). There is no approval tool over MCP. Re-index is manual afterwards.

**Typed claim relations** (`src/relations.ts`, `src/stages/relate.ts`, D23): optional claim frontmatter `upstream`, `symmetry_pair`, `contradicts`, each a list of `"[[name]]"` strings only (no aliases, no nested objects; `topics` is not reused, no `up`/`down`). Only the departing claim is written; never write the inverse on the target (Breadcrumbs/Dataview derive it). `runRelate` runs after `runReflect` in the reflect slot for queue items with `relations: 'pending'` (set by reduce, so older items are never backfilled) and `status: 'done'`, offering the new claims plus claims sharing a topic; output goes only to `data/relation-candidates/`. `proposeRelations` drops proposals with unknown names/types, claims that were not offered to the model, or no quote and marks quotes not found in the raw text `quote_check: 'missing'` (compared by code, whitespace/emphasis-insensitive); those cannot be approved until a human supplies a passage that is in the raw. Approval is web-only (`/ops/relations`, same `Sec-Fetch-Site` rule) and only marks the candidate; `applyApproved` writes the list entry plus one `## 관계` line (`- upstream:: [[claim]] — quote ([[source id]])`), verifies and commits that one file, always under the pipeline lock (immediately via `applyApprovedNow`, otherwise at the start of the next stage). Existing untyped `## 관련` links are never promoted.

**Scheduler** is in `serve()` in `src/cli.ts`: a 60 s tick runs named daily slots (process 12:00/19:00/02:00, reflect 03:30, backup 05:00 into `BACKUP_DIR` keeping `BACKUP_KEEP` (run in a child process with a 10 min timeout via `dailyBackupIsolated`, because a blocked folder such as a macOS access prompt on iCloud Drive would otherwise freeze the whole server), health 08:00, login retry 08:10) once per day, tracked in `data/schedule.json`. On start, slots already past today are marked done (not replayed), but pending `captured`/`triaged` items are processed immediately. The pipeline lock (`withLock`) is taken over when its PID is dead or was reused by a process that started after the lock file was written (reboot).

**Deployment**: macOS launchd (`scripts/com.hm.info-pipeline.plist`), installed by `scripts/setup.sh [backup.tar.gz]` (`setup-macmini.sh` is a compatibility wrapper). Only the production machine is marked `PIPELINE_ROLE=production` in `.env`; without it `serve`, `setup.sh` and `deploy.sh` refuse to run, which keeps the single-writer rule across machines (use `npm run cli -- web` to look at the UI on a development checkout). New code reaches production with `scripts/deploy.sh` (checks role, clean `main`, CI of the target commit and that no stage holds the lock, then pull, `npm ci` only if the lockfile changed, restart, wait for the web UI, `doctor`). Restart alone with `launchctl kickstart -k gui/$(id -u)/com.hm.info-pipeline`.

**Portability**: all non-git operational state lives under `config.stateDir` (`STATE_DIR`, default `data/`): queue, lock, `schedule.json`, uploads, conversation candidates, relation candidates. Put new state there and add it to `stateEntries()` in `src/backup.ts`. `backup` bundles that state plus the knowledge repo (`git bundle`; assets with `--with-assets`); it never includes `.env`, the browser profile or `index.db`. `restore` refuses to overwrite existing state without `--force`, never touches an existing repo, and rewrites queue `file` paths to the local uploads dir. `doctor` (`src/doctor.ts`) is read-only and must only report whether a secret is set, never its value (tested).

## Constraints

- Public web content and PDFs only. No internal/company or private data goes into the knowledge repo (D1).
- Secrets (ntfy topic/token, Imgur, MCP token) live only in `.env`.
- For important planning, analysis or research, follow the knowledge-first policy in `AGENTS.md` and `docs/knowledge-use-policy.md`: search the `knowledge` MCP if it is available, trace claims to sources, and never claim a tool ran when it did not. Do not call knowledge write tools unless the task requires it.
