// Fake OpenHands app server + agent server for tests. Plain node:http on port 0, no network.
import http from 'node:http';

function listen(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const url = new URL(req.url, 'http://x');
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      try { handler(req, url, body, send); } catch (e) { send(500, { error: String(e) }); }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

export async function startFakes() {
  const state = {
    calls: [],
    conv: {
      sandbox_id: 'sb1',
      sandbox_status: 'RUNNING',
      session_api_key: 'session-key-secret-123',
      selected_repository: 'reallango/Bosun',
      selected_branch: 'dev',
      repositories: [{ repository: 'reallango/Bosun', branch: 'agent-work', path: '/workspace/project/Bosun', primary: true }],
    },
    bash: { exit_code: 0, stdout: '', stderr: '' },
    interruptStatus: 200,
    pauseConversationStatus: 200,
    sandboxPauseStatus: 200,
    sendStatus: 200,
  };

  const agent = await listen((req, url, body, send) => {
    state.calls.push({ server: 'agent', method: req.method, path: url.pathname, body, headers: req.headers });
    if (req.method === 'POST' && url.pathname === '/api/bash/execute_bash_command') return send(200, { command_id: 'c1', ...state.bash });
    if (req.method === 'POST' && /^\/api\/conversations\/[^/]+\/interrupt$/.test(url.pathname)) {
      return send(state.interruptStatus, state.interruptStatus === 200 ? { success: true } : { error: 'nope' });
    }
    if (req.method === 'POST' && /^\/api\/conversations\/[^/]+\/pause$/.test(url.pathname)) {
      return send(state.pauseConversationStatus, state.pauseConversationStatus === 200 ? { success: true } : { error: 'nope' });
    }
    if (req.method === 'POST' && /^\/api\/conversations\/[^/]+\/events$/.test(url.pathname)) return send(200, {});
    return send(404, { error: 'no route' });
  });
  const agentBase = `http://127.0.0.1:${agent.address().port}`;

  const app = await listen((req, url, body, send) => {
    state.calls.push({ server: 'app', method: req.method, path: url.pathname, body, headers: req.headers });
    if (req.method === 'GET' && url.pathname === '/api/v1/app-conversations') {
      // Ids starting with "missing" are not found, so a test can ask for one that does not exist.
      const ids = url.searchParams.getAll('ids').filter(id => !id.startsWith('missing'));
      const items = ids.map(id => ({ ...state.conv, id, conversation_url: `${agentBase}/api/conversations/${id}` }));
      return send(200, { items });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/app-conversations/search') return send(200, { items: [] });
    if (req.method === 'POST' && /^\/api\/v1\/sandboxes\/[^/]+\/resume$/.test(url.pathname)) {
      state.conv.sandbox_status = 'RUNNING';
      return send(200, { success: true });
    }
    if (req.method === 'POST' && /^\/api\/v1\/sandboxes\/[^/]+\/pause$/.test(url.pathname)) {
      return send(state.sandboxPauseStatus, state.sandboxPauseStatus === 200 ? { success: true } : { error: 'nope' });
    }
    if (req.method === 'POST' && /^\/api\/v1\/app-conversations\/[^/]+\/send-message$/.test(url.pathname)) {
      return send(state.sendStatus, state.sendStatus === 200 ? { success: true } : { error: 'nope' });
    }
    return send(404, { error: 'no route' });
  });
  const appBase = `http://127.0.0.1:${app.address().port}`;

  return {
    appBase,
    agentBase,
    state,
    calls: state.calls,
    reset() { state.calls.length = 0; },
    callsTo(server) { return state.calls.filter(c => c.server === server); },
    close: () => Promise.all([new Promise(r => app.close(r)), new Promise(r => agent.close(r))]),
  };
}
