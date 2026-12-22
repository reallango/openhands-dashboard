import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-wait-'));
process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { q, saveConv } = await import('../src/db.js');
const { bus } = await import('../src/poller.js');
const { waitFor } = await import('../src/server.js');

const delay = ms => new Promise(r => setTimeout(r, ms));
const isoAgo = ms => new Date(Date.now() - ms).toISOString();
let n = 0;
function conv(id, fields) {
  saveConv(id, { repo: 'reallango/Bosun', branch: 'dev', title: 'Widgets', created_at: isoAgo(30 * 60_000), ...fields });
  return id;
}
const event = (id, kind, title, extra = {}) => q.insertEvent.run(id, `ev-${n++}`, isoAgo(1000), kind, extra.source ?? '', null,
  title, extra.body ?? '', extra.isError ?? 0, extra.stepKey ?? null);

test('a budget change wakes a waiter that asked for it, and not one that asked for finished only', async () => {
  const id = conv('eeeeeeee000000000000000000000001', { status: 'running', updated_at: isoAgo(5000) });
  const from = q.maxChange.get().seq;

  const waitingForBudget = waitFor({ ids: [id], events: ['budget'], since: from, timeoutSec: 5 });
  const waitingForFinished = waitFor({ ids: [id], events: ['finished'], since: from, timeoutSec: 5 });
  await delay(20);

  q.addChange.run(id, Date.now(), 'budget', null, '70');
  bus.emit('change');

  const budget = await waitingForBudget;
  assert.equal(budget.reason, 'changed');
  assert.match(budget.text, /changed: .* budget warning: /);

  const stillWaiting = await Promise.race([waitingForFinished, delay(150).then(() => 'still-waiting')]);
  assert.equal(stillWaiting, 'still-waiting');

  q.addChange.run(id, Date.now(), 'status', 'running', 'finished');
  bus.emit('change');
  const finished = await waitingForFinished;
  assert.equal(finished.reason, 'changed');
  assert.match(finished.text, /running -> finished/);
});

test('checkpoint is not one of the default events but can be asked for', async () => {
  const id = conv('eeeeeeee000000000000000000000002', { status: 'running', updated_at: isoAgo(5000) });
  const from = q.maxChange.get().seq;
  q.addChange.run(id, Date.now(), 'checkpoint', null, 'abc1234');

  const plain = await waitFor({ ids: [id], since: from, timeoutSec: 1 });
  assert.equal(plain.reason, 'timeout', 'a checkpoint alone must not wake the default waiter');
  const r = await waitFor({ ids: [id], since: from, timeoutSec: 1, events: ['checkpoint'] });
  assert.equal(r.reason, 'changed');
  assert.equal(r.changes[0].kind, 'checkpoint');
});

test('an unknown event name is refused with a clear 400', () => {
  assert.throws(() => waitFor({ ids: ['x'], events: ['finished', 'nope'] }), e => e.status === 400 && /Unknown event kind: nope\. Allowed: /.test(e.message));
});

test('the json reply has the documented shape and absolute timestamps', async () => {
  const id = conv('eeeeeeee000000000000000000000003', { status: 'finished', start_task_id: 'ffffffff111122223333444455556666', updated_at: isoAgo(1000) });
  const from = q.maxChange.get().seq;
  q.addChange.run(id, Date.now() - 1000, 'status', 'running', 'finished');

  const r = await waitFor({ ids: [id], since: from, timeoutSec: 1, format: 'json' });
  assert.equal(r.timed_out, false);
  assert.equal(r.reason, 'changed');
  assert.equal(r.cursor, q.maxChange.get().seq);
  const ch = r.changes[0];
  assert.deepEqual(Object.keys(ch).sort(),
    ['at', 'conversation_id', 'kind', 'new', 'old', 'seq', 'start_task_id', 'task_id', 'text']);
  assert.equal(ch.kind, 'finished');
  assert.equal(ch.conversation_id, id);
  assert.equal(ch.start_task_id, 'ffffffff111122223333444455556666');
  assert.match(ch.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const t = r.tasks[0];
  assert.equal(t.id, id);
  assert.match(t.started_at, /Z$/);
  assert.match(t.last_activity_at, /Z$/);
  assert.match(t.status_since, /Z$/);
  assert.equal(t.status, 'finished');
});

test('a timeout reply names the timeout and leaves out the agent command', async () => {
  const id = conv('eeeeeeee000000000000000000000004', { status: 'running', updated_at: isoAgo(3000) });
  event(id, 'ActionEvent', '$ rm -rf something dangerous', { source: 'agent', stepKey: 'r1' });
  const r = await waitFor({ ids: [id], timeoutSec: 1 });
  assert.equal(r.reason, 'timeout');
  assert.match(r.text, new RegExp(`^timeout after 1s: no matching event \\(cursor unchanged: \\d+\\)`));
  assert.equal(r.text.includes('rm -rf'), false, 'the last step is not news on a timeout');
  assert.match(r.text, /ids: conversation_id=/);
});

test('since keeps working: only changes after it count', async () => {
  const id = conv('eeeeeeee000000000000000000000005', { status: 'running', updated_at: isoAgo(3000) });
  q.addChange.run(id, Date.now() - 5000, 'status', 'running', 'waiting');
  const after = q.maxChange.get().seq;
  const r = await waitFor({ ids: [id], since: after, timeoutSec: 1 });
  assert.equal(r.reason, 'timeout');
});
