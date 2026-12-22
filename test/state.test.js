import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-state-'));
process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { q, saveConv } = await import('../src/db.js');
const { stateData, stateFor, stateText } = await import('../src/server.js');

const ID = 'abababab000000000000000000000001';
const TASK = 'cdcdcdcd111122223333444455556666';
const isoAgo = ms => new Date(Date.now() - ms).toISOString();
const longMessage = `Here is the summary.\n${'x'.repeat(3000)}\nDone.`;
let n = 0;
const event = (kind, title, extra = {}) => q.insertEvent.run(ID, `ev-${n++}`, isoAgo(2000), kind, extra.source ?? '', null,
  title, extra.body ?? '', extra.isError ?? 0, extra.stepKey ?? null);

q.insertTask.run(TASK, ID, 'READY', null, 'reallango/Bosun', 'dev', 'Widgets', isoAgo(3_600_000), isoAgo(3_500_000));
saveConv(ID, {
  start_task_id: TASK, title: 'Widgets: looks', repo: 'reallango/Bosun', branch: 'dev', status: 'error',
  execution_status: 'error', sandbox_status: 'RUNNING', pr_numbers: '[47]', cost: 0.1234, model: 'claude-sonnet-4',
  created_at: isoAgo(3_600_000), updated_at: isoAgo(60_000), last_event_at: isoAgo(90_000),
});
q.addChange.run(ID, Date.now() - 120_000, 'status', 'running', 'error');
event('ConversationStateUpdateEvent', 'Status: running');
event('ActionEvent', '$ ls', { source: 'agent', stepKey: 'resp-1' });
event('MessageEvent', 'Agent message', { source: 'agent', body: longMessage });
event('ConversationErrorEvent', 'ConversationError MaxIterationsReached', { body: 'Agent reached maximum iterations limit (500).', isError: 1 });

test('get_state returns every documented field with absolute timestamps', async () => {
  const s = await stateFor(ID, { live: false });
  assert.equal(s.conversation_id, ID);
  assert.equal(s.start_task_id, TASK);
  assert.equal(s.title, 'Widgets: looks');
  assert.equal(s.status, 'error');
  assert.match(s.status_since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(s.execution_status, 'error');
  assert.equal(s.sandbox_status, 'RUNNING');
  assert.equal(s.repo, 'reallango/Bosun');
  assert.equal(s.base_branch, 'dev');
  assert.deepEqual(s.prs, [{ number: 47, url: 'https://github.com/reallango/Bosun/pull/47' }]);
  assert.equal(s.cost, 0.1234);
  assert.equal(s.model, 'claude-sonnet-4');
  assert.equal(s.created_at, q.getConv.get(ID).created_at);
  assert.equal(s.updated_at, q.getConv.get(ID).updated_at);
  assert.match(s.last_activity_at, /Z$/);
  assert.equal(s.iterations.used, 2, 'one action step and one agent message');
  assert.equal(s.iterations.max, 500);
  assert.equal(s.iterations.scope, 'run');
  assert.equal(s.last_agent_message, longMessage, 'the full text, not a shortened one');
  assert.deepEqual(s.last_error, { title: 'ConversationError MaxIterationsReached', body: 'Agent reached maximum iterations limit (500).' });
  assert.deepEqual(s.checkpoints, []);
  assert.deepEqual(s.git, { available: false, reason: 'live disabled', last_known: null });
});

test('the text form is a readable block and the json form is the same object', async () => {
  const { json, text } = await stateData(ID, { live: false });
  assert.deepEqual(JSON.parse(JSON.stringify(json)), json);
  assert.equal(text, stateText(json));
  for (const line of ['conversation_id: ', 'start_task_id: ', 'title: Widgets: looks', 'status: error since ',
    'repo: reallango/Bosun; base_branch: dev', 'prs: #47 https://github.com/reallango/Bosun/pull/47',
    'iterations: 2/500 of this run (498 left, 0%)', 'last_error: ConversationError MaxIterationsReached',
    'checkpoints: none yet', 'git: not available (live disabled)']) {
    assert.ok(text.includes(line), `text includes "${line}"\n${text}`);
  }
  assert.ok(text.includes('x'.repeat(3000)), 'the agent message is not shortened');
});

test('a start-task id and an 8+ character prefix resolve to the same conversation', async () => {
  assert.equal((await stateFor(TASK, { live: false })).conversation_id, ID);
  assert.equal((await stateFor(ID.slice(0, 8), { live: false })).conversation_id, ID);
  assert.equal((await stateFor(TASK.slice(0, 8), { live: false })).conversation_id, ID);
});

test('an unknown id is a 404', async () => {
  await assert.rejects(() => stateFor('nope', { live: false }), e => e.status === 404 && e.message === 'Unknown conversation');
  await assert.rejects(() => stateFor('', { live: false }), e => e.status === 404);
});
