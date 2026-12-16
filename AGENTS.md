# Repository instructions

## Hard invariants & verification gate
- **Verification gate:** Run `npm run check` (`tsc --noEmit` + `node --test tests/*.test.mjs`, including `tests/boundaries.pbt.test.mjs`) before committing or reporting ready. See [.agents/skills/info-processing-verify/SKILL.md](.agents/skills/info-processing-verify/SKILL.md).
- **Outer guardrail:** Node 22.18+ runs `.ts` directly via type stripping; keep `tsconfig.json` (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`) green. Never use plain `fetch` for user-supplied URLs (`src/url-guard.ts`).
- **Single writer & human gates:** Only pipeline stages write to `KNOWLEDGE_DIR` under `withLock('pipeline')`. Never modify committed `raw/` files, weaken `verifyAll`/audit gates, or expose approval/delete tools over MCP.
- **Gated ship:** Never `git push`, open/merge PRs, or run `scripts/deploy.sh` without explicit owner approval. Detailed architecture lives in [CLAUDE.md](CLAUDE.md) and [PLAN.md](PLAN.md).

## Knowledge-first policy
For important planning, analysis, research and decisions in any domain/project, first evaluate whether stored knowledge is useful. If the `knowledge` MCP is available, search it, inspect relevant notes and trace important claims to their source. When recency matters, compare with current authoritative web information. Separate sourced facts, author claims, assumptions and recommendations. Do not claim that MCP tools ran if unavailable.

Follow [docs/knowledge-use-policy.md](docs/knowledge-use-policy.md). This is repository-scoped guidance, not a ChatGPT-global setting. Do not modify secret files or invoke knowledge write tools without a task that requires it.
