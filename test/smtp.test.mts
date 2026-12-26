import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

import { type ErrorCode, Mailculvert, MailculvertError, memoryStore } from 'mailculvert';

import { sendSmtp } from '../dist/smtp.js';
import { brevo, BREVO_OK, certificate, mailServer, MESSAGE, recorder, type Say, smtp, vendor } from './support.mts';

const failsWith =
  (code: ErrorCode, reason = /./) =>
  (error: unknown) => {
    assert.ok(error instanceof MailculvertError, String(error));
    assert.equal(error.code, code, error.message);
    assert.match(error.message, reason);
    return true;
  };
/** Repeats `say` for commands that begin like this. */
const when = (start: string, say: Say) => (command: string) => (command.startsWith(start) ? say : undefined);
const plain = `AUTH PLAIN ${Buffer.from('\0user\0canary-password').toString('base64')}`;
const alone = (port: number, more: object = {}) =>
  new Mailculvert({ accounts: [smtp(port, more)], store: memoryStore(), timeout: 1500 });

/** With a second account over HTTP, which must get the message or must not. */
async function withSecond(port: number, more: object = {}) {
  const second = await vendor(() => BREVO_OK);
  const accounts = [smtp(port, { name: 'first', ...more }), brevo(second.url, { name: 'second' })];
  return { second, mailculvert: new Mailculvert({ accounts, store: memoryStore(), timeout: 3000 }) };
}

const localhost = certificate('localhost');
setDefaultCACertificates([...getCACertificates('default'), localhost.cert, certificate('other.example').cert]);

test('the whole conversation, and what the message holds', async () => {
  const server = await mailServer();
  const result = await alone(server.port).send({
    ...MESSAGE,
    to: ['b@example.net', 'c@example.net'],
    bcc: 'hidden@example.net',
  });
  await server.quit;
  const [ehlo, auth, mail, ...rest] = server.commands;
  assert.deepEqual([ehlo, auth], ['EHLO [127.0.0.1]', plain]);
  assert.match(mail!, /^MAIL FROM:<shop@example\.com> SIZE=\d+$/);
  assert.equal(Number(mail!.split('=')[1]), server.bodies[0]!.length);
  assert.deepEqual(rest, [
    'RCPT TO:<b@example.net>',
    'RCPT TO:<c@example.net>',
    'RCPT TO:<hidden@example.net>',
    'DATA',
    'DOT',
    'QUIT',
  ]);
  assert.match(server.bodies[0]!, new RegExp(`\r\nMessage-ID: <${result.id}@example.com>\r\n`));
  assert.doesNotMatch(server.bodies[0]!, /hidden/);
  assert.deepEqual([result.account, result.messageId, result.rejected], ['smtp:user@127.0.0.1', undefined, []]);
});

test('an empty greeting hides no extension', async () => {
  const server = await mailServer({ script: when('EHLO', '250-\r\n250 AUTH PLAIN') });
  await alone(server.port).send(MESSAGE);
  assert.equal(server.commands[1], plain);
});

test('AUTH LOGIN is used when PLAIN is not offered, and no sign-in without a user', async () => {
  const server = await mailServer({ extensions: ['AUTH LOGIN'] });
  await alone(server.port).send(MESSAGE);
  assert.deepEqual(server.commands.slice(1, 5), [
    'AUTH LOGIN',
    'dXNlcg==',
    'Y2FuYXJ5LXBhc3N3b3Jk',
    'MAIL FROM:<shop@example.com>',
  ]);
  const open = await mailServer({ extensions: [] });
  await alone(open.port, { username: undefined, password: undefined }).send(MESSAGE);
  assert.ok(!open.commands.some((command) => command.startsWith('AUTH')));
});

test('dots at the begin of a line are doubled', async () => {
  const server = await mailServer();
  const envelope = { from: 'a@example.com', recipients: ['b@example.net'], mime: '.a\r\n\r\n.\r\n..\r\nb.\r\n' };
  const account = { host: '127.0.0.1', port: server.port, security: 'none' } as const;
  assert.equal((await sendSmtp('smtp', account, envelope, new AbortController().signal)).outcome, 'accepted');
  assert.deepEqual(server.bodies, ['..a\r\n\r\n..\r\n...\r\nb.\r\n']);
});

