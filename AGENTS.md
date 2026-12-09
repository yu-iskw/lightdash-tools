# Agent Instructions

## Project Overview

This repository is a production-ready TypeScript monorepo template.
It uses pnpm workspaces, Node.js (see `.node-version`), Trunk, Vitest, and GitHub Actions.
Use this file as the shared quick reference for Cursor, Claude Code, Codex, and Gemini CLI.

## When documentation and code disagree

When a repository's documentation and its existing code disagree, follow the conventions used in the existing code, and in your final reply point out each inconsistency you found between the documentation and the code.

"Documentation" includes this file, `CLAUDE.md`, editor rules, READMEs, `docs/`, ADRs, RFCs, and code comments. Treat what they say about the code as claims to check against the code, not as facts.

- **Documented target state wins only when it is explicit.** Follow the documentation instead of the code only when the documentation says the code is legacy or a migration is in progress. For example: a "migration in progress", "legacy", or "deprecated" marker, `@deprecated` on the code you would copy, or an ADR/RFC with status _Accepted_ that is not superseded and is newer than the code it replaces. Ignore ADRs/RFCs that are _Proposed_, _Rejected_, _Deprecated_, or _Superseded_. Follow the superseding one.
- **When you can't tell which is current,** compare recency (`git log -1 --format=%cs -- <doc>` vs the code paths). Prefer the newer source, and say that you did. If the choice changes behavior and is still unclear, ask before proceeding.
- **Scope.** Apply the convention you choose to the code you are writing or changing. Don't rewrite working code, and don't edit documentation just to make the two agree, unless the task asks for it.
- **Process and safety rules still apply.** Commands to run, quality gates, review/merge rules, and security constraints in this file are not descriptions of the code. Follow them.
- **Report.** In your final reply (and in the PR description, if you open one), list each inconsistency: the document and section, what the code actually does, which one you followed, and why.

## Self-Documentation Protocol

**Every AI agent working in this repository MUST update `AGENTS.md` at the end of any task where something non-obvious was learned.** Claude Code-specific notes go in `CLAUDE.md` under `## Claude Code` → **Recent Learnings** (see the shim import). This creates shared memory that improves every future session.

### When to update

Update whenever you discover any of the following during a task:

- A tool, command, or API behaved differently than you expected
- A workaround was required that is not obvious from the code
- A pattern or convention was corrected or clarified
- A PR/code review caught a bug caused by a wrong assumption
- An environment constraint changed the normal workflow

### What to update

| Learning type                                        | File to update | Section                                       |
| :--------------------------------------------------- | :------------- | :-------------------------------------------- |
| Environment/tool/pattern issues affecting all agents | `AGENTS.md`    | **Common Gotchas**                            |
| Broadly applicable to all agents and tools           | `AGENTS.md`    | **Common Gotchas**                            |
| Claude Code-specific observations                    | `CLAUDE.md`    | **Recent Learnings** (under `## Claude Code`) |

### Format rules

- `AGENTS.md` → Common Gotchas: concise bullet (`- **Topic:** explanation in 1–3 sentences.`). Keep the section ≤30 lines — replace an obsolete bullet rather than append forever. Profile/ADR depth belongs in `docs/adr` and `docs/profiles`, not here.
- `CLAUDE.md` → Recent Learnings only: dated entry (`- [YYYY-MM-DD]: explanation in 1–3 sentences.`) under `## Claude Code`. Do not grow the shim with shared guidance; add that here instead.
- Commit doc updates together with the fix, or in a separate `docs:` commit.

## Setup Commands

```bash
pnpm install       # Install all dependencies
pnpm build         # Build all packages
pnpm test          # Run Vitest with v8 coverage and threshold checks
pnpm test:fast     # Vitest without coverage (local iteration only)
pnpm lint          # Trunk (@trunkio/launcher) + lint:local (eslint, knip, package.json, prettier)
pnpm lint:eslint   # ESLint only
pnpm knip          # Unused exports, files, and dependencies
pnpm trunk:install # Fetch Trunk-managed linters (run once after pnpm install)
pnpm verify        # Alias for verify:pr (default before commit)
pnpm verify:quick  # Fast loop: build → test → lint:local
pnpm verify:pr     # Pre-PR gate: validations → build → test → lint:local
pnpm verify:ci     # Full CI parity: verify:pr + lint:trunk (OSV, Trivy, markdown, YAML)
pnpm format        # Auto-format code via Trunk
pnpm clean         # Clean build artifacts
```

