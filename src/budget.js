// How much of the current run's iteration budget a conversation has used.
//
// The cap (max_iteration_per_run, 500 by default) is per RUN, not per conversation: LocalConversation._run() keeps the
// counter in a local variable, and a new user message with run=true starts a new run whose counter restarts at 0.
// The context window, on the other hand, is shared by all runs of a conversation.
//
// One agent step (one LLM response) can emit several ActionEvents that share the same llm_response_id (parallel tool
// calls), so steps are counted, not actions: distinct step_key values plus the agent's own MessageEvents.
import { config } from './config.js';
import { q } from './db.js';

const RUNNING = 'Status: running';

export function computeIterations(rows, max) {
  const cap = Number(max) > 0 ? Number(max) : config.maxIterations;
  // The current run starts at the latest "Status: running" row that does not directly follow another one.
  const statusRows = rows.filter(r => String(r.title ?? '').startsWith('Status:'));
  let runStartedSeq = 0;
  for (let i = 0; i < statusRows.length; i++) {
    if (statusRows[i].title !== RUNNING) continue;
    if (i > 0 && statusRows[i - 1].title === RUNNING) continue;
    runStartedSeq = statusRows[i].seq;
  }
  const steps = new Set();
  let messages = 0;
  for (const r of rows) {
    if (r.seq <= runStartedSeq) continue;
    if (r.kind === 'ActionEvent') steps.add(r.step_key ? `key:${r.step_key}` : `seq:${r.seq}`);
    else if (r.kind === 'MessageEvent' && r.source === 'agent') messages++;
  }
  const used = steps.size + messages;
  return {
    used,
    max: cap,
    left: Math.max(0, cap - used),
    pct: Math.min(100, Math.round((used / cap) * 100)),
    scope: 'run',
    run_started_seq: runStartedSeq,
  };
}

export function iterationsFor(convId) {
  // The platform names the real cap in the error it emits when the limit is hit; trust that number over our default.
  const told = q.maxIterError.get(convId);
  const m = /maximum iterations limit \((\d+)\)/.exec(told?.body ?? '');
  return computeIterations(q.eventRows.all(convId), m ? Number(m[1]) : config.maxIterations);
}

export const iterationLimitHit = err => /MaxIterationsReached/.test(String(err?.title ?? ''));
