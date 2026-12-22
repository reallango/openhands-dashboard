import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcp, TOOLS } from '../src/mcp.js';

const CONV = '50cbebe492564ea7899d24a87d57ff53';

function fakeOps(overrides = {}) {
  const sent = [];
  const ops = {
    summary: () => ({ text: 'no tasks\ncursor=0' }),
    wait: async () => ({ text: 'timeout (no change)\ncursor=0', cursor: 0, reason: 'timeout' }),
    steps: async () => ({ text: 'no steps' }),
    start: async () => ({ start_task_id: 'task-1', status: 'WORKING', repo: 'a/b', branch: 'main' }),
    send: async (id, message) => { sent.push({ id, message }); return { conversation_id: CONV, resumed: true, cursor: 42 }; },
    ...overrides,
  };
  return { ops, sent };
}

const call = async (mcp, msg) => (await mcp.handlePost(JSON.stringify(msg))).body;

test('tools/list includes send_message with the documented schema', async () => {
  const { ops } = fakeOps();
  const body = await call(createMcp(ops), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = body.result.tools.find(t => t.name === 'send_message');
  assert.ok(tool, 'send_message is listed');
  assert.deepEqual(tool.inputSchema.required, ['id', 'message']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(TOOLS.filter(t => t.name === 'send_message').length, 1);
});

test('tools/call send_message forwards the args and formats the reply', async () => {
  const { ops, sent } = fakeOps();
  const body = await call(createMcp(ops), {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'send_message', arguments: { id: CONV.slice(0, 8), message: 'commit and push, open the PR' } },
  });
  assert.equal(body.result.isError, undefined);
  assert.deepEqual(sent, [{ id: CONV.slice(0, 8), message: 'commit and push, open the PR' }]);
  assert.equal(body.result.content[0].text,
    `sent to ${CONV} (resumed the sandbox first)\nNext: wait_for_tasks with ids=["${CONV}"] since=42`);
});

test('tools/call send_message without a message is an error', async () => {
  const { ops, sent } = fakeOps();
  const body = await call(createMcp(ops), {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'send_message', arguments: { id: CONV } },
  });
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, 'message is required');
  assert.equal(sent.length, 0);
});

test('tools/call send_message without an id is an error', async () => {
  const { ops } = fakeOps();
  const body = await call(createMcp(ops), {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'send_message', arguments: { message: 'hello' } },
  });
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, 'id is required');
});

