import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { type Account, type Config, type MailculvertEvent, type Options, readOptions } from './config.js';
import { type Attempt, clean, MailculvertError } from './errors.js';
import { exchange, type HttpRequest } from './http.js';
import {
  domainOf,
  fingerprint,
  type Letter,
  type Mail,
  type Mailbox,
  type Message,
  readMessage,
  recipientsOf,
  sameMailbox,
} from './message.js';
import { mime } from './mime.js';
import { textOf } from './net.js';
import { type Api, type Provider, PROVIDERS, readAnswer, type Reply } from './providers.js';
import {
  block,
  emptyState,
  inOrder,
  isQuotaBlock,
  type Limit,
  release,
  type Reservation,
  reserve,
  type State,
  usage,
} from './quota.js';
import { sendSmtp, verifySmtp } from './smtp.js';
import type { Store } from './stores/store.js';

export interface Result {
  id: string;
  account: string;
  provider: string;
  /** The vendor's own ID of the message, if it told one. */
  messageId?: string;
  accepted: string[];
  rejected: { address: string; reason: string }[];
  attempts: Attempt[];
  /** The message was sent earlier with the same idempotency key, and this is the result of then. */
  duplicate: boolean;
}

export interface LimitUsage extends Limit {
  used: number;
  remaining: number;
  /** When capacity next comes back; `null` when nothing is used. */
  resetsAt: Date | null;
}

export interface AccountUsage {
  account: string;
  provider: string;
  limits: LimitUsage[];
  blockedUntil: Date | null;
  blockedReason: string;
}

export interface Verification {
  account: string;
  ok: boolean;
  reason: string;
}

/** For the state after an answer, which is written even when the time of the call is over. */
const AFTERMATH = 10_000;
/** What a hand-over needs of the time of the call, or half of that if it is less. With less, an answer would be lost. */
const HAND_OVER = 5000;
/** How long an account that refused a recipient for now is left out of this call. Other messages can go through it. */
const DEFERRED = 300_000;
/** Pauses before the same request goes to Resend again, which knows it by its key. */
const RESEND_PAUSES = [1000, 3000];
const KEY_LIFETIME = 86_400_000;

/** The caller gave up while it was certain that nothing had been sent. */
class Cancelled extends Error {}

/** The time of one call. */
interface Budget {
  /** The time is over. */
  expired: AbortSignal;
  /** The time is over, or the caller gave up. */
  stop: AbortSignal;
  /** Too little is left for a hand-over after so many milliseconds. */
  isLate(after?: number): boolean;
  end(): void;
}

function budget(milliseconds: number, caller?: AbortSignal): Budget {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('the time is over')), milliseconds);
  const latest = performance.now() + milliseconds - Math.min(HAND_OVER, milliseconds / 2);
  return {
    expired: controller.signal,
    stop: caller ? AbortSignal.any([controller.signal, caller]) : controller.signal,
    isLate: (after = 0) => performance.now() + after > latest,
    end: () => clearTimeout(timer),
  };
}

type KeyEntry =
  /** `id` is that of the message, so that a call knows its own entry. */
  | { state: 'sending'; at: number; fingerprint: string; id: string }
  | { state: 'unknown'; at: number; fingerprint: string }
  | { state: 'sent'; at: number; fingerprint: string; result: Result };
interface Keys {
  v: 1;
  keys: Record<string, KeyEntry>;
}

/** An account on the way of one message, with its request once it has been written. */
interface Candidate {
  account: Account;
  handOver?: HandOver;
  /** It refused a recipient for now. */
  deferred?: Waiting;
}
type HandOver = (stop: AbortSignal) => Promise<Reply>;

/** One message on its way. */
interface Job {
  id: string;
  mail: Mail;
  recipients: string[];
  date: Date;
  attempts: Attempt[];
  time: Budget;
}

/** An account that could send the message, but not before `until`. */
interface Waiting {
  account: string;
  until: number;
  reason: string;
  isQuota: boolean;
}

export class Mailculvert {
  readonly #accounts: Account[];
  readonly #strategy: Config['strategy'];
  readonly #store: Store;
  readonly #timeout: number;
  readonly #onEvent: Config['onEvent'];
  /** The last operation on each document, so that this process does not compete with itself. */
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(options: Options) {
    const config = readOptions(options);
    this.#accounts = config.accounts;
    this.#strategy = config.strategy;
    this.#store = config.store;
    this.#timeout = config.timeout;
    this.#onEvent = config.onEvent;
  }

