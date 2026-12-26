import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { type AddressInfo, createServer } from 'node:net';
import { after, test } from 'node:test';
import { inspect } from 'node:util';

import { type ErrorCode, Mailculvert, MailculvertError, memoryStore, type Store } from 'mailculvert';

import { brevo, BREVO_OK, closedPort, type Do, MESSAGE, recorder, resend, vendor } from './support.mts';

const failsWith =
  (code: ErrorCode, check: (error: MailculvertError) => void = () => {}) =>
  (error: unknown) => {
    assert.ok(error instanceof MailculvertError, inspect(error));
    assert.equal(error.code, code, error.message);
    check(error);
    return true;
  };
const outcomes = (from: { attempts: { account: string; outcome: string }[] }) =>
  from.attempts.map((one) => `${one.account} ${one.outcome}`);

test('a message is sent and the result says how', async () => {
  const server = await vendor(() => BREVO_OK);
  const { events, onEvent, types } = recorder();
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore(), onEvent });
  const result = await mailculvert.send({
    ...MESSAGE,
    to: ['b@example.net', 'Cees <c@example.net>'],
    bcc: 'B@EXAMPLE.net',
  });
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...result, id: '', attempts: outcomes(result) },
    {
      id: '',
      account: 'brevo',
      provider: 'brevo',
      messageId: '1@relay',
      accepted: ['b@example.net', 'c@example.net', 'B@EXAMPLE.net'],
      rejected: [],
      attempts: ['brevo accepted'],
      duplicate: false,
    },
  );
  assert.deepEqual(types(), ['sent']);
  assert.equal(events[0]!.id, result.id);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0]!.headers.connection, 'close');
});

const FAILURES: [name: string, answer: Do, outcome: string, blocks: boolean][] = [
  ['quota', { status: 402, body: '{"code":"not_enough_credits"}' }, 'quota', true],
  ['throttle', { status: 429, headers: { 'retry-after': '120' } }, 'throttled', true],
  ['auth', { status: 401 }, 'auth', true],
  ['503', { status: 503 }, 'transient', true],
  ['a redirect', { status: 307, headers: { location: 'http://127.0.0.1:1/' } }, 'transient', true],
  [
    'an unknown sender',
    { status: 400, body: '{"code":"invalid_parameter","message":"sender is not valid"}' },
    'unsuitable',
    false,
  ],
];
for (const [name, answer, outcome, blocks] of FAILURES) {
  test(`the next account takes over after ${name}`, async () => {
    const first = await vendor(() => answer);
    const second = await vendor(() => BREVO_OK);
    const { onEvent, types } = recorder();
    const accounts = [brevo(first.url, { name: 'first' }), brevo(second.url, { name: 'second' })];
    const mailculvert = new Mailculvert({ accounts, store: memoryStore(), onEvent });
    assert.deepEqual(outcomes(await mailculvert.send(MESSAGE)), [`first ${outcome}`, 'second accepted']);
    assert.deepEqual(types(), ['attempt_failed', ...(blocks ? ['account_blocked'] : []), 'sent']);
    await mailculvert.send(MESSAGE);
    assert.equal(first.requests.length, blocks ? 1 : 2, 'a blocked account is left alone');
    const [usage] = await mailculvert.usage();
    assert.equal(usage!.limits[0]!.used, 0, 'the reservation was given back');
    assert.equal(usage!.blockedUntil !== null, blocks);
    assert.equal(usage!.blockedReason.startsWith(outcome), blocks);
  });
}

test('the next account takes over when nobody listens at the first', async () => {
  const second = await vendor(() => BREVO_OK);
  const accounts = [brevo(`http://127.0.0.1:${await closedPort()}`, { name: 'first' }), brevo(second.url)];
  const result = await new Mailculvert({ accounts, store: memoryStore() }).send(MESSAGE);
  assert.deepEqual(outcomes(result), ['first transient', 'brevo accepted']);
  assert.match(result.attempts[0]!.reason, /ECONNREFUSED/);
});