test('get_account is listed read-only and passes refresh through', async () => {
  const seen = [];
  const { ops } = fakeOps({ account: async a => { seen.push(a); return { text: 'plan: free plan\nsandboxes: 2/20 used today' }; } });
  const mcp = createMcp(ops);
  const list = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find(t => t.name === 'get_account');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const body = await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_account', arguments: { refresh: true } } });
  assert.equal(body.result.content[0].text, 'plan: free plan\nsandboxes: 2/20 used today');
  await call(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_account', arguments: {} } });
  assert.deepEqual(seen, [{ refresh: true }, { refresh: false }]);
});

test('get_state is listed read-only and forwards format', async () => {
  const seen = [];
  const { ops } = fakeOps({ state: async id => { seen.push(id); return { json: { conversation_id: CONV, status: 'running' }, text: `conversation_id: ${CONV}` }; } });
  const mcp = createMcp(ops);
  const list = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find(t => t.name === 'get_state');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ['id']);
  assert.equal(tool.inputSchema.additionalProperties, false);

  const text = await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_state', arguments: { id: CONV.slice(0, 8) } } });
  assert.equal(text.result.content[0].text, `conversation_id: ${CONV}`);
  const json = await call(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_state', arguments: { id: CONV, format: 'json' } } });
  assert.deepEqual(JSON.parse(json.result.content[0].text), { conversation_id: CONV, status: 'running' });
  assert.deepEqual(seen, [CONV.slice(0, 8), CONV]);

  const missing = await call(mcp, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_state', arguments: {} } });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.result.content[0].text, 'id is required');
});

test('wait_for_tasks passes events and format through and returns json as text', async () => {
  const seen = [];
  const { ops } = fakeOps({ wait: async a => { seen.push(a); return { text: 'changed: x', reason: 'changed', cursor: 9, timed_out: false, changes: [], tasks: [] }; } });
  const mcp = createMcp(ops);
  const text = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_tasks', arguments: { ids: [CONV], events: ['budget'], since: 3 } } });
  assert.equal(text.result.content[0].text, 'changed: x');
  // No progress token in this call, so the default 600 s is capped at 280 s.
  assert.deepEqual(seen[0], { ids: [CONV], timeoutSec: 280, since: 3, events: ['budget'], format: 'text' });

  const json = await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait_for_tasks', arguments: { ids: [CONV], format: 'json' } } });
  assert.deepEqual(JSON.parse(json.result.content[0].text), { reason: 'changed', cursor: 9, timed_out: false, changes: [], tasks: [] });
  assert.equal(seen[1].format, 'json');
});

test('a long wait without a progress token says why it stopped and what to pass next', async () => {
  const { ops } = fakeOps({ wait: async () => ({ text: 'timeout after 280s: no matching event (cursor unchanged: 7)', reason: 'timeout', cursor: 7 }) });
  const body = await call(createMcp(ops), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_tasks', arguments: { timeout_sec: 900 } } });
  const t = body.result.content[0].text;
  assert.match(t, /stopped at 280s because this client sends no progress token/);
  assert.match(t, /since=7/);
  assert.match(t, /1800 s in one call/);
});

test('start_task passes max_budget_usd through and shows it', async () => {
  const seen = [];
  const { ops } = fakeOps({ start: async args => { seen.push(args); return { start_task_id: 't1', status: 'WORKING', repo: 'a/b', branch: 'main', max_budget_usd: 2.5 }; } });
  const mcp = createMcp(ops);
  const body = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_task', arguments: { brief: 'x', max_budget_usd: 2.5 } } });
  assert.equal(seen[0].max_budget_usd, 2.5);
  assert.match(body.result.content[0].text, /max_budget_usd=2\.5/);
  const tool = (await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.find(t => t.name === 'start_task');
  assert.ok(tool.inputSchema.properties.max_budget_usd);
  assert.equal(tool.inputSchema.properties.max_iterations, undefined, 'the start request has no iteration cap field');
});

test('the server info and instructions carry the new version and the per-run cap', async () => {
  const { ops } = fakeOps();
  const body = await call(createMcp(ops), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(body.result.serverInfo.version, '0.5.0');
  assert.match(body.result.instructions, /PER RUN, not per conversation/);
  assert.match(body.result.instructions, /get_state/);
});

test('checkpoint_now and cancel_task are listed with the documented schemas and annotations', async () => {
  const { ops } = fakeOps();
  const list = await call(createMcp(ops), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const byName = Object.fromEntries(list.result.tools.map(t => [t.name, t]));
  assert.ok(byName.checkpoint_now && byName.cancel_task);

  assert.deepEqual(byName.checkpoint_now.inputSchema.required, ['id']);
  assert.deepEqual(Object.keys(byName.checkpoint_now.inputSchema.properties), ['id', 'branch', 'resume', 'format']);
  assert.equal(byName.checkpoint_now.annotations.readOnlyHint, false);
  assert.equal(byName.checkpoint_now.annotations.destructiveHint, false);
  assert.equal(byName.checkpoint_now.annotations.idempotentHint, true);

  assert.deepEqual(byName.cancel_task.inputSchema.required, ['id']);
  assert.deepEqual(Object.keys(byName.cancel_task.inputSchema.properties), ['id', 'push_wip', 'pause_sandbox', 'format']);
  assert.equal(byName.cancel_task.annotations.readOnlyHint, false);
  assert.equal(byName.cancel_task.annotations.destructiveHint, true);
  assert.equal(byName.cancel_task.annotations.idempotentHint, true);

  assert.ok(byName.start_task.inputSchema.properties.checkpoint, 'start_task takes checkpoint settings');
  assert.equal(byName.start_task.inputSchema.properties.checkpoint.properties.every_n_iterations.type, 'integer');
});

test('checkpoint_now and cancel_task pass their flags and return text or json', async () => {
  const seen = [];
  const { ops } = fakeOps({
    checkpoint: async (id, o) => {
      seen.push(['checkpoint', id, o]);
      return { conversation_id: id, ok: true, branch: 'wip/x', sha: 'abcdef1', files: 2, text: 'checkpoint pushed: wip/x @ abcdef1 (2 files)' };
    },
    cancel: async (id, o) => {
      seen.push(['cancel', id, o]);
      return { conversation_id: id, status: 'cancelled', interrupted: true, paused: true, text: 'cancelled x' };
    },
  });
  const mcp = createMcp(ops);

  const t = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'checkpoint_now', arguments: { id: 'c1', branch: 'wip/x', resume: false } } });
  assert.equal(t.result.content[0].text, 'checkpoint pushed: wip/x @ abcdef1 (2 files)');
  assert.deepEqual(seen[0], ['checkpoint', 'c1', { branch: 'wip/x', resume: false }]);

  const j = await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cancel_task', arguments: { id: 'c1', push_wip: false, format: 'json' } } });
  const obj = JSON.parse(j.result.content[0].text);
  assert.equal(obj.status, 'cancelled');
  assert.equal(obj.text, undefined, 'the text form is not repeated in the object');
  assert.deepEqual(seen[1], ['cancel', 'c1', { pushWip: false, pauseSandbox: true }]);

  const missing = await call(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cancel_task', arguments: {} } });
  assert.equal(missing.result.content[0].text, 'id is required');
});

test('get_state asks for the live git probe unless live is false', async () => {
  const seen = [];
  const { ops } = fakeOps({
    state: async (id, o) => { seen.push([id, o]); return { json: { conversation_id: id }, text: `block ${id}` }; },
  });
  const mcp = createMcp(ops);
  const t = await call(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_state', arguments: { id: 'c1' } } });
  assert.equal(t.result.content[0].text, 'block c1');
  const off = await call(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_state', arguments: { id: 'c1', live: false } } });
  assert.equal(off.result.content[0].text, 'block c1');
  assert.deepEqual(seen, [['c1', { live: true }], ['c1', { live: false }]]);
});