test('one refused recipient does not stop the others', async () => {
  const server = await mailServer({ script: when('RCPT TO:<x', '550 5.1.1 <x@example.net> does not exist') });
  const result = await alone(server.port).send({ ...MESSAGE, to: ['b@example.net', 'x@example.net'] });
  assert.deepEqual(result.accepted, ['b@example.net']);
  assert.deepEqual(result.rejected, [{ address: 'x@example.net', reason: '550 5.1.1 <address> does not exist' }]);
  assert.equal(server.bodies.length, 1);
});

const REFUSALS: [name: string, start: string, say: string, code: ErrorCode | 'second', reset: boolean][] = [
  ['every recipient refused', 'RCPT', '550 5.1.1 no', 'rejected', true],
  ['every recipient refused because of the sender', 'RCPT', '553 5.7.1 not yours', 'second', true],
  ['one recipient later', 'RCPT TO:<c', '450 4.2.1 later', 'second', true],
  ['too many recipients', 'RCPT TO:<c', '550 5.5.3 too many', 'second', true],
  ['the daily limit at a recipient', 'RCPT TO:<c', '550 5.4.5 limit', 'second', true],
  ['a wrong password', 'AUTH', '535-5.7.8 wrong\r\n535 5.7.8 password', 'second', false],
  ['a refused sender', 'MAIL', '550 5.7.1 not yours', 'second', false],
  ['a refused message', 'DOT', '554 5.7.1 looks bad', 'second', false],
  ['a temporary problem at the end', 'DOT', '451 4.3.0 later', 'second', false],
  ['a greeting that refuses', 'GREETING', '554 no', 'second', false],
  ['a server that closes before the message', 'DATA', 'close', 'second', false],
  ['a server that says nonsense', 'MAIL', 'hello', 'second', false],
  ['a reply whose codes differ', 'MAIL', '250-a\r\n550 b', 'second', false],
  ['a reply line without an end', 'MAIL', `250 ${'x'.repeat(5000)}`, 'second', false],
  ['a reply without an end', 'MAIL', '250-x\r\n'.repeat(20_000), 'second', false],
  ['another success code than the one that belongs here', 'DATA', '250 what', 'second', false],
];
for (const [name, start, say, expected, reset] of REFUSALS) {
  test(`nobody gets the message twice or never: ${name}`, async () => {
    const server = await mailServer({ script: when(start, say) });
    const { second, mailculvert } = await withSecond(server.port);
    const message = { ...MESSAGE, to: ['b@example.net', 'c@example.net'] };
    if (expected === 'second') assert.equal((await mailculvert.send(message)).account, 'second');
    else await assert.rejects(mailculvert.send(message), failsWith(expected));
    assert.equal(second.requests.length, expected === 'second' ? 1 : 0);
    assert.equal(server.bodies.length, start === 'DOT' ? 1 : 0);
    assert.equal(server.commands.includes('RSET'), reset);
    assert.equal((await mailculvert.usage())[0]!.blockedReason.includes('canary'), false);
  });
}

test('a recipient that is refused for now does not stop the account', async () => {
  const server = await mailServer({ script: when('RCPT TO:<typo', '450 4.1.2 Domain not found') });
  const { onEvent, types } = recorder();
  const accounts = [smtp(server.port, { limits: [{ max: 9, per: 'day' }] })];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore(), onEvent });
  await assert.rejects(mailculvert.send({ ...MESSAGE, to: ['typo@example.net', 'b@example.net'] }), (error) => {
    failsWith('unavailable', /deferred: 450 4\.1\.2 Domain not found/)(error);
    const { attempts, retryAt } = error as MailculvertError;
    assert.deepEqual(
      attempts.map((one) => one.outcome),
      ['deferred'],
    );
    assert.ok(Math.abs(retryAt!.getTime() - Date.now() - 300_000) < 5000);
    return true;
  });
  assert.deepEqual(types(), ['attempt_failed', 'failed']);
  const [usage] = await mailculvert.usage();
  assert.deepEqual([usage!.blockedUntil, usage!.limits[0]!.used], [null, 0]);
  assert.deepEqual((await mailculvert.send(MESSAGE)).accepted, ['b@example.net']);
});