for (const answer of ['lose', { status: 500 }, { status: 502 }, { status: 201, body: '<html>' }] as Do[]) {
  test(`an unclear answer sends nothing a second time: ${JSON.stringify(answer)}`, async () => {
    const [first, second] = [await vendor(() => answer), await vendor(() => BREVO_OK)];
    const { onEvent, types } = recorder();
    const accounts = [brevo(first.url), brevo(second.url, { name: 'second' })];
    const mailculvert = new Mailculvert({ accounts, store: memoryStore(), onEvent });
    await assert.rejects(
      mailculvert.send(MESSAGE),
      failsWith('unknown', (error) => assert.deepEqual(outcomes(error), ['brevo unclear'])),
    );
    assert.deepEqual([first.requests.length, second.requests.length], [1, 0]);
    assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 1, 'it may have been sent, so it counts');
    assert.deepEqual(types(), ['attempt_failed', 'failed']);
  });
}

test('an answer that does not come in time is unclear', async () => {
  const server = await vendor(() => 'hang');
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore(), timeout: 300 });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('unknown'));
  assert.equal(server.requests.length, 1);
});

test('of an answer that breaks off or never ends only the status counts', async () => {
  const cases = [
    ['HTTP/1.1 201 Created\r\nContent-Length: 99\r\n\r\n{"messageId":"<1@relay>"}', 'unclear'],
    [`HTTP/1.1 201 Created\r\n\r\n{"messageId":"<1@relay>"}${' '.repeat(300_000)}`, 'unclear'],
    ['HTTP/1.1 401 Unauthorized\r\nContent-Length: 99\r\n\r\n{', 'auth'],
    ['HTTP/1.1 201 Cre', 'unclear'],
    ['SSH-2.0-OpenSSH\r\n', 'unclear'],
  ] as const;
  for (const [text, outcome] of cases) {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end(text));
    });
    after(() => server.close());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const mailculvert = new Mailculvert({ accounts: [brevo(url)], store: memoryStore() });
    const error: unknown = await mailculvert.send(MESSAGE).catch((error: unknown) => error);
    assert.deepEqual(outcomes(error as MailculvertError), [`brevo ${outcome}`], text.slice(0, 40));
  }
});

test('Resend gets the same request again after a lost answer', async () => {
  const server = await vendor((_, index) => (index === 0 ? 'lose' : { status: 200, body: '{"id":"49a3"}' }));
  const mailculvert = new Mailculvert({ accounts: [resend(server.url)], store: memoryStore() });
  const result = await mailculvert.send(MESSAGE);
  assert.equal(result.messageId, '49a3');
  const [first, second] = server.requests;
  assert.equal(first!.headers['idempotency-key'], result.id);
  assert.deepEqual([second!.headers, second!.body], [first!.headers, first!.body]);
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 1);
});

test('a refusal of the repetition does not settle the first request', async () => {
  const answers: Do[] = [{ status: 500 }, { status: 401, body: '{"name":"missing_api_key"}' }, { status: 429 }];
  const server = await vendor((_, index) => answers[index]!);
  const mailculvert = new Mailculvert({ accounts: [resend(server.url)], store: memoryStore() });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('unknown'));
  assert.equal(server.requests.length, 3);
});

test('a short block does not reach the caller', async () => {
  const server = await vendor((_, index) =>
    index === 0 ? { status: 429, headers: { 'retry-after': '1' } } : BREVO_OK,
  );
  const started = Date.now();
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  assert.deepEqual(outcomes(await mailculvert.send(MESSAGE)), ['brevo throttled', 'brevo accepted']);
  assert.ok(Date.now() - started >= 1000);
});

test('failures in a row make the block longer, and an acceptance ends the row', async () => {
  const answers: Do[] = [{ status: 429 }, { status: 429 }, BREVO_OK, { status: 429 }, BREVO_OK];
  const times: number[] = [];
  const server = await vendor((_, index) => (times.push(Date.now()), answers[index]!));
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  await mailculvert.send(MESSAGE);
  await mailculvert.send(MESSAGE);
  const pauses = times.slice(1).map((time, i) => Math.floor((time - times[i]!) / 1000));
  assert.deepEqual(pauses, [1, 2, 0, 1]);
});

test('a block that is too long to wait for is told with its end', async () => {
  const server = await vendor(() => ({ status: 401 }));
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      mailculvert.send(MESSAGE),
      failsWith('unavailable', ({ retryAt }) => assert.ok(Math.abs(retryAt!.getTime() - Date.now() - 600_000) < 5000)),
    );
  }
  assert.equal(server.requests.length, 1);
});

