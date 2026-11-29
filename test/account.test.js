import test from 'node:test';
import assert from 'node:assert/strict';

process.env.OPENHANDS_API_BASE = 'https://api.example.test/api/v1';
process.env.OPENHANDS_API_KEY = 'test-key';
const { acct, planOf, syncAccount, accountLine, accountView, quotaNow } = await import('../src/account.js');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function stub(routes) {
  const paths = [];
  globalThis.fetch = async url => {
    const p = new URL(String(url)).pathname;
    paths.push(p);
    return p in routes ? json(routes[p]) : new Response('nope', { status: 404 });
  };
  return paths;
}
const QUOTA = { daily_limit: 20, used_today: 2, remaining: 18, reset_at: '2026-11-30T00:00:00+00:00', work_email: null };
const NOW = Date.parse('2026-11-29T03:11:56Z');

test('planOf: subscription, prepaid credits, free, unknown', () => {
  assert.equal(planOf({ subscription: { end_at: '2027-01-01T00:00:00Z' }, credits: 0 }, NOW), 'subscription');
  assert.equal(planOf({ subscription: { end_at: '2026-01-01T00:00:00Z' }, credits: 0 }, NOW), 'free');
  assert.equal(planOf({ subscription: { end_at: '2027-01-01T00:00:00Z', cancelled_at: '2026-11-01T00:00:00Z' }, credits: 5 }, NOW), 'credits');
  assert.equal(planOf({ subscription: null, credits: 12.5 }, NOW), 'credits');
  assert.equal(planOf({ subscription: null, credits: 0 }, NOW), 'free');
  assert.equal(planOf({ subscription: undefined, credits: 0 }, NOW), null);
  assert.equal(planOf({ subscription: null, credits: null }, NOW), null);
});

test('syncAccount reads the three routes beside /api/v1 and builds the line', async () => {
  const paths = stub({ '/api/quota/status': QUOTA, '/api/billing/credits': { credits: '0.00' }, '/api/billing/subscription-access': null });
  await syncAccount();
  assert.deepEqual(paths.sort(), ['/api/billing/credits', '/api/billing/subscription-access', '/api/quota/status']);
  assert.equal(acct.plan, 'free');
  assert.equal(acct.error, null);
  acct.checkedAt = new Date(NOW - 120_000).toISOString();
  assert.equal(accountLine(NOW), 'account: free plan, sandboxes 2/20 used today (18 left, resets in 20h48m), credits $0.00 (checked 2m ago)');
  const v = accountView(NOW);
  assert.equal(v.quota.remaining, 18);
  assert.equal('work_email' in v.quota, false);
});

test('a missing route only blanks its own part', async () => {
  for (const k of ['quota', 'credits', 'plan']) acct[k] = null;
  acct.subscription = undefined;
  stub({ '/api/quota/status': QUOTA });
  await syncAccount();
  assert.equal(acct.quota.daily_limit, 20);
  assert.equal(acct.credits, null);
  assert.equal(acct.plan, null);
  assert.match(acct.error, /HTTP 404/);
  assert.match(accountLine(NOW), /^account: sandboxes 2\/20 used today/);
});

test('past reset_at the quota counts as reset until the next check', () => {
  acct.quota = { daily_limit: 20, used_today: 20, remaining: 0, reset_at: '2026-11-29T00:00:00+00:00' };
  assert.equal(quotaNow(NOW).remaining, 20);
  acct.quota = { daily_limit: 20, used_today: 20, remaining: 0, reset_at: '2026-11-30T00:00:00+00:00' };
  assert.equal(quotaNow(NOW).remaining, 0);
});

test('accountDetails gives one fact per line', async () => {
  const { accountDetails } = await import('../src/account.js');
  Object.assign(acct, { plan: 'free', credits: 0, subscription: null, error: null, checkedAt: new Date(NOW - 180_000).toISOString(),
    quota: { daily_limit: 20, used_today: 2, remaining: 18, reset_at: '2026-11-30T00:00:00+00:00' } });
  assert.equal(accountDetails(NOW), [
    'plan: free plan (worked out from no subscription and no prepaid credits; OpenHands has no plan name in its API)',
    'sandboxes: 2/20 used today, 18 left, resets 2026-11-30T00:00:00+00:00 (in 20h48m)',
    'credits: $0.00',
    'subscription: none',
    `checked: ${acct.checkedAt} (3m ago); sandboxes started since then may not be counted yet`,
  ].join('\n'));
  acct.error = 'OpenHands GET /api/billing/credits -> HTTP 404: nope';
  assert.match(accountDetails(NOW), /\nerrors: OpenHands GET \/api\/billing\/credits -> HTTP 404/);
});
