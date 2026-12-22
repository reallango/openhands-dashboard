import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-budget-'));
process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { db, q } = await import('../src/db.js');
const { computeIterations, iterationsFor } = await import('../src/budget.js');
const { summarize } = await import('../src/summarize.js');

const row = (seq, kind, { source = '', title = '', step_key = null } = {}) => ({ seq, kind, source, title, step_key });
const status = (seq, value) => row(seq, 'ConversationStateUpdateEvent', { title: `Status: ${value}` });
const action = (seq, key = null) => row(seq, 'ActionEvent', { source: 'agent', step_key: key });
const message = seq => row(seq, 'MessageEvent', { source: 'agent' });

test('actions of one agent step (same llm_response_id) count once', () => {
  const it = computeIterations([
    status(1, 'running'),
    action(2, 'resp-1'), action(3, 'resp-1'), action(4, 'resp-1'),
    action(5, 'resp-2'),
  ], 500);
  assert.deepEqual(it, { used: 2, max: 500, left: 498, pct: 0, scope: 'run', run_started_seq: 1 });
});

test('a new run after error -> running starts the count again', () => {
  const it = computeIterations([
    status(1, 'running'),
    action(2, 'old-1'), action(3, 'old-2'),
    status(4, 'error'),
    status(5, 'running'),
    action(6, 'new-1'), message(7),
  ], 500);
  assert.equal(it.run_started_seq, 5);
  assert.equal(it.used, 2);
});

test('repeated Status: running rows count as one run start', () => {
  const it = computeIterations([
    status(1, 'running'), action(2, 'a'),
    status(3, 'running'), action(4, 'b'),
  ], 500);
  assert.equal(it.run_started_seq, 1);
  assert.equal(it.used, 2);
});

test('no Status: running row means the run starts at the beginning', () => {
  const it = computeIterations([action(1, 'a'), message(2)], 500);
  assert.equal(it.run_started_seq, 0);
  assert.equal(it.used, 2);
});

test('old rows without a step_key each count as their own step', () => {
  const it = computeIterations([status(1, 'running'), action(2), action(3), action(4, 'k')], 500);
  assert.equal(it.used, 3);
});

test('pct and left stay inside their bounds', () => {
  const many = [status(1, 'running'), ...Array.from({ length: 600 }, (_, i) => action(i + 2, `r${i}`))];
  const it = computeIterations(many, 500);
  assert.equal(it.used, 600);
  assert.equal(it.pct, 100);
  assert.equal(it.left, 0);
  assert.equal(computeIterations([], 500).pct, 0);
});

test('the max comes from the platform error when it named one', () => {
  const id = 'cccccccc000000000000000000000001';
  q.insertEvent.run(id, 'e1', '2026-01-01T00:00:00Z', 'ConversationStateUpdateEvent', '', null, 'Status: running', '', 0, null);
  q.insertEvent.run(id, 'e2', '2026-01-01T00:00:01Z', 'ActionEvent', 'agent', null, '$ ls', '', 0, 'resp-1');
  q.insertEvent.run(id, 'e3', '2026-01-01T00:00:02Z', 'ActionEvent', 'agent', null, '$ ls', '', 0, 'resp-1');
  q.insertEvent.run(id, 'e4', '2026-01-01T00:00:03Z', 'ActionEvent', 'agent', null, '$ ls', '', 0, 'resp-2');
  q.insertEvent.run(id, 'e5', '2026-01-01T00:00:04Z', 'ConversationErrorEvent', '', null,
    'ConversationError MaxIterationsReached', 'Agent reached maximum iterations limit (3).', 1, null);
  const it = iterationsFor(id);
  assert.equal(it.max, 3);
  assert.equal(it.used, 2);
  assert.equal(it.left, 1);
  assert.equal(it.pct, 67);
});

test('iterationsFor defaults to MAX_ITERATIONS and works for an empty conversation', () => {
  assert.deepEqual(iterationsFor('cccccccc000000000000000000000009'),
    { used: 0, max: 500, left: 500, pct: 0, scope: 'run', run_started_seq: 0 });
});

test('the new columns exist, also on a database made by an older release', () => {
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  assert.ok(cols('events').includes('step_key'));
  assert.ok(cols('conversations').includes('budget_warned'));
});

test('summarize keeps llm_response_id as step_key for actions only', () => {
  const base = { id: 'ev1', timestamp: '2026-01-01T00:00:00Z', source: 'agent' };
  const a = summarize({ ...base, kind: 'ActionEvent', llm_response_id: 'resp-9', action: { kind: 'TerminalAction', command: 'ls' } });
  assert.equal(a.step_key, 'resp-9');
  const noId = summarize({ ...base, kind: 'ActionEvent', action: { kind: 'TerminalAction', command: 'ls' } });
  assert.equal(noId.step_key, 'ev1');
  const m = summarize({ ...base, kind: 'MessageEvent', llm_response_id: 'resp-9', llm_message: { role: 'assistant', content: 'hi' } });
  assert.equal(m.step_key, null);
});
