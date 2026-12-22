import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakes } from './fake-openhands.js';

const fakes = await startFakes();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-ckpt-http-'));
process.env.OPENHANDS_API_BASE = `${fakes.appBase}/api/v1`;
process.env.OPENHANDS_API_KEY = 'app-key';
process.env.CHECKPOINT_MIN_INTERVAL_SEC = '30';
const { q } = await import('../src/db.js');
const { bus } = await import('../src/bus.js');
const { runCheckpoint } = await import('../src/checkpoint.js');

test.after(() => fakes.close());

const ok = (stdout, extra = {}) => Object.assign(fakes.state.bash, { exit_code: 0, stdout, stderr: '' }, extra);
const bashCalls = () => fakes.callsTo('agent').filter(c => c.path === '/api/bash/execute_bash_command');

test('a successful checkpoint is recorded and wakes waiters', async () => {
  fakes.reset();
  ok('CHECKPOINT_BRANCH=wip/aaaa0001\nCHECKPOINT_SHA=abcdef1234567\nCHECKPOINT_FILES=3\nCHECKPOINT_OK=1\n');
  let woken = 0;
  const onChange = () => { woken++; };
  bus.on('change', onChange);
  const r = await runCheckpoint('aaaa0001bbbb', { reason: 'manual' });
  bus.off('change', onChange);

  assert.equal(r.ok, true);
  assert.equal(r.branch, 'wip/aaaa0001');
  assert.equal(r.sha, 'abcdef1234567');
  assert.equal(r.files, 3);
  assert.equal(r.unchanged, false);
  assert.equal(woken, 1);

  const row = q.checkpointsFor.all('aaaa0001bbbb', 1)[0];
  assert.equal(row.ok, 1);
  assert.equal(row.branch, 'wip/aaaa0001');
  assert.equal(row.sha, 'abcdef1234567');
  assert.equal(row.files, 3);
  const change = q.changesSince.all(0).filter(c => c.what === 'checkpoint').pop();
  assert.equal(change.task_id, 'aaaa0001bbbb');
  assert.equal(change.new, 'wip/aaaa0001@abcdef1');

  const [call] = bashCalls();
  assert.equal(call.headers['x-session-api-key'], 'session-key-secret-123');
  assert.match(call.body.command, /cd '\/workspace\/project\/Bosun'/, 'the repo path comes from repositories[].path');
  assert.equal(call.body.timeout, 120);
});

test('a push failure is recorded with a redacted detail', async () => {
  fakes.reset();
  ok('CHECKPOINT_ERROR=git push failed (exit 4)\nremote: https://user:ghp_abcdefghij@github.com/x denied\nsession-key-secret-123\n', { exit_code: 4 });
  const r = await runCheckpoint('bbbb0002cccc', { reason: 'manual' });
  assert.equal(r.ok, false);
  assert.match(r.error, /git push failed \(exit 4\)/);
  assert.ok(!r.error.includes('ghp_abcdefghij'));
  assert.ok(!r.error.includes('session-key-secret-123'));

  const row = q.checkpointsFor.all('bbbb0002cccc', 1)[0];
  assert.equal(row.ok, 0);
  assert.match(row.detail, /git push failed/);
  assert.ok(!row.detail.includes('ghp_abcdefghij'), 'the token never reaches SQLite');
  assert.ok(!row.detail.includes('session-key-secret-123'), 'the session key never reaches SQLite');
  const change = q.changesSince.all(0).filter(c => c.what === 'checkpoint' && c.task_id === 'bbbb0002cccc').pop();
  assert.match(change.new, /^failed: git push failed/);
});

test('a paused sandbox is skipped unless the caller asked to resume it', async () => {
  fakes.state.conv.sandbox_status = 'PAUSED';
  fakes.reset();
  const skipped = await runCheckpoint('cccc0003dddd', { reason: 'manual', resume: false });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, 'sandbox is PAUSED');
  assert.equal(bashCalls().length, 0);
  assert.equal(q.checkpointsFor.all('cccc0003dddd', 10).length, 0);

  ok('CHECKPOINT_BRANCH=wip/cccc0003\nCHECKPOINT_SHA=1234567\nCHECKPOINT_FILES=1\nCHECKPOINT_OK=1\n');
  const resumed = await runCheckpoint('cccc0003dddd', { reason: 'manual', resume: true });
  assert.equal(resumed.ok, true);
  const paths = fakes.callsTo('app').map(c => `${c.method} ${c.path}`);
  assert.ok(paths.includes('POST /api/v1/sandboxes/sb1/resume'), `resume was called: ${paths}`);
  assert.equal(bashCalls().length, 1);
  fakes.state.conv.sandbox_status = 'RUNNING';
});

test('an automatic checkpoint honours the minimum interval, a manual one does not', async () => {
  ok('CHECKPOINT_BRANCH=wip/dddd0004\nCHECKPOINT_SHA=9999999\nCHECKPOINT_FILES=1\nCHECKPOINT_OK=1\n');
  const first = await runCheckpoint('dddd0004eeee', { reason: 'every_n' });
  assert.equal(first.ok, true);
  const second = await runCheckpoint('dddd0004eeee', { reason: 'every_n' });
  assert.equal(second.ok, false);
  assert.match(second.skipped, /last checkpoint was \d+s ago/);
  const manual = await runCheckpoint('dddd0004eeee', { reason: 'manual' });
  assert.equal(manual.ok, true);
});

test('a second checkpoint for the same conversation joins the one in flight', async () => {
  fakes.reset();
  ok('CHECKPOINT_BRANCH=wip/eeee0005\nCHECKPOINT_SHA=24680\nCHECKPOINT_FILES=1\nCHECKPOINT_OK=1\n');
  const [a, b] = await Promise.all([
    runCheckpoint('eeee0005ffff', { reason: 'manual' }),
    runCheckpoint('eeee0005ffff', { reason: 'manual' }),
  ]);
  assert.equal(a, b, 'the same promise result');
  assert.equal(bashCalls().length, 1);
});

test('an unchanged snapshot is recorded but does not wake waiters', async () => {
  fakes.reset();
  ok('CHECKPOINT_BRANCH=wip/ffff0006\nCHECKPOINT_SHA=13579\nCHECKPOINT_FILES=0\nCHECKPOINT_UNCHANGED=1\n');
  let woken = 0;
  const onChange = () => { woken++; };
  bus.on('change', onChange);
  const r = await runCheckpoint('ffff0006aaaa', { reason: 'manual' });
  bus.off('change', onChange);
  assert.equal(r.ok, true);
  assert.equal(r.unchanged, true);
  assert.equal(woken, 0);
  const row = q.checkpointsFor.all('ffff0006aaaa', 1)[0];
  assert.equal(row.detail, 'unchanged');
});

test('an unknown conversation is a 404', async () => {
  await assert.rejects(() => runCheckpoint('missing0001', { reason: 'manual' }), e => e.status === 404);
});
