/**
 * Protocol contract: legacy (InMemoryTransport / initialize) and modern
 * (createMcpHandler + StreamableHTTPClientTransport with versionNegotiation).
 * No Lightdash network calls — stub McpContextProvider only.
 */
import { posix } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { createMcpHandler, InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';

import { getProfile, PROFILES } from './profiles/index.js';
import { playbookSkillName } from './profiles/lib/playbook-skills.js';
import { createLightdashMcpServer } from './server/server.js';
import { TOOL_PREFIX } from './tools/shared.js';

import type { ProfileId } from './profiles/types.js';
import type { McpContextProvider } from './server/request-context.js';
import type { McpHttpHandler, McpServer } from '@modelcontextprotocol/server';

const EXPECTED_TOOL_COUNT = getProfile('semantic-layer').tools.length;

function createStubContextProvider(): McpContextProvider {
  return {
    getContext: async () => ({
      lightdashClient: {} as never,
      auth: { mode: 'env' as const },
    }),
  };
}

async function connectViaHandlerFetch(handler: McpHttpHandler, client: Client): Promise<void> {
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  await client.connect(transport);
}

/** Relative markdown links whose target is not a file in the skill, as `file -> link`. */
function unresolvedSkillLinks(files: Record<string, string>): string[] {
  const broken: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const link = match[1] ?? '';
      if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith('#')) {
        continue;
      }
      const target = posix.normalize(posix.join(posix.dirname(file), link));
      if (!(target in files)) {
        broken.push(`${file} -> ${link}`);
      }
    }
  }
  return broken;
}

describe('MCP protocol contract (legacy InMemoryTransport)', () => {
  let server: McpServer | undefined;
  let mcpClient: Client | undefined;

  afterEach(async () => {
    await mcpClient?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    mcpClient = undefined;
    server = undefined;
  });

  it('initialize and tools/list expose lightdash_ tools including list_projects', async () => {
    const contextProvider = createStubContextProvider();
    server = createLightdashMcpServer(contextProvider);

    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    mcpClient = new Client({ name: 'protocol-contract-test', version: '0.0.0' });
    await mcpClient.connect(clientTransport);

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);
    expect(tools.every((t) => t.name.startsWith(TOOL_PREFIX))).toBe(true);
    expect(tools.some((t) => t.name === `${TOOL_PREFIX}list_projects`)).toBe(true);
    expect(tools.some((t) => t.name === `${TOOL_PREFIX}compile_query`)).toBe(true);
  });
});

describe('MCP protocol contract (modern createMcpHandler)', () => {
  let handler: McpHttpHandler | undefined;
  let mcpClient: Client | undefined;

  afterEach(async () => {
    await mcpClient?.close().catch(() => undefined);
    await handler?.close().catch(() => undefined);
    mcpClient = undefined;
    handler = undefined;
  });

  it('discovers 2026-07-28 then tools/list via handler.fetch', async () => {
    const contextProvider = createStubContextProvider();
    handler = createMcpHandler(() => createLightdashMcpServer(contextProvider), {
      legacy: 'stateless',
    });

    mcpClient = new Client(
      { name: 'protocol-contract-modern', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    await connectViaHandlerFetch(handler, mcpClient);

    expect(mcpClient.getProtocolEra()).toBe('modern');

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);
    expect(tools.every((t) => t.name.startsWith(TOOL_PREFIX))).toBe(true);
    expect(tools.some((t) => t.name === `${TOOL_PREFIX}list_projects`)).toBe(true);
  });

  it('legacy:stateless still serves initialize clients on the same factory', async () => {
    const contextProvider = createStubContextProvider();
    handler = createMcpHandler(() => createLightdashMcpServer(contextProvider), {
      legacy: 'stateless',
    });

    // Default Client connects legacy (initialize handshake).
    mcpClient = new Client({ name: 'protocol-contract-legacy-http', version: '0.0.0' });
    await connectViaHandlerFetch(handler, mcpClient);

    expect(mcpClient.getProtocolEra()).toBe('legacy');

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(EXPECTED_TOOL_COUNT);
    expect(tools.some((t) => t.name === `${TOOL_PREFIX}list_projects`)).toBe(true);
  });
});

describe('MCP protocol contract (playbook skills over createMcpHandler)', () => {
  let handler: McpHttpHandler | undefined;
  let mcpClient: Client | undefined;

  afterEach(async () => {
    await mcpClient?.close().catch(() => undefined);
    await handler?.close().catch(() => undefined);
    mcpClient = undefined;
    handler = undefined;
  });

  it.each(Object.keys(PROFILES) as ProfileId[])(
    'lists and verifies the playbook skill for %s',
    async (profileId) => {
      const contextProvider = createStubContextProvider();
      handler = createMcpHandler(
        () => createLightdashMcpServer(contextProvider, { profile: PROFILES[profileId] }),
        {
          legacy: 'stateless',
        },
      );
      mcpClient = new Client(
        { name: 'protocol-contract-skills', version: '0.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      );
      await connectViaHandlerFetch(handler, mcpClient);

      const skills = new SkillsClient(mcpClient);
      expect(skills.supported).toBe(true);

      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills.map((skill) => skill.frontmatter.name)).toEqual([
        playbookSkillName(profileId),
      ]);

      // read() checks size, digest, and frontmatter against the published manifest.
      const [skill] = listing.skills;
      const manifest = await skills.read(skill);
      expect(manifest.text).toContain(`name: ${playbookSkillName(profileId)}`);

      const folderUri = skill.uri.slice(0, -'SKILL.md'.length);
      const resources = Array.isArray(skill.resources) ? skill.resources : [];
      expect(resources.length).toBeGreaterThan(0);
      const files: Record<string, string> = { 'SKILL.md': manifest.text ?? '' };
      for (const resource of resources) {
        const ref = resource.uri.slice(folderUri.length);
        if (ref !== 'SKILL.md') {
          const { text } = await skills.read(skill, ref);
          expect(text).toBeDefined();
          files[ref] = text ?? '';
        }
      }
      expect(unresolvedSkillLinks(files)).toEqual([]);
    },
  );
});