  /**
   * Sends one message through the first account that can.
   *
   * Rejects with a `MailculvertError`; or, when `signal` was aborted while nothing had been handed over, with the
   * reason of the signal.
   */
  async send(message: Message, options: { signal?: AbortSignal | undefined } = {}): Promise<Result> {
    const mail = readMessage(message);
    const accounts = this.#accountsFor(mail);
    const { signal } = options;
    signal?.throwIfAborted();
    const id = randomUUID();
    const time = budget(this.#timeout, signal);
    try {
      return await this.#sendOnce(id, mail, accounts, time);
    } catch (error) {
      if (error instanceof Cancelled) throw signal?.reason;
      if (error instanceof MailculvertError)
        this.#emit({ type: 'failed', id, reason: `${error.code}: ${error.message}` });
      throw error;
    } finally {
      time.end();
    }
  }

  /** What each account has used and has left. Changes nothing. */
  async usage(): Promise<AccountUsage[]> {
    const time = budget(this.#timeout);
    try {
      return await Promise.all(
        this.#accounts.map(async (account) => {
          const state = await this.#stateOf(account, time.expired);
          const now = Date.now();
          const isBlocked = state.blockedUntil > now;
          return {
            account: account.name,
            provider: account.provider,
            limits: account.limits.map((limit) => {
              const { used, remaining, resetsAt } = usage(limit, state, now);
              return { ...limit, used, remaining, resetsAt: resetsAt === null ? null : new Date(resetsAt) };
            }),
            blockedUntil: isBlocked ? new Date(state.blockedUntil) : null,
            blockedReason: isBlocked ? state.blockedReason : '',
          };
        }),
      );
    } finally {
      time.end();
    }
  }

