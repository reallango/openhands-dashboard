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
