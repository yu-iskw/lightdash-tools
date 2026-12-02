/**
 * Serves each profile's playbooks as MCP Skills (SEP-2640) from the same markdown
 * getters that the playbook resources use. Skill files are built on first request
 * and then cached in memory.
 */

import { posix } from 'node:path';

import { SkillsExtension, skillEntry } from '@modelcontextprotocol/server/ext/skills';

import type { ProfileId } from '../types.js';
import type { Skill, SkillSource } from '@modelcontextprotocol/server/ext/skills';

const SKILL_URI_BASE = 'skill://';
const SKILL_MANIFEST = 'SKILL.md';
const SKILL_INDEX = 'references/index.md';
const SKILL_MIME_TYPE = 'text/markdown' as const;
/** Upper bound on the skill description length. Longer text is truncated. */
const SKILL_DESCRIPTION_MAX_CHARS = 1024;

export type PlaybookSkillTopic = {
  /** Topic id as used in `lightdash://playbooks/<profile>/<id>` URIs. */
  id: string;
  description: string;
  getMarkdown: () => string;
};

export type PlaybookSkillInput = {
  profileId: ProfileId;
  /** Display name, e.g. `Content-reader`. */
  profileTitle: string;
  coreDescription: string;
  getCoreMarkdown: () => string;
  getIndexMarkdown: () => string;
  topics: readonly PlaybookSkillTopic[];
  cacheTtlMs: number;
};

export function playbookSkillName(profileId: ProfileId): string {
  return `lightdash-${profileId}`;
}

/** `recovery/preview-stale` becomes `references/recovery-preview-stale.md`. */
function referenceFilePath(topicId: string): string {
  return `references/${topicId.split('/').join('-')}.md`;
}

/** Drops the `URI:` line that identifies a resource; a skill is addressed by its own URI. */
function stripResourceUriLine(markdown: string): string {
  return markdown.replace(/^URI:.*\r?\n/m, '');
}

/**
 * Rewrites same-profile playbook links so they resolve from the file they appear in.
 * Links to other profiles stay as resource URIs, which the server still serves.
 * A same-profile link to a topic that does not exist throws, so broken content fails loudly.
 */
function rewritePlaybookLinks(
  markdown: string,
  profileId: string,
  topicIds: ReadonlySet<string>,
  fromFile: string,
): string {
  const pattern = /lightdash:\/\/playbooks\/([a-z0-9/_-]+)/g;
  return markdown.replace(pattern, (link: string, path: string): string => {
    const [linkedProfile, ...topicParts] = path.split('/');
    if (linkedProfile !== profileId) {
      return link;
    }
    const topicId = topicParts.join('/');
    let target: string;
    if (topicId === '') {
      target = SKILL_INDEX;
    } else if (topicId === 'core') {
      target = SKILL_MANIFEST;
    } else if (topicIds.has(topicId)) {
      target = referenceFilePath(topicId);
    } else {
      throw new Error(`Playbook link to unknown topic "${topicId}" in profile "${profileId}"`);
    }
    return posix.relative(posix.dirname(fromFile), target);
  });
}

function skillDescription(input: PlaybookSkillInput): string {
  const topics = input.topics.map((topic) => topic.description).join('; ');
  const text = `${input.profileTitle} Lightdash workflows: ${input.coreDescription}. Topics: ${topics}.`;
  return text.slice(0, SKILL_DESCRIPTION_MAX_CHARS);
}

/** Files of one skill, keyed by path inside the skill folder. */
export function buildPlaybookSkillFiles(input: PlaybookSkillInput): Record<string, string> {
  const topicIds = new Set(input.topics.map((topic) => topic.id));
  const rewrite = (markdown: string, fromFile: string): string =>
    rewritePlaybookLinks(stripResourceUriLine(markdown), input.profileId, topicIds, fromFile);

  // JSON strings are valid YAML double-quoted scalars, so descriptions with colons stay safe.
  const frontmatter = [
    '---',
    `name: ${playbookSkillName(input.profileId)}`,
    `description: ${JSON.stringify(skillDescription(input))}`,
    '---',
  ].join('\n');

  const entries: Array<[string, string]> = [
    [SKILL_MANIFEST, `${frontmatter}\n\n${rewrite(input.getCoreMarkdown(), SKILL_MANIFEST)}`],
    [SKILL_INDEX, rewrite(input.getIndexMarkdown(), SKILL_INDEX)],
  ];
  for (const topic of input.topics) {
    const path = referenceFilePath(topic.id);
    entries.push([path, rewrite(topic.getMarkdown(), path)]);
  }
  return Object.fromEntries(entries);
}

type BuiltSkill = {
  entry: Skill;
  /** Served file content by `skill://` URI. */
  files: ReadonlyMap<string, string>;
};

async function buildSkill(input: PlaybookSkillInput): Promise<BuiltSkill> {
  const folder = playbookSkillName(input.profileId);
  const files = buildPlaybookSkillFiles(input);
  // skillEntry throws on an invalid entry, so a bad skill fails on first use.
  const entry = await skillEntry(folder, files);
  const served = new Map(
    Object.entries(files).map(([path, text]) => [`${SKILL_URI_BASE}${folder}/${path}`, text]),
  );
  return { entry, files: served };
}

/**
 * A skills extension for one profile. Construct it once per profile and attach it to
 * every server that profile creates. Construction reads no markdown.
 */
export function createPlaybookSkillsExtension(input: PlaybookSkillInput): SkillsExtension {
  // A failed build is cached too, so a bad playbook fails every request until restart.
  // The all-profiles protocol test catches that in CI before it ships.
  let built: Promise<BuiltSkill> | undefined;
  const load = (): Promise<BuiltSkill> => {
    built ??= buildSkill(input);
    return built;
  };

  const source: SkillSource = {
    async list() {
      return { skills: [(await load()).entry] };
    },
    async get(uri) {
      const { entry } = await load();
      return entry.uri === uri ? entry : undefined;
    },
    async read(uri) {
      const text = (await load()).files.get(uri);
      return text === undefined ? undefined : { text, mimeType: SKILL_MIME_TYPE };
    },
  };

  return new SkillsExtension({
    source,
    strict: true,
    cacheHint: { cacheScope: 'public', ttlMs: input.cacheTtlMs },
  });
}
