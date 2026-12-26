/** The state of one account and all arithmetic on it. Pure functions: `now` is given. */

const SLOT = 900_000;
const DAY = 86_400_000;
const SLOTS_PER_HOUR = 4;
const SLOTS_PER_DAY = 96;
/** How many slots and days are kept: the length of the rolling windows, which hold one more than 24 hours and 31 days. */
const KEPT_SLOTS = 97;
const KEPT_DAYS = 32;

export type Per = 'hour' | 'day' | 'month' | '24h' | '31d';
export type Count = 'recipients' | 'messages';
export type Strategy = 'priority' | 'round_robin' | 'least_used';

export interface Limit {
  max: number;
  /** `hour`, `day` and `month` are of the UTC calendar, `24h` and `31d` roll. */
  per: Per;
  count: Count;
}

/** Number of the slot or day, messages, recipients. */
export type Entry = [index: number, messages: number, recipients: number];

export interface State {
  v: 1;
  q: Entry[];
  d: Entry[];
  blockedUntil: number;
  blockedReason: string;
  failures: number;
}

export const emptyState = (): State => ({ v: 1, q: [], d: [], blockedUntil: 0, blockedReason: '', failures: 0 });

/** Where a window counts, and when an entry stops counting in it. An entry of the future counts already. */
const WINDOWS: Record<Per, { of: 'q' | 'd'; leaves: (index: number) => number }> = {
  hour: { of: 'q', leaves: (slot) => (Math.floor(slot / SLOTS_PER_HOUR) + 1) * SLOTS_PER_HOUR * SLOT },
  day: { of: 'q', leaves: (slot) => (Math.floor(slot / SLOTS_PER_DAY) + 1) * SLOTS_PER_DAY * SLOT },
  '24h': { of: 'q', leaves: (slot) => (slot + KEPT_SLOTS) * SLOT },
  month: {
    of: 'd',
    leaves: (day) => {
      const date = new Date(day * DAY);
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    },
  },
  '31d': { of: 'd', leaves: (day) => (day + KEPT_DAYS) * DAY },
};

/** What counts now, oldest first. */
function counted(limit: Limit, state: State, now: number): { amount: number; leaves: number }[] {
  const { of, leaves } = WINDOWS[limit.per];
  return state[of]
    .map(([index, messages, recipients]) => ({
      amount: limit.count === 'messages' ? messages : recipients,
      leaves: leaves(index),
    }))
    .filter((entry) => entry.amount > 0 && entry.leaves > now);
}

const total = (entries: { amount: number }[]) => entries.reduce((sum, entry) => sum + entry.amount, 0);

export interface Usage {
  used: number;
  remaining: number;
  /** When capacity next comes back; `null` when nothing is used. */
  resetsAt: number | null;
}

export function usage(limit: Limit, state: State, now: number): Usage {
  const entries = counted(limit, state, now);
  const used = total(entries);
  return { used, remaining: Math.max(0, limit.max - used), resetsAt: entries[0]?.leaves ?? null };
}

/** The first moment at which `cost` fits. `cost` is at most `limit.max`. */
function fitsAt(limit: Limit, state: State, now: number, cost: number): number {
  const entries = counted(limit, state, now);
  let used = total(entries);
  let at = now;
  for (const entry of entries) {
    if (used + cost <= limit.max) break;
    used -= entry.amount;
    at = entry.leaves;
  }
  return at;
}

export type Reservation =
  | { result: 'reserved'; state: State }
  | { result: 'blocked'; retryAt: number }
  | { result: 'limit'; retryAt: number; limit: Limit }
  /** More than the limit itself. It never fits. */
  | { result: 'unsuitable'; limit: Limit };

