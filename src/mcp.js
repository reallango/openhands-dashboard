// MCP endpoint (Streamable HTTP transport, stateless, JSON replies only). It exposes the dashboard's operations as
// tools so Claude can use them without writing HTTP calls. Authentication (the API token) is checked by the router.

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'openhands-dashboard', title: 'OpenHands dashboard', version: '0.5.0' };

const INSTRUCTIONS = `Tools for following OpenHands Cloud agent conversations through the owner's dashboard. Replies are short text.
- list_tasks: one line per active or recent task (id, status, time since the last activity, repo@branch, PR, title, used/max iterations of the current run, latest step), then an account line (plan, daily sandboxes used/left and reset time, credits). Ends with cursor=N.
- wait_for_tasks: blocks until one of the listed tasks does something from \`events\` (default: finishes, errors, gets stuck or stalled, waits for input, opens a PR, hits a budget warning, is cancelled, or its start fails), or the timeout passes. One call replaces repeated polling. Pass the returned cursor as since to keep waiting; pass events to choose what wakes it (add checkpoint for checkpoint pushes). Clients that send a progress token can wait up to 1800 s in one call; others are capped at 280 s.
- get_steps: the steps of one conversation, when something looks wrong.
- get_state: everything about one conversation in one call: ids, status and when it changed, the current run's iteration budget, the full text of the latest agent message, the latest error, PRs, cost, the last checkpoints, and the sandbox's git state (branch, HEAD, uncommitted files, unpushed commits; live=false to skip the probe).
- checkpoint_now: pushes the work in progress to a safe wip/<conversation id> branch now, without touching the agent's branch, HEAD, index or working tree. Automatic checkpoints (every N iterations, at a budget level, and on error) happen only for conversations started here with start_task.
- cancel_task: pushes a last checkpoint (push_wip), interrupts the agent (interrupt, falling back to pause), pauses the sandbox (pause_sandbox) and marks the conversation cancelled. A follow-up message restarts it. This is destructive: the agent stops where it is.
- start_task: starts a new OpenHands conversation. It uses one of the daily sandboxes (and credits on a paid plan) and is refused when the daily sandbox limit is used up. Optional max_budget_usd caps the run's spend (max_budget_per_run). Pass its start_task_id to wait_for_tasks.
- send_message: sends a follow-up user message to an existing conversation (resumes it if paused), e.g. to ask it to commit, push and open the PR; then wait_for_tasks with the returned since.
- get_account: the OpenHands account in detail: plan, daily sandbox limit/used/left and exact reset time, credits, subscription, when it was checked. Use it before starting several tasks.
IDs can be conversation ids, start-task ids, or their first 8+ characters; replies show both.
The iteration cap (max_iteration_per_run, 500 by default) is PER RUN, not per conversation: a follow-up message starts a new run whose counter restarts at 0, while the conversation's context window is kept. A line shows it used/max of the current run.`;

const SILENT_MAX_SEC = 280;

const withoutText = ({ text: _text, ...rest }) => rest;