test('a block is not waited for when too little time is left after it', async () => {
  const server = await vendor(async (_, index) => {
    if (index === 0) return { status: 429, headers: { 'retry-after': '1' } };
    await new Promise((resolve) => setTimeout(resolve, 300));
    return BREVO_OK;
  });
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore(), timeout: 1200 });
  await assert.rejects(
    mailculvert.send(MESSAGE),
    failsWith('unavailable', ({ retryAt }) => assert.ok(Math.abs(retryAt!.getTime() - Date.now() - 1000) < 200)),
  );
  assert.equal(server.requests.length, 1);
});

test('an account gets no message when too little time is left', async () => {
  const slow = await vendor(async () => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { status: 401 };
  });
  const second = await vendor(() => BREVO_OK);
  const accounts = [brevo(slow.url), brevo(second.url, { name: 'second' })];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore(), timeout: 1000 });
  await assert.rejects(
    mailculvert.send(MESSAGE),
    failsWith('unavailable', ({ message, retryAt }) => {
      assert.match(message, /second: not tried, the time was over/);
      assert.ok(Math.abs(retryAt!.getTime() - Date.now()) < 200);
    }),
  );
  assert.equal(second.requests.length, 0);
  const [, usage] = await mailculvert.usage();
  assert.deepEqual([usage!.limits[0]!.used, usage!.blockedUntil], [0, null]);
  assert.equal((await mailculvert.send(MESSAGE)).account, 'second');
});

test('a reservation is given back when the store took the time for the hand-over', async () => {
  const server = await vendor(() => BREVO_OK);
  const inner = memoryStore();
  const store: Store = {
    load: inner.load,
    save: async (...all) => {
      const isSaved = await inner.save(...all);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return isSaved;
    },
  };
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 500 });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('unavailable'));
  assert.equal(server.requests.length, 0);
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 0);
});

test('a limit that is reached sends nothing and tells when to come back', async () => {
  const server = await vendor(() => BREVO_OK);
  const accounts = [brevo(server.url, { limits: [{ max: 3, per: '24h' }] })];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore() });
  await mailculvert.send({ ...MESSAGE, to: ['a@example.net', 'b@example.net'] });
  await assert.rejects(
    mailculvert.send({ ...MESSAGE, to: ['a@example.net', 'b@example.net'] }),
    failsWith('quota_exhausted', ({ retryAt }) => {
      const hours = (retryAt!.getTime() - Date.now()) / 3_600_000;
      assert.ok(hours > 24 && hours <= 24.25, String(hours));
    }),
  );
  await mailculvert.send(MESSAGE);
  assert.equal(server.requests.length, 2);
  const [{ limits }] = (await mailculvert.usage()) as [Awaited<ReturnType<Mailculvert['usage']>>[number]];
  assert.deepEqual(
    { ...limits[0], resetsAt: null },
    { max: 3, per: '24h', count: 'recipients', used: 3, remaining: 0, resetsAt: null },
  );
});

test('a vendor whose allowance is used up counts as a limit', async () => {
  const server = await vendor(() => ({ status: 402, body: '{"code":"not_enough_credits"}' }));
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  for (let i = 0; i < 2; i++) await assert.rejects(mailculvert.send(MESSAGE), failsWith('quota_exhausted'));
  assert.equal(server.requests.length, 1);
});

test('no account can send it: rejected, whatever the reasons', async () => {
  const server = await vendor(() => ({ status: 400, body: '{"code":"new_code"}' }));
  const accounts = [
    brevo(server.url),
    brevo(server.url, { name: 'small', limits: [{ max: 1, per: 'day' }] }),
    { provider: 'mailersend', apiKey: 'k', from: 'a@example.com', baseUrl: server.url } as const,
  ];
  const to = Array.from({ length: 11 }, (_, i) => `r${i}@example.net`);
  await assert.rejects(
    new Mailculvert({ accounts, store: memoryStore() }).send({ ...MESSAGE, to }),
    failsWith('rejected', (error) => {
      assert.deepEqual(outcomes(error), ['brevo unsuitable', 'small unsuitable', 'mailersend unsuitable']);
      assert.equal(error.retryAt, undefined);
    }),
  );
  assert.equal(server.requests.length, 1);
});

