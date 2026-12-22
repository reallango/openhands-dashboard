import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-line-'));
process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { q, saveConv } = await import('../src/db.js');
const { convView, describeChange, line, waitFor } = await import('../src/server.js');

const isoAgo = ms => new Date(Date.now() - ms).toISOString();
const event = (id, kind, title, { source = '', body = '', isError = 0, stepKey = null } = {}) =>
  q.insertEvent.run(id, `${id}-${Math.random()}`, isoAgo(1000), kind, source, null, title, body, isError, stepKey);

function conv(id, fields) {
  saveConv(id, { repo: 'reallango/Bosun', branch: 'dev', title: 'Widgets', ...fields });
  return convView(q.getConv.get(id));
}

test('an active line shows both ages and the run iteration count', () => {
  const id = 'aaaaaaaa000000000000000000000101';
  const v = conv(id, { status: 'running', created_at: isoAgo(41 * 60_000), updated_at: isoAgo(17_000), last_event_at: isoAgo(17_000) });
  assert.equal(line(v), `${id} running (started 41m ago, last activity 17s ago) reallango/Bosun@dev it 0/500 "Widgets"`);
});

test('a finished line shows one labelled age and no iteration count', () => {
  const id = 'aaaaaaaa000000000000000000000102';
  const v = conv(id, { status: 'finished', created_at: isoAgo(9 * 3600_000), updated_at: isoAgo(3 * 3600_000) });
  assert.equal(line(v), `${id} finished 3h ago reallango/Bosun@dev "Widgets"`);
});

test('from 70% the line says how much of the run is used', () => {
  const id = 'aaaaaaaa000000000000000000000103';
  event(id, 'ConversationStateUpdateEvent', 'Status: running');
  for (let i = 0; i < 355; i++) event(id, 'ActionEvent', '$ ls', { source: 'agent', stepKey: `resp-${i}` });
  const v = conv(id, { status: 'running', created_at: isoAgo(60_000), updated_at: isoAgo(1000) });
  assert.equal(v.iterations.used, 355);
  assert.match(line(v), / it 355\/500 !! 71% of this run's iterations used /);
});

test('an error at the iteration limit says a follow-up starts a new run', () => {
  const id = 'aaaaaaaa000000000000000000000104';
  event(id, 'ConversationStateUpdateEvent', 'Status: running');
  event(id, 'ActionEvent', '$ ls', { source: 'agent', stepKey: 'resp-1' });
  event(id, 'ConversationErrorEvent', 'ConversationError MaxIterationsReached', { body: 'Agent reached maximum iterations limit (500).', isError: 1 });
  const v = conv(id, { status: 'error', created_at: isoAgo(60_000), updated_at: isoAgo(5000) });
  assert.equal(v.iteration_limit_hit, true);
  assert.match(line(v), / it 1\/500 \| hit the iteration limit of this run; send_message starts a new run \(counter restarts, context is kept\)/);
});

test('a conversation from a start task shows the start task id shortened, and the last step can be left out', () => {
  const id = 'aaaaaaaa000000000000000000000105';
  const taskId = 'bbbbbbbb111122223333444455556666';
  q.insertTask.run(taskId, id, 'READY', null, 'reallango/Bosun', 'dev', 'Widgets', isoAgo(90_000), isoAgo(80_000));
  event(id, 'ActionEvent', '$ npx vitest run', { source: 'agent', stepKey: 'r1' });
  const v = conv(id, { status: 'running', start_task_id: taskId, created_at: isoAgo(30 * 60_000), updated_at: isoAgo(2000) });
  assert.match(line(v), new RegExp(`^${id} \\(start bbbbbbbb\\) running \\(started 30m ago, last activity 2s ago\\)`));
  assert.match(line(v), /\| last step: \$ npx vitest run$/);
  assert.equal(line(v, { step: false }).includes('last step'), false);
});

test('a budget change reads as a budget warning with the current numbers', () => {
  const id = 'aaaaaaaa000000000000000000000107';
  event(id, 'ConversationStateUpdateEvent', 'Status: running');
  for (let i = 0; i < 355; i++) event(id, 'ActionEvent', '$ ls', { source: 'agent', stepKey: `resp-${i}` });
  conv(id, { status: 'running', created_at: isoAgo(60_000), updated_at: isoAgo(1000) });
  q.addChange.run(id, Date.now(), 'budget', null, '70');
  const ch = q.changesSince.all(q.maxChange.get().seq - 1).find(c => c.what === 'budget');
  assert.equal(describeChange(ch),
    `${id} budget warning: 71% of this run's iterations used (355/500); consider asking it to commit and push now`);
});

test('waiting with either id answers with both ids in full', async () => {
  const id = 'aaaaaaaa000000000000000000000106';
  const taskId = 'bbbbbbbb999988887777666655554444';
  q.insertTask.run(taskId, id, 'READY', null, 'reallango/Bosun', 'dev', 'Widgets', isoAgo(90_000), isoAgo(80_000));
  conv(id, { status: 'finished', start_task_id: taskId, created_at: isoAgo(5 * 3600_000), updated_at: isoAgo(2 * 3600_000) });

  for (const given of [id, taskId]) {
    const r = await waitFor({ ids: [given], timeoutSec: 1 });
    assert.equal(r.reason, 'finished');
    assert.match(r.text, new RegExp(`^already finished\\ncursor=\\d+\\n${id} \\(start bbbbbbbb\\) finished 2h ago`));
    assert.match(r.text, new RegExp(`\\nids: conversation_id=${id} start_task_id=${taskId}$`));
  }
});
