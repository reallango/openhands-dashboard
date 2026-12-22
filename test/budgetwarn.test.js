import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-budgetwarn-'));
process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { q, saveConv } = await import('../src/db.js');
const { checkBudget } = await import('../src/poller.js');

const ID = 'dddddddd000000000000000000000001';
let n = 0;
const event = (kind, title, extra = {}) => q.insertEvent.run(ID, `ev-${n++}`, new Date().toISOString(), kind, extra.source ?? '', null,
  title, extra.body ?? '', extra.isError ?? 0, extra.stepKey ?? null);
const actions = count => { for (let i = 0; i < count; i++) event('ActionEvent', '$ ls', { source: 'agent', stepKey: `r${n++}` }); };
const budgetChanges = () => q.changesSince.all(0).filter(c => c.task_id === ID && c.what === 'budget').map(c => c.new);

saveConv(ID, { status: 'running', title: 't' });
event('ConversationStateUpdateEvent', 'Status: running');

test('each level fires once per run, and again in a new run', () => {
  actions(350);
  assert.equal(checkBudget(ID), true);
  assert.deepEqual(budgetChanges(), ['70']);
  assert.equal(q.getConv.get(ID).budget_warned, `${q.getConv.get(ID).budget_warned.split(':')[0]}:70`);

  assert.equal(checkBudget(ID), false, 'the same level does not fire twice');
  assert.deepEqual(budgetChanges(), ['70']);

  actions(100);
  assert.equal(checkBudget(ID), true);
  assert.deepEqual(budgetChanges(), ['70', '90']);
  assert.equal(checkBudget(ID), false);

  // A new run: an error, then running again, then the counter starts over.
  event('ConversationStateUpdateEvent', 'Status: error');
  event('ConversationStateUpdateEvent', 'Status: running');
  actions(350);
  assert.equal(checkBudget(ID), true);
  assert.deepEqual(budgetChanges(), ['70', '90', '70']);
});

test('a conversation that is not active gets no budget warning', () => {
  saveConv(ID, { status: 'finished' });
  event('ConversationStateUpdateEvent', 'Status: running');
  actions(400);
  assert.equal(checkBudget(ID), false);
});
