// Checkpoints: push a conversation's work in progress to a safe wip/ branch, without touching the agent's own branch,
// HEAD, index or working tree.
//
// The snapshot is built with a throwaway index (GIT_INDEX_FILE) and git commit-tree, so the agent's checkout is only
// read. The only write is `git push` to refs/heads/<validated wip/ branch>. Whether the sandbox's git remote actually
// has push credentials was NOT verified against a real sandbox (2026-12-22): every failure is caught, redacted and
// recorded, and nothing here may throw into the poller.
import { config } from './config.js';
import { q } from './db.js';
import { oh } from './openhands.js';
import { bus } from './bus.js';

const BRANCH_RE = /^wip\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const AUTOMATIC = new Set(['every_n', 'budget', 'error']);
const MAX_DETAIL = 1500;

const badRequest = msg => Object.assign(new Error(msg), { status: 400 });
// POSIX single-quote: everything inside is literal, and a single quote becomes '\''.
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function validCheckpointBranch(branch, { own } = {}) {
  const b = String(branch ?? '').trim();
  if (!b) throw badRequest('checkpoint branch is required and must look like wip/<name>');
  if (b.length > 100) throw badRequest('checkpoint branch is longer than 100 characters');
  if (b.includes('..')) throw badRequest('checkpoint branch must not contain ".."');
  if (!BRANCH_RE.test(b)) {
    throw badRequest(`checkpoint branch must look like wip/<name> (letters, digits, dot, underscore, dash, slashes); got "${b}"`);
  }
  if (own && b === own) throw badRequest("checkpoint branch must not be the conversation's own working branch");
  return b;
}