test('an account that refused a recipient for now is not asked again while another one is waited for', async () => {
  const server = await mailServer({ script: when('RCPT', '451 4.7.1 Greylisted') });
  const second = await vendor((_, index) =>
    index === 0 ? { status: 429, headers: { 'retry-after': '1' } } : BREVO_OK,
  );
  const accounts = [smtp(server.port), brevo(second.url)];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore() });
  assert.equal((await mailculvert.send(MESSAGE)).account, 'brevo');
  assert.equal(server.commands.filter((command) => command.startsWith('MAIL')).length, 1);
});

test('a signal ends the wait although an account has refused a recipient for now', async () => {
  const server = await mailServer({ script: when('RCPT', '451 4.7.1 Greylisted') });
  const second = await vendor(() => ({ status: 429, headers: { 'retry-after': '20' } }));
  const mailculvert = new Mailculvert({ accounts: [smtp(server.port), brevo(second.url)], store: memoryStore() });
  const reason = new Error('no longer needed');
  const controller = new AbortController();
  setTimeout(() => controller.abort(reason), 300);
  await assert.rejects(mailculvert.send(MESSAGE, { signal: controller.signal }), reason);
});

test('why a server breaks off in the middle of a message is not lost', async () => {
  const server = await mailServer({
    extensions: [],
    script: when('DATA', { last: '354 go\r\n552 5.3.4 Message too big' }),
  });
  const accounts = [smtp(server.port, { username: undefined, password: undefined })];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore() });
  const attachments = [{ filename: 'a', content: new Uint8Array(20_000_000) }];
  await assert.rejects(
    mailculvert.send({ ...MESSAGE, attachments }),
    failsWith('rejected', /552 5\.3\.4 Message too big/),
  );
  assert.equal((await mailculvert.usage())[0]!.blockedUntil, null);
});

test('an account that hangs until the time is over makes room for the next one', async () => {
  const server = await mailServer({ script: when('GREETING', 'hang') });
  const second = await vendor(() => BREVO_OK);
  const accounts = [
    smtp(server.port, { name: 'first', limits: [{ max: 9, per: 'day' }] }),
    brevo(second.url, { name: 'second' }),
  ];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore(), timeout: 300 });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('unavailable'));
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 0);
  assert.equal((await mailculvert.send(MESSAGE)).account, 'second');
});

for (const [name, say] of [
  ['the connection ends', 'close'],
  ['no reply comes', 'hang'],
  ['the reply is nonsense', 'hello'],
  ['a reply asks for more', '354 more'],
] as const) {
  test(`after the final dot nothing is sent again: ${name}`, async () => {
    const server = await mailServer({ script: when('DOT', say) });
    const { second, mailculvert } = await withSecond(server.port);
    await assert.rejects(mailculvert.send(MESSAGE), failsWith('unknown'));
    assert.deepEqual([server.bodies.length, second.requests.length], [1, 0]);
    assert.equal((await mailculvert.usage())[0]!.limits.length, 0);
  });
}

test('a goodbye that fails changes nothing', async () => {
  for (const say of ['close', 'hang', '500 no'] as const) {
    const server = await mailServer({ script: when('QUIT', say) });
    assert.deepEqual((await alone(server.port).send(MESSAGE)).accepted, ['b@example.net']);
  }
});

test('a message over the limit of the server goes to another account', async () => {
  const server = await mailServer({ extensions: ['SIZE 100'] });
  const { mailculvert } = await withSecond(server.port, { username: undefined, password: undefined });
  const result = await mailculvert.send(MESSAGE);
  assert.deepEqual([result.account, result.attempts[0]!.outcome], ['second', 'unsuitable']);
  assert.ok(!server.commands.some((command) => command.startsWith('MAIL')));
});