test('a message that is wrong for everybody stops at once', async () => {
  const [first, second] = [
    await vendor(() => ({ status: 400, body: '{"code":"missing_parameter"}' })),
    await vendor(() => BREVO_OK),
  ];
  const mailculvert = new Mailculvert({
    accounts: [brevo(first.url), brevo(second.url, { name: 'second' })],
    store: memoryStore(),
  });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('rejected'));
  assert.equal(second.requests.length, 0);
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 0);
});

test('a field of an attachment with a wrong type is a mistake in the message', async () => {
  const mailculvert = new Mailculvert({ accounts: [brevo('http://127.0.0.1:1')], store: memoryStore() });
  for (const field of ['filename', 'content', 'contentType', 'contentId']) {
    for (const value of [null, 5, {}, ['a']]) {
      const attachments: any = [{ filename: 'a.txt', content: 'x', [field]: value }];
      await assert.rejects(mailculvert.send({ ...MESSAGE, attachments }), failsWith('invalid_message'));
    }
  }
});

test('from and accounts choose who may send', async () => {
  const server = await vendor(() => BREVO_OK);
  const accounts = [
    brevo(server.url, { name: 'shop' }),
    brevo(server.url, { name: 'all', from: 'x@example.org', senders: ['@Example.COM', 'one@example.net'] }),
  ];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore() });
  const used = async (more: object) => (await mailculvert.send({ ...MESSAGE, ...more })).account;
  assert.equal(await used({}), 'shop');
  assert.equal(await used({ from: 'Shop@example.com' }), 'all', 'the part before the @ keeps its case');
  assert.equal(await used({ from: 'shop@EXAMPLE.com' }), 'shop');
  assert.equal(await used({ from: 'News <one@example.net>' }), 'all');
  assert.equal(JSON.parse(server.requests.at(-1)!.body).sender.name, 'News');
  assert.equal(await used({ accounts: ['all'] }), 'all');
  for (const wrong of [
    { from: 'a@sub.example.com' },
    { accounts: ['none'] },
    { accounts: ['shop'], from: 'one@example.net' },
  ]) {
    await assert.rejects(used(wrong), failsWith('invalid_message'));
  }
});

test('round robin shares by weight', async () => {
  const server = await vendor(() => BREVO_OK);
  const accounts = [brevo(server.url, { name: 'a' }), brevo(server.url, { name: 'b', weight: 2 })];
  const mailculvert = new Mailculvert({ accounts, store: memoryStore(), strategy: 'round_robin' });
  const used: string[] = [];
  for (let i = 0; i < 9; i++) used.push((await mailculvert.send(MESSAGE)).account);
  assert.equal(used.filter((name) => name === 'b').length, 6, used.join(''));
});

// Giving up -----------------------------------------------------------------------------

test('a signal ends a call with its own reason while nothing was handed over', async () => {
  const server = await vendor(() => ({ status: 429, headers: { 'retry-after': '20' } }));
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  const reason = new Error('no longer needed');
  await assert.rejects(mailculvert.send(MESSAGE, { signal: AbortSignal.abort(reason) }), reason);
  assert.equal(server.requests.length, 0);
  const controller = new AbortController();
  setTimeout(() => controller.abort(reason), 200);
  await assert.rejects(mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' }, { signal: controller.signal }), reason);
  assert.equal(server.requests.length, 1);
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 0);
});

test('a signal after the hand-over leaves the outcome unknown', async () => {
  const controller = new AbortController();
  const server = await vendor(() => (controller.abort(), 'hang'));
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  await assert.rejects(mailculvert.send(MESSAGE, { signal: controller.signal }), failsWith('unknown'));
  assert.equal((await mailculvert.usage())[0]!.limits[0]!.used, 1);
});

// Store trouble -------------------------------------------------------------------------

/** Fails from the moment that `isBroken` says so. */
function breaking(isBroken: () => boolean): Store {
  const inner = memoryStore();
  const check = () => {
    if (isBroken()) throw new Error('disk on fire, key xkeysib-Canary123');
  };
  return {
    load: async (key) => (check(), inner.load(key)),
    save: async (...all) => (check(), inner.save(...all)),
  };
}

test('without the store nothing is sent', async () => {
  const server = await vendor(() => BREVO_OK);
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: breaking(() => true) });
  for (const message of [MESSAGE, { ...MESSAGE, idempotencyKey: 'k' }]) {
    await assert.rejects(
      mailculvert.send(message),
      failsWith('store', (error) => assert.match(error.message, /disk on fire, key \*\*\*$/)),
    );
  }
  await assert.rejects(mailculvert.usage(), failsWith('store'));
  assert.equal(server.requests.length, 0);
});

