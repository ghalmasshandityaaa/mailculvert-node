import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { Mailculvert, MailculvertError, memoryStore, mysqlStore, postgresStore, sqliteStore } from 'mailculvert';

import { readOptions } from '../dist/config.js';
import { directory } from './support.mts';

const from = 'Shop <shop@example.com>';
const gmail = { provider: 'gmail', username: 'Me@gmail.com', password: 'abcd efgh ijkl mnop', from };
const resend = { provider: 'resend', apiKey: 're_canary', from };
const smtp = { provider: 'smtp', host: 'mail.example.com', port: 587, from };
const options = (...accounts: object[]): any => ({ accounts, store: memoryStore() });

test('names, limits and servers that nobody wrote down', () => {
  const { accounts, timeout, strategy } = readOptions(
    options(
      gmail,
      resend,
      smtp,
      { ...smtp, port: 465, username: 'U', password: 'p' },
      { ...resend, name: 'second', limits: [] },
    ),
  );
  assert.deepEqual(
    accounts.map((one) => one.name),
    ['gmail:me@gmail.com', 'resend', 'smtp@mail.example.com', 'smtp:u@mail.example.com', 'second'],
  );
  assert.deepEqual([timeout, strategy], [60_000, 'priority']);
  assert.deepEqual(accounts[0]!.server, {
    host: 'smtp.gmail.com',
    port: 465,
    security: 'tls',
    username: 'Me@gmail.com',
    password: 'abcdefghijklmnop',
  });
  assert.deepEqual(accounts[0]!.limits, [{ max: 500, per: '24h', count: 'recipients' }]);
  assert.deepEqual(
    accounts.slice(2, 4).map((one) => one.server!.security),
    ['starttls', 'tls'],
  );
  assert.deepEqual(accounts[4]!.limits, []);
  assert.equal(
    readOptions(options({ ...resend, baseUrl: 'https://eu.example.com/' })).accounts[0]!.baseUrl,
    'https://eu.example.com',
  );
});

const BAD: [name: string, options: unknown, says: RegExp][] = [
  ['no options', undefined, /options/],
  ['no accounts', { accounts: [] }, /accounts/],
  ['an unknown option', { accounts: [resend], retries: 3 }, /"retries"/],
  ['a strategy', { accounts: [resend], strategy: 'random' }, /strategy/],
  ['a timeout', { accounts: [resend], timeout: 0 }, /timeout/],
  ['a timeout beyond a timer', { accounts: [resend], timeout: 2 ** 31 }, /timeout/],
  ['a store', { accounts: [resend], store: {} }, /store/],
  ['an event handler', { accounts: [resend], onEvent: 1 }, /onEvent/],
  ['a provider', options({ ...resend, provider: 'canary' }), /account 1: "provider" is not one of gmail, resend/],
  ['a provider that every object has', options({ ...resend, provider: 'constructor' }), /"provider"/],
  [
    'a missing key',
    options(gmail, { ...resend, apiKey: undefined }),
    /account 2 \(resend\): "apiKey" is missing or empty/,
  ],
  ['an empty key', options({ ...resend, apiKey: '' }), /"apiKey" is missing or empty/],
  ['a key with a line end', options({ ...resend, apiKey: 're_canary\n' }), /"apiKey" has a character/],
  ['a field of another provider', options({ ...resend, password: 'canary' }), /"password" is not a known field/],
  ['no from', options({ ...resend, from: undefined }), /"from" is missing/],
  ['a bad from', options({ ...resend, from: 'canary' }), /"from" is not of the form/],
  ['a bad sender', options({ ...resend, senders: ['@canary'] }), /"senders" has no valid domain/],
  ['a limit without a number', options({ ...resend, limits: [{ per: 'day' }] }), /"limits".*"max"/],
  ['a limit of nothing', options({ ...resend, limits: [{ max: 0, per: 'day' }] }), /"max"/],
  ['an unknown window', options({ ...resend, limits: [{ max: 1, per: 'week' }] }), /"per"/],
  ['an unknown count', options({ ...resend, limits: [{ max: 1, per: 'day', count: 'bytes' }] }), /"count"/],
  ['a typing error in a limit', options({ ...resend, limits: [{ max: 1, per: 'day', cuont: 'messages' }] }), /"cuont"/],
  ['a weight', options({ ...resend, weight: 1.5 }), /"weight"/],
  ['http to the world', options({ ...resend, baseUrl: 'http://api.example.com' }), /"baseUrl" must begin with https/],
  ['http to a name like this machine', options({ ...resend, baseUrl: 'http://127.0.0.1.example.com' }), /"baseUrl"/],
  ['a base URL with a password', options({ ...resend, baseUrl: 'https://canary:canary@example.com' }), /"baseUrl"/],
  [
    'a region',
    options({ provider: 'mailgun', apiKey: 'k', domain: 'mg.example.com', region: 'au', from }),
    /"region" is not one of us, eu/,
  ],
  ['a domain that leaves its place', options({ provider: 'mailgun', apiKey: 'k', domain: 'a/../b', from }), /"domain"/],
  ['a username without a password', options({ ...smtp, username: 'canary' }), /"password"/],
  ['a password without a username', options({ ...smtp, password: 'canary' }), /"username"/],
  ['a port', options({ ...smtp, port: 70_000 }), /"port"/],
  ['no TLS to the world', options({ ...smtp, security: 'none' }), /"security" can be "none" for this machine only/],
  ['an unknown security', options({ ...smtp, security: 'ssl' }), /"security"/],
  ['a Gmail user that is no address', options({ ...gmail, username: 'canary' }), /"username"/],
  ['two accounts with one name', options(resend, { ...resend, apiKey: 'other' }), /called "resend": give each a name/],
  ['a name that is too long', options({ ...resend, name: 'n'.repeat(201) }), /"name"/],
];
for (const [name, bad, says] of BAD) {
  test(`refused, without the value: ${name}`, () => {
    assert.throws(
      () => new Mailculvert(bad as any),
      (error) => {
        assert.ok(error instanceof MailculvertError, String(error));
        assert.equal(error.code, 'invalid_config');
        assert.match(error.message, says);
        assert.doesNotMatch(error.message, /canary/);
        return true;
      },
    );
  });
}

test('the name of a table cannot hold SQL', () => {
  const path = join(directory(), 'x.db');
  for (const open of [
    () => postgresStore({} as any, { table: 'a"; DROP' }),
    () => mysqlStore({} as any, { table: 'a`b' }),
    () => sqliteStore(path, { table: '1a' }),
    () => postgresStore({} as any, { table: 'a'.repeat(64) }),
  ]) {
    assert.throws(open, { code: 'invalid_config' });
  }
});

test('making one writes nothing', () => {
  const before = process.cwd();
  const path = directory();
  process.chdir(path);
  try {
    new Mailculvert({ accounts: [{ provider: 'resend', apiKey: 'k', from }] });
    assert.equal(existsSync(join(path, '.mailculvert')), false);
  } finally {
    process.chdir(before);
  }
});
