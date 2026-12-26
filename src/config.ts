import { MailculvertError, type Outcome } from './errors.js';
import { type Address, Invalid, type Mailbox, readAddress, sameMailbox } from './message.js';
import { isLoopback } from './net.js';
import { type Provider, type ProviderName, PROVIDERS, REGIONS } from './providers.js';
import type { Count, Limit, Per, Strategy } from './quota.js';
import type { Security, Server } from './smtp.js';
import { fileStore } from './stores/file.js';
import type { Store } from './stores/store.js';

export interface LimitOptions {
  max: number;
  /** `hour`, `day` and `month` are of the UTC calendar, `24h` and `31d` roll. */
  per: Per;
  /** `recipients` without one. */
  count?: Count | undefined;
}

interface CommonOptions {
  /** `Name <a@b.c>` or `{ name, address }`. */
  from: Address;
  /** More addresses, or `@domain`, that this account may send as. */
  senders?: string[] | undefined;
  /** Identity in the store, in events and in results. */
  name?: string | undefined;
  /** Replaces the limits of the free plan. An empty list means no limit. */
  limits?: LimitOptions[] | undefined;
  /** For `round_robin`. */
  weight?: number | undefined;
}

interface HttpOptions {
  /** Scheme and host in place of the vendor's, for tests and regional hosts. */
  baseUrl?: string | undefined;
}

export type AccountOptions = CommonOptions &
  (
    | { provider: 'gmail'; username: string; /** An app password. */ password: string }
    | ({ provider: 'resend' | 'brevo' | 'smtp2go' | 'mailersend' | 'postmark'; apiKey: string } & HttpOptions)
    | ({ provider: 'mailjet'; apiKey: string; secretKey: string } & HttpOptions)
    | ({ provider: 'mailgun'; apiKey: string; domain: string; region?: 'us' | 'eu' | undefined } & HttpOptions)
    | ({ provider: 'sendgrid'; apiKey: string; region?: 'global' | 'eu' | undefined } & HttpOptions)
    | {
        provider: 'smtp';
        host: string;
        port: number;
        username?: string | undefined;
        password?: string | undefined;
        /** `tls` for port 465, else `starttls`. `none` is for loopback only. */
        security?: Security | undefined;
      }
  );

export interface MailculvertEvent {
  type: 'sent' | 'attempt_failed' | 'account_blocked' | 'failed' | 'store_error';
  /** Of the message, as in its result. */
  id: string;
  account?: string;
  provider?: string;
  outcome?: Outcome;
  reason?: string;
  at: Date;
}

export interface Options {
  /** In order of preference. */
  accounts: AccountOptions[];
  /** `priority` without one. */
  strategy?: Strategy | undefined;
  /** Files in `.mailculvert` below the working directory without one. */
  store?: Store | undefined;
  /** Milliseconds for a whole `send`, waiting included. 60 000 without one. */
  timeout?: number | undefined;
  onEvent?: ((event: MailculvertEvent) => void) | undefined;
}

/** A checked account. */
export interface Account {
  name: string;
  provider: ProviderName;
  from: Mailbox;
  /** Mailboxes and `@domain`s as `sameMailbox` writes them. */
  senders: Set<string>;
  limits: Limit[];
  weight: number;
  /** What no text may show. */
  secrets: string[];
  apiKey?: string;
  secretKey?: string;
  domain?: string;
  region?: string;
  baseUrl?: string;
  server?: Server;
}

export interface Config {
  accounts: Account[];
  strategy: Strategy;
  store: Store;
  timeout: number;
  onEvent: (event: MailculvertEvent) => unknown;
}

