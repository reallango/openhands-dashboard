import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakes } from './fake-openhands.js';

const fakes = await startFakes();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-auto-'));
process.env.OPENHANDS_API_BASE = `${fakes.appBase}/api/v1`;
process.env.OPENHANDS_API_KEY = 'app-key';
process.env.CHECKPOINT_MIN_INTERVAL_SEC = '0';
const { q, saveConv } = await import('../src/db.js');
const { bindCheckpointSettings, resolveCheckpointSettings, shouldCheckpoint } = await import('../src/checkpoint.js');
const { autoCheckpoint } = await import('../src/poller.js');

test.after(() => fakes.close());

const settings = (over = {}) => ({ enabled: true, branch: '', every_n_iterations: 50, on_error: true, on_budget_pct: 80, ...over });
const it = (used, extra = {}) => ({ used, max: 500, left: 500 - used, pct: Math.round((used / 500) * 100), scope: 'run', run_started_seq: 1, ...extra });

test('shouldCheckpoint picks every reason, once per run, and respects the interval', () => {
  const base = { settings: settings(), iterations: it(10), lastCheckpointIteration: 0, now: 1_000_000, lastAt: null };
  assert.equal(shouldCheckpoint({ ...base, settings: settings({ enabled: false }) }), null);
  assert.equal(shouldCheckpoint(base), null, 'nothing crossed yet');

  assert.equal(shouldCheckpoint({ ...base, iterations: it(50) }), 'every_n');
  assert.equal(shouldCheckpoint({ ...base, iterations: it(49) }), null);
  assert.equal(shouldCheckpoint({ ...base, iterations: it(60), lastCheckpointIteration: 20 }), null, 'counted from the last one');
  assert.equal(shouldCheckpoint({ ...base, iterations: it(70), lastCheckpointIteration: 20 }), 'every_n');

  // every_n is set out of the way so only the budget rule can fire.
  const budget = { ...base, settings: settings({ every_n_iterations: 1000 }), iterations: it(400) };
  assert.equal(shouldCheckpoint(budget), 'budget');
  assert.equal(shouldCheckpoint({ ...budget, firedBudgetCheckpointRun: 1 }), null, 'once per run');
  assert.equal(shouldCheckpoint({ ...budget, iterations: it(400, { run_started_seq: 2 }), firedBudgetCheckpointRun: 1 }), 'budget');
  assert.equal(shouldCheckpoint({ ...budget, settings: settings({ every_n_iterations: 1000, on_budget_pct: 95 }) }), null);

  for (const to of ['error', 'stuck', 'stalled']) {
    assert.equal(shouldCheckpoint({ ...base, statusChange: { from: 'running', to } }), 'error', to);
  }
  assert.equal(shouldCheckpoint({ ...base, statusChange: { from: 'running', to: 'finished' } }), null);
  assert.equal(shouldCheckpoint({ ...base, statusChange: { from: 'running', to: 'error' }, settings: settings({ on_error: false }) }), null);

  // The interval blocks automatic reasons only (manual checkpoints never come through here).
  assert.equal(shouldCheckpoint({ ...base, iterations: it(50), lastAt: 1_000_000 - 30_000, minIntervalSec: 120 }), null);
  assert.equal(shouldCheckpoint({ ...base, iterations: it(50), lastAt: 1_000_000 - 121_000, minIntervalSec: 120 }), 'every_n');
  assert.equal(shouldCheckpoint({ ...base, iterations: it(50), lastAt: 1_000_000 - 30_000, minIntervalSec: 0 }), 'every_n');
});

test('checkpoint settings default from the environment and validate the branch', () => {
  assert.deepEqual(resolveCheckpointSettings(undefined), {
    enabled: true, branch: '', every_n_iterations: 50, on_error: true, on_budget_pct: 80,
  });
  assert.deepEqual(resolveCheckpointSettings({ enabled: false, branch: 'wip/mine', every_n_iterations: 5, on_error: false, on_budget_pct: 60 }), {
    enabled: false, branch: 'wip/mine', every_n_iterations: 5, on_error: false, on_budget_pct: 60,
  });
  assert.equal(resolveCheckpointSettings({ every_n_iterations: 0 }).every_n_iterations, 50, 'a non-positive count falls back');
  assert.equal(resolveCheckpointSettings({ on_budget_pct: 300 }).on_budget_pct, 80);
  assert.throws(() => resolveCheckpointSettings({ branch: 'main' }), /wip/);
  assert.throws(() => resolveCheckpointSettings('nope'), /must be an object/);
});

