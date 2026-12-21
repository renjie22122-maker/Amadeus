import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ExecutionProgress } from '../server/core/execution-progress.js';
import { Store } from '../server/storage/store.js';
import type { Conversation, Run } from '../shared/types.js';

const request = '继续推进，把这三套组件的所有接口逐项补齐，完成测试和独立复核';
const delay = '不能在本轮完成所有接口。我建议下一步先选一个批次，然后由独立人员核验。';
function fixture(t: TestContext, prompt = request) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const chat = {
    id: 'c',
    projectId: 'p',
    permission: 'auto',
    continuousReview: true,
  } as Conversation;
  const run = {
    id: 'r',
    conversationId: chat.id,
    status: 'running',
    checkpoints: [],
  } as unknown as Run;
  store.put('conversation', chat);
  store.put('run', run);
  const event = (type: string, data: Record<string, unknown>) =>
    store.event(chat.id, run.id, type, data);
  event('user.message', { text: prompt, origin: 'user' });
  let n = 0;
  function tool(name: string, args: object = {}, status = 'succeeded') {
    const callId = String(++n);
    event('tool.started', { name, arguments: args, callId });
    event('tool.completed', { name, callId, outcome: { status, code: 'OK' } });
  }
  const next = (reply = delay) => new ExecutionProgress(store).next(run, reply);
  return { chat, run, event, store, tool, next };
}

test('a rejected timer cannot silently finish an explicit unattended work request', (t) => {
  for (const kind of [
    'invalid',
    'approval',
    'scope',
    'unknown',
    'created',
    'late',
    'other',
  ] as const) {
    const f = fixture(
      t,
      kind === 'other' ? '帮我设定时提醒' : '持续完成项目直到全部完成，可以启用定时唤醒',
    );
    const name = 'schedule_followup';
    const host = { name, callId: 's' };
    f.tool('read_clock');
    f.event('tool.started', host);
    f.event('tool.completed', {
      ...host,
      outcome: {
        status:
          kind === 'approval'
            ? 'denied'
            : kind === 'unknown'
              ? 'unknown'
              : kind === 'created'
                ? 'succeeded'
                : 'not_started',
        code: kind === 'scope' ? 'SCOPE' : 'SCHEDULE_LIMIT',
        executionStarted: false,
      },
    });
    f.tool('inspect_schedules');
    if (kind === 'late') f.event('user.message', { text: '停止', origin: 'user' });
    assert.equal(f.next('自动唤醒未能建立。'), kind === 'invalid' ? 'redirect' : undefined, kind);
    if (kind === 'invalid') {
      assert.match(f.run.checkpoints.at(-1)!.content, /independent project work/);
      assert.equal(f.next('定时器没有创建。'), 'stalled');
    }
  }
});
test('after inventory only, give one execution reminder without changing authority', (t) => {
  const { chat, run, store, event, tool, next } = fixture(t);
  tool('inspect_plan');
  tool('grep');
  tool('read_file');
  event('input.answered', { allow: true, automatic: true });
  tool('run_command', { command: 'git status --short' });
  assert.equal(next(), 'redirect');
  const checkpoint = store.get<Run>('run', run.id).checkpoints.at(-1)!;
  assert.equal(checkpoint.contextKind, 'runtime-advice');
  assert.match(checkpoint.content, /no new permission/i);
  assert.match(checkpoint.content, /independent review pending/i);
  assert.doesNotMatch(checkpoint.content, /git status|接口/);
  tool('read_file');
  assert.equal(next(), 'stalled');
  assert.equal(run.checkpoints.length, 1);
  assert.equal(store.eventsForRun(run.id, ['cognitive.intervention']).length, 1);
  assert.deepEqual(store.get('conversation', chat.id), chat);
  tool('write_file');
  assert.equal(next(), undefined);
});

