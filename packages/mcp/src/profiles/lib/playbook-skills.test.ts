import { describe, expect, it } from 'vitest';

import { STATIC_PLAYBOOK_CACHE_TTL_MS } from './playbook-resources.js';
import { buildPlaybookSkillFiles, playbookSkillName } from './playbook-skills.js';

import type { PlaybookSkillInput } from './playbook-skills.js';

const CORE_MARKDOWN = [
  '# Content-reader core',
  '',
  'URI: `lightdash://playbooks/content-reader/core`',
  '',
  'See [discover](lightdash://playbooks/content-reader/discover) and',
  '[the index](lightdash://playbooks/content-reader).',
  'Other profile: lightdash://playbooks/semantic-layer/explore',
].join('\n');

const INDEX_MARKDOWN = [
  '# Content-reader index',
  'URI: `lightdash://playbooks/content-reader`',
  '- [Recovery](lightdash://playbooks/content-reader/recovery/preview-stale)',
].join('\n');

function sampleInput(): PlaybookSkillInput {
  return {
    profileId: 'content-reader',
    profileTitle: 'Content-reader',
    coreDescription: 'Hard bans: no mutations. Tools and budgets',
    getCoreMarkdown: () => CORE_MARKDOWN,
    getIndexMarkdown: () => INDEX_MARKDOWN,
    topics: [
      {
        id: 'recovery/preview-stale',
        description: 'Recover from stale preview',
        getMarkdown: () =>
          'URI: `lightdash://playbooks/content-reader/recovery/preview-stale`\n# Recovery',
      },
      {
        id: 'discover',
        description: 'Intent: discovery',
        getMarkdown: () =>
          '# Discover\nBack to [core](lightdash://playbooks/content-reader/core)\n' +
          'Recover with [recovery](lightdash://playbooks/content-reader/recovery/preview-stale)',
      },
    ],
    cacheTtlMs: STATIC_PLAYBOOK_CACHE_TTL_MS,
  };
}

describe('buildPlaybookSkillFiles', () => {
  it('names the skill folder and frontmatter after the profile', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    expect(playbookSkillName('content-reader')).toBe('lightdash-content-reader');
    expect(files['SKILL.md']).toMatch(/^---\nname: lightdash-content-reader\n/);
  });

  it('quotes the description so YAML stays valid when it contains colons', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    const description = /^description: (.+)$/m.exec(files['SKILL.md'])?.[1];
    expect(description).toBeDefined();
    const value: unknown = JSON.parse(description ?? '""');
    expect(value).toContain('Hard bans: no mutations');
  });

  it('writes the index and one reference per topic with a flat file name', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    expect(Object.keys(files).sort()).toEqual([
      'SKILL.md',
      'references/discover.md',
      'references/index.md',
      'references/recovery-preview-stale.md',
    ]);
  });

  it('drops the URI line from every file', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    for (const content of Object.values(files)) {
      expect(content).not.toMatch(/^URI:/m);
    }
  });

  it('resolves same-profile links relative to the file they appear in', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    // From the skill root, targets live under references/ or at SKILL.md.
    expect(files['SKILL.md']).toContain('[discover](references/discover.md)');
    expect(files['SKILL.md']).toContain('[the index](references/index.md)');
    // From inside references/, paths are relative to that folder.
    expect(files['references/discover.md']).toContain('[core](../SKILL.md)');
    expect(files['references/discover.md']).toContain('[recovery](recovery-preview-stale.md)');
    expect(files['references/index.md']).toContain('[Recovery](recovery-preview-stale.md)');
  });

  it('keeps links to other profiles as resource URIs', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    expect(files['SKILL.md']).toContain('lightdash://playbooks/semantic-layer/explore');
  });

  it('leaves no same-profile resource link behind', () => {
    const files = buildPlaybookSkillFiles(sampleInput());
    for (const content of Object.values(files)) {
      expect(content).not.toContain('lightdash://playbooks/content-reader');
    }
  });

  it('throws when a same-profile link points at a topic that does not exist', () => {
    const input: PlaybookSkillInput = {
      ...sampleInput(),
      getCoreMarkdown: () => 'Broken: lightdash://playbooks/content-reader/missing',
    };
    expect(() => buildPlaybookSkillFiles(input)).toThrow('unknown topic "missing"');
  });
});
