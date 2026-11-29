// The OpenHands account: daily sandbox quota, prepaid credits and the plan worked out from them. Polled every
// ACCOUNT_POLL_SEC (not right after a start: OpenHands takes a while to count a new sandbox). Each part is fetched on
// its own, so one missing route (e.g. on a self-hosted OpenHands) only blanks that part.
import { account as api } from './openhands.js';

export const acct = { quota: null, credits: null, subscription: undefined, plan: null, checkedAt: null, error: null };

const ms = t => (t ? Date.parse(t) : NaN);

// OpenHands has no plan name in its API. A live subscription means a paid plan, a positive prepaid balance means
// pay-as-you-go credits, and neither means the free plan. null when that cannot be told.
export function planOf({ subscription, credits }, now = Date.now()) {
  if (subscription === undefined) return null;
  if (subscription && (ms(subscription.end_at) || Infinity) > now && !subscription.cancelled_at) return 'subscription';
  if (credits == null) return null;
  return credits > 0 ? 'credits' : 'free';
}

export async function syncAccount() {
  const [quota, credits, subscription] = await Promise.allSettled([api.quota(), api.credits(), api.subscription()]);
  const errors = [quota, credits, subscription].filter(r => r.status === 'rejected').map(r => r.reason?.message);
  if (quota.status === 'fulfilled' && quota.value && Number.isFinite(Number(quota.value.daily_limit))) {
    const v = quota.value;
    acct.quota = { daily_limit: Number(v.daily_limit), used_today: Number(v.used_today) || 0, remaining: Number(v.remaining), reset_at: v.reset_at ?? null };
  }
  if (credits.status === 'fulfilled') {
    const c = Number(credits.value?.credits);
    acct.credits = Number.isFinite(c) ? c : null;
  }
  if (subscription.status === 'fulfilled') {
    const s = subscription.value;
    acct.subscription = s ? { start_at: s.start_at ?? null, end_at: s.end_at ?? null, cancelled_at: s.cancelled_at ?? null } : null;
  }
  acct.plan = planOf(acct);
  acct.checkedAt = new Date().toISOString();
  acct.error = errors.length ? errors.join('; ').slice(0, 300) : null;
}

const PLAN_TEXT = { free: 'free plan', credits: 'prepaid credits', subscription: 'subscription' };

function inText(t, now) {
  const s = Math.max(0, Math.round((ms(t) - now) / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.ceil(s / 60)}m`;
}

// The quota with the reset applied: past reset_at the day's count starts again even before the next poll.
export function quotaNow(now = Date.now()) {
  const qt = acct.quota;
  if (!qt) return null;
  if (qt.reset_at && ms(qt.reset_at) <= now) return { ...qt, used_today: 0, remaining: qt.daily_limit, stale: true };
  return qt;
}

// One line, e.g. "account: free plan, sandboxes 2/20 used today (18 left, resets in 20h48m), credits $0.00"
export function accountLine(now = Date.now()) {
  const parts = [];
  if (acct.plan) parts.push(PLAN_TEXT[acct.plan]);
  const qt = quotaNow(now);
  if (qt) parts.push(`sandboxes ${qt.used_today}/${qt.daily_limit} used today (${qt.remaining} left${qt.reset_at ? `, resets in ${inText(qt.reset_at, now)}` : ''})`);
  if (acct.credits != null) parts.push(`credits $${acct.credits.toFixed(2)}`);
  if (acct.plan === 'subscription' && acct.subscription?.end_at) parts.push(`subscription until ${acct.subscription.end_at.slice(0, 10)}`);
  if (!parts.length) return '';
  return `account: ${parts.join(', ')}${acct.checkedAt ? ` (checked ${Math.round((now - ms(acct.checkedAt)) / 60_000)}m ago)` : ''}`;
}

// The get_account reply: one fact per line.
export function accountDetails(now = Date.now()) {
  if (!acct.checkedAt) return 'account: not checked yet (the first check runs when the dashboard starts)';
  const qt = quotaNow(now);
  const why = acct.plan === 'subscription' ? 'a live subscription' : acct.plan === 'credits' ? 'prepaid credits above $0'
    : acct.plan === 'free' ? 'no subscription and no prepaid credits' : 'not enough data';
  const lines = [
    `plan: ${acct.plan ? PLAN_TEXT[acct.plan] : 'unknown'} (worked out from ${why}; OpenHands has no plan name in its API)`,
    qt ? `sandboxes: ${qt.used_today}/${qt.daily_limit} used today, ${qt.remaining} left${qt.reset_at ? `, resets ${qt.reset_at} (in ${inText(qt.reset_at, now)})` : ''}${qt.stale ? ' (reset passed since the last check)' : ''}`
      : 'sandboxes: unknown',
    `credits: ${acct.credits != null ? `$${acct.credits.toFixed(2)}` : 'unknown'}`,
    `subscription: ${acct.subscription === undefined ? 'unknown' : acct.subscription
      ? `${acct.subscription.start_at?.slice(0, 10) ?? '?'} to ${acct.subscription.end_at?.slice(0, 10) ?? '?'}${acct.subscription.cancelled_at ? ' (cancelled)' : ''}` : 'none'}`,
    `checked: ${acct.checkedAt} (${Math.round((now - ms(acct.checkedAt)) / 60_000)}m ago); sandboxes started since then may not be counted yet`,
  ];
  if (acct.error) lines.push(`errors: ${acct.error}`);
  return lines.join('\n');
}

export function accountView(now = Date.now()) {
  return { plan: acct.plan, quota: quotaNow(now), credits: acct.credits, subscription: acct.subscription ?? null, checkedAt: acct.checkedAt, error: acct.error };
}
