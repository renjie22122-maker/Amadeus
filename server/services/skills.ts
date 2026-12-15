import { lstat, readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, basename } from 'node:path';
import { parse } from 'yaml';
import type { Skill, SkillSourceStatus } from '../../shared/types.js';
import { assert } from '../foundation/errors.js';
import { Store, id } from '../storage/store.js';
export function parseSkill(text: string) {
  const m = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
  assert(m, 'SKILL_FORMAT', 'SKILL.md requires YAML frontmatter.');
  const meta = parse(m[1]);
  assert(
    typeof meta?.name === 'string' &&
      meta.name.trim() &&
      typeof meta.description === 'string' &&
      meta.description.trim(),
    'SKILL_FORMAT',
    'A skill needs a name and a readable description.',
  );

  const strings = (v: unknown) =>
    (Array.isArray(v) ? v : typeof v === 'string' ? [v] : [])
      .filter((x): x is string => typeof x === 'string')
      .slice(0, 50)
      .map((x) => x.slice(0, 1000));
  const revision = meta.version ?? meta.metadata?.version;
  const version =
    typeof revision === 'string' || typeof revision === 'number'
      ? String(revision).trim().slice(0, 100)
      : '';
  const anyBins = strings(meta.metadata?.openclaw?.requires?.anyBins);
  const verification = meta.verification ?? meta.metadata?.verification;
  const manifest =
    version ||
    anyBins.length ||
    meta.requires ||
    meta.tools ||
    meta['allowed-tools'] ||
    verification ||
    meta.hooks
      ? {
          ...(version ? { version } : {}),
          ...(anyBins.length ? { anyBins } : {}),
          requires: strings(meta.requires),
          tools: strings(meta.tools || meta['allowed-tools']),
          verification: strings(verification),
          hasHooks: !!meta.hooks,
        }
      : undefined;
  return {
    name: meta.name,
    description: meta.description,
    content: m[2],
    ...(manifest ? { manifest } : {}),
  };
}
const digest = (source: string) => createHash('sha256').update(source).digest('hex');

// Managed packages and legacy imports may have no entry digest. Bind reads to
// the imported instructions AND metadata, including frontmatter-only changes.
export function skillReadVersion(skill: Skill) {
  return skill.entryHash ?? digest(JSON.stringify([skill.source, skill.content, skill.manifest]));
}

/** Imported folders keep live supporting files. Do not combine them with a stale entry point. */
export async function verifySkillSource(skill: Skill) {
  if (!skill.entryHash) return;
  const current = await (async () => {
    const stat = await lstat(skill.source);
    if (!stat.isFile() || (skill.entryBytes !== undefined && skill.entryBytes !== stat.size))
      return null;
    return digest(await readFile(skill.source, 'utf8'));
  })().catch(() => null);
  assert(
    current === skill.entryHash,
    'SKILL_SOURCE_CHANGED',
    'The skill entry changed or is unavailable. Reimport the folder before using it.',
    409,
  );
}

export class Skills {
  constructor(private store: Store) {}
  private async entry(path: string) {
    const info = await lstat(path);
    assert(info.isFile(), 'SKILL_FORMAT', 'Choose a regular SKILL.md file.');
    const source = await readFile(path, 'utf8');
    return {
      path,
      parsed: parseSkill(source),
      entryHash: digest(source),
      entryBytes: Buffer.byteLength(source),
    };
  }
  private async inspect(skill: Skill): Promise<SkillSourceStatus> {
    const row = { id: skill.id, name: skill.name, importedVersion: skill.manifest?.version };
    try {
      const { parsed, entryHash } = await this.entry(skill.source);
      return {
        ...row,
        localVersion: parsed.manifest?.version,
        digest: entryHash,
        status: !skill.entryHash
          ? 'unverified'
          : skill.entryHash === entryHash
            ? 'current'
            : 'changed',
      };
    } catch (e: any) {
      return {
        ...row,
        status:
          e?.code === 'SKILL_FORMAT' || e?.name === 'YAMLParseError' ? 'invalid' : 'unavailable',
      };
    }
  }
  async checkSources() {
    const rows: SkillSourceStatus[] = [];
    for (const skill of this.store.list<Skill>('skill')) {
      if (skill.sourceGroup !== 'Managed package') rows.push(await this.inspect(skill));
    }
    return rows;
  }
  async refreshSource(key: string, expected: string) {
    const prior = this.store.get<Skill>('skill', key);
    assert(
      prior.sourceGroup !== 'Managed package',
      'SKILL_MANAGED',
      'Use the package version selector.',
      409,
    );
    const { parsed, entryHash, entryBytes } = await this.entry(prior.source);
    const current = this.store.get<Skill>('skill', key);
    assert(
      entryHash === expected &&
        current.entryHash === prior.entryHash &&
        current.source === prior.source,
      'SKILL_CHANGED',
      'The skill changed after the check. Check versions again.',
      409,
    );
    const updated: Skill = {
      ...current,
      ...parsed,
      manifest: parsed.manifest,
      entryHash,
      entryBytes,
    };
    this.store.put('skill', updated);
    return {
      id: key,
      name: updated.name,
      status: 'current',
      importedVersion: updated.manifest?.version,
      localVersion: updated.manifest?.version,
      digest: entryHash,
    } satisfies SkillSourceStatus;
  }
  async import(directory: string) {
    const root = resolve(directory);
    assert((await lstat(root)).isDirectory(), 'SKILL_DIRECTORY', 'Choose a skill directory.');
    const candidates: string[] = [];
    async function walk(path: string, depth: number) {
      if (depth > 8) return;
      for (const e of await readdir(path, { withFileTypes: true })) {
        if (e.isSymbolicLink()) continue;
        if (e.isFile() && e.name === 'SKILL.md') candidates.push(join(path, e.name));
        else if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
          await walk(join(path, e.name), depth + 1);
      }
    }
    await walk(root, 0);
    const entries: Awaited<ReturnType<Skills['entry']>>[] = [];
    for (const path of candidates.sort()) entries.push(await this.entry(path));
    // Validate the whole batch before making any imported skill visible.
    const previous = new Map(this.store.list<Skill>('skill').map((skill) => [skill.source, skill]));
    return this.store.transaction(() =>
      entries.map(({ path, parsed, entryHash, entryBytes }) => {
        const existing = previous.get(path);
        const value = {
          id: existing?.id || id(),
          ...parsed,
          entryHash,
          entryBytes,
          categories: existing?.categories,
          sourceGroup: /anthropic/i.test(path)
            ? 'Anthropic'
            : /openai/i.test(path)
              ? 'OpenAI'
              : basename(root),
          source: path,
          enabled: existing?.enabled ?? true,
          createdAt: existing?.createdAt || Date.now(),
        };
        this.store.put('skill', value);
        return value;
      }),
    );
  }
}
