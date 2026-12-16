---
name: info-processing-verify
description: Run the info-processing typecheck, unit, and property-based verification gate before committing or opening a PR. Use when editing src/, tests/, package.json, tsconfig.json, or .github/workflows/test.yml.
---

# info-processing verify

## When to run

Run this from the repository root before committing or declaring a change ready for review, especially when touching:

- `src/**/*.ts` (including `src/cli-tool.ts`, `src/url-guard.ts`, `src/distill.ts`, `src/web/server.ts`, `src/llm/runners.ts`, `src/stages/`)
- `tests/*.test.mjs`
- `package.json`, `tsconfig.json`, or `.github/workflows/test.yml`

## Commands

Node.js 22.18 or newer, from the repository root:

```bash
npm ci
npm run check
```

`npm run check` runs two gates in order:

1. `npm run typecheck` (`tsc --noEmit` with `strict`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`) — enforces Node type-stripping compatibility and compile-time guards such as `CliInvocation` in `src/cli-tool.ts`.
2. `npm test` (`node --test tests/*.test.mjs`) — runs every unit, integration, and property-based boundary test (`assets`, `backup`, `boundaries.pbt`, `cli-tool`, `conversation-knowledge`, `distill`, `efforts`, `entry`, `explain`, `exposure`, `ollama`, `relations`, `restart`, `role`).

Optional single-file run while iterating:

```bash
node --test tests/boundaries.pbt.test.mjs
```

When changing read-only diagnostics or UI rendering, also check `npm run cli -- doctor` against a dev checkout (never run `serve` or `deploy.sh` outside the marked production checkout).

## What failure means

- **TypeScript error in `npm run typecheck`:** Either a type contract broke, non-erasable syntax (such as `enum` or parameter properties) was introduced against Node type stripping, or a forbidden CLI flag pair hit `CliTool`'s compile-time `Gate`.
- **Assertion `fix: use --sandbox instead of --mode plan`:** `--mode plan` was combined with `--disable-slash-commands` in `agy` argv. Pass `--sandbox` instead.
- **Failure in `tests/boundaries.pbt.test.mjs`:** A property-based counterexample violated SSRF protection (`src/url-guard.ts`), XSS/entity sanitization (`src/web/server.ts`), quote/number grounding or chunking (`src/distill.ts`), or URL normalization idempotency (`src/util.ts`). Record the counterexample, replay it deterministically with `{ seed, path }`, and fix the root cause rather than weakening the property.
- **Failure in `tests/conversation-knowledge.test.mjs` or `tests/relations.test.mjs`:** Review-gated candidate ingest or human-only approval invariants broke.
- **Red `test` check in GitHub Actions:** `.github/workflows/test.yml` runs the same `npm ci` + `npm run check`. Never merge until green.
