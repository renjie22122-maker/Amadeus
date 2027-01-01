import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/http/app.js';
import { LabStore } from '../server/services/lab-store.js';
import { issueLabExport } from '../server/services/lab-export.js';

test('lab report download requires a matching local session, completed turn and unchanged snapshot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lab-export-'));
  const { app, store } = await createApp({ directory });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const data = {
    assets: [{ id: 'A1', ownerAssigned: true, reviewed: false, inScope: true }],
    findings: [],
    credentials: [],
    evidence: [],
  };
  const scope = { projectId: 'p', conversationId: 'c', runId: 'r' };
  store.put('project', { id: 'p', folders: [directory] });
  store.put('conversation', { id: 'c', projectId: 'p', permission: 'ask' });
  const put = (status: string) =>
    store.put('run', { id: 'r', conversationId: 'c', status, depth: 0, commandMode: 'lab' });
  put('running');
  const db = new LabStore(store, 'p', 'c');
  db.commit('W1', 0, 'before', 'import', data, false);
  const grant = () =>
    '/api/lab/exports/' +
    issueLabExport(store, {
      ...scope,
      key: 'W1',
      version: 1,
      body: JSON.stringify(data),
      format: 'json',
    });
  const boot = await app.inject({ url: '/api/bootstrap' });
  const headers = {
    cookie: String(boot.headers['set-cookie']).split(';')[0],
    'x-csrf-token': boot.json().csrf,
  };
  const url = grant();
  const request = {
    method: 'POST' as const,
    url,
    headers,
    payload: { runId: 'r', conversationId: 'c' },
  };
  assert.equal((await app.inject({ ...request, headers: {} })).statusCode, 401);
  assert.equal(
    (await app.inject({ ...request, headers: { cookie: headers.cookie } })).statusCode,
    403,
  );
  assert.equal((await app.inject({ method: 'GET', url, headers })).statusCode, 404);
  assert.equal((await app.inject(request)).statusCode, 403);
  put('completed');
  assert.equal(
    (await app.inject({ ...request, payload: { ...request.payload, path: 'not-accepted' } }))
      .statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ ...request, payload: { ...request.payload, conversationId: 'another' } }))
      .statusCode,
    410,
  );
  const [a, b] = await Promise.all([app.inject(request), app.inject(request)]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 410]);
  const file = a.statusCode === 200 ? a : b;
  assert.equal(file.headers['content-disposition'], 'attachment; filename="lab-W1-v1.json"');
  assert.equal(file.headers['cache-control'], 'no-store');
  assert.equal(file.headers['content-type'], 'application/octet-stream');
  assert.deepEqual(JSON.parse(file.body), data);
  const stale = grant();
  db.commit('W1', 1, 'revision', 'import', data, false);
  assert.equal((await app.inject({ ...request, url: stale })).statusCode, 409);
});