const STRATEGIES: readonly Strategy[] = ['priority', 'round_robin', 'least_used'];
const PERS: readonly Per[] = ['hour', 'day', 'month', '24h', '31d'];
const COUNTS: readonly Count[] = ['recipients', 'messages'];
const COMMON = ['provider', 'from', 'senders', 'name', 'limits', 'weight'];
/** The keys of the store have 255 characters in SQL. */
const MAX_NAME = 200;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isWhole = (value: unknown, most = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= most;

export function readOptions(options: Options): Config {
  try {
    return read(options);
  } catch (error) {
    if (error instanceof Invalid) throw new MailculvertError('invalid_config', error.message);
    throw error;
  }
}

function read(options: Options): Config {
  if (!isObject(options)) throw new Invalid('the options are not an object');
  onlyKnown(options, ['accounts', 'strategy', 'store', 'timeout', 'onEvent'], 'the options');
  const { accounts, strategy = 'priority', store, timeout = 60_000, onEvent = () => {} } = options;
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Invalid('"accounts" needs at least one account');
  if (!STRATEGIES.includes(strategy)) throw new Invalid(`"strategy" is not one of ${STRATEGIES.join(', ')}`);
  if (!isWhole(timeout, 2 ** 31 - 1)) throw new Invalid('"timeout" is not a whole number of milliseconds');
  if (typeof onEvent !== 'function') throw new Invalid('"onEvent" is not a function');
  if (store !== undefined && (typeof store?.load !== 'function' || typeof store.save !== 'function')) {
    throw new Invalid('"store" has no load and save');
  }
  const all = accounts.map((account, index) => readAccount(account, index));
  const names = new Set<string>();
  for (const { name } of all) {
    if (names.has(name)) throw new Invalid(`two accounts are called "${name}": give each a name`);
    names.add(name);
  }
  return { accounts: all, strategy, store: store ?? fileStore(), timeout, onEvent };
}

function onlyKnown(fields: Fields, known: readonly string[], what: string): void {
  for (const [field, value] of Object.entries(fields)) {
    if (value !== undefined && !known.includes(field)) throw new Invalid(`${what}: "${field}" is not a known field`);
  }
}

function readAccount(input: unknown, index: number): Account {
  let what = `account ${index + 1}`;
  if (!isObject(input)) throw new Invalid(`${what} is not an object`);
  if (typeof input.provider !== 'string' || !Object.hasOwn(PROVIDERS, input.provider)) {
    throw new Invalid(`${what}: "provider" is not one of ${Object.keys(PROVIDERS).join(', ')}`);
  }
  const name = input.provider as ProviderName;
  const provider: Provider = PROVIDERS[name];
  what += ` (${name})`;
  const fail = (field: string, problem: string): never => {
    throw new Invalid(`${what}: "${field}" ${problem}`);
  };
  onlyKnown(input, [...COMMON, ...provider.required, ...provider.optional], what);
  for (const field of ['from', ...provider.required]) {
    if (input[field] === undefined || input[field] === null || input[field] === '') fail(field, 'is missing or empty');
  }
  /** `pattern` keeps what goes into a header line or a path harmless. */
  const text = (field: string, pattern = /^\P{Cc}+$/u): string | undefined => {
    const value = input[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value === '') return fail(field, 'is empty or not text');
    if (!pattern.test(value)) return fail(field, 'has a character that is not allowed');
    return value;
  };

  const account: Account = {
    name: '',
    provider: name,
    from: mailbox(() => readAddress(input.from), 'from', fail),
    senders: new Set(),
    limits: input.limits === undefined ? [...provider.limits] : readLimits(input.limits, fail),
    weight: 1,
    secrets: [],
  };
  account.senders.add(sameMailbox(account.from.address));
  for (const sender of readList(input.senders, 'senders', fail)) {
    // A domain is checked as part of an address.
    const { address } = mailbox(() => readAddress(sender.startsWith('@') ? `x${sender}` : sender), 'senders', fail);
    account.senders.add(sameMailbox(sender.startsWith('@') ? address.slice(1) : address));
  }
  if (input.weight !== undefined)
    account.weight = isWhole(input.weight) ? input.weight : fail('weight', 'is not a positive whole number');

  let identity: string = name;
  if (provider.api) {
    const visible = /^[!-~]+$/;
    const fields = {
      apiKey: text('apiKey', visible),
      secretKey: text('secretKey', visible),
      domain: text('domain', /^[0-9A-Za-z][0-9A-Za-z.-]*$/),
      region: text('region'),
      baseUrl: readBaseUrl(text('baseUrl'), fail),
    };
    if (fields.region !== undefined && !REGIONS[name]!.includes(fields.region)) {
      fail('region', `is not one of ${REGIONS[name]!.join(', ')}`);
    }
    Object.assign(account, fields);
    const { apiKey = '', secretKey = '' } = fields;
    const pairs = [`${apiKey}:${secretKey}`, `api:${apiKey}`].map(toBase64);
    account.secrets = [...pairs, apiKey, secretKey].filter((secret) => secret !== '');
  } else {
    const server = readServer(name, input, text, fail);
    account.server = server;
    if (server.username !== undefined) identity += `:${server.username.toLowerCase()}`;
    if (name === 'smtp') identity += `@${server.host.toLowerCase()}`;
    const { username = '', password } = server;
    if (password !== undefined) {
      account.secrets = [toBase64(`\0${username}\0${password}`), toBase64(password), password];
      if (typeof input.password === 'string') account.secrets.push(input.password);
    }
  }
  // The longest first, or a part of one that contains another would stay.
  account.secrets.sort((a, b) => b.length - a.length);
  account.name = text('name') ?? identity;
  if (account.name.length > MAX_NAME) fail('name', `is needed, with at most ${MAX_NAME} characters`);
  return account;
}

type Fail = (field: string, problem: string) => never;
const toBase64 = (text: string) => Buffer.from(text).toString('base64');

function mailbox(read: () => Mailbox, field: string, fail: Fail): Mailbox {
  try {
    return read();
  } catch (error) {
    if (error instanceof Invalid) return fail(field, error.message);
    throw error;
  }
}

function readList(value: unknown, field: string, fail: Fail): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((one) => typeof one === 'string'))
    return fail(field, 'is not a list of texts');
  return value;
}

