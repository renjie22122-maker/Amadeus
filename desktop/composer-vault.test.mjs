import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createComposerVault } from './backend.mjs';

test('standalone drafts survive relaunch, isolated by surface, profile and backend; opt-out purges saved values', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'composer-vault-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const entries = new Map();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => {
      const id = String(entries.size);
      entries.set(id, value);
      return Buffer.from(id);
    },
    decryptString: (data) => entries.get(data.toString()),
  };
  const open = (profile = 'profile', directory = 'agent') =>
    createComposerVault(join(temp, profile), directory, storage);
  const first = open();
  const main = 'agentdemo.draft.chat',
    dot = 'amadeus.draft.dot.chat',
    pending = 'amadeus.pending.chat';
  first.entry(false, main, 'one');
  first.entry(true, dot, 'two');
  first.entry(false, pending, 'pending');
  assert.throws(() => first.entry(true, main));
  assert.throws(() => first.entry(false, dot));
  assert.throws(() => first.entry(false, 'agentdemo.draft../unsafe'));
  const reopened = open();
  assert.equal(reopened.entry(false, main), 'one');
  assert.equal(reopened.entry(true, dot), 'two');
  assert.equal(reopened.entry(false, pending), 'pending');
  assert.equal(open('other').entry(false, main), null);
  assert.equal(open('profile', 'elsewhere').entry(true, dot), null);
  reopened.setPersistent(false);
  reopened.entry(false, main, 'volatile');
  assert.equal(reopened.entry(false, main), 'volatile');
  assert.equal(open().entry(false, main), null);
  assert.equal(open().entry(false, pending), null);
  assert.equal(open().entry(true, dot), null);
});