  /** Signs in to each account and sends nothing. */
  async verify(): Promise<Verification[]> {
    const time = budget(this.#timeout);
    try {
      return await Promise.all(
        this.#accounts.map(async (account) => {
          const { ok, reason } = await verifyAccount(account, time.stop);
          return { account: account.name, ok, reason: clean(reason, account.secrets) };
        }),
      );
    } finally {
      time.end();
    }
  }

  #accountsFor(mail: Mail): Account[] {
    const fail = (text: string): never => {
      throw new MailculvertError('invalid_message', text);
    };
    const { from, accounts: names } = mail;
    const known = this.#accounts.map((account) => account.name);
    if (names && !names.every((name) => known.includes(name))) fail('"accounts" names an account that does not exist');
    const usable = this.#accounts.filter(
      (account) => (!names || names.includes(account.name)) && (!from || maySendAs(account, from)),
    );
    return usable.length > 0 ? usable : fail('no account may send as the "from" of the message');
  }

  // Idempotency -------------------------------------------------------------------------

  async #sendOnce(id: string, mail: Mail, accounts: Account[], time: Budget): Promise<Result> {
    if (mail.idempotencyKey === undefined) return this.#deliver(id, mail, accounts, time);
    const hash = createHash('sha256').update(mail.idempotencyKey).digest('hex');
    const print = fingerprint(mail);
    let earlier: Result | undefined;
    try {
      earlier = await this.#claim(id, hash, print, time.expired);
    } catch (error) {
      // The entry may have been saved all the same, and would stand in the way for a day.
      if (error instanceof MailculvertError && error.code === 'store') {
        await this.#aftermath(id, (limit) =>
          // Without an entry the document is saved as well: the higher version stops a save that is still on its way.
          this.#updateKey(hash, limit, (entry) => (!entry || isClaimOf(id, entry) ? [undefined, null] : [undefined])),
        );
      }
      throw error;
    }
    if (earlier) return earlier;
    const finish = (entry?: KeyEntry) =>
      this.#aftermath(id, (limit) => this.#updateKey(hash, limit, () => [undefined, entry ?? null]));
    let result: Result;
    try {
      result = await this.#deliver(id, mail, accounts, time);
    } catch (error) {
      const isUnsent = error instanceof Cancelled || (error instanceof MailculvertError && error.code !== 'unknown');
      await finish(isUnsent ? undefined : { state: 'unknown', at: Date.now(), fingerprint: print });
      throw error;
    }
    await finish({ state: 'sent', at: Date.now(), fingerprint: print, result });
    return result;
  }

  /** Marks the key as being sent, or gives the result of an earlier call. */
  async #claim(id: string, hash: string, print: string, limit: AbortSignal): Promise<Result | undefined> {
    const found = await this.#updateKey<KeyEntry | undefined>(hash, limit, (entry, now) => {
      if (!entry) return [undefined, { state: 'sending', at: now, fingerprint: print, id }];
      // An earlier save of this call counted, although the store said otherwise.
      if (isClaimOf(id, entry)) return [undefined];
      const isDead = entry.state === 'sending' && entry.fingerprint === print && now - entry.at >= this.#timeout * 2;
      if (!isDead) return [entry];
      const unknown: KeyEntry = { state: 'unknown', at: entry.at, fingerprint: print };
      return [unknown, unknown];
    });
    if (!found) return undefined;
    if (found.fingerprint !== print) {
      throw new MailculvertError('idempotency_conflict', 'another message has been sent with this idempotency key');
    }
    switch (found.state) {
      case 'sent': {
        const attempts = found.result.attempts.map((attempt) => ({ ...attempt, at: new Date(attempt.at) }));
        return { ...found.result, attempts, duplicate: true };
      }
      case 'sending':
        throw new MailculvertError('in_progress', 'a message with this idempotency key is being sent now');
      case 'unknown':
        throw new MailculvertError(
          'unknown',
          'a message with this idempotency key was handed over earlier and the answer was lost: it may have been sent',
        );
    }
  }

  /** `change` gives a result and what becomes of the entry: a new one, `null` for none, nothing for no change. */
  #updateKey<R>(
    hash: string,
    limit: AbortSignal,
    change: (entry: KeyEntry | undefined, now: number) => [R, (KeyEntry | null)?],
  ): Promise<R> {
    return this.#update(`keys/${hash[0]}`, limit, readKeys, (document, now) => {
      const [result, entry] = change(alive(document.keys[hash], now), now);
      if (entry === undefined) return [result];
      const keys = Object.fromEntries(
        Object.entries(document.keys).filter(([other, one]) => other !== hash && alive(one, now)),
      );
      if (entry) keys[hash] = entry;
      return [result, { ...document, keys }];
    });
  }

  // Delivery ----------------------------------------------------------------------------

  async #deliver(id: string, mail: Mail, accounts: Account[], time: Budget): Promise<Result> {
    const job: Job = { id, mail, recipients: recipientsOf(mail), date: new Date(), attempts: [], time };
    try {
      return await this.#rounds(job, accounts);
    } catch (error) {
      if (!(error instanceof MailculvertError) || error.code !== 'store') throw error;
      throw new MailculvertError('store', error.message, { attempts: job.attempts });
    }
  }

  async #rounds(job: Job, accounts: Account[]): Promise<Result> {
    const { attempts, time } = job;
    let open: Candidate[] = accounts.map((account) => ({ account }));
    for (;;) {
      const waiting: Waiting[] = [];
      for (const candidate of await this.#inOrder(open, time)) {
        const turn = await this.#try(job, candidate);
        if (turn === 'unsuitable') open = open.filter((one) => one !== candidate);
        else if ('until' in turn) waiting.push(turn);
        else return turn;
      }
      const reasons = [...attempts.filter((one) => one.outcome === 'unsuitable'), ...waiting]
        .map((one) => `${one.account}: ${one.reason}`)
        .join('; ');
      if (open.length === 0) {
        throw new MailculvertError('rejected', `no account can send this message (${reasons})`, { attempts });
      }
      const next = Math.min(...waiting.map((one) => one.until));
      const pause = Math.max(0, next - Date.now());
      if (time.isLate(pause)) {
        const isQuota = waiting.every((one) => one.isQuota);
        throw new MailculvertError(
          isQuota ? 'quota_exhausted' : 'unavailable',
          `${isQuota ? 'every usable account is at its limit' : 'no account could send the message'} (${reasons})`,
          { attempts, retryAt: new Date(next) },
        );
      }
      await sleep(pause, undefined, { signal: time.stop }).catch(() => {});
    }
  }

  /** Reserves, hands over and acts on the outcome. Rejects when the message must not go to another account. */
  async #try(job: Job, candidate: Candidate): Promise<Result | Waiting | 'unsuitable'> {
    const { id, mail, recipients, attempts, time } = job;
    const { account } = candidate;
    const names = { account: account.name, provider: account.provider };
    const wait = (until: number, reason: string, isQuota = false): Waiting => ({
      account: account.name,
      until,
      reason,
      isQuota,
    });
    const noTime = () => wait(Date.now(), 'not tried, the time was over');
    const note = (reply: Reply) => {
      const attempt = { ...names, outcome: reply.outcome, reason: clean(reply.reason, account.secrets) };
      attempts.push({ ...attempt, at: new Date() });
      if (reply.outcome !== 'accepted') this.#emit({ type: 'attempt_failed', id, ...attempt });
      return attempt;
    };

    throwIfCancelled(time);
    if (candidate.deferred && candidate.deferred.until > Date.now()) return candidate.deferred;
    if (time.expired.aborted) return noTime();
    const letter = { ...mail, from: mail.from ?? account.from, id, date: job.date };
    const handOver = candidate.handOver ?? write(account, letter, recipients);
    if (typeof handOver === 'string') {
      note({ outcome: 'unsuitable', reason: handOver });
      return 'unsuitable';
    }
    candidate.handOver = handOver;

    const turn = await this.#reserve(account, recipients.length, time);
    switch (turn.result) {
      case 'late':
        return noTime();
      case 'unsuitable':
        note({ outcome: 'unsuitable', reason: `the message is larger than the limit of ${describe(turn.limit)}` });
        return 'unsuitable';
      case 'blocked':
        return wait(turn.retryAt, turn.reason, turn.isQuota);
      case 'limit':
        return wait(turn.retryAt, `the limit of ${describe(turn.limit)} is reached`, true);
    }
    const taken = { at: turn.at, recipients: recipients.length };
    const giveBack = () => this.#aftermath(id, (limit) => this.#release(account, taken, limit));
    if (time.stop.aborted || time.isLate()) {
      await giveBack();
      throwIfCancelled(time);
      return noTime();
    }

    const reply = await handOver(time.stop);
    const { outcome, reason } = note(reply);
    const why = reason ? `${outcome}: ${reason}` : outcome;
    switch (outcome) {
      case 'accepted':
        if (turn.state.failures !== 0) await this.#aftermath(id, (limit) => this.#forgive(account, limit));
        this.#emit({ type: 'sent', id, ...names, outcome });
        return resultOf(job, account, reply);
      case 'unclear':
        throw new MailculvertError(
          'unknown',
          `the message was handed over to ${account.name} and the answer was lost (${reason}): it may have been sent`,
          { attempts },
        );
      case 'rejected':
        await giveBack();
        throw new MailculvertError('rejected', `${account.name} refused the message for good: ${reason}`, { attempts });
      case 'unsuitable':
        await giveBack();
        return 'unsuitable';
      case 'deferred':
        await giveBack();
        return (candidate.deferred = wait(Date.now() + DEFERRED, why));
    }
    // An account that used up the time of the call had its fair part, and is blocked so that the next call tries another.
    if (outcome === 'transient' && isCancelled(time)) {
      await giveBack();
      throw new Cancelled();
    }
    const failed = (state: State, now: number) =>
      block(state, now, taken, { outcome, reason, retryAfter: reply.retryAfter });
    const saved = await this.#aftermath(id, (limit) =>
      this.#update<State, State>(keyOf(account), limit, readState, (state, now) => {
        const next = failed(state, now);
        return [next, next];
      }),
    );
    this.#emit({ type: 'account_blocked', id, ...names, outcome, reason });
    const state = saved ?? failed(turn.state, Date.now());
    return wait(state.blockedUntil, state.blockedReason, isQuotaBlock(state));
  }

  async #inOrder(open: Candidate[], time: Budget): Promise<Candidate[]> {
    if (this.#strategy === 'priority' || open.length === 1) return open;
    const states = await Promise.all(
      open.map(async (candidate) => ({
        account: candidate.account,
        state: await this.#stateOf(candidate.account, time.expired),
      })),
    );
    return inOrder(this.#strategy, states, Date.now()).map((account) => open.find((one) => one.account === account)!);
  }

  // State of an account -----------------------------------------------------------------

  #stateOf(account: Account, limit: AbortSignal): Promise<State> {
    return this.#update(keyOf(account), limit, readState, (state) => [state]);
  }

  #reserve(account: Account, recipients: number, time: Budget) {
    type Turn =
      | Exclude<Reservation, { result: 'reserved' | 'blocked' }>
      | { result: 'reserved'; state: State; at: number }
      | { result: 'blocked'; retryAt: number; reason: string; isQuota: boolean }
      | { result: 'late' };
    // Asked once: that the store never lets a change through stays an error of the store.
    const isLate = time.isLate();
    return this.#update<State, Turn>(keyOf(account), time.expired, readState, (state, now) => {
      const turn = reserve(account.limits, state, now, recipients);
      switch (turn.result) {
        case 'reserved':
          return isLate ? [{ result: 'late' }] : [{ ...turn, at: now }, turn.state];
        case 'blocked':
          return [{ ...turn, reason: state.blockedReason, isQuota: isQuotaBlock(state) }];
        default:
          return [turn];
      }
    }, time).catch((error: unknown): Turn => {
      if (error instanceof MailculvertError && error.code === 'unavailable') return { result: 'late' };
      throw error;
    });
  }

  #release(account: Account, taken: { at: number; recipients: number }, limit: AbortSignal): Promise<void> {
    return this.#update(keyOf(account), limit, readState, (state, now) => [
      undefined,
      release(state, now, taken.at, taken.recipients),
    ]);
  }

  #forgive(account: Account, limit: AbortSignal): Promise<void> {
    return this.#update(keyOf(account), limit, readState, (state) =>
      state.failures === 0 ? [undefined] : [undefined, { ...state, failures: 0 }],
    );
  }

  // Store -------------------------------------------------------------------------------

  /** A write after an answer. It cannot change what has happened to the message, so a failure is only reported. */
  async #aftermath<R>(id: string, work: (limit: AbortSignal) => Promise<R>): Promise<R | undefined> {
    const time = budget(AFTERMATH);
    try {
      return await work(time.expired);
    } catch (error) {
      this.#emit({ type: 'store_error', id, reason: textOf(error) });
      return undefined;
    } finally {
      time.end();
    }
  }

  /** Loads a document, and saves it if `change` gives a new one; again and again while others are faster. */
  async #update<D, R>(
    key: string,
    limit: AbortSignal,
    read: (text: string | undefined) => D,
    change: (document: D, now: number) => [result: R, next?: D],
    time?: Budget,
  ): Promise<R> {
    const isQueued = this.#queues.has(key);
    const work = async (): Promise<R> => {
      if (limit.aborted || (isQueued && time?.isLate())) {
        // The store was not asked, so it did not fail: other calls had the turn before this one.
        throw new MailculvertError('unavailable', 'the time was over before this message had its turn', {
          retryAt: new Date(),
        });
      }
      for (;;) {
        const found = await before(limit, () => this.#store.load(key));
        const [result, next] = change(read(found?.value), Date.now());
        if (next === undefined) return result;
        if (await before(limit, () => this.#store.save(key, JSON.stringify(next), found?.version ?? 0))) return result;
        await sleep(5 + Math.random() * 45);
      }
    };
    const turn = (this.#queues.get(key) ?? Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    this.#queues.set(key, settled);
    try {
      return await turn;
    } catch (error) {
      if (error instanceof MailculvertError) throw error;
      // Without the error itself: drivers put the statement with its values into it, and those hold recipients.
      const secrets = this.#accounts.flatMap((account) => account.secrets).sort((a, b) => b.length - a.length);
      throw new MailculvertError('store', `the store failed: ${clean(textOf(error), secrets)}`);
    } finally {
      if (this.#queues.get(key) === settled) this.#queues.delete(key);
    }
  }

  #emit(event: Omit<MailculvertEvent, 'at'>): void {
    // The executor catches what a function throws, and `resolve` takes the promise of an async one.
    new Promise((resolve) => resolve(this.#onEvent({ ...event, at: new Date() }))).catch(() => {});
  }
}

const isCancelled = (time: Budget) => time.stop.aborted && !time.expired.aborted;

function throwIfCancelled(time: Budget): void {
  if (isCancelled(time)) throw new Cancelled();
}

function resultOf({ id, recipients, attempts }: Job, account: Account, reply: Reply): Result {
  const rejected = (reply.rejected ?? []).map(({ address, reason }) => ({
    address,
    reason: clean(reason, account.secrets),
  }));
  return {
    id,
    account: account.name,
    provider: account.provider,
    ...(reply.messageId === undefined ? {} : { messageId: reply.messageId }),
    accepted: recipients.filter((address) => !rejected.some((one) => one.address === address)),
    rejected,
    attempts,
    duplicate: false,
  };
}

const keyOf = (account: Account) => `account/${account.name}`;
const describe = (limit: Limit) => `${limit.max} ${limit.count} per ${limit.per}`;
const isClaimOf = (id: string, entry: KeyEntry | undefined) => entry?.state === 'sending' && entry.id === id;
const alive = (entry: KeyEntry | undefined, now: number) =>
  entry && now - entry.at < KEY_LIFETIME ? entry : undefined;

function maySendAs(account: Account, { address }: Mailbox): boolean {
  const mailbox = sameMailbox(address);
  return account.senders.has(mailbox) || account.senders.has(`@${domainOf(mailbox)}`);
}

/** Waits for `work`, but not longer than until `limit`. */
async function before<T>(limit: AbortSignal, work: () => Promise<T>): Promise<T> {
  limit.throwIfAborted();
  let onAbort = () => {};
  const over = new Promise<never>((_, reject) => {
    onAbort = () => reject(limit.reason);
  });
  limit.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work(), over]);
  } finally {
    limit.removeEventListener('abort', onAbort);
  }
}

// Documents -----------------------------------------------------------------------------

function parse(text: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error('a stored document is not JSON');
  }
  const version = (document as { v?: unknown } | null)?.v;
  if (version !== 1) throw new Error(`a stored document has the unknown version ${JSON.stringify(version)}`);
  return document as Record<string, unknown>;
}

function readState(text: string | undefined): State {
  if (text === undefined) return emptyState();
  const document = parse(text);
  const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
  const isList = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 3 && entry.every(isNumber));
  const { q, d, blockedUntil, blockedReason, failures } = document;
  if (!isList(q) || !isList(d) || !isNumber(blockedUntil) || typeof blockedReason !== 'string' || !isNumber(failures)) {
    throw new Error('the stored state of an account is damaged');
  }
  return document as unknown as State;
}