## Quality Gates

Unless the user explicitly narrows scope, run the relevant gates from the repository root before claiming completion:

1. `pnpm test` for Vitest with coverage (thresholds in [`coverage-thresholds.mjs`](coverage-thresholds.mjs)).
2. `pnpm lint:eslint` and `pnpm knip` for TypeScript hygiene.
3. `pnpm build` when the change spans package exports, shared types, or publish-shaped behavior.
4. `pnpm verify:pr` (or `pnpm verify`) before commit. Use `pnpm verify:ci` to match CI including Trunk OSV/Trivy. See [local-ci-parity.md](.claude/skills/common-references/local-ci-parity.md).
5. `pnpm lint` when touching Markdown, YAML, `.trunk/`, lockfiles, or GitHub workflow files.

Root [`eslint.config.mjs`](eslint.config.mjs) layers import-x, SonarJS, security, unicorn, eslint-comments, and Vitest rules on top of `@typescript-eslint` (dbt-tools-ts pattern). It enforces `@typescript-eslint/no-deprecated` on CLI and MCP (ADR-0009). [`knip.json`](knip.json) maps workspace entrypoints (CLI/MCP bins, tests, scripts) so agents can detect unused exports and dependencies without manual inventory.

## Code Style

- Use TypeScript for all code.
- Follow project ESLint/Prettier configuration (managed via Trunk).
- Use functional programming patterns where appropriate.
- Use `PascalCase` for classes/interfaces and `camelCase` for functions/variables.
- Use `kebab-case` for file names (for example: `user-service.ts`).

## Testing

- Use Vitest for unit and integration tests.
- Write tests in `tests/` or alongside source files as `*.test.ts`.
- Run `pnpm test` before committing (includes coverage; reports under `coverage/`).
- Use `pnpm test:fast` only for tight local loops — CI and `pnpm verify` use `pnpm test`.
- Global coverage floors live in [`coverage-thresholds.mjs`](coverage-thresholds.mjs); raise them as coverage improves.

## Git And PR Workflow