function readLimits(value: unknown, fail: Fail): Limit[] {
  if (!Array.isArray(value)) return fail('limits', 'is not a list');
  return value.map((limit: unknown) => {
    if (!isObject(limit)) return fail('limits', 'has an entry that is not an object');
    const { max, per, count = 'recipients', ...unknown } = limit;
    if (Object.keys(unknown).length > 0) fail('limits', `has the unknown field "${Object.keys(unknown)[0]}"`);
    if (!isWhole(max)) return fail('limits', 'has a "max" that is not a positive whole number');
    if (!PERS.includes(per as Per)) fail('limits', `has a "per" that is not one of ${PERS.join(', ')}`);
    if (!COUNTS.includes(count as Count)) fail('limits', `has a "count" that is not one of ${COUNTS.join(', ')}`);
    return { max, per: per as Per, count: count as Count };
  });
}

function readBaseUrl(text: string | undefined, fail: Fail): string | undefined {
  if (text === undefined) return undefined;
  const url = URL.canParse(text) ? new URL(text) : fail('baseUrl', 'is not a URL');
  if (url.username || url.password || url.search || url.hash)
    fail('baseUrl', 'has more than a scheme, a host and a path');
  const isSafe =
    url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname.replace(/^\[|\]$/g, '')));
  if (!isSafe) fail('baseUrl', 'must begin with https://');
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function readServer(
  name: ProviderName,
  input: Fields,
  text: (field: string, pattern?: RegExp) => string | undefined,
  fail: Fail,
): Server {
  const username = text('username');
  const password = text('password');
  if (name === 'gmail') {
    mailbox(() => readAddress(username), 'username', fail);
    // Google shows an app password in groups of four.
    const compact = password!.replaceAll(' ', '');
    if (compact === '') fail('password', 'is missing or empty');
    return { host: 'smtp.gmail.com', port: 465, security: 'tls', username: username!, password: compact };
  }
  const host = text('host', /^[0-9A-Za-z.:_-]+$/)!;
  const port = isWhole(input.port, 65_535) ? input.port : fail('port', 'is not a port number');
  const security = (text('security') ?? (port === 465 ? 'tls' : 'starttls')) as Security;
  if (!['tls', 'starttls', 'none'].includes(security)) fail('security', 'is not one of tls, starttls, none');
  if (security === 'none' && !isLoopback(host)) fail('security', 'can be "none" for this machine only (localhost)');
  if (username === undefined && password === undefined) return { host, port, security };
  return {
    host,
    port,
    security,
    username: username ?? fail('username', 'is missing or empty'),
    password: password ?? fail('password', 'is missing or empty'),
  };
}
