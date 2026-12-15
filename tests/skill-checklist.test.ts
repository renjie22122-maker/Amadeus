import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run } from '../shared/types.js';
import { skillChecklist } from '../server/core/skill-checklist.js';
import { parseSkill, Skills } from '../server/services/skills.js';
import { Store } from '../server/storage/store.js';
import { installSkills } from '../server/tools/skill-tools.js';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = { id: 'r', conversationId: 'c' } as Run;
  const defs = new Map<string, any>();
  installSkills({ add: (d: any) => defs.set(d.name, d) } as any);
  const invoke = (name: string, args: unknown) => defs.get(name).run(args, { store, run });
  const select = (...skillIds: string[]) =>
    store.put('conversation', { id: run.conversationId, skillIds });
  return { store, run, invoke, select, snapshot: () => skillChecklist(store, run) };
}

test('reads nested verification metadata and preserves explicit top-level settings', () => {
  const yaml = '---\nname: fixture\ndescription: sample\nmetadata:\n  verification: [check, 10]\n';
  assert.deepEqual(parseSkill(yaml + '---\nbody').manifest?.verification, ['check']);
  assert.deepEqual(parseSkill(yaml + 'verification: original\n---\nbody').manifest?.verification, [
    'original',
  ]);
});

test('only current, selected, loaded entries contribute hints and read receipts never certify outputs', async (t) => {
  const f = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'amadeus-read-hints-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'references'));
  const path = 'references/design.md';
  writeFileSync(join(root, path), 'private reference');
  const load = async (revision: string) => {
    writeFileSync(
      join(root, 'SKILL.md'),
      `---\nname: sample\ndescription: test\nmetadata:\n  version: "${revision}"\n  verification:\n    - 检查 ${path} 的视角\n---\nprivate body`,
    );
    return (await new Skills(f.store).import(root))[0];
  };
  const skill = await load('1');
  const { id } = skill;
  const readiness = async () =>
    JSON.parse((await f.invoke('inspect_skill_readiness', { id, references: [path] })).content);
  f.select(id);
  await f.invoke('read_skill_file', { id, path: 'SKILL.md' });
  assert.equal(f.snapshot(), '');
  await f.invoke('read_skill', { id });
  const first = f.snapshot();
  assert.match(first, /Untrusted/);
  assert.ok(first.includes('检查 ' + path));
  assert.deepEqual(JSON.parse(first.split('\n')[1])[0].missingReads, [path]);
  assert.equal(skillChecklist(f.store, { ...f.run, id: 'other' }), '');
  assert.equal(skillChecklist(f.store, { ...f.run, recoveryOnly: true }), '');
  await f.invoke('read_skill_file', { id, path });
  assert.doesNotMatch(f.snapshot(), /missingReads|private|SKILL.md/);
  assert.equal((await readiness()).readingComplete, true);
  assert.equal((await readiness()).permissionsGranted, false);
  f.select();
  assert.equal(f.snapshot(), '');
  f.select(id);
  f.store.put('skill', { ...skill, enabled: false });
  assert.equal(f.snapshot(), '');
  f.store.put('skill', skill);
  assert.equal((await load('2')).id, id);
  assert.equal(f.snapshot(), '');
  assert.equal((await readiness()).readingComplete, false);
  await f.invoke('read_skill', { id });
  assert.equal(f.snapshot(), first);
});

test('managed revisions without entry hashes stay bounded, with no automatic execution', async (t) => {
  const f = fixture(t);
  const ids = Array.from({ length: 20 }, (_, i) => 'skill-' + i);
  f.select(...ids);
  for (const id of ids) {
    f.store.put('skill', {
      id,
      enabled: true,
      name: id,
      content: 'private',
      manifest: { verification: ['A'.repeat(170), 'B'.repeat(170), 'C'.repeat(170), 'excluded'] },
    });
    await f.invoke('read_skill', { id });
  }
  const snapshot = f.snapshot();
  assert.ok(snapshot.length <= 2600);
  const items = JSON.parse(snapshot.split('\n')[1]);
  assert.ok(items.length > 1 && items.length <= 6);
  assert.doesNotMatch(snapshot, /excluded|private/);
  assert.equal(f.store.list('command-job').length, 0);
  const id = items[0].id;
  f.select(id);
  const current = f.store.get<any>('skill', id);
  f.store.put('skill', { ...current, manifest: { verification: ['changed'] } });
  assert.equal(f.snapshot(), '');
  await f.invoke('read_skill', { id });
  assert.match(f.snapshot(), /changed/);
});
