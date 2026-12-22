import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakes } from './fake-openhands.js';

const fakes = await startFakes();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-cancel-'));
process.env.OPENHANDS_API_BASE = `${fakes.appBase}/api/v1`;
process.env.OPENHANDS_API_KEY = 'app-key';
process.env.CHECKPOINT_MIN_INTERVAL_SEC = '0';
const { q, saveConv } = await import('../src/db.js');
const { cancelTask, checkpointNow, waitFor } = await import('../src/server.js');
const { deriveStatus, noteMessageSent } = await import('../src/poller.js');

test.after(() => fakes.close());

const CHK = 'CHECKPOINT_BRANCH=wip/abcd1234\nCHECKPOINT_SHA=abcdef1234\nCHECKPOINT_FILES=2\nCHECKPOINT_OK=1\n';
const setup = (id, over = {}) => {
  saveConv(id, { status: 'running', execution_status: 'running', sandbox_status: 'RUNNING', title: 't', ...over });
  return id;
};
const paths = () => fakes.calls.map(c => `${c.server} ${c.method} ${c.path}`);

test('cancel_task pushes, interrupts, pauses and marks the conversation cancelled', async () => {
  fakes.reset();
  fakes.state.interruptStatus = 200;
  fakes.state.sandboxPauseStatus = 200;
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: CHK, stderr: '' });
  const id = setup('aaaa1111aaaa');

  const r = await cancelTask(id);
  assert.equal(r.status, 'cancelled');
  assert.equal(r.already_cancelled, false);
  assert.equal(r.checkpoint.ok, true);
  assert.equal(r.interrupted, true);
  assert.equal(r.paused, true);
  assert.match(r.text, /^cancelled aaaa1111aaaa$/m);
  assert.match(r.text, /^checkpoint: checkpoint pushed: wip\/aaaa1111 @ abcdef1 \(2 files\)$/m);
  assert.match(r.text, /^interrupted: yes$/m);
  assert.match(r.text, /^sandbox paused: yes$/m);
  assert.match(r.text, /^status: cancelled$/m);

  const p = paths();
  const bash = p.findIndex(x => x.includes('/api/bash/execute_bash_command'));
  const intr = p.findIndex(x => x.includes('/interrupt'));
  const pause = p.findIndex(x => x.includes('/sandboxes/sb1/pause'));
  assert.ok(bash >= 0 && intr > bash && pause > intr, `order was ${p.join(' | ')}`);

  const row = q.getConv.get(id);
  assert.equal(row.status, 'cancelled');
  assert.ok(row.cancelled_at);
  const change = q.changesSince.all(0).filter(c => c.what === 'status' && c.task_id === id).pop();
  assert.equal(change.new, 'cancelled');
});

test('a missing interrupt route falls back to pause', async () => {
  fakes.reset();
  fakes.state.interruptStatus = 404;
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: CHK, stderr: '' });
  const id = setup('bbbb2222bbbb');
  const r = await cancelTask(id);
  assert.equal(r.interrupted, true);
  const p = paths();
  assert.ok(p.some(x => x.includes('/interrupt')), 'interrupt was tried first');
  assert.ok(p.some(x => x.includes('/api/conversations/bbbb2222bbbb/pause')), 'pause conversation was the fallback');
});

test('cancelling twice does nothing the second time', async () => {
  fakes.reset();
  fakes.state.interruptStatus = 200;
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: CHK, stderr: '' });
  const id = setup('cccc3333cccc');
  await cancelTask(id);
  fakes.reset();
  const again = await cancelTask(id);
  assert.equal(again.already_cancelled, true);
  assert.match(again.text, /^already cancelled at .*; nothing to do$/);
  assert.equal(fakes.calls.length, 0, 'no request was made the second time');
});

test('cancelled is sticky until a message is sent', () => {
  const id = setup('dddd4444dddd', { cancelled_at: Date.now(), status: 'cancelled' });
  const row = q.getConv.get(id);
  assert.equal(deriveStatus(row), 'cancelled', 'even while execution_status still says running');
  noteMessageSent(id);
  const after = q.getConv.get(id);
  assert.equal(after.cancelled_at, null);
  assert.equal(after.status, 'running');
  assert.notEqual(deriveStatus(after), 'cancelled');
});

