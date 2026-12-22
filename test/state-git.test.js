import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakes } from './fake-openhands.js';

const fakes = await startFakes();
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-state-git-'));
process.env.OPENHANDS_API_BASE = `${fakes.appBase}/api/v1`;
process.env.OPENHANDS_API_KEY = 'app-key';
const { q, saveConv } = await import('../src/db.js');
const { stateData, stateFor } = await import('../src/server.js');

test.after(() => fakes.close());

const setup = (id, over = {}) => {
  saveConv(id, { status: 'running', execution_status: 'running', sandbox_status: 'RUNNING', title: 'g', ...over });
  return id;
};
const bash = () => fakes.callsTo('agent').filter(c => c.path === '/api/bash/execute_bash_command');

test('the git section comes from one read-only probe in the sandbox', async () => {
  fakes.reset();
  Object.assign(fakes.state.bash, {
    exit_code: 0,
    stderr: '',
    stdout: 'GIT_BRANCH=agent-work\nGIT_HEAD=abcdef1234567890\nGIT_UNCOMMITTED_COUNT=2\n'
      + 'GIT_FILE= M a.txt\nGIT_FILE=?? b.txt\nGIT_REMOTE_SHA=1234567890abcdef\nGIT_UNPUSHED=1\n',
  });
  const s = await stateFor(setup('git00001aaaa'));
  assert.deepEqual(s.git, {
    available: true,
    branch: 'agent-work',
    head_sha: 'abcdef1234567890',
    uncommitted_count: 2,
    uncommitted_files: [' M a.txt', '?? b.txt'],
    remote_sha: '1234567890abcdef',
    unpushed_commits: 1,
    error: null,
  });
  const [call] = bash();
  assert.match(call.body.command, /cd '\/workspace\/project\/Bosun'/);
  assert.match(call.body.command, /git status --porcelain/);
  assert.match(call.body.command, /git ls-remote --heads origin/);
  assert.ok(!/git (push|commit|add|checkout|reset)/.test(call.body.command), 'the probe only reads');
  assert.equal(call.headers['x-session-api-key'], 'session-key-secret-123');
});

test('live=false skips the sandbox and reports the last checkpoint', async () => {
  fakes.reset();
  const id = setup('git00002bbbb');
  q.addCheckpoint.run(id, Date.now() - 60_000, 'every_n', 'wip/git00002', 'abc1234567', 1, 3, null);
  const s = await stateFor(id, { live: false });
  assert.equal(s.git.available, false);
  assert.equal(s.git.reason, 'live disabled');
  assert.equal(s.git.last_known.branch, 'wip/git00002');
  assert.equal(s.git.last_known.sha, 'abc1234567');
  assert.equal(s.git.last_known.files, 3);
  assert.equal(bash().length, 0);
});

test('a paused sandbox is reported with its last known checkpoint', async () => {
  fakes.reset();
  fakes.state.conv.sandbox_status = 'PAUSED';
  const id = setup('git00003cccc', { sandbox_status: 'PAUSED', status: 'paused', execution_status: 'paused' });
  q.addCheckpoint.run(id, Date.now(), 'error', 'wip/git00003', 'def7654321', 0, 0, 'git push failed (exit 4)');
  const s = await stateFor(id);
  assert.equal(s.git.available, false);
  assert.equal(s.git.reason, 'sandbox is PAUSED');
  assert.equal(s.git.last_known.ok, false);
  assert.equal(bash().length, 0);
  fakes.state.conv.sandbox_status = 'RUNNING';
});

test('checkpoints are listed newest first and appear in the text block', async () => {
  const id = setup('git00004dddd');
  q.addCheckpoint.run(id, Date.now() - 3000, 'manual', 'wip/old', '1111111', 1, 1, null);
  q.addCheckpoint.run(id, Date.now() - 2000, 'budget', 'wip/mid', '2222222', 1, 2, null);
  q.addCheckpoint.run(id, Date.now() - 1000, 'error', 'wip/new', '3333333', 0, 0, 'git push failed (exit 4)');
  const { json, text } = await stateData(id, { live: false });
  assert.deepEqual(json.checkpoints.map(c => c.branch), ['wip/new', 'wip/mid', 'wip/old']);
  assert.equal(json.checkpoints[0].ok, false);
  assert.equal(json.checkpoints[0].detail, 'git push failed (exit 4)');
  assert.match(json.checkpoints[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.match(text, /checkpoints \(3, newest first\):/);
  assert.match(text, /wip\/new@3333333 error failed \(git push failed \(exit 4\)\)/);
});

test('a failing probe is reported, never thrown', async () => {
  fakes.reset();
  Object.assign(fakes.state.bash, { exit_code: 3, stderr: 'fatal: not a git repository', stdout: '' });
  const s = await stateFor(setup('git00005eeee'));
  assert.equal(s.git.available, false);
  assert.match(s.git.reason, /git probe exited 3: fatal: not a git repository/);

  Object.assign(fakes.state.bash, { exit_code: 0, stderr: '', stdout: '' });
  const empty = await stateFor(setup('git00006ffff'));
  assert.equal(empty.git.available, false);
  assert.match(empty.git.reason, /no git information/);
});
