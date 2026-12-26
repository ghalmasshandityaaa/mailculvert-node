/** Several real processes on one store. */

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Mailculvert } from 'mailculvert';

import { open, type Place, shared } from './databases.mts';
import { brevo, BREVO_OK, directory, MESSAGE, vendor } from './support.mts';
import type { Work } from './worker.mts';

const worker = fileURLToPath(new URL('worker.mts', import.meta.url));

function start(work: Work): { child: ChildProcess; outcomes: Promise<string[]> } {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', worker, JSON.stringify(work)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  return { child, outcomes: once(child, 'close').then(() => JSON.parse(output || '[]')) };
}

async function usedIn(place: Place): Promise<number> {
  const { store, close } = open(place);
  const [usage] = await new Mailculvert({ accounts: [brevo('http://127.0.0.1:1')], store }).usage();
  await close();
  return usage!.limits[0]!.used;
}

for (const { place, skip } of shared(directory)) {
  test(`many processes at once never exceed a limit: ${place.kind}`, { skip, timeout: 60_000 }, async () => {
    const server = await vendor(() => BREVO_OK);
    const work = { place, url: server.url, messages: 10, max: 37 };
    const all = await Promise.all(Array.from({ length: 8 }, () => start(work).outcomes));
    const count = (outcome: string) => all.flat().filter((one) => one === outcome).length;
    assert.deepEqual([count('accepted'), count('quota_exhausted')], [37, 43], all.flat().join());
    assert.equal(server.requests.length, 37);
    assert.equal(await usedIn(place), 37);
  });
}

for (const { place, skip } of shared(directory)) {
  test(
    `a message counts although its process is killed in the middle: ${place.kind}`,
    { skip, timeout: 60_000 },
    async () => {
      const { promise: arrived, resolve } = Promise.withResolvers<void>();
      const server = await vendor(() => (resolve(), 'hang'));
      const work: Work = { place, url: server.url, messages: 1, max: 1, timeout: 60_000, idempotencyKey: 'order-1' };
      const { child } = start(work);
      await arrived;
      child.kill('SIGKILL');
      await once(child, 'close');
      assert.equal(await usedIn(place), 1);

      const others = await vendor(() => BREVO_OK);
      const again = (more: object) => start({ ...work, url: others.url, ...more }).outcomes;
      assert.deepEqual(await again({ idempotencyKey: undefined }), ['quota_exhausted']);
      assert.deepEqual(await again({}), ['in_progress'], 'nobody knows yet that it is dead');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.deepEqual(await again({ timeout: 500 }), ['unknown'], 'it has been silent for twice the timeout');
      assert.deepEqual(await again({}), ['unknown'], 'and it stays so');
      assert.equal(others.requests.length, 0);
    },
  );
}

for (const { place, skip } of shared(directory)) {
  test(
    `processes that are killed at any moment leave a count that is never too small: ${place.kind}`,
    { skip, timeout: 60_000 },
    async () => {
      const server = await vendor(() => BREVO_OK);
      const work = { place, url: server.url, messages: 200, max: 1_000_000 };
      for (let round = 0; round < 3; round++) {
        const children = Array.from({ length: 5 }, () => start(work).child);
        const before = server.requests.length;
        while (server.requests.length < before + 10) await new Promise((resolve) => setTimeout(resolve, 5));
        for (const child of children) {
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
          child.kill('SIGKILL');
        }
        await Promise.all(children.map((child) => child.signalCode ?? child.exitCode ?? once(child, 'close')));
      }
      const next = () => start({ ...work, messages: 1 }).outcomes;
      // A database may still carry out the last statement of a killed process, which counts one more. After another
      // save it cannot: the version that it replaces is no longer the current one.
      assert.deepEqual(await next(), ['accepted']);
      const sent = server.requests.length;
      const used = await usedIn(place);
      assert.ok(used >= sent, `${used} counted, ${sent} sent`);
      assert.deepEqual(await next(), ['accepted']);
      assert.equal(await usedIn(place), used + 1, 'the next process goes on');
    },
  );
}

test('the count is there after a restart', async () => {
  const server = await vendor(() => BREVO_OK);
  const place: Place = { kind: 'file', at: directory() };
  for (let i = 1; i <= 3; i++) {
    await new Mailculvert({ accounts: [brevo(server.url)], store: open(place).store }).send(MESSAGE);
    assert.equal(await usedIn(place), i);
  }
});
