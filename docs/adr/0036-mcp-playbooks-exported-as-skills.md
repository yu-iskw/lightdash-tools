# 36. MCP playbooks exported as Skills (SEP-2640)

Date: 2026-12-03

## Status

Accepted

Related to [25. MCP progressive disclosure prompt context policies](0025-mcp-progressive-disclosure-prompt-context-policies.md), [19. MCP stateless protocol core without redis ephemeral store](0019-mcp-stateless-protocol-core-without-redis-ephemeral-store.md), [23. request-scoped MCP operation notifications](0023-request-scoped-mcp-operation-notifications.md)

## Context

Each MCP profile already ships markdown playbooks as `lightdash://playbooks/<profile>/…` resources. Hosts only read them when a client chooses to fetch a resource, so the workflows are hard to discover.

The MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640) lets a server publish skills as `SKILL.md` folders (with `references/` files) that clients can list, read, and install. `@modelcontextprotocol/server` 2.4.0 ships `ext/skills`, which validates entries and serves digests.

## Decision

1. **Export each profile's playbooks as one skill**, named `lightdash-<profile>` (for example `lightdash-content-reader`). The core playbook becomes `SKILL.md`; each topic becomes `references/<topic>.md` (`/` in topic ids becomes `-`).
2. **Generate skills in memory from the existing playbook getters.** The markdown is the single source of truth. No build step writes a `dist/skills` copy, so the skill content cannot drift from the resources.
3. **Rewrite same-profile links** (`lightdash://playbooks/<profile>/…`) to in-folder paths. Links to other profiles keep their resource URIs.
4. **Strict validation** through `SkillsExtension` with `strict: true`. An invalid entry fails loudly in tests rather than being silently dropped.
5. **Attach per profile** from `defineProfilePlaybooks`, so all eight profiles get skills without touching their individual files. The extension is always attached, with no feature flag. Every server advertises the extensions capability, adds the `skill://` resource template, and serves `skills/list` and `skills/get`. The existing `resources/list` output is unchanged.
6. **Public cache hint** with the same TTL as the static playbooks.

## Consequences

- Hosts that understand Skills can list and install playbooks as skills. Hosts that do not, keep reading resources as before.
- Skill content is regenerated per process on first use (cheap, string work only).
- Protocol and SDK pins move to `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/client` 2.4.0 (dev), and `@modelcontextprotocol/node` 2.1.2. `hono` is no longer a direct dependency of `@lightdash-tools/mcp`. It now arrives transitively through `@modelcontextprotocol/node` 2.1.x, so it is always installed at runtime. The workspace pins `hono` to the exact patched version 4.13.23 to clear the OSV advisories on 4.13.0.
- Index playbook: the index ships as `references/index.md`, so the topic router is kept.
- Links resolve relative to the file they appear in. The all-profiles protocol test checks that every link in every skill resolves to a file in the skill.
- Host support is not yet verified end to end in Claude Code or Cursor. Treat host-side behavior as unverified until that check is done.

## Alternatives considered

- **Build step writing `dist/skills/`**: duplicate artifacts and a second path to keep in sync. Rejected.
- **Separate hand-written skill files**: duplicate the playbooks. Rejected.