test('no-tool promises, hypothetical batches and size disclaimers trigger across domains', (t) => {
  for (const [prompt, draft] of [
    ['你一直工作直到达成目标', '我不能承诺独自一直工作。若要继续推进，只能分批。'],
    ['完成所有的转换', '现在无法完成全部转换。我建议下一步先处理现有输入。'],
    ['请分批迁移所有页面', '我的计划是\n1. 先检查页面\n2. 再迁移和验收'],
    ['Keep working until done', 'Too large for one turn. We could start in batches.'],
    ['Implement all pending widgets', 'Here is my plan:\n1. Inspect\n2. Implement'],
    [
      'Please migrate every page',
      "I can't complete this in a single session. I suggest starting with a subset.",
    ],
  ]) {
    const { next, store, chat } = fixture(t, prompt);
    store.put('conversation', { ...chat, permission: 'ask', continuousReview: false });
    assert.equal(next(draft), 'redirect', prompt);
  }
});

test('questions, limited scope, specific blockers and ordinary delivery pass through', (t) => {
  for (const prompt of [
    '继续推进全部工作可行吗',
    '先只读检查所有接口',
    '请给我一个完成所有迁移的计划',
    '继续推进所有页面，但先不要改',
    '继续推进全部方案，暂不执行',
    '修改文件',
    '继续',
    '完成这个任务怎么做',
    'How should I implement everything?',
    'Implement all widgets? Just estimate.',
    'Finish all inspections in read-only mode',
    'Complete a plan for all migrations',
    'Continue all items but no changes for now',
  ])
    assert.equal(fixture(t, prompt).next(), undefined, prompt);
  const { next } = fixture(t);
  for (const blocker of [
    '没有写权限',
    '需要你确认',
    '无法读取项目',
    '缺少源文件',
    '安全策略禁止',
    '已到用户设定的截止时间',
    '配额已耗尽',
    'The deadline has passed',
    'We reached the budget limit',
    'Waiting for approval',
    'Access denied',
    'Missing required inputs',
  ])
    assert.equal(next(delay + ' ' + blocker), undefined, blocker);
  assert.equal(next('已完成全部工作。下一步可以进行可选优化。'), undefined);
  assert.equal(next('现有材料不能用于独立复核。'), undefined);
});

test('live scope, steering, board, receipts and approvals take precedence', (t) => {
  for (const change of [
    { permission: 'read-only' },
    { projectId: null },
    { allowedTools: ['read_file'] },
    { archived: true },
    { remoteChatOnly: true },
  ]) {
    const { chat, store, next } = fixture(t);
    store.put('conversation', { ...chat, ...change });
    assert.equal(next(), undefined);
  }
  for (const change of [
    { scheduledTaskId: 's' },
    { parentRunId: 'r2' },
    { recoveryOnly: true },
    { executionBlock: { signature: 's', reason: 'blocked' } },
  ]) {
    const { run, next } = fixture(t);
    Object.assign(run, change);
    assert.equal(next(), undefined);
  }
  for (const [name, data] of [
    ['input.deferred', {}],
    ['input.answered', { allow: false }],
    ['file.changed', {}],
    ['user.message', { text: '先停下', steering: true }],
    ['user.message', { text: request, origin: 'schedule' }],
    ['tool.started', { name: 'read_file', callId: 'pending' }],
  ] as const) {
    const { event, next } = fixture(t);
    event(name, data);
    assert.equal(next(), undefined, name);
  }
  for (const command of ['git status --short && run', 'python build.py', 'dir > inventory.txt']) {
    const { tool, next } = fixture(t);
    tool('run_command', { command });
    assert.equal(next(), undefined, command);
  }
  const f = fixture(t);
  f.tool('read_file', {}, 'failed');
  assert.equal(f.next(), undefined);
  const g = fixture(t);
  g.store.put('task-board', { id: g.run.id, revision: 1, tasks: [{ id: 'task' }] });
  assert.equal(g.next(), undefined);
});