test('an error of the store does not show what a driver puts into its own', async () => {
  const statement = 'UPDATE t SET value = {"accepted":["other@example.net"]}';
  const store: Store = {
    load: async () => null,
    save: async () => {
      throw Object.assign(new Error(`Failed query: ${statement}`), { sql: statement });
    },
  };
  const { events, onEvent } = recorder();
  const mailculvert = new Mailculvert({ accounts: [brevo('http://127.0.0.1:1')], store, onEvent });
  const error: unknown = await mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' }).catch((error: unknown) => error);
  failsWith('store', ({ message }) => assert.match(message, /Failed query: .*<address>/))(error);
  assert.doesNotMatch(inspect([error, events], { depth: 9 }), /other@example/);
});

test('a store that never answers ends the call in time', async () => {
  const store: Store = { load: () => new Promise(() => {}), save: async () => true };
  const server = await vendor(() => BREVO_OK);
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 200 });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('store'));
  assert.equal(server.requests.length, 0);
});

test('a store that is always slower than others ends the call in time', async () => {
  const server = await vendor(() => BREVO_OK);
  const store: Store = { load: async () => null, save: async () => false };
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 200 });
  await assert.rejects(mailculvert.send(MESSAGE), failsWith('store'));
  assert.equal(server.requests.length, 0);
});

test('success stays success when the store fails afterwards', async () => {
  let isBroken = false;
  const server = await vendor(() => ((isBroken = true), BREVO_OK));
  const { onEvent, types } = recorder();
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: breaking(() => isBroken), onEvent });
  const result = await mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' });
  assert.equal(result.messageId, '1@relay');
  assert.deepEqual(types(), ['sent', 'store_error']);
});

test('documents that this version does not know are an error and no new start', async () => {
  const server = await vendor(() => BREVO_OK);
  for (const text of [
    '{"v":2}',
    'x',
    'null',
    '[]',
    '{"v":1}',
    '{"v":1,"q":[[1]],"d":[],"blockedUntil":0,"blockedReason":"","failures":0}',
  ]) {
    const store = memoryStore();
    await store.save('account/brevo', text, 0);
    await assert.rejects(
      new Mailculvert({ accounts: [brevo(server.url)], store }).send(MESSAGE),
      failsWith('store'),
      text,
    );
    assert.equal((await store.load('account/brevo'))!.value, text);
  }
  assert.equal(server.requests.length, 0);
});

// Idempotency ---------------------------------------------------------------------------

test('a stored key that cannot be read sends nothing', async () => {
  const server = await vendor(() => BREVO_OK);
  const hash = createHash('sha256').update('k').digest('hex');
  for (const entry of [null, {}, { state: 'held', at: Date.now(), fingerprint: '' }]) {
    const store = memoryStore();
    await store.save(`keys/${hash[0]}`, JSON.stringify({ v: 1, keys: { [hash]: entry } }), 0);
    const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store });
    await assert.rejects(mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' }), failsWith('store'));
  }
  assert.equal(server.requests.length, 0);
});

test('a key sends once, also after a restart, and gives the first result', async () => {
  const server = await vendor(() => BREVO_OK);
  const store = memoryStore();
  const start = () => new Mailculvert({ accounts: [brevo(server.url)], store });
  const message = { ...MESSAGE, idempotencyKey: 'order-1' };
  const first = await start().send(message);
  const second = await start().send(message);
  assert.deepEqual(second, { ...first, duplicate: true });
  assert.equal(server.requests.length, 1);
  await assert.rejects(start().send({ ...message, text: 'other' }), failsWith('idempotency_conflict'));
  const keys = await Promise.all([...'0123456789abcdef'].map((digit) => store.load(`keys/${digit}`)));
  assert.ok(!JSON.stringify(keys).includes('order-1'));
});