const READ_ONLY ={ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS = [
  {
    name: 'get_account',
    title: 'Get the OpenHands account',
    description: 'Plan (worked out from subscription and credits), daily sandbox limit, used today, left and exact reset time, prepaid credits, subscription dates, and when this was last checked (every 5 minutes). refresh: check OpenHands now (at most every 30 s). A sandbox started in the last minutes may not be counted yet.',
    inputSchema: {
      type: 'object',
      properties: { refresh: { type: 'boolean', description: 'Ask OpenHands now instead of using the last check.' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'list_tasks',
    title: 'List OpenHands tasks',
    description: 'One line per active OpenHands task, plus finished or failed ones from the last day. Statuses: setting up, running, waiting, stalled, stuck, error, finished, paused. An active or failed task also shows it used/max, the iterations of its current run. Ends with cursor=N for wait_for_tasks.',
    inputSchema: {
      type: 'object',
      properties: { all: { type: 'boolean', description: 'List every known conversation instead of only active and recent ones.' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'wait_for_tasks',
    title: 'Wait for OpenHands tasks',
    description: 'Long-poll: returns as soon as one of the given tasks does one of the things listed in events (default: finished, error, stuck, waiting, stalled, pr, budget, cancelled, start_error), otherwise after timeout_sec. Without since, a task already in such a state answers at once. With since (the cursor from a previous reply), only later changes count. Clients that send a progress token can wait up to 1800 s in one call; clients that send none are capped at 280 s, and the reply says so.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Conversation or start-task ids (or 8+ character prefixes). Empty: any task.' },
        timeout_sec: { type: 'integer', minimum: 1, maximum: 1800, description: 'Give up after this many seconds (default 600). Clients that send no progress token are limited to 280.' },
        since: { type: 'integer', minimum: 0, description: 'Cursor from a previous list_tasks or wait_for_tasks reply.' },
        events: {
          type: 'array',
          items: { type: 'string', enum: ['finished', 'error', 'stuck', 'waiting', 'stalled', 'pr', 'budget', 'cancelled', 'checkpoint', 'start_error'] },
          description: 'What wakes the waiter. Omit for the default list (everything above except checkpoint). checkpoint is not a default because checkpoint pushes are frequent.',
        },
        format: { type: 'string', enum: ['text', 'json'], description: 'text (default) for the readable reply, json for {timed_out, reason, cursor, changes, tasks}.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_steps',
    title: 'Get conversation steps',
    description: 'The steps of one conversation (messages, commands, edits, outputs), one per line, oldest first. Without since: the latest `limit` steps. Each reply ends with cursor=N; pass it as since to get only newer steps.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id, start-task id, or an 8+ character prefix.' },
        since: { type: 'integer', minimum: 0, description: 'Only steps after this cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum number of steps (default 50).' },
        full: { type: 'boolean', description: 'Include the full output of each step instead of the first 300 characters.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_state',
    title: 'Get the state of one conversation',
    description: 'Everything about one conversation in one call: conversation_id, start_task_id, title, status and status_since, execution and sandbox status, repo, base_branch, PRs, cost, model, timestamps, the iteration budget of the current run, the full text of the latest agent message, and the latest error, the last 10 checkpoints and the git state of the sandbox (branch, HEAD, uncommitted files, remote tip, unpushed commits). live=false skips the sandbox probe. format json returns the same object as JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id, start-task id, or an 8+ character prefix.' },
        live: { type: 'boolean', description: 'Ask the sandbox for its git state now (default true). false only reports the stored checkpoints.' },
        format: { type: 'string', enum: ['text', 'json'], description: 'text (default) for a readable block, json for the object.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'checkpoint_now',
    title: 'Push a checkpoint of a conversation',
    description: 'Pushes the conversation\'s work in progress to a safe wip/ branch now (default wip/<conversation id first 8>), as a commit built from a throwaway index: the agent\'s branch, HEAD, index and working tree are not touched. Files over the size limit are left out and named. resume (default true) wakes a paused sandbox first. Returns the branch, the commit and the number of files, or says that the branch already holds this state.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id, start-task id, or an 8+ character prefix.' },
        branch: { type: 'string', description: 'Target branch, wip/<name>. Default: wip/<conversation id first 8>.' },
        resume: { type: 'boolean', description: 'Wake a paused sandbox first (default true).' },
        format: { type: 'string', enum: ['text', 'json'], description: 'text (default) or json.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'cancel_task',
    title: 'Cancel a conversation and park its sandbox',
    description: 'Stops a conversation: pushes a last checkpoint (push_wip, default true), interrupts the running agent (interrupt, falling back to pause on older servers), pauses the sandbox (pause_sandbox, default true) and marks the conversation cancelled. The status stays cancelled until a message is sent, which restarts the task with a fresh run. Destructive: the agent stops where it is; the checkpoint is the only copy of uncommitted work. Idempotent: cancelling twice does nothing the second time.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id, start-task id, or an 8+ character prefix.' },
        push_wip: { type: 'boolean', description: 'Push a checkpoint before stopping (default true).' },
        pause_sandbox: { type: 'boolean', description: 'Pause the sandbox afterwards (default true).' },
        format: { type: 'string', enum: ['text', 'json'], description: 'text (default) or json.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'start_task',
    title: 'Start an OpenHands task',
    description: 'Starts a new OpenHands Cloud conversation on a GitHub repository with the given brief. This spends OpenHands credits. Returns the start_task_id to pass to wait_for_tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'GitHub repository as owner/name (default: the dashboard\'s DEFAULT_REPO).' },
        branch: { type: 'string', description: 'Branch to start from (default: DEFAULT_BRANCH).' },
        title: { type: 'string', description: 'Conversation title.' },
        brief: { type: 'string', description: 'The full task description for the agent.' },
        max_budget_usd: { type: 'number', minimum: 0, description: 'Optional hard ceiling in US dollars for this run (sent as max_budget_per_run). Omit to use the account default.' },
        checkpoint: {
          type: 'object',
          description: 'Automatic checkpoints for this conversation (default: on, every 50 iterations, at 80% of the run, and on error).',
          properties: {
            enabled: { type: 'boolean', description: 'Turn automatic checkpoints on or off (default: CHECKPOINTS, on).' },
            branch: { type: 'string', description: 'Target branch, wip/<name> (default wip/<conversation id first 8>).' },
            every_n_iterations: { type: 'integer', minimum: 1, description: 'Checkpoint after this many more iterations (default CHECKPOINT_EVERY, 50).' },
            on_error: { type: 'boolean', description: 'Checkpoint when the conversation goes to error, stuck or stalled (default true).' },
            on_budget_pct: { type: 'integer', minimum: 1, maximum: 100, description: 'Checkpoint once per run at this share of the iteration cap (default CHECKPOINT_AT_PCT, 80).' },
          },
          additionalProperties: false,
        },
      },
      required: ['brief'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'send_message',
    title: 'Send a message to a conversation',
    description: 'Sends a follow-up user message to an existing conversation and starts the agent again (resuming a paused sandbox first). Use it to ask an agent to commit, push and open the PR after it stopped, or after it hit the iteration limit: a follow-up starts a new run whose iteration counter restarts at 0, while the context window is kept. Returns the conversation id and a cursor for wait_for_tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Conversation id, start-task id, or an 8+ character prefix.' },
        message: { type: 'string', description: 'The message to send to the agent.' },
      },
      required: ['id', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

// ops: { summary({all}), wait({ids, timeoutSec, since}, signal), steps(id, {since, limit, full}), start(body), send(id, message), account({refresh}) } -> { text }
export function createMcp(ops) {
  const inflight = new Map(); // request id -> AbortController, for notifications/cancelled

  async function callTool(name, args, signal, ctx) {
    switch (name) {
      case 'get_account':
        return (await ops.account({ refresh: !!args.refresh })).text;
      case 'list_tasks':
        return ops.summary({ all: !!args.all }).text;
      case 'wait_for_tasks': {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : typeof args.ids === 'string' ? args.ids.split(',') : [];
        const events = Array.isArray(args.events) ? args.events.map(String) : typeof args.events === 'string' ? args.events : undefined;
        const format = args.format === 'json' ? 'json' : 'text';
        let timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 600, 1), 1800);
        // MCP clients abort a call that stays silent too long (Claude Code: 5 minutes over HTTP). With an event stream and a
        // progress token we send progress every 25 s and can wait the full time; without, stay under that limit.
        const stream = ctx.progressToken != null ? ctx.openStream?.() : null;
        let capped = false;
        if (!stream && timeoutSec > SILENT_MAX_SEC) { timeoutSec = SILENT_MAX_SEC; capped = true; }
        const t0 = Date.now();
        const timer = stream && setInterval(() => stream.send({
          jsonrpc: '2.0', method: 'notifications/progress',
          params: { progressToken: ctx.progressToken, progress: Math.round((Date.now() - t0) / 1000), total: timeoutSec, message: 'waiting for a task to change' },
        }), 25_000);
        try {
          const r = await ops.wait({ ids: ids.map(s => s.trim()).filter(Boolean), timeoutSec, since: args.since, events, format }, signal);
          if (format === 'json') {
            const { text, ...json } = r;
            return JSON.stringify(json);
          }
          const note = capped && r.reason === 'timeout'
            ? `\n(stopped at ${SILENT_MAX_SEC}s because this client sends no progress token and would abort an HTTP call that is silent for 5 minutes; call again with since=${r.cursor} to keep waiting, or use a client that sends a progress token to wait up to 1800 s in one call)`
            : '';
          return r.text + note;
        } finally {
          if (timer) clearInterval(timer);
        }
      }
      case 'get_steps':
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        return (await ops.steps(String(args.id), { since: args.since, limit: args.limit ?? 50, full: !!args.full })).text;
      case 'get_state': {
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        const r = await ops.state(String(args.id), { live: args.live !== false });
        return args.format === 'json' ? JSON.stringify(r.json, null, 2) : r.text;
      }
      case 'checkpoint_now': {
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        const r = await ops.checkpoint(String(args.id), { branch: args.branch, resume: args.resume !== false });
        return args.format === 'json' ? JSON.stringify(withoutText(r), null, 2) : r.text;
      }
      case 'cancel_task': {
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        const r = await ops.cancel(String(args.id), { pushWip: args.push_wip !== false, pauseSandbox: args.pause_sandbox !== false });
        return args.format === 'json' ? JSON.stringify(withoutText(r), null, 2) : r.text;
      }
      case 'start_task': {
        const r = await ops.start(args);
        return `started: start_task_id=${r.start_task_id} status=${r.status}${r.conversation_id ? ` conversation_id=${r.conversation_id}` : ''} on ${r.repo}@${r.branch}${r.max_budget_usd != null ? ` max_budget_usd=${r.max_budget_usd}` : ''}${r.sandboxes_left != null ? `\nsandboxes left today before this one: ${r.sandboxes_left}` : ''}\nNext: wait_for_tasks with ids=["${r.start_task_id}"]`;
      }
      case 'send_message': {
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        if (args.message == null || args.message === '') throw Object.assign(new Error('message is required'), { status: 400 });
        const r = await ops.send(String(args.id), String(args.message));
        return `sent to ${r.conversation_id}${r.resumed ? ' (resumed the sandbox first)' : ''}\nNext: wait_for_tasks with ids=["${r.conversation_id}"] since=${r.cursor}`;
      }
      default:
        return null;
    }
  }

  async function handleMessage(msg, signal, ctx = {}) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      // A response from the client (we never send requests) or garbage.
      return msg && ('result' in msg || 'error' in msg) ? null : rpcError(msg?.id, -32600, 'Invalid request');
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const params = msg.params || {};
    if (isNotification) {
      if (msg.method === 'notifications/cancelled') inflight.get(params.requestId)?.abort();
      return null;
    }
    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return ok(msg.id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok(msg.id, {});
      case 'tools/list':
        return ok(msg.id, { tools: TOOLS });
      case 'tools/call': {
        const name = params.name;
        if (!TOOLS.some(t => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        signal?.addEventListener('abort', onAbort);
        inflight.set(msg.id, ac);
        try {
          const toolCtx = { progressToken: params._meta?.progressToken, openStream: ctx.openStream };
          return ok(msg.id, textResult(await callTool(name, params.arguments || {}, ac.signal, toolCtx)));
        } catch (e) {
          if (!e.status) console.error(`[mcp] ${name}: ${e.message}`);
          return ok(msg.id, textResult(e.status ? e.message : `Internal error: ${e.message}`, true));
        } finally {
          inflight.delete(msg.id);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      case 'resources/list':
        return ok(msg.id, { resources: [] });
      case 'prompts/list':
        return ok(msg.id, { prompts: [] });
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  // Returns { status, body, stream } for the HTTP layer. body null = 202 Accepted with no body. stream is set when the
  // reply was switched to an event stream (only for a single request, when the client accepts text/event-stream);
  // the HTTP layer then sends body on that stream and closes it.
  async function handlePost(raw, signal, { openStream } = {}) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { status: 400, body: rpcError(null, -32700, 'Parse error') }; }
    if (Array.isArray(parsed)) {
      const replies = (await Promise.all(parsed.map(m => handleMessage(m, signal)))).filter(Boolean);
      return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
    }
    let stream = null;
    const open = openStream && (() => (stream ||= openStream()));
    const reply = await handleMessage(parsed, signal, { openStream: open });
    return reply ? { status: 200, body: reply, stream } : { status: 202, body: null, stream };
  }

  return { handlePost };
}