function readKeys(text: string | undefined): Keys {
  if (text === undefined) return { v: 1, keys: {} };
  const document = parse(text);
  const isKnown = (entry: Partial<KeyEntry> | null) => ['sending', 'sent', 'unknown'].includes(entry?.state ?? '');
  // An entry that cannot be read must stop the message: it may have been sent.
  if (typeof document.keys !== 'object' || document.keys === null || !Object.values(document.keys).every(isKnown)) {
    throw new Error('the stored keys are damaged');
  }
  return document as unknown as Keys;
}

// Accounts at work ------------------------------------------------------------------------

/** Writes the request of a message. A text says why this account cannot send it. */
function write(account: Account, letter: Letter, recipients: string[]): HandOver | string {
  const provider: Provider = PROVIDERS[account.provider];
  if (recipients.length > provider.maxRecipients) return `it takes at most ${provider.maxRecipients} recipients`;
  const texts = Buffer.byteLength(letter.text ?? '') + Buffer.byteLength(letter.html ?? '');
  const size = letter.attachments.reduce((sum, file) => sum + file.content.length, texts);
  if (provider.maxSize !== undefined && size > provider.maxSize) return `it takes at most ${provider.maxSize} bytes`;
  const { api } = provider;
  if (!api) {
    const envelope = { from: letter.from.address, recipients, mime: mime(letter) };
    return (stop) => sendSmtp(account.provider, account.server!, envelope, stop);
  }
  const draft = api.draft(letter, account);
  if (typeof draft === 'string') return draft;
  const request = requestTo(account, api, { method: 'POST', ...draft });
  const once: HandOver = async (stop) => {
    const answer = await exchange(request, stop);
    if (!('failure' in answer)) return readAnswer(api, answer, recipients);
    return { outcome: answer.failure === 'not_sent' ? 'transient' : 'unclear', reason: answer.reason };
  };
  return account.provider === 'resend' ? (stop) => again(once, stop) : once;
}

/** Only an acceptance settles an unclear answer: a refusal of the repetition says nothing about the first request. */
async function again(once: HandOver, stop: AbortSignal): Promise<Reply> {
  const first = await once(stop);
  if (first.outcome !== 'unclear') return first;
  for (const pause of RESEND_PAUSES) {
    await sleep(pause, undefined, { signal: stop }).catch(() => {});
    if (stop.aborted) break;
    const reply = await once(stop);
    if (reply.outcome === 'accepted') return reply;
  }
  return first;
}

export function requestTo(
  account: Account,
  api: Api,
  { method, path, headers, body }: ReturnType<Api['probe']>,
): HttpRequest {
  return {
    method,
    url: (account.baseUrl ?? api.base(account)) + path,
    headers: { ...headers, ...api.signIn(account) },
    ...(body === undefined ? {} : { body }),
  };
}

async function verifyAccount(account: Account, stop: AbortSignal): Promise<{ ok: boolean; reason: string }> {
  const { api }: Provider = PROVIDERS[account.provider];
  if (!api) return verifySmtp(account.provider, account.server!, stop);
  const answer = await exchange(requestTo(account, api, api.probe(account)), stop);
  if ('failure' in answer) return { ok: false, reason: answer.reason };
  return api.probed(answer);
}
