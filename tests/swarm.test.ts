import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedTask, filterRoster, memberRuns, swarmRoster, memberEvents } from '../src/swarm.js';
import type { UiState, RunView, ConversationDetail } from '../src/types.js';

const run = (id: string, parentRunId: string | null, status: string, conversationId = id) =>
  ({ id, conversationId, parentRunId, status, updatedAt: 100 }) as RunView;
test('manager selects only the requested round and keeps separate runs in one reused thread', () => {
  const previous = run('previous', null, 'completed', 'project');
  const recent = run('current', null, 'running', 'project');
  const state = {
    runs: [
      recent,
      run('previous-worker', 'previous', 'completed'),
      run('copy', 'current', 'running', 'same'),
      run('review', 'current', 'waiting_approval', 'same'),
      run('other', null, 'running'),
    ],
    conversations: [],
  } as unknown as UiState;
  const detail = {
    conversation: { id: 'project' },
    runs: [previous, recent],
    taskBoard: {
      id: 'current',
      tasks: [
        {
          id: 'summary',
          owner: 'copy',
          title: 'Draft report',
          status: 'done',
          gap: 'artifact-check',
        },
        { id: 'legal', owner: 'copy', title: 'Contracts', status: 'done' },
      ],
    },
    teamMembers: [{ runId: 'review', name: 'Reviewer' }],
    teamSpace: { roles: { reviewer: 'review' } },
  } as unknown as ConversationDetail;
  const members = memberRuns(state, detail, 'current');
  assert.deepEqual(
    members.map((m) => m.id),
    ['current', 'copy', 'review'],
  );
  assert.deepEqual(
    memberRuns(state, detail, 'previous').map((m) => m.id),
    ['previous', 'previous-worker'],
  );
  assert.deepEqual(memberRuns(state, detail, 'other'), []);
  const list = swarmRoster(members, state, detail, 'current', false);
  assert.equal(list[0].name, 'Reviewer');
  assert.equal(list[0].role, 'reviewer');
  assert.equal(filterRoster(list, 'attention', '').length, 1);
  const editor = filterRoster(list, 'all', 'CONTRACTS')[0];
  assert.equal(editor.done, 1);
  assert.equal(editor.tasks[0].status, 'done');
  assert.equal(checkedTask(editor.tasks[0]), false);
  assert.equal(editor.focus?.id, 'summary');
  const log = {
    events: [
      { id: 1, conversationId: 'same', runId: 'copy' },
      { id: 2, conversationId: 'same', runId: 'review' },
      { id: 3, conversationId: 'foreign', runId: 'review' },
    ],
  } as ConversationDetail;
  assert.deepEqual(
    memberEvents(log, list[0].run).map((e) => e.id),
    [2],
  );
});

test('a background decision elevates its exact member even if the agent is still running', () => {
  const a = run('work', 'lead', 'running', 'reused'),
    b = run('other', 'lead', 'running', 'reused');
  const state = {
    conversations: [],
    pendingInputs: [
      { runId: 'other', conversationId: 'foreign', kind: 'approval', status: 'pending' },
      { runId: 'other', conversationId: 'reused', kind: 'approval', status: 'answered' },
      { runId: 'work', conversationId: 'reused', kind: 'approval', status: 'pending' },
    ],
  } as unknown as UiState;
  const rows = swarmRoster([b, a], state, {} as ConversationDetail, 'lead', true);
  assert.equal(rows[0].run.id, 'work');
  assert.equal(rows[0].decision, 'waiting_approval');
  assert.equal(rows[0].active, true);
  assert.equal(filterRoster(rows, 'attention', '').length, 1);
});