// Only the characters that cannot do anything in a shell survive; the result is used inside single quotes anyway.
export function checkpointReason(reason) {
  const r = String(reason ?? '').replace(/[^A-Za-z0-9 ._:-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return r || 'manual';
}

// Strip credentials from command output before it is stored, logged or returned.
export function redact(text, secrets = []) {
  let s = String(text ?? '');
  for (const secret of secrets) if (secret && String(secret).length >= 8) s = s.split(String(secret)).join('***');
  s = s.replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/g, 'https://***:***@');
  s = s.replace(/\b(ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_]{4,}/g, '$1***');
  s = s.replace(/(X-Session-API-Key\s*:\s*)\S+/gi, '$1***');
  s = s.replace(/\b(Authorization\s*:\s*)(Bearer\s+)?\S+/gi, '$1***');
  s = s.replace(/\bBearer\s+\S+/gi, 'Bearer ***');
  return s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s;
}

export function checkpointBranch(convId, override) {
  return override ? validCheckpointBranch(override) : `wip/${String(convId).slice(0, 8)}`;
}

export function repoPathFor(conv) {
  if (config.checkpointRepoPath) return config.checkpointRepoPath;
  const repos = Array.isArray(conv?.repositories) ? conv.repositories : [];
  const primary = repos.find(r => r && r.primary) ?? repos[0];
  if (primary?.path) return String(primary.path);
  const name = String(conv?.selected_repository || config.defaultRepo || '').split('/').filter(Boolean).pop();
  return name ? `/workspace/project/${name}` : '/workspace/project';
}

// Paths no snapshot ever contains: OpenHands' own working files for the conversation (memory notes and the like) are not the
// agent's work. CHECKPOINT_IGNORE adds to this list. A file under such a path that is already tracked keeps the version
// that is in the checkout's index.
export const DEFAULT_CHECKPOINT_IGNORE = ['.openhands'];

// A POSIX shell script that snapshots the work tree into a wip/ branch and pushes it. It reads the repository only:
// the temp index, commit-tree and the push are the only writes, and the push target is the validated wip/ branch.
export function checkpointScript({ branch, reason, convId, repoPath, maxFileMb, ignore } = {}) {
  const b = validCheckpointBranch(branch);
  const conv = String(convId ?? '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(conv)) throw badRequest('conversation id is not valid');
  const path = String(repoPath ?? '');
  if (!path || /[\n\r\0]/.test(path)) throw badRequest('repository path is not valid');
  const maxK = Math.max(1, Math.round((Number(maxFileMb) > 0 ? Number(maxFileMb) : config.checkpointMaxFileMb) * 1024));
  const extra = [...DEFAULT_CHECKPOINT_IGNORE, ...(Array.isArray(ignore) ? ignore : [])].map(String)
    .map(p => p.replace(/\/+$/, ''))
    .filter((p, i, all) => all.indexOf(p) === i)
    .filter(p => p && !/^\//.test(p) && !/\.\./.test(p) && !/[\n\r\0]/.test(p))
    .slice(0, 50).map(p => shq(p));
  return `set -u
BRANCH=${shq(b)}
CONV=${shq(conv.slice(0, 8))}
REASON=${shq(checkpointReason(reason))}
MAXK=${maxK}
cd ${shq(path)} 2>/dev/null || { echo "CHECKPOINT_ERROR=repository path not found"; exit 2; }
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "CHECKPOINT_ERROR=not a git work tree"; exit 2; }
echo "CHECKPOINT_BRANCH=$BRANCH"
tmp=$(mktemp "\${TMPDIR:-/tmp}/ohd-index.XXXXXX") || { echo "CHECKPOINT_ERROR=cannot create a temporary index"; exit 2; }
trap 'rm -f "$tmp"' EXIT INT TERM
real_index=$(git rev-parse --git-path index)
rm -f "$tmp"
[ -f "$real_index" ] && cp "$real_index" "$tmp"
skipped=""
set --
for p in ${extra.length ? extra.join(' ') : "''"}; do
  [ -n "$p" ] && set -- "$@" ":(exclude,literal)$p"
done
big=$(find . -path ./.git -prune -o -type f -size +"\${MAXK}k" -print 2>/dev/null | head -n 200)
if [ -n "$big" ]; then
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    set -- "$@" ":(exclude,literal)$f"
    rel=\${f#./}
    skipped="\${skipped}\${skipped:+,}$rel"
  done <<EOF
$big
EOF
fi
GIT_INDEX_FILE="$tmp" git add -A -- . "$@" >/dev/null 2>&1 || { echo "CHECKPOINT_ERROR=git add failed"; exit 3; }
tree=$(GIT_INDEX_FILE="$tmp" git write-tree) || { echo "CHECKPOINT_ERROR=git write-tree failed"; exit 3; }
head_sha=$(git rev-parse -q --verify HEAD 2>/dev/null || true)
agent_branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)
ident=""
[ -n "$(git config user.name 2>/dev/null || true)" ] || ident="-c user.name=OpenHands-checkpoint"
[ -n "$(git config user.email 2>/dev/null || true)" ] || ident="$ident -c user.email=checkpoint@openhands.invalid"
msg1="WIP checkpoint ($REASON) of conversation $CONV at $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
msg2="agent branch $agent_branch at \${head_sha:-no commits}"
if [ -n "$head_sha" ]; then
  sha=$(printf '%s\\n\\n%s\\n' "$msg1" "$msg2" | git $ident commit-tree "$tree" -p "$head_sha") || sha=""
else
  sha=$(printf '%s\\n\\n%s\\n' "$msg1" "$msg2" | git $ident commit-tree "$tree") || sha=""
fi
[ -n "$sha" ] || { echo "CHECKPOINT_ERROR=git commit-tree failed"; exit 3; }
echo "CHECKPOINT_SHA=$sha"
same=""
have_ref=""
for ref in "refs/remotes/origin/$BRANCH" "refs/heads/$BRANCH"; do
  t=$(git rev-parse -q --verify "$ref^{tree}" 2>/dev/null || true)
  [ -n "$t" ] && have_ref=1
  if [ -n "$t" ] && [ "$t" = "$tree" ]; then same=1; fi
done
# The sandbox clone often fetches only the branch it started on, so a push to wip/... leaves no remote-tracking ref and the
# local refs above cannot tell that the branch already holds this tree. Ask the remote for the tip, and compare trees when
# that commit is in this clone (it is, after our own earlier push). A tip this clone has never seen is replaced by the push.
if [ -z "$same" ]; then
  if command -v timeout >/dev/null 2>&1; then
    remote_tip=$(timeout 20 git ls-remote --heads origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1 | head -n 1)
  else
    remote_tip=$(git ls-remote --heads origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1 | head -n 1)
  fi
  if [ -n "$remote_tip" ]; then
    have_ref=1
    rt=$(git rev-parse -q --verify "$remote_tip^{tree}" 2>/dev/null || true)
    if [ -n "$rt" ] && [ "$rt" = "$tree" ]; then same=1; fi
  fi
fi
# No wip branch yet and the work tree matches HEAD: nothing to push.
if [ -z "$have_ref" ] && [ -n "$head_sha" ]; then
  ht=$(git rev-parse -q --verify "$head_sha^{tree}" 2>/dev/null || true)
  if [ -n "$ht" ] && [ "$ht" = "$tree" ]; then same=1; fi
fi
if [ -n "$same" ]; then
  echo "CHECKPOINT_FILES=0"
  echo "CHECKPOINT_SKIPPED_BIG=$skipped"
  echo "CHECKPOINT_UNCHANGED=1"
  exit 0
fi
files=$(git diff-tree --no-commit-id --name-only -r --root "$sha" | wc -l | tr -d ' ')
echo "CHECKPOINT_FILES=$files"
echo "CHECKPOINT_SKIPPED_BIG=$skipped"
# Force is safe only because BRANCH was validated as wip/... and is never the agent's own branch.
if command -v timeout >/dev/null 2>&1; then
  out=$(timeout 90 git push --no-verify origin "+$sha:refs/heads/$BRANCH" 2>&1)
else
  out=$(git push --no-verify origin "+$sha:refs/heads/$BRANCH" 2>&1)
fi
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "CHECKPOINT_ERROR=git push failed (exit $rc)"
  printf '%s\\n' "$out" | tail -n 5
  exit 4
fi
echo "CHECKPOINT_OK=1"
`;
}

// A read-only look at the sandbox's checkout: branch, HEAD, uncommitted files and how far ahead of the remote it is.
export function gitStatusScript({ repoPath } = {}) {
  const path = String(repoPath ?? '');
  if (!path || /[\n\r\0]/.test(path)) throw badRequest('repository path is not valid');
  return `set -u
cd ${shq(path)} 2>/dev/null || { echo "GIT_ERROR=repository path not found"; exit 0; }
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "GIT_ERROR=not a git work tree"; exit 0; }
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
case "$branch" in
  ''|*[!A-Za-z0-9._/-]*) branch="" ;;
esac
echo "GIT_BRANCH=$branch"
echo "GIT_HEAD=$(git rev-parse -q --verify HEAD 2>/dev/null || true)"
echo "GIT_UNCOMMITTED_COUNT=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
git status --porcelain 2>/dev/null | head -n 50 | while IFS= read -r l; do echo "GIT_FILE=$l"; done
if [ -z "$branch" ]; then
  echo "GIT_REMOTE_SHA="
  echo "GIT_UNPUSHED=unknown"
else
  tmo=""
  command -v timeout >/dev/null 2>&1 && tmo="timeout 20"
  remote=$($tmo git ls-remote --heads origin "$branch" 2>/dev/null | awk '{print $1}' | head -n 1)
  echo "GIT_REMOTE_SHA=$remote"
  if [ -n "$remote" ] && git cat-file -e "$remote^{commit}" 2>/dev/null; then
    echo "GIT_UNPUSHED=$(git rev-list --count "$remote..HEAD" 2>/dev/null || echo unknown)"
  else
    echo "GIT_UNPUSHED=unknown"
  fi
fi
`;
}

export function parseMarkers(text) {
  const m = { skippedBig: [] };
  for (const line of String(text ?? '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('CHECKPOINT_SHA=')) m.sha = t.slice(15).trim();
    else if (t.startsWith('CHECKPOINT_BRANCH=')) m.branch = t.slice(18).trim();
    else if (t.startsWith('CHECKPOINT_FILES=')) m.files = Number(t.slice(17).trim()) || 0;
    else if (t.startsWith('CHECKPOINT_SKIPPED_BIG=')) m.skippedBig = t.slice(23).split(',').map(s => s.trim()).filter(Boolean);
    else if (t === 'CHECKPOINT_UNCHANGED=1') m.unchanged = true;
    else if (t === 'CHECKPOINT_OK=1') m.ok = true;
    else if (t.startsWith('CHECKPOINT_ERROR=')) m.error = t.slice(17).trim();
  }
  return m;
}

export function parseGitMarkers(text) {
  const g = { branch: null, head_sha: null, uncommitted_count: 0, uncommitted_files: [], remote_sha: null, unpushed_commits: null, error: null };
  for (const line of String(text ?? '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('GIT_BRANCH=')) g.branch = t.slice(11).trim() || null;
    else if (t.startsWith('GIT_HEAD=')) g.head_sha = t.slice(9).trim() || null;
    else if (t.startsWith('GIT_UNCOMMITTED_COUNT=')) g.uncommitted_count = Number(t.slice(22).trim()) || 0;
    else if (t.startsWith('GIT_FILE=')) g.uncommitted_files.push(t.slice(9));
    else if (t.startsWith('GIT_REMOTE_SHA=')) g.remote_sha = t.slice(15).trim() || null;
    else if (t.startsWith('GIT_UNPUSHED=')) {
      const v = t.slice(13).trim();
      g.unpushed_commits = /^\d+$/.test(v) ? Number(v) : v || 'unknown';
    } else if (t.startsWith('GIT_ERROR=')) g.error = t.slice(10).trim();
  }
  return g;
}

// ---- settings for conversations started through start_task ----

export function resolveCheckpointSettings(input) {
  const i = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (input != null && (typeof input !== 'object' || Array.isArray(input))) throw badRequest('checkpoint must be an object');
  const every = Number(i.every_n_iterations);
  const pct = Number(i.on_budget_pct);
  const envBranch = (() => {
    try { return config.checkpointBranch ? validCheckpointBranch(config.checkpointBranch) : ''; } catch { return ''; }
  })();
  return {
    enabled: i.enabled != null ? !!i.enabled : config.checkpoints,
    branch: i.branch ? validCheckpointBranch(i.branch) : envBranch,
    every_n_iterations: Number.isFinite(every) && every > 0 ? Math.round(every) : config.checkpointEvery,
    on_error: i.on_error != null ? !!i.on_error : true,
    on_budget_pct: Number.isFinite(pct) && pct > 0 && pct <= 100 ? Math.round(pct) : config.checkpointAtPct,
  };
}

// Settings are stored against the start task id first; the conversation id is known a little later.
export function bindCheckpointSettings(startTaskId, convId) {
  const row = q.settingsByTask.get(startTaskId);
  if (!row || !convId) return false;
  if (row.conv_id === convId) return true;
  q.setSettings.run(convId, startTaskId, row.checkpoint);
  q.delSettings.run(row.conv_id);
  return true;
}

// A pure decision: which checkpoint reason (if any) this poll should act on.
export function shouldCheckpoint({ settings, iterations, lastCheckpointIteration = 0, firedBudgetCheckpointRun = null,
  statusChange = null, now = Date.now(), lastAt = null, minIntervalSec = config.checkpointMinIntervalSec } = {}) {
  if (!settings || !settings.enabled) return null;
  // The interval keeps an automatic checkpoint from running more than once per CHECKPOINT_MIN_INTERVAL_SEC.
  if (lastAt && now - lastAt < minIntervalSec * 1000) return null;
  if (settings.on_error && statusChange && ['error', 'stuck', 'stalled'].includes(statusChange.to)) return 'error';
  if (settings.on_budget_pct && iterations && iterations.pct >= settings.on_budget_pct
    && firedBudgetCheckpointRun !== iterations.run_started_seq) return 'budget';
  if (settings.every_n_iterations && iterations
    && iterations.used - (Number(lastCheckpointIteration) || 0) >= settings.every_n_iterations) return 'every_n';
  return null;
}

// ---- running a checkpoint ----

const inflight = new Map();
const lastAttempt = new Map();

function recordFailure(convId, reason, branch, detail, secrets = []) {
  const text = redact(detail, secrets);
  q.addCheckpoint.run(convId, Date.now(), reason, branch ?? null, null, 0, 0, text);
  q.addChange.run(convId, Date.now(), 'checkpoint', null, `failed: ${redact(text.split('\n')[0].slice(0, 80), secrets)}`);
  lastAttempt.set(convId, Date.now());
  bus.emit('change');
  return { ok: false, branch: branch ?? null, error: text };
}

async function doCheckpoint(convId, { reason = 'manual', resume = false, branch, repoPath } = {}) {
  const id = String(convId);
  const automatic = AUTOMATIC.has(reason);
  const previous = lastAttempt.get(id);
  if (automatic && previous && Date.now() - previous < config.checkpointMinIntervalSec * 1000) {
    return { ok: false, skipped: `last checkpoint was ${Math.round((Date.now() - previous) / 1000)}s ago` };
  }
  let conv;
  try {
    conv = await oh.conversation(id);
  } catch (e) {
    return recordFailure(id, reason, branch, e.message);
  }
  if (!conv) throw Object.assign(new Error('Unknown conversation'), { status: 404 });
  const status = conv.sandbox_status;
  if (status !== 'RUNNING') {
    if (!resume) return { ok: false, skipped: `sandbox is ${status}` };
    try {
      conv = await oh.wake(id);
    } catch (e) {
      return recordFailure(id, reason, branch, e.message, [conv.session_api_key]);
    }
  }
  const b = checkpointBranch(id, branch);
  const script = checkpointScript({
    branch: b, reason, convId: id, repoPath: repoPath || repoPathFor(conv), ignore: config.checkpointIgnore,
  });
  let out;
  try {
    out = await oh.bash(conv, script, { timeoutSec: 120 });
  } catch (e) {
    return recordFailure(id, reason, b, e.message, [conv.session_api_key]);
  }
  const text = `${out?.stdout ?? ''}\n${out?.stderr ?? ''}`;
  const m = parseMarkers(text);
  const exit = out?.exit_code;
  if (m.error || (typeof exit === 'number' && exit !== 0) || !(m.ok || m.unchanged)) {
    return recordFailure(id, reason, b, m.error || `git checkpoint exited ${exit}`, [conv.session_api_key]);
  }
  lastAttempt.set(id, Date.now());
  if (m.unchanged) {
    q.addCheckpoint.run(id, Date.now(), reason, b, m.sha ?? null, 1, 0, 'unchanged');
    return { ok: true, branch: b, sha: m.sha ?? null, files: 0, unchanged: true, skipped_big: m.skippedBig };
  }
  q.addCheckpoint.run(id, Date.now(), reason, b, m.sha ?? null, 1, m.files ?? 0, null);
  q.addChange.run(id, Date.now(), 'checkpoint', null, `${b}@${String(m.sha ?? '').slice(0, 7)}`);
  bus.emit('change');
  return { ok: true, branch: b, sha: m.sha ?? null, files: m.files ?? 0, unchanged: false, skipped_big: m.skippedBig };
}

// One checkpoint per conversation at a time: a second caller gets the running promise.
export function runCheckpoint(convId, opts = {}) {
  const id = String(convId);
  if (inflight.has(id)) return inflight.get(id);
  const p = doCheckpoint(id, opts).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

export function checkpointText(id, r) {
  if (r.skipped) return `checkpoint skipped: ${r.skipped}`;
  if (!r.ok) return `checkpoint failed: ${r.error}`;
  if (r.unchanged) return `nothing new to push (branch ${r.branch} already holds this state)`;
  const big = r.skipped_big?.length ? `; left out ${r.skipped_big.length} file(s) over the size limit: ${r.skipped_big.slice(0, 5).join(', ')}` : '';
  return `checkpoint pushed: ${r.branch} @ ${String(r.sha ?? '').slice(0, 7)} (${r.files} files)${big}`;
}

// A conversation's git state for get_state. Read-only; never throws (the caller reports the reason instead).
export async function gitStateFor(convId, { live = true } = {}) {
  const id = String(convId);
  const last = q.lastCheckpoint.get(id);
  const lastKnown = last ? { at: new Date(last.at).toISOString(), branch: last.branch, sha: last.sha, ok: !!last.ok, files: last.files } : null;
  if (!live) return { available: false, reason: 'live disabled', last_known: lastKnown };
  let conv;
  try {
    conv = await oh.conversation(id);
  } catch (e) {
    return { available: false, reason: redact(e.message), last_known: lastKnown };
  }
  if (!conv) return { available: false, reason: 'conversation not found', last_known: lastKnown };
  if (conv.sandbox_status !== 'RUNNING') {
    return { available: false, reason: `sandbox is ${conv.sandbox_status}`, last_known: lastKnown };
  }
  try {
    const out = await oh.bash(conv, gitStatusScript({ repoPath: repoPathFor(conv) }), { timeoutSec: config.gitProbeTimeoutSec });
    const exit = out?.exit_code;
    if (typeof exit === 'number' && exit !== 0) {
      return { available: false, reason: redact(`git probe exited ${exit}${out?.stderr ? `: ${out.stderr}` : ''}`, [conv.session_api_key]), last_known: lastKnown };
    }
    const g = parseGitMarkers(`${out?.stdout ?? ''}\n${out?.stderr ?? ''}`);
    if (g.error) return { available: false, reason: g.error, last_known: lastKnown };
    if (!g.branch && !g.head_sha) return { available: false, reason: 'the sandbox returned no git information', last_known: lastKnown };
    return { available: true, ...g };
  } catch (e) {
    return { available: false, reason: redact(e.message, [conv.session_api_key]), last_known: lastKnown };
  }
}

export function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms).unref?.()),
  ]);
}