- Create feature branches from `main`.
- Run `pnpm verify:quick` (or `pnpm verify` before larger changes) before commit.
- Commit format: `type(scope): description` (for example: `feat(ui): add new button component`).
- Commit types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`.
- Use `manage-changelog` when `changie` is available.
- **Decision Documentation**:
  - Use **ADRs** for "Why" (Architecture/Strategy).
- Store ADRs in `docs/adr` and use `manage-adr` when `adr-tools` is available.

## Agent Context (Lightdash CLI / MCP)

When using the Lightdash CLI or MCP tools, read [docs/operators/agent-context.md](docs/operators/agent-context.md) for agent-specific invariants (dry-run, allowlist, field masks, schema introspection).

## Architecture

- Monorepo packages live in `packages/*`.
- CI workflows live in `.github/workflows/`.
- Claude-specific config lives in `.claude/`.
- Cursor-specific config lives in `.cursor/`.

## Decision Documentation Hierarchy

We maintain a clear hierarchy for documenting decisions:

1. **Architecture Decision Records (ADR)** (`docs/adr`): Focus on the **Why**. Document high-level architectural choices, strategic direction, and non-obvious trade-offs.
2. **Code** (`packages/*`): Focus on the **What**. The implementation itself.

**Rule of Thumb**: If it's about architecture or strategy, use an ADR. If it's about implementation details or specific features, document in design docs, README, or code. Refer to `.claude/skills/manage-adr/references/adr-granularity.md` for more details.

## Package Naming

- Project scope is `@lightdash-tools`; root package name is `@lightdash-tools`.
- Workspace packages must be named `@lightdash-tools/<dirname>` (for example, `packages/common` → `@lightdash-tools/common`).
- Run `pnpm validate:names` before submitting PRs that touch package names or add packages.

## Subagents

| Agent                    | Purpose                                                      |
| :----------------------- | :----------------------------------------------------------- |
| `project-manager`        | Unified project management: changelog, ADR.                  |
| `verifier`               | Run build, lint, and test verification cycles.               |
| `code-reviewer`          | Review code quality and security concerns.                   |
| `parallel-executor`      | Orchestrate parallel task execution.                         |
| `parallel-tasks-planner` | Decompose work into isolated parallel tasks.                 |
| `task-worker`            | Execute a single isolated subtask with clear file ownership. |

## Key Skills

| Skill                          | Purpose                                                                        |
| :----------------------------- | :----------------------------------------------------------------------------- |
| `manage-adr`                   | Manage ADRs in `docs/adr` (`adr-tools` required).                              |
| `manage-changelog`             | Manage changelog workflows with Changie (`changie` required).                  |
| `build-and-fix`                | Build the repo and resolve build/type errors quickly.                          |
| `clean-project`                | Hard-reset the dev environment (node_modules, lockfiles, etc.).                |
| `develop-mcp-server-ts`        | Standardized workflow for building MCP server TypeScript packages.             |
| `fix-issue`                    | Handle a GitHub issue end-to-end.                                              |
| `gen-mcp-tool`                 | Scaffold a new Lightdash MCP tool.                                             |
| `generate-openapi-types`       | Generate or refresh TypeScript types from OpenAPI.                             |
| `improve-claude-config`        | Self-improvement for Claude Code configuration in this repo.                   |
| `initialize-project`           | Initialize a new project from the template (rename packages, update metadata). |
| `lightdash-api-discovery`      | Discover and understand Lightdash API surfaces.                                |
| `lint-and-fix`                 | Run linting/formatting checks and fix violations.                              |
| `manage-package-versions`      | Consistently manage package versions across the monorepo.                      |
| `node-upgrade`                 | Safely upgrade Node.js dependencies in pnpm workspaces.                        |
| `security-vulnerability-audit` | Audit security vulnerabilities using Trunk (Trivy and OSV-scanner).            |
| `setup-dev-env`                | Prepare local Node.js, pnpm, and Trunk tooling.                                |
| `sync-openapi-types`           | Regenerate the Lightdash OpenAPI types pin and generated output.               |
| `test-and-fix`                 | Run tests and fix regressions or failing cases.                                |
| `problem-solving`              | Run structured issue analysis and reporting (global skill).                    |

Additional skills may live under `.claude/skills/`; prefer the table above for repo-local workflows.

## Common Gotchas

- Use `pnpm` only (not npm/yarn). Enable Corepack if `pnpm` is missing.
- pnpm version drift: a global pnpm newer than the `packageManager` pin rewrites `packageManager` and re-resolves unrelated deps and the lockfile. Run installs as `npx -y pnpm@12.28.0 …` and check `git status` for unrelated manifest or lock changes. If pnpm prints "Already up to date" but the lock lacks your edit, delete `node_modules/.pnpm-workspace-state-v1.json` and rerun. `pnpm self-update` under a Corepack shim fails with `ERR_PNPM_CANT_SELF_UPDATE_IN_COREPACK`; update with `corepack use pnpm@<version>` or a non-Corepack pnpm.
- Corepack: if you invoke commands via `corepack pnpm ...`, run `corepack enable` before repo scripts that shell out to nested `pnpm` (for example `pnpm build`), or those nested calls fail with `pnpm: not found`.
- Trunk: `@trunkio/launcher` + `pnpm trunk:install`; restricted network → `pnpm lint:eslint` / `format:eslint` / `format:prettier`. CI Trunk fails on any _new_ ESLint warning in touched files (e.g. `security/detect-object-injection`), though `pnpm lint:eslint` exits 0 on warnings — clear warnings before pushing.
- pnpm v12: `overrides` live in `pnpm-workspace.yaml`; keep lockfile committed; `packageManager` is `pnpm@12.28.0`. The lockfile is two YAML documents (`packageManagerDependencies`, then `lockfileVersion: '9.0'`). Bump the pin and regenerate the lockfile together. CI uses `pnpm/action-setup` v6.1.1 or newer so pnpm 12 installs. Use exact pins (or `~`) for security bumps — `>=x.y.z` can pull the next major and will not lift an already-locked older release that still satisfies the floor. `pnpm audit --fix` can rewrite an importer specifier and break `--frozen-lockfile`; that install is the gate, not a custom lockfile parser.
- Build before ESLint (`dist/` resolves); prefer root `pnpm exec vitest run <files>` over per-package `test:fast`.
- Changie: `kindFormat: '### {{.Kind}}'`; fragments use kind keys (`feat`/`fix`), not Keep-a-Changelog labels. After `changie merge`, Trunk/Prettier reformats CHANGELOG.md (`*` → `-`, blank lines).
- `pnpm -r version` needs a clean tree — bump `packages/*/package.json` versions directly if dirty.
- Agent surface: MCP profiles own mounts via `tools: ToolModule[]` imports (ADR-0022); irrecoverable tool ids stay on `IRRECOVERABLE_TOOL_DENYLIST` (ADR-0004). AI-agent tools colocate by client resource (`agents.ts` inventory+preferences+create/update, `documents.ts` knowledge CRUD, `router.ts` AI Router, `threads.ts` read+write, `evaluations.ts`) — do not add `chat.ts`/`preferences.ts`. **ai-agent-ops:** `create_project_agent` dual-gate — form elicitation when capable, else `preview_create_agent`→`confirm_create_agent`→create with `createConfirmToken` (ADR-0034); knowledge docs via `create_agent_document` (inline JSON, 20KB, agent-scoped route, ADR-0035); secure defaults shared with CLI/agentops; tags are dbt/Lightdash explore tags (not explore names) — verify with `get_explore_access_summary`; agent delete stays CLI. Conversation writes and AI Router pass `retry: { maxRetries: 0 }` as HttpClient's 4th argument. **ai-agent-chat:** named/hint → preferences → `route_agent` → single-agent or ask user; `create_agent_thread` requires `prompt`; first turn create→generate, follow-ups message→generate (ADR-0030).
- MCP SDK: `@modelcontextprotocol/node` 2.1.2 drops the `hono` peer and requires `@modelcontextprotocol/server` `^2.4.0`. The axios version that installs is the `pnpm-workspace.yaml` override.
- MCP: `registerToolSafe()` only; CLI: `wrapAction()`; serving profile via `bindServerProfile` + profile `tools` array.
- MCP progress (SDK v2): emit via `ctx.mcpReq.notify` when `mcpReq._meta.progressToken` is set — there is no top-level `sendNotification` on `ServerContext` (ADR-0023).
- Guardrails return `_lightdashBlocked`; upstream failures are coded `UPSTREAM_*` / `RATE_LIMITED`, not blocked markers.
- Env: `LIGHTDASH_TOOLS_*`; shared allowlist `LIGHTDASH_TOOLS_ALLOWED_PROJECT_UUIDS`; obsolete allowlist names fail closed. MCP HTTP listen: `LIGHTDASH_TOOLS_MCP_HTTP_PORT`, else platform `PORT` (Cloud Run), else `3100`. Launch via `npx`/`pnpm dlx`/`lightdash-mcp` — not `pnpm exec @lightdash-tools/mcp`.
- Stdio: `lightdash-mcp stdio --profile <id>` only — no default; `http` mounts all profiles unless `LIGHTDASH_TOOLS_MCP_PROFILES` is set (comma-separated ids; unset = all). Prompt context default `compact`; override with `LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT` / `--prompt-context` (`compatible`|`embedded`; ADR-0025).
- Audit: `initAuditLog()` once at startup; unset `LIGHTDASH_TOOLS_AUDIT_LOG` → JSON audit on stderr (Cloud Run).
- Stateless MCP HTTP (ADR-0019): no SessionStore; obsolete `LIGHTDASH_TOOLS_MCP_STORE` / `LIGHTDASH_TOOLS_MCP_REDIS_URL` fail closed. Optional OAuth refresh needs a Postgres, Redis, or Firestore store (ADR-0037); `sealed` was removed (ADR-0040) and fails closed. The resource server stays stateless. The `/oauth/*` handshake (consent, pending authorizations, codes) stays in memory: run one replica, since session affinity is best effort. Client registrations follow the store when refresh is enabled. Local Compose selects that store with a profile of the same name (`COMPOSE_PROFILES`); `docker-compose.dev.yml` injects the in-network URL (`localhost` does not reach a sibling container).
- **OAuth broker (ADR-0040).** Consent page is always shown (no skip setting). Token/consent bodies are form-only, `/oauth/register` JSON-only (test helper `registerReq`); the broker grants no scopes: non-empty `scope` → `invalid_scope` (authorize redirects, refresh 400). One origin (`PUBLIC_URL`) for issuer, AS metadata and MCP resources; `LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS` was removed and fails closed. Errors redirect only after `redirect_uri` validates (allowlist: https, loopback http, reverse-domain schemes, `cursor:`); loopback redirects (incl. `localhost`) may change port for every client; `code_challenge_method=S256` must be explicit; the broker sends its own S256 PKCE upstream (strict Lightdash orgs require it). DCR rejects explicit non-public metadata (`invalid_client_metadata`); the code exchange ignores `scope` (RFC 6749 §3.2) and mints the access token before storing the refresh grant. Refresh records `clientKind` and re-checks the current policy for it. A managed client name is a registration label, not an authenticated identity. Route tests must drive authorize → consent POST (with `__Host-` cookie and `Origin`) → callback (auth cookie) via `test-broker-flow.ts`; stub upstream `fetch` with a real `Response` (bounded reader). The consent page must use `Referrer-Policy: same-origin`: under `no-referrer` browsers send `Origin: null` on its own approve POST, which `isSameOriginPost` rejects. Refresh retries only `not_dispatched` (connect-phase errors); 5xx/timeout/malformed and a store-mode client/resource mismatch revoke the family; a replayed code is only rejected.
- Content-developer: do not edit proposed body after preview (hash mismatch ≠ TTL); see ADR-0014/0019. Table-calc `fieldId`s must come from `get_chart_as_code` — preview/confirm do not prove they exist. Prefer cloned `generationType: periodOverPeriod` metrics over inventing PoP; do not set `verified` / `preserveVerification` unless the user asks.
- **Content-developer rename (ADR-0036).** `preview_rename` mints an HMAC `previewToken` of kind `rename`, and a field rename's `to` must come from the `list_rename_fields` dropdown. A project field rename needs `model` plus full ids prefixed by that explore (`orders_status`). `rename_project` posts the short names to `POST /rename`, returns `PREVIEW_STALE` when a fresh preview changes the uuid lists, and otherwise returns `jobId` without polling. `from` and `to` are `[a-z0-9_]+` because chart rename compiles `from` as a regex. Run `lightdash download` after a rename when as-code content lives in git.
- content-reader: prefer `list_verified_content` (GET `…/content-verification`) for trusted seeds; `search_content` has no `verifiedOnly` filter. Dashboard `sql_chart` tiles run via `run_dashboard_tile` (ADR-0028); standalone `run_chart` SQL stays off; `dateZoom` is ignored on SQL tiles. Authored SQL reveal is opt-in `includeArtifacts=["sql"]` as a separate MCP resource (ADR-0032); run/poll default `['data']` keeps rows out of the summary envelope.
- OpenAPI lists are wrapped (`results.data.<key>`); bump `config/lightdash-openapi-ref.txt` (40-char commit SHA for releases) before `generate:types` — never hand-edit generated types. Hand-written `ContentType` unions (client search params, MCP Zod enums, CLI `--type`) are not checked by `tsc`, so an enum widening can leave the build green.
- MCP tests are CJS under `tsc` — no `import.meta`; stdio smoke spawns `dist/bin.js` with an explicit profile arg. Nested semantic fieldIds: STRUCT on baseTable (`.`→`__`); ARRAY UNNEST join tables need `list_dimensions` `baseTableOnly=false` (ids like `{base}__payments_payment_method`, not `{base}_payments__…`); `toFieldId` uses `split('.').join('__')` (es2017, not `replaceAll`). `compile_query` / `run_metric_query` fill missing FilterGroup/FilterRule `id`s (`ensureFilterIds`) and default missing `tableCalculations` / `sorts` to `[]`. Filter operators are `notNull`/`isNull`, not `isNotNull`. `compile_query` sets `isError` on empty SELECT, compiled SQL `/* ERROR:` comments (unknown filter fieldIds), or missing SELECT aliases. SELECT-alias guard matches `` ` `` / `"` / plain `AS` aliases and skips when zero aliases parse (CTE/first-`FROM` heuristic).
- Knip: keep type-barrel `ignoreIssues`; delete unused intermediate re-exports rather than broaden ignores.
- GPG: agent commit/rebase can hang on pinentry; rebase may ignore `commit.gpgsign=false` — finish with `git commit --no-gpg-sign`.
- Profile depth, inventories, and binding why → [`docs/adr`](docs/adr) + [`docs/profiles`](docs/profiles) (not here).