test('a server without a way to sign in gets no message', async () => {
  const server = await mailServer({ extensions: ['AUTH CRAM-MD5'] });
  await assert.rejects(alone(server.port).send(MESSAGE), failsWith('unavailable', /auth: the server offers neither/));
  await server.quit;
  assert.deepEqual(server.commands, ['EHLO [127.0.0.1]', 'QUIT']);
});

// TLS -----------------------------------------------------------------------------------

test('TLS from the start, and STARTTLS', async () => {
  for (const security of ['tls', 'starttls'] as const) {
    const server = await mailServer({ security, certificate: localhost });
    await alone(server.port, { security, host: 'localhost' }).send(MESSAGE);
    const expected =
      security === 'tls' ? ['EHLO [127.0.0.1]', plain] : ['EHLO [127.0.0.1]', 'STARTTLS', 'EHLO [127.0.0.1]', plain];
    assert.deepEqual(server.commands.slice(0, expected.length), expected);
    assert.equal(server.bodies.length, 1);
    await alone(server.port, { security }).send(MESSAGE); // An address in the certificate.
  }
});

test('a wrong certificate gets neither the password nor the message', async () => {
  const [stranger, unknown] = [certificate('other.example'), certificate('localhost')];
  setDefaultCACertificates([...getCACertificates('default'), stranger.cert]);
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    for (const security of ['tls', 'starttls'] as const) {
      for (const [bad, reason] of [
        [stranger, /altnames/i],
        [unknown, /self-signed/i],
      ] as const) {
        const server = await mailServer({ security, certificate: bad });
        await assert.rejects(
          alone(server.port, { security, host: 'localhost' }).send(MESSAGE),
          failsWith('unavailable', reason),
        );
        assert.ok(!server.commands.some((command) => /^(?:AUTH|MAIL)/.test(command)), server.commands.join());
      }
    }
    for (const bad of [stranger, unknown]) {
      const server = await vendor(() => BREVO_OK, bad);
      const accounts = [brevo(server.url.replace('127.0.0.1', 'localhost'))];
      await assert.rejects(
        new Mailculvert({ accounts, store: memoryStore(), timeout: 1000 }).send(MESSAGE),
        failsWith('unavailable'),
      );
      assert.equal(server.requests.length, 0);
    }
  } finally {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  }
  const good = await vendor(() => BREVO_OK, localhost);
  const accounts = [brevo(good.url.replace('127.0.0.1', 'localhost'))];
  await new Mailculvert({ accounts, store: memoryStore() }).send(MESSAGE);
});

test('without STARTTLS, or with text injected behind it, nothing is sent', async () => {
  const without = await mailServer({ security: 'none' });
  await assert.rejects(
    alone(without.port, { security: 'starttls' }).send(MESSAGE),
    failsWith('unavailable', /does not offer STARTTLS/),
  );
  assert.ok(without.commands.every((command) => /^(?:EHLO|QUIT)/.test(command)));
  const injected = await mailServer({
    security: 'starttls',
    certificate: localhost,
    script: when('STARTTLS', '220 go\r\n250 injected'),
  });
  await assert.rejects(
    alone(injected.port, { security: 'starttls' }).send(MESSAGE),
    failsWith('unavailable', /text after STARTTLS/),
  );
  assert.ok(!injected.commands.some((command) => command.startsWith('AUTH')));
});

test('verify signs in and says goodbye', async () => {
  const good = await mailServer();
  const bad = await mailServer({ script: when('AUTH', '535 5.7.8 canary-password is wrong') });
  assert.deepEqual(await alone(good.port, { name: 'a' }).verify(), [{ account: 'a', ok: true, reason: '' }]);
  assert.deepEqual(await alone(bad.port, { name: 'a' }).verify(), [
    { account: 'a', ok: false, reason: '535 5.7.8 *** is wrong' },
  ]);
  await good.quit;
  assert.deepEqual(good.commands, ['EHLO [127.0.0.1]', plain, 'QUIT']);
});