for (const [name, afterwards, first] of [
  ['the connection breaks', () => Promise.reject(new Error('connection lost')), 'store'],
  ['the store says that it did not save', async () => false, 'sent'],
] as const) {
  test(`a claim that counted does not stand in the way of its key: ${name}`, async () => {
    const server = await vendor(() => BREVO_OK);
    const inner = memoryStore();
    let isFirst = true;
    const store: Store = {
      load: inner.load,
      save: async (key, ...all) => {
        const isSaved = await inner.save(key, ...all);
        if (!isFirst || !key.startsWith('keys/')) return isSaved;
        isFirst = false;
        return afterwards();
      },
    };
    const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store });
    const message = { ...MESSAGE, idempotencyKey: 'k' };
    if (first === 'store') await assert.rejects(mailculvert.send(message), failsWith('store'));
    else assert.equal((await mailculvert.send(message)).duplicate, false);
    assert.equal((await mailculvert.send(message)).duplicate, first === 'sent');
    assert.equal(server.requests.length, 1);
  });
}

test('a claim that is saved too late does not stand in the way of the key', async () => {
  const server = await vendor(() => BREVO_OK);
  const inner = memoryStore();
  let late: (() => Promise<boolean>) | undefined;
  const store: Store = {
    load: inner.load,
    save: (key, value, version) => {
      if (late) return inner.save(key, value, version);
      late = () => inner.save(key, value, version);
      return new Promise(() => {});
    },
  };
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 300 });
  const message = { ...MESSAGE, idempotencyKey: 'k' };
  await assert.rejects(mailculvert.send(message), failsWith('store'));
  assert.equal(await late!(), false);
  assert.equal((await mailculvert.send(message)).duplicate, false);
});

test('calls that never had their turn at the store are late, and the store did not fail', async () => {
  const server = await vendor(() => BREVO_OK);
  const inner = memoryStore();
  const slowly = () => new Promise((resolve) => setTimeout(resolve, 60));
  const store: Store = {
    load: (key) => slowly().then(() => inner.load(key)),
    save: (key, value, version) => slowly().then(() => inner.save(key, value, version)),
  };
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 500 });
  const all = await Promise.allSettled(Array.from({ length: 20 }, () => mailculvert.send(MESSAGE)));
  assert.ok(all.some((one) => one.status === 'fulfilled'));
  const last = all.at(-1)!;
  assert.ok(last.status === 'rejected' && failsWith('unavailable')(last.reason) && last.reason.retryAt);
});

test('an error of the store tells what was tried before', async () => {
  const first = await vendor(() => ({ status: 401, body: '{}' }));
  const inner = memoryStore();
  const store: Store = {
    load: async (key) => {
      if (key === 'account/second') throw new Error('gone');
      return inner.load(key);
    },
    save: inner.save,
  };
  const accounts = [brevo(first.url, { name: 'first' }), brevo(first.url, { name: 'second' })];
  await assert.rejects(new Mailculvert({ accounts, store }).send(MESSAGE), (error: MailculvertError) => {
    assert.deepEqual([error.code, error.attempts.map((one) => one.account)], ['store', ['first']]);
    return true;
  });
});

test('a claim that fails leaves the entry of another call alone', async () => {
  const server = await vendor(() => 'hang');
  const inner = memoryStore();
  const message = { ...MESSAGE, idempotencyKey: 'k' };
  const other = new Mailculvert({ accounts: [brevo(server.url)], store: inner, timeout: 1000 }).send(message);
  other.catch(() => {});
  while (server.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  let isFirst = true;
  const store: Store = {
    load: async (key) => {
      if (isFirst) throw ((isFirst = false), new Error('connection lost'));
      return inner.load(key);
    },
    save: inner.save,
  };
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store });
  await assert.rejects(mailculvert.send(message), failsWith('store'));
  await assert.rejects(mailculvert.send(message), failsWith('in_progress'));
  await assert.rejects(other, failsWith('unknown'));
  assert.equal(server.requests.length, 1);
});

test('of several calls with one key at once only one sends', async () => {
  const server = await vendor(async () => (await new Promise((resolve) => setTimeout(resolve, 100)), BREVO_OK));
  const store = memoryStore();
  const calls = Array.from({ length: 5 }, () =>
    new Mailculvert({ accounts: [brevo(server.url)], store }).send({ ...MESSAGE, idempotencyKey: 'k' }),
  );
  const results = await Promise.allSettled(calls);
  assert.equal(results.filter((one) => one.status === 'fulfilled').length, 1);
  for (const one of results) if (one.status === 'rejected') failsWith('in_progress')(one.reason);
  assert.equal(server.requests.length, 1);
});