test('a waiter listening for cancelled wakes on cancel', async () => {
  fakes.reset();
  fakes.state.interruptStatus = 200;
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: CHK, stderr: '' });
  const id = setup('eeee5555eeee');
  const cursor = q.maxChange.get().seq;
  const waiting = waitFor({ ids: [id], events: ['cancelled'], since: cursor, timeoutSec: 5 });
  await new Promise(r => setTimeout(r, 20));
  await cancelTask(id);
  const r = await waiting;
  assert.equal(r.reason, 'changed');
  assert.equal(r.timed_out, false);
  assert.equal(r.changes[0].kind, 'cancelled');
  assert.equal(r.tasks[0].status, 'cancelled');
});

test('push_wip=false and pause_sandbox=false skip those steps but still stop the agent', async () => {
  fakes.reset();
  fakes.state.interruptStatus = 200;
  const id = setup('ffff6666ffff');
  const r = await cancelTask(id, { pushWip: false, pauseSandbox: false });
  assert.equal(r.checkpoint, null);
  assert.equal(r.paused, false);
  assert.equal(r.interrupted, true);
  const p = paths();
  assert.ok(!p.some(x => x.includes('/api/bash/execute_bash_command')));
  assert.ok(!p.some(x => x.includes('/sandboxes/sb1/pause')));
  assert.match(r.text, /^checkpoint: skipped \(push_wip=false\)$/m);
});

test('a paused sandbox skips the checkpoint and the interrupt, but the conversation is cancelled', async () => {
  fakes.reset();
  fakes.state.conv.sandbox_status = 'PAUSED';
  const id = setup('9999aaaa9999', { sandbox_status: 'PAUSED', execution_status: 'paused' });
  const r = await cancelTask(id);
  assert.equal(r.checkpoint, null);
  assert.equal(r.interrupted, false);
  assert.equal(r.paused, true, 'the sandbox pause is still attempted');
  assert.match(r.text, /^checkpoint: skipped \(sandbox is PAUSED\)$/m);
  assert.equal(q.getConv.get(id).status, 'cancelled');
  fakes.state.conv.sandbox_status = 'RUNNING';
});

test('unknown ids are 404 and a start task without a conversation is 409', async () => {
  await assert.rejects(() => cancelTask('nope-nope'), e => e.status === 404 && /Unknown conversation/.test(e.message));
  q.insertTask.run('task-noconv-1', null, 'WORKING', null, 'a/b', 'main', 'x', new Date().toISOString(), new Date().toISOString());
  await assert.rejects(() => cancelTask('task-noconv-1'), e => e.status === 409 && /no conversation yet/.test(e.message));
});

test('checkpoint_now runs a manual checkpoint with the requested branch and reports it', async () => {
  fakes.reset();
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: 'CHECKPOINT_BRANCH=wip/manual1\nCHECKPOINT_SHA=9876543210\nCHECKPOINT_FILES=5\nCHECKPOINT_OK=1\n', stderr: '' });
  const id = setup('1234abcd1234');
  const r = await checkpointNow(id, { branch: 'wip/manual1' });
  assert.equal(r.conversation_id, id);
  assert.equal(r.ok, true);
  assert.equal(r.branch, 'wip/manual1');
  assert.equal(r.files, 5);
  assert.equal(r.text, 'checkpoint pushed: wip/manual1 @ 9876543 (5 files)');
  assert.equal(fakes.callsTo('agent').filter(c => c.path === '/api/bash/execute_bash_command').length, 1);
});

test('checkpoint_now on a paused sandbox resumes it by default', async () => {
  fakes.reset();
  fakes.state.conv.sandbox_status = 'PAUSED';
  Object.assign(fakes.state.bash, { exit_code: 0, stdout: 'CHECKPOINT_BRANCH=wip/x\nCHECKPOINT_SHA=111\nCHECKPOINT_FILES=1\nCHECKPOINT_OK=1\n', stderr: '' });
  const id = setup('5678abcd5678', { sandbox_status: 'PAUSED' });
  const r = await checkpointNow(id);
  assert.equal(r.ok, true);
  assert.ok(paths().includes('app POST /api/v1/sandboxes/sb1/resume'));
  fakes.state.conv.sandbox_status = 'RUNNING';
});
