import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-ckpt-'));
process.env.OPENHANDS_API_BASE = 'http://127.0.0.1:1/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const {
  checkpointScript, checkpointReason, gitStatusScript, parseGitMarkers, parseMarkers, redact, validCheckpointBranch,
} = await import('../src/checkpoint.js');

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const run = script => spawnSync('bash', ['-c', script], { encoding: 'utf8' });
const read = p => fs.readFileSync(p, 'utf8');

// A checkout on `agent-work` with one commit, a staged change, an unstaged change and an untracked file, plus a bare
// repository standing in for origin.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ohd-git-'));
  const repo = path.join(dir, 'repo');
  const origin = path.join(dir, 'origin.git');
  git(['init', '--bare', origin]);
  git(['init', '-b', 'agent-work', repo]);
  git(['config', 'user.name', 'Agent'], repo);
  git(['config', 'user.email', 'agent@example.test'], repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(['add', 'a.txt'], repo);
  git(['commit', '-m', 'one'], repo);
  git(['remote', 'add', 'origin', origin], repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  git(['add', 'a.txt'], repo); // staged
  fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\n'); // unstaged
  fs.writeFileSync(path.join(repo, 'c.txt'), 'see\n'); // untracked
  return { dir, repo, origin };
}

test('a checkpoint pushes staged, unstaged and untracked work to wip/ and leaves the checkout untouched', () => {
  const { repo, origin } = makeRepo();
  const headBefore = git(['rev-parse', 'HEAD'], repo).trim();
  const statusBefore = git(['status', '--porcelain=v1'], repo);
  const filesBefore = Object.fromEntries(['a.txt', 'b.txt', 'c.txt'].map(f => [f, read(path.join(repo, f))]));

  const script = checkpointScript({
    branch: 'wip/abcd1234', reason: "manual'; touch /tmp/ohd-pwned #$(id)", convId: 'abcd1234ffff', repoPath: repo,
  });
  const r = run(script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_BRANCH=wip\/abcd1234$/m);
  assert.match(r.stdout, /^CHECKPOINT_FILES=3$/m);
  assert.match(r.stdout, /^CHECKPOINT_OK=1$/m);

  const tree = git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/abcd1234']).trim().split('\n').sort();
  assert.deepEqual(tree, ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(git(['--git-dir', origin, 'show', 'wip/abcd1234:a.txt']), 'two\n');
  const message = git(['--git-dir', origin, 'log', '-1', '--format=%s%n%b', 'wip/abcd1234']);
  assert.match(message, /WIP checkpoint \(manual touch tmp ohd-pwned id\) of conversation abcd1234 at /);
  assert.match(message, /agent branch agent-work at [0-9a-f]{40}/);

  // The agent's own branch, HEAD, index, working tree and files are exactly as they were.
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo).trim(), 'agent-work');
  assert.equal(git(['rev-parse', 'HEAD'], repo).trim(), headBefore);
  assert.equal(git(['status', '--porcelain=v1'], repo), statusBefore);
  for (const [f, body] of Object.entries(filesBefore)) assert.equal(read(path.join(repo, f)), body);
  assert.equal(fs.existsSync('/tmp/ohd-pwned'), false, 'the reason cannot run a command');
});

test('a second checkpoint with nothing new pushes nothing', () => {
  const { repo, origin } = makeRepo();
  assert.equal(run(checkpointScript({ branch: 'wip/abcd1234', reason: 'every_n', convId: 'abcd1234', repoPath: repo })).status, 0);
  const pushed = git(['--git-dir', origin, 'rev-parse', 'wip/abcd1234']).trim();
  const again = run(checkpointScript({ branch: 'wip/abcd1234', reason: 'every_n', convId: 'abcd1234', repoPath: repo }));
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^CHECKPOINT_UNCHANGED=1$/m);
  assert.match(again.stdout, /^CHECKPOINT_FILES=0$/m);
  assert.equal(git(['--git-dir', origin, 'rev-parse', 'wip/abcd1234']).trim(), pushed);
});