test('a key stays unknown after an unclear answer', async () => {
  const server = await vendor(() => 'lose');
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  for (let i = 0; i < 2; i++)
    await assert.rejects(mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' }), failsWith('unknown'));
  assert.equal(server.requests.length, 1);
});

test('a definite failure frees the key, also for other content', async () => {
  const server = await vendor((_, index) =>
    index === 0 ? { status: 400, body: '{"code":"missing_parameter"}' } : BREVO_OK,
  );
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore() });
  await assert.rejects(mailculvert.send({ ...MESSAGE, idempotencyKey: 'k' }), failsWith('rejected'));
  assert.equal((await mailculvert.send({ ...MESSAGE, text: 'better', idempotencyKey: 'k' })).duplicate, false);
});

test('a key whose process died in the middle is unknown, and free after a day', async () => {
  const server = await vendor(() => 'lose');
  const store = memoryStore();
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store, timeout: 1000 });
  const message = { ...MESSAGE, idempotencyKey: 'k' };
  await assert.rejects(mailculvert.send(message), failsWith('unknown'));
  const shard = 'keys/8'; // SHA-256 of `k` begins with 8.
  const change = async (state: string, age: number) => {
    const { value, version } = (await store.load(shard))!;
    const document = JSON.parse(value);
    for (const entry of Object.values(document.keys) as any[]) Object.assign(entry, { state, at: Date.now() - age });
    assert.ok(await store.save(shard, JSON.stringify(document), version));
  };
  await change('sending', 1900);
  await assert.rejects(mailculvert.send(message), failsWith('in_progress'));
  await change('sending', 2100);
  await assert.rejects(mailculvert.send(message), failsWith('unknown'));
  await assert.rejects(mailculvert.send(message), failsWith('unknown'));
  assert.equal(server.requests.length, 1);
  await change('unknown', 86_400_001);
  await assert.rejects(mailculvert.send(message), failsWith('unknown'));
  assert.equal(server.requests.length, 2, 'it was sent again');
});

// What is shown -------------------------------------------------------------------------

test('no text shows credentials or recipients', async () => {
  const echo = (request: { body: string; headers: object }): Do => ({
    status: 401,
    body: JSON.stringify({
      code: 'unauthorized',
      message: `key  xkeysib-CANARY123\n of ${request.body} ${'x'.repeat(500)}`,
    }),
  });
  const server = await vendor(echo);
  const { events, onEvent } = recorder();
  const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore(), onEvent });
  const error = await mailculvert
    .send({ ...MESSAGE, subject: 'canary-subject' })
    .catch((error: MailculvertError) => error);
  const shown = inspect([error, events, mailculvert, await mailculvert.usage(), await mailculvert.verify()], {
    depth: 9,
  });
  assert.doesNotMatch(shown, /canary123|b@example\.net/i);
  const { reason } = (error as MailculvertError).attempts[0]!;
  assert.match(reason, /^HTTP 401 unauthorized: key \*\*\* of \{/);
  assert.match(reason, /<address>/);
  assert.equal(reason.length, 300);
});

test('an event handler that fails changes nothing', async () => {
  const server = await vendor(() => BREVO_OK);
  for (const onEvent of [() => assert.fail('sync'), async () => assert.fail('async')]) {
    const mailculvert = new Mailculvert({ accounts: [brevo(server.url)], store: memoryStore(), onEvent });
    await mailculvert.send(MESSAGE);
  }
});

test('verify signs in, sends nothing and changes nothing', async () => {
  const good = await vendor(() => ({ status: 200, body: '{"plan":[]}' }));
  const bad = await vendor(() => ({ status: 401, body: '{"code":"unauthorized","message":"Key not found"}' }));
  const store = memoryStore();
  const accounts = [
    brevo(good.url, { name: 'good' }),
    brevo(bad.url, { name: 'bad' }),
    brevo(`http://127.0.0.1:${await closedPort()}`, { name: 'gone' }),
  ];
  const results = await new Mailculvert({ accounts, store }).verify();
  assert.deepEqual(results.slice(0, 2), [
    { account: 'good', ok: true, reason: '' },
    { account: 'bad', ok: false, reason: 'HTTP 401 Key not found' },
  ]);
  assert.match(results[2]!.reason, /ECONNREFUSED/);
  assert.deepEqual(
    good.requests.map((one) => `${one.method} ${one.url}`),
    ['GET /v3/account'],
  );
  assert.equal(await store.load('account/bad'), null);
});