test('settings stored against a start task move to the conversation when it appears', () => {
  q.setSettings.run('task-1', 'task-1', JSON.stringify(settings({ branch: 'wip/task1' })));
  assert.equal(bindCheckpointSettings('task-1', 'conv-1'), true);
  assert.equal(q.getSettings.get('conv-1').checkpoint, JSON.stringify(settings({ branch: 'wip/task1' })));
  assert.equal(q.getSettings.get('task-1'), undefined, 'the placeholder row is gone');
  assert.equal(bindCheckpointSettings('task-1', 'conv-1'), true, 'binding twice is fine');
  assert.equal(bindCheckpointSettings('nope', 'conv-2'), false);
});

test('an active conversation that crosses N iterations gets exactly one checkpoint', async () => {
  fakes.reset();
  Object.assign(fakes.state.bash, { exit_code: 0, stderr: '', stdout: 'CHECKPOINT_BRANCH=wip/aaaa1111\nCHECKPOINT_SHA=abc1234\nCHECKPOINT_FILES=2\nCHECKPOINT_OK=1\n' });
  const id = 'aaaa1111bbbb';
  saveConv(id, { status: 'running', execution_status: 'running', sandbox_status: 'RUNNING', title: 'auto' });
  q.setSettings.run(id, 'task-auto', JSON.stringify(settings({ every_n_iterations: 2 })));
  q.insertEvent.run(id, 'e1', new Date().toISOString(), 'ActionEvent', 'agent', '$ a', '$ a', '', 0, 'r1');
  q.insertEvent.run(id, 'e2', new Date().toISOString(), 'ActionEvent', 'agent', '$ b', '$ b', '', 0, 'r2');

  const first = await autoCheckpoint(id);
  assert.equal(first?.ok, true);
  assert.equal(q.getConv.get(id).last_ckpt_iter, 2);
  assert.equal(q.checkpointsFor.all(id, 10).length, 1);

  const second = await autoCheckpoint(id);
  assert.equal(second, null, 'the counter moved with the checkpoint');
  assert.equal(q.checkpointsFor.all(id, 10).length, 1);
  assert.equal(fakes.callsTo('agent').filter(c => c.path === '/api/bash/execute_bash_command').length, 1);
});

test('a status change to error fires an error checkpoint, a budget crossing fires once per run', async () => {
  fakes.reset();
  Object.assign(fakes.state.bash, { exit_code: 0, stderr: '', stdout: 'CHECKPOINT_BRANCH=wip/cccc2222\nCHECKPOINT_SHA=def5678\nCHECKPOINT_FILES=1\nCHECKPOINT_OK=1\n' });
  const id = 'cccc2222dddd';
  saveConv(id, { status: 'running', execution_status: 'running', sandbox_status: 'RUNNING' });
  q.setSettings.run(id, 'task-2', JSON.stringify(settings({ every_n_iterations: 1000, on_budget_pct: 80 })));
  // The platform told us the real cap: 10. Eight actions is 80%.
  q.insertEvent.run(id, 'err0', new Date().toISOString(), 'ConversationErrorEvent', '', '', 'MaxIterationsReached',
    'Agent reached maximum iterations limit (10).', 1, null);
  for (let i = 1; i <= 8; i++) {
    q.insertEvent.run(id, `b${i}`, new Date().toISOString(), 'ActionEvent', 'agent', '$ x', '$ x', '', 0, `resp-${i}`);
  }
  const r = await autoCheckpoint(id);
  assert.equal(r?.ok, true);
  assert.equal(q.checkpointsFor.all(id, 10)[0].reason, 'budget');
  assert.equal(q.getConv.get(id).last_ckpt_run, 0, 'the run that fired is remembered');

  assert.equal(await autoCheckpoint(id), null, 'not again in the same run');

  saveConv(id, { status: 'error' });
  const err = await autoCheckpoint(id, { from: 'running', to: 'error' });
  assert.equal(err?.ok, true);
  assert.equal(q.checkpointsFor.all(id, 10)[0].reason, 'error');
});

test('a conversation without settings, or a finished one, is never checkpointed', async () => {
  fakes.reset();
  const id = 'eeee3333ffff';
  saveConv(id, { status: 'running', execution_status: 'running', sandbox_status: 'RUNNING' });
  q.insertEvent.run(id, 'x1', new Date().toISOString(), 'ActionEvent', 'agent', '$ x', '$ x', '', 0, 'r1');
  assert.equal(await autoCheckpoint(id), null);
  q.setSettings.run(id, 'task-3', JSON.stringify(settings({ every_n_iterations: 1 })));
  saveConv(id, { status: 'finished', execution_status: 'finished' });
  assert.equal(await autoCheckpoint(id), null);
  assert.equal(fakes.callsTo('agent').length, 0);
});