test('a file over the size limit is left out and named', () => {
  const { repo, origin } = makeRepo();
  fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(200 * 1024, 7));
  const r = run(checkpointScript({ branch: 'wip/big', reason: 'manual', convId: 'abcd1234', repoPath: repo, maxFileMb: 0.1 }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_SKIPPED_BIG=big\.bin$/m);
  assert.match(r.stdout, /^CHECKPOINT_FILES=3$/m);
  assert.ok(!git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/big']).includes('big.bin'));
  assert.equal(fs.statSync(path.join(repo, 'big.bin')).size, 200 * 1024, 'the file itself is left alone');
});

test('a repository without commits still gets a checkpoint', () => {
  const { dir, origin } = makeRepo();
  const fresh = path.join(dir, 'fresh');
  git(['init', '-b', 'agent-work', fresh]);
  git(['remote', 'add', 'origin', origin], fresh);
  fs.writeFileSync(path.join(fresh, 'z.txt'), 'zz\n');
  const r = run(checkpointScript({ branch: 'wip/fresh001', reason: 'manual', convId: 'fresh001', repoPath: fresh }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_OK=1$/m);
  assert.deepEqual(git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/fresh001']).trim().split('\n'), ['z.txt']);
});

test('checkpoint branches are validated', () => {
  for (const bad of ['main', 'dev', 'wip/..', 'wip/a b', '../x', 'wip/x;rm -rf /', '', 'wip/', 'wip//x']) {
    assert.throws(() => validCheckpointBranch(bad), e => e.status === 400, `${JSON.stringify(bad)} must be rejected`);
  }
  assert.throws(() => validCheckpointBranch('wip/abcd1234', { own: 'wip/abcd1234' }), /own working branch/);
  assert.equal(validCheckpointBranch('wip/abcd1234'), 'wip/abcd1234');
  assert.equal(validCheckpointBranch('wip/a/b-c_d.e'), 'wip/a/b-c_d.e');
  assert.throws(() => validCheckpointBranch(`wip/${'a'.repeat(120)}`), /100 characters/);
  assert.throws(() => checkpointScript({ branch: 'main', reason: 'manual', convId: 'abcd1234', repoPath: '/tmp' }), /wip/);
});

test('the reason is reduced to harmless characters', () => {
  assert.equal(checkpointReason("x'; rm -rf / #$(id)\nrm"), 'x rm -rf id rm');
  assert.equal(checkpointReason('a'.repeat(80)).length, 60);
  assert.equal(checkpointReason(''), 'manual');
  assert.equal(checkpointReason('on_budget 80%'), 'on_budget 80');
});

test('the git status script reports branch, head, uncommitted files and unpushed commits', () => {
  const { repo } = makeRepo();
  const head = git(['rev-parse', 'HEAD'], repo).trim();
  let g = parseGitMarkers(run(gitStatusScript({ repoPath: repo })).stdout);
  assert.equal(g.error, null);
  assert.equal(g.branch, 'agent-work');
  assert.equal(g.head_sha, head);
  assert.equal(g.uncommitted_count, 3);
  assert.deepEqual(g.uncommitted_files.map(l => l.slice(3)), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(g.remote_sha, null, 'agent-work was never pushed');
  assert.equal(g.unpushed_commits, 'unknown');

  git(['push', '-q', 'origin', 'agent-work'], repo);
  g = parseGitMarkers(run(gitStatusScript({ repoPath: repo })).stdout);
  assert.equal(g.remote_sha, head);
  assert.equal(g.unpushed_commits, 0);

  fs.writeFileSync(path.join(repo, 'd.txt'), 'dee\n');
  git(['add', 'd.txt'], repo);
  git(['commit', '-qm', 'two', '--', 'd.txt'], repo);
  g = parseGitMarkers(run(gitStatusScript({ repoPath: repo })).stdout);
  assert.equal(g.unpushed_commits, 1);
  // a.txt is still staged, b.txt and c.txt are still untracked: the probe only looked.
  assert.equal(g.uncommitted_count, 3);
  assert.equal(g.head_sha, git(['rev-parse', 'HEAD'], repo).trim(), 'the probe did not move HEAD');
});

test('markers parse from stdout mixed with git chatter', () => {
  const m = parseMarkers('remote: stuff\nCHECKPOINT_SHA=abc123\nCHECKPOINT_BRANCH=wip/x\nCHECKPOINT_FILES=4\nCHECKPOINT_SKIPPED_BIG=a.bin, b/c.bin\nCHECKPOINT_OK=1\n');
  assert.deepEqual(m, { skippedBig: ['a.bin', 'b/c.bin'], sha: 'abc123', branch: 'wip/x', files: 4, ok: true });
  assert.deepEqual(parseMarkers('CHECKPOINT_ERROR=git push failed (exit 4)\n'), { skippedBig: [], error: 'git push failed (exit 4)' });
  assert.equal(parseMarkers('CHECKPOINT_UNCHANGED=1').unchanged, true);

  const g = parseGitMarkers('GIT_BRANCH=dev\nGIT_HEAD=abc\nGIT_UNCOMMITTED_COUNT=2\nGIT_FILE= M a\nGIT_FILE=?? b\nGIT_REMOTE_SHA=def\nGIT_UNPUSHED=3\n');
  assert.deepEqual(g, { branch: 'dev', head_sha: 'abc', uncommitted_count: 2, uncommitted_files: [' M a', '?? b'], remote_sha: 'def', unpushed_commits: 3, error: null });
  assert.equal(parseGitMarkers('GIT_UNPUSHED=unknown').unpushed_commits, 'unknown');
});

test('redact removes credentials from command output', () => {
  const out = redact('fatal https://user:ghp_abcdef123456@github.com/x\n'
    + 'Authorization: Bearer abc.def\nBearer xyz.123\nX-Session-API-Key: sekret\nghp_zzzzzzzz\ngithub_pat_11ABCDEFG\n', ['sekret']);
  assert.ok(!out.includes('ghp_abcdef123456'));
  assert.ok(!out.includes('abc.def'));
  assert.ok(!out.includes('xyz.123'));
  assert.ok(!out.includes('sekret'));
  assert.ok(!out.includes('ghp_zzzzzzzz'));
  assert.ok(!out.includes('github_pat_11ABCDEFG'));
  assert.ok(out.includes('https://***:***@github.com/x'));
  assert.equal(redact('x'.repeat(2000)).length, 1501);
});

test('ignored paths are left out of the checkpoint', () => {
  const { repo, origin } = makeRepo();
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'x\n');
  const r = run(checkpointScript({ branch: 'wip/ign', reason: 'manual', convId: 'ign00001', repoPath: repo, ignore: ['node_modules'] }));
  assert.equal(r.status, 0, r.stderr);
  const tree = git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/ign']).trim().split('\n');
  assert.ok(!tree.some(f => f.startsWith('node_modules/')), `tree was ${tree}`);
  assert.ok(tree.includes('c.txt'));
  assert.ok(fs.existsSync(path.join(repo, 'node_modules', 'x.js')), 'the ignored file is still in the work tree');
});

test('a clean work tree with no wip branch yet pushes nothing', () => {
  const { repo, origin } = makeRepo();
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'everything'], repo);
  const r = run(checkpointScript({ branch: 'wip/clean001', reason: 'every_n', convId: 'clean001', repoPath: repo }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_UNCHANGED=1$/m);
  assert.match(r.stdout, /^CHECKPOINT_FILES=0$/m);
  assert.equal(spawnSync('git', ['--git-dir', origin, 'rev-parse', '--verify', 'wip/clean001'], { encoding: 'utf8' }).status, 128,
    'the branch was not created');
});

// --- sandbox-like clones and the .openhands default (0.6.1) ---

// The OpenHands sandbox clone only fetches the branch it was started on, so a push to wip/... leaves no remote-tracking
// ref behind and the local refs cannot tell that the branch already holds this tree.
function narrowFetch(repo) {
  git(['config', 'remote.origin.fetch', '+refs/heads/agent-work:refs/remotes/origin/agent-work'], repo);
}

test('a second checkpoint with nothing new pushes nothing even when the clone keeps no remote-tracking ref', () => {
  const { repo, origin } = makeRepo();
  narrowFetch(repo);
  const script = checkpointScript({ branch: 'wip/abcd1234', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo });
  const first = run(script);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^CHECKPOINT_OK=1$/m);
  assert.equal(git(['for-each-ref', 'refs/remotes/origin/wip'], repo).trim(), '', 'the clone really has no tracking ref for wip/');
  const tipAfterFirst = git(['--git-dir', origin, 'rev-parse', 'wip/abcd1234']).trim();

  const second = run(script);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^CHECKPOINT_UNCHANGED=1$/m);
  assert.doesNotMatch(second.stdout, /CHECKPOINT_OK=1/);
  assert.equal(git(['--git-dir', origin, 'rev-parse', 'wip/abcd1234']).trim(), tipAfterFirst, 'the remote branch was not rewritten');

  // A real change is still pushed afterwards.
  fs.writeFileSync(path.join(repo, 'later.txt'), 'later\n');
  const third = run(script);
  assert.match(third.stdout, /^CHECKPOINT_OK=1$/m);
  assert.notEqual(git(['--git-dir', origin, 'rev-parse', 'wip/abcd1234']).trim(), tipAfterFirst);
  assert.match(git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/abcd1234']), /later\.txt/);
});

test('a wip branch whose tip this clone has never seen is replaced, not skipped', () => {
  const { dir, repo, origin } = makeRepo();
  narrowFetch(repo);
  // Another clone pushed a different snapshot to the same wip branch; this clone has no such object.
  const other = path.join(dir, 'other');
  git(['clone', '-q', origin, other]);
  fs.writeFileSync(path.join(other, 'zzz.txt'), 'elsewhere\n');
  git(['-c', 'user.name=o', '-c', 'user.email=o@x.test', 'checkout', '-q', '-b', 'wip/abcd1234'], other);
  git(['add', '-A'], other);
  git(['-c', 'user.name=o', '-c', 'user.email=o@x.test', 'commit', '-q', '-m', 'elsewhere'], other);
  git(['push', '-q', 'origin', 'wip/abcd1234'], other);

  const r = run(checkpointScript({ branch: 'wip/abcd1234', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_OK=1$/m);
  assert.equal(git(['--git-dir', origin, 'show', 'wip/abcd1234:c.txt']), 'see\n');
});

test('an unreachable remote is no reason to skip: the push fails and says so', () => {
  const { repo } = makeRepo();
  narrowFetch(repo);
  git(['remote', 'set-url', 'origin', '/nonexistent/origin.git'], repo);
  const r = run(checkpointScript({ branch: 'wip/abcd1234', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo }));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /^CHECKPOINT_ERROR=git push failed/m);
  assert.doesNotMatch(r.stdout, /CHECKPOINT_UNCHANGED/);
});

test('.openhands is left out of every snapshot by default, and CHECKPOINT_IGNORE adds to it', () => {
  const { repo, origin } = makeRepo();
  fs.mkdirSync(path.join(repo, '.openhands', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.openhands', 'memory', 'MEMORY.md'), 'agent notes\n');
  fs.mkdirSync(path.join(repo, 'extra'));
  fs.writeFileSync(path.join(repo, 'extra', 'skip.txt'), 'x\n');
  const headBefore = git(['rev-parse', 'HEAD'], repo).trim();

  const r = run(checkpointScript({
    branch: 'wip/abcd1234', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo, ignore: ['extra'],
  }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CHECKPOINT_FILES=3$/m);
  const tree = git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/abcd1234']).trim().split('\n').sort();
  assert.deepEqual(tree, ['a.txt', 'b.txt', 'c.txt']);
  // The files are still there, untouched, and the checkout did not move.
  assert.equal(read(path.join(repo, '.openhands', 'memory', 'MEMORY.md')), 'agent notes\n');
  assert.equal(git(['rev-parse', 'HEAD'], repo).trim(), headBefore);

  // With no ignore list at all the default still applies.
  const r2 = run(checkpointScript({ branch: 'wip/other1', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo }));
  assert.equal(r2.status, 0, r2.stderr);
  const tree2 = git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'wip/other1']).trim().split('\n').sort();
  assert.deepEqual(tree2, ['a.txt', 'b.txt', 'c.txt', 'extra/skip.txt']);
});

test('a tracked file under .openhands keeps its committed version in the snapshot', () => {
  const { repo, origin } = makeRepo();
  fs.mkdirSync(path.join(repo, '.openhands'));
  fs.writeFileSync(path.join(repo, '.openhands', 'setup.sh'), 'echo v1\n');
  git(['add', '.openhands/setup.sh'], repo);
  git(['commit', '-m', 'tracked setup'], repo);
  fs.writeFileSync(path.join(repo, '.openhands', 'setup.sh'), 'echo v2 edited by the agent\n');
  const r = run(checkpointScript({ branch: 'wip/abcd1234', reason: 'manual', convId: 'abcd1234ffff', repoPath: repo }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(['--git-dir', origin, 'show', 'wip/abcd1234:.openhands/setup.sh']), 'echo v1\n');
});