/** One message to `recipients` addresses, in every limit or in none. */
export function reserve(limits: readonly Limit[], state: State, now: number, recipients: number): Reservation {
  const cost = (limit: Limit) => (limit.count === 'messages' ? 1 : recipients);
  const tooSmall = limits.find((limit) => cost(limit) > limit.max);
  if (tooSmall) return { result: 'unsuitable', limit: tooSmall };
  if (state.blockedUntil > now) return { result: 'blocked', retryAt: state.blockedUntil };
  let full: { retryAt: number; limit: Limit } | undefined;
  for (const limit of limits) {
    const retryAt = fitsAt(limit, state, now, cost(limit));
    if (retryAt > now && !(full && full.retryAt >= retryAt)) full = { retryAt, limit };
  }
  if (full) return { result: 'limit', ...full };
  return { result: 'reserved', state: change(state, now, now, 1, recipients) };
}

/** Takes a reservation of the moment `reservedAt` back. */
export function release(state: State, now: number, reservedAt: number, recipients: number): State {
  return change(state, now, reservedAt, -1, -recipients);
}

function change(state: State, now: number, at: number, messages: number, recipients: number): State {
  const apply = (list: Entry[], unit: number, kept: number): Entry[] => {
    const index = Math.floor(at / unit);
    const oldest = Math.floor(now / unit) - kept + 1;
    const old = list.find((entry) => entry[0] === index) ?? [index, 0, 0];
    const changed: Entry = [index, Math.max(0, old[1] + messages), Math.max(0, old[2] + recipients)];
    return [...list.filter((entry) => entry[0] !== index), changed]
      .filter((entry) => entry[0] >= oldest && (entry[1] > 0 || entry[2] > 0))
      .sort((a, b) => a[0] - b[0]);
  };
  return { ...state, q: apply(state.q, SLOT, KEPT_SLOTS), d: apply(state.d, DAY, KEPT_DAYS) };
}

/** How long an account rests after its `failures`th failure in a row. `retryAfter` is in seconds, the result in milliseconds. */
export function blockFor(
  outcome: 'quota' | 'throttled' | 'auth' | 'transient',
  failures: number,
  retryAfter: number | undefined,
): number {
  const growing = (first: number, most: number) => Math.min(most, first * 2 ** (failures - 1));
  switch (outcome) {
    case 'quota':
      return retryAfter === undefined ? 3_600_000 : retryAfter * 1000;
    case 'throttled':
      return retryAfter === undefined ? growing(1000, 60_000) : retryAfter * 1000;
    case 'auth':
      return 600_000;
    case 'transient':
      return growing(5000, 300_000);
  }
}

/** Takes the reservation back and lets the account rest. A longer block that is already there stays, with its reason. */
export function block(
  state: State,
  now: number,
  taken: { at: number; recipients: number },
  failure: { outcome: Parameters<typeof blockFor>[0]; retryAfter?: number | undefined; reason: string },
): State {
  const { outcome, retryAfter, reason } = failure;
  const failures = state.failures + 1;
  const next = { ...release(state, now, taken.at, taken.recipients), failures };
  const blockedUntil = now + blockFor(outcome, failures, retryAfter);
  if (blockedUntil <= state.blockedUntil) return next;
  return { ...next, blockedUntil, blockedReason: reason ? `${outcome}: ${reason}` : outcome };
}

export const isQuotaBlock = (state: State) => state.blockedReason.startsWith('quota');

/** The accounts in the order in which they are tried. Equal ones keep the order of the list. */
export function inOrder<A extends { limits: readonly Limit[]; weight: number }>(
  strategy: Strategy,
  accounts: { account: A; state: State }[],
  now: number,
): A[] {
  const rank = ({ account, state }: { account: A; state: State }): number => {
    switch (strategy) {
      case 'priority':
        return 0;
      case 'round_robin':
        return usage({ max: 1, per: '24h', count: 'messages' }, state, now).used / account.weight;
      case 'least_used':
        return Math.max(0, ...account.limits.map((limit) => usage(limit, state, now).used / limit.max));
    }
  };
  return accounts
    .map((one) => ({ account: one.account, rank: rank(one) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ account }) => account);
}
